import type { Blackboard } from '../../core/blackboard.js';
import type { SessionTurnDraft } from '../../core/session.js';
import { RESULT_FILE } from './constants.js';
import { ChatbiResultSchema } from './types.js';

/**
 * chatbi 的会话轮次摘要（M5.5-3 / M7-5）：把本轮答案压缩成"一句话结论 + 结构化要点"。
 *
 * 只要代码能算的（指标名、时间范围、过滤条件、单值），不让模型再写一遍；
 * 摘要给下一轮模型看，facts 给 dry-run 的追问继承用（同一份数据两种消费方式）。
 *
 * M7-5：摘要只接受 Zod 校验过的 `answer/result.json`；缺失/非法只落
 * `summary_unavailable`（可见、可重试），不生成空成功轮。
 */

function valueText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return String(value);
  return numeric.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
}

export function summarizeChatbiTurn(blackboard: Blackboard): SessionTurnDraft {
  const rawText = blackboard.readFile('answer', RESULT_FILE);
  if (rawText === null) {
    return {
      status: 'summary_unavailable',
      gaps: [`缺少 answer/${RESULT_FILE}（任务未产出最终答案）`],
    };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(rawText) as unknown;
  } catch {
    return {
      status: 'summary_unavailable',
      gaps: [`answer/${RESULT_FILE} 不是合法 JSON，无法作为摘要来源`],
    };
  }
  const parsed = ChatbiResultSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      status: 'summary_unavailable',
      gaps: [`answer/${RESULT_FILE} 不符合 ChatbiResultSchema 契约`],
    };
  }

  const result = parsed.data;
  const metric = typeof result.metric === 'string' ? result.metric : '';
  const evidence = result.evidence as
    | {
        dimensions?: string[];
        granularity?: string;
        timeRange?: { start: string; end: string };
        filters?: { dimension: string; values: string[]; source: string }[];
        metric?: { label?: string };
      }
    | undefined;
  const rows = result.rows ?? [];
  const single = rows.length === 1 ? valueText(rows[0]?.value) : null;
  const label = evidence?.metric?.label ?? metric;

  const conclusion =
    result.state !== 'DONE'
      ? `未完成（${result.state}）`
      : metric.length === 0
        ? `完成，共 ${rows.length} 行结果`
        : single !== null
          ? `${label}：${single}`
          : `${label}：共 ${rows.length} 行结果`;

  const facts: Record<string, string | number> = {};
  if (metric.length > 0) facts.metric = metric;
  const dimensions = evidence?.dimensions ?? [];
  if (dimensions.length > 0) facts.dimensions = dimensions.join(',');
  if (evidence?.granularity !== undefined) facts.granularity = evidence.granularity;
  if (evidence?.timeRange !== undefined) {
    facts.timeRange = `${evidence.timeRange.start}~${evidence.timeRange.end}`;
  }
  const userFilters = (evidence?.filters ?? []).filter((filter) => filter.source === 'user');
  if (userFilters.length > 0) {
    facts.filters = userFilters.map((filter) => `${filter.dimension}=${filter.values.join('/')}`).join(';');
  }

  return { status: 'ok', summary: conclusion.slice(0, 400), facts };
}
