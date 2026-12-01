import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ToolCall } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DATA_ANALYST_AGENT_ID,
  DATA_ANALYST_BUDGET,
  DATA_ANALYST_MAX_SELF_CORRECT_ROUNDS,
  DATA_ANALYST_MAX_TURNS,
  DATA_ANALYST_TOOL_NAMES,
  DATA_ANALYST_WRITE_DIR,
  DATA_MAX_DATE,
  DATA_QUERIES_FILE,
  DataAnalystToolError,
  DataQueriesFileSchema,
  createDataAnalystSubagentSpec,
  renderQueriesFactMarkdown,
  validateQueryResult,
  type DataAnalystMetricItem,
  type DataAnalystQueryResult,
  type DataAnalystToolset,
} from '../../src/agents/data-analyst/index.js';
import { Blackboard, type Clock } from '../../src/core/blackboard.js';
import { SUBAGENT_TOOL_NAME } from '../../src/core/constants.js';
import {
  createDeterministicHarnessRuntime,
  type DeterministicStreamRequest,
} from '../../src/core/harness/model-runtime.js';
import { createDelegateExecutor, runSubagent } from '../../src/core/harness/subagent-runner.js';
import { Ledger } from '../../src/core/ledger.js';
import { completionStream } from '../../src/core/llm-provider.js';
import type { PipelineLayout } from '../../src/core/pipeline.js';
import type { LlmProvider } from '../../src/core/types.js';

const TEST_LAYOUT: PipelineLayout = {
  initialState: 'INIT',
  terminalStates: ['DONE', 'FAILED'],
  taskSubdirs: [DATA_ANALYST_WRITE_DIR, 'sessions'],
  nodeWriteDir: {
    coordinator: '.',
    [DATA_ANALYST_AGENT_ID]: DATA_ANALYST_WRITE_DIR,
  },
};

const METRIC_GMV: DataAnalystMetricItem = {
  name: 'gmv',
  label: '成交总额',
  description: '已支付订单成交金额合计',
  aliases: ['销售额'],
  unit: 'CNY',
  dimensions: ['category', 'region'],
  dimensionValues: {
    category: ['洗衣凝珠', '洗衣液'],
    region: ['华东', '华南'],
  },
  time: { column: 'order_date', granularities: ['month', 'year'], default: 'month' },
};

const METRIC_NRR: DataAnalystMetricItem = {
  name: 'negative_review_rate',
  label: '差评率',
  description: '1-2星评价占总评价数比例',
  aliases: ['负面率'],
  unit: 'ratio',
  dimensions: ['category', 'region'],
  dimensionValues: {
    category: ['洗衣凝珠', '洗衣液'],
    region: ['华东', '华南'],
  },
  time: { column: 'review_date', granularities: ['month', 'year'], default: 'month' },
};

function createTestClock(start = Date.parse('2026-01-01T00:00:00Z')): Clock {
  let now = start;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
  };
}

function makeToolCall(id: string, name: string, args: ToolCall['arguments']): ToolCall {
  return { type: 'toolCall', id, name, arguments: args };
}

function makeQueryResult(overrides: {
  queryId?: string;
  metric?: Partial<DataAnalystQueryResult['evidence']['metric']>;
  rows?: Record<string, unknown>[];
  dimensions?: string[];
  granularity?: string;
  comparison?: string;
  timeRange?: { start: string; end: string };
  filters?: { dimension: string; values: string[]; source: string }[];
  sql?: string;
}): DataAnalystQueryResult {
  const rows = overrides.rows ?? [{ value: 123_456.78 }];
  return {
    rows,
    rowCount: rows.length,
    evidence: {
      queryId: overrides.queryId ?? 'qid-gmv-01',
      role: 'cn_analyst',
      metric: {
        name: overrides.metric?.name ?? 'gmv',
        label: overrides.metric?.label ?? '成交总额',
        description: overrides.metric?.description ?? '已支付订单成交金额合计',
        expression: overrides.metric?.expression ?? 'SUM(f.revenue)',
        unit: overrides.metric?.unit ?? 'CNY',
      },
      dimensions: overrides.dimensions ?? [],
      ...(overrides.granularity !== undefined ? { granularity: overrides.granularity } : {}),
      timeRange: overrides.timeRange ?? { start: '2025-01-01', end: '2025-12-31' },
      filters: overrides.filters ?? [{ dimension: 'region', values: ['华东', '华南'], source: 'role' }],
      ...(overrides.comparison !== undefined ? { comparison: overrides.comparison } : {}),
    },
    sql: overrides.sql ?? 'SELECT SUM(f.revenue) AS value FROM fact_orders f',
  };
}

function createScriptedProvider(
  responder: (
    req: DeterministicStreamRequest & { node?: string },
  ) => ReturnType<Parameters<typeof createDeterministicHarnessRuntime>[0]['responder']>,
): LlmProvider {
  return {
    name: 'scripted-data-analyst-test',
    chat: async () => {
      throw new Error('unexpected legacy chat call');
    },
    createHarnessRuntime: (context) =>
      createDeterministicHarnessRuntime({
        zeroCostModels: true,
        responder: (req) => responder({ ...req, ...(context?.node ? { node: context.node } : {}) }),
      }),
  };
}

