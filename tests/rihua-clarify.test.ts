import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Blackboard } from '../src/core/blackboard.js';
import { detectTopicAmbiguity, RIHUA_CATEGORIES } from '../src/pipelines/rihua/clarify.js';
import { PLAN_FILE, REVIEWS_FILE, RIHUA_LAYOUT } from '../src/pipelines/rihua/constants.js';
import { createPlanNode } from '../src/pipelines/rihua/nodes/plan.js';
import {
  PlanNodeOutputSchema,
  isClarification,
  type Review,
  ReviewSchema,
} from '../src/pipelines/rihua/types.js';
import { runResearch, type NodeDefinition } from '../src/pipelines/rihua/state-machine.js';
import { createPlanProvider } from './helpers/fake-llm-provider.js';
import { createStubAnalystNode, createStubCriticNode, createStubDesignerNode } from './helpers/stub-nodes.js';

/** M5-2：命题歧义由代码判定，出选项澄清（CLARIFYING 是终态，不进入采集）。 */

const STUB_REVIEWS: Review[] = [
  { sourceId: 'stub-0001', platform: 'jd', category: '洗衣凝珠', rating: 5, text: '桩数据一' },
];

function stubScoutNode(counter: { count: number }): NodeDefinition {
  return {
    name: 'scout',
    dataSchema: z.array(ReviewSchema),
    run: async (ctx) => {
      counter.count += 1;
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

describe('rihua 澄清判定（core/clarify 第 1 个消费方）', () => {
  it('命题指明品类时不澄清', () => {
    for (const category of RIHUA_CATEGORIES) {
      expect(detectTopicAmbiguity(`看看${category}的市场机会`)).toBeNull();
    }
  });

  it('命题未指明品类时给出 2–4 个候选品类选项', () => {
    const clarification = detectTopicAmbiguity('帮我做个市场调研');
    expect(clarification).not.toBeNull();
    expect(clarification?.options.length).toBe(RIHUA_CATEGORIES.length);
    expect(clarification?.options.map((option) => option.label)).toEqual([...RIHUA_CATEGORIES]);
    expect(clarification?.reason).toContain('品类');
  });
});

describe('rihua CLARIFYING 状态（M5-2）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-clarify-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function nodes(counter: { count: number }): NodeDefinition[] {
    return [
      createPlanNode({ provider: createPlanProvider() }),
      stubScoutNode(counter),
      createStubAnalystNode(),
      createStubDesignerNode(),
      createStubCriticNode(),
    ];
  }

  it('歧义命题：不进采集、不发 LLM 调用，落澄清产物并停在 CLARIFYING', async () => {
    const counter = { count: 0 };
    const state = await runResearch({
      rootDir,
      taskId: 'task-ambiguous',
      topic: '帮我做个市场调研',
      nodes: nodes(counter),
    });

    expect(state.state).toBe('CLARIFYING');
    expect(counter.count).toBe(0);

    const blackboard = Blackboard.open(rootDir, 'task-ambiguous', RIHUA_LAYOUT);
    const parsed = PlanNodeOutputSchema.safeParse(blackboard.readJsonOf('plan', PLAN_FILE));
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(isClarification(parsed.data)).toBe(true);
    // 澄清由代码判定，plan 节点没有发起任何 LLM 调用（账本不存在或为空）
    expect(fs.existsSync(blackboard.ledgerPath) ? blackboard.readLedgerLines() : []).toEqual([]);
    expect(state.checkpoints.plan?.outputPath).toBe(PLAN_FILE);
  });

  it('续跑：CLARIFYING 是终态，重入不再执行任何节点', async () => {
    const first = { count: 0 };
    await runResearch({
      rootDir,
      taskId: 'task-ambiguous',
      topic: '帮我做个市场调研',
      nodes: nodes(first),
    });
    const blackboard = Blackboard.open(rootDir, 'task-ambiguous', RIHUA_LAYOUT);
    const eventCount = blackboard.readEvents().length;

    const second = { count: 0 };
    const state = await runResearch({
      rootDir,
      taskId: 'task-ambiguous',
      topic: '帮我做个市场调研',
      nodes: nodes(second),
    });

    expect(state.state).toBe('CLARIFYING');
    expect(second.count).toBe(0);
    expect(blackboard.readEvents().length).toBe(eventCount);
  });

  it('指明品类的命题仍走完整链路到 DONE', async () => {
    const state = await runResearch({
      rootDir,
      taskId: 'task-ok',
      topic: '洗衣凝珠在年轻家庭市场的产品机会',
      nodes: nodes({ count: 0 }),
    });
    expect(state.state).toBe('DONE');
  });
});
