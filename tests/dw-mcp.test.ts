import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDatabase } from '../src/mcp/dw/build-db.js';
import { DwDataSource } from '../src/mcp/dw/data-source.js';
import { createDwServer } from '../src/mcp/dw/server.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dw-mcp-'));
let client: Client;
let server: ReturnType<typeof createDwServer>;
let dataSource: DwDataSource;

beforeAll(async () => {
  const dbPath = path.join(tmpDir, 'mcp.duckdb');
  await buildDatabase(dbPath);
  dataSource = await DwDataSource.create({ dbPath });
  server = createDwServer(dataSource);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'dw-test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
}, 120_000);

afterAll(async () => {
  await client.close();
  await server.close();
  dataSource.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function callTool(name: string, args: Record<string, unknown>) {
  return client.callTool({ name, arguments: args });
}

function textOf(result: Awaited<ReturnType<typeof callTool>>): string {
  const content = result.content;
  if (!Array.isArray(content) || content.length === 0 || content[0]?.type !== 'text') {
    throw new Error('工具未返回 text content');
  }
  return content[0].text;
}

describe('mcp-dw 工具面（M4-4）', () => {
  it('恰好暴露三个只读工具，且没有裸 SQL 入口', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name).sort();
    expect(names).toEqual(['describe_metric', 'query_metric', 'search_metrics']);
    expect(names.some((name) => name.includes('sql'))).toBe(false);
  });

  it('search_metrics 只返回认证且角色可用的指标', async () => {
    const result = await callTool('search_metrics', {});
    const payload = JSON.parse(textOf(result)) as {
      metrics: { name: string; dimensionValues?: Record<string, string[]> }[];
    };
    expect(payload.metrics.length).toBeGreaterThanOrEqual(7);
    expect(payload.metrics.map((metric) => metric.name)).toContain('gmv');
    expect(payload.metrics.find((metric) => metric.name === 'gmv')?.dimensionValues?.category).toContain(
      '洗衣凝珠',
    );
  });

  it('describe_metric 返回口径与可提交的示例请求', async () => {
    const result = await callTool('describe_metric', { name: 'negative_review_rate' });
    const payload = JSON.parse(textOf(result)) as {
      metric: { expression: string };
      exampleRequest: { metric: string };
      dimensionValues: Record<string, string[]>;
    };
    expect(payload.metric.expression).toContain('negative_count');
    expect(payload.exampleRequest.metric).toBe('negative_review_rate');
    expect(payload.dimensionValues.category).toContain('洗衣凝珠');
  });

  it('query_metric 返回结果与证据链（queryId / 指标口径 / 生效过滤）', async () => {
    const result = await callTool('query_metric', {
      metric: 'gmv',
      dimensions: ['category'],
      timeRange: { start: '2025-01-01', end: '2025-12-31' },
    });
    const payload = JSON.parse(textOf(result)) as {
      rows: { category: string; value: number }[];
      evidence: { queryId: string; filters: { source: string }[]; metric: { name: string } };
    };
    expect(payload.rows.length).toBeGreaterThan(0);
    expect(payload.evidence.queryId).toHaveLength(12);
    expect(payload.evidence.metric.name).toBe('gmv');
    expect(payload.evidence.filters.some((filter) => filter.source === 'role')).toBe(true);
  });

  it('越权请求返回结构化错误而不是空结果（R-ERR-03）', async () => {
    const result = await callTool('query_metric', {
      metric: 'gmv',
      dimensions: ['region'],
      timeRange: { start: '2025-01-01', end: '2025-12-31' },
      filters: [{ dimension: 'region', values: ['西南'] }],
    });
    expect(result.isError).toBe(true);
    const payload = JSON.parse(textOf(result)) as { error: { code: string; message: string } };
    expect(payload.error.code).toBe('governance_scope');
    expect(payload.error.message).toContain('西南');
  });

  it('维度错配的值域校验：品类值填进 product → invalid_query 并提示 category', async () => {
    const result = await callTool('query_metric', {
      metric: 'units_sold',
      timeRange: { start: '2025-01-01', end: '2025-12-31' },
      filters: [{ dimension: 'product', values: ['洗衣凝珠'] }],
    });
    expect(result.isError).toBe(true);
    const payload = JSON.parse(textOf(result)) as { error: { code: string; message: string } };
    expect(payload.error.code).toBe('invalid_query');
    expect(payload.error.message).toContain('category');
  });
});
