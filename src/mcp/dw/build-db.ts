import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DuckDBInstance, type DuckDBConnection, type DuckDBValue } from '@duckdb/node-api';

/**
 * DuckDB 星型模型构建（M4-2）。
 *
 * 数据是**确定性模拟数据**（R-DAT-02：脚本与指标字典都标注 synthetic）：
 * 固定种子 42，日期 × 产品 × 区域 × 渠道，2024-01-01 ~ 2025-12-31。
 * 同一份代码重复执行两次，指标结果必须完全一致（门禁判据）。
 */

export const DB_PATH = path.resolve(process.cwd(), 'data/dw/rihua.duckdb');
export const DATA_SEED = 42;
export const DATA_START = '2024-01-01';
export const DATA_END = '2025-12-31';

const PRODUCTS = [
  { key: 1, sku: 'RB-4IN1-30', name: '凝珠四合一 30颗', category: '洗衣凝珠', band: '中端', price: 69.9 },
  { key: 2, sku: 'RB-8IN1-50', name: '凝珠八合一 50颗', category: '洗衣凝珠', band: '中高端', price: 119.9 },
  { key: 3, sku: 'RB-MINI-20', name: '凝珠迷你装 20颗', category: '洗衣凝珠', band: '入门', price: 39.9 },
  { key: 4, sku: 'LD-PRO-2L', name: '洗衣液 除菌款 2L', category: '洗衣液', band: '中端', price: 49.9 },
  { key: 5, sku: 'LD-BABY-1L', name: '洗衣液 婴童款 1L', category: '洗衣液', band: '中高端', price: 59.9 },
  { key: 6, sku: 'SF-FLORAL-1L', name: '柔顺剂 花香型 1L', category: '柔顺剂', band: '中端', price: 29.9 },
  { key: 7, sku: 'SF-ANTI-1L', name: '柔顺剂 抗静电 1L', category: '柔顺剂', band: '中高端', price: 39.9 },
] as const;

const REGIONS = ['华东', '华南', '华北', '西南'] as const;
const CHANNELS = ['线上', '线下'] as const;

/** mulberry32：小而确定的 PRNG，避免引入依赖（R-SIM-07）。 */
function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

