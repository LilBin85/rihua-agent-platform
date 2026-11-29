import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { DwDataSource, type DwOptions } from './data-source.js';
import { GovernanceError, QueryDslSchema } from './semantic/schema.js';

/**
 * mcp-dw：只读的指标/查询 MCP server（M4-4）。
 *
 * 工具面刻意保持很小：发现指标、看口径、按结构化请求查询。
 * 没有 `execute_sql` 之类的入口——问数 Agent 不写裸 SQL 是契约级保证，不是提示词约束。
 */

const SERVER_INFO = { name: 'mcp-dw', version: '0.1.0' } as const;

function toTextContent(result: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
}

function toErrorContent(error: GovernanceError) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify({ error: { code: error.code, message: error.message } }) }],
    isError: true,
  };
}

export function createDwServer(dataSource: DwDataSource): McpServer {
  const server = new McpServer(SERVER_INFO);

  server.registerTool(
    'search_metrics',
    {
      title: '搜索认证指标',
      description:
        '按关键词搜索当前角色可用的认证指标（只返回 certified=true），返回指标名/口径/单位/可用维度及其取值域/时间粒度。不传关键词返回全部。',
      inputSchema: {
        keyword: z.string().optional().describe('关键词（匹配指标名/中文名/口径描述）'),
      },
    },
    async (args) => toTextContent(dataSource.searchMetrics(args.keyword)),
  );

  server.registerTool(
    'describe_metric',
    {
      title: '查看指标口径',
      description:
        '返回单个指标的完整口径：定义、聚合表达式、可用维度及其取值域、时间行为，以及一个可直接提交给 query_metric 的示例请求。',
      inputSchema: {
        name: z.string().min(1).describe('指标名，如 gmv / units_sold / negative_review_rate'),
      },
    },
    async (args) => {
      try {
        return toTextContent(dataSource.describeMetric(args.name));
      } catch (error) {
        if (error instanceof GovernanceError) return toErrorContent(error);
        throw error;
      }
    },
  );

  server.registerTool(
    'query_metric',
    {
      title: '按语义层查询指标',
      description:
        '用结构化请求查询一个认证指标（不接受 SQL）。参数只有指标名、维度、时间范围/粒度、过滤条件；过滤取值必须来自对应维度的取值域，未知取值或维度错配返回 invalid_query；角色范围由服务端在编译期强制注入，越权请求会被拒绝。返回值带证据链（指标口径、生效过滤、queryId、编译后的 SQL 供审计）。',
      inputSchema: QueryDslSchema.shape,
    },
    async (args) => {
      try {
        return toTextContent(await dataSource.queryMetric(args));
      } catch (error) {
        if (error instanceof GovernanceError) return toErrorContent(error);
        throw error;
      }
    },
  );

  return server;
}

async function main(): Promise<void> {
  const options: DwOptions = {};
  if (process.env.DW_DB_PATH !== undefined) options.dbPath = process.env.DW_DB_PATH;
  if (process.env.DW_ROLE !== undefined) options.role = process.env.DW_ROLE;
  const dataSource = await DwDataSource.create(options);
  process.stderr.write(`[mcp-dw] db=${options.dbPath ?? 'data/dw/rihua.duckdb'} role=${dataSource.role}\n`);
  const server = createDwServer(dataSource);
  await server.connect(new StdioServerTransport());
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && path.resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectRun()) {
  await main();
}
