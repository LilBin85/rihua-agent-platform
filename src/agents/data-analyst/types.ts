import { z } from 'zod';

/**
 * 数据问数子 Agent（`data-analyst`）独立领域契约（R-TYP-01 / R-TYP-02 / R-LAY-08）：
 * 不依赖 `pipelines/` 或 `mcp/`，由 Zod schema 作为唯一真源派生全部持久化类型。
 */

export const DataAnalystToolErrorCodeSchema = z.enum([
  'governance_scope',
  'metric_forbidden',
  'unknown_metric',
  'invalid_query',
]);
export type DataAnalystToolErrorCode = z.infer<typeof DataAnalystToolErrorCodeSchema>;

/** 语义工具层受控错误：装配层负责把数据源异常转为此错误后透传给子 Agent。 */
export class DataAnalystToolError extends Error {
  constructor(
    readonly code: DataAnalystToolErrorCode | (string & {}),
    message: string,
  ) {
    super(message);
    this.name = 'DataAnalystToolError';
  }
}

export const DataAnalystMetricItemSchema = z.object({
  name: z.string().min(1),
  label: z.string().min(1),
  description: z.string().min(1),
  aliases: z.array(z.string()).optional(),
  unit: z.string().min(1),
  dimensions: z.array(z.string()),
  dimensionValues: z.record(z.string(), z.array(z.string())).optional(),
  time: z.object({
    column: z.string().min(1),
    granularities: z.array(z.string()),
    default: z.string().min(1),
  }),
});
export type DataAnalystMetricItem = z.infer<typeof DataAnalystMetricItemSchema>;

export const QueryTimeRangeSchema = z.object({
  start: z.string().min(1),
  end: z.string().min(1),
});
export type QueryTimeRange = z.infer<typeof QueryTimeRangeSchema>;

export const QueryEffectiveFilterSchema = z.object({
  dimension: z.string().min(1),
  values: z.array(z.string()),
  source: z.string().min(1),
});
export type QueryEffectiveFilter = z.infer<typeof QueryEffectiveFilterSchema>;

export const QueryEvidenceMetricSchema = z.object({
  name: z.string().min(1),
  label: z.string().min(1),
  description: z.string().min(1),
  expression: z.string().min(1),
  unit: z.string().min(1),
  table: z.string().min(1).optional(),
});
export type QueryEvidenceMetric = z.infer<typeof QueryEvidenceMetricSchema>;

export const QueryEvidenceSchema = z.object({
  queryId: z.string().min(1),
  role: z.string().min(1),
  metric: QueryEvidenceMetricSchema,
  dimensions: z.array(z.string()),
  granularity: z.string().min(1).optional(),
  timeRange: QueryTimeRangeSchema,
  filters: z.array(QueryEffectiveFilterSchema),
  comparison: z.string().min(1).optional(),
});
export type QueryEvidence = z.infer<typeof QueryEvidenceSchema>;

export const DataAnalystQueryResultSchema = z.object({
  rows: z.array(z.record(z.string(), z.unknown())),
  rowCount: z.number().int().nonnegative(),
  evidence: QueryEvidenceSchema,
  sql: z.string().optional(),
  note: z.string().optional(),
});
export type DataAnalystQueryResult = z.infer<typeof DataAnalystQueryResultSchema>;

export interface DataAnalystSearchResult {
  readonly metrics: readonly DataAnalystMetricItem[];
  readonly note?: string;
}

/** `data-analyst` 可调用的只读语义层工具集（结构兼容数仓数据源，无任何裸 SQL 入口）。 */
export interface DataAnalystToolset {
  searchMetrics(input: { keyword?: string }): DataAnalystSearchResult | Promise<DataAnalystSearchResult>;
  describeMetric(input: { name: string }): unknown;
  queryMetric(input: unknown): Promise<DataAnalystQueryResult>;
  prepareQueryMetric?(input: unknown): () => Promise<DataAnalystQueryResult>;
  prepareDescribeMetric?(input: { name: string }): () => unknown;
}

export interface DataAnalystSpecOptions {
  readonly toolset: DataAnalystToolset;
}

/** 查询结果代码校验问题契约：仅由代码判定，模型不得自评（R-NOD-07）。 */
export const QueryValidationIssueCodeSchema = z.enum([
  'empty_result',
  'null_values',
  'unit_mismatch',
  'growth_jump',
]);
export type QueryValidationIssueCode = z.infer<typeof QueryValidationIssueCodeSchema>;

export const QueryValidationIssueSchema = z.object({
  code: QueryValidationIssueCodeSchema,
  location: z.string().min(1),
  suggestion: z.string().min(1),
  correctable: z.boolean(),
});
export type QueryValidationIssue = z.infer<typeof QueryValidationIssueSchema>;

export const QueryValidationOutcomeSchema = z.object({
  ok: z.boolean(),
  gaps: z.array(z.string()),
  issues: z.array(QueryValidationIssueSchema),
  outsideCoverage: z.boolean().optional(),
  requestedTimeRange: QueryTimeRangeSchema.optional(),
  dataThrough: z.string().min(1).optional(),
});
export type QueryValidationOutcome = z.infer<typeof QueryValidationOutcomeSchema>;

export const PersistedQueryRecordSchema = DataAnalystQueryResultSchema.extend({
  validation: QueryValidationOutcomeSchema,
});
export type PersistedQueryRecord = z.infer<typeof PersistedQueryRecordSchema>;

export const DeniedQueryInfoSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
});
export type DeniedQueryInfo = z.infer<typeof DeniedQueryInfoSchema>;

export const DataQueriesFileSchema = z.object({
  v: z.literal(1),
  queries: z.array(PersistedQueryRecordSchema),
  denied: DeniedQueryInfoSchema.optional(),
  gaps: z.array(z.string()),
  selfCorrectionRounds: z.number().int().nonnegative(),
  rawSqlRejected: z.number().int().nonnegative(),
});
export type DataQueriesFile = z.infer<typeof DataQueriesFileSchema>;
