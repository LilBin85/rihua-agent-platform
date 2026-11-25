import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { Tool } from '@earendil-works/pi-ai';
import type { Ledger } from '../../core/ledger.js';
import {
  ChatbiToolError,
  type ChatbiToolset,
  type QueryToolResult,
} from './types.js';

export const CHATBI_TOOLS: Tool[] = [
  {
    name: 'search_metrics',
    description: '按关键词搜索当前角色可用的认证指标，返回指标名/口径/可用维度。',
    parameters: {
      type: 'object',
      properties: { keyword: { type: 'string', description: '关键词，可省略' } },
    },
  },
  {
    name: 'describe_metric',
    description: '查看单个指标的完整口径与可提交的示例请求。',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', description: '指标名，如 gmv' } },
      required: ['name'],
    },
  },
  {
    name: 'query_metric',
    description:
      '按语义层查询指标（结构化参数，不接受 SQL）。参数：metric、dimensions、granularity、timeRange、filters、comparison、limit。',
    parameters: {
      type: 'object',
      properties: {
        metric: { type: 'string', description: '指标名' },
        dimensions: { type: 'array', items: { type: 'string' }, description: '维度名列表' },
        granularity: { type: 'string', enum: ['day', 'month', 'quarter', 'year'] },
        timeRange: {
          type: 'object',
          properties: { start: { type: 'string' }, end: { type: 'string' } },
          required: ['start', 'end'],
        },
        filters: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              dimension: { type: 'string' },
              values: { type: 'array', items: { type: 'string' } },
            },
          },
        },
        comparison: { type: 'string', enum: ['mom', 'yoy'] },
        limit: { type: 'number' },
      },
      required: ['metric', 'timeRange'],
    },
  },
];

export const CHATBI_TOOL_NAMES = CHATBI_TOOLS.map((tool) => tool.name);
const FORBIDDEN_SQL_KEYS = ['sql', 'rawSql', 'query'] as const;

function containsSql(args: unknown): boolean {
  return (
    typeof args === 'object' &&
    args !== null &&
    FORBIDDEN_SQL_KEYS.some((key) => key in (args as Record<string, unknown>))
  );
}

export interface QueryToolExecution {
  tools: AgentTool[];
  getResult(): QueryToolResult | undefined;
  getDenied(): { code: string; message: string } | undefined;
  getRawSqlRejected(): number;
  getGaps(): string[];
  trace: string[];
}

export function createQueryTools(toolset: ChatbiToolset, ledger: Ledger): QueryToolExecution {
  const gaps: string[] = [];
  const trace: string[] = [];
  let result: QueryToolResult | undefined;
  let denied: { code: string; message: string } | undefined;
  let rawSqlRejected = 0;

  const execute = (name: string, run: (args: unknown) => Promise<unknown> | unknown): AgentTool => ({
    name,
    label: name,
    description: CHATBI_TOOLS.find((tool) => tool.name === name)?.description ?? name,
    parameters: CHATBI_TOOLS.find((tool) => tool.name === name)?.parameters ?? { type: 'object' },
    async execute(_id, args) {
      thisRecord(name);
      if (containsSql(args)) {
        rawSqlRejected += 1;
        gaps.push(`拒绝裸 SQL 工具调用：${name} 参数中出现 sql/rawSql/query 字段`);
        return { content: [{ type: 'text', text: '禁止在工具参数中携带 SQL；请改用结构化指标请求。' }], details: {}, isError: true };
      }
      try {
        const value = await run(args);
        if (name === 'query_metric') result = value as QueryToolResult;
        return { content: [{ type: 'text', text: JSON.stringify(value) }], details: {} };
      } catch (error) {
        if (!(error instanceof ChatbiToolError)) throw error;
        if (error.code === 'governance_scope' || error.code === 'metric_forbidden') {
          denied = { code: error.code, message: error.message };
        }
        gaps.push(`工具 ${name} 返回错误：${error.message}`);
        return {
          content: [{ type: 'text', text: JSON.stringify({ error: { code: error.code, message: error.message } }) }],
          details: {},
          isError: true,
          terminate: denied !== undefined,
        };
      }
    },
  });

  const thisRecord = (name: string): void => {
    const reservation = ledger.reserve({ node: 'query', type: 'tool', name, tokens: 0, costCNY: 0 });
    ledger.commit(reservation);
  };

  return {
    tools: [
      execute('search_metrics', (args) => toolset.searchMetrics(args as { keyword?: string })),
      execute('describe_metric', (args) => toolset.describeMetric(args as { name: string })),
      execute('query_metric', (args) => toolset.queryMetric(args)),
    ],
    getResult: () => result,
    getDenied: () => denied,
    getRawSqlRejected: () => rawSqlRejected,
    getGaps: () => gaps,
    trace,
  };
}
