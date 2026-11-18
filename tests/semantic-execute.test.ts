import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDatabase } from '../src/mcp/dw/build-db.js';
import { compileQuery } from '../src/mcp/dw/semantic/compile.js';
import { executeCompiled, openReadOnlyConnection } from '../src/mcp/dw/semantic/execute.js';
import { loadSemanticModel } from '../src/mcp/dw/semantic/model.js';
import type { DuckDBConnection } from '@duckdb/node-api';

const model = loadSemanticModel();
const ROLE = 'cn_analyst';
const TIME_RANGE = { start: '2025-01-01', end: '2025-12-31' };
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-exec-'));
let connection: DuckDBConnection;

beforeAll(async () => {
  const dbPath = path.join(tmpDir, 'exec.duckdb');
  await buildDatabase(dbPath);
  connection = await openReadOnlyConnection(dbPath);
}, 120_000);

afterAll(() => {
  connection.closeSync();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function raw(connection: DuckDBConnection, sql: string): Promise<Record<string, unknown>[]> {
  const result = await connection.run(sql);
  return (await result.getRowObjectsJson()) as Record<string, unknown>[];
}

describe('受控执行与 known-answer（M4-3）', () => {
  it('按品类聚合的 GMV 与手写 SQL 一致（角色过滤同样生效）', async () => {
    const compiled = compileQuery(
      model,
      { metric: 'gmv', dimensions: ['category'], timeRange: TIME_RANGE },
      ROLE,
    );
    const executed = await executeCompiled(connection, compiled);
    expect(executed.rowCount).toBeGreaterThan(0);

    const expected = await raw(
      connection,
      `SELECT dp.category AS category, ROUND(SUM(f.revenue), 2) AS value
       FROM fact_sales f
       JOIN dim_product dp ON f.product_key = dp.product_key
       JOIN dim_region dr ON f.region_key = dr.region_key
       WHERE f.date_key BETWEEN DATE '2025-01-01' AND DATE '2025-12-31'
         AND dr.region IN ('华东', '华南', '华北')
         AND dp.category IN ('洗衣凝珠', '洗衣液')
       GROUP BY 1 ORDER BY 1`,
    );

    expect(executed.rows.map((row) => row.category)).toEqual(expected.map((row) => row.category));
    for (const [index, row] of executed.rows.entries()) {
      expect(Number(row.value)).toBeCloseTo(Number(expected[index]?.value), 2);
    }
  });

  it('月粒度时间序列 12 行，环比由 SQL LAG 计算而不是后置近似', async () => {
    const compiled = compileQuery(
      model,
      { metric: 'gmv', granularity: 'month', comparison: 'mom', timeRange: TIME_RANGE },
      ROLE,
    );
    const executed = await executeCompiled(connection, compiled);
    expect(executed.rowCount).toBe(12);
    expect(executed.rows[0]?.period).toBe('2025-01');
    expect(executed.rows[0]?.previous_value).toBeNull();
    const first = Number(executed.rows[0]?.value);
    const second = Number(executed.rows[1]?.value);
    expect(Number(executed.rows[1]?.growth)).toBeCloseTo((second - first) / first, 4);
  });

  it('比率型指标值域 0–1，且与手写分子/分母一致', async () => {
    const compiled = compileQuery(
      model,
      {
        metric: 'negative_review_rate',
        dimensions: ['product'],
        timeRange: TIME_RANGE,
      },
      ROLE,
    );
    const executed = await executeCompiled(connection, compiled);
    expect(executed.rowCount).toBeGreaterThan(0);
    for (const row of executed.rows) {
      const value = Number(row.value);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }

    const expected = await raw(
      connection,
      `SELECT dp.product_name AS product,
              SUM(f.negative_count) / NULLIF(SUM(f.review_count), 0) AS value
       FROM fact_reviews f
       JOIN dim_product dp ON f.product_key = dp.product_key
       JOIN dim_region dr ON f.region_key = dr.region_key
       WHERE f.date_key BETWEEN DATE '2025-01-01' AND DATE '2025-12-31'
         AND dr.region IN ('华东', '华南', '华北')
         AND dp.category IN ('洗衣凝珠', '洗衣液')
       GROUP BY 1 ORDER BY 1`,
    );
    const expectedByProduct = new Map(expected.map((row) => [row.product, Number(row.value)]));
    for (const row of executed.rows) {
      expect(Number(row.value)).toBeCloseTo(expectedByProduct.get(row.product) ?? Number.NaN, 6);
    }
  });

  it('无可查询数据时聚合值返回 NULL（由上游 VALIDATING 转 gap，不冒充 0）', async () => {
    const compiled = compileQuery(
      model,
      { metric: 'gmv', timeRange: { start: '2023-01-01', end: '2023-12-31' } },
      ROLE,
    );
    const executed = await executeCompiled(connection, compiled);
    // 无 GROUP BY 的聚合在空区间返回 1 行且 value 为 NULL —— 空结果由上游显式转成 gap
    expect(executed.rowCount).toBe(1);
    expect(executed.rows[0]?.value).toBeNull();
  });
});
