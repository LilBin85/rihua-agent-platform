import { RIHUA_LAYOUT } from '../src/pipelines/rihua/constants.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Blackboard } from '../src/core/blackboard.js';
import { REVIEWS_FILE } from '../src/pipelines/rihua/constants.js';
import { createAnalystNode } from '../src/pipelines/rihua/nodes/analyst.js';
import { createCriticNode } from '../src/pipelines/rihua/nodes/critic.js';
import { createDesignerNode } from '../src/pipelines/rihua/nodes/designer.js';
import { createPlanNode } from '../src/pipelines/rihua/nodes/plan.js';
import { runResearch, type NodeDefinition } from '../src/pipelines/rihua/state-machine.js';
import { ReviewSchema, type Review } from '../src/pipelines/rihua/types.js';
import { fakeClock } from './helpers/clock.js';
import { createPlanProvider, createScriptedProvider } from './helpers/fake-llm-provider.js';

const TOPIC = '洗衣凝珠在年轻家庭市场的产品机会';

const REVIEWS: Review[] = [
  { sourceId: 'jd-1', platform: 'jd', category: '洗衣凝珠', rating: 2, text: '外膜没化' },
  { sourceId: 'jd-2', platform: 'jd', category: '洗衣凝珠', rating: 1, text: '快洗不化' },
  { sourceId: 'jd-3', platform: 'jd', category: '洗衣凝珠', rating: 4, text: '留香持久' },
];

/** Scout 桩：只负责把评论落库，把测试注意力留给返工循环。 */
function stubScout(): NodeDefinition {
  return {
    name: 'scout',
    dataSchema: z.array(ReviewSchema),
    run: async (ctx) => {
      ctx.blackboard.writeJsonl('scout', REVIEWS_FILE, REVIEWS);
      return {
        node: 'scout',
        status: 'ok',
        data: REVIEWS,
        usage: ctx.ledger.usageOf('scout', 1),
      };
    },
  };
}

function insightsJson(): string {
  return JSON.stringify({
    summary: '外膜溶解是主要痛点。',
    insights: [
      { id: 'I-1', kind: 'opportunity', statement: '速溶外膜机会', sourceIds: ['jd-1'] },
      { id: 'I-2', kind: 'negative_attribution', statement: '快洗不化归因', sourceIds: ['jd-2'] },
    ],
  });
}

function prdJson(): string {
  return JSON.stringify({
    title: '洗衣凝珠速溶方案',
    background: '洞察显示溶解性是主因。',
    goals: ['提升快洗溶解率'],
    nonGoals: ['不做香型创新'],
    features: [
      {
        id: 'F-1',
        name: '冷水速溶外膜',
        description: '改进外膜配方。',
        priority: 'P0',
        userStory: '作为年轻家庭用户，我希望快洗也溶解，以便省事。',
        acceptanceCriteria: ['Given 快洗程序，When 15℃ 水温，Then 残留率低于 1%'],
        insightIds: ['I-1'],
      },
    ],
    risks: ['配方需测试支撑'],
    metrics: ['差评率下降'],
    prototypeBrief: ['商详突出速溶'],
  });
}

function reviewJson(score: number, issues: { severity: string; location: string; suggestion: string }[] = []): string {
  return JSON.stringify({ score, summary: '测试评审', issues });
}

const P0_ISSUE = {
  severity: 'P0',
  location: 'prd.md#四、需求清单',
  suggestion: '为 F-1 补充可复现的验收条件',
};

interface Pipeline {
  nodes: NodeDefinition[];
  designerProvider: ReturnType<typeof createScriptedProvider>;
  criticProvider: ReturnType<typeof createScriptedProvider>;
}

function buildPipeline(criticScript: (call: number) => string): Pipeline {
  const designerProvider = createScriptedProvider(() => prdJson());
  const criticProvider = createScriptedProvider((call) => criticScript(call));
  return {
    nodes: [
      createPlanNode({ provider: createPlanProvider() }),
      stubScout(),
      createAnalystNode({ provider: createScriptedProvider(() => insightsJson()) }),
      createDesignerNode({ provider: designerProvider }),
      createCriticNode({ provider: criticProvider }),
    ],
    designerProvider,
    criticProvider,
  };
}

