import { z } from 'zod';

/**
 * chatbi 业务契约（M4-5）：状态/节点词汇、理解结果、工具集、最终结果。
 * core 只提供 blackboard / ledger / 预算等底座，问数语义留在本流水线。
 */

export const ChatbiNodeNameSchema = z.enum(['understand', 'query', 'validate', 'answer']);
export type ChatbiNodeName = z.infer<typeof ChatbiNodeNameSchema>;

export const ChatbiStateNameSchema = z.enum([
  'ASKED',
  'UNDERSTANDING',
  'METRIC_MATCHING',
  'CLARIFYING',
  'QUERYING',
  'VALIDATING',
  'ANSWERING',
  'DONE',
  'DENIED',
  'FAILED',
]);
export type ChatbiStateName = z.infer<typeof ChatbiStateNameSchema>;

/** UNDERSTANDING 节点的 LLM 输出契约：只做选择（指标/维度/时间/过滤），不写 SQL。 */
export const UnderstandingSchema = z.object({
  intent: z.enum(['answer', 'clarify']),
  /** intent=clarify 时允许为空字符串。 */
  metric: z.string().default(''),
  dimensions: z.array(z.string()).max(3).default([]),
  granularity: z.enum(['day', 'month', 'quarter', 'year']).optional(),
  timeRange: z.object({ start: z.iso.date(), end: z.iso.date() }),
  filters: z
    .array(z.object({ dimension: z.string().min(1), values: z.array(z.string().min(1)).min(1) }))
    .max(3)
    .default([]),
  comparison: z.enum(['mom', 'yoy']).optional(),
  confidence: z.number().min(0).max(1),
  reason: z.string().min(1),
});
export type Understanding = z.infer<typeof UnderstandingSchema>;

/** 指标目录条目（语义层 schema 的业务侧视图，装配层注入，节点不 import mcp）。 */
export interface MetricCatalogItem {
  name: string;
  label: string;
  description: string;
  unit: string;
  dimensions: string[];
  time: { column: string; granularities: string[]; default: string };
}

/** 工具错误：装配层把语义层 GovernanceError 转成这个流水线内错误，节点不依赖 mcp 实现。 */
export class ChatbiToolError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ChatbiToolError';
  }
}

export interface QueryToolResult {
  rows: Record<string, unknown>[];
  rowCount: number;
  evidence: {
    queryId: string;
    role: string;
    metric: { name: string; label: string; description: string; expression: string; unit: string };
    dimensions: string[];
    granularity?: string;
    timeRange: { start: string; end: string };
    filters: { dimension: string; values: string[]; source: string }[];
    comparison?: string;
  };
  /** 语义层编译出的 SQL（证据链用；Agent 未手写）。 */
  sql?: string;
  note?: string;
}

/** 问数 Agent 可用的工具（只有语义层三件套；没有裸 SQL 入口）。 */
export interface ChatbiToolset {
  searchMetrics(input: { keyword?: string }): { metrics: MetricCatalogItem[]; note?: string };
  describeMetric(input: { name: string }): unknown;
  queryMetric(input: unknown): Promise<QueryToolResult>;
}

/** answer/result.json 的落盘形态：答案 = 数字 + 口径解释 + 证据链（蓝图 §5）。 */
export const ChatbiResultSchema = z.object({
  taskId: z.string().min(1),
  question: z.string().min(1),
  state: ChatbiStateNameSchema,
  status: z.enum(['ok', 'degraded', 'clarifying', 'denied', 'failed']),
  metric: z.string().optional(),
  rows: z.array(z.record(z.string(), z.unknown())).optional(),
  evidence: z.record(z.string(), z.unknown()).optional(),
  clarification: z
    .object({ question: z.string().min(1), options: z.array(z.string().min(1)).min(2) })
    .optional(),
  denied: z.object({ code: z.string().min(1), message: z.string().min(1) }).optional(),
  gaps: z.array(z.string()).optional(),
});
export type ChatbiResult = z.infer<typeof ChatbiResultSchema>;
