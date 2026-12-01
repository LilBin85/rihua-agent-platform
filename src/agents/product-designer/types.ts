import { z } from 'zod';
import { ReviewIssueSchema } from '../../core/types.js';

/**
 * product-designer Zod 契约唯一真源（R-TYP-02）：
 * 所有结构类型均由 z.infer 派生，零手写重复接口，零 any（R-TYP-01）。
 */

export const InsightKindSchema = z.enum(['opportunity', 'negative_attribution', 'priority']);
export type InsightKind = z.infer<typeof InsightKindSchema>;

export const InsightPrioritySchema = z.enum(['P0', 'P1', 'P2']);
export type InsightPriority = z.infer<typeof InsightPrioritySchema>;

export const InsightSchema = z.object({
  id: z.string().min(1),
  kind: InsightKindSchema,
  statement: z.string().min(1),
  /** 无评论数据时允许空数组；存在评论数据时由覆盖率代码校验真实存在。 */
  sourceIds: z.array(z.string().min(1)),
  priority: InsightPrioritySchema.optional(),
});
export type Insight = z.infer<typeof InsightSchema>;

export const InsightsSchema = z.object({
  summary: z.string().min(1),
  insights: z.array(InsightSchema),
});
export type Insights = z.infer<typeof InsightsSchema>;

export const FeaturePrioritySchema = z.enum(['P0', 'P1', 'P2']);
export type FeaturePriority = z.infer<typeof FeaturePrioritySchema>;

export const FeatureSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().min(1),
  priority: FeaturePrioritySchema,
  userStory: z.string().min(1),
  /** 由 checkPrd12Rules 代码校验 >= 1 条并返回结构化自修 issue。 */
  acceptanceCriteria: z.array(z.string().min(1)),
  insightIds: z.array(z.string().min(1)),
});
export type Feature = z.infer<typeof FeatureSchema>;

export const PrdSchema = z.object({
  title: z.string().min(1),
  /** 由 checkPrd12Rules 代码校验章节完整性（C-01..C-12），允许空值进入工具以产出结构化 issues。 */
  background: z.string(),
  goals: z.array(z.string()),
  nonGoals: z.array(z.string()),
  features: z.array(FeatureSchema),
  risks: z.array(z.string()),
  metrics: z.array(z.string()),
  prototypeBrief: z.array(z.string()),
});
export type Prd = z.infer<typeof PrdSchema>;

export const SubmitResearchReportInputSchema = z.object({
  summary: z.string().min(1),
  insights: z.array(InsightSchema),
  prd: PrdSchema,
});
export type SubmitResearchReportInput = z.infer<typeof SubmitResearchReportInputSchema>;

export const UnverifiedClaimSchema = z.object({
  location: z.string().min(1),
  statement: z.string().min(1),
});
export type UnverifiedClaim = z.infer<typeof UnverifiedClaimSchema>;

export const InvalidInsightSourceSchema = z.object({
  insightId: z.string().min(1),
  invalidSourceIds: z.array(z.string()),
});
export type InvalidInsightSource = z.infer<typeof InvalidInsightSourceSchema>;

export const CitationCoverageSchema = z.object({
  totalClaims: z.number().int().nonnegative(),
  coveredClaims: z.number().int().nonnegative(),
  ratio: z.number().min(0).max(1),
  unverified: z.array(UnverifiedClaimSchema),
  invalidInsightSources: z.array(InvalidInsightSourceSchema),
});
export type CitationCoverage = z.infer<typeof CitationCoverageSchema>;

export const ChecklistItemResultSchema = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  pass: z.boolean(),
  note: z.string().optional(),
});
export type ChecklistItemResult = z.infer<typeof ChecklistItemResultSchema>;

export const PrdChecklistResultSchema = z.object({
  items: z.array(ChecklistItemResultSchema),
  passedCount: z.number().int().nonnegative(),
  totalCount: z.number().int().positive(),
});
export type PrdChecklistResult = z.infer<typeof PrdChecklistResultSchema>;

export const ReportValidationResultSchema = z.object({
  passed: z.boolean(),
  hasReviewData: z.boolean(),
  issues: z.array(ReviewIssueSchema),
  coverage: CitationCoverageSchema,
  checklist: PrdChecklistResultSchema,
  gaps: z.array(z.string()),
});
export type ReportValidationResult = z.infer<typeof ReportValidationResultSchema>;

// ---------------------------------------------------------------------------
// 上游只读窄消费 Schema（严禁跨子 Agent import，R-LAY-08）
// ---------------------------------------------------------------------------

/** 只读消费 `raw/reviews.jsonl`：提取可信 sourceId 集合与计数。 */
export const UpstreamReviewRowSchema = z.object({
  sourceId: z.string().min(1),
  platform: z.string().min(1).optional(),
  category: z.string().min(1).optional(),
  rating: z.number().min(1).max(5).optional(),
  text: z.string().optional(),
});
export type UpstreamReviewRow = z.infer<typeof UpstreamReviewRowSchema>;

const UpstreamMetricMetaSchema = z.object({
  name: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  expression: z.string().optional(),
  unit: z.string().min(1),
});

const UpstreamFilterSchema = z.object({
  dimension: z.string().min(1),
  values: z.array(z.string()),
  source: z.string().min(1),
});

export const UpstreamQueryEvidenceSchema = z.object({
  queryId: z.string().min(1),
  role: z.string().min(1),
  metric: UpstreamMetricMetaSchema,
  dimensions: z.array(z.string()).default([]),
  granularity: z.string().min(1).optional(),
  timeRange: z.object({ start: z.string().min(1), end: z.string().min(1) }),
  filters: z.array(UpstreamFilterSchema).default([]),
  comparison: z.string().min(1).optional(),
});

const UpstreamQueryValidationSchema = z.object({
  ok: z.boolean(),
  gaps: z.array(z.string()).default([]),
  issues: z
    .array(
      z.object({
        code: z.string().min(1),
        location: z.string().min(1),
        suggestion: z.string().min(1),
        correctable: z.boolean(),
      }),
    )
    .default([]),
});

export const UpstreamQueryRecordSchema = z.object({
  rows: z.array(z.record(z.string(), z.unknown())),
  rowCount: z.number().int().nonnegative().optional(),
  evidence: UpstreamQueryEvidenceSchema,
  sql: z.string().optional(),
  note: z.string().optional(),
  validation: UpstreamQueryValidationSchema.optional(),
});
export type UpstreamQueryRecord = z.infer<typeof UpstreamQueryRecordSchema>;

/** 只读消费 `data/queries.json`：按语义层产物原样渲染事实表。 */
export const UpstreamDataQueriesSchema = z.object({
  v: z.literal(1),
  queries: z.array(UpstreamQueryRecordSchema),
  denied: z.object({ code: z.string().min(1), message: z.string().min(1) }).optional(),
  gaps: z.array(z.string()).default([]),
  selfCorrectionRounds: z.number().int().nonnegative().default(0),
  rawSqlRejected: z.number().int().nonnegative().default(0),
});
export type UpstreamDataQueries = z.infer<typeof UpstreamDataQueriesSchema>;
