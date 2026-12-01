import type { DuckDBConnection } from '@duckdb/node-api';
import type { DataAnalystQueryResult } from '../../src/agents/data-analyst/types.js';

/**
 * known-answer 独立复算（M4-6 / R-TST-05）：
 * 不复用语义层编译器，手写 SQL 重新算聚合值，用来校验答案里的数字。
 * 只覆盖可加型指标（GMV / 销量 / 订单量 / 评论数）；比率型指标由值域校验兜底。
 */

const ADDITIVE_METRICS: Record<string, { table: string; expression: string }> = {
  gmv: { table: 'fact_sales', expression: 'SUM(f.revenue)' },
  units_sold: { table: 'fact_sales', expression: 'SUM(f.units)' },
  order_count: { table: 'fact_sales', expression: 'SUM(f.order_count)' },
  review_count: { table: 'fact_reviews', expression: 'SUM(f.review_count)' },
};

const DIMENSION_COLUMNS: Record<string, string> = {
  product: 'p.product_name',
  category: 'p.category',
  region: 'r.region',
  channel: 'c.channel',
};

export function isAdditiveMetric(metric: string): boolean {
  return ADDITIVE_METRICS[metric] !== undefined;
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** 用与语义层无关的手写 SQL 复算同一时间/过滤条件下的总量。 */
export async function recomputeAggregate(
  connection: DuckDBConnection,
  result: DataAnalystQueryResult,
): Promise<number | null> {
  const metric = ADDITIVE_METRICS[result.evidence.metric.name];
  if (metric === undefined) return null;

  const joins = ['JOIN dim_product p ON f.product_key = p.product_key'];
  if (result.evidence.timeRange === undefined) return null;
  joins.push('JOIN dim_region r ON f.region_key = r.region_key');
  joins.push('JOIN dim_channel c ON f.channel_key = c.channel_key');

  const conditions = [
    `f.date_key BETWEEN DATE ${quote(result.evidence.timeRange.start)} AND DATE ${quote(result.evidence.timeRange.end)}`,
  ];
  for (const filter of result.evidence.filters) {
    const column = DIMENSION_COLUMNS[filter.dimension];
    if (column === undefined) continue;
    conditions.push(`${column} IN (${filter.values.map(quote).join(', ')})`);
  }

  const sql = `SELECT ${metric.expression} AS value FROM ${metric.table} f ${joins.join(' ')} WHERE ${conditions.join(' AND ')}`;
  const rows = (await (await connection.run(sql)).getRowObjectsJson()) as { value?: number | null }[];
  const value = rows[0]?.value;
  return value === null || value === undefined ? null : Number(value);
}
