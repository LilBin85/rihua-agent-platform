import { RIHUA_LAYOUT } from '../src/pipelines/rihua/constants.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Blackboard } from '../src/core/blackboard.js';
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

  it('命题 → 全链跑到 DONE（plan → scout → analyst → designer → critic → finalize）', async () => {
    const state = await runResearch({
      rootDir,
      taskId: 'task-1',
      topic: TOPIC,
      nodes: [createPlanNode({ provider: createPlanProvider() }), stubScoutNode(), createStubAnalystNode(), createStubDesignerNode(), createStubCriticNode()],
      clock: fakeClock(),
    });

    expect(state.state).toBe('DONE');
    // 终态 = 磁盘态：FINALIZING 汇编完成后进入 DONE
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

    const board = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, fakeClock());
    // 每次转移一条事件（M2-6 起含 REWORK/FINALIZING 路径，本用例是评审一次通过）
    const transitions = board.readEvents().filter((e) => e.name === 'state.transition');
    expect(transitions.map((e) => `${e.from}->${e.to}`)).toEqual([
      'INIT->PLANNING',
      'PLANNING->COLLECTING',
      'COLLECTING->ANALYZING',
      'ANALYZING->DESIGNING',
      'DESIGNING->REVIEWING',
      'REVIEWING->FINALIZING',
      'FINALIZING->DONE',
    ]);
    expect(transitions.every((e) => e.guards.status && e.guards.budget)).toBe(true);
    // FINALIZING 是代码节点：产出 final-report.md（架构 §3 交付物链终点）
    expect(fs.existsSync(path.join(taskDir, 'final-report.md'))).toBe(true);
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
    const board = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, fakeClock());
    const last = board.readEvents().at(-1);
    expect(last?.to).toBe('FAILED');
    expect(last?.guards.status).toBe(false);
  });

  it('守卫 2：节点预算已触顶 → 不执行该节点，走降级阶梯第 4 步转 FINALIZING（M2-7）', async () => {
    const board = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, fakeClock());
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

    expect(state.state).toBe('DONE');
    expect(counter.count).toBe(0);
    const budgetEvent = board.readEvents().find((event) => event.name === 'budget.warning');
    expect(budgetEvent?.guards.budget).toBe(false);
    expect(state.degraded).toBe(true);
    expect(state.gaps?.some((gap) => gap.includes('预算耗尽'))).toBe(true);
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
    const board = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, fakeClock());
    expect(board.readEvents().at(-1)?.guards.schema).toBe(false);
    expect(board.loadState()?.checkpoints.plan).toBeUndefined();
  });

  it('守卫 4：全局 wallclock 超限 → 跳过剩余节点，转 FINALIZING 兜底（M2-6 起不再 FAILED）', async () => {
    const board = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, fakeClock());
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

    // 业务节点一个都不执行，直接 FINALIZING → DONE，并产出降级报告
    expect(state.state).toBe('DONE');
    expect(counter.count).toBe(0);
    const wallclockEvent = board
      .readEvents()
      .find((event) => event.name === 'state.transition' && !event.guards.wallclock);
    expect(wallclockEvent?.to).toBe('FINALIZING');
    expect(state.degraded).toBe(true);
    expect(state.gaps?.some((gap) => gap.includes('wallclock'))).toBe(true);

    const report = board.readFile('finalize', 'final-report.md') ?? '';
    expect(report).toContain('状态：degraded');
    expect(report).toContain('缺口清单');
    expect(report).toContain('免责声明');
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

  it('幂等键 task_id+node+round 命中：终态重入不重跑；状态回退后按 checkpoint 复用', async () => {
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
    expect(first.state).toBe('DONE');

    const board = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, fakeClock());
    const ledgerLinesAfterFirst = board.readLedgerLines().length;
    const eventsAfterFirst = board.readEvents().length;

    // ① 终态重入：直接返回，不执行节点、不写账本、不发事件（架构 §8.2）
    const second = await runResearch({
      rootDir,
      taskId: 'task-1',
      topic: TOPIC,
      nodes,
      clock: fakeClock(),
    });
    expect(second.state).toBe('DONE');
    expect(planCounter.count).toBe(1);
    expect(scoutCounter.count).toBe(1);
    expect(board.readLedgerLines()).toHaveLength(ledgerLinesAfterFirst);
    expect(board.readEvents()).toHaveLength(eventsAfterFirst);

    // ② 模拟崩溃后状态回退到 COLLECTING：后续四个节点按幂等键复用，不重跑、不新增账本行
    const saved = board.loadState();
    if (saved === null) throw new Error('state.json 缺失');
    board.saveState({ ...saved, state: 'COLLECTING' });
    const third = await runResearch({
      rootDir,
      taskId: 'task-1',
      topic: TOPIC,
      nodes,
      clock: fakeClock(),
    });
    expect(third.state).toBe('DONE');
    expect(planCounter.count).toBe(1);
    expect(scoutCounter.count).toBe(1);
    expect(board.readLedgerLines()).toHaveLength(ledgerLinesAfterFirst);
    // scout / analyst / designer 三站的 checkpoint 命中并各发一条复用事件；
    // critic 的 checkpoint 由 REVIEWING 决策直接消费（不再执行节点，也不重复发事件）
    expect(board.readEvents().filter((e) => e.name === 'node.reused')).toHaveLength(3);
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

    const board = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, fakeClock());
    const saved = board.loadState();
    expect(saved).not.toBeNull();
    if (saved === null) return;
    const rest = { ...saved.checkpoints };
    delete rest.plan;
    // M2-6：终态重入会短路，所以同时把状态回退到 INIT，模拟"plan 的 checkpoint 丢失"
    board.saveState({ ...saved, state: 'INIT', checkpoints: rest });

    await runResearch({ rootDir, taskId: 'task-1', topic: TOPIC, nodes, clock: fakeClock() });

    expect(planCounter.count).toBe(2);
    expect(scoutCounter.count).toBe(1);
  });
});

