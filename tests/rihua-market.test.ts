import { NODE_BUDGETS, RIHUA_LAYOUT } from '../src/pipelines/rihua/constants.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Blackboard, type Clock } from '../src/core/blackboard.js';
import { Ledger } from '../src/core/ledger.js';
import { INSIGHTS_FILE, MARKET_FILE, PLAN_FILE, REVIEWS_FILE } from '../src/pipelines/rihua/constants.js';
import {
  MarketSnapshotSchema,
  collectMarketSnapshot,
  renderMarketMarkdown,
  type MarketQuery,
} from '../src/pipelines/rihua/market.js';
import { createAnalystNode } from '../src/pipelines/rihua/nodes/analyst.js';
import { buildFinalReport } from '../src/pipelines/rihua/nodes/finalize.js';
import type { Review } from '../src/pipelines/rihua/types.js';
import { fakeClock } from './helpers/clock.js';
import { createScriptedProvider } from './helpers/fake-llm-provider.js';

/**
 * 数据中台事实（M5.5-1）：调研用上语义层指标。
 * 断言的三件事：① 数字来自语义层而不是模型；② 单指标失败不阻断调研；③ 报告与洞察里事实段可追溯 queryId。
 */

const TOPIC = '洗衣凝珠在年轻家庭市场的产品机会';

const DATASET: Review[] = [
  { sourceId: 'jd-1', platform: 'jd', category: '洗衣凝珠', rating: 5, text: '留香持久' },
  { sourceId: 'jd-2', platform: 'jd', category: '洗衣凝珠', rating: 2, text: '外膜没有完全溶解' },
  { sourceId: 'jd-3', platform: 'jd', category: '洗衣凝珠', rating: 1, text: '快洗模式下外膜不化' },
];

const METRIC_INFO: Record<string, { label: string; unit: string }> = {
  gmv: { label: '成交总额', unit: 'CNY' },
  units_sold: { label: '销量', unit: 'count' },
  negative_review_rate: { label: '差评率', unit: 'ratio' },
  rating_avg: { label: '平均评分', unit: 'score' },
};

const VALUES: Record<string, number> = {
  gmv: 58244279.8,
  units_sold: 760567,
  negative_review_rate: 0.1121,
  rating_avg: 4.12,
};

function evidenceOf(metric: string): {
  queryId: string;
  role: string;
  metric: { name: string; label: string; description: string; expression: string; unit: string };
  dimensions: string[];
  timeRange: { start: string; end: string };
  filters: { dimension: string; values: string[]; source: string }[];
} {
  const info = METRIC_INFO[metric] ?? { label: metric, unit: 'count' };
  return {
    queryId: `q-${metric}`,
    role: 'cn_analyst',
    metric: {
      name: metric,
      label: info.label,
      description: `${info.label}的口径说明`,
      expression: 'SUM(f.x)',
      unit: info.unit,
    },
    dimensions: [],
    timeRange: { start: '2025-01-01', end: '2025-12-31' },
    filters: [
      { dimension: 'region', values: ['华东', '华南', '华北'], source: 'role' },
      { dimension: 'category', values: ['洗衣凝珠', '洗衣液'], source: 'role' },
    ],
  };
}

/** 桩：按指标返回单值；`broken` 中的指标抛错（模拟越权/无数据）。 */
function fakeMarket(broken: readonly string[] = []): MarketQuery {
  return {
    async queryMetric(input) {
      if (broken.includes(input.metric)) throw new Error(`指标 ${input.metric} 不可用`);
      return {
        rows: [{ value: VALUES[input.metric] ?? 1 }],
        rowCount: 1,
        evidence: evidenceOf(input.metric),
      };
    },
  };
}