function eachDate(start: string, end: string): string[] {
  const dates: string[] = [];
  const cursor = new Date(`${start}T00:00:00Z`);
  const stop = new Date(`${end}T00:00:00Z`);
  while (cursor <= stop) {
    dates.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

/** 季节因子：双 11 / 618 / 春节前后走高，其余月份平稳（确定性，不用随机）。 */
function seasonFactor(month: number): number {
  if (month === 6) return 1.35;
  if (month === 11) return 1.8;
  if (month === 2) return 0.85;
  if (month === 12) return 1.15;
  return 1;
}

interface FactSalesRow {
  date: string;
  productKey: number;
  regionKey: number;
  channelKey: number;
  units: number;
  revenue: number;
  orderCount: number;
}

interface FactReviewsRow {
  date: string;
  productKey: number;
  regionKey: number;
  channelKey: number;
  reviewCount: number;
  negativeCount: number;
  ratingSum: number;
}

export interface StarModel {
  dates: string[];
  sales: FactSalesRow[];
  reviews: FactReviewsRow[];
}

/** 纯函数生成星型模型数据（可单测确定性，不碰 DuckDB）。 */
export function generateStarModel(seed: number = DATA_SEED): StarModel {
  const random = createRandom(seed);
  const dates = eachDate(DATA_START, DATA_END);
  const sales: FactSalesRow[] = [];
  const reviews: FactReviewsRow[] = [];

  for (const date of dates) {
    const month = Number(date.slice(5, 7));
    for (const product of PRODUCTS) {
      // 凝珠是主力品类：基础日销高于洗衣液/柔顺剂
      const categoryBase = product.category === '洗衣凝珠' ? 90 : product.category === '洗衣液' ? 55 : 25;
      for (let regionIndex = 0; regionIndex < REGIONS.length; regionIndex += 1) {
        const regionFactor = [1.25, 1.15, 0.95, 0.65][regionIndex] ?? 1;
        for (const [channelIndex, channel] of CHANNELS.entries()) {
          const channelFactor = channel === '线上' ? 1.35 : 0.75;
          const noise = 0.85 + random() * 0.3;
          const units = Math.max(
            0,
            Math.round(categoryBase * regionFactor * channelFactor * seasonFactor(month) * noise),
          );
          const unitPrice = product.price * (0.92 + random() * 0.16);
          const revenue = round2(units * unitPrice);
          const avgUnitsPerOrder = channel === '线上' ? 1.6 : 2.2;
          const orderCount = Math.max(1, Math.ceil(units / avgUnitsPerOrder));
          sales.push({
            date,
            productKey: product.key,
            regionKey: regionIndex + 1,
            channelKey: channelIndex + 1,
            units,
            revenue,
            orderCount,
          });

          const reviewRate = 0.04 + random() * 0.03;
          const reviewCount = Math.round(units * reviewRate);
          const negativeRatio = (product.category === '洗衣凝珠' ? 0.09 : 0.05) + random() * 0.04;
          const negativeCount = Math.round(reviewCount * negativeRatio);
          // 评分 = 5 - 差评占比带来的扣分；范围严格落在 1–5
          const ratingAvg = Math.min(5, Math.max(1, 5 - negativeRatio * 8));
          reviews.push({
            date,
            productKey: product.key,
            regionKey: regionIndex + 1,
            channelKey: channelIndex + 1,
            reviewCount,
            negativeCount,
            ratingSum: round2(reviewCount * ratingAvg),
          });
        }
      }
    }
  }

  return { dates, sales, reviews };
}

const DDL = `
CREATE TABLE dim_date (date_key DATE PRIMARY KEY, year INTEGER, month INTEGER, day INTEGER, quarter INTEGER);
CREATE TABLE dim_product (product_key INTEGER PRIMARY KEY, sku VARCHAR, product_name VARCHAR, category VARCHAR, price_band VARCHAR, list_price DOUBLE);
CREATE TABLE dim_region (region_key INTEGER PRIMARY KEY, region VARCHAR);
CREATE TABLE dim_channel (channel_key INTEGER PRIMARY KEY, channel VARCHAR);
CREATE TABLE fact_sales (date_key DATE, product_key INTEGER, region_key INTEGER, channel_key INTEGER, units BIGINT, revenue DOUBLE, order_count BIGINT);
CREATE TABLE fact_reviews (date_key DATE, product_key INTEGER, region_key INTEGER, channel_key INTEGER, review_count BIGINT, negative_count BIGINT, rating_sum DOUBLE);
`;

const BATCH_SIZE = 500;

async function insertRows(
  connection: DuckDBConnection,
  table: string,
  columns: number,
  rows: readonly (readonly DuckDBValue[])[],
): Promise<void> {
  for (let offset = 0; offset < rows.length; offset += BATCH_SIZE) {
    const batch = rows.slice(offset, offset + BATCH_SIZE);
    const placeholders = batch.map(() => `(${Array.from({ length: columns }, () => '?').join(', ')})`).join(', ');
    await connection.run(`INSERT INTO ${table} VALUES ${placeholders}`, batch.flat());
  }
}

/** 建库：覆盖写 DB_PATH。返回各表行数供 CLI/测试断言。 */
export async function buildDatabase(dbPath: string = DB_PATH): Promise<Record<string, number>> {
  const model = generateStarModel();
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.rmSync(dbPath, { force: true });

  const instance = await DuckDBInstance.create(dbPath);
  const connection = await instance.connect();
  try {
    for (const statement of DDL.trim().split(';').map((part) => part.trim()).filter(Boolean)) {
      await connection.run(statement);
    }

    const dateRows = model.dates.map((date) => {
      const [year, month, day] = date.split('-').map(Number) as [number, number, number];
      return [date, year, month, day, Math.ceil(month / 3)];
    });
    await insertRows(connection, 'dim_date', 5, dateRows);
    await insertRows(
      connection,
      'dim_product',
      6,
      PRODUCTS.map((product) => [product.key, product.sku, product.name, product.category, product.band, product.price]),
    );
    await insertRows(connection, 'dim_region', 2, REGIONS.map((region, index) => [index + 1, region]));
    await insertRows(connection, 'dim_channel', 2, CHANNELS.map((channel, index) => [index + 1, channel]));
    await insertRows(
      connection,
      'fact_sales',
      7,
      model.sales.map((row) => [
        row.date,
        row.productKey,
        row.regionKey,
        row.channelKey,
        row.units,
        row.revenue,
        row.orderCount,
      ]),
    );
    await insertRows(
      connection,
      'fact_reviews',
      7,
      model.reviews.map((row) => [
        row.date,
        row.productKey,
        row.regionKey,
        row.channelKey,
        row.reviewCount,
        row.negativeCount,
        row.ratingSum,
      ]),
    );

    const counts: Record<string, number> = {};
    for (const table of ['dim_date', 'dim_product', 'dim_region', 'dim_channel', 'fact_sales', 'fact_reviews']) {
      const result = await connection.run(`SELECT COUNT(*) AS count FROM ${table}`);
      const row = (await result.getRowObjectsJson())[0];
      counts[table] = Number(row?.count ?? 0);
    }
    return counts;
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

async function main(): Promise<void> {
  const counts = await buildDatabase();
  const instance = await DuckDBInstance.create(DB_PATH, { access_mode: 'READ_ONLY' });
  const connection = await instance.connect();
  try {
    const sales = (
      await (
        await connection.run(
          'SELECT ROUND(SUM(revenue), 2) AS gmv, SUM(units) AS units, SUM(order_count) AS orders FROM fact_sales',
        )
      ).getRowObjectsJson()
    )[0];
    const reviews = (
      await (
        await connection.run(
          'SELECT SUM(review_count) AS reviews, SUM(negative_count) AS negative FROM fact_reviews',
        )
      ).getRowObjectsJson()
    )[0];
    process.stdout.write(
      `${JSON.stringify({ dbPath: DB_PATH, counts, checksum: { ...sales, ...reviews } }, null, 2)}\n`,
    );
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && path.resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectRun()) {
  await main();
}
