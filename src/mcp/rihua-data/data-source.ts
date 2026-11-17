import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  type CompetitorSpec,
  CompetitorSpecSchema,
  type DatasetManifest,
  type QueryResult,
  type Review,
  ReviewSchema,
  type SalesPoint,
  SalesPointSchema,
} from './types.js';

/**
 * 数据层：只读加载 `data/` 下的数据集并做过滤/分页/切片。
 * 本模块不含 IO 之外的逻辑，不做任何写入（R-LAY-04）。
 */

/** src/mcp/rihua-data/ → 仓库根 → data/ */
export const DEFAULT_DATA_DIR = fileURLToPath(new URL('../../../data/', import.meta.url));

/** 与工具签名一致的默认值，集中一处（R-TYP-04）。 */
export const DEFAULT_REVIEW_LIMIT = 50;
export const DEFAULT_REVIEW_OFFSET = 0;
export const DEFAULT_TREND_MONTHS = 6;

function readJsonFile<T>(file: string, schema: z.ZodType<T>): T {
  const raw = fs.readFileSync(file, 'utf8');
  return schema.parse(JSON.parse(raw));
}

function readJsonlFile<T>(file: string, schema: z.ZodType<T>): T[] {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => schema.parse(JSON.parse(line)));
}

/** 数据集在进程启动时一次性读入内存；文件缺失或格式不符立即失败（不静默降级）。 */
export function loadDataset(dataDir: string = DEFAULT_DATA_DIR): {
  reviews: Review[];
  specs: CompetitorSpec[];
  trend: SalesPoint[];
  manifest: DatasetManifest;
} {
  return {
    reviews: readJsonlFile(path.join(dataDir, 'reviews.jsonl'), ReviewSchema),
    specs: readJsonFile(path.join(dataDir, 'competitor-specs.json'), z.array(CompetitorSpecSchema)),
    trend: readJsonFile(path.join(dataDir, 'sales-trend.json'), z.array(SalesPointSchema)),
    manifest: readJsonFile(
      path.join(dataDir, 'dataset-manifest.json'),
      z.object({
        datasetName: z.string(),
        source: z.string(),
        isSynthetic: z.boolean(),
        generatedAt: z.string(),
        files: z.array(z.object({ name: z.string(), records: z.number() })),
        coverage: z.record(z.string(), z.array(z.string())),
        notes: z.array(z.string()),
      }),
    ),
  };
}

const dataset = loadDataset();

export interface ListReviewsInput {
  category: string;
  platform?: string;
  limit?: number;
  offset?: number;
}

/** 工具 1：按品类（可选平台）分页查询评论。 */
export function listReviews(input: ListReviewsInput): QueryResult<Review> {
  const limit = input.limit ?? DEFAULT_REVIEW_LIMIT;
  const offset = input.offset ?? DEFAULT_REVIEW_OFFSET;
  const matched = dataset.reviews.filter(
    (review) =>
      review.category === input.category &&
      (input.platform === undefined || review.platform === input.platform),
  );

  if (matched.length === 0) {
    return {
      items: [],
      total: 0,
      note: `模拟数据集内无匹配评论（category=${input.category}${input.platform === undefined ? '' : `, platform=${input.platform}`}）；可查询的品类：${[...new Set(dataset.reviews.map((r) => r.category))].join('、')}`,
    };
  }

  return { items: matched.slice(offset, offset + limit), total: matched.length };
}

/** 工具 2：查竞品参数；不给 sku 则返回全量清单。 */
export function getCompetitorSpecs(sku?: string): QueryResult<CompetitorSpec> {
  if (sku === undefined) {
    return { items: dataset.specs, total: dataset.specs.length };
  }
  const matched = dataset.specs.filter((spec) => spec.sku === sku);
  if (matched.length === 0) {
    return {
      items: [],
      total: 0,
      note: `未找到 SKU=${sku} 的竞品参数；可用 SKU：${dataset.specs.map((s) => s.sku).join('、')}`,
    };
  }
  return { items: matched, total: matched.length };
}

export interface QuerySalesTrendInput {
  sku: string;
  region?: string;
  months?: number;
}

/** 工具 3：查销量趋势（模拟数据）。返回最近 months 个月，按月份升序。 */
export function querySalesTrend(input: QuerySalesTrendInput): QueryResult<SalesPoint> {
  const months = input.months ?? DEFAULT_TREND_MONTHS;
  const matched = dataset.trend.filter(
    (point) =>
      point.sku === input.sku && (input.region === undefined || point.region === input.region),
  );

  if (matched.length === 0) {
    return {
      items: [],
      total: 0,
      note: `模拟数据集内无 SKU=${input.sku}${input.region === undefined ? '' : `、region=${input.region}`} 的销量记录；可用 SKU：${[...new Set(dataset.trend.map((p) => p.sku))].join('、')}`,
    };
  }

  const sorted = [...matched].sort((a, b) => a.month.localeCompare(b.month));
  const windowed = sorted.slice(Math.max(0, sorted.length - months));
  return {
    items: windowed,
    total: matched.length,
    note: `销量为模拟数据（非真实销售），共 ${matched.length} 条记录，本次返回最近 ${windowed.length} 个月`,
  };
}

/** 供 server 启动时输出数据集声明（R-DAT-02）。 */
export function getManifest(): DatasetManifest {
  return dataset.manifest;
}
