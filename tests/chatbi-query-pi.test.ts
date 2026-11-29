import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ToolCall } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Blackboard, type Clock } from '../src/core/blackboard.js';
import { Ledger } from '../src/core/ledger.js';
import { createDeterministicHarnessRuntime } from '../src/core/harness/model-runtime.js';
import { completionStream } from '../src/core/llm-provider.js';
import { CHATBI_LAYOUT, CHATBI_NODE_BUDGETS, CHATBI_MAX_QUERY_ROUNDS } from '../src/pipelines/chatbi/constants.js';
import { createChatbiDryRunProvider } from '../src/pipelines/chatbi/dry-run.js';
import { runQueryAgent } from '../src/pipelines/chatbi/nodes/query.js';
import { ChatbiToolError, type QueryToolResult, type Understanding } from '../src/pipelines/chatbi/types.js';

const CLOCK: Clock = { now: () => 1_000, sleep: async () => {} };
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
const QUERY = { metric: 'gmv', timeRange: UNDERSTANDING.timeRange };
const tool = (id: string, name: string, args: ToolCall['arguments']): ToolCall => ({ type: 'toolCall', id, name, arguments: args });
let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbi-pi-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function environment(
  script: (turn: number) => ToolCall[] | Error,
  limits = {},
  deny?: string,
  options: { denyOnce?: boolean } = {},
) {
  const board = Blackboard.open(root, 'task', CHATBI_LAYOUT, CLOCK);
  board.initState('task');
  const ledger = new Ledger(board, CLOCK, { ...CHATBI_NODE_BUDGETS, query: { ...CHATBI_NODE_BUDGETS.query, ...limits } });
  const execute = vi.fn(async () => RESULT);
  let prepareCalls = 0;
  const prepare = vi.fn(() => {
    prepareCalls += 1;
    if (deny !== undefined && (options.denyOnce !== true || prepareCalls === 1)) {
      throw new ChatbiToolError(
        deny,
        deny === 'invalid_query'
          ? '维度 product 不接受取值「洗衣凝珠」；该取值属于 category 维度，请改用 dimension=category'
          : 'scope denied',
      );
    }
    return execute;
  });
  const search = vi.fn(() => ({ metrics: [] }));
  const responder = vi.fn(({ model, callIndex }: Parameters<Parameters<typeof createDeterministicHarnessRuntime>[0]['responder']>[0]) => {
    const content = script(callIndex);
    if (content instanceof Error) return content;
    if (content.length === 0) return 'done';
    return completionStream({
      role: 'assistant', content, api: model.api, provider: model.provider, model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'toolUse', timestamp: CLOCK.now(),
    });
  });
  const run = () => runQueryAgent({
    provider: { ...createChatbiDryRunProvider([]), createHarnessRuntime: () => createDeterministicHarnessRuntime({ zeroCostModels: true, responder }) },
    cwd: board.taskDir, ledger, clock: CLOCK, question: '2025年成交额是多少', understanding: UNDERSTANDING,
    toolset: { searchMetrics: search, prepareDescribeMetric: () => () => null, prepareQueryMetric: prepare, describeMetric: () => null, queryMetric: execute },
  });
  return { run, board, ledger, execute, prepare, search, responder,
    toolLines: () => board.readLedgerLines().filter((line) => line.type === 'tool'),
    toolReservations: () => board.readRequestJournalEntries().filter((entry) => entry.state === 'reserved' && 'kind' in entry && entry.kind === 'tool'),
  };
}

