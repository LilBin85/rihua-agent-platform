import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  DEFAULT_REVIEW_LIMIT,
  DEFAULT_REVIEW_OFFSET,
  DEFAULT_TREND_MONTHS,
  getCompetitorSpecs,
  getManifest,
  listReviews,
  querySalesTrend,
} from './data-source.js';

/**
 * mcp-rihua-data：只读 stdio MCP server（架构 §6.1）。
 * 三个工具全部只读，不回写任何外部平台（R-LAY-04）。
 */

const SERVER_INFO = { name: 'mcp-rihua-data', version: '0.1.0' } as const;

/** 统一把查询结果包成 MCP text content：数据原样给模型，note 承载空结果说明。 */
function toTextContent(result: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
}

export function createRihuaDataServer(): McpServer {
  const server = new McpServer(SERVER_INFO);

  server.registerTool(
    'list_reviews',
    {
      title: '按品类分页查询评论',
      description:
        '从本地模拟评论数据集按品类（可选平台）分页读取评论，只读。返回 items/total，每条带 sourceId 供溯源。无数据时 items 为空数组并在 note 说明原因。',
      inputSchema: {
        category: z.string().min(1).describe('品类，如「洗衣凝珠」「洗衣液」'),
        platform: z.enum(['jd', 'tmall']).optional().describe('平台，缺省返回全部平台'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .default(DEFAULT_REVIEW_LIMIT)
          .describe(`每页条数，默认 ${DEFAULT_REVIEW_LIMIT}`),
        offset: z
          .number()
          .int()
          .min(0)
          .default(DEFAULT_REVIEW_OFFSET)
          .describe(`分页偏移，默认 ${DEFAULT_REVIEW_OFFSET}`),
      },
    },
    async (args) => toTextContent(listReviews(args)),
  );

  server.registerTool(
    'get_competitor_specs',
    {
      title: '查询竞品参数',
      description:
        '从本地竞品参数表读取规格与宣称点，只读。传 sku 返回单条，缺省返回全量清单；无匹配时 items 为空数组并在 note 列出可用 SKU。',
      inputSchema: {
        sku: z.string().min(1).optional().describe('竞品 SKU，缺省返回全量清单'),
      },
    },
    async (args) => toTextContent(getCompetitorSpecs(args.sku)),
  );

  server.registerTool(
    'query_sales_trend',
    {
      title: '查询销量趋势（模拟数据）',
      description:
        '⚠️ 模拟数据：本工具返回的销量数字为演示用模拟值，不代表任何真实销售。按 SKU（可选区域）返回最近 N 个月的销量序列，只读，按月份升序。',
      inputSchema: {
        sku: z.string().min(1).describe('竞品 SKU，如「RB-4IN1-30」'),
        region: z.string().min(1).optional().describe('区域，如「华东」，缺省返回全部区域'),
        months: z
          .number()
          .int()
          .min(1)
          .max(36)
          .default(DEFAULT_TREND_MONTHS)
          .describe(`返回最近几个月，默认 ${DEFAULT_TREND_MONTHS}`),
      },
    },
    async (args) => toTextContent(querySalesTrend(args)),
  );

  return server;
}

async function main(): Promise<void> {
  const manifest = getManifest();
  process.stderr.write(
    `[mcp-rihua-data] ${manifest.datasetName}｜${manifest.source}｜generatedAt=${manifest.generatedAt}\n`,
  );
  const server = createRihuaDataServer();
  await server.connect(new StdioServerTransport());
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && path.resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectRun()) {
  await main();
}
