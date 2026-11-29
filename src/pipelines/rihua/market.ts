import { z } from 'zod';
import type { Clock } from '../../core/blackboard.js';
import { canonicalCategory } from './clarify.js';
import { MARKET_METRIC_NAMES, MARKET_WINDOW } from './constants.js';

/**
 * 数据中台事实快照（M5.5-1）：调研流水线用上语义层指标。
 *
 * 为什么不给 Scout 加取数工具：调研要的是"已认证口径的事实"，不是自由取数；
 * 让 Analyst 在聚类后一次性取固定指标集，模型只解释数字、不改数字（R-NOD-07 同源）。
 *
 * 本模块只依赖注入的 `MarketQuery`（装配层用 mcp-dw 适配，节点不 import mcp，R-LAY-08）。
 */

/** 语义层一次受控查询的结果（结构对齐 mcp-dw 的 QueryResponse，rihua 侧不依赖该类型）。 */
export interface MarketQueryResult {
  rows: Record<string, unknown>[];
  rowCount: number;
  evidence: {
    queryId: string;
    role: string;
    metric: { name: string; label: string; description: string; expression: string; unit: string };
    dimensions: string[];
    timeRange: { start: string; end: string };
    filters: { dimension: string; values: string[]; source: string }[];
  };
  note?: string;
}

export interface MarketQueryInput {
  metric: string;
  dimensions?: string[];
  granularity?: 'day' | 'month' | 'quarter' | 'year';
  timeRange: { start: string; end: string };
  filters?: { dimension: string; values: string[] }[];
}

/** 数据中台取数入口：装配层注入（真实现走 mcp-dw，测试注入桩）。 */
export interface MarketQuery {
  queryMetric(input: MarketQueryInput): Promise<MarketQueryResult>;
}

export const MarketFactSchema = z.object({
  metric: z.string().min(1),
  label: z.string().min(1),
  unit: z.string().min(1),
  /** 单期聚合值；无数据时为 null（不许用 0 冒充，R-ERR-03）。 */
  value: z.number().nullable(),
  queryId: z.string().min(1),
  role: z.string().min(1),
  /** 生效的过滤条件（角色范围 + 品类限定），报告据此交代统计口径。 */
  scope: z.array(z.object({ dimension: z.string().min(1), values: z.array(z.string().min(1)) })),
  timeRange: z.object({ start: z.string().min(1), end: z.string().min(1) }),
});
export type MarketFact = z.infer<typeof MarketFactSchema>;

export const MarketSnapshotSchema = z.object({
  v: z.literal(1),
  category: z.string().min(1),
  window: z.object({ start: z.string().min(1), end: z.string().min(1) }),
  capturedAt: z.string().min(1),
  facts: z.array(MarketFactSchema),
  gaps: z.array(z.string()),
});
export type MarketSnapshot = z.infer<typeof MarketSnapshotSchema>;

/** 取单期聚合值：只有"无维度且恰好一行"才是可直接引用的数字。 */
function scalarOf(result: MarketQueryResult): number | null {
  if (result.rows.length !== 1) return null;
  const value = result.rows[0]?.value;
  if (value === null || value === undefined) return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

/**
 * 采集固定指标集的事实快照。
 * 单个指标失败只记缺口、不中断（数据中台不可用不该让调研整体失败，R-ERR-04）。
 */
export async function collectMarketSnapshot(
  query: MarketQuery,
  category: string,
  clock: Clock,
): Promise<MarketSnapshot> {
  const facts: MarketFact[] = [];
  const gaps: string[] = [];

  for (const metric of MARKET_METRIC_NAMES) {
    try {
      const result = await query.queryMetric({
        metric,
        timeRange: MARKET_WINDOW,
        filters: [{ dimension: 'category', values: [canonicalCategory(category)] }],
      });
      const value = scalarOf(result);
      if (value === null) {
        gaps.push(`数据中台指标 ${metric} 无单期聚合值（可能该品类不在角色范围或区间无数据）`);
        continue;
      }
      facts.push({
        metric,
        label: result.evidence.metric.label,
        unit: result.evidence.metric.unit,
        value,
        queryId: result.evidence.queryId,
        role: result.evidence.role,
        scope: result.evidence.filters
          .filter((filter) => filter.source === 'role')
          .map((filter) => ({ dimension: filter.dimension, values: filter.values })),
        timeRange: result.evidence.timeRange,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      gaps.push(`数据中台指标 ${metric} 查询失败：${message}`);
    }
  }

  return {
    v: 1,
    category,
    window: MARKET_WINDOW,
    capturedAt: new Date(clock.now()).toISOString(),
    facts,
    gaps,
  };
}

/** 数字展示（口径单位来自语义层；只做展示格式化，不做计算）。 */
export function formatMarketValue(value: number | null, unit: string): string {
  if (value === null) return '—';
  if (unit === 'ratio') return `${(value * 100).toFixed(2)}%`;
  if (unit === 'CNY') return `¥${value.toLocaleString('zh-CN', { maximumFractionDigits: 0 })}`;
  if (unit === 'score') return value.toFixed(2);
  return value.toLocaleString('zh-CN');
}

/** 交给模型的紧凑事实块：模型只能解释这些数字，不得编造。 */
export function renderMarketPromptBlock(snapshot: MarketSnapshot): string {
  if (snapshot.facts.length === 0) {
    return `数据中台事实：本次未取到可用指标（${snapshot.gaps.join('；') || '无说明'}）。归因不得引用任何数据中台数字。`;
  }
  return [
    `数据中台事实（品类 ${snapshot.category}，区间 ${snapshot.window.start} ~ ${snapshot.window.end}，语义层受控口径，只读）：`,
    ...snapshot.facts.map(
      (fact) =>
        `- ${fact.label}（${fact.metric}）= ${formatMarketValue(fact.value, fact.unit)}；queryId=${fact.queryId}`,
    ),
    '引用要求：只能引用上面出现过的数字；不得改算、不得外推、不得补造其它指标。',
  ].join('\n');
}

/** 报告/洞察里的「数据中台事实」段落（代码渲染，数字不经模型）。 */
export function renderMarketMarkdown(snapshot: MarketSnapshot): string {
  const lines = ['## 数据中台事实', ''];
  if (snapshot.facts.length === 0) {
    lines.push('（本次未取到数据中台指标）', '', ...snapshot.gaps.map((gap) => `- 缺口：${gap}`), '');
    return lines.join('\n');
  }
  lines.push(
    '| 指标 | 数值 | 口径来源 |',
    '|---|---|---|',
    ...snapshot.facts.map(
      (fact) =>
        `| ${fact.label} | ${formatMarketValue(fact.value, fact.unit)} | ${fact.metric} · queryId=${fact.queryId} |`,
    ),
    '',
    `> 统计范围：品类 ${snapshot.category}，区间 ${snapshot.window.start} ~ ${snapshot.window.end}；` +
      `角色范围 ${snapshot.facts[0]?.scope.map((item) => `${item.dimension} in [${item.values.join('、')}]`).join('；') ?? '未知'}；` +
      `数字由语义层编译查询产出，模型未参与计算。`,
    '',
  );
  if (snapshot.gaps.length > 0) {
    lines.push(...snapshot.gaps.map((gap) => `- 缺口：${gap}`), '');
  }
  return lines.join('\n');
}
