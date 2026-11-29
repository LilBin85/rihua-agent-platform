import { z } from 'zod';

/**
 * 语义层契约唯一真源（R-TYP-02）：
 * - `SemanticModelSchema`：指标字典 YAML 的形态（指标 / 维度 / join path / 时间行为 / 角色范围）
 * - `QueryDslSchema`：问数 Agent 能提交的结构化查询（不含 SQL，这是"不写裸 SQL"的契约级保证）
 */

/** SQL 标识符白名单：YAML 与 DSL 里的名字只能由小写字母/数字/下划线组成，杜绝注入。 */
const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

/** 指标表达式只允许 f.<列> 的聚合与四则运算；分号、注释、子查询一律拒收。 */
const SAFE_EXPRESSION = /^[\sA-Za-z0-9_().,*+\-/]*$/;

export const GranularitySchema = z.enum(['day', 'month', 'quarter', 'year']);
export type Granularity = z.infer<typeof GranularitySchema>;

export const DimensionSchema = z.object({
  name: z.string().regex(IDENTIFIER),
  label: z.string().min(1),
  table: z.string().regex(IDENTIFIER),
  /** 该维度在查询结果里的显示列（如 dim_product.category）。 */
  identifier: z.string().regex(IDENTIFIER),
  /**
   * 维度 canonical 取值域（非时间维度必填，时间维度不声明）。
   * 用于 F1/F2：注入理解/工具提示词，并在编译期做值域校验与越权判定。
   */
  values: z.array(z.string().min(1)).min(1).optional(),
  /** join path：事实表外键 → 维表主键。 */
  join: z.object({
    factKey: z.string().regex(IDENTIFIER),
    dimKey: z.string().regex(IDENTIFIER),
  }),
  timeKey: z.boolean().optional(),
});
export type Dimension = z.infer<typeof DimensionSchema>;

export const MetricSchema = z.object({
  name: z.string().regex(IDENTIFIER),
  label: z.string().min(1),
  description: z.string().min(1),
  /**
   * 业务口语别名（M5-3）：口径多义检测的输入。
   * 同一别名出现在多个指标上 = "多口径词"，由 chatbi 的代码算候选、模型在候选内裁决。
   */
  aliases: z.array(z.string().min(1)).default([]),
  certified: z.boolean(),
  /** 指标所属事实表（一个查询只允许一个事实表，避免跨粒度聚合）。 */
  table: z.string().regex(IDENTIFIER),
  /** 聚合表达式，形如 `SUM(f.revenue)` 或 `SUM(f.a) / NULLIF(SUM(f.b), 0)`。 */
  expression: z.string().min(1).regex(SAFE_EXPRESSION),
  unit: z.enum(['CNY', 'count', 'ratio', 'score']),
  /** 可用的非时间维度（时间行为由 time 子契约描述，不重复列举）。 */
  dimensions: z.array(z.string().regex(IDENTIFIER)).min(1),
  time: z.object({
    column: z.string().regex(IDENTIFIER),
    granularities: z.array(GranularitySchema).min(1),
    default: GranularitySchema,
  }),
});
export type Metric = z.infer<typeof MetricSchema>;

/** 角色范围：演示单角色；约束在编译期注入 WHERE（蓝图 §3.3 的 compile-time governance）。 */
export const RoleSchema = z.object({
  name: z.string().regex(IDENTIFIER),
  label: z.string().min(1),
  metrics: z.array(z.string().regex(IDENTIFIER)).min(1),
  scope: z
    .array(
      z.object({
        dimension: z.string().regex(IDENTIFIER),
        values: z.array(z.string().min(1)).min(1),
      }),
    )
    .min(1),
});
export type Role = z.infer<typeof RoleSchema>;

export const SemanticModelSchema = z.object({
  version: z.literal(1),
  synthetic: z.boolean(),
  source: z.string().min(1),
  dimensions: z.array(DimensionSchema).min(1),
  metrics: z.array(MetricSchema).min(1),
  roles: z.array(RoleSchema).min(1),
});
export type SemanticModel = z.infer<typeof SemanticModelSchema>;

/** 问数 Agent 能提交的全部参数：没有 sql / rawSql / query 字段。 */
export const DslFilterSchema = z.object({
  dimension: z.string().regex(IDENTIFIER),
  values: z.array(z.string().min(1)).min(1).max(50),
});

export const QueryDslSchema = z.object({
  metric: z.string().regex(IDENTIFIER),
  dimensions: z.array(z.string().regex(IDENTIFIER)).max(3).default([]),
  /** 有粒度即按时间分组（时间序列）；缺省为单期聚合。 */
  granularity: GranularitySchema.optional(),
  timeRange: z.object({
    start: z.iso.date(),
    end: z.iso.date(),
  }),
  filters: z.array(DslFilterSchema).max(5).default([]),
  /** 时间行为：环比（LAG 1）/ 同比（LAG 12），仅允许无维度的时间序列。 */
  comparison: z.enum(['mom', 'yoy']).optional(),
  limit: z.number().int().min(1).max(200).default(50),
});
export type QueryDsl = z.infer<typeof QueryDslSchema>;

/** 编译期治理违规（越权），由上层转成 DENIED，而不是静默返回空结果（R-ERR-03）。 */
export class GovernanceError extends Error {
  constructor(
    readonly code: 'governance_scope' | 'metric_forbidden' | 'unknown_metric' | 'invalid_query',
    message: string,
  ) {
    super(message);
    this.name = 'GovernanceError';
  }
}
