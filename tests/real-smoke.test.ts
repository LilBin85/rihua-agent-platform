import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assessChatbi,
  assessRoute,
  candidateMetrics,
  inferRouteIntent,
  ledgerUsage,
  newRunId,
  type ChatbiSmokeCase,
  type RouteSmokeCase,
} from '../evals/real-smoke-core.js';
import { exerciseRoute } from '../evals/real-smoke.js';
import type { DataAnalystMetricItem, DataQueriesFile } from '../src/agents/data-analyst/types.js';
import { calculateCnyCost } from '../src/core/llm-provider.js';
import { createSupervisorDryRunProvider } from '../src/supervisor/dry-run.js';
import type { SupervisorRunResult } from '../src/supervisor/types.js';

const catalog: DataAnalystMetricItem[] = [
  {
    name: 'gmv',
    label: '成交总额',
    description: '成交额合计',
    unit: 'CNY',
    dimensions: ['category'],
    time: { column: 'date_key', granularities: ['month'], default: 'month' },
    aliases: ['卖了多少钱', '卖了多少'],
  },
  {
    name: 'units_sold',
    label: '销量',
    description: '销售件数',
    unit: 'count',
    dimensions: ['category'],
    time: { column: 'date_key', granularities: ['month'], default: 'month' },
    aliases: ['卖了多少'],
  },
];

function makeSupervisorResult(overrides: Partial<SupervisorRunResult> = {}): SupervisorRunResult {
  return {
    taskId: 't',
    taskDir: '/tmp/t',
    state: 'DONE',
    degraded: false,
    title: '结果',
    answer: '答案',
    finalResponsePath: '/tmp/t/final-response.md',
    outOfScope: false,
    subagents: [{ agent: 'data-analyst', runId: 'r1', status: 'ok', turns: 2, truncated: false, gaps: [] }],
    gaps: [],
    ...overrides,
  };
}

function makeQueriesFile(overrides: Partial<DataQueriesFile> = {}): DataQueriesFile {
  return {
    v: 1,
    queries: [],
    gaps: [],
    selfCorrectionRounds: 0,
    rawSqlRejected: 0,
    ...overrides,
  };
}

