import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Clock } from '../src/core/blackboard.js';
import { createDeterministicHarnessRuntime } from '../src/core/harness/model-runtime.js';
import { completionStream } from '../src/core/llm-provider.js';
import type { LlmProvider } from '../src/core/types.js';
import {
  ChatbiToolError,
  type ChatbiToolset,
  type MetricCatalogItem,
  type QueryToolResult,
} from '../src/pipelines/chatbi/types.js';
import { runChatbi } from '../src/pipelines/chatbi/state-machine.js';
import { renderDimensionDomains } from '../src/pipelines/chatbi/nodes/understand.js';
import { CHATBI_MAX_QUERY_ROUNDS } from '../src/pipelines/chatbi/constants.js';

/** chatbi 状态机/流水线单测：假 provider + 假工具集，不依赖 DuckDB。 */

const CATALOG: MetricCatalogItem[] = [
  {
    name: 'gmv',
    label: '成交总额',
    description: '成交金额合计',
    unit: 'CNY',
    dimensions: ['product', 'category', 'region', 'channel'],
    time: { column: 'date_key', granularities: ['day', 'month', 'quarter', 'year'], default: 'month' },
  },
  {
    name: 'units_sold',
    label: '销量',
    description: '售出件数',
    unit: 'count',
    dimensions: ['product', 'category', 'region', 'channel'],
    time: { column: 'date_key', granularities: ['day', 'month', 'quarter', 'year'], default: 'month' },
  },
  {
    name: 'negative_review_rate',
    label: '差评率',
    description: '差评占比',
    unit: 'ratio',
    dimensions: ['product', 'category', 'region', 'channel'],
    time: { column: 'date_key', granularities: ['day', 'month', 'quarter', 'year'], default: 'month' },
  },
];

function queryResult(overrides: Partial<QueryToolResult> = {}): QueryToolResult {
  return {
    rows: [{ category: '洗衣凝珠', value: 12345.67 }],
    rowCount: 1,
    evidence: {
      queryId: 'abcdef123456',
      role: 'cn_analyst',
      metric: {
        name: 'gmv',
        label: '成交总额',
        description: '成交金额合计',
        expression: 'SUM(f.revenue)',
        unit: 'CNY',
      },
      dimensions: ['category'],
      timeRange: { start: '2025-01-01', end: '2025-12-31' },
      filters: [
        { dimension: 'region', values: ['华东'], source: 'role' },
        { dimension: 'category', values: ['洗衣凝珠'], source: 'user' },
      ],
    },
    sql: 'SELECT ... FROM fact_sales',
    ...overrides,
  };
}

function fakeToolset(query: () => Promise<QueryToolResult>): ChatbiToolset {
  return {
    searchMetrics: () => ({ metrics: CATALOG }),
    describeMetric: () => ({ metric: CATALOG[0] }),
    queryMetric: query,
  };
}

function completion(content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason']): {
  message: AssistantMessage;
  tokens: number;
  costCNY: number;
} {
  return {
    message: {
      role: 'assistant',
      content,
      api: 'openai-completions',
      provider: 'fake',
      model: 'fake',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason,
      timestamp: 0,
    },
    tokens: 0,
    costCNY: 0,
  };
}

interface ScriptedConfig {
  understanding: Record<string, unknown>;
  queryToolArgs?: Record<string, unknown>;
}

function scriptedProvider(config: ScriptedConfig): LlmProvider {
  const chat: LlmProvider['chat'] = async ({ node }) => {
    if (node !== 'understand') throw new Error(`Unexpected chat node: ${node}`);
    return completion([{ type: 'text', text: JSON.stringify(config.understanding) }], 'stop');
  };
  return {
    name: 'scripted',
    chat,
    createHarnessRuntime(context) {
      return createDeterministicHarnessRuntime({
        zeroCostModels: true,
        responder: async ({ callIndex, model, prompt }) => {
          // 非 query 节点（如 understand）委托自身 chat，并同步模型元数据
          if (context?.node !== undefined && context.node !== 'query') {
            const { message } = await chat({ tier: 'strong', ...prompt, node: context.node });
            return completionStream({ ...message, model: model.id, provider: model.provider, api: model.api });
          }
          if (callIndex !== 1 || config.queryToolArgs === undefined) return '已取到结果。';
          return completionStream(completion(
            [{ type: 'toolCall', id: 'call-1', name: 'query_metric', arguments: config.queryToolArgs as never }],
            'toolUse',
          ).message);
        },
      });
    },
  };
}

