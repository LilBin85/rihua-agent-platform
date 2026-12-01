import type { StreamFn, ThinkingLevel } from '@earendil-works/pi-agent-core';
import type { Api, AssistantMessage, Message, Model, Tool } from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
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
  /**
   * 用量统计新增（只增不改，R-OBS-02）：把输入/输出 token 落盘，才能算缓存命中率。
   * 语义对齐 pi-ai 的 Usage：`input` 已扣除 cacheRead/cacheWrite（见 openai-completions 的
   * `input = prompt_tokens - cacheRead - cacheWrite`），
   * 因此 `tokens`（=usage.totalTokens）= inputTokens + outputTokens + cacheRead + cacheWrite。
   * 旧账本行没有这两个字段，读取方按 0 处理，不报错。
   */
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
  /** M7-1 新增（只增不改）：关联 requests.jsonl 的唯一单次请求尝试标识。 */
  attemptId: z.string().min(1).optional(),
  /** M7-1 新增（只增不改）：本次尝试保守预扣的预算 token 上限。 */
  budgetTokens: z.number().int().nonnegative().optional(),
  /** M7-2：已派发的工具占用一个额度；崩溃恢复时不能断言执行结果。 */
  toolDispatch: z.enum(['dispatched', 'unknown']).optional(),
  /** M7-1 新增（只增不改）：缺少可靠实际用量时按保守预算估算结算。 */
  usageEstimated: z.boolean().optional(),
  /** M7-1 新增（只增不改）：未知实际用量时的保守估算成本，与实际 costCNY 分栏存放。 */
  estimatedCostCNY: z.number().nonnegative().optional(),
  /** M7-1 新增（只增不改）：实际耗用 token 是否超出本次预扣 budgetTokens。 */
  overrun: z.boolean().optional(),
});
export type LedgerLine = z.infer<typeof LedgerLineSchema>;

/** M7-1：requests.jsonl 预扣与结算日志公共基类（v=1）。 */
export const RequestJournalBaseSchema = z.object({
  v: z.literal(1),
  ts: z.string().min(1),
  taskId: z.string().min(1),
  node: NodeNameSchema,
  runId: z.string().min(1),
  requestId: z.string().min(1),
  attemptId: z.string().min(1),
});
export type RequestJournalBase = z.infer<typeof RequestJournalBaseSchema>;

const RequestReservedSchema = RequestJournalBaseSchema.extend({ state: z.literal('reserved') });

/** M7-1/M7-2：共用四态日志，旧模型预扣没有 kind 字段。 */
export const RequestJournalEntrySchema = z.discriminatedUnion('state', [
  z.discriminatedUnion('kind', [
    RequestReservedSchema.extend({
      kind: z.literal('llm').optional(),
      modelId: z.string().min(1),
      estimatedInputTokens: z.number().int().nonnegative(),
      maxOutputTokens: z.number().int().positive(),
      budgetTokens: z.number().int().positive(),
      estimatedCostCNY: z.number().nonnegative(),
      // M7-12：与工具预扣同构的 owner 身份。历史记录没有这两个字段时解析仍需通过，
      // 读取侧把"缺失"当未知处理（未知一律不回收，宁可少算也不误杀在途调用）。
      ownerPid: z.number().int().positive().optional(),
      ownerHostname: z.string().min(1).optional(),
    }),
    RequestReservedSchema.extend({
      kind: z.literal('tool'),
      name: z.string().min(1),
      ownerPid: z.number().int().positive(),
      ownerHostname: z.string().min(1),
    }),
  ]),
  RequestJournalBaseSchema.extend({
    state: z.literal('dispatching'),
  }),
  RequestJournalBaseSchema.extend({
    state: z.literal('settled'),
    ledgerStatus: z.enum(['ok', 'failed']),
  }),
  RequestJournalBaseSchema.extend({
    state: z.literal('released'),
    reason: z.string().min(1),
  }),
]);
export type RequestJournalEntry = z.infer<typeof RequestJournalEntrySchema>;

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

export interface AgentRuntimeBinding {
  readonly model: Model<Api>;
  readonly streamFn: StreamFn;
}

export interface HarnessRuntimeBinding {
  readonly modelRuntime: ModelRuntime;
  readonly getModelForTier: (tier: ModelTier) => {
    readonly model: Model<Api>;
    readonly thinkingLevel: ThinkingLevel;
  };
}

