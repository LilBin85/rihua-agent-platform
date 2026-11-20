import type { AssistantMessage, Message, Tool, ToolCall } from '@earendil-works/pi-ai';
import type { Clock } from '../../../core/blackboard.js';
import type { Ledger } from '../../../core/ledger.js';
import type { LlmProvider } from '../../../core/types.js';
import { CHATBI_MAX_QUERY_ROUNDS, QUERY_AGENT_SYSTEM_PROMPT } from '../constants.js';
import {
  ChatbiToolError,
  type ChatbiToolset,
  type QueryToolResult,
  type Understanding,
} from '../types.js';

/**
 * QUERYING：小型 agent loop（≤6 轮），只经语义层工具取数。
 *
 * "不写裸 SQL"有两层保证：① 工具面没有 SQL 参数；② 本节点对工具参数做显式检查，
 * 出现 sql / rawSql / query 字段直接拒绝并留缺口（不静默忽略）。
 */

const CHATBI_TOOLS: Tool[] = [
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

export interface QueryAgentOptions {
  provider: LlmProvider;
  toolset: ChatbiToolset;
  ledger: Ledger;
  clock: Clock;
  question: string;
  understanding: Understanding;
  /** M5-4：上一轮代码校验未通过时的结构化纠正指令（≤3 轮，由状态机传入）。 */
  correction?: { round: number; issues: { code: string; suggestion: string }[] };
}

export interface QueryAgentResult {
  result?: QueryToolResult;
  denied?: { code: string; message: string };
  gaps: string[];
  /** 工具调用轨迹（测试与证据链用，不落正文）。 */
  toolTrace: string[];
  /** 被拒绝的裸 SQL 尝试次数（安全断言用）。 */
  rawSqlRejected: number;
}

function toolCallsOf(message: AssistantMessage): ToolCall[] {
  return message.content.filter((block): block is ToolCall => block.type === 'toolCall');
}

function textOf(message: AssistantMessage): string {
  return message.content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n')
    .trim();
}

const FORBIDDEN_SQL_KEYS = ['sql', 'rawSql', 'query'] as const;

function containsSql(args: unknown): boolean {
  return (
    typeof args === 'object' &&
    args !== null &&
    FORBIDDEN_SQL_KEYS.some((key) => key in (args as Record<string, unknown>))
  );
}

export async function runQueryAgent(options: QueryAgentOptions): Promise<QueryAgentResult> {
  const { provider, toolset, ledger, clock } = options;
  const gaps: string[] = [];
  const toolTrace: string[] = [];
  let result: QueryToolResult | undefined;
  let denied: QueryAgentResult['denied'];
  let rawSqlRejected = 0;

  const messages: Message[] = [
    {
      role: 'user',
      content: [
        `用户问题：${options.question}`,
        `已解析请求（必须优先使用）：${JSON.stringify(options.understanding)}`,
        ...(options.correction === undefined
          ? []
          : [
              `自纠错第 ${options.correction.round} 轮：上一轮结果未通过代码校验，必须按以下问题修正查询后重查（不要重复同样的请求）：`,
              ...options.correction.issues.map((issue) => `- [${issue.code}] ${issue.suggestion}`),
            ]),
        '请调用语义层工具取数；拿到非空结果后停止。',
      ].join('\n'),
      timestamp: clock.now(),
    },
  ];

  const runTurn = async (round: number): Promise<AssistantMessage> => {
    const reservation = ledger.reserve({
      node: 'query',
      type: 'llm',
      name: `query.turn.${round}`,
      tokens: 0,
      costCNY: 0,
      startedMs: clock.now(),
    });
    let completion;
    try {
      completion = await provider.chat({
        tier: 'strong',
        system: QUERY_AGENT_SYSTEM_PROMPT,
        messages,
        tools: CHATBI_TOOLS,
        node: 'query',
      });
    } catch (error) {
      ledger.rollback(reservation);
      throw error;
    }
    ledger.commit(reservation, {
      tokens: completion.tokens,
      costCNY: completion.costCNY,
      cacheRead: completion.message.usage.cacheRead,
      inputTokens: completion.message.usage.input,
      outputTokens: completion.message.usage.output,
    });
    return completion.message;
  };

  const recordToolCall = (name: string): void => {
    const reservation = ledger.reserve({ node: 'query', type: 'tool', name, tokens: 0, costCNY: 0 });
    ledger.commit(reservation);
  };

  const callTool = async (call: ToolCall): Promise<{ text: string; isError: boolean }> => {
    if (containsSql(call.arguments)) {
      rawSqlRejected += 1;
      gaps.push(`拒绝裸 SQL 工具调用：${call.name} 参数中出现 sql/rawSql/query 字段`);
      return { text: '禁止在工具参数中携带 SQL；请改用结构化指标请求。', isError: true };
    }
    try {
      if (call.name === 'search_metrics') {
        return { text: JSON.stringify(toolset.searchMetrics(call.arguments as { keyword?: string })), isError: false };
      }
      if (call.name === 'describe_metric') {
        return { text: JSON.stringify(toolset.describeMetric(call.arguments as { name: string })), isError: false };
      }
      if (call.name === 'query_metric') {
        result = await toolset.queryMetric(call.arguments);
        return { text: JSON.stringify(result), isError: false };
      }
      return { text: `未知工具：${call.name}`, isError: true };
    } catch (error) {
      if (error instanceof ChatbiToolError) {
        if (error.code === 'governance_scope' || error.code === 'metric_forbidden') {
          denied = { code: error.code, message: error.message };
        }
        gaps.push(`工具 ${call.name} 返回错误：${error.message}`);
        return { text: JSON.stringify({ error: { code: error.code, message: error.message } }), isError: true };
      }
      throw error;
    }
  };

  for (let round = 1; round <= CHATBI_MAX_QUERY_ROUNDS; round += 1) {
    const message = await runTurn(round);
    messages.push(message);
    const calls = toolCallsOf(message);
    if (calls.length === 0) {
      if (result === undefined && denied === undefined) {
        const text = textOf(message);
        gaps.push(`查询 agent 未调用 query_metric 即结束${text.length > 0 ? `：${text}` : ''}`);
      }
      break;
    }

    for (const call of calls) {
      toolTrace.push(call.name);
      recordToolCall(call.name);
      const outcome = await callTool(call);
      messages.push({
        role: 'toolResult',
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: 'text', text: outcome.text }],
        isError: outcome.isError,
        timestamp: clock.now(),
      });
      if (denied !== undefined) break;
    }
    if (denied !== undefined) break;
    if (result !== undefined) break;
    if (round === CHATBI_MAX_QUERY_ROUNDS) {
      gaps.push(`查询 agent 达到 ${CHATBI_MAX_QUERY_ROUNDS} 轮上限仍未取到结果`);
    }
  }

  return {
    ...(result === undefined ? {} : { result }),
    ...(denied === undefined ? {} : { denied }),
    gaps,
    toolTrace,
    rawSqlRejected,
  };
}
