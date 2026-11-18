import type { AssistantMessage, Message, Tool } from '@earendil-works/pi-ai';
import { z } from 'zod';

/**
 * core 契约切片（R-TYP-02）：编排底座的通用契约，M3 从 rihua 机械切片而来，
 * 字段与签名不变（R-LAY-07）。业务契约留在 `pipelines/rihua/types.ts`。
 */

/**
 * 节点名是各流水线的编排词汇，core 只要求"非空字符串"（M4-1 接口修正）：
 * rihua 的 plan/scout/... 与 chatbi 的 understand/query/... 共用同一套 blackboard / ledger，
 * 具体节点清单与预算由各流水线在装配期注入（见 core/pipeline.ts）。
 */
export const NodeNameSchema = z.string().min(1);
export type NodeName = z.infer<typeof NodeNameSchema>;

export const NodeStatusSchema = z.enum(['ok', 'degraded', 'failed']);
export type NodeStatus = z.infer<typeof NodeStatusSchema>;

export const UsageSchema = z.object({
  tokens: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  costCNY: z.number().nonnegative(),
  wallclockMs: z.number().int().nonnegative(),
});
export type Usage = z.infer<typeof UsageSchema>;

export const NodeEnvelopeSchema = z.object({
  node: NodeNameSchema,
  status: NodeStatusSchema,
  usage: UsageSchema,
  gaps: z.array(z.string()).optional(),
});
export type NodeEnvelope = z.infer<typeof NodeEnvelopeSchema>;

export type NodeOutput<T> = NodeEnvelope & { data?: T };

export const BudgetSchema = z.object({
  tokens: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  llmCalls: z.number().int().nonnegative(),
  wallclockMs: z.number().int().nonnegative(),
});
export type BudgetValue = z.infer<typeof BudgetSchema>;

export const PlanBudgetSchema = z.record(NodeNameSchema, BudgetSchema.partial());
export type PlanBudget = z.infer<typeof PlanBudgetSchema>;

/** 预算水位的三个可累计维度（wallclock 由状态机单独守卫）。 */
export interface BudgetUsage {
  tokens: number;
  toolCalls: number;
  llmCalls: number;
}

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
  /** M3 新增（只增不改，R-OBS-02）：本次调用命中的上下文缓存 tokens，用于验证缓存是否生效。 */
  cacheRead: z.number().int().nonnegative().optional(),
});
export type LedgerLine = z.infer<typeof LedgerLineSchema>;

/** 模型档位抽象（R-TYP-05）：业务代码只引用 strong / cheap，具体模型 id 只在 models 表里。 */
export type ModelTier = 'strong' | 'cheap';

/** provider 抽象（R-NOD-04：节点不直接碰网络，一律经注入的 provider）。 */
/** 一次 chat 调用的结果：原始 AssistantMessage + 从账本角度要用的用量。 */
export interface ScoutCompletion {
  readonly message: AssistantMessage;
  readonly tokens: number;
  readonly costCNY: number;
}

export interface ScoutChatRequest {
  readonly tier: ModelTier;
  readonly system: string;
  readonly messages: Message[];
  readonly tools: Tool[];
  /** 发起调用的节点名：dry-run provider 据此返回确定性结果，真 provider 忽略。 */
  readonly node?: NodeName;
}

export interface ScoutProvider {
  readonly name: string;
  chat(request: ScoutChatRequest): Promise<ScoutCompletion>;
}

export type LlmProvider = ScoutProvider;

/**
 * 架构 §4.1：状态名同样是流水线词汇（rihua 的 PLANNING... / chatbi 的 ASKED...），
 * core 只校验非空字符串；初始态与终态由 PipelineLayout 注入。
 */
export const StateNameSchema = z.string().min(1);
export type StateName = z.infer<typeof StateNameSchema>;

/** 架构 §4.3：结构化问题（返工指令的唯一输入，禁止自然语言"再改改"）。 */
export const IssueSeveritySchema = z.enum(['P0', 'P1', 'P2']);
export const ReviewIssueSchema = z.object({
  severity: IssueSeveritySchema,
  location: z.string().min(1),
  suggestion: z.string().min(1),
});
export type ReviewIssue = z.infer<typeof ReviewIssueSchema>;

export const ReviewVerdictSchema = z.enum(['pass', 'rework']);

/** 架构 §8.2：checkpoint = 幂等键（task_id+node+round）的落盘形态。 */
export const NodeCheckpointSchema = z.object({
  node: NodeNameSchema,
  round: z.number().int().positive(),
  status: NodeStatusSchema,
  outputPath: z.string().min(1),
  usage: UsageSchema,
  updatedAt: z.string().min(1),
  /**
   * M2-6 新增（只增不改）：Critic 的评审结论与结构化问题随 checkpoint 落盘，
   * 这样「评审完成 → 决策 → 返工」之间崩溃后重入不需要重跑模型也能拿到 verdict 与 issues。
   */
  verdict: ReviewVerdictSchema.optional(),
  issues: z.array(ReviewIssueSchema).optional(),
});

/** 架构 §8.1：state.json = 当前状态 + 各节点 checkpoint。 */
export const TaskStateSchema = z.object({
  taskId: z.string().min(1),
  state: StateNameSchema,
  startedAt: z.string().min(1),
  updatedAt: z.string().min(1),
  checkpoints: z.record(NodeNameSchema, NodeCheckpointSchema),
  /** M2-6 新增：当前设计/评审轮次（缺省视为 1，M1/M2-1~5 的 state.json 仍可读）。 */
  round: z.number().int().positive().optional(),
  /** M2-6 新增：是否已发生过降级（节点 degraded / 返工耗尽 / wallclock 兜底），最终报告状态头用。 */
  degraded: z.boolean().optional(),
  /** M2-6 新增：累积的缺口声明，供 final-report 的缺口清单（复跑时从 state 恢复）。 */
  gaps: z.array(z.string()).optional(),
  /** M2-6 新增：上一轮评审的结构化返工指令（Designer 返工时消费）。 */
  issues: z.array(ReviewIssueSchema).optional(),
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
export const EventNameSchema = z.enum([
  'state.transition',
  'node.reused',
  'budget.warning',
  'context.compacted',
]);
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