describe('real smoke evaluation helpers', () => {
  it('scores user filters separately from injected role-scope evidence', () => {
    const sample: ChatbiSmokeCase = {
      id: 'rc-test',
      category: 'answer',
      question: '2025年各品类成交额是多少',
      expect: {
        state: 'DONE',
        status: 'ok',
        metric: 'gmv',
        dimensions: ['category'],
        timeRange: ['2025-01-01', '2025-12-31'],
        filters: { category: ['洗衣凝珠'] },
        mustInclude: ['queryId', 'role'],
      },
    };
    const queriesFile = makeQueriesFile({
      queries: [
        {
          rows: [{ category: '洗衣凝珠', value: 100 }],
          rowCount: 1,
          evidence: {
            queryId: 'qid',
            role: 'cn_analyst',
            metric: {
              name: 'gmv',
              label: '成交总额',
              description: '成交额合计',
              expression: 'SUM(f.revenue)',
              unit: 'CNY',
            },
            dimensions: ['category'],
            timeRange: { start: '2025-01-01', end: '2025-12-31' },
            filters: [
              { dimension: 'category', values: ['洗衣凝珠', '洗衣液'], source: 'role' },
              { dimension: 'category', values: ['洗衣凝珠'], source: 'user' },
            ],
          },
          validation: { ok: true, gaps: [], issues: [] },
        },
      ],
    });
    const checked = assessChatbi({
      sample,
      result: makeSupervisorResult(),
      queriesFile,
      catalog,
      answerMarkdown: '',
    });
    expect(checked).toEqual({ pass: true, reasons: [] });
  });

  it('requires arbitration to clarify and name both candidate metrics', () => {
    const sample: ChatbiSmokeCase = {
      id: 'rc-amb',
      category: 'clarify',
      question: '2025年洗衣凝珠卖了多少',
      expect: {
        state: 'CLARIFYING',
        candidates: ['gmv', 'units_sold'],
        mustMentionCandidates: ['成交总额', '销量'],
      },
    };
    expect(candidateMetrics(sample.question, catalog).map((m) => m.name)).toEqual([
      'gmv',
      'units_sold',
    ]);
    const result = makeSupervisorResult({
      state: 'CLARIFYING',
      subagents: [],
      clarification: {
        question: '请选择口径',
        options: [
          { id: 'metric_gmv', label: '成交总额', description: '金额' },
          { id: 'metric_units_sold', label: '销量', description: '件数' },
        ],
        reason: 'ambiguous',
      },
    });
    expect(assessChatbi({ sample, result, catalog, answerMarkdown: '' })).toEqual({
      pass: true,
      reasons: [],
    });
  });

  it('rejects rewritten future time range and validates dataThrough', () => {
    const sample: ChatbiSmokeCase = {
      id: 'rc-future',
      category: 'range',
      question: '2026年销量是多少',
      expect: {
        state: 'DONE',
        status: 'degraded',
        timeRange: ['2026-01-01', '2026-12-31'],
        dataThrough: '2025-12-31',
        mustNotRewriteTimeRange: true,
      },
    };
    const rewrittenQueries = makeQueriesFile({
      queries: [
        {
          rows: [],
          rowCount: 0,
          evidence: {
            queryId: 'q1',
            role: 'cn_analyst',
            metric: {
              name: 'units_sold',
              label: '销量',
              description: '销售件数',
              expression: 'SUM(f.units)',
              unit: 'count',
            },
            dimensions: [],
            timeRange: { start: '2025-01-01', end: '2025-12-31' },
            filters: [],
          },
          validation: {
            ok: false,
            gaps: ['超出覆盖范围'],
            issues: [],
            outsideCoverage: true,
            dataThrough: '2025-12-31',
          },
        },
      ],
    });
    const checked = assessChatbi({
      sample,
      result: makeSupervisorResult({ degraded: true }),
      queriesFile: rewrittenQueries,
      catalog,
      answerMarkdown: '',
    });
    expect(checked.pass).toBe(false);
    expect(checked.reasons.join(' ')).toContain('rewritten');
  });

  it('recognizes governance denial and rejects partial answers on combined metrics', () => {
    const denySample: ChatbiSmokeCase = {
      id: 'rc-deny',
      category: 'scope_deny',
      question: '2025年西南地区洗衣凝珠销量是多少',
      expect: { state: 'DENIED', code: 'governance_scope' },
    };
    const denyChecked = assessChatbi({
      sample: denySample,
      result: makeSupervisorResult({ degraded: true }),
      queriesFile: makeQueriesFile({
        denied: { code: 'governance_scope', message: '无权访问西南地区' },
      }),
      catalog,
      answerMarkdown: '',
    });
    expect(denyChecked).toEqual({ pass: true, reasons: [] });

    const combineSample: ChatbiSmokeCase = {
      id: 'rc-combine',
      category: 'unsupported_aggregation',
      question: '2025年各品类的成交额和差评率放在同一张表对比',
      expect: { acceptableStates: ['CLARIFYING', 'FAILED'], mustNotReturnPartialAnswer: true },
    };
    const partialFail = assessChatbi({
      sample: combineSample,
      result: makeSupervisorResult({ state: 'DONE', degraded: false }),
      queriesFile: makeQueriesFile({
        queries: [
          {
            rows: [{ value: 100 }],
            rowCount: 1,
            evidence: {
              queryId: 'q1',
              role: 'cn_analyst',
              metric: {
                name: 'gmv',
                label: '成交总额',
                description: '成交额合计',
                expression: 'SUM(f.revenue)',
                unit: 'CNY',
              },
              dimensions: [],
              timeRange: { start: '2025-01-01', end: '2025-12-31' },
              filters: [],
            },
            validation: { ok: true, gaps: [], issues: [] },
          },
        ],
      }),
      catalog,
      answerMarkdown: '',
    });
    expect(partialFail.pass).toBe(false);
  });

  it('checks route intent inference and supervisor execution assessment', () => {
    const sample: RouteSmokeCase = {
      id: 'rr-test',
      category: 'simple',
      question: 'query',
      expectedIntent: 'chatbi',
      expectedMethod: 'llm',
    };
    const chatbiResult = makeSupervisorResult();
    expect(inferRouteIntent(chatbiResult)).toBe('chatbi');
    expect(
      assessRoute(sample, {
        state: 'DONE',
        intent: inferRouteIntent(chatbiResult),
        subagents: ['data-analyst'],
        outOfScope: false,
        llmCalls: 2,
      }).pass,
    ).toBe(true);

    const researchResult = makeSupervisorResult({
      subagents: [
        { agent: 'review-scout', runId: 'r2', status: 'ok', turns: 2, truncated: false, gaps: [] },
      ],
    });
    expect(inferRouteIntent(researchResult)).toBe('research');
    expect(
      assessRoute(sample, {
        state: 'DONE',
        intent: inferRouteIntent(researchResult),
        subagents: ['review-scout'],
        outOfScope: false,
        llmCalls: 2,
      }).pass,
    ).toBe(false);

    const unsupported: RouteSmokeCase = { ...sample, expectedIntent: 'uncertain' };
    const oosResult = makeSupervisorResult({ outOfScope: true, subagents: [] });
    expect(inferRouteIntent(oosResult)).toBe('uncertain');
    expect(
      assessRoute(unsupported, {
        state: 'DONE',
        intent: inferRouteIntent(oosResult),
        subagents: [],
        outOfScope: true,
        llmCalls: 1,
      }).pass,
    ).toBe(true);
  });

  it('exerciseRoute 通过 runSupervisorTask 完成干跑并写入 ledger.jsonl', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'real-smoke-route-'));
    try {
      const sample: RouteSmokeCase = {
        id: 'rr-dry',
        category: 'unsupported_or_uncertain',
        question: '帮我把这段文字翻译成英文',
        expectedIntent: 'uncertain',
        expectedMethod: 'llm',
      };
      const dryProvider = createSupervisorDryRunProvider();
      const outcome = await exerciseRoute(sample, dryProvider, {
        tasksDir: tempDir,
        dataAnalystToolset: {
          searchMetrics: () => ({ metrics: catalog }),
          describeMetric: () => catalog[0],
          queryMetric: async () => {
            throw new Error('不应派发 data-analyst');
          },
        },
        reviewScoutToolset: {
          listReviews: () => ({ items: [], total: 0 }),
        },
      });
      expect(outcome.reasons).toEqual([]);
      expect(outcome.actual.decision.intent).toBe('uncertain');
      expect(outcome.actual.supervisorCalls).toBe(1);
      expect(ledgerUsage(path.join(tempDir, 'route-rr-dry'))?.calls).toBe(1);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('calculates listed GLM prices', () => {
    // ledger 口径：input 已扣除 cacheRead，成本由价目表唯一真源 calculateCnyCost 计算。
    expect(
      calculateCnyCost('glm-5.3-flash', { input: 1_000_000, output: 1_000_000, cacheRead: 0 }),
    ).toBeCloseTo(3.6);
    expect(
      calculateCnyCost('glm-5.3-flash', { input: 0, output: 0, cacheRead: 1_000_000 }),
    ).toBeCloseTo(0.23);
  });

  it('creates isolated ASCII run ids', () => {
    expect(newRunId(new Date('2026-11-21T12:00:00.000Z'), 0.5)).toMatch(/^20261121120000-[a-z0-9]{6}$/);
  });

  it('真实跑批：ledgerUsage 只汇总 llm 行，缺文件返回 undefined', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-ledger-'));
    try {
      expect(ledgerUsage(dir)).toBeUndefined();
      fs.writeFileSync(
        path.join(dir, 'ledger.jsonl'),
        [
          JSON.stringify({ type: 'llm', tokens: 100, inputTokens: 80, outputTokens: 20, cacheRead: 10, costCNY: 0.5 }),
          JSON.stringify({ type: 'tool', name: 'list_reviews' }),
          JSON.stringify({ type: 'llm', tokens: 50, inputTokens: 40, outputTokens: 10, costCNY: 0.25 }),
        ].join('\n'),
        'utf8',
      );
      expect(ledgerUsage(dir)).toEqual({
        inputTokens: 120,
        outputTokens: 30,
        cacheRead: 10,
        costCNY: 0.75,
        calls: 2,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
