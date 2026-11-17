import { z } from 'zod';

/**
 * 契约唯一真源（R-TYP-02）：本文件所有 TS 类型均由 z.infer 派生。
 * 每个结构只在 `rihua-agent-architecture.md` 已有定义时才落地，不提前造字段。
 */

/** 架构 §4.2：节点名。M1 只实现 plan/scout，其余阶段按需接入。 */
export const NodeNameSchema = z.enum(['plan', 'scout', 'analyst', 'designer', 'critic']);
export type NodeName = z.infer<typeof NodeNameSchema>;

/** 架构 §4.2：节点状态。degraded 视为可继续，failed 走 §9.3。 */
export const NodeStatusSchema = z.enum(['ok', 'degraded', 'failed']);
export type NodeStatus = z.infer<typeof NodeStatusSchema>;

/** 架构 §4.2：usage 四项。costCNY 为人民币，账本直接记它（R-BUD-01）。 */
export const UsageSchema = z.object({
  tokens: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  costCNY: z.number().nonnegative(),
  wallclockMs: z.number().int().nonnegative(),
});
export type Usage = z.infer<typeof UsageSchema>;

/**
 * 架构 §4.2：NodeOutput<T> 信封（R-TYP-03）。
 * 信封本体是 schema；泛型只做组合，不重复声明字段。
 */
export const NodeEnvelopeSchema = z.object({
  node: NodeNameSchema,
  status: NodeStatusSchema,
  usage: UsageSchema,
  gaps: z.array(z.string()).optional(),
});
export type NodeEnvelope = z.infer<typeof NodeEnvelopeSchema>;

/** data 由各节点自己的 schema 校验，故信封上留泛型位置。 */
export type NodeOutput<T> = NodeEnvelope & { data?: T };

/** 架构 §4.2：ResearchPlan。budget 字段的覆盖逻辑属 M2 降级阶梯，本阶段不落地。 */
export const DataSourceSchema = z.enum(['dataset', 'web_search', 'manual']);
export const ResearchScopeSchema = z.object({
  category: z.string().min(1),
  region: z.string().min(1),
  audience: z.string().min(1),
});
export const ResearchPlanSchema = z.object({
  topic: z.string().min(1),
  scope: ResearchScopeSchema,
  dataSources: z.array(DataSourceSchema).min(1),
  targetReviewCount: z.number().int().positive(),
  deliverables: z.array(z.string().min(1)).min(1),
});
export type ResearchPlan = z.infer<typeof ResearchPlanSchema>;

/** 架构 §6.1：list_reviews 的返回单元，带 sourceId 供溯源。 */
export const ReviewSchema = z.object({
  sourceId: z.string().min(1),
  platform: z.string().min(1),
  category: z.string().min(1),
  rating: z.number().min(1).max(5),
  text: z.string().min(1),
});
export type Review = z.infer<typeof ReviewSchema>;

/** 架构 §4.1：状态枚举。 */
export const StateNameSchema = z.enum([
  'INIT',
  'PLANNING',
  'COLLECTING',
  'ANALYZING',
  'DESIGNING',
  'REVIEWING',
  'REWORK',
  'FINALIZING',
  'DONE',
  'FAILED',
  'CANCELLED',
]);
export type StateName = z.infer<typeof StateNameSchema>;

/** 架构 §8.2：checkpoint = 幂等键（task_id+node+round）的落盘形态。 */
export const NodeCheckpointSchema = z.object({
  node: NodeNameSchema,
  round: z.number().int().positive(),
  status: NodeStatusSchema,
  outputPath: z.string().min(1),
  usage: UsageSchema,
  updatedAt: z.string().min(1),
});
export type NodeCheckpoint = z.infer<typeof NodeCheckpointSchema>;

/** 架构 §8.1：state.json = 当前状态 + 各节点 checkpoint。 */
export const TaskStateSchema = z.object({
  taskId: z.string().min(1),
  state: StateNameSchema,
  startedAt: z.string().min(1),
  updatedAt: z.string().min(1),
  checkpoints: z.partialRecord(NodeNameSchema, NodeCheckpointSchema),
});
export type TaskState = z.infer<typeof TaskStateSchema>;

/** 架构 §4.4 的四条守卫结果，随转移事件一起落盘（R-OBS-01）。 */
export const GuardsSchema = z.object({
  status: z.boolean(),
  budget: z.boolean(),
  schema: z.boolean(),
  wallclock: z.boolean(),
});
export type Guards = z.infer<typeof GuardsSchema>;

/**
 * 事件（R-OBS-01/02）：v 为版本号，字段只增不改。
 * 落 tasks/{id}/events.jsonl，与 ledger.jsonl 分开（纪律 §14 裁决 #10）。
 */
export const EventNameSchema = z.enum(['state.transition', 'node.reused']);
export const EventSchema = z.object({
  v: z.literal(1),
  ts: z.string().min(1),
  name: EventNameSchema,
  taskId: z.string().min(1),
  node: NodeNameSchema.optional(),
  round: z.number().int().positive().optional(),
  from: StateNameSchema,
  to: StateNameSchema,
  guards: GuardsSchema,
  reason: z.string().optional(),
});
export type PlatformEvent = z.infer<typeof EventSchema>;

/** 架构 §9.8：账本行。一次 LLM/tool 调用一行，failed 也记（R-BUD-02）。 */
export const LedgerLineSchema = z.object({
  ts: z.string().min(1),
  node: NodeNameSchema,
  type: z.enum(['llm', 'tool']),
  name: z.string().min(1),
  tokens: z.number().int().nonnegative(),
  costCNY: z.number().nonnegative(),
  latencyMs: z.number().int().nonnegative(),
  status: z.enum(['ok', 'failed']),
});
export type LedgerLine = z.infer<typeof LedgerLineSchema>;