export interface ScoutProvider {
  readonly name: string;
  chat(request: ScoutChatRequest): Promise<ScoutCompletion>;
  agentRuntime?(tier: ModelTier): AgentRuntimeBinding;
  createHarnessRuntime?(context?: {
    readonly node?: NodeName;
    readonly isBudgetWarning?: () => boolean;
  }): Promise<HarnessRuntimeBinding> | HarnessRuntimeBinding;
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

/** 节点预算表在 state.json 里的落盘形态（M5-1：面板据此显示预算余量，R-TYP-06 只增不改）。 */
export const BudgetTableSchema = z.record(NodeNameSchema, BudgetSchema);

/**
 * M5.5-2 新增：统一入口的路由结论（自动分发时存在）。
 * 这里只约束"有一个路由结论"，具体意图词汇属应用层（core 不认识 research/chatbi）。
 */
export const RouteRecordSchema = z.object({
  intent: z.string().min(1),
  confidence: z.number().min(0).max(1),
  method: z.string().min(1),
  reason: z.string().min(1),
  matched: z.array(z.string()).optional(),
});
export type RouteRecord = z.infer<typeof RouteRecordSchema>;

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
  /** M5-1 新增：任务所属流水线（观测面板按此分栏；旧任务缺省视为未标注）。 */
  pipeline: z.string().min(1).optional(),
  /** M5-1 新增：任务输入描述（rihua 为命题、chatbi 为问题），面板显示"节点输入"用。 */
  input: z.string().min(1).optional(),
  /** M5-1 新增：本任务生效的节点预算表（面板显示"预算余量"的数据源）。 */
  budgets: BudgetTableSchema.optional(),
  /** M5.5-2 新增：统一入口的路由结论（自动分发时存在，面板据此展示"为什么分发到这里"）。 */
  route: RouteRecordSchema.optional(),
  /** M5.5-3 新增：会话 id 与轮次（单会话短期记忆；缺省视为独立单轮任务）。 */
  sessionId: z.string().min(1).optional(),
  turn: z.number().int().positive().optional(),
  /** M7-1 新增：预算策略版本（2 = 仅信任持久化预算表，禁止模型输出覆盖；缺省按历史规则迁移）。 */
  budgetPolicyVersion: z.literal(2).optional(),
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
  /** M5-3 新增（只增不改）：口径裁决建议落盘后发一条，面板时间线可见裁决理由。 */
  'caliber.arbitrated',
  /** M5.5-2 新增：统一入口的路由决策（面板说明"为什么分发到这条流水线"）。 */
  'route.decided',
  /** M5.5-3 新增：本轮注入了会话上文（面板可见"带上了上一轮"）。 */
  'session.context',
  /** M9-1 新增：主控调度器派发与完成子 Agent（仅增不改，R-OBS-02）。 */
  'subagent.dispatched',
  'subagent.completed',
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

/**
 * 运行时轨迹公共基类（M7-6）：落 tasks/{id}/trace.jsonl，严格 allowlist，
 * 仅记录受控关联键与统计元数据，严禁写入 prompt 正文、思考正文、工具原始参数/结果或实付费用。
 */
export const TraceBaseSchema = z.object({
  schemaVersion: z.literal(1),
  ts: z.string().min(1),
  taskId: z.string().min(1),
  node: NodeNameSchema,
  runId: z.string().min(1),
  round: z.number().int().positive().optional(),
  /** M9-1 新增（只增不改）：子 Agent 所属父级运行标识与父委托调用标识，串联调用树。 */
  parentRunId: z.string().min(1).optional(),
  parentToolCallId: z.string().min(1).optional(),
});
export type TraceBase = z.infer<typeof TraceBaseSchema>;

const TraceBudgetDimensionSchema = z.enum(['tokens', 'toolCalls', 'llmCalls', 'wallclockMs']);
const TraceCompactionReasonSchema = z.enum(['manual', 'threshold', 'overflow']);
const TraceCompactionSourceSchema = z.enum(['pi_native', 'deterministic']);

/** M7-6：版本化运行时轨迹判别联合（覆盖 7 域 14 种全小写点分 kind）。 */
export const TraceEntrySchema = z.discriminatedUnion('kind', [
  TraceBaseSchema.extend({
    kind: z.literal('agent.start'),
    modelId: z.string().min(1).optional(),
    thinkingLevel: z.string().min(1).optional(),
  }),
  TraceBaseSchema.extend({
    kind: z.literal('agent.end'),
    durationMs: z.number().int().nonnegative(),
    willRetry: z.boolean(),
    outcome: z.enum(['ok', 'error', 'aborted']),
  }),
  TraceBaseSchema.extend({
    kind: z.literal('turn.start'),
    turnIndex: z.number().int().positive(),
    requestId: z.string().min(1).optional(),
  }),
  TraceBaseSchema.extend({
    kind: z.literal('turn.end'),
    turnIndex: z.number().int().positive(),
    requestId: z.string().min(1).optional(),
    durationMs: z.number().int().nonnegative(),
    toolResultCount: z.number().int().nonnegative(),
    stopReason: z.string().min(1).optional(),
    isError: z.boolean(),
  }),
  TraceBaseSchema.extend({
    kind: z.literal('message.end'),
    role: z.enum(['user', 'assistant', 'toolResult', 'custom']),
    byteLength: z.number().int().nonnegative(),
    toolCallCount: z.number().int().nonnegative().optional(),
    hasThinking: z.boolean().optional(),
    modelId: z.string().min(1).optional(),
    stopReason: z.string().min(1).optional(),
    isError: z.boolean().optional(),
  }),
  TraceBaseSchema.extend({
    kind: z.literal('tool.start'),
    toolCallId: z.string().min(1),
    parentToolCallId: z.string().min(1).optional(),
    toolName: z.string().min(1),
    argKeys: z.array(z.string()).max(32),
    argsBytes: z.number().int().nonnegative(),
    argsSha256: z.string().length(64),
  }),
  TraceBaseSchema.extend({
    kind: z.literal('tool.end'),
    toolCallId: z.string().min(1),
    parentToolCallId: z.string().min(1).optional(),
    toolName: z.string().min(1),
    executed: z.boolean(),
    durationMs: z.number().int().nonnegative().optional(),
    isError: z.boolean(),
    resultBytes: z.number().int().nonnegative(),
  }),
  TraceBaseSchema.extend({
    kind: z.literal('policy.blocked'),
    target: z.enum(['tool', 'llm']),
    toolName: z.string().min(1).optional(),
    toolCallId: z.string().min(1).optional(),
    parentToolCallId: z.string().min(1).optional(),
    code: z.string().min(1),
    reason: z.string().min(1).max(200),
  }),
  TraceBaseSchema.extend({
    kind: z.literal('request.start'),
    requestId: z.string().min(1),
    attemptId: z.string().min(1),
    modelId: z.string().min(1),
    estimatedInputTokens: z.number().int().nonnegative(),
    maxOutputTokens: z.number().int().positive(),
  }),
  TraceBaseSchema.extend({
    kind: z.literal('request.end'),
    requestId: z.string().min(1),
    attemptId: z.string().min(1),
    modelId: z.string().min(1),
    status: z.enum(['ok', 'failed', 'aborted']),
    durationMs: z.number().int().nonnegative(),
    usageEstimated: z.boolean().optional(),
    overrun: z.boolean().optional(),
  }),
  TraceBaseSchema.extend({
    kind: z.literal('request.blocked'),
    requestId: z.string().min(1),
    attemptId: z.string().min(1),
    modelId: z.string().min(1),
    dimension: TraceBudgetDimensionSchema,
    limit: z.number().int().nonnegative(),
    estimatedInputTokens: z.number().int().nonnegative(),
  }),
  TraceBaseSchema.extend({
    kind: z.literal('request.retry'),
    source: z.enum(['agent', 'summarization']),
    attempt: z.number().int().positive(),
    maxAttempts: z.number().int().nonnegative(),
    delayMs: z.number().int().nonnegative(),
    reason: z.string().max(200).optional(),
  }),
  TraceBaseSchema.extend({
    kind: z.literal('compaction.start'),
    source: TraceCompactionSourceSchema,
    reason: TraceCompactionReasonSchema,
  }),
  TraceBaseSchema.extend({
    kind: z.literal('compaction.end'),
    source: TraceCompactionSourceSchema,
    reason: TraceCompactionReasonSchema,
    tokensBefore: z.number().int().nonnegative().optional(),
    tokensAfter: z.number().int().nonnegative().optional(),
    compactedCount: z.number().int().nonnegative().optional(),
    aborted: z.boolean(),
    willRetry: z.boolean(),
    isError: z.boolean(),
  }),
]);
export type TraceEntry = z.infer<typeof TraceEntrySchema>;