describe('Pi AgentSession ChatBI Query', () => {
  it('settles one real execution and blocks later siblings after the result', async () => {
    const env = environment(() => [tool('q', 'query_metric', QUERY), tool('s', 'search_metrics', {})]);
    expect(await env.run()).toMatchObject({ result: RESULT, toolTrace: ['query_metric'] });
    expect(env.responder).toHaveBeenCalledTimes(1);
    expect(env.execute).toHaveBeenCalledTimes(1);
    expect(env.search).not.toHaveBeenCalled();
    expect(env.toolReservations()).toHaveLength(1);
    expect(env.toolLines()).toMatchObject([{ name: 'query_metric', status: 'ok' }]);
    const sessionDir = path.join(env.board.taskDir, 'sessions', 'query');
    const sessionFiles = fs.readdirSync(sessionDir).filter((file) => /^r1-.+\.jsonl$/.test(file));
    expect(sessionFiles).toHaveLength(1);
    const trace = env.board.readTraceEntries();
    expect(trace.some((e) => e.kind === 'tool.end' && e.toolName === 'query_metric' && e.executed)).toBe(true);
    expect(trace.some((e) => e.kind === 'policy.blocked' && e.code === 'batch_stopped')).toBe(true);
    expect(env.board.readEvents()).toEqual([]);
  });

  it('enforces the six-turn limit', async () => {
    const env = environment((turn) => [tool(`search-${turn}`, 'search_metrics', {})]);
    expect((await env.run()).gaps.join(' ')).toContain('轮上限');
    expect(env.responder).toHaveBeenCalledTimes(CHATBI_MAX_QUERY_ROUNDS);
  });

  it.each(['governance_scope', 'metric_forbidden', 'invalid_query', 'unknown_metric'])('rejects %s before taking a slot', async (code) => {
    const env = environment((turn) => turn === 1 ? [tool('q', 'query_metric', QUERY)] : [], {}, code);
    const outcome = await env.run();
    if (code === 'governance_scope' || code === 'metric_forbidden') {
      expect(outcome.denied?.code).toBe(code);
      expect(env.responder).toHaveBeenCalledTimes(1);
    }
    expect(outcome.gaps.join(' ')).toContain(code);
    expect(env.prepare).toHaveBeenCalledTimes(1);
    expect(env.execute).not.toHaveBeenCalled();
    expect(env.toolReservations()).toEqual([]);
    expect(env.toolLines()).toEqual([]);
  });

  it('invalid_query 是可重试工具错误：提示传给模型后改用正确维度并取到结果', async () => {
    const env = environment(
      (turn) => (turn <= 2 ? [tool(`q${turn}`, 'query_metric', QUERY)] : []),
      {},
      'invalid_query',
      { denyOnce: true },
    );
    const outcome = await env.run();
    expect(outcome.result).toEqual(RESULT);
    expect(env.responder).toHaveBeenCalledTimes(2);
    const secondRequest = env.responder.mock.calls[1]?.[0];
    expect(JSON.stringify(secondRequest?.prompt.messages)).toContain('category');
  });

  it.each(['sql', 'rawSql', 'query'])('audits %s even when schema rejection skips the policy hook', async (key) => {
    const env = environment((turn) => turn === 1 ? [tool('q', 'query_metric', { [key]: 'SELECT * FROM secret_table' })] : []);
    expect(await env.run()).toMatchObject({ rawSqlRejected: 1, gaps: expect.arrayContaining(['拒绝裸 SQL 工具调用']) });
    expect(env.prepare).not.toHaveBeenCalled();
    expect(env.execute).not.toHaveBeenCalled();
    expect(env.toolReservations()).toEqual([]);
    expect(env.toolLines()).toEqual([]);
    const rawTrace = fs.readFileSync(env.board.tracePath, 'utf8');
    expect(rawTrace).not.toContain('SELECT * FROM secret_table');
    const blocked = env.board.readTraceEntries().filter((e) => e.kind === 'policy.blocked');
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatchObject({ toolName: 'query_metric', code: 'raw_sql_rejected' });
  });

  it('skips a schema-invalid sibling, admits one valid sibling and refuses the next over quota', async () => {
    const env = environment(() => [tool('bad', 'query_metric', { metric: 'gmv' }), tool('s', 'search_metrics', {}), tool('q', 'query_metric', QUERY)], { toolCalls: 1 });
    const outcome = await env.run();
    expect(outcome.gaps.join(' ')).toMatch(/参数无效.*工具额度已耗尽/);
    expect(env.prepare).toHaveBeenCalledTimes(1);
    expect(env.execute).not.toHaveBeenCalled();
    expect(env.search).toHaveBeenCalledTimes(1);
    expect(env.toolReservations()).toHaveLength(1);
    expect(env.toolLines()).toMatchObject([{ name: 'search_metrics', status: 'ok' }]);
    expect(env.responder).toHaveBeenCalledTimes(1);
  });

  it('stops before executing any sibling when the dispatch marker cannot be written', async () => {
    const env = environment(() => [tool('q', 'query_metric', QUERY), tool('s', 'search_metrics', {})]);
    const mark = env.ledger.markAttemptDispatching.bind(env.ledger);
    vi.spyOn(env.ledger, 'markAttemptDispatching').mockImplementation(async (reservation) => {
      if (reservation.attemptId.startsWith('tool:')) throw new Error('journal unavailable');
      await mark(reservation);
    });
    await expect(env.run()).rejects.toThrow('journal unavailable');
    expect(env.execute).not.toHaveBeenCalled();
    expect(env.search).not.toHaveBeenCalled();
    expect(env.toolLines()).toEqual([]);
    expect(env.board.readRequestJournalEntries().at(-1)?.state).toBe('released');
  });

  it('does not dispatch or create an attempt when the LLM budget is exhausted', async () => {
    const env = environment(() => [tool('q', 'query_metric', QUERY)], { llmCalls: 0 });
    expect((await env.run()).gaps.join(' ')).toContain('模型预算耗尽');
    expect(env.responder).not.toHaveBeenCalled();
    expect(env.board.readRequestJournalEntries()).toEqual([]);
    expect(env.board.readLedgerLines()).toEqual([]);
    expect(env.board.readTraceEntries().some((e) => e.kind === 'request.blocked' && e.dimension === 'llmCalls')).toBe(true);
  });

  it('settles a transient LLM attempt separately from the retry', async () => {
    const env = environment((turn) => turn === 1 ? new Error('503 Service Unavailable') : [tool('q', 'query_metric', QUERY)]);
    expect((await env.run()).result).toEqual(RESULT);
    const rows = env.board.readLedgerLines().filter((row) => row.type === 'llm');
    expect(rows.map((row) => row.status)).toEqual(['failed', 'ok']);
    expect(new Set(rows.map((row) => row.attemptId)).size).toBe(2);
  });
});
