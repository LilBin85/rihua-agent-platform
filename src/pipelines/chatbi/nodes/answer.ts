import type { Blackboard } from '../../../core/blackboard.js';
import { ClarificationSchema, renderClarificationMarkdown, type Clarification } from '../../../core/clarify.js';
import { ANSWER_MD, CHATBI_GROWTH_JUMP_RATIO, CHATBI_MAX_SELF_CORRECT_ROUNDS, DATA_MAX_DATE, RESULT_FILE, UNDERSTANDING_FILE } from '../constants.js';
import {
  ChatbiResultSchema,
  UnderstandingSchema,
  type ArbitrationRecord,
  type ChatbiResult,
  type MetricCatalogItem,
  type QueryToolResult,
  type SelfCorrection,
  type Understanding,
  type ValidationIssue,
} from '../types.js';

/**
 * VALIDATING + ANSWERING（M4-5 / M5-4，代码节点，无 LLM）：
 * - 校验项由代码判定（行数 / 空值 / 量纲 / 同环比突变），不靠模型自评（R-NOD-07）；
 * - 每条问题带 correctable：可纠正的交由 SELF_CORRECT 重查，不可纠正的直接降级作答；
 * - 答案 = 数字 + 口径解释 + 证据链（指标定义 / 生效过滤 / 时间范围 / queryId / 编译 SQL）。
 */

export interface ValidationOutcome {
  ok: boolean;
  gaps: string[];
  /** 结构化问题（M5-4）：自纠错指令与审计都用它，不解析自然语言。 */
  issues: ValidationIssue[];
}

export function validateQueryResult(
  result: QueryToolResult | undefined,
  understanding: Understanding,
): ValidationOutcome {
  if (result === undefined) {
    return {
      ok: false,
      gaps: ['未取到查询结果'],
      issues: [
        {
          code: 'empty_result',
          location: 'result',
          suggestion: '查询没有返回结果，检查时间范围与过滤条件',
          correctable: false,
        },
      ],
    };
  }
  const issues: ValidationIssue[] = [];
  const allNull = result.rows.length > 0 && result.rows.every((row) => row.value === null);
  const futureWindow = understanding.timeRange.start > DATA_MAX_DATE;
  if (futureWindow) {
    const suggestion = `请求区间没有数据：模拟数仓截至 ${DATA_MAX_DATE}，未替换为其他区间。`;
    return {
      ok: false,
      gaps: [suggestion],
      issues: [{ code: 'empty_result', location: 'rows', suggestion, correctable: false }],
    };
  }
  if (result.rowCount === 0 || allNull) {
    issues.push({
      code: allNull ? 'null_values' : 'empty_result',
      location: allNull ? 'value' : 'rows',
      suggestion: allNull
        ? '查询区间内无数据（聚合值为 NULL），不能当作 0 汇报'
        : '查询结果为空：请检查时间范围或过滤条件',
      correctable: false,
    });
  }

  const unit = understanding.metric.length > 0 ? result.evidence.metric.unit : '';
  const invalidValue = result.rows.find((row) => {
    if (row.value === null) return false;
    const value = Number(row.value);
    if (!Number.isFinite(value)) return true;
    if (unit === 'ratio') return value < 0 || value > 1;
    if (unit === 'CNY' || unit === 'count') return value < 0;
    return false;
  });
  if (invalidValue !== undefined) {
    issues.push({
      code: 'unit_mismatch',
      location: 'value',
      suggestion: `量纲校验失败：${unit} 指标出现 ${String(invalidValue.value)}（不在该指标合理值域）`,
      correctable: true,
    });
  }

  if (understanding.comparison !== undefined) {
    const jump = result.rows.find(
      (row) => row.growth !== null && row.growth !== undefined && Math.abs(Number(row.growth)) > CHATBI_GROWTH_JUMP_RATIO,
    );
    if (jump !== undefined) {
      issues.push({
        code: 'growth_jump',
        location: 'growth',
        suggestion: `同环比突变：growth=${String(jump.growth)} 超过 ±${CHATBI_GROWTH_JUMP_RATIO * 100}%，请核对对比基期与粒度`,
        correctable: true,
      });
    }
  }

  return { ok: issues.length === 0, issues, gaps: issues.map((issue) => issue.suggestion) };
}

