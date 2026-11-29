import { RIHUA_LAYOUT } from '../src/pipelines/rihua/constants.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Blackboard } from '../src/core/blackboard.js';
import { CLOCK_BASE, fakeClock } from './helpers/clock.js';
import { GLOBAL_BUDGET, NODE_BUDGETS, PLAN_FILE, REVIEWS_FILE } from '../src/pipelines/rihua/constants.js';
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
          added: 1,
          updated: 0,
          deleted: 0,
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
        added: 0,
        updated: 0,
        deleted: 0,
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

describe('M7-1：budgetPolicyVersion=2 锁定与历史旧任务迁移（§8.4 S1–S8）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-sm-budget-v2-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('S1 & S2：新建任务初始化 budgetPolicyVersion=2 并锁死 NODE_BUDGETS；模型或磁盘伪造 plan.budget 不改变额度，events.jsonl 转移行数不变', async () => {
    const forgedPlanNode: NodeDefinition = {
      name: 'plan',
      dataSchema: z.record(z.string(), z.unknown()),
      run: async (ctx) => {
        const forged = {
          topic: TOPIC,
          scope: { category: '洗衣凝珠', region: '全国', audience: '年轻家庭' },
          dataSources: ['dataset'],
          targetReviewCount: 200,
          deliverables: ['insights'],
          budget: { scout: { tokens: 1, llmCalls: 0, toolCalls: 0 } },
        };
        ctx.blackboard.writeJson('plan', PLAN_FILE, forged);
        return {
          node: 'plan',
          status: 'ok',
          data: forged,
          usage: ctx.ledger.usageOf('plan', 1),
        };
      },
    };

    const scoutObservedLimit: { tokens?: number } = {};
    const observingScout: NodeDefinition = {
      name: 'scout',
      dataSchema: z.array(ReviewSchema),
      run: async (ctx) => {
        scoutObservedLimit.tokens = ctx.ledger.limitOf('scout').tokens;
        ctx.blackboard.writeJsonl('scout', REVIEWS_FILE, STUB_REVIEWS);
        return {
          node: 'scout',
          status: 'ok',
          data: STUB_REVIEWS,
          usage: ctx.ledger.usageOf('scout', 1),
        };
      },
    };

    const state = await runResearch({
      rootDir,
      taskId: 'task-s1',
      topic: TOPIC,
      nodes: [
        forgedPlanNode,
        observingScout,
        createStubAnalystNode(),
        createStubDesignerNode(),
        createStubCriticNode(),
      ],
      clock: fakeClock(),
    });

    expect(state.state).toBe('DONE');
    expect(state.degraded).toBeUndefined();
    expect(state.budgetPolicyVersion).toBe(2);
    expect(state.budgets).toEqual(NODE_BUDGETS);
    expect(scoutObservedLimit.tokens).toBe(NODE_BUDGETS.scout.tokens);

    // S2：v2 任务回退状态续跑时只认已持久化的 state.budgets，忽略 plan.json 中的 budget
    const board = Blackboard.open(rootDir, 'task-s1', RIHUA_LAYOUT, fakeClock());
    const transitions = board.readEvents().filter((event) => event.name === 'state.transition');
    expect(transitions).toHaveLength(7);

    const customBudgets = {
      ...NODE_BUDGETS,
      scout: { ...NODE_BUDGETS.scout, tokens: 42_000 },
    };
    const current = board.loadState()!;
    const restCheckpoints = { ...current.checkpoints };
    delete restCheckpoints.scout;
    board.saveState({
      ...current,
      state: 'COLLECTING',
      budgets: customBudgets,
      budgetPolicyVersion: 2,
      checkpoints: restCheckpoints,
    });

    await runResearch({
      rootDir,
      taskId: 'task-s1',
      topic: TOPIC,
      nodes: [
        forgedPlanNode,
        observingScout,
        createStubAnalystNode(),
        createStubDesignerNode(),
        createStubCriticNode(),
      ],
      clock: fakeClock(),
    });
    expect(scoutObservedLimit.tokens).toBe(42_000);
  });

  it('S3 & S4：v2 预算表缺失/缺节点/超 GLOBAL_BUDGET 或旧任务 state.budgets 损坏时显式抛错，不静默回退', async () => {
    const nodes = [
      createPlanNode({ provider: createPlanProvider() }),
      stubScoutNode(),
      createStubAnalystNode(),
      createStubDesignerNode(),
      createStubCriticNode(),
    ];

    // S3a: v2 但缺失 budgets
    const boardMissing = Blackboard.open(rootDir, 'task-s3-missing', RIHUA_LAYOUT, fakeClock());
    const initMissing = boardMissing.initState('task-s3-missing');
    boardMissing.saveState({ ...initMissing, budgetPolicyVersion: 2 });
    await expect(
      runResearch({ rootDir, taskId: 'task-s3-missing', topic: TOPIC, nodes, clock: fakeClock() }),
    ).rejects.toThrow(/预算状态损坏.*缺失 budgets/);

    // S3b: v2 但缺少节点
    const boardPartial = Blackboard.open(rootDir, 'task-s3-partial', RIHUA_LAYOUT, fakeClock());
    const initPartial = boardPartial.initState('task-s3-partial');
    const partialBudgets = { ...NODE_BUDGETS } as Record<string, typeof NODE_BUDGETS.plan>;
    delete partialBudgets.scout;
    boardPartial.saveState({ ...initPartial, budgets: partialBudgets, budgetPolicyVersion: 2 });
    await expect(
      runResearch({ rootDir, taskId: 'task-s3-partial', topic: TOPIC, nodes, clock: fakeClock() }),
    ).rejects.toThrow(/缺少节点 scout/);

    // S3c: v2 但超出 GLOBAL_BUDGET 硬上限
    const boardOverGlobal = Blackboard.open(rootDir, 'task-s3-over', RIHUA_LAYOUT, fakeClock());
    const initOver = boardOverGlobal.initState('task-s3-over');
    boardOverGlobal.saveState({
      ...initOver,
      budgetPolicyVersion: 2,
      budgets: {
        ...NODE_BUDGETS,
        designer: { ...NODE_BUDGETS.designer, tokens: GLOBAL_BUDGET.tokens + 1 },
      },
    });
    await expect(
      runResearch({ rootDir, taskId: 'task-s3-over', topic: TOPIC, nodes, clock: fakeClock() }),
    ).rejects.toThrow(/超出 GLOBAL_BUDGET/);

    // S4: 无版本旧任务但 state.budgets 非整数损坏
    const boardCorruptLegacy = Blackboard.open(rootDir, 'task-s4', RIHUA_LAYOUT, fakeClock());
    boardCorruptLegacy.initState('task-s4');
    fs.writeFileSync(
      path.join(boardCorruptLegacy.taskDir, 'state.json'),
      JSON.stringify({
        taskId: 'task-s4',
        state: 'INIT',
        startedAt: new Date(CLOCK_BASE).toISOString(),
        updatedAt: new Date(CLOCK_BASE).toISOString(),
        checkpoints: {},
        budgets: { ...NODE_BUDGETS, plan: { tokens: -5, toolCalls: 1, llmCalls: 3, wallclockMs: 1000 } },
      }),
      'utf8',
    );
    await expect(
      runResearch({ rootDir, taskId: 'task-s4', topic: TOPIC, nodes, clock: fakeClock() }),
    ).rejects.toThrow(/state\.json 损坏/);
  });

  it('S5 & S7：旧任务初始 INIT/PLANNING 缺 plan.json，或旧 CLARIFYING 含合法澄清产物时，迁移为 NODE_BUDGETS + v2', async () => {
    const nodes = [
      createPlanNode({ provider: createPlanProvider() }),
      stubScoutNode(),
      createStubAnalystNode(),
      createStubDesignerNode(),
      createStubCriticNode(),
    ];

    // S5: PLANNING 初始未产出 plan.json（无 plan checkpoint）
    const boardPlanning = Blackboard.open(rootDir, 'task-s5', RIHUA_LAYOUT, fakeClock());
    const initPlanning = boardPlanning.initState('task-s5');
    boardPlanning.saveState({ ...initPlanning, state: 'PLANNING' });
    const migratedS5 = await runResearch({
      rootDir,
      taskId: 'task-s5',
      topic: TOPIC,
      nodes,
      clock: fakeClock(),
    });
    expect(migratedS5.state).toBe('DONE');
    expect(migratedS5.budgetPolicyVersion).toBe(2);
    expect(migratedS5.budgets).toEqual(NODE_BUDGETS);

    // S7: 旧 CLARIFYING 终态且 plan.json 为合法 Clarification
    const boardClarify = Blackboard.open(rootDir, 'task-s7', RIHUA_LAYOUT, fakeClock());
    const initClarify = boardClarify.initState('task-s7');
    boardClarify.writeJson('plan', PLAN_FILE, {
      question: '调研哪个品类？',
      options: [
        { id: 'c1', label: '洗衣凝珠', description: '凝珠' },
        { id: 'c2', label: '洗衣液', description: '液体' },
      ],
      reason: '未指明品类',
    });
    boardClarify.saveState({ ...initClarify, state: 'CLARIFYING' });
    const migratedS7 = await runResearch({
      rootDir,
      taskId: 'task-s7',
      topic: '帮我做调研',
      nodes,
      clock: fakeClock(),
    });
    expect(migratedS7.state).toBe('CLARIFYING');
    expect(migratedS7.budgetPolicyVersion).toBe(2);
    expect(migratedS7.budgets).toEqual(NODE_BUDGETS);
  });

  it('S6：无版本旧任务恢复 plan.json.budget（含 GLOBAL_BUDGET 钳制），无 override 时采用 NODE_BUDGETS 而非旧 state 快照', async () => {
    // S6a: 有旧 plan.json.budget -> 合并并钳制到 GLOBAL_BUDGET，且在运行期 Ledger 生效
    const boardOverride = Blackboard.open(rootDir, 'task-s6-override', RIHUA_LAYOUT, fakeClock());
    const initOverride = boardOverride.initState('task-s6-override');
    boardOverride.writeJson('plan', PLAN_FILE, {
      topic: TOPIC,
      scope: { category: '洗衣凝珠', region: '全国', audience: '年轻家庭' },
      dataSources: ['dataset'],
      targetReviewCount: 50, // 历史正整数（<100）仍兼容持久化 ResearchPlanSchema
      deliverables: ['insights'],
      budget: {
        scout: { tokens: 12_000, llmCalls: 2 },
        designer: { tokens: GLOBAL_BUDGET.tokens + 500_000 },
      },
    });
    boardOverride.saveState({
      ...initOverride,
      state: 'COLLECTING',
      budgets: NODE_BUDGETS, // 旧展示快照是默认表，迁移应以 plan.json.budget 为准
      checkpoints: {
        plan: {
          node: 'plan',
          round: 1,
          status: 'ok',
          outputPath: PLAN_FILE,
          usage: { tokens: 100, toolCalls: 0, costCNY: 0, wallclockMs: 1 },
          updatedAt: new Date(CLOCK_BASE).toISOString(),
        },
      },
    });

    const observed: { scoutTokens?: number; designerTokens?: number } = {};
    const checkScout: NodeDefinition = {
      name: 'scout',
      dataSchema: z.array(ReviewSchema),
      run: async (ctx) => {
        observed.scoutTokens = ctx.ledger.limitOf('scout').tokens;
        observed.designerTokens = ctx.ledger.limitOf('designer').tokens;
        ctx.blackboard.writeJsonl('scout', REVIEWS_FILE, STUB_REVIEWS);
        return {
          node: 'scout',
          status: 'ok',
          data: STUB_REVIEWS,
          usage: ctx.ledger.usageOf('scout', 1),
        };
      },
    };

    const migratedOverride = await runResearch({
      rootDir,
      taskId: 'task-s6-override',
      topic: TOPIC,
      nodes: [
        createPlanNode({ provider: createPlanProvider() }),
        checkScout,
        createStubAnalystNode(),
        createStubDesignerNode(),
        createStubCriticNode(),
      ],
      clock: fakeClock(),
    });
    expect(migratedOverride.state).toBe('DONE');
    expect(migratedOverride.budgetPolicyVersion).toBe(2);
    expect(migratedOverride.budgets?.['scout']?.tokens).toBe(12_000);
    expect(migratedOverride.budgets?.['scout']?.llmCalls).toBe(2);
    expect(migratedOverride.budgets?.['designer']?.tokens).toBe(GLOBAL_BUDGET.tokens);
    expect(observed).toEqual({ scoutTokens: 12_000, designerTokens: GLOBAL_BUDGET.tokens });

    // S6b: 旧 plan.json 有效但无 budget -> 用 NODE_BUDGETS，忽略旧 state.budgets 快照差异
    const boardNoOverride = Blackboard.open(rootDir, 'task-s6-default', RIHUA_LAYOUT, fakeClock());
    const initNoOverride = boardNoOverride.initState('task-s6-default');
    boardNoOverride.writeJson('plan', PLAN_FILE, {
      topic: TOPIC,
      scope: { category: '洗衣凝珠', region: '全国', audience: '年轻家庭' },
      dataSources: ['dataset'],
      targetReviewCount: 200,
      deliverables: ['insights'],
    });
    boardNoOverride.saveState({
      ...initNoOverride,
      state: 'COLLECTING',
      budgets: {
        ...NODE_BUDGETS,
        analyst: { ...NODE_BUDGETS.analyst, tokens: 77_777 },
      },
      checkpoints: {
        plan: {
          node: 'plan',
          round: 1,
          status: 'ok',
          outputPath: PLAN_FILE,
          usage: { tokens: 100, toolCalls: 0, costCNY: 0, wallclockMs: 1 },
          updatedAt: new Date(CLOCK_BASE).toISOString(),
        },
      },
    });

    const migratedDefault = await runResearch({
      rootDir,
      taskId: 'task-s6-default',
      topic: TOPIC,
      nodes: [
        createPlanNode({ provider: createPlanProvider() }),
        stubScoutNode(),
        createStubAnalystNode(),
        createStubDesignerNode(),
        createStubCriticNode(),
      ],
      clock: fakeClock(),
    });
    expect(migratedDefault.budgetPolicyVersion).toBe(2);
    expect(migratedDefault.budgets).toEqual(NODE_BUDGETS);
  });

  it('S8：无版本旧任务离开初始态却缺 plan.json、或 plan.json JSON/Schema 损坏时显式报迁移错误', async () => {
    const nodes = [
      createPlanNode({ provider: createPlanProvider() }),
      stubScoutNode(),
      createStubAnalystNode(),
      createStubDesignerNode(),
      createStubCriticNode(),
    ];

    // S8a: 已进入 COLLECTING 但缺失 plan.json
    const boardMissingPlan = Blackboard.open(rootDir, 'task-s8-missing', RIHUA_LAYOUT, fakeClock());
    const initMissing = boardMissingPlan.initState('task-s8-missing');
    boardMissingPlan.saveState({ ...initMissing, state: 'COLLECTING' });
    await expect(
      runResearch({ rootDir, taskId: 'task-s8-missing', topic: TOPIC, nodes, clock: fakeClock() }),
    ).rejects.toThrow(/预算策略迁移失败.*缺失 plan\.json/);

    // S8b: 仍在 PLANNING 但已有 plan checkpoint 却缺失 plan.json
    const boardMissingWithCp = Blackboard.open(rootDir, 'task-s8-cp', RIHUA_LAYOUT, fakeClock());
    const initCp = boardMissingWithCp.initState('task-s8-cp');
    boardMissingWithCp.saveState({
      ...initCp,
      state: 'PLANNING',
      checkpoints: {
        plan: {
          node: 'plan',
          round: 1,
          status: 'ok',
          outputPath: PLAN_FILE,
          usage: { tokens: 10, toolCalls: 0, costCNY: 0, wallclockMs: 1 },
          updatedAt: new Date(CLOCK_BASE).toISOString(),
        },
      },
    });
    await expect(
      runResearch({ rootDir, taskId: 'task-s8-cp', topic: TOPIC, nodes, clock: fakeClock() }),
    ).rejects.toThrow(/预算策略迁移失败.*缺失 plan\.json/);

    // S8c: plan.json JSON 语法损坏
    const boardBadJson = Blackboard.open(rootDir, 'task-s8-badjson', RIHUA_LAYOUT, fakeClock());
    boardBadJson.initState('task-s8-badjson');
    boardBadJson.writeFile('plan', PLAN_FILE, '{not-valid-json');
    await expect(
      runResearch({ rootDir, taskId: 'task-s8-badjson', topic: TOPIC, nodes, clock: fakeClock() }),
    ).rejects.toThrow(/plan\.json JSON 损坏/);

    // S8d: plan.json 结构不符合契约
    const boardBadSchema = Blackboard.open(rootDir, 'task-s8-badschema', RIHUA_LAYOUT, fakeClock());
    boardBadSchema.initState('task-s8-badschema');
    boardBadSchema.writeJson('plan', PLAN_FILE, { topic: '', targetReviewCount: -1 });
    await expect(
      runResearch({ rootDir, taskId: 'task-s8-badschema', topic: TOPIC, nodes, clock: fakeClock() }),
    ).rejects.toThrow(/plan\.json 不符合契约/);
  });
});


