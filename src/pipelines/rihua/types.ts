import { z } from 'zod';

/**
 * 契约唯一真源（R-TYP-02）：本文件所有 TS 类型均由 z.infer 派生。
 * 每个结构只在 `rihua-agent-architecture.md` 已有定义时才落地，不提前造字段。
 */

/** 架构 §4.2：节点名。M2-6 增加 finalize（代码节点，不做 LLM/tool 调用）。 */
export const NodeNameSchema = z.enum([
  'plan',
  'scout',
  'analyst',
  'designer',
  'critic',
  'finalize',
  'memory',
]);
export type NodeName = z.infer<typeof NodeNameSchema>;

/** 架构 §4.2：节点状态。degraded 视为可继续，failed 走 §9.3。 */
export const NodeStatusSchema = z.enum(['ok', 'degraded', 'failed']);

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

/** 架构 §9.2 预算四维（R-BUD-06：plan.json 可覆盖节点上限，但不得超过全局硬上限）。 */
export const BudgetSchema = z.object({
  tokens: z.number().int().nonnegative(),
  toolCalls: z.number().int().nonnegative(),
  llmCalls: z.number().int().nonnegative(),
  wallclockMs: z.number().int().nonnegative(),
});
export type BudgetValue = z.infer<typeof BudgetSchema>;

/** plan.json 的预算覆盖：按节点给部分维度（M2-7 新增字段，只增不改）。 */
export const PlanBudgetSchema = z.partialRecord(NodeNameSchema, BudgetSchema.partial());
export type PlanBudget = z.infer<typeof PlanBudgetSchema>;

/** Plan 输出的历史记忆回填（R-MEM-05：memoryId 与 text 由代码校验，不符即丢弃）。 */
export const PriorFindingSchema = z.object({
  memoryId: z.string().min(1),
  text: z.string().min(1),
});
export type PriorFinding = z.infer<typeof PriorFindingSchema>;

export const ResearchPlanSchema = z.object({
  topic: z.string().min(1),
  scope: ResearchScopeSchema,
  dataSources: z.array(DataSourceSchema).min(1),
  targetReviewCount: z.number().int().positive(),
  deliverables: z.array(z.string().min(1)).min(1),
  /** M2-7：可选的节点预算覆盖（合并时会被全局上限钳制）。 */
  budget: PlanBudgetSchema.optional(),
  /** M2.5：历史记忆回填（≤5 条；Plan 节点代码校验后保留，不符即丢弃并记 gap）。 */
  priorFindings: z.array(PriorFindingSchema).max(5).optional(),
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

/**
 * 架构 §5.2：Analyst 的代码聚类结果（模型不参与，聚类由代码算）。
 * sampleTexts 只存截断后的代表样本，不存全文（R-OBS-04 口径）。
 */
export const ClusterSchema = z.object({
  clusterId: z.number().int().nonnegative(),
  size: z.number().int().positive(),
  keywords: z.array(z.string().min(1)),
  ratingAvg: z.number().min(1).max(5),
  /** 差评占比（rating ≤ 2），0-1。 */
  negativeRatio: z.number().min(0).max(1),
  sourceIds: z.array(z.string().min(1)).min(1),
  sampleTexts: z.array(z.string().min(1)),
});
export type Cluster = z.infer<typeof ClusterSchema>;

/** 架构 §5.2：洞察三类——机会点 / 差评归因 / 需求优先级（skill 框架见 M2-3）。 */
export const InsightKindSchema = z.enum(['opportunity', 'negative_attribution', 'priority']);
export const InsightPrioritySchema = z.enum(['P0', 'P1', 'P2']);

/**
 * 一条洞察：statement 是结论，sourceIds 是它的数据出处（R-NOD-07：
 * 引用是否真实存在由代码校验，不靠模型自觉）。
 */
export const InsightSchema = z.object({
  id: z.string().min(1),
  kind: InsightKindSchema,
  statement: z.string().min(1),
  sourceIds: z.array(z.string().min(1)).min(1),
  priority: InsightPrioritySchema.optional(),
});
export type Insight = z.infer<typeof InsightSchema>;

/** Analyst 交给强模型的输出契约；空数据降级时 insights 允许为空。 */
export const InsightsSchema = z.object({
  summary: z.string().min(1),
  insights: z.array(InsightSchema),
});
export type Insights = z.infer<typeof InsightsSchema>;

/** 架构 §5.2：Analyst 节点的 data 契约（聚类 + 洞察一起进 checkpoint 校验）。 */
export const AnalystOutputSchema = z.object({
  clusters: z.array(ClusterSchema),
  insights: InsightsSchema,
});
export type AnalystOutput = z.infer<typeof AnalystOutputSchema>;

/** 架构 §8.1：Designer 的需求卡片（features.json 的元素，也是 prd.md 的需求清单）。 */
export const FeaturePrioritySchema = z.enum(['P0', 'P1', 'P2']);
export const FeatureSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().min(1),
  priority: FeaturePrioritySchema,
  userStory: z.string().min(1),
  acceptanceCriteria: z.array(z.string().min(1)).min(1),
  /** 追溯来源洞察 id（M2-5 引用覆盖率消费；数据缺口降级时允许为空）。 */
  insightIds: z.array(z.string()),
});
export type Feature = z.infer<typeof FeatureSchema>;