describe('collectMarketSnapshot（确定性快照）', () => {
  it('固定 4 个认证指标落成事实，带 queryId 与角色范围', async () => {
    const snapshot = await collectMarketSnapshot(fakeMarket(), '洗衣凝珠', fakeClock());
    expect(snapshot.facts.map((fact) => fact.metric)).toEqual([
      'gmv',
      'units_sold',
      'negative_review_rate',
      'rating_avg',
    ]);
    expect(snapshot.gaps).toEqual([]);
    expect(snapshot.facts[0]?.value).toBeCloseTo(58244279.8, 2);
    expect(snapshot.facts[0]?.queryId).toBe('q-gmv');
    expect(snapshot.facts[0]?.scope).toEqual([
      { dimension: 'region', values: ['华东', '华南', '华北'] },
      { dimension: 'category', values: ['洗衣凝珠', '洗衣液'] },
    ]);
    expect(MarketSnapshotSchema.safeParse(snapshot).success).toBe(true);
  });

  it('单指标失败只记缺口，其余事实照常产出（R-ERR-04）', async () => {
    const snapshot = await collectMarketSnapshot(fakeMarket(['gmv']), '洗衣凝珠', fakeClock());
    expect(snapshot.facts).toHaveLength(3);
    expect(snapshot.facts.some((fact) => fact.metric === 'gmv')).toBe(false);
    expect(snapshot.gaps.join('｜')).toContain('gmv');
    expect(snapshot.gaps.join('｜')).toContain('不可用');
  });

  it('查询无行/空值不当 0 汇报（R-ERR-03）', async () => {
    const empty: MarketQuery = {
      queryMetric: async (input) => ({ rows: [], rowCount: 0, evidence: evidenceOf(input.metric) }),
    };
    const snapshot = await collectMarketSnapshot(empty, '衣物柔顺剂', fakeClock());
    expect(snapshot.facts).toHaveLength(0);
    expect(snapshot.gaps).toHaveLength(4);
    expect(MarketSnapshotSchema.safeParse(snapshot).success).toBe(true);
    expect(renderMarketMarkdown(snapshot)).toContain('未取到数据中台指标');
  });
});

describe('Analyst 接入数据中台（注入式，不 import mcp）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-market-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function createEnv(): { clock: Clock; blackboard: Blackboard; ledger: Ledger } {
    const clock = fakeClock();
    const blackboard = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, clock);
    blackboard.initState('task-1');
    blackboard.writeJson('plan', PLAN_FILE, {
      topic: TOPIC,
      scope: { category: '洗衣凝珠', region: '全国', audience: '年轻家庭' },
      dataSources: ['dataset'],
      targetReviewCount: 200,
      deliverables: ['insights', 'prd'],
    });
    blackboard.writeJsonl('scout', REVIEWS_FILE, DATASET);
    return { clock, blackboard, ledger: new Ledger(blackboard, clock, NODE_BUDGETS) };
  }

  it('注入 market：落 analysis/market.json、记 tool 账、洞察含事实段', async () => {
    const env = createEnv();
    const provider = createScriptedProvider(() =>
      JSON.stringify({
        summary: '测试摘要',
        insights: [{ id: 'I-1', kind: 'opportunity', statement: '测试洞察', sourceIds: ['jd-2'] }],
      }),
    );
    const node = createAnalystNode({ provider, market: fakeMarket() });
    const output = await node.run({
      taskId: 'task-1',
      topic: TOPIC,
      round: 1,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    expect(output.status).toBe('ok');
    const snapshot = MarketSnapshotSchema.parse(env.blackboard.readJsonOf('analyst', MARKET_FILE));
    expect(snapshot.facts).toHaveLength(4);

    const marketLines = env.blackboard.readLedgerLines().filter((line) => line.name.startsWith('market.'));
    expect(marketLines).toHaveLength(4);
    expect(marketLines.every((line) => line.type === 'tool' && line.status === 'ok')).toBe(true);

    const insights = env.blackboard.readFile('analyst', INSIGHTS_FILE) ?? '';
    expect(insights).toContain('## 数据中台事实');
    expect(insights).toContain('q-gmv');
    expect(insights).toContain('58,244,280');
  });

  it('未注入 market：不落市场文件、洞察不含事实段（旧的调研链路不变）', async () => {
    const env = createEnv();
    const provider = createScriptedProvider(() =>
      JSON.stringify({
        summary: '测试摘要',
        insights: [{ id: 'I-1', kind: 'opportunity', statement: '测试洞察', sourceIds: ['jd-2'] }],
      }),
    );
    const node = createAnalystNode({ provider });
    await node.run({
      taskId: 'task-1',
      topic: TOPIC,
      round: 1,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });
    expect(env.blackboard.readJsonOf('analyst', MARKET_FILE)).toBeNull();
    expect(env.blackboard.readFile('analyst', INSIGHTS_FILE)).not.toContain('## 数据中台事实');
  });

  it('数据中台不可用：调研仍完成，缺口写进节点与洞察（不阻断主链）', async () => {
    const env = createEnv();
    const provider = createScriptedProvider(() =>
      JSON.stringify({
        summary: '测试摘要',
        insights: [{ id: 'I-1', kind: 'opportunity', statement: '测试洞察', sourceIds: ['jd-2'] }],
      }),
    );
    const node = createAnalystNode({ provider, market: fakeMarket(['gmv', 'rating_avg']) });
    const output = await node.run({
      taskId: 'task-1',
      topic: TOPIC,
      round: 1,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });
    expect(output.status).toBe('ok');
    expect((output.gaps ?? []).join('｜')).toContain('数据中台');
    const snapshot = MarketSnapshotSchema.parse(env.blackboard.readJsonOf('analyst', MARKET_FILE));
    expect(snapshot.facts).toHaveLength(2);
    expect(snapshot.gaps).toHaveLength(2);
  });
});