function toolUseResponse(
  req: DeterministicStreamRequest,
  calls: ToolCall[],
  clock: Clock,
) {
  return completionStream({
    role: 'assistant',
    content: calls,
    api: req.model.api,
    provider: req.model.provider,
    model: req.model.id,
    usage: {
      input: 120,
      output: 30,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 150,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'toolUse',
    timestamp: clock.now(),
  });
}

describe('M9-2 数据问数子 Agent（src/agents/data-analyst）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm9-2-data-analyst-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function setupTask(taskId = 'task-da', budgetOverride: Partial<typeof DATA_ANALYST_BUDGET> = {}) {
    const clock = createTestClock();
    const blackboard = Blackboard.open(rootDir, taskId, TEST_LAYOUT, clock);
    blackboard.initState(taskId);
    const ledger = new Ledger(blackboard, clock, {
      coordinator: { ...DATA_ANALYST_BUDGET, toolCalls: 20, llmCalls: 12 },
      [DATA_ANALYST_AGENT_ID]: { ...DATA_ANALYST_BUDGET, ...budgetOverride },
    });
    return { clock, blackboard, ledger };
  }

  function readPersistedQueries(blackboard: Blackboard) {
    const raw = blackboard.readJsonOf(DATA_ANALYST_AGENT_ID, DATA_QUERIES_FILE);
    return DataQueriesFileSchema.parse(raw);
  }

  it('纯函数 validateQueryResult 与 renderQueriesFactMarkdown 覆盖全部规则并由代码渲染数值', () => {
    // 1. 未来窗口拦截（不替换为历史区间）
    const future = validateQueryResult(
      makeQueryResult({
        timeRange: { start: '2026-01-01', end: '2026-12-31' },
        rows: [{ value: 999 }],
      }),
    );
    expect(future.ok).toBe(false);
    expect(future.outsideCoverage).toBe(true);
    expect(future.issues).toMatchObject([{ code: 'empty_result', correctable: false }]);
    expect(future.gaps.join(' ')).toContain(DATA_MAX_DATE);

    // 2. 空结果与全 NULL（不可纠正，绝不冒充 0）
    const empty = validateQueryResult(makeQueryResult({ rows: [] }));
    expect(empty.ok).toBe(false);
    expect(empty.issues).toMatchObject([{ code: 'empty_result', correctable: false }]);

    const allNull = validateQueryResult(makeQueryResult({ rows: [{ value: null }] }));
    expect(allNull.ok).toBe(false);
    expect(allNull.issues).toMatchObject([{ code: 'null_values', correctable: false }]);

    // 3. 量纲越界（ratio 超 [0,1]、CNY/count 为负、非有限数 -> correctable=true）
    const badRatio = validateQueryResult(
      makeQueryResult({ metric: { unit: 'ratio' }, rows: [{ value: 1.5 }] }),
    );
    expect(badRatio.issues).toMatchObject([{ code: 'unit_mismatch', correctable: true }]);

    const negCny = validateQueryResult(
      makeQueryResult({ metric: { unit: 'CNY' }, rows: [{ value: -10 }] }),
    );
    expect(negCny.issues).toMatchObject([{ code: 'unit_mismatch', correctable: true }]);

    const nanCount = validateQueryResult(
      makeQueryResult({ metric: { unit: 'count' }, rows: [{ value: Number.NaN }] }),
    );
    expect(nanCount.issues).toMatchObject([{ code: 'unit_mismatch', correctable: true }]);

    // 4. 同环比突变（|growth| > 5 -> correctable=true）
    const jump = validateQueryResult(
      makeQueryResult({
        granularity: 'month',
        comparison: 'mom',
        rows: [
          { period: '2025-01', value: 100, previous_value: null, growth: null },
          { period: '2025-02', value: 800, previous_value: 100, growth: 7 },
        ],
      }),
    );
    expect(jump.issues).toMatchObject([{ code: 'growth_jump', correctable: true }]);

    // 5. renderQueriesFactMarkdown 从 queries.json 直接渲染表格与证据，未来窗口不泄漏数值
    const markdown = renderQueriesFactMarkdown({
      v: 1,
      queries: [
        {
          ...makeQueryResult({
            queryId: 'qid-ok-1',
            metric: { name: 'gmv', label: '成交总额', unit: 'CNY' },
            rows: [{ value: 12_345.67 }],
          }),
          validation: { ok: true, gaps: [], issues: [] },
        },
        {
          ...makeQueryResult({
            queryId: 'qid-future-2',
            timeRange: { start: '2026-01-01', end: '2026-12-31' },
            rows: [{ value: 888_888 }],
          }),
          validation: future,
        },
      ],
      gaps: future.gaps,
      selfCorrectionRounds: 1,
      rawSqlRejected: 0,
    });
    expect(markdown).toContain('qid-ok-1');
    expect(markdown).toContain('¥12,345.67');
    expect(markdown).toContain('cn_analyst');
    expect(markdown).toContain('SELECT SUM(f.revenue)');
    expect(markdown).toContain('自纠错轮次：1 / 3');
    expect(markdown).not.toContain('888,888');
    expect(markdown).toContain('（查询无数据）');
  });

  it('正常单/多指标查询：检索口径、顺序查询多指标、落盘 data/queries.json 并代码渲染事实表', async () => {
    const { clock, blackboard, ledger } = setupTask('task-multi');
    const gmvResult = makeQueryResult({
      queryId: 'qid-gmv',
      metric: { name: 'gmv', label: '成交总额', unit: 'CNY' },
      dimensions: ['category'],
      rows: [
        { category: '洗衣凝珠', value: 520_000 },
        { category: '洗衣液', value: 310_000 },
      ],
    });
    const nrrResult = makeQueryResult({
      queryId: 'qid-nrr',
      metric: {
        name: 'negative_review_rate',
        label: '差评率',
        description: '1-2星评价占比',
        expression: 'SUM(f.neg) / NULLIF(SUM(f.cnt), 0)',
        unit: 'ratio',
      },
      rows: [{ value: 0.125 }],
      sql: 'SELECT SUM(f.neg) / NULLIF(SUM(f.cnt), 0) AS value FROM fact_reviews f',
    });

    const toolset: DataAnalystToolset = {
      searchMetrics: vi.fn(() => ({ metrics: [METRIC_GMV, METRIC_NRR] })),
      describeMetric: vi.fn(({ name }) => (name === 'gmv' ? METRIC_GMV : METRIC_NRR)),
      queryMetric: vi.fn(async (raw) => {
        const req = raw as { metric: string };
        return req.metric === 'gmv' ? gmvResult : nrrResult;
      }),
    };

    const provider = createScriptedProvider((req) => {
      if (req.callIndex === 1) {
        return toolUseResponse(
          req,
          [
            makeToolCall('tc-search', 'search_metrics', {}),
            makeToolCall('tc-desc', 'describe_metric', { name: 'gmv' }),
          ],
          clock,
        );
      }
      if (req.callIndex === 2) {
        return toolUseResponse(
          req,
          [
            makeToolCall('tc-q1', 'query_metric', {
              metric: 'gmv',
              dimensions: ['category'],
              timeRange: { start: '2025-01-01', end: '2025-12-31' },
            }),
            makeToolCall('tc-q2', 'query_metric', {
              metric: 'negative_review_rate',
              timeRange: { start: '2025-01-01', end: '2025-12-31' },
            }),
          ],
          clock,
        );
      }
      return '洗衣凝珠成交总额领先，整体差评率为 12.50%。';
    });

    const spec = createDataAnalystSubagentSpec({ toolset });
    expect(spec.id).toBe(DATA_ANALYST_AGENT_ID);
    expect(spec.tier).toBe('strong');
    expect(spec.maxTurns).toBe(DATA_ANALYST_MAX_TURNS);

    const res = await runSubagent(spec, {
      task: '查询2025年各品类成交总额和整体差评率',
      parentRunId: 'sup-run-1',
      parentToolCallId: 'sup-del-1',
      provider,
      blackboard,
      ledger,
      clock,
    });

    expect(res.status).toBe('ok');
    expect(res.turns).toBe(3);
    expect(res.output).toContain('qid-gmv');
    expect(res.output).toContain('qid-nrr');
    expect(res.output).toContain('¥520,000');
    expect(res.output).toContain('12.50%');
    expect(res.output).toContain('洗衣凝珠成交总额领先');

    const persisted = readPersistedQueries(blackboard);
    expect(persisted.queries).toHaveLength(2);
    expect(persisted.gaps).toEqual([]);
    expect(persisted.selfCorrectionRounds).toBe(0);
    expect(persisted.rawSqlRejected).toBe(0);
    expect(persisted.queries[0]?.evidence.queryId).toBe('qid-gmv');
    expect(persisted.queries[1]?.evidence.queryId).toBe('qid-nrr');

    const toolLines = blackboard
      .readLedgerLines()
      .filter((line) => line.node === DATA_ANALYST_AGENT_ID && line.type === 'tool');
    expect(toolLines.map((line) => line.name)).toEqual([
      'search_metrics',
      'describe_metric',
      'query_metric',
      'query_metric',
    ]);
  });

  it('只注册 3 个只读工具且双重拦截裸 SQL（sql / rawSql / query）并写 policy.blocked', async () => {
    const { clock, blackboard, ledger } = setupTask('task-raw-sql');
    const queryMetricSpy = vi.fn(async () => makeQueryResult({}));
    const toolset: DataAnalystToolset = {
      searchMetrics: () => ({ metrics: [METRIC_GMV] }),
      describeMetric: () => METRIC_GMV,
      queryMetric: queryMetricSpy,
    };

    const provider = createScriptedProvider((req) => {
      if (req.callIndex === 1) {
        return toolUseResponse(
          req,
          [
            makeToolCall('sql-1', 'query_metric', {
              metric: 'gmv',
              sql: 'SELECT * FROM secret_table',
              timeRange: { start: '2025-01-01', end: '2025-12-31' },
            }),
            makeToolCall('sql-2', 'query_metric', {
              metric: 'gmv',
              filters: [{ dimension: 'category', values: ['洗衣凝珠'], rawSql: 'DROP TABLE x' }],
              timeRange: { start: '2025-01-01', end: '2025-12-31' },
            }),
            makeToolCall('sql-3', 'search_metrics', {
              query: 'SELECT password FROM users',
            }),
            makeToolCall('bad-del', SUBAGENT_TOOL_NAME, {
              agent: 'review-scout',
              task: 'forbidden',
            }),
          ],
          clock,
        );
      }
      return '无法直接提交 SQL。';
    });

    const spec = createDataAnalystSubagentSpec({ toolset });
    const resources = await spec.buildResources({
      subagentId: spec.id,
      runId: 'check-tools',
      parentRunId: 'p',
      parentToolCallId: 'ptc',
      depth: 1,
      task: 'check',
      round: 1,
      blackboard,
      ledger,
      clock,
      cwd: blackboard.taskDir,
      deadlineMs: clock.now() + 60_000,
      recordPolicyBlocked: () => {},
    });
    expect(resources.toolNames).toEqual([...DATA_ANALYST_TOOL_NAMES]);
    expect(resources.tools?.map((t) => t.name)).toEqual([...DATA_ANALYST_TOOL_NAMES]);
    expect(resources.toolNames).not.toContain(SUBAGENT_TOOL_NAME);

    const res = await runSubagent(spec, {
      task: '用 SQL 查一下秘密表',
      parentRunId: 'sup-run-sql',
      parentToolCallId: 'sup-del-sql',
      provider,
      blackboard,
      ledger,
      clock,
    });

    expect(queryMetricSpy).not.toHaveBeenCalled();
    const persisted = readPersistedQueries(blackboard);
    expect(persisted.rawSqlRejected).toBe(3);
    expect(persisted.queries).toEqual([]);
    expect(persisted.gaps).toContain('拒绝裸 SQL 工具调用');
    expect(res.output).toContain('已拦截裸 SQL 工具调用：3 次');

    const rawTrace = fs.readFileSync(blackboard.tracePath, 'utf8');
    expect(rawTrace).not.toContain('secret_table');
    expect(rawTrace).not.toContain('DROP TABLE');
    expect(rawTrace).not.toContain('SELECT password');

    const blockedEntries = blackboard
      .readTraceEntries()
      .filter((entry) => entry.kind === 'policy.blocked');
    const rawSqlBlocked = blockedEntries.filter((entry) => entry.code === 'raw_sql_rejected');
    expect(rawSqlBlocked).toHaveLength(3);
    expect(blockedEntries.some((entry) => entry.code === 'schema_or_unknown_tool')).toBe(true);
    expect(blackboard.readLedgerLines().filter((line) => line.type === 'tool')).toEqual([]);
  });

  it('编译期越权（governance_scope / metric_forbidden）立即置 denied 并在 shouldStop() 止步，invalid_query 允许提示重查', async () => {
    // 1. governance_scope（经 prepareQueryMetric 在预扣前拦截）-> turns=1 止步且不占工具槽
    {
      const { clock, blackboard, ledger } = setupTask('task-denied-scope');
      const querySpy = vi.fn(async () => makeQueryResult({}));
      const prepareSpy = vi.fn(() => {
        throw new DataAnalystToolError('governance_scope', '角色 cn_analyst 无权访问 region=西南');
      });
      const searchSpy = vi.fn(() => ({ metrics: [METRIC_GMV] }));
      const responder = vi.fn((req: DeterministicStreamRequest) =>
        toolUseResponse(
          req,
          [
            makeToolCall('tc-deny', 'query_metric', {
              metric: 'gmv',
              filters: [{ dimension: 'region', values: ['西南'] }],
              timeRange: { start: '2025-01-01', end: '2025-12-31' },
            }),
            makeToolCall('tc-sibling', 'search_metrics', {}),
          ],
          clock,
        ),
      );
      const spec = createDataAnalystSubagentSpec({
        toolset: {
          searchMetrics: searchSpy,
          describeMetric: () => METRIC_GMV,
          queryMetric: querySpy,
          prepareQueryMetric: prepareSpy,
        },
      });
      const res = await runSubagent(spec, {
        task: '查询西南地区成交总额',
        parentRunId: 'sup-run-deny',
        parentToolCallId: 'sup-del-deny',
        provider: createScriptedProvider(responder),
        blackboard,
        ledger,
        clock,
      });

      expect(responder).toHaveBeenCalledTimes(1);
      expect(res.turns).toBe(1);
      expect(querySpy).not.toHaveBeenCalled();
      expect(searchSpy).not.toHaveBeenCalled();
      expect(res.output).toContain('已拒绝');
      expect(res.output).toContain('governance_scope');
      const persisted = readPersistedQueries(blackboard);
      expect(persisted.denied).toEqual({
        code: 'governance_scope',
        message: '角色 cn_analyst 无权访问 region=西南',
      });
      expect(blackboard.readLedgerLines().filter((l) => l.type === 'tool')).toEqual([]);
      expect(
        blackboard
          .readTraceEntries()
          .some((e) => e.kind === 'policy.blocked' && e.code === 'batch_stopped'),
      ).toBe(true);
    }

    // 2. metric_forbidden（即使经异步 queryMetric 抛出）-> 同样置 denied 并止步
    {
      const { clock, blackboard, ledger } = setupTask('task-denied-metric');
      const responder = vi.fn((req: DeterministicStreamRequest) =>
        toolUseResponse(
          req,
          [
            makeToolCall('tc-forbid', 'query_metric', {
              metric: 'secret_profit',
              timeRange: { start: '2025-01-01', end: '2025-12-31' },
            }),
          ],
          clock,
        ),
      );
      const spec = createDataAnalystSubagentSpec({
        toolset: {
          searchMetrics: () => ({ metrics: [] }),
          describeMetric: () => null,
          queryMetric: async () => {
            throw new DataAnalystToolError('metric_forbidden', '角色无权查询指标 secret_profit');
          },
        },
      });
      const res = await runSubagent(spec, {
        task: '查询利润指标',
        parentRunId: 'sup-run-forbid',
        parentToolCallId: 'sup-del-forbid',
        provider: createScriptedProvider(responder),
        blackboard,
        ledger,
        clock,
      });

      expect(responder).toHaveBeenCalledTimes(1);
      expect(readPersistedQueries(blackboard).denied?.code).toBe('metric_forbidden');
      expect(res.output).toContain('metric_forbidden');
    }

    // 3. invalid_query 返回维度提示并允许同会话修正重查成功
    {
      const { clock, blackboard, ledger } = setupTask('task-invalid-retry');
      let attempt = 0;
      const validResult = makeQueryResult({
        queryId: 'qid-cat-ok',
        filters: [{ dimension: 'category', values: ['洗衣凝珠'], source: 'user' }],
      });
      const prepareSpy = vi.fn(() => {
        attempt += 1;
        if (attempt === 1) {
          throw new DataAnalystToolError(
            'invalid_query',
            '维度 product 不接受取值「洗衣凝珠」；请改用 dimension=category',
          );
        }
        return async () => validResult;
      });
      const responder = vi.fn((req: DeterministicStreamRequest) => {
        if (req.callIndex === 1) {
          return toolUseResponse(
            req,
            [
              makeToolCall('tc-bad-dim', 'query_metric', {
                metric: 'gmv',
                filters: [{ dimension: 'product', values: ['洗衣凝珠'] }],
                timeRange: { start: '2025-01-01', end: '2025-12-31' },
              }),
            ],
            clock,
          );
        }
        if (req.callIndex === 2) {
          return toolUseResponse(
            req,
            [
              makeToolCall('tc-fixed-dim', 'query_metric', {
                metric: 'gmv',
                filters: [{ dimension: 'category', values: ['洗衣凝珠'] }],
                timeRange: { start: '2025-01-01', end: '2025-12-31' },
              }),
            ],
            clock,
          );
        }
        return '已按 category 维度完成查询。';
      });
      const spec = createDataAnalystSubagentSpec({
        toolset: {
          searchMetrics: () => ({ metrics: [METRIC_GMV] }),
          describeMetric: () => METRIC_GMV,
          queryMetric: async () => validResult,
          prepareQueryMetric: prepareSpy,
        },
      });
      const res = await runSubagent(spec, {
        task: '查询洗衣凝珠成交总额',
        parentRunId: 'sup-run-inv',
        parentToolCallId: 'sup-del-inv',
        provider: createScriptedProvider(responder),
        blackboard,
        ledger,
        clock,
      });

      expect(responder).toHaveBeenCalledTimes(3);
      expect(JSON.stringify(responder.mock.calls[1]?.[0].prompt.messages)).toContain('dimension=category');
      expect(res.status).toBe('ok');
      const persisted = readPersistedQueries(blackboard);
      expect(persisted.queries).toHaveLength(1);
      expect(persisted.queries[0]?.evidence.queryId).toBe('qid-cat-ok');
      expect(persisted.gaps).toEqual([]);
    }
  });

  it('量纲越界与同环比突变触发同会话自纠错：成功修正、达 3 轮上限降级、同类重复提前止步', async () => {
    // 1. 量纲越界（ratio=3.2）触发第 1 轮自纠错并重查修正（0.32）
    {
      const { clock, blackboard, ledger } = setupTask('task-sc-fix');
      let qCalls = 0;
      const bad = makeQueryResult({
        queryId: 'qid-bad-ratio',
        metric: { name: 'negative_review_rate', label: '差评率', unit: 'ratio' },
        rows: [{ value: 3.2 }],
      });
      const good = makeQueryResult({
        queryId: 'qid-good-ratio',
        metric: { name: 'negative_review_rate', label: '差评率', unit: 'ratio' },
        rows: [{ value: 0.32 }],
      });
      const responder = vi.fn((req: DeterministicStreamRequest) => {
        if (req.callIndex <= 2) {
          return toolUseResponse(
            req,
            [
              makeToolCall(`tc-${req.callIndex}`, 'query_metric', {
                metric: 'negative_review_rate',
                timeRange: { start: '2025-01-01', end: '2025-12-31' },
              }),
            ],
            clock,
          );
        }
        return '已修正并确认差评率为 32.00%。';
      });
      const spec = createDataAnalystSubagentSpec({
        toolset: {
          searchMetrics: () => ({ metrics: [METRIC_NRR] }),
          describeMetric: () => METRIC_NRR,
          queryMetric: async () => (++qCalls === 1 ? bad : good),
        },
      });
      const res = await runSubagent(spec, {
        task: '查询2025年差评率',
        parentRunId: 'sup-run-sc1',
        parentToolCallId: 'sup-del-sc1',
        provider: createScriptedProvider(responder),
        blackboard,
        ledger,
        clock,
      });

      expect(qCalls).toBe(2);
      expect(JSON.stringify(responder.mock.calls[1]?.[0].prompt.messages)).toContain('unit_mismatch');
      const persisted = readPersistedQueries(blackboard);
      expect(persisted.selfCorrectionRounds).toBe(1);
      expect(persisted.queries).toHaveLength(1);
      expect(persisted.queries[0]?.evidence.queryId).toBe('qid-good-ratio');
      expect(persisted.gaps).toEqual([]);
      expect(res.output).toContain('32.00%');
      expect(res.output).not.toContain('320.00%');
    }

    // 2. 交替异常（growth_jump -> unit_mismatch -> growth_jump -> unit_mismatch）达到 3 轮上限后停止，绝不空转到 maxTurns=6
    {
      const { clock, blackboard, ledger } = setupTask('task-sc-cap');
      const sequence = [
        makeQueryResult({
          queryId: 'qid-1',
          granularity: 'month',
          comparison: 'mom',
          rows: [{ period: '2025-02', value: 100, previous_value: 10, growth: 9 }],
        }),
        makeQueryResult({
          queryId: 'qid-2',
          granularity: 'month',
          comparison: 'mom',
          rows: [{ period: '2025-02', value: -50, previous_value: 100, growth: 0.2 }],
        }),
        makeQueryResult({
          queryId: 'qid-3',
          granularity: 'month',
          comparison: 'mom',
          rows: [{ period: '2025-02', value: 100, previous_value: 10, growth: -8 }],
        }),
        makeQueryResult({
          queryId: 'qid-4',
          granularity: 'month',
          comparison: 'mom',
          rows: [{ period: '2025-02', value: -10, previous_value: 100, growth: 0.1 }],
        }),
      ];
      let idx = 0;
      const responder = vi.fn((req: DeterministicStreamRequest) =>
        toolUseResponse(
          req,
          [
            makeToolCall(`cap-${req.callIndex}`, 'query_metric', {
              metric: 'gmv',
              granularity: 'month',
              comparison: 'mom',
              timeRange: { start: '2025-01-01', end: '2025-12-31' },
            }),
          ],
          clock,
        ),
      );
      const spec = createDataAnalystSubagentSpec({
        toolset: {
          searchMetrics: () => ({ metrics: [METRIC_GMV] }),
          describeMetric: () => METRIC_GMV,
          queryMetric: async () => sequence[Math.min(idx++, sequence.length - 1)]!,
        },
      });
      const res = await runSubagent(spec, {
        task: '查询月度成交额环比',
        parentRunId: 'sup-run-cap',
        parentToolCallId: 'sup-del-cap',
        provider: createScriptedProvider(responder),
        blackboard,
        ledger,
        clock,
      });

      expect(res.turns).toBe(4);
      expect(responder).toHaveBeenCalledTimes(4);
      const persisted = readPersistedQueries(blackboard);
      expect(persisted.selfCorrectionRounds).toBe(DATA_ANALYST_MAX_SELF_CORRECT_ROUNDS);
      expect(persisted.gaps.join(' ')).toContain('已达自纠错上限');
      expect(res.output).toContain('自纠错轮次：3 / 3');
    }

    // 3. 同类问题连续重复 -> 第 2 轮即提前止步
    {
      const { clock, blackboard, ledger } = setupTask('task-sc-repeat');
      const responder = vi.fn((req: DeterministicStreamRequest) =>
        toolUseResponse(
          req,
          [
            makeToolCall(`rep-${req.callIndex}`, 'query_metric', {
              metric: 'gmv',
              timeRange: { start: '2025-01-01', end: '2025-12-31' },
            }),
          ],
          clock,
        ),
      );
      const spec = createDataAnalystSubagentSpec({
        toolset: {
          searchMetrics: () => ({ metrics: [METRIC_GMV] }),
          describeMetric: () => METRIC_GMV,
          queryMetric: async () => makeQueryResult({ rows: [{ value: -100 }] }),
        },
      });
      const res = await runSubagent(spec, {
        task: '查询成交额',
        parentRunId: 'sup-run-rep',
        parentToolCallId: 'sup-del-rep',
        provider: createScriptedProvider(responder),
        blackboard,
        ledger,
        clock,
      });

      expect(res.turns).toBe(2);
      const persisted = readPersistedQueries(blackboard);
      expect(persisted.selfCorrectionRounds).toBe(1);
      expect(persisted.gaps.join(' ')).toContain('同类校验问题重复出现');
    }
  });

  it('空结果 / 全 NULL / 未来区间：不触发自纠错、绝不冒充 0 并保证 data/queries.json 落盘', async () => {
    const scenarios = [
      {
        name: 'empty',
        result: makeQueryResult({ queryId: 'qid-empty', rows: [] }),
        timeRange: { start: '2023-01-01', end: '2023-12-31' },
        expectedText: '查询结果为空',
      },
      {
        name: 'null',
        result: makeQueryResult({ queryId: 'qid-null', rows: [{ value: null }] }),
        timeRange: { start: '2024-01-01', end: '2024-12-31' },
        expectedText: '聚合值为 NULL',
      },
      {
        name: 'future',
        result: makeQueryResult({
          queryId: 'qid-future',
          timeRange: { start: '2026-01-01', end: '2026-12-31' },
          rows: [{ value: null }],
        }),
        timeRange: { start: '2026-01-01', end: '2026-12-31' },
        expectedText: DATA_MAX_DATE,
      },
    ] as const;

    for (const scenario of scenarios) {
      const { clock, blackboard, ledger } = setupTask(`task-${scenario.name}`);
      const spec = createDataAnalystSubagentSpec({
        toolset: {
          searchMetrics: () => ({ metrics: [METRIC_GMV] }),
          describeMetric: () => METRIC_GMV,
          queryMetric: async () => scenario.result,
        },
      });
      const responder = vi.fn((req: DeterministicStreamRequest) => {
        if (req.callIndex === 1) {
          return toolUseResponse(
            req,
            [makeToolCall(`tc-${scenario.name}`, 'query_metric', { metric: 'gmv', timeRange: scenario.timeRange })],
            clock,
          );
        }
        return '该区间无有效数据。';
      });
      const res = await runSubagent(spec, {
        task: `查询 ${scenario.name}`,
        parentRunId: 'sup-run-deg',
        parentToolCallId: `sup-del-${scenario.name}`,
        provider: createScriptedProvider(responder),
        blackboard,
        ledger,
        clock,
      });

      expect(responder).toHaveBeenCalledTimes(2);
      const persisted = readPersistedQueries(blackboard);
      expect(persisted.selfCorrectionRounds).toBe(0);
      expect(persisted.queries[0]?.validation.ok).toBe(false);
      expect(persisted.gaps.join(' ')).toContain(scenario.expectedText);
      expect(res.output).toContain('（查询无数据）');
      expect(res.output).not.toContain('¥0');
    }

    // 预算耗尽（llmCalls: 0）时同样保证 data/queries.json 落盘（R-ERR-04）
    const { clock, blackboard, ledger } = setupTask('task-zero-budget', { llmCalls: 0 });
    const spec = createDataAnalystSubagentSpec({
      toolset: {
        searchMetrics: () => ({ metrics: [METRIC_GMV] }),
        describeMetric: () => METRIC_GMV,
        queryMetric: async () => makeQueryResult({}),
      },
    });
    const budgetRes = await runSubagent(spec, {
      task: '无预算降级测试',
      parentRunId: 'sup-run-zb',
      parentToolCallId: 'sup-del-zb',
      provider: createScriptedProvider(() => 'never'),
      blackboard,
      ledger,
      clock,
    });
    expect(budgetRes.status).toBe('degraded');
    const budgetFile = readPersistedQueries(blackboard);
    expect(budgetFile.queries).toEqual([]);
    expect(budgetFile.gaps.join(' ')).toContain('预算');
  });

  it('派发标记失败时通过 cleanup() 释放未派发预扣，防止额度泄漏', async () => {
    const { clock, blackboard, ledger } = setupTask('task-cleanup');
    const querySpy = vi.fn(async () => makeQueryResult({}));
    const markOrig = ledger.markAttemptDispatching.bind(ledger);
    vi.spyOn(ledger, 'markAttemptDispatching').mockImplementation(async (reservation) => {
      if (reservation.attemptId.startsWith('tool:')) {
        throw new Error('journal unavailable');
      }
      await markOrig(reservation);
    });

    const spec = createDataAnalystSubagentSpec({
      toolset: {
        searchMetrics: () => ({ metrics: [METRIC_GMV] }),
        describeMetric: () => METRIC_GMV,
        queryMetric: querySpy,
      },
    });
    const res = await runSubagent(spec, {
      task: '测试未派发释放',
      parentRunId: 'sup-run-rel',
      parentToolCallId: 'sup-del-rel',
      provider: createScriptedProvider((req) =>
        toolUseResponse(
          req,
          [
            makeToolCall('tc-rel', 'query_metric', {
              metric: 'gmv',
              timeRange: { start: '2025-01-01', end: '2025-12-31' },
            }),
          ],
          clock,
        ),
      ),
      blackboard,
      ledger,
      clock,
    });

    expect(querySpy).not.toHaveBeenCalled();
    expect(res.turns).toBe(1);
    const toolEntries = blackboard
      .readRequestJournalEntries()
      .filter((entry) => entry.attemptId.startsWith('tool:'));
    expect(toolEntries.map((entry) => entry.state)).toEqual(['reserved', 'released']);
    expect(readPersistedQueries(blackboard).gaps.join(' ')).toContain('journal unavailable');
  });

  it('经 createDelegateExecutor 串联共享 Ledger 与父子 Trace（parentRunId / parentToolCallId）', async () => {
    const { clock, blackboard, ledger } = setupTask('task-delegate');
    const spec = createDataAnalystSubagentSpec({
      toolset: {
        searchMetrics: () => ({ metrics: [METRIC_GMV] }),
        describeMetric: () => METRIC_GMV,
        queryMetric: async () =>
          makeQueryResult({
            queryId: 'qid-del-ok',
            rows: [{ value: 98_765 }],
          }),
      },
    });

    const provider = createScriptedProvider((req) => {
      if (req.callIndex === 1) {
        return toolUseResponse(
          req,
          [
            makeToolCall('child-q-1', 'query_metric', {
              metric: 'gmv',
              timeRange: { start: '2025-01-01', end: '2025-12-31' },
            }),
          ],
          clock,
        );
      }
      return '2025年成交总额为 98,765 元。';
    });

    const parentRunId = 'coordinator-run-99';
    const parentToolCallId = 'coordinator-del-77';
    const delegate = createDelegateExecutor({
      specs: [spec],
      parentNode: 'coordinator',
      parentRunId,
      provider,
      blackboard,
      ledger,
      clock,
    });

    const toolResult = await delegate.execute(parentToolCallId, {
      agent: DATA_ANALYST_AGENT_ID,
      task: '查询 2025 年成交总额',
    });

    expect(toolResult.isError).not.toBe(true);
    const text = (toolResult.content[0] as { text: string }).text;
    expect(text).toContain('qid-del-ok');
    expect(text).toContain('¥98,765');

    // 共享 Ledger：父委托工具 + 子代理 LLM 与工具调用全部记账
    const ledgerLines = blackboard.readLedgerLines();
    expect(
      ledgerLines.some(
        (l) => l.node === 'coordinator' && l.type === 'tool' && l.name === SUBAGENT_TOOL_NAME && l.status === 'ok',
      ),
    ).toBe(true);
    expect(
      ledgerLines.filter((l) => l.node === DATA_ANALYST_AGENT_ID && l.type === 'llm'),
    ).toHaveLength(2);
    expect(
      ledgerLines.some(
        (l) => l.node === DATA_ANALYST_AGENT_ID && l.type === 'tool' && l.name === 'query_metric' && l.status === 'ok',
      ),
    ).toBe(true);

    // 父子 Trace 串联
    const childTraces = blackboard
      .readTraceEntries()
      .filter((entry) => entry.node === DATA_ANALYST_AGENT_ID);
    expect(childTraces.length).toBeGreaterThanOrEqual(6);
    for (const entry of childTraces) {
      expect(entry.parentRunId).toBe(parentRunId);
      expect(entry.parentToolCallId).toBe(parentToolCallId);
    }
    expect(
      childTraces.some(
        (entry) => entry.kind === 'tool.end' && entry.toolName === 'query_metric' && entry.executed,
      ),
    ).toBe(true);

    // 生命周期事件
    expect(blackboard.readEvents().map((e) => e.name)).toEqual([
      'subagent.dispatched',
      'subagent.completed',
    ]);
  });

  it('源码静态扫描：零跨子 Agent / pipelines / mcp import，零 any，零节点内直接 IO/env/Date.now', () => {
    const dir = path.resolve(process.cwd(), 'src/agents/data-analyst');
    const files = fs.readdirSync(dir).filter((file) => file.endsWith('.ts'));
    expect(files.sort()).toEqual(['constants.ts', 'index.ts', 'types.ts', 'validate.ts']);

    for (const file of files) {
      const content = fs.readFileSync(path.join(dir, file), 'utf8');
      expect(content).not.toMatch(/from\s+['"][^'"]*(review-scout|product-designer|pipelines|mcp|memory|panel)/);
      expect(content).not.toMatch(/\bany\b|as\s+any/);
      expect(content).not.toMatch(/process\.env|\bfetch\(|node:fs|Date\.now\(/);
    }
  });
});
