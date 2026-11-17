import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Blackboard } from '../src/pipelines/rihua/blackboard.js';
import { CLOCK_BASE, fakeClock } from './helpers/clock.js';
import { GLOBAL_BUDGET, PLAN_FILE, REVIEWS_FILE } from '../src/pipelines/rihua/constants.js';
import { createPlanNode } from '../src/pipelines/rihua/nodes/plan.js';
import { createPlanProvider } from './helpers/fake-llm-provider.js';
import { createStubAnalystNode, createStubCriticNode, createStubDesignerNode } from './helpers/stub-nodes.js';
import {
  runResearch,
  type NodeDefinition,
} from '../src/pipelines/rihua/state-machine.js';
import {
  type NodeOutput,
  type Review,
  ReviewSchema,
} from '../src/pipelines/rihua/types.js';


/**
 * 本文件只验状态机编排，与 Scout 的采集逻辑无关，
 * 故用一个最小假节点（真 Scout 的用例在 scout.test.ts）。
 */
const STUB_REVIEWS: Review[] = [
  { sourceId: 'stub-0001', platform: 'jd', category: '洗衣凝珠', rating: 5, text: '桩数据一' },
  { sourceId: 'stub-0002', platform: 'tmall', category: '洗衣凝珠', rating: 2, text: '桩数据二' },
  { sourceId: 'stub-0003', platform: 'jd', category: '洗衣凝珠', rating: 4, text: '桩数据三' },
];

function stubScoutNode(): NodeDefinition {
  return {
    name: 'scout',
    dataSchema: z.array(ReviewSchema),
    run: async (ctx) => {
      const startedMs = ctx.clock.now();
      ctx.blackboard.writeJsonl('scout', REVIEWS_FILE, STUB_REVIEWS);
      return {
        node: 'scout',
        status: 'ok',
        data: STUB_REVIEWS,
        usage: ctx.ledger.usageOf('scout', ctx.clock.now() - startedMs),
      };
    },
  };
}

/** 统计节点实际执行次数，用来验证「已完成的节点不重跑」。 */
function counting(def: NodeDefinition, counter: { count: number }): NodeDefinition {
  return {
    ...def,
    run: async (ctx) => {
      counter.count += 1;
      return def.run(ctx);
    },
  };
}

const TOPIC = '洗衣凝珠在年轻家庭市场的产品机会';

describe('状态机：正常路径与守卫（架构 §4.4）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-sm-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('命题 → plan.json → COLLECTING → ANALYZING → DESIGNING → reviews.jsonl 落库', async () => {
    const state = await runResearch({
      rootDir,
      taskId: 'task-1',
      topic: TOPIC,
      nodes: [createPlanNode({ provider: createPlanProvider() }), stubScoutNode(), createStubAnalystNode(), createStubDesignerNode(), createStubCriticNode()],
      clock: fakeClock(),
    });

    expect(state.state).toBe('REVIEWING');
    // 返回态必须是磁盘态：末节点（next === null）不触发转移，其 checkpoint 只能从磁盘读到
    expect(state.checkpoints.plan?.status).toBe('ok');
    expect(state.checkpoints.scout?.status).toBe('ok');
    const taskDir = path.join(rootDir, 'task-1');
    expect(fs.existsSync(path.join(taskDir, PLAN_FILE))).toBe(true);
    expect(fs.existsSync(path.join(taskDir, 'raw', REVIEWS_FILE))).toBe(true);

    const reviews = fs
      .readFileSync(path.join(taskDir, 'raw', REVIEWS_FILE), 'utf8')
      .trim()
      .split('\n');
    expect(reviews).toHaveLength(3);

    const board = Blackboard.open(rootDir, 'task-1', fakeClock());
    // 每次转移一条事件：INIT→PLANNING、PLANNING→COLLECTING、COLLECTING→ANALYZING、ANALYZING→DESIGNING
    const transitions = board.readEvents().filter((e) => e.name === 'state.transition');
    expect(transitions.map((e) => `${e.from}->${e.to}`)).toEqual([
      'INIT->PLANNING',
      'PLANNING->COLLECTING',
      'COLLECTING->ANALYZING',
      'ANALYZING->DESIGNING',
      'DESIGNING->REVIEWING',
    ]);
    expect(transitions.every((e) => e.guards.status && e.guards.budget)).toBe(true);
  });

  it('守卫 1：节点返回 failed → 状态机转 FAILED', async () => {
    const failingNode: NodeDefinition = {
      name: 'plan',
      dataSchema: z.object({ topic: z.string() }),
      run: async (): Promise<NodeOutput<unknown>> => ({
        node: 'plan',
        status: 'failed',
        usage: { tokens: 0, toolCalls: 0, costCNY: 0, wallclockMs: 1 },
        gaps: ['模拟失败'],
      }),
    };

    const state = await runResearch({
      rootDir,
      taskId: 'task-1',
      topic: TOPIC,
      nodes: [failingNode, stubScoutNode(), createStubAnalystNode(), createStubDesignerNode(), createStubCriticNode()],
      clock: fakeClock(),
    });

    expect(state.state).toBe('FAILED');
    const board = Blackboard.open(rootDir, 'task-1', fakeClock());
    const last = board.readEvents().at(-1);
    expect(last?.to).toBe('FAILED');
    expect(last?.guards.status).toBe(false);
  });

  it('守卫 2：节点预算已触顶 → 不执行该节点，转 FAILED', async () => {
    const board = Blackboard.open(rootDir, 'task-1', fakeClock());
    board.initState('task-1');
    // plan 档 llmCalls 上限 3，预置 3 条 ok 行即为触顶
    for (let i = 0; i < 3; i += 1) {
      board.appendLedgerLine({
        ts: new Date(1_700_000_000_000 + i).toISOString(),
        node: 'plan',
        type: 'llm',
        name: 'plan.complete',
        tokens: 10,
        costCNY: 0,
        latencyMs: 1,
        status: 'ok',
      });
    }

    const counter = { count: 0 };
    const state = await runResearch({
      rootDir,
      taskId: 'task-1',
      topic: TOPIC,
      nodes: [counting(createPlanNode({ provider: createPlanProvider() }), counter), stubScoutNode(), createStubAnalystNode(), createStubDesignerNode(), createStubCriticNode()],
      clock: fakeClock(),
    });

    expect(state.state).toBe('FAILED');
    expect(counter.count).toBe(0);
    expect(board.readEvents().at(-1)?.guards.budget).toBe(false);
  });

  it('守卫 3：产出不满足节点 dataSchema → 转 FAILED，不写 checkpoint', async () => {
    const wrongShape: NodeDefinition = {
      name: 'plan',
      dataSchema: z.object({ topic: z.string() }),
      run: async (ctx) => {
        ctx.blackboard.writeJson('plan', PLAN_FILE, { wrong: true });
        return {
          node: 'plan',
          status: 'ok',
          data: { wrong: true },
          usage: ctx.ledger.usageOf('plan', 1),
        };
      },
    };

    const state = await runResearch({
      rootDir,
      taskId: 'task-1',
      topic: TOPIC,
      nodes: [wrongShape, stubScoutNode(), createStubAnalystNode(), createStubDesignerNode(), createStubCriticNode()],
      clock: fakeClock(),
    });

    expect(state.state).toBe('FAILED');
    const board = Blackboard.open(rootDir, 'task-1', fakeClock());
    expect(board.readEvents().at(-1)?.guards.schema).toBe(false);
    expect(board.loadState()?.checkpoints.plan).toBeUndefined();
  });

  it('守卫 4：全局 wallclock 超限 → 不执行节点，转 FAILED', async () => {
    const board = Blackboard.open(rootDir, 'task-1', fakeClock());
    const initial = board.initState('task-1');
    board.saveState({
      ...initial,
      startedAt: new Date(CLOCK_BASE - GLOBAL_BUDGET.wallclockMs - 1_000).toISOString(),
    });

    const counter = { count: 0 };
    const state = await runResearch({
      rootDir,
      taskId: 'task-1',
      topic: TOPIC,
      nodes: [counting(createPlanNode({ provider: createPlanProvider() }), counter), stubScoutNode(), createStubAnalystNode(), createStubDesignerNode(), createStubCriticNode()],
      clock: fakeClock(),
    });

    expect(state.state).toBe('FAILED');
    expect(counter.count).toBe(0);
    expect(board.readEvents().at(-1)?.guards.wallclock).toBe(false);
  });
});