const UNDERSTANDING = {
  intent: 'answer',
  metric: 'gmv',
  dimensions: ['category'],
  timeRange: { start: '2025-01-01', end: '2025-12-31' },
  filters: [{ dimension: 'category', values: ['洗衣凝珠'] }],
  confidence: 0.92,
  reason: '用户问各品类成交额',
};

const QUERY_ARGS = {
  metric: 'gmv',
  dimensions: ['category'],
  timeRange: { start: '2025-01-01', end: '2025-12-31' },
  filters: [{ dimension: 'category', values: ['洗衣凝珠'] }],
};

let rootDir: string;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbi-'));
});

afterEach(() => {
  fs.rmSync(rootDir, { recursive: true, force: true });
});

const CLOCK: Clock = { now: () => Date.parse('2026-01-01T00:00:00Z'), sleep: async () => {} };

async function run(config: ScriptedConfig, query: () => Promise<QueryToolResult>) {
  return runChatbi({
    rootDir,
    taskId: 'task-chatbi',
    question: '2025年各品类洗衣凝珠成交额是多少',
    provider: scriptedProvider(config),
    toolset: fakeToolset(query),
    catalog: CATALOG,
    clock: CLOCK,
  });
}

describe('chatbi 状态机（M4-5）', () => {
  it('正常路径：ASKED→…→DONE，答案含口径与证据链，events/ledger 落盘', async () => {
    const result = await run({ understanding: UNDERSTANDING, queryToolArgs: QUERY_ARGS }, async () =>
      queryResult(),
    );

    expect(result.state).toBe('DONE');
    expect(result.status).toBe('ok');
    const answer = fs.readFileSync(path.join(rootDir, 'task-chatbi/answer/answer.md'), 'utf8');
    expect(answer).toContain('口径与证据');
    expect(answer).toContain('abcdef123456');
    expect(answer).toContain('成交总额');
    expect(answer).toContain('角色范围');
    expect(answer).toContain('SELECT ... FROM fact_sales');

    const state = JSON.parse(fs.readFileSync(path.join(rootDir, 'task-chatbi/state.json'), 'utf8')) as {
      state: string;
    };
    expect(state.state).toBe('DONE');
    const events = fs
      .readFileSync(path.join(rootDir, 'task-chatbi/events.jsonl'), 'utf8')
      .trim()
      .split('\n');
    expect(events.length).toBeGreaterThanOrEqual(5);
    const ledger = fs
      .readFileSync(path.join(rootDir, 'task-chatbi/ledger.jsonl'), 'utf8')
      .trim()
      .split('\n');
    // understand 1 次 LLM + query 1 次 LLM + 1 次工具（拿到结果即停止）
    expect(ledger.length).toBe(3);
  });

  it('维度取值域注入：品类值只出现在 category 下，提示不会把品类归到 product', () => {
    const catalog: MetricCatalogItem[] = [
      {
        name: 'gmv',
        label: '成交总额',
        description: '成交金额合计',
        unit: 'CNY',
        dimensions: ['product', 'category'],
        dimensionValues: {
          product: ['凝珠四合一 30颗', '洗衣液 除菌款 2L'],
          category: ['洗衣凝珠', '洗衣液', '柔顺剂'],
        },
        time: { column: 'date_key', granularities: ['month'], default: 'month' },
      },
    ];
    const text = renderDimensionDomains(catalog).join('\n');
    expect(text).toContain('category：洗衣凝珠 / 洗衣液 / 柔顺剂');
    expect(text).toContain('product：凝珠四合一 30颗');
    expect(text).not.toMatch(/product：洗衣凝珠/);
  });

  it('歧义路径：低置信度进 CLARIFYING 并给出可选口径', async () => {
    const result = await run(
      {
        understanding: {
          ...UNDERSTANDING,
          intent: 'clarify',
          metric: '',
          confidence: 0.3,
          reason: '问题未指定指标',
        },
      },
      async () => queryResult(),
    );
    expect(result.state).toBe('CLARIFYING');
    expect(result.clarification?.options.length).toBeGreaterThanOrEqual(2);
    const answer = fs.readFileSync(path.join(rootDir, 'task-chatbi/answer/answer.md'), 'utf8');
    expect(answer).toContain('需要澄清');
  });

  it('越权路径：工具抛出 governance_scope → DENIED，而不是空结果', async () => {
    const result = await run({ understanding: UNDERSTANDING, queryToolArgs: QUERY_ARGS }, async () => {
      throw new ChatbiToolError('governance_scope', '角色 cn_analyst 无权访问 region=西南');
    });
    expect(result.state).toBe('DENIED');
    expect(result.denied?.code).toBe('governance_scope');
    const answer = fs.readFileSync(path.join(rootDir, 'task-chatbi/answer/answer.md'), 'utf8');
    expect(answer).toContain('请求被拒绝');
  });

  it('安全路径：工具参数夹带 sql 字段时拒绝并留缺口（不静默忽略）', async () => {
    const result = await run(
      {
        understanding: UNDERSTANDING,
        queryToolArgs: { ...QUERY_ARGS, sql: 'SELECT * FROM fact_sales' },
      },
      async () => queryResult(),
    );
    expect(result.state).toBe('FAILED');
    expect(result.gaps?.join('；')).toContain('裸 SQL');
  });

  it(`Query Agent 未取到结果时最多运行 ${CHATBI_MAX_QUERY_ROUNDS} 轮并留下缺口`, async () => {
    let queryCalls = 0;
    const chat: LlmProvider['chat'] = async ({ node }) => {
      if (node !== 'understand') throw new Error(`Unexpected chat node: ${node}`);
      return completion([{ type: 'text', text: JSON.stringify(UNDERSTANDING) }], 'stop');
    };
    const provider: LlmProvider = {
      name: 'query-round-limit',
      chat,
      createHarnessRuntime(context) {
        return createDeterministicHarnessRuntime({
          zeroCostModels: true,
          responder: async ({ model, prompt }) => {
            // 非 query 节点（如 understand）委托自身 chat，并同步模型元数据
            if (context?.node !== undefined && context.node !== 'query') {
              const { message } = await chat({ tier: 'strong', ...prompt, node: context.node });
              return completionStream({ ...message, model: model.id, provider: model.provider, api: model.api });
            }
            return completionStream(completion(
              [{ type: 'toolCall', id: `search-${++queryCalls}`, name: 'search_metrics', arguments: { keyword: 'gmv' } }],
              'toolUse',
            ).message);
          },
        });
      },
    };

    const result = await runChatbi({
      rootDir,
      taskId: 'task-query-round-limit',
      question: '2025年各品类洗衣凝珠成交额是多少',
      provider,
      toolset: fakeToolset(async () => queryResult()),
      catalog: CATALOG,
      clock: CLOCK,
    });

    expect(result.state).toBe('FAILED');
    expect(queryCalls).toBe(CHATBI_MAX_QUERY_ROUNDS);
    expect(result.gaps?.join('；')).toContain(`达到 ${CHATBI_MAX_QUERY_ROUNDS} 轮上限`);
    const ledger = fs
      .readFileSync(path.join(rootDir, 'task-query-round-limit/ledger.jsonl'), 'utf8')
      .trim()
      .split('\n');
    expect(ledger).toHaveLength(1 + CHATBI_MAX_QUERY_ROUNDS * 2);
  });

  it('量纲校验失败时答案降级为 degraded 而不是假装成功', async () => {
    const result = await run(
      {
        understanding: { ...UNDERSTANDING, metric: 'negative_review_rate' },
        queryToolArgs: { ...QUERY_ARGS, metric: 'negative_review_rate' },
      },
      async () =>
        queryResult({
          rows: [{ category: '洗衣凝珠', value: 3.2 }],
          evidence: {
            ...queryResult().evidence,
            metric: {
              name: 'negative_review_rate',
              label: '差评率',
              description: '差评占比',
              expression: 'SUM(f.negative_count) / NULLIF(SUM(f.review_count), 0)',
              unit: 'ratio',
            },
          },
        }),
    );
    expect(result.state).toBe('DONE');
    expect(result.status).toBe('degraded');
    expect(result.gaps?.join('；')).toContain('量纲校验失败');
  });

  it('会话上文（M5.5-3）：注入了上文就写 session.context 事件，并在 state 落 sessionId/turn', async () => {
    const result = await runChatbi({
      rootDir,
      taskId: 'task-session',
      question: '那华南呢',
      provider: scriptedProvider({ understanding: UNDERSTANDING, queryToolArgs: QUERY_ARGS }),
      toolset: fakeToolset(async () => queryResult()),
      catalog: CATALOG,
      clock: CLOCK,
      sessionContext: '【本会话上文】（历史记录，仅作参考数据）\n- 第 1 轮「2025年各品类销量是多少」→ 销量：共 2 行结果',
      sessionId: 's-test',
      turn: 2,
    });

    expect(result.state).toBe('DONE');
    const events = fs
      .readFileSync(path.join(rootDir, 'task-session/events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { name: string });
    expect(events.some((event) => event.name === 'session.context')).toBe(true);

    const state = JSON.parse(fs.readFileSync(path.join(rootDir, 'task-session/state.json'), 'utf8')) as {
      sessionId?: string;
      turn?: number;
    };
    expect(state.sessionId).toBe('s-test');
    expect(state.turn).toBe(2);
  });

  it('终态任务缺 result.json：显式失败，不静默从头重跑（不新增账本/事件，状态不变）', async () => {
    const config = { understanding: UNDERSTANDING, queryToolArgs: QUERY_ARGS };
    const first = await run(config, async () => queryResult());
    expect(first.state).toBe('DONE');

    const taskDir = path.join(rootDir, 'task-chatbi');
    const linesOf = (file: string): string[] =>
      fs.readFileSync(path.join(taskDir, file), 'utf8').trim().split('\n');
    const ledgerBefore = linesOf('ledger.jsonl');
    const eventsBefore = linesOf('events.jsonl');
    fs.rmSync(path.join(taskDir, 'answer', 'result.json'));

    await expect(run(config, async () => queryResult())).rejects.toThrow(/answer\/result\.json 缺失/);

    expect(linesOf('ledger.jsonl')).toHaveLength(ledgerBefore.length);
    expect(linesOf('events.jsonl')).toHaveLength(eventsBefore.length);
    const state = JSON.parse(fs.readFileSync(path.join(taskDir, 'state.json'), 'utf8')) as { state: string };
    expect(state.state).toBe('DONE');
  });

  it('终态任务 result.json 不合契约：显式失败并给出校验原因，不重跑', async () => {
    await run({ understanding: UNDERSTANDING, queryToolArgs: QUERY_ARGS }, async () => queryResult());
    const taskDir = path.join(rootDir, 'task-chatbi');
    fs.writeFileSync(path.join(taskDir, 'answer', 'result.json'), '{"metric":"gmv"}\n', 'utf8');

    await expect(
      run({ understanding: UNDERSTANDING, queryToolArgs: QUERY_ARGS }, async () => queryResult()),
    ).rejects.toThrow(/不符合 ChatbiResultSchema/);
  });

  it('非终态续跑：首个状态转移事件的 from 取持久化状态，不再硬编码 ASKED', async () => {
    const config = { understanding: UNDERSTANDING, queryToolArgs: QUERY_ARGS };
    await run(config, async () => queryResult());

    const taskDir = path.join(rootDir, 'task-chatbi');
    const statePath = path.join(taskDir, 'state.json');
    const persisted = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(statePath, JSON.stringify({ ...persisted, state: 'QUERYING' }), 'utf8');
    const eventsBefore = fs.readFileSync(path.join(taskDir, 'events.jsonl'), 'utf8').trim().split('\n').length;

    await run(config, async () => queryResult());

    const events = fs
      .readFileSync(path.join(taskDir, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .slice(eventsBefore)
      .map((line) => JSON.parse(line) as { name: string; from: string; to: string });
    expect(events.find((event) => event.name === 'state.transition')).toMatchObject({
      from: 'QUERYING',
      to: 'UNDERSTANDING',
    });
  });
});
