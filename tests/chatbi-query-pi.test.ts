import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { describe, expect, it } from 'vitest';
import { Blackboard, type Clock } from '../src/core/blackboard.js';
import { Ledger } from '../src/core/ledger.js';
import { CHATBI_LAYOUT, CHATBI_NODE_BUDGETS, CHATBI_MAX_QUERY_ROUNDS } from '../src/pipelines/chatbi/constants.js';
import { createChatbiDryRunProvider } from '../src/pipelines/chatbi/dry-run.js';
import { runQueryAgentPi } from '../src/pipelines/chatbi/nodes/query-pi.js';
import { ChatbiToolError, type ChatbiToolset, type MetricCatalogItem, type QueryToolResult, type Understanding } from '../src/pipelines/chatbi/types.js';
import type { LlmProvider } from '../src/core/types.js';

const CATALOG: MetricCatalogItem[] = [{
  name: 'gmv', label: '成交总额', description: '成交金额合计', unit: 'CNY', dimensions: ['category'],
  time: { column: 'date_key', granularities: ['year'], default: 'year' },
}];
const UNDERSTANDING: Understanding = {
  intent: 'answer', metric: 'gmv', dimensions: [], timeRange: { start: '2025-01-01', end: '2025-12-31' },
  filters: [], confidence: 0.9, reason: 'test',
};
const RESULT: QueryToolResult = {
  rows: [{ value: 42 }], rowCount: 1,
  evidence: {
    queryId: 'q1', role: 'analyst',
    metric: { name: 'gmv', label: '成交总额', description: '成交金额合计', expression: 'SUM(revenue)', unit: 'CNY' },
    dimensions: [], timeRange: UNDERSTANDING.timeRange, filters: [],
  },
};
const CLOCK: Clock = { now: () => 1_000, sleep: async () => {} };

function environment() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbi-pi-'));
  const board = Blackboard.open(root, 'task', CHATBI_LAYOUT, CLOCK);
  board.initState('task');
  const ledger = new Ledger(board, CLOCK, CHATBI_NODE_BUDGETS);
  const toolset: ChatbiToolset = {
    searchMetrics: () => ({ metrics: CATALOG }),
    describeMetric: () => CATALOG[0],
    queryMetric: async () => RESULT,
  };
  return { root, board, ledger, toolset };
}

describe('Pi Agent Core ChatBI Query runner', () => {
  it('executes the semantic query and writes one LLM plus one tool ledger row', async () => {
    const env = environment();
    try {
      const output = await runQueryAgentPi({
        provider: createChatbiDryRunProvider(CATALOG), toolset: env.toolset, ledger: env.ledger, clock: CLOCK,
        question: '2025年成交额是多少', understanding: UNDERSTANDING,
      });
      expect(output.result).toEqual(expect.objectContaining({ rowCount: 1 }));
      expect(output.toolTrace).toEqual(['query_metric']);
      expect(env.board.readLedgerLines().map((line) => line.type)).toEqual(['llm', 'tool']);
    } finally {
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  });

  it(`stops after ${CHATBI_MAX_QUERY_ROUNDS} turns and records the limit gap`, async () => {
    const env = environment();
    let requests = 0;
    const baseProvider = createChatbiDryRunProvider(CATALOG);
    const baseBinding = baseProvider.agentRuntime?.('strong');
    if (baseBinding === undefined) throw new Error('missing Agent runtime');
    const provider: LlmProvider = {
      ...baseProvider,
      agentRuntime: () => ({
        ...baseBinding,
        streamFn: async (model) => {
          requests += 1;
          const stream = createAssistantMessageEventStream();
          const message = {
            role: 'assistant' as const, content: [{ type: 'toolCall' as const, id: `call-${requests}`, name: 'search_metrics', arguments: {} }],
            api: model.api, provider: model.provider, model: model.id,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: 'toolUse' as const, timestamp: 1,
          };
          stream.push({ type: 'start', partial: { ...message, content: [] } });
          const toolCall = message.content[0];
          if (toolCall?.type !== 'toolCall') throw new Error('missing test tool call');
          stream.push({ type: 'toolcall_start', contentIndex: 0, partial: { ...message, content: [] } });
          stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall, partial: message });
          stream.push({ type: 'done', reason: 'toolUse', message });
          return stream;
        },
      }),
    };
    try {
      const output = await runQueryAgentPi({
        provider, toolset: env.toolset, ledger: env.ledger, clock: CLOCK,
        question: '2025年成交额是多少', understanding: UNDERSTANDING,
      });
      expect(env.board.readLedgerLines().filter((line) => line.type === 'llm')).toHaveLength(CHATBI_MAX_QUERY_ROUNDS);
      expect(output.gaps.join(' ')).toContain('轮上限');
    } finally {
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  });

  it('returns governance denial without retrying or querying again', async () => {
    const env = environment();
    env.toolset.queryMetric = async () => { throw new ChatbiToolError('governance_scope', 'scope denied'); };
    try {
      const output = await runQueryAgentPi({
        provider: createChatbiDryRunProvider(CATALOG), toolset: env.toolset, ledger: env.ledger, clock: CLOCK,
        question: '2025年成交额是多少', understanding: UNDERSTANDING,
      });
      expect(output.denied?.code).toBe('governance_scope');
      expect(env.board.readLedgerLines().filter((line) => line.type === 'llm')).toHaveLength(1);
      expect(output.toolTrace).toEqual(['query_metric']);
    } finally {
      fs.rmSync(env.root, { recursive: true, force: true });
    }
  });
});
