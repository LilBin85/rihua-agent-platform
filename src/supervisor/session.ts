import {
  DATA_ANALYST_AGENT_ID,
  DATA_QUERIES_FILE,
  DataQueriesFileSchema,
  type PersistedQueryRecord,
} from '../agents/data-analyst/index.js';
import type { Blackboard } from '../core/blackboard.js';
import type { SessionTurn, SessionTurnDraft } from '../core/session.js';
import { detectCategory } from '../memory/index.js';
import {
  SUPERVISOR_NODE_ID,
  SUPERVISOR_RESULT_FILE,
  SUPERVISOR_SUMMARY_MAX_CHARS,
} from './constants.js';
import { SupervisorResultFileSchema, type SupervisorResultFile } from './types.js';

/**
 * Supervisor 会话摘要、跨轮品类继承与 Prompt 拼装（M9-3）：
 * - `inferPriorCategory`：从最近一轮往回找品类（facts.category -> facts.filters -> turn.input），不猜；
 * - `summarizeSupervisorTurn`：仅基于经 Zod 校验的 `result.json` 与可选 `data/queries.json` 提炼摘要与 facts；
 * - `formatSupervisorUserPrompt`：拼装当前请求、会话上文与历史记忆（null 不插空块）。
 */

function formatMetricValue(value: unknown, unit: string): string | null {
  if (value === null || value === undefined) return null;
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric)) return String(value);
  if (unit === 'ratio') return `${(numeric * 100).toFixed(2)}%`;
  if (unit === 'CNY') return `¥${numeric.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}`;
  if (unit === 'score') return numeric.toFixed(2);
  return numeric.toLocaleString('zh-CN');
}

function findLatestValidQuery(queries: readonly PersistedQueryRecord[]): PersistedQueryRecord | undefined {
  for (let index = queries.length - 1; index >= 0; index -= 1) {
    const record = queries[index];
    if (record !== undefined && record.validation.ok) return record;
  }
  for (let index = queries.length - 1; index >= 0; index -= 1) {
    const record = queries[index];
    if (
      record !== undefined &&
      record.validation.outsideCoverage !== true &&
      record.rows.some((row) => row.value !== null && row.value !== undefined)
    ) {
      return record;
    }
  }
  return undefined;
}

function firstAnswerSnippet(answer: string): string {
  for (const rawLine of answer.split('\n')) {
    const line = rawLine.replace(/^#+\s*/, '').trim();
    if (line.length > 0 && !line.startsWith('>')) {
      return line;
    }
  }
  return '';
}

function normalizeCategoryString(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  return detectCategory(trimmed) ?? undefined;
}

/**
 * 从会话历史中推断已明确的日化品类（由近及远）：
 * ① `facts.category` -> ② `facts.filters` 中的 `category=` -> ③ `turn.input` 原文识别。
 */
export function inferPriorCategory(turns: readonly SessionTurn[]): string | undefined {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (turn === undefined) continue;

    if (typeof turn.facts?.category === 'string') {
      const fromFact = normalizeCategoryString(turn.facts.category);
      if (fromFact !== undefined) return fromFact;
    }

    if (typeof turn.facts?.filters === 'string') {
      for (const pair of turn.facts.filters.split(';')) {
        const [dimension, rawValues] = pair.split('=');
        if (dimension !== 'category' || rawValues === undefined) continue;
        for (const candidate of rawValues.split('/')) {
          const fromFilter = normalizeCategoryString(candidate);
          if (fromFilter !== undefined) return fromFilter;
        }
      }
    }

    const fromInput = detectCategory(turn.input);
    if (fromInput !== null) return fromInput;
  }
  return undefined;
}

/**
 * 确定性提炼 Supervisor 本轮摘要与结构化 `facts`：
 * 仅信任已落盘并通过 Zod 校验的 `result.json` 与可选 `data/queries.json`；
 * 缺失或损坏返回 `summary_unavailable`，不伪造空成功轮。
 */