describe('M2-6 返工循环与 FINALIZING（架构 §4.3）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-rework-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  /** ① 一轮通过：不产生 REWORK，直接 REVIEWING → FINALIZING → DONE。 */
  it('① 评审一次通过：无 REWORK，终态 DONE，final-report 状态 ok', async () => {
    const pipeline = buildPipeline(() => reviewJson(4.4));
    const state = await runResearch({
      rootDir,
      taskId: 'task-1',
      topic: TOPIC,
      nodes: pipeline.nodes,
      clock: fakeClock(),
    });

    expect(state.state).toBe('DONE');
    expect(state.round).toBe(1);
    expect(state.degraded ?? false).toBe(false);
    expect(pipeline.designerProvider.calls).toBe(1);
    expect(pipeline.criticProvider.calls).toBe(1);

    const board = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, fakeClock());
    const transitions = board.readEvents().filter((event) => event.name === 'state.transition');
    expect(transitions.some((event) => event.to === 'REWORK')).toBe(false);
    const report = board.readFile('finalize', 'final-report.md') ?? '';
    expect(report).toContain('状态：ok');
    expect(report).toContain('引用覆盖率 100.0%');
  });

  /** ② 两轮返工后通过：r1 失败 → r2 失败 → r3 通过，最终 DONE。 */
  it('② 两轮返工后通过：round=3，prd-r2/prd-r3 与 review-r2/review-r3 齐备，返工指令结构化', async () => {
    const pipeline = buildPipeline((call) =>
      call < 3 ? reviewJson(2.5, [P0_ISSUE]) : reviewJson(4.4),
    );
    const state = await runResearch({
      rootDir,
      taskId: 'task-1',
      topic: TOPIC,
      nodes: pipeline.nodes,
      clock: fakeClock(),
    });

    expect(state.state).toBe('DONE');
    expect(state.round).toBe(3);
    expect(state.degraded ?? false).toBe(false);
    expect(pipeline.designerProvider.calls).toBe(3);
    expect(pipeline.criticProvider.calls).toBe(3);

    const board = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, fakeClock());
    for (const file of ['prd.md', 'prd-r2.md', 'prd-r3.md']) {
      expect(board.readFile('designer', file), file).not.toBeNull();
    }
    for (const file of ['review-r1.md', 'review-r2.md', 'review-r3.md']) {
      expect(board.readFile('critic', file), file).not.toBeNull();
    }

    // 返工指令是结构化的：第 2 轮 Designer 的 prompt 里带上一轮 issues 的 severity/location/suggestion
    const secondDesignerPrompt = pipeline.designerProvider.requests[1]?.messages
      .map((message) => (typeof message.content === 'string' ? message.content : ''))
      .join('\n');
    expect(secondDesignerPrompt).toContain('返工');
    expect(secondDesignerPrompt).toContain('[P0]');
    expect(secondDesignerPrompt).toContain(P0_ISSUE.location);
    expect(secondDesignerPrompt).toContain(P0_ISSUE.suggestion);

    const transitions = board
      .readEvents()
      .filter((event) => event.name === 'state.transition')
      .map((event) => `${event.from}->${event.to}`);
    expect(transitions.filter((item) => item === 'REVIEWING->REWORK')).toHaveLength(2);
    expect(transitions.at(-1)).toBe('FINALIZING->DONE');
  });

  /** ③ 两轮返工仍不过：不再返工，降级收尾并附评审原文。 */
  it('③ 两轮返工仍不过：degraded + 评审意见附录，不再进入第 4 轮', async () => {
    const pipeline = buildPipeline(() => reviewJson(2.0, [P0_ISSUE]));
    const state = await runResearch({
      rootDir,
      taskId: 'task-1',
      topic: TOPIC,
      nodes: pipeline.nodes,
      clock: fakeClock(),
    });

    expect(state.state).toBe('DONE');
    expect(state.degraded).toBe(true);
    expect(state.round).toBe(3);
    expect(pipeline.criticProvider.calls).toBe(3); // 3 轮评审，最多 2 次返工
    expect(pipeline.designerProvider.calls).toBe(3);

    const board = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, fakeClock());
    const transitions = board
      .readEvents()
      .filter((event) => event.name === 'state.transition')
      .map((event) => `${event.from}->${event.to}`);
    expect(transitions.filter((item) => item === 'REVIEWING->REWORK')).toHaveLength(2);

    const report = board.readFile('finalize', 'final-report.md') ?? '';
    expect(report).toContain('状态：degraded');
    expect(report).toContain('评审意见附录');
    expect(report).toContain('连续 2 轮返工仍未通过评审');
  });

  /** ④ 返工中间态续跑：已完成的 Designer r2 复用，只补跑 Critic r2，账本只增 1 行。 */
  it('④ 返工中间态续跑：Designer r2 复用、Critic r2 补跑，账本只增实际调用数', async () => {
    // 先跑一次「一轮返工后通过」，停在 DONE（此时 designer/critic 都到 round 2）
    const first = buildPipeline((call) => (call === 1 ? reviewJson(2.5, [P0_ISSUE]) : reviewJson(4.4)));
    await runResearch({
      rootDir,
      taskId: 'task-1',
      topic: TOPIC,
      nodes: first.nodes,
      clock: fakeClock(),
    });

    const board = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, fakeClock());
    const ledgerBefore = board.readLedgerLines().length;
    const prdR2Before = board.readFile('designer', 'prd-r2.md');

    // 模拟「第 2 轮 Designer 已跑完、崩溃在 Critic 之前」：状态回到 REWORK/round 2，删掉 Critic checkpoint
    const saved = board.loadState();
    if (saved === null) throw new Error('state.json 缺失');
    const checkpoints = { ...saved.checkpoints };
    delete checkpoints.critic;
    board.saveState({ ...saved, state: 'REWORK', round: 2, checkpoints });

    // 续跑：Designer r2 命中 checkpoint（复用），Critic r2 补跑
    const resume = buildPipeline(() => reviewJson(4.4));
    const finalState = await runResearch({
      rootDir,
      taskId: 'task-1',
      topic: TOPIC,
      nodes: resume.nodes,
      clock: fakeClock(),
    });

    expect(finalState.state).toBe('DONE');
    expect(resume.designerProvider.calls).toBe(0); // 复用，不重跑
    expect(resume.criticProvider.calls).toBe(1); // 只补跑 Critic r2
    // 账本只增加 Critic 的一次调用（Designer 复用时不计账）
    expect(board.readLedgerLines()).toHaveLength(ledgerBefore + 1);
    // 第 1 轮产物（prd-r2）未被改写
    expect(board.readFile('designer', 'prd-r2.md')).toBe(prdR2Before);
    expect(
      board.readEvents().filter((event) => event.name === 'node.reused').length,
    ).toBeGreaterThanOrEqual(1);
  });
});