/**
 * 架构 §5.2：Designer 的 PRD 契约（prd.md 与 features.json 由同一份数据渲染，
 * 结构上保证两份产物不会互不相干）。
 */
export const PrdSchema = z.object({
  title: z.string().min(1),
  background: z.string().min(1),
  goals: z.array(z.string().min(1)).min(1),
  nonGoals: z.array(z.string().min(1)).min(1),
  features: z.array(FeatureSchema),
  risks: z.array(z.string().min(1)).min(1),
  metrics: z.array(z.string().min(1)).min(1),
  prototypeBrief: z.array(z.string().min(1)).min(1),
});
export type Prd = z.infer<typeof PrdSchema>;

/** features.json 的落盘形态（按轮次覆盖）。 */
export const FeaturesFileSchema = z.object({ features: z.array(FeatureSchema) });
export type FeaturesFile = z.infer<typeof FeaturesFileSchema>;

/** 架构 §4.3：结构化问题（返工指令的唯一输入，禁止自然语言"再改改"）。 */
export const IssueSeveritySchema = z.enum(['P0', 'P1', 'P2']);
export const ReviewIssueSchema = z.object({
  severity: IssueSeveritySchema,
  location: z.string().min(1),
  suggestion: z.string().min(1),
});
export type ReviewIssue = z.infer<typeof ReviewIssueSchema>;

/** 一条未通过溯源的表述（覆盖率 < 80% 时在评审报告里标「未经数据验证」）。 */
export const UnverifiedClaimSchema = z.object({
  location: z.string().min(1),
  statement: z.string().min(1),
});
export type UnverifiedClaim = z.infer<typeof UnverifiedClaimSchema>;

/** 引用覆盖率：由代码计算（R-NOD-07），模型不参与。 */
export const CitationCoverageSchema = z.object({
  totalClaims: z.number().int().nonnegative(),
  coveredClaims: z.number().int().nonnegative(),
  ratio: z.number().min(0).max(1),
  unverified: z.array(UnverifiedClaimSchema),
});
export type CitationCoverage = z.infer<typeof CitationCoverageSchema>;

/**
 * Critic 的模型输出契约 + 代码算出的 verdict（架构 §4.3 的三个返工触发条件
 * 一律由代码判定：评分阈值、覆盖率阈值、是否存在 P0）。
 */
export const CriticReviewSchema = z.object({
  /** 模型评审失败时降级为 null，避免用假分数冒充评审。 */
  score: z.number().min(0).max(5).nullable(),
  summary: z.string().min(1),
  issues: z.array(ReviewIssueSchema),
});
export type CriticReview = z.infer<typeof CriticReviewSchema>;