function formatValue(value: unknown, unit: string): string {
  if (value === null || value === undefined) return '—';
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return String(value);
  if (unit === 'ratio') return `${(numeric * 100).toFixed(2)}%`;
  if (unit === 'CNY') return `¥${numeric.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}`;
  if (unit === 'score') return numeric.toFixed(2);
  return numeric.toLocaleString('zh-CN');
}

function rowsToMarkdown(result: QueryToolResult): string {
  const evidence = result.evidence;
  const columns = [...evidence.dimensions];
  if (evidence.granularity !== undefined) columns.push('period');
  columns.push('value');
  if (evidence.comparison !== undefined) columns.push('previous_value', 'growth');

  const header = `| ${columns.join(' | ')} |\n| ${columns.map(() => '---').join(' | ')} |`;
  const lines = result.rows.map((row) => {
    const cells = columns.map((column) => {
      if (column === 'value' || column === 'previous_value') return formatValue(row[column], evidence.metric.unit);
      if (column === 'growth') return formatValue(row[column], 'ratio');
      return String(row[column] ?? '—');
    });
    return `| ${cells.join(' | ')} |`;
  });
  return [header, ...lines].join('\n');
}

function evidenceBlock(result: QueryToolResult): string {
  const evidence = result.evidence;
  return [
    '## 口径与证据',
    `- 指标：${evidence.metric.label}（${evidence.metric.name}）`,
    `- 定义：${evidence.metric.description}`,
    `- 计算：\`${evidence.metric.expression}\``,
    `- 时间范围：${evidence.timeRange.start} ~ ${evidence.timeRange.end}${evidence.granularity === undefined ? '' : `，粒度 ${evidence.granularity}`}`,
    `- 生效过滤：${evidence.filters.map((filter) => `${filter.dimension} in [${filter.values.join('、')}]（${filter.source === 'role' ? '角色范围' : '用户条件'}）`).join('；') || '无'}`,
    `- 角色：${evidence.role}；queryId：${evidence.queryId}`,
    '',
    '编译后的 SQL（由语义层生成，agent 未手写）：',
    '```sql',
    result.sql ?? evidence.metric.expression,
    '```',
    `> 本答案数据为模拟数据，仅用于演示；指标口径以 data/dw/semantic-model.yaml 为准。`,
  ].join('\n');
}

/** 口径裁决段落：命中多口径词时，答案必须交代"选了什么、备选是什么、为什么"。 */
function arbitrationBlock(arbitration: ArbitrationRecord): string {
  return [
    '## 口径与裁决',
    `- 业务词命中多个口径：${arbitration.candidates.map((candidate) => `${candidate.label}（${candidate.name}）`).join(' / ')}`,
    `- 裁决：**${arbitration.metric}**（置信度 ${arbitration.confidence.toFixed(2)}）`,
    `- 理由：${arbitration.reasoning}`,
    `- 备选口径：${arbitration.alternatives.length > 0 ? arbitration.alternatives.join(' / ') : '无'}（如需另一个口径，请在问题中写明）`,
  ].join('\n');
}

/** 自纠错记录段落：重查过就必须让读者知道"修正了什么、为什么最后还是降级"。 */
function selfCorrectionBlock(selfCorrection: SelfCorrection, maxRounds: number): string {
  return [
    '## 自纠错记录',
    `- 已重查轮次：${selfCorrection.rounds} / ${maxRounds}`,
    ...selfCorrection.issues.map(
      (issue) => `- 未通过项（${issue.code}，${issue.correctable ? '可纠正' : '不可纠正'}）：${issue.suggestion}`,
    ),
  ].join('\n');
}