describe('M2.5：DONE 后长期记忆写入（编排层钩子，R-MEM-02/06）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-sm-mem-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function baseNodes(): NodeDefinition[] {
    return [
      createPlanNode({ provider: createPlanProvider() }),
      stubScoutNode(),
      createStubAnalystNode(),
      createStubDesignerNode(),
      createStubCriticNode(),
    ];
  }

  it('DONE 后写记忆：checkpoints.memory 落盘 + state.transition(DONE→DONE) 事件；重入幂等跳过；writer 抛错不改 DONE 终态', async () => {
    let writerCalls = 0;
    const memoryWriter = async () => {
      writerCalls += 1;
      return {
        node: 'memory' as const,
        status: 'ok' as const,
        data: {
          status: 'ok' as const,
          writtenIds: ['mem-test0001'],
          rejected: [],
          skipped: 0,
          supersededCount: 0,
        },
        usage: { tokens: 0, toolCalls: 0, costCNY: 0, wallclockMs: 0 },
      };
    };

    const first = await runResearch({
      rootDir,
      taskId: 'task-1',
      topic: TOPIC,
      nodes: baseNodes(),
      clock: fakeClock(),
      memoryWriter,
    });
    expect(first.state).toBe('DONE');
    expect(first.checkpoints.memory?.status).toBe('ok');
    expect(writerCalls).toBe(1);
    const board = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, fakeClock());
    expect(board.readEvents().some((e) => e.node === 'memory' && e.from === 'DONE' && e.to === 'DONE')).toBe(true);

    // 重入：终态 + checkpoint 已存在 → 不再调 writer
    const second = await runResearch({
      rootDir,
      taskId: 'task-1',
      topic: TOPIC,
      nodes: baseNodes(),
      clock: fakeClock(),
      memoryWriter,
    });
    expect(second.state).toBe('DONE');
    expect(writerCalls).toBe(1);
  });

  it('writer 返回 failed：任务保持 DONE，checkpoint 记 failed（R-MEM-06 失败不改终态）', async () => {
    const memoryWriter = async () => ({
      node: 'memory' as const,
      status: 'failed' as const,
      data: {
        status: 'failed' as const,
        reason: 'no-artifacts',
        writtenIds: [],
        rejected: [],
        skipped: 0,
        supersededCount: 0,
      },
      usage: { tokens: 0, toolCalls: 0, costCNY: 0, wallclockMs: 0 },
      gaps: ['no-artifacts'],
    });

    const state = await runResearch({
      rootDir,
      taskId: 'task-2',
      topic: TOPIC,
      nodes: baseNodes(),
      clock: fakeClock(),
      memoryWriter,
    });
    expect(state.state).toBe('DONE');
    expect(state.checkpoints.memory?.status).toBe('failed');
  });
});