export const ReviewVerdictSchema = z.enum(['pass', 'rework']);
export const CriticOutputSchema = z.object({
  review: CriticReviewSchema,
  coverage: CitationCoverageSchema,
  verdict: ReviewVerdictSchema,
});
export type CriticOutput = z.infer<typeof CriticOutputSchema>;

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
  checkpoints: z.partialRecord(NodeNameSchema, NodeCheckpointSchema),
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

// ---------------------------------------------------------------------------
// M2.5 长期记忆（架构 §8.3 / 纪律 §17）
// ---------------------------------------------------------------------------

export const MemoryKindSchema = z.enum(['episode', 'insight', 'failure']);
export type MemoryKind = z.infer<typeof MemoryKindSchema>;

export const MemoryScopeSchema = z.object({
  category: z.string().min(1),
  region: z.string().min(1).optional(),
  audience: z.string().min(1).optional(),
});
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;

export const MemorySourceSchema = z.object({
  taskId: z.string().min(1),
  /** 相对任务目录的产物路径；writer 校验白名单与路径穿越（R-MEM-01）。 */
  path: z.string().min(1),
  sourceIds: z.array(z.string().min(1)).optional(),
});
export type MemorySource = z.infer<typeof MemorySourceSchema>;

/** 架构 §8.3 条目契约：时态失效不删除（R-MEM-03），历史条目 validTo 非空仍保留。 */
export const MemoryEntrySchema = z.object({
  v: z.literal(1),
  id: z.string().min(1),
  kind: MemoryKindSchema,
  key: z.string().min(1).max(40),
  scope: MemoryScopeSchema,
  text: z.string().min(1).max(400),
  confidence: z.number().min(0).max(1),
  importance: z.number().int().min(1).max(5),
  sources: z.array(MemorySourceSchema).min(1),
  validFrom: z.string().min(1),
  validTo: z.string().nullable(),
  supersedes: z.array(z.string().min(1)),
  supersededBy: z.string().min(1).optional(),
});
export type MemoryEntry = z.infer<typeof MemoryEntrySchema>;

/** LLM（MemoryWriter）产出的候选：模型不自证，校验归代码（裁决 #18，M2.5-3 消费）。 */
export const MemoryCandidateSchema = z.object({
  kind: MemoryKindSchema,
  key: z.string().max(40),
  text: z.string().max(400),
  confidence: z.number().min(0).max(1),
  importance: z.number().int().min(1).max(5),
  sourcePath: z.string().min(1),
  sourceIds: z.array(z.string()).optional(),
});
export type MemoryCandidate = z.infer<typeof MemoryCandidateSchema>;

export const MemoryCandidateListSchema = z.object({
  candidates: z.array(MemoryCandidateSchema).max(6),
});

/**
 * audit.jsonl 行（R-OBS-04：不写正文/PII）。
 * op=recall 记 ids/scores；write 记 ids；reject/skip/fail 记 reason 与计数。
 */
export const MemoryAuditLineSchema = z.object({
  v: z.literal(1),
  ts: z.string().min(1),
  op: z.enum(['recall', 'write', 'reject', 'skip', 'fail']),
  taskId: z.string().min(1),
  ids: z.array(z.string()).optional(),
  count: z.number().int().nonnegative().optional(),
  reason: z.string().min(1).optional(),
});
export type MemoryAuditLine = z.infer<typeof MemoryAuditLineSchema>;

/** memory/result.json 的形态（架构 §8.1：MemoryWriter 专属写区）。 */
export const MemoryWriteResultSchema = z.object({
  status: z.enum(['ok', 'degraded', 'failed']),
  reason: z.string().min(1).optional(),
  writtenIds: z.array(z.string()),
  rejected: z.array(z.object({ key: z.string(), reason: z.string() })),
  skipped: z.number().int().nonnegative(),
  supersededCount: z.number().int().nonnegative(),
});
export type MemoryWriteResult = z.infer<typeof MemoryWriteResultSchema>;
