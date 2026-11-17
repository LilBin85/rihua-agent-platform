import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Blackboard, type Clock } from '../src/pipelines/rihua/blackboard.js';
import { PLAN_FILE, REVIEWS_FILE } from '../src/pipelines/rihua/constants.js';
import { Ledger } from '../src/pipelines/rihua/ledger.js';
import { createPlanNode } from '../src/pipelines/rihua/nodes/plan.js';
import { runResearch, type NodeDefinition } from '../src/pipelines/rihua/state-machine.js';
import { ResearchPlanSchema, ReviewSchema, type Review } from '../src/pipelines/rihua/types.js';
import { fakeClock } from './helpers/clock.js';
import { createStubAnalystNode, createStubCriticNode, createStubDesignerNode } from './helpers/stub-nodes.js';
import { createPlanProvider, createScriptedProvider } from './helpers/fake-llm-provider.js';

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
    const blackboard = Blackboard.open(rootDir, 'task-1', clock);
    blackboard.initState('task-1');
    return { clock, blackboard, ledger: new Ledger(blackboard, clock) };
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

  it('接入状态机：plan 通过后状态转到 ANALYZING，账本只有 plan 的 1 次 LLM 调用', async () => {
    const state = await runResearch({
      rootDir,
      taskId: 'task-1',
      topic: TOPIC,
      nodes: [createPlanNode({ provider: createPlanProvider() }), stubScoutNode(), createStubAnalystNode(), createStubDesignerNode(), createStubCriticNode()],
      clock: fakeClock(),
    });

    expect(state.state).toBe('REVIEWING');
    expect(state.checkpoints.plan?.status).toBe('ok');
    expect(fs.existsSync(path.join(rootDir, 'task-1', PLAN_FILE))).toBe(true);

    const ledger = Blackboard.open(rootDir, 'task-1', fakeClock()).readLedgerLines();
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.node).toBe('plan');
    expect(ledger[0]?.type).toBe('llm');
  });
});
