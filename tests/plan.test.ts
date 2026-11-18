import { NODE_BUDGETS, RIHUA_LAYOUT } from '../src/pipelines/rihua/constants.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Blackboard, type Clock } from '../src/core/blackboard.js';
import { PLAN_FILE, REVIEWS_FILE } from '../src/pipelines/rihua/constants.js';
import { Ledger } from '../src/core/ledger.js';
import { createPlanNode } from '../src/pipelines/rihua/nodes/plan.js';
import { runResearch, type NodeDefinition } from '../src/pipelines/rihua/state-machine.js';
import { ResearchPlanSchema, ReviewSchema, type Review } from '../src/pipelines/rihua/types.js';
import { fakeClock } from './helpers/clock.js';
import { createStubAnalystNode, createStubCriticNode, createStubDesignerNode } from './helpers/stub-nodes.js';
import { createPlanProvider, createScriptedProvider, type ScriptedProvider } from './helpers/fake-llm-provider.js';
import { memoryIdOf, MemoryStore } from '../src/pipelines/rihua/memory/store.js';

const MEMORY_SEED = entrySeed();

function entrySeed() {
  return {
    v: 1 as const,
    id: memoryIdOf('洗衣凝珠', 'insight', '外膜溶解', '外膜溶解是洗衣凝珠差评第一归因'),
    kind: 'insight' as const,
    key: '外膜溶解',
    scope: { category: '洗衣凝珠' },
    text: '外膜溶解是洗衣凝珠差评第一归因',
    confidence: 0.9,
    importance: 4,
    sources: [{ taskId: 'task-seed', path: 'analysis/insights.md' }],
    validFrom: '2026-11-01T00:00:00.000Z',
    validTo: null,
    supersedes: [],
  };
}

const TOPIC = '洗衣凝珠在年轻家庭市场的产品机会';

const STUB_REVIEWS: Review[] = [
  { sourceId: 'stub-0001', platform: 'jd', category: '洗衣凝珠', rating: 5, text: '桩数据一' },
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

describe('Plan 节点：真 LLM 调用 + plan.json 落盘（M2-1）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-plan-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function createEnv(): { clock: Clock; blackboard: Blackboard; ledger: Ledger } {
    const clock = fakeClock();
    const blackboard = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, clock);
    blackboard.initState('task-1');
    return { clock, blackboard, ledger: new Ledger(blackboard, clock, NODE_BUDGETS) };
  }

  it('模型输出合法时落盘 plan.json，且不再有 M1 占位 gap', async () => {
    const env = createEnv();
    const output = await createPlanNode({ provider: createPlanProvider() }).run({
      taskId: 'task-1',
      topic: TOPIC,
      round: 1,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    expect(output.status).toBe('ok');
    expect(output.gaps).toBeUndefined(); // M1-B 的「占位实现」gap 已删除

    const onDisk = env.blackboard.readJsonOf('plan', PLAN_FILE);
    expect(ResearchPlanSchema.parse(onDisk)).toMatchObject({ topic: TOPIC });
  });

  it('三次输出都非法时返回 failed + gap，且不落盘半成品 plan.json', async () => {
    const env = createEnv();
    const provider = createScriptedProvider(() => JSON.stringify({ topic: '', scope: {} }));
    const output = await createPlanNode({ provider }).run({
      taskId: 'task-1',
      topic: TOPIC,
      round: 1,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    expect(output.status).toBe('failed');
    expect(output.gaps?.length).toBeGreaterThan(0);
    expect(env.blackboard.readFile('plan', PLAN_FILE)).toBeNull();
  });

  it('接入状态机：全链跑到 DONE（桩节点不调模型），账本只有 plan 的 1 次 LLM 调用', async () => {
    const state = await runResearch({
      rootDir,
      taskId: 'task-1',
      topic: TOPIC,
      nodes: [createPlanNode({ provider: createPlanProvider() }), stubScoutNode(), createStubAnalystNode(), createStubDesignerNode(), createStubCriticNode()],
      clock: fakeClock(),
    });

    expect(state.state).toBe('DONE');
    expect(state.checkpoints.plan?.status).toBe('ok');
    expect(fs.existsSync(path.join(rootDir, 'task-1', PLAN_FILE))).toBe(true);

    const ledger = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, fakeClock()).readLedgerLines();
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.node).toBe('plan');
    expect(ledger[0]?.type).toBe('llm');
  });
});

