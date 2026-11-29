import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import { afterAll, describe, expect, it } from 'vitest';
import { buildDatabase, generateStarModel } from '../src/mcp/dw/build-db.js';
import { loadSemanticModel, parseSemanticModel } from '../src/mcp/dw/semantic/model.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-schema-'));

afterAll(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('指标字典 YAML（M4-2）', () => {
  it('仓库内的 semantic-model.yaml 通过 schema 与引用完整性校验', () => {
    const model = loadSemanticModel();
    expect(model.synthetic).toBe(true);
    expect(model.metrics.length).toBeGreaterThanOrEqual(5);
    expect(model.metrics.some((metric) => metric.expression.includes('/'))).toBe(true); // 比率型指标
    expect(model.metrics.every((metric) => metric.time.granularities.length > 0)).toBe(true);
    expect(model.roles[0]?.scope.length).toBeGreaterThanOrEqual(2);
  });

  it('非时间维度都有取值域、取值跨维度不重复、role scope 落在取值域内', () => {
    const model = loadSemanticModel();
    for (const dimension of model.dimensions) {
      if (dimension.timeKey === true) {
        expect(dimension.values).toBeUndefined();
      } else {
        expect(dimension.values?.length ?? 0).toBeGreaterThan(0);
      }
    }
    const allValues = model.dimensions.flatMap((dimension) => dimension.values ?? []);
    expect(new Set(allValues).size).toBe(allValues.length);
    for (const role of model.roles) {
      for (const scope of role.scope) {
        const dimension = model.dimensions.find((item) => item.name === scope.dimension);
        for (const value of scope.values) {
          expect(dimension?.values).toContain(value);
        }
      }
    }
  });

  it('引用未知维度 / 未认证指标时拒绝装配', () => {
    const base = loadSemanticModel();
    const brokenDimension = structuredClone(base);
    brokenDimension.metrics[0]!.dimensions.push('nope');
    expect(() => parseSemanticModel(brokenDimension)).toThrow(/未知维度/);

    const brokenMetric = structuredClone(base);
    brokenMetric.metrics[0]!.certified = false;
    expect(() => parseSemanticModel(brokenMetric)).toThrow(/未认证指标/);
  });
});

describe('DuckDB 星型模型构建（M4-2）', () => {
  it('固定种子生成的数据确定（同种子两次结果一致）', () => {
    const first = generateStarModel(42);
    const second = generateStarModel(42);
    expect(first.sales.length).toBe(second.sales.length);
    expect(first.sales[1234]).toEqual(second.sales[1234]);
  });

  it('两次建库得到相同的行数与指标 checksum', async () => {
    const firstPath = path.join(tmpRoot, 'first.duckdb');
    const secondPath = path.join(tmpRoot, 'second.duckdb');
    const firstCounts = await buildDatabase(firstPath);
    const secondCounts = await buildDatabase(secondPath);

    expect(firstCounts).toEqual(secondCounts);
    expect(firstCounts['fact_sales']).toBeGreaterThan(10_000);
    expect(firstCounts['fact_reviews']).toBe(firstCounts['fact_sales']);
    expect(await checksum(firstPath)).toEqual(await checksum(secondPath));
  }, 120_000);

  it('维表覆盖可用于治理演示的越权取值（西南 / 柔顺剂），且 YAML 取值域与维表一致', async () => {
    const dbPath = path.join(tmpRoot, 'scope.duckdb');
    await buildDatabase(dbPath);
    const instance = await DuckDBInstance.create(dbPath, { access_mode: 'READ_ONLY' });
    const connection = await instance.connect();
    try {
      const regions = await rows(connection, 'SELECT DISTINCT region FROM dim_region ORDER BY region');
      const categories = await rows(connection, 'SELECT DISTINCT category FROM dim_product ORDER BY category');
      const products = await rows(connection, 'SELECT DISTINCT product_name FROM dim_product ORDER BY product_name');
      const channels = await rows(connection, 'SELECT DISTINCT channel FROM dim_channel ORDER BY channel');
      expect(regions.map((row) => row.region)).toContain('西南');
      expect(categories.map((row) => row.category)).toContain('柔顺剂');

      const model = loadSemanticModel();
      const valuesOf = (name: string): string[] =>
        model.dimensions.find((dimension) => dimension.name === name)?.values ?? [];
      const sorted = (values: readonly string[]): string[] => [...values].sort();
      expect(sorted(valuesOf('product'))).toEqual(products.map((row) => row.product_name));
      expect(sorted(valuesOf('category'))).toEqual(categories.map((row) => row.category));
      expect(sorted(valuesOf('region'))).toEqual(regions.map((row) => row.region));
      expect(sorted(valuesOf('channel'))).toEqual(channels.map((row) => row.channel));
    } finally {
      connection.closeSync();
      instance.closeSync();
    }
  }, 120_000);
});

async function checksum(dbPath: string): Promise<Record<string, unknown>> {
  const instance = await DuckDBInstance.create(dbPath, { access_mode: 'READ_ONLY' });
  const connection = await instance.connect();
  try {
    const sales = await rows(
      connection,
      'SELECT ROUND(SUM(revenue), 2) AS gmv, SUM(units) AS units, COUNT(*) AS rows FROM fact_sales',
    );
    const reviews = await rows(
      connection,
      'SELECT SUM(review_count) AS reviews, SUM(negative_count) AS negative FROM fact_reviews',
    );
    return { ...sales[0], ...reviews[0] };
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

async function rows(
  connection: DuckDBConnection,
  sql: string,
): Promise<Record<string, unknown>[]> {
  const result = await connection.run(sql);
  return (await result.getRowObjectsJson()) as Record<string, unknown>[];
}
