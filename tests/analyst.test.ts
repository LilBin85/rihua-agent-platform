import { NODE_BUDGETS, RIHUA_LAYOUT } from '../src/pipelines/rihua/constants.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Blackboard, type Clock } from '../src/core/blackboard.js';
import {
  CLUSTERS_FILE,
  INSIGHTS_FILE,
  PLAN_FILE,
  REVIEWS_FILE,
} from '../src/pipelines/rihua/constants.js';
import { Ledger } from '../src/core/ledger.js';
import {
  ANALYST_CLUSTER_K,
  clusterReviews,
  createAnalystNode,
} from '../src/pipelines/rihua/nodes/analyst.js';
import { createPlanNode } from '../src/pipelines/rihua/nodes/plan.js';
import { runResearch, type NodeDefinition } from '../src/pipelines/rihua/state-machine.js';
import {
  ReviewSchema,
  type AnalystOutput,
  type Review,
} from '../src/pipelines/rihua/types.js';
import { fakeClock } from './helpers/clock.js';
import { createStubCriticNode, createStubDesignerNode } from './helpers/stub-nodes.js';
import { createPlanProvider, createScriptedProvider } from './helpers/fake-llm-provider.js';

const TOPIC = '洗衣凝珠在年轻家庭市场的产品机会';

const DATASET: Review[] = [
  { sourceId: 'jd-1', platform: 'jd', category: '洗衣凝珠', rating: 5, text: '留香持久，洗后衣服很香' },
  { sourceId: 'jd-2', platform: 'jd', category: '洗衣凝珠', rating: 2, text: '外膜没有完全溶解，衣服上有残留' },
  { sourceId: 'jd-3', platform: 'jd', category: '洗衣凝珠', rating: 1, text: '快洗模式下外膜不化，粘在衣服上' },
  { sourceId: 'tm-1', platform: 'tmall', category: '洗衣凝珠', rating: 4, text: '价格实惠，一次一颗很方便' },
  { sourceId: 'tm-2', platform: 'tmall', category: '洗衣凝珠', rating: 3, text: '香味太浓，敏感人群不适应' },
  { sourceId: 'tm-3', platform: 'tmall', category: '洗衣凝珠', rating: 2, text: '包装容易受潮，凝珠粘连' },
];
const DATASET_IDS = new Set(DATASET.map((review) => review.sourceId));

function insightsText(sourceIds: readonly string[]): string {
  return JSON.stringify({
    summary: '测试摘要：聚类显示溶解性与留香是主要矛盾。',
    insights: [
      { id: 'I-1', kind: 'opportunity', statement: '测试洞察', sourceIds },
      { id: 'I-2', kind: 'priority', statement: '测试优先级', sourceIds, priority: 'P0' },
    ],
  });
}

describe('Analyst：代码聚类（架构 §5.2，确定性纯函数）', () => {
  it('同一输入恒得同一聚类结果，且不丢评论、不重复编号', () => {
    const first = clusterReviews(DATASET);
    const second = clusterReviews(DATASET);

    expect(second).toEqual(first);
    expect(first.length).toBeGreaterThan(0);
    expect(first.length).toBeLessThanOrEqual(ANALYST_CLUSTER_K);

    // 划分完整性：每条评论恰好属于一个簇
    const assigned = first.flatMap((cluster) => cluster.sourceIds).sort();
    expect(assigned).toEqual([...DATASET_IDS].sort());

    for (const cluster of first) {
      expect(cluster.size).toBe(cluster.sourceIds.length);
      expect(cluster.ratingAvg).toBeGreaterThanOrEqual(1);
      expect(cluster.ratingAvg).toBeLessThanOrEqual(5);
      expect(cluster.negativeRatio).toBeGreaterThanOrEqual(0);
      expect(cluster.negativeRatio).toBeLessThanOrEqual(1);
      expect(cluster.sampleTexts.length).toBeLessThanOrEqual(2);
    }
    // clusterId 从 0 连续编号（下游按 id 引用）
    expect(first.map((cluster) => cluster.clusterId)).toEqual(
      first.map((_, index) => index),
    );
  });

  it('空输入返回空聚类，不做假数据填充（R-ERR-03）', () => {
    expect(clusterReviews([])).toEqual([]);
  });
});