describe('final-report：数据中台事实段（代码渲染，含交付物与口径）', () => {
  it('快照存在时成段、交付物清单可见；不存在时不出现空段', () => {
    const clock = fakeClock();
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-market-final-'));
    const blackboard = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, clock);
    blackboard.initState('task-1');

    const base = buildFinalReport({
      taskId: 'task-1',
      topic: TOPIC,
      round: 1,
      degraded: false,
      gaps: [],
      blackboard,
      clock,
    });
    expect(base).not.toContain('## 数据中台事实');

    blackboard.writeJson('analyst', MARKET_FILE, {
      v: 1,
      category: '洗衣凝珠',
      window: { start: '2025-01-01', end: '2025-12-31' },
      capturedAt: new Date(clock.now()).toISOString(),
      facts: [
        {
          metric: 'gmv',
          label: '成交总额',
          unit: 'CNY',
          value: 1,
          queryId: 'q-gmv',
          role: 'cn_analyst',
          scope: [{ dimension: 'region', values: ['华东'] }],
          timeRange: { start: '2025-01-01', end: '2025-12-31' },
        },
      ],
      gaps: [],
    });
    const withMarket = buildFinalReport({
      taskId: 'task-1',
      topic: TOPIC,
      round: 1,
      degraded: false,
      gaps: [],
      blackboard,
      clock,
    });
    expect(withMarket).toContain('## 数据中台事实');
    expect(withMarket).toContain('q-gmv');
    expect(withMarket).toContain('analysis/market.json');
    expect(withMarket).toContain('数据中台事实：1 项认证指标');

    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('features.json 损坏：final-report 不抛异常，缺口清单写明文件与校验错、按 0 条需求计算', () => {
    const clock = fakeClock();
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-market-final-broken-'));
    const blackboard = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, clock);
    blackboard.initState('task-1');
    blackboard.writeFile('designer', 'features.json', JSON.stringify({ features: [{ id: '' }] }));

    const report = buildFinalReport({
      taskId: 'task-1',
      topic: TOPIC,
      round: 1,
      degraded: false,
      gaps: ['已有一个既有缺口'],
      blackboard,
      clock,
    });

    expect(report).toContain('PRD 需求：0 条');
    expect(report).toContain('design/features.json 校验失败');
    expect(report).toContain('PRD 需求与引用覆盖率按 0 条计算');
    expect(report).toContain('已有一个既有缺口');

    fs.rmSync(rootDir, { recursive: true, force: true });
  });
});