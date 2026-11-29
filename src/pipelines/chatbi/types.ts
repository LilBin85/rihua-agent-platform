import { z } from 'zod';
import { ClarificationSchema } from '../../core/clarify.js';

/**
 * chatbi 业务契约（M4-5）：状态/节点词汇、理解结果、工具集、最终结果。
 * core 只提供 blackboard / ledger / 预算等底座，问数语义留在本流水线。
 */

export const ChatbiNodeNameSchema = z.enum(['understand', 'query', 'validate', 'answer', 'arbitrate']);
export type ChatbiNodeName = z.infer<typeof ChatbiNodeNameSchema>;

export const ChatbiStateNameSchema = z.enum([
  'ASKED',
  'UNDERSTANDING',
  'METRIC_MATCHING',
  'CLARIFYING',
  'QUERYING',
  'VALIDATING',
  /** M5-4：结果校验未通过，带着结构化问题重查（≤3 轮）。 */
  'SELF_CORRECT',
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
  /** 业务口语别名（M5-3 口径多义检测用；旧装配不传时按空处理）。 */
  aliases?: string[];
  unit: string;
  dimensions: string[];
  /**
   * 维度 canonical 取值域（装配层从语义层注入；旧装配不传时按无取值域处理）。
   * F1：让理解节点与查询 agent 看到「品类 / 产品」的真实取值，避免把品类名填进 product。
   */
  dimensionValues?: Record<string, string[]>;
  time: { column: string; granularities: string[]; default: string };
}

/**
 * 口径裁决（M5-3）：候选集由代码算（label/aliases 命中 ≥2 个指标），
 * 模型只在候选内选一个并给理由；置信度不够就建议澄清。
 */
export const ArbitrationSchema = z.object({
  metric: z.string().min(1),
  confidence: z.number().min(0).max(1),
  reasoning: z.string().min(1),
});
export type Arbitration = z.infer<typeof ArbitrationSchema>;

export const ArbitrationCandidateSchema = z.object({
  name: z.string().min(1),
  label: z.string().min(1),
  description: z.string().min(1),
  unit: z.string().min(1),
  aliases: z.array(z.string()),
});
export type ArbitrationCandidate = z.infer<typeof ArbitrationCandidateSchema>;

/** 落盘形态 = 裁决建议 + 审计记录（谁在什么时候、基于哪些候选、选了哪个、为什么）。 */
export const ArbitrationRecordSchema = ArbitrationSchema.extend({
  question: z.string().min(1),
  decidedAt: z.string().min(1),
  tier: z.string().min(1),
  candidates: z.array(ArbitrationCandidateSchema).min(2),
  alternatives: z.array(z.string()),
  decision: z.enum(['proceed', 'clarify']),
});
export type ArbitrationRecord = z.infer<typeof ArbitrationRecordSchema>;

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
  prepareQueryMetric?(input: unknown): () => Promise<QueryToolResult>;
  prepareDescribeMetric?(input: { name: string }): () => unknown;
}

/**
 * 结果校验问题（M5-4）：由代码判定并结构化，模型不参与；
 * correctable=false 表示重查也不会变好（如历史区间确实无数据），直接降级作答。
 */
export const ValidationIssueSchema = z.object({
  code: z.enum(['empty_result', 'null_values', 'unit_mismatch', 'growth_jump']),
  location: z.string().min(1),
  suggestion: z.string().min(1),
  correctable: z.boolean(),
});
export type ValidationIssue = z.infer<typeof ValidationIssueSchema>;

/** answer/result.json 的自纠错记录：轮次 + 最后一轮未通过的项。 */
export const SelfCorrectionSchema = z.object({
  rounds: z.number().int().nonnegative(),
  issues: z.array(ValidationIssueSchema),
});
export type SelfCorrection = z.infer<typeof SelfCorrectionSchema>;

/** answer/result.json 的落盘形态：答案 = 数字 + 口径解释 + 证据链（蓝图 §5）。 */
export const ChatbiResultSchema = z.object({
  taskId: z.string().min(1),
  question: z.string().min(1),
  state: ChatbiStateNameSchema,
  status: z.enum(['ok', 'degraded', 'clarifying', 'denied', 'failed']),
  metric: z.string().optional(),
  rows: z.array(z.record(z.string(), z.unknown())).optional(),
  evidence: z.record(z.string(), z.unknown()).optional(),
  /** M5-3：澄清选项改为 core 共用契约（对象数组，含 id/label/description）。 */
  clarification: ClarificationSchema.optional(),
  /** M5-3：口径裁决建议 + 审计记录（多口径词触发时存在）。 */
  arbitration: ArbitrationRecordSchema.optional(),
  /** M5-4：自纠错记录（发生重查时存在）。 */
  selfCorrection: SelfCorrectionSchema.optional(),
  /** 请求区间晚于数仓可用范围时，保留原区间与截止日。 */
  requestedTimeRange: z.object({ start: z.iso.date(), end: z.iso.date() }).optional(),
  dataThrough: z.iso.date().optional(),
  denied: z.object({ code: z.string().min(1), message: z.string().min(1) }).optional(),
  gaps: z.array(z.string()).optional(),
});
export type ChatbiResult = z.infer<typeof ChatbiResultSchema>;