export function summarizeSupervisorTurn(
  blackboard: Blackboard,
  result?: SupervisorResultFile,
): SessionTurnDraft {
  const rawResultText = blackboard.readFile(SUPERVISOR_NODE_ID, SUPERVISOR_RESULT_FILE);
  if (rawResultText === null) {
    return {
      status: 'summary_unavailable',
      gaps: [`缺少 ${SUPERVISOR_RESULT_FILE}（任务未产出最终结果）`],
    };
  }

  let parsedResultJson: unknown;
  try {
    parsedResultJson = JSON.parse(rawResultText) as unknown;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      status: 'summary_unavailable',
      gaps: [`${SUPERVISOR_RESULT_FILE} 不是合法 JSON（${reason}），无法作为摘要来源`],
    };
  }

  const parsedResult = SupervisorResultFileSchema.safeParse(parsedResultJson);
  if (!parsedResult.success) {
    return {
      status: 'summary_unavailable',
      gaps: [`${SUPERVISOR_RESULT_FILE} 不符合 SupervisorResultFileSchema 契约`],
    };
  }

  if (
    result !== undefined &&
    (result.taskId !== parsedResult.data.taskId || result.state !== parsedResult.data.state)
  ) {
    return {
      status: 'summary_unavailable',
      gaps: [`${SUPERVISOR_RESULT_FILE} 与内存结果状态不一致（${parsedResult.data.state} != ${result.state}）`],
    };
  }

  const resolvedResult = parsedResult.data;
  const facts: Record<string, string | number> = {};
  if (resolvedResult.category !== undefined) {
    facts.category = normalizeCategoryString(resolvedResult.category) ?? resolvedResult.category;
  }
  if (resolvedResult.state !== 'DONE') {
    facts.status = resolvedResult.state;
  }

  let latestValidQuery: PersistedQueryRecord | undefined;
  const rawQueriesText = blackboard.readFile(DATA_ANALYST_AGENT_ID, DATA_QUERIES_FILE);
  if (rawQueriesText !== null) {
    try {
      const queriesJson = JSON.parse(rawQueriesText) as unknown;
      const queriesParsed = DataQueriesFileSchema.safeParse(queriesJson);
      if (queriesParsed.success) {
        latestValidQuery = findLatestValidQuery(queriesParsed.data.queries);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        status: 'summary_unavailable',
        gaps: [`data/${DATA_QUERIES_FILE} 解析失败（${reason}），无法安全提取会话要点`],
      };
    }
  }

  if (latestValidQuery !== undefined) {
    const { evidence } = latestValidQuery;
    facts.metric = evidence.metric.name;
    if (evidence.dimensions.length > 0) {
      facts.dimensions = evidence.dimensions.join(',');
    }
    if (evidence.granularity !== undefined) {
      facts.granularity = evidence.granularity;
    }
    facts.timeRange = `${evidence.timeRange.start}~${evidence.timeRange.end}`;

    const userFilters = evidence.filters.filter((filter) => filter.source === 'user');
    if (userFilters.length > 0) {
      facts.filters = userFilters
        .map((filter) => `${filter.dimension}=${filter.values.join('/')}`)
        .join(';');
      if (facts.category === undefined) {
        const categoryFilter = userFilters.find((filter) => filter.dimension === 'category');
        const firstValue = categoryFilter?.values[0];
        if (firstValue !== undefined) {
          facts.category = normalizeCategoryString(firstValue) ?? firstValue;
        }
      }
    }
  }

  let summaryText: string;
  if (resolvedResult.state !== 'DONE') {
    summaryText = `未完成（${resolvedResult.state}）：${resolvedResult.title}`;
  } else if (
    latestValidQuery !== undefined &&
    latestValidQuery.rows.length === 1 &&
    latestValidQuery.evidence.dimensions.length === 0 &&
    latestValidQuery.evidence.granularity === undefined
  ) {
    const scalar = formatMetricValue(
      latestValidQuery.rows[0]?.value,
      latestValidQuery.evidence.metric.unit,
    );
    summaryText =
      scalar !== null
        ? `${latestValidQuery.evidence.metric.label}：${scalar}（${resolvedResult.title}）`
        : `${resolvedResult.title}：${firstAnswerSnippet(resolvedResult.answer) || '完成'}`;
  } else {
    const snippet = firstAnswerSnippet(resolvedResult.answer);
    summaryText =
      snippet.length > 0 && snippet !== resolvedResult.title
        ? `${resolvedResult.title}：${snippet}`
        : resolvedResult.title;
  }

  return {
    status: 'ok',
    summary: summaryText.slice(0, SUPERVISOR_SUMMARY_MAX_CHARS),
    ...(Object.keys(facts).length > 0 ? { facts } : {}),
  };
}

/**
 * 拼装主控用户消息：当前用户请求 + 可选会话上文 + 可选长期记忆（null 不插空块）。
 */
export function formatSupervisorUserPrompt(
  input: string,
  sessionBlock: string | null,
  memoryBlock: string | null,
): string {
  const parts: string[] = [`当前用户请求：${input.trim()}`];
  if (sessionBlock !== null && sessionBlock.trim().length > 0) {
    parts.push(sessionBlock.trim());
  }
  if (memoryBlock !== null && memoryBlock.trim().length > 0) {
    parts.push(memoryBlock.trim());
  }
  return parts.join('\n\n');
}
