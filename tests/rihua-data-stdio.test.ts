import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

/**
 * 进程级验收：把 server 作为**独立子进程**拉起，走真实 stdio 传输调用三个工具。
 * 与 rihua-data-mcp.test.ts（InMemoryTransport）互补：
 * 那份证明工具逻辑与协议注册正确，这份证明「独立 stdio server」这个交付形态成立。
 */

const repoRoot = path.resolve(import.meta.dirname, '..');

let client: Client;
let stderrText = '';

beforeAll(async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', path.join(repoRoot, 'src/mcp/rihua-data/server.ts')],
    cwd: repoRoot,
    stderr: 'pipe',
  });
  const stderrStream = transport.stderr;
  stderrStream?.on('data', (chunk: Buffer) => {
    stderrText += chunk.toString('utf8');
  });

  client = new Client({ name: 'stdio-smoke-client', version: '0.0.0' });
  await client.connect(transport);
});

afterAll(async () => {
  await client.close();
});

async function callTool(
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const result = await client.callTool({ name, arguments: args });
  const content = result.content;
  if (!Array.isArray(content) || content.length === 0) {
    throw new Error('工具未返回 content');
  }
  const first = content[0];
  if (first === undefined || first.type !== 'text') {
    throw new Error('工具返回的首个 content 不是 text');
  }
  return JSON.parse(first.text) as Record<string, unknown>;
}

describe('mcp-rihua-data 独立 stdio server', () => {
  it('三个工具都能被真实客户端调用并返回带 sourceId / sku 的数据', async () => {
    const reviews = await callTool('list_reviews', { category: '洗衣凝珠', limit: 3 });
    const reviewItems = reviews.items as { sourceId: string }[];
    expect(reviewItems).toHaveLength(3);
    expect(reviewItems[0]?.sourceId).toBeTruthy();

    const specs = await callTool('get_competitor_specs', { sku: 'RB-4IN1-30' });
    const specItems = specs.items as { sku: string }[];
    expect(specItems[0]?.sku).toBe('RB-4IN1-30');

    const trend = await callTool('query_sales_trend', { sku: 'RB-4IN1-30', months: 2 });
    const trendItems = trend.items as { month: string }[];
    expect(trendItems).toHaveLength(2);
    expect(String(trend.note)).toContain('模拟数据');
  });

  it('启动时在 stderr 声明数据集来源（R-DAT-02）', () => {
    expect(stderrText).toContain('模拟数据');
    expect(stderrText).toContain('rihua-data 演示数据集');
  });
});