describe('Analyst 节点：sourceId 溯源由代码断言（R-NOD-07）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-analyst-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function createEnv(reviews: readonly Review[] = DATASET): {
    clock: Clock;
    blackboard: Blackboard;
    ledger: Ledger;
  } {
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
    blackboard.writeJsonl('scout', REVIEWS_FILE, reviews);
    return { clock, blackboard, ledger: new Ledger(blackboard, clock, NODE_BUDGETS) };
  }

  it('引用不存在的 sourceId：带错误重试，第二次合法则通过', async () => {
    const env = createEnv();
    const provider = createScriptedProvider((call) =>
      call === 1 ? insightsText(['ghost-0001']) : insightsText(['jd-2']),
    );

    const output = await createAnalystNode({ provider }).run({
      taskId: 'task-1',
      topic: TOPIC,
      round: 1,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    expect(output.status).toBe('ok');
    expect(provider.calls).toBe(2);
    // 校验错误必须回到模型（不是静默丢弃）
    expect(JSON.stringify(provider.requests[1]?.messages)).toContain('ghost-0001');

    const data = output.data as AnalystOutput;
    expect(data.clusters.length).toBeGreaterThan(0);
    for (const insight of data.insights.insights) {
      for (const sourceId of insight.sourceIds) {
        expect(DATASET_IDS.has(sourceId)).toBe(true);
      }
    }
    expect(env.blackboard.readFile('analyst', INSIGHTS_FILE)).toContain('jd-2');
  });

  it('三次都引用不存在的 sourceId：降级但不静默，保留聚类产物', async () => {
    const env = createEnv();
    const provider = createScriptedProvider(() => insightsText(['ghost-0001']));

    const output = await createAnalystNode({ provider }).run({
      taskId: 'task-1',
      topic: TOPIC,
      round: 1,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    expect(output.status).toBe('degraded');
    expect(provider.calls).toBe(3);
    expect(output.gaps?.some((gap) => gap.includes('sourceId'))).toBe(true);

    const markdown = env.blackboard.readFile('analyst', INSIGHTS_FILE);
    expect(markdown).not.toBeNull();
    expect(markdown).toContain('缺口清单');
    // 聚类产物仍在（模型失败不毁代码结论）
    const clusters = env.blackboard.readJsonOf('analyst', CLUSTERS_FILE);
    expect(Array.isArray(clusters)).toBe(true);
    expect((clusters as unknown[]).length).toBeGreaterThan(0);
  });
});

describe('Analyst 节点：空数据必须产出带缺口的可用产物（R-ERR-04）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-analyst-empty-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('reviews.jsonl 为空：不调用模型、status=degraded、clusters.json 与 insights.md 都存在', async () => {
    const clock = fakeClock();
    const blackboard = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, clock);
    blackboard.initState('task-1');
    blackboard.writeJson('plan', PLAN_FILE, {
      topic: TOPIC,
      scope: { category: '洗衣凝珠', region: '全国', audience: '年轻家庭' },
      dataSources: ['dataset'],
      targetReviewCount: 200,
      deliverables: ['insights'],
    });
    blackboard.writeJsonl('scout', REVIEWS_FILE, []);
    const ledger = new Ledger(blackboard, clock, NODE_BUDGETS);
    const provider = createScriptedProvider(() => insightsText(['jd-1']));

    const output = await createAnalystNode({ provider }).run({
      taskId: 'task-1',
      topic: TOPIC,
      round: 1,
      blackboard,
      ledger,
      clock,
    });

    expect(output.status).toBe('degraded');
    expect(provider.calls).toBe(0); // 空数据不烧 token
    expect(output.gaps?.some((gap) => gap.includes('为空'))).toBe(true);
    expect(blackboard.readJsonOf('analyst', CLUSTERS_FILE)).toEqual([]);
    const markdown = blackboard.readFile('analyst', INSIGHTS_FILE);
    expect(markdown).not.toBeNull();
    expect(markdown).toContain('缺口清单');
  });
});

describe('Analyst × 状态机：COLLECTING 之后经 ANALYZING / DESIGNING / REVIEWING 跑到 DONE', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-analyst-sm-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('plan → scout → analyst 后全链跑到 DONE，analysis/ 两件产物齐备', async () => {
    const stubScout: NodeDefinition = {
      name: 'scout',
      dataSchema: z.array(ReviewSchema),
      run: async (ctx) => {
        ctx.blackboard.writeJsonl('scout', REVIEWS_FILE, DATASET);
        return {
          node: 'scout',
          status: 'ok',
          data: DATASET,
          usage: ctx.ledger.usageOf('scout', 1),
          gaps: [],
        };
      },
    };
    const provider = createScriptedProvider(() => insightsText(['jd-2', 'jd-3']));

    const state = await runResearch({
      rootDir,
      taskId: 'task-1',
      topic: TOPIC,
      nodes: [
        createPlanNode({ provider: createPlanProvider() }),
        stubScout,
        createAnalystNode({ provider }),
        createStubDesignerNode(),
        createStubCriticNode(),
      ],
      clock: fakeClock(),
    });

    expect(state.state).toBe('DONE');
    expect(state.checkpoints.analyst?.status).toBe('ok');
    expect(state.checkpoints.analyst?.outputPath).toBe('analysis/insights.md');
    const taskDir = path.join(rootDir, 'task-1');
    expect(fs.existsSync(path.join(taskDir, 'analysis', CLUSTERS_FILE))).toBe(true);
    expect(fs.existsSync(path.join(taskDir, 'analysis', INSIGHTS_FILE))).toBe(true);
  });
});