describe('状态机：幂等与续跑（架构 §8.2）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-idem-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('幂等键 task_id+node+round 命中：重入不重跑，账本不增行', async () => {
    const planCounter = { count: 0 };
    const scoutCounter = { count: 0 };
    const nodes = [
      counting(createPlanNode({ provider: createPlanProvider() }), planCounter),
      counting(stubScoutNode(), scoutCounter),
      createStubAnalystNode(),
      createStubDesignerNode(),
      createStubCriticNode(),
    ];

    const first = await runResearch({
      rootDir,
      taskId: 'task-1',
      topic: TOPIC,
      nodes,
      clock: fakeClock(),
    });
    expect(first.state).toBe('REVIEWING');

    const board = Blackboard.open(rootDir, 'task-1', fakeClock());
    const ledgerLinesAfterFirst = board.readLedgerLines().length;

    const second = await runResearch({
      rootDir,
      taskId: 'task-1',
      topic: TOPIC,
      nodes,
      clock: fakeClock(),
    });

    expect(second.state).toBe('REVIEWING');
    expect(planCounter.count).toBe(1);
    expect(scoutCounter.count).toBe(1);
    expect(board.readLedgerLines()).toHaveLength(ledgerLinesAfterFirst);
    // plan / scout / analyst / designer 四站都已 checkpoint，重入时各发一条复用事件
    expect(board.readEvents().filter((e) => e.name === 'node.reused')).toHaveLength(5);
  });

  it('删掉某节点 checkpoint 后重跑：该节点重跑，其余跳过', async () => {
    const planCounter = { count: 0 };
    const scoutCounter = { count: 0 };
    const nodes = [
      counting(createPlanNode({ provider: createPlanProvider() }), planCounter),
      counting(stubScoutNode(), scoutCounter),
      createStubAnalystNode(),
      createStubDesignerNode(),
      createStubCriticNode(),
    ];

    await runResearch({ rootDir, taskId: 'task-1', topic: TOPIC, nodes, clock: fakeClock() });

    const board = Blackboard.open(rootDir, 'task-1', fakeClock());
    const saved = board.loadState();
    expect(saved).not.toBeNull();
    if (saved === null) return;
    const rest = { ...saved.checkpoints };
    delete rest.plan;
    board.saveState({ ...saved, checkpoints: rest });

    await runResearch({ rootDir, taskId: 'task-1', topic: TOPIC, nodes, clock: fakeClock() });

    expect(planCounter.count).toBe(2);
    expect(scoutCounter.count).toBe(1);
  });
});