describe('Plan × 长期记忆召回（M2.5-2 / R-MEM-04/05）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-plan-mem-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function createStore(): MemoryStore {
    const store = new MemoryStore(rootDir, 'rihua');
    store.saveEntries([MEMORY_SEED]);
    return store;
  }

  function env(): { clock: Clock; blackboard: Blackboard; ledger: Ledger } {
    const clock = fakeClock();
    const blackboard = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, clock);
    blackboard.initState('task-1');
    return { clock, blackboard, ledger: new Ledger(blackboard, clock, NODE_BUDGETS) };
  }

  function planProviderWithPriorFindings(priorFindings: unknown): ScriptedProvider {
    return createScriptedProvider(() =>
      JSON.stringify({
        topic: TOPIC,
        scope: { category: '洗衣凝珠', region: '全国', audience: '年轻家庭' },
        dataSources: ['dataset'],
        targetReviewCount: 200,
        deliverables: ['insights'],
        priorFindings,
      }),
    );
  }

  /** 只看发给模型的消息（system prompt 固定含 <memory> 字样，不能作为注入判据）。 */
  function promptMessagesJson(provider: ScriptedProvider): string {
    return JSON.stringify(provider.requests[0]?.messages ?? []);
  }

  it('召回命中：prompt 注入 <memory> 块；合法 priorFindings 原样回填 plan.json', async () => {
    const store = createStore();
    const provider = planProviderWithPriorFindings([
      { memoryId: MEMORY_SEED.id, text: '外膜溶解是洗衣凝珠差评第一归因' },
    ]);
    const envState = env();
    const output = await createPlanNode({ provider, memoryStore: store }).run({
      taskId: 'task-1',
      topic: TOPIC,
      round: 1,
      blackboard: envState.blackboard,
      ledger: envState.ledger,
      clock: envState.clock,
    });

    expect(output.status).toBe('ok');
    expect(promptMessagesJson(provider)).toContain('<memory>');
    expect(promptMessagesJson(provider)).toContain('历史记忆');
    const plan = ResearchPlanSchema.parse(output.data);
    expect(plan.priorFindings).toEqual([
      { memoryId: MEMORY_SEED.id, text: '外膜溶解是洗衣凝珠差评第一归因' },
    ]);
    const onDisk = ResearchPlanSchema.parse(envState.blackboard.readJsonOf('plan', PLAN_FILE));
    expect(onDisk.priorFindings).toHaveLength(1);
  });

  it('伪造 memoryId / 篡改 text 的 priorFindings 被丢弃并记 gap + audit reject（R-MEM-05）', async () => {
    const store = createStore();
    const provider = planProviderWithPriorFindings([
      { memoryId: 'mem-forged0', text: '编造的结论' },
      { memoryId: MEMORY_SEED.id, text: '被篡改的文本' },
    ]);
    const envState = env();
    const output = await createPlanNode({ provider, memoryStore: store }).run({
      taskId: 'task-1',
      topic: TOPIC,
      round: 1,
      blackboard: envState.blackboard,
      ledger: envState.ledger,
      clock: envState.clock,
    });

    expect(output.status).toBe('ok');
    expect(ResearchPlanSchema.parse(output.data).priorFindings).toBeUndefined();
    expect(output.gaps?.some((gap) => gap.includes('priorFindings 校验丢弃 2 条'))).toBe(true);
    const audit = fs
      .readFileSync(path.join(store.dir, 'audit.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { op: string; count?: number });
    expect(audit.some((line) => line.op === 'reject' && line.count === 2)).toBe(true);
  });

  it('无召回命中（跨品类命题）时不注入 <memory> 块，plan 正常产出', async () => {
    const provider = planProviderWithPriorFindings(undefined);
    const envState = env();
    const output = await createPlanNode({
      provider,
      memoryStore: new MemoryStore(rootDir, 'rihua'),
    }).run({
      taskId: 'task-1',
      topic: '完全无关的命题：智能牙刷',
      round: 1,
      blackboard: envState.blackboard,
      ledger: envState.ledger,
      clock: envState.clock,
    });

    expect(output.status).toBe('ok');
    expect(promptMessagesJson(provider)).not.toContain('<memory>');
    expect(envState.blackboard.readJsonOf('plan', PLAN_FILE)).not.toBeNull();
  });
});
