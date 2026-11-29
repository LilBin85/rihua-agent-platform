import { z } from 'zod';

/**
 * 数据中台读模型契约（指标字典 / 数仓统计 / 使用热度 / 图表聚合）。
 *
 * 为什么不放 `core/`：这些形状全部带本平台业务词（指标、品类、角色范围），
 * core 零业务逻辑（R-LAY-01）。为什么不放 `pipelines/`：面板与前端都要 import 它，
 * 而面板不得 import `pipelines/`（R-LAY-09）。依赖方向：panel -> contracts；本文件只依赖 zod。
 *
 * `SemanticDocSchema` 是语义层 YAML 的**运行时校验**契约：面板自行解析 YAML（不 import mcp/*），
 * 漏字段必须给可定位的校验错误，而不是让 `undefined` 在下游变成 500。
 * 其余 schema 目前只用来导出形状（数据由本仓代码自己产生，无需二次校验）。
 */

/** 语义层里的非空文本字段：空串与缺字段都要在解析期失败。 */
const Text = z.string().min(1);
const TextList = z.array(Text);

/** 从聚合表达式里取物理列名（只认 `f.<列>` 形式，与语义层表达式的约定一致）。 */
function expressionColumns(expression: string): string[] {
  const found = new Set<string>();
  for (const match of expression.matchAll(/\bf\.([a-z_][a-z0-9_]*)/g)) {
    if (match[1] !== undefined) found.add(match[1]);
  }
  return [...found];
}

/**
 * 指标字典条目。`columns`（血缘字段清单）不写在 YAML 里，由表达式派生，
 * 因此这里用 transform：输入是 YAML 原样，输出就是面板要的 DTO。
 */
export const MetricDocSchema = z
  .object({
    name: Text,
    label: Text,
    description: Text,
    expression: Text,
    unit: Text,
    aliases: TextList.default([]),
    dimensions: TextList,
    certified: z.boolean().default(false),
    table: Text,
    time: z.object({ column: Text, granularities: TextList, default: Text }),
  })
  .transform((metric) => ({ ...metric, columns: expressionColumns(metric.expression) }));
export type MetricDoc = z.infer<typeof MetricDocSchema>;

export const DimensionDocSchema = z.object({
  name: Text,
  label: Text,
  table: Text,
  identifier: Text,
  join: z.object({ factKey: Text, dimKey: Text }),
  timeKey: z.boolean().default(false),
});
export type DimensionDoc = z.infer<typeof DimensionDocSchema>;

export const RoleDocSchema = z.object({
  name: Text,
  label: Text,
  metrics: TextList,
  scope: z.array(z.object({ dimension: Text, values: TextList })),
});
export type RoleDoc = z.infer<typeof RoleDocSchema>;

export const SemanticDocSchema = z.object({
  synthetic: z.boolean().default(false),
  source: Text,
  metrics: z.array(MetricDocSchema),
  dimensions: z.array(DimensionDocSchema),
  roles: z.array(RoleDocSchema),
});
export type SemanticDoc = z.infer<typeof SemanticDocSchema>;

/** 解析语义层 YAML 原样数据；失败时给出字段级可读错误（面板 500 直接展示它）。 */
export function parseSemanticDoc(raw: unknown): SemanticDoc {
  const result = SemanticDocSchema.safeParse(raw);
  if (!result.success) throw new Error(`语义层模型校验失败：${z.prettifyError(result.error)}`);
  return result.data;
}

export const TableStatSchema = z.object({
  table: z.string(),
  rows: z.number(),
  columns: z.array(z.object({ name: z.string(), type: z.string() })),
  /** 前 3 行样例（帮读者确认"这张表是什么"）。 */
  sample: z.array(z.record(z.string(), z.unknown())),
  /** 关键列空值率（0–1），数据质量的最小事实。 */
  nullRate: z.object({ column: z.string(), ratio: z.number() }).optional(),
});
export type TableStat = z.infer<typeof TableStatSchema>;

export const WarehouseStatsSchema = z.object({
  available: z.boolean(),
  note: z.string().optional(),
  tables: z.array(TableStatSchema),
  dateRange: z.object({ min: z.string(), max: z.string() }).optional(),
});
export type WarehouseStats = z.infer<typeof WarehouseStatsSchema>;

export const MetricUsageSchema = z.object({
  /** 统计到的已作答任务数（含问数每次口径的出现次数）。 */
  totalAnswers: z.number(),
  byMetric: z.array(z.object({ name: z.string(), count: z.number() })),
});
export type MetricUsage = z.infer<typeof MetricUsageSchema>;

export const OverviewMetricRefSchema = z.object({
  metric: z.string(),
  label: z.string(),
  unit: z.string(),
});
export type OverviewMetricRef = z.infer<typeof OverviewMetricRefSchema>;

export const OverviewSeriesSchema = z.object({
  label: z.string(),
  values: z.array(z.number()),
});
export type OverviewSeries = z.infer<typeof OverviewSeriesSchema>;

/** 展示层聚合：图上数字的统计范围必须与实际口径一致（scopeNote 随图展示）。 */
export const DataOverviewSchema = z.object({
  available: z.boolean(),
  note: z.string().optional(),
  scopeNote: z.string(),
  range: z.object({ start: z.string(), end: z.string() }),
  radar: z.object({ dimensions: z.array(OverviewMetricRefSchema), series: z.array(OverviewSeriesSchema) }),
  trend: z.object({
    metric: z.string(),
    label: z.string(),
    unit: z.string(),
    periods: z.array(z.string()),
    series: z.array(OverviewSeriesSchema),
  }),
});
export type DataOverview = z.infer<typeof DataOverviewSchema>;