import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createRihuaDataServer } from '../src/mcp/rihua-data/server.js';
import { getManifest, loadDataset } from '../src/mcp/rihua-data/data-source.js';
import type { CompetitorSpec, QueryResult, Review, SalesPoint } from '../src/mcp/rihua-data/types.js';

/**
 * 三工具各一组用例。经 MCP 协议（InMemoryTransport）真实调用，
 * 证明的是「工具可被 MCP 客户端调用」，而不只是内部函数可跑。
 */

let client: Client;
let close: () => Promise<void>;

beforeEach(async () => {
  const server = createRihuaDataServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  close = async () => {
    await client.close();
    await server.close();
  };
});

afterEach(async () => {
  await close();
});

async function callTool(
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content;
  if (!Array.isArray(content) || content.length === 0) {
    throw new Error('工具未返回 content');
  }
  const first = content[0];
  if (first === undefined || first.type !== 'text') {
    throw new Error('工具返回的首个 content 不是 text');
  }
  return JSON.parse(first.text) as unknown;
}

describe('mcp-rihua-data 工具清单', () => {
  it('恰好暴露三个只读工具', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'get_competitor_specs',
      'list_reviews',
      'query_sales_trend',
    ]);
  });

  it('query_sales_trend 的描述显式标注模拟数据（R-DAT-02）', async () => {
    const { tools } = await client.listTools();
    const trend = tools.find((tool) => tool.name === 'query_sales_trend');
    expect(trend?.description).toContain('模拟数据');
  });
});

describe('数据集自检：manifest 不得与实际文件漂移（R-DAT-02）', () => {
  it('manifest 声明的条数与实际加载条数一致', () => {
    const manifest = getManifest();
    const actual = loadDataset();
    const declared = (name: string) =>
      manifest.files.find((file) => file.name === name)?.records;

    expect(declared('reviews.jsonl')).toBe(actual.reviews.length);
    expect(declared('competitor-specs.json')).toBe(actual.specs.length);
    expect(declared('sales-trend.json')).toBe(actual.trend.length);
  });

  it('manifest 的星级分布与实际评论一致', () => {
    const manifest = getManifest();
    const actual = loadDataset();
    const counted: Record<string, number> = {};
    for (const review of actual.reviews) {
      const key = String(review.rating);
      counted[key] = (counted[key] ?? 0) + 1;
    }
    expect(counted).toEqual(manifest.coverage.ratingDistribution);
  });
});

describe('工具 1：list_reviews', () => {
  it('按品类返回分页结果，每条带 sourceId', async () => {
    const result = (await callTool('list_reviews', {
      category: '洗衣凝珠',
      limit: 5,
      offset: 0,
    })) as QueryResult<Review>;

    expect(result.total).toBe(120);
    expect(result.items).toHaveLength(5);
    for (const review of result.items) {
      expect(review.sourceId).toMatch(/^(jd|tmall)-2024-\d{4}$/);
      expect(review.category).toBe('洗衣凝珠');
    }
  });

  it('offset 生效，且可按平台过滤', async () => {
    const page1 = (await callTool('list_reviews', {
      category: '洗衣凝珠',
      limit: 5,
      offset: 0,
    })) as QueryResult<Review>;
    const page2 = (await callTool('list_reviews', {
      category: '洗衣凝珠',
      limit: 5,
      offset: 5,
    })) as QueryResult<Review>;
    expect(page1.items[0]?.sourceId).not.toBe(page2.items[0]?.sourceId);

    const jdOnly = (await callTool('list_reviews', {
      category: '洗衣凝珠',
      platform: 'jd',
      limit: 50,
      offset: 0,
    })) as QueryResult<Review>;
    expect(jdOnly.total).toBe(60);
    expect(jdOnly.items.every((review) => review.platform === 'jd')).toBe(true);
  });

  it('品类无数据时返回空数组 + note，不抛异常（R-ERR-03）', async () => {
    const result = (await callTool('list_reviews', {
      category: '洗发水',
      limit: 10,
      offset: 0,
    })) as QueryResult<Review>;

    expect(result.items).toEqual([]);
    expect(result.total).toBe(0);
    expect(result.note).toContain('无匹配评论');
    expect(result.note).toContain('洗衣凝珠');
  });
});

describe('工具 2：get_competitor_specs', () => {
  it('给 sku 返回单条参数', async () => {
    const result = (await callTool('get_competitor_specs', {
      sku: 'RB-4IN1-30',
    })) as QueryResult<CompetitorSpec>;

    expect(result.total).toBe(1);
    expect(result.items[0]?.title).toBe('四合一洗衣凝珠 30 颗装');
    expect(result.items[0]?.keyClaims.length).toBeGreaterThan(0);
  });

  it('不给 sku 返回全量清单', async () => {
    const result = (await callTool('get_competitor_specs', {})) as QueryResult<CompetitorSpec>;
    expect(result.total).toBe(6);
    expect(result.items.map((spec) => spec.sku)).toContain('RB-BABY-24');
  });

  it('sku 不存在时返回空数组 + 可用 SKU 提示', async () => {
    const result = (await callTool('get_competitor_specs', {
      sku: 'NOT-EXIST',
    })) as QueryResult<CompetitorSpec>;

    expect(result.items).toEqual([]);
    expect(result.note).toContain('NOT-EXIST');
    expect(result.note).toContain('RB-4IN1-30');
  });
});

describe('工具 3：query_sales_trend', () => {
  it('默认返回最近 6 个月，按月份升序', async () => {
    const result = (await callTool('query_sales_trend', {
      sku: 'RB-4IN1-30',
      region: '华东',
    })) as QueryResult<SalesPoint>;

    expect(result.items).toHaveLength(6);
    expect(result.items.map((point) => point.month)).toEqual([
      '2026-06',
      '2026-07',
      '2026-08',
      '2026-09',
      '2026-10',
      '2026-11',
    ]);
    expect(result.items.every((point) => point.region === '华东')).toBe(true);
  });

  it('months 参数生效，且始终返回末尾窗口', async () => {
    const result = (await callTool('query_sales_trend', {
      sku: 'RB-4IN1-30',
      region: '华东',
      months: 3,
    })) as QueryResult<SalesPoint>;

    expect(result.items.map((point) => point.month)).toEqual([
      '2026-09',
      '2026-10',
      '2026-11',
    ]);
  });

  it('note 恒定声明模拟数据（R-DAT-02）', async () => {
    const result = (await callTool('query_sales_trend', {
      sku: 'RB-BABY-24',
    })) as QueryResult<SalesPoint>;
    expect(result.note).toContain('模拟数据');
  });

  it('sku 无数据时返回空数组 + note，不抛异常', async () => {
    const result = (await callTool('query_sales_trend', {
      sku: 'NOT-EXIST',
    })) as QueryResult<SalesPoint>;

    expect(result.items).toEqual([]);
    expect(result.total).toBe(0);
    expect(result.note).toContain('RB-4IN1-30');
  });
});