export function buildAnswer(
  question: string,
  understanding: Understanding,
  result: QueryToolResult,
  validation: ValidationOutcome,
  arbitration?: ArbitrationRecord,
  selfCorrection?: SelfCorrection,
): { markdown: string; result: ChatbiResult } {
  const metric = result.evidence.metric;
  const outsideCoverage = understanding.timeRange.start > DATA_MAX_DATE;
  const rows = outsideCoverage ? result.rows.filter((row) => row.value === null) : result.rows;
  const hasData = rows.some((row) => row.value != null);
  const single = rows.length === 1 && result.evidence.dimensions.length === 0 && result.evidence.granularity === undefined;
  const summary = !hasData
    ? `${metric.label}：无数据`
    : single
      ? `${metric.label}：${formatValue(rows[0]?.value, metric.unit)}`
      : `${metric.label}：共 ${rows.length} 行结果`;

  const markdown = [
    `# 问数回答：${question}`,
    '',
    `**结论**：${summary}`,
    validation.ok ? '' : `> 校验提示（degraded）：${validation.gaps.join('；')}`,
    '',
    hasData ? rowsToMarkdown(result) : '（查询无数据）',
    '',
    arbitration === undefined ? '' : arbitrationBlock(arbitration),
    '',
    selfCorrection === undefined ? '' : selfCorrectionBlock(selfCorrection, CHATBI_MAX_SELF_CORRECT_ROUNDS),
    '',
    evidenceBlock(result),
  ]
    .filter((line) => line !== '')
    .join('\n');

  const payload: ChatbiResult = {
    taskId: '',
    question,
    state: 'DONE',
    status: validation.ok ? 'ok' : 'degraded',
    metric: metric.name,
    rows,
    evidence: result.evidence as unknown as Record<string, unknown>,
    ...(outsideCoverage ? { requestedTimeRange: understanding.timeRange, dataThrough: DATA_MAX_DATE } : {}),
    ...(arbitration === undefined ? {} : { arbitration }),
    ...(selfCorrection === undefined ? {} : { selfCorrection }),
    ...(validation.ok ? {} : { gaps: validation.gaps }),
  };
  return { markdown, result: payload };
}

/** 澄清（M5-3 起用 core 共用契约）：选项是代码算出的候选口径，模型不参与。 */
export function buildClarification(
  question: string,
  understanding: Understanding,
  catalog: readonly MetricCatalogItem[],
  candidates: readonly MetricCatalogItem[] = [],
  arbitration?: ArbitrationRecord,
  note?: string,
): { markdown: string; result: ChatbiResult } {
  const chosen = (candidates.length >= 2 ? candidates : catalog).slice(0, 4);
  const clarification: Clarification = ClarificationSchema.parse({
    question,
    options: chosen.map((metric) => ({
      id: metric.name,
      label: `${metric.label}（${metric.name}）`,
      description: metric.description,
    })),
    reason:
      arbitration !== undefined
        ? `口径裁决建议澄清：${arbitration.reasoning}`
        : note !== undefined
          ? note
          : `解析置信度 ${understanding.confidence.toFixed(2)}（低于阈值）：${understanding.reason}`,
  });
  return {
    markdown: renderClarificationMarkdown(`需要澄清：${question}`, clarification),
    result: {
      taskId: '',
      question,
      state: 'CLARIFYING',
      status: 'clarifying',
      clarification,
      ...(arbitration === undefined ? {} : { arbitration }),
    },
  };
}

export function buildDenied(
  question: string,
  denied: { code: string; message: string },
): { markdown: string; result: ChatbiResult } {
  const markdown = [
    `# 请求被拒绝：${question}`,
    '',
    `**原因**（${denied.code}）：${denied.message}`,
    '',
    '> 角色/范围约束在语义层编译期强制注入，不能通过改写问题绕过。',
  ].join('\n');
  return {
    markdown,
    result: { taskId: '', question, state: 'DENIED', status: 'denied', denied },
  };
}

/** 落盘：answer/answer.md + answer/result.json（taskId 由编排层补齐后写入）。 */
export function writeAnswer(
  blackboard: Blackboard,
  answer: { markdown: string; result: ChatbiResult },
  taskId: string,
): ChatbiResult {
  const parsed = ChatbiResultSchema.parse({ ...answer.result, taskId });
  blackboard.writeFile('answer', ANSWER_MD, `${answer.markdown}\n`);
  blackboard.writeJson('answer', RESULT_FILE, parsed);
  return parsed;
}

export function readUnderstanding(blackboard: Blackboard): Understanding | null {
  const raw = blackboard.readJsonOf('understand', UNDERSTANDING_FILE);
  if (raw === null) return null;
  const parsed = UnderstandingSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
