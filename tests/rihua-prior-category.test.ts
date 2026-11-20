import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Blackboard } from '../src/core/blackboard.js';
import type { SessionTurn } from '../src/core/session.js';
import { RIHUA_CATEGORIES } from '../src/pipelines/rihua/clarify.js';
import { PLAN_FILE, REVIEWS_FILE, RIHUA_LAYOUT } from '../src/pipelines/rihua/constants.js';
import { createDryRunProvider } from '../src/pipelines/rihua/models.js';
import { createPlanNode } from '../src/pipelines/rihua/nodes/plan.js';
import { inferPriorCategory } from '../src/pipelines/rihua/session.js';
import {
  PlanNodeOutputSchema,
  ReviewSchema,
  isClarification,
  type Review,
} from '../src/pipelines/rihua/types.js';
import { runResearch, type NodeDefinition } from '../src/pipelines/rihua/state-machine.js';
import { createStubAnalystNode, createStubCriticNode, createStubDesignerNode } from './helpers/stub-nodes.js';

/**
 * 跨轮、跨流水线的品类继承：调研追问（"为什么最高"）不再重复问已经定过的品类。
 * 之前只看最近一轮 facts，导致"调研提过品类 → 中途问了个数 → 再追问原因"重复澄清。
 */

function turn(overrides: Partial<SessionTurn> & Pick<SessionTurn, 'input'>): SessionTurn {
  return {
    v: 1,
    sessionId: 's1',
    turn: 1,
    taskId: 't1',
    pipeline: 'chatbi',
    at: '2026-11-20T00:00:00.000Z',
    summary: '已完成',
    ...overrides,
  };
}

describe('inferPriorCategory（跨轮、跨流水线找已确定品类）', () => {
  it('查数轮的品类过滤条件可以传给后面的调研追问', () => {
    const turns = [
      turn({ input: '2025年洗衣凝珠各区域差评率', facts: { metric: 'negative_review_rate', filters: 'category=洗衣凝珠;region=华东' } }),
      turn({ input: '那华北呢', turn: 2, facts: { metric: 'negative_review_rate', filters: 'region=华北' } }),
    ];
    expect(inferPriorCategory(turns)).toBe('洗衣凝珠');
  });

  it('最近一轮没提品类时，仍能找到更早调研轮定过的品类（跨流水线）', () => {
    const turns = [
      turn({ input: '洗衣液的用户痛点', pipeline: 'rihua', facts: { category: '洗衣液' } }),
      turn({ input: '2025年各区域差评率', turn: 2, facts: { metric: 'negative_review_rate', dimensions: 'region' } }),
    ];
    expect(inferPriorCategory(turns)).toBe('洗衣液');
  });

  it('用户原话提过品类也算已知（facts 缺失的旧会话）', () => {
    expect(inferPriorCategory([turn({ input: '2025年洗衣凝珠销量是多少' })])).toBe('洗衣凝珠');
  });

  it('都没提到品类 → undefined，交给澄清，不猜', () => {
    const turns = [
      turn({ input: '2025年各区域差评率', facts: { metric: 'negative_review_rate' } }),
      turn({ input: '为什么最高', turn: 2 }),
    ];
    expect(inferPriorCategory(turns)).toBeUndefined();
    expect(inferPriorCategory([])).toBeUndefined();
  });

  it('只认数据集覆盖的品类（"柔顺剂"这种口头说法不算已确定）', () => {
    expect(inferPriorCategory([turn({ input: '柔顺剂的市场机会' })])).toBeUndefined();
    expect(RIHUA_CATEGORIES).toContain('衣物柔顺剂');
  });
});

describe('调研追问沿用跨轮品类（plan 节点衔接）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-prior-category-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  const STUB_REVIEWS: Review[] = [
    { sourceId: 'stub-0001', platform: 'jd', category: '洗衣液', rating: 5, text: '桩数据一' },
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

  function nodes(priorCategory?: string): NodeDefinition[] {
    return [
      createPlanNode({
        provider: createDryRunProvider(),
        ...(priorCategory === undefined ? {} : { priorCategory }),
      }),
      stubScoutNode(),
      createStubAnalystNode(),
      createStubDesignerNode(),
      createStubCriticNode(),
    ];
  }

  it('带上已确定品类：不澄清，Plan 直接沿用该品类（dry-run 会按品类线索出 plan）', async () => {
    const state = await runResearch({
      rootDir,
      taskId: 'task-prior',
      topic: '为什么差评率最高',
      nodes: nodes('洗衣液'),
    });
    expect(state.state).toBe('DONE');

    const blackboard = Blackboard.open(rootDir, 'task-prior', RIHUA_LAYOUT);
    const parsed = PlanNodeOutputSchema.safeParse(blackboard.readJsonOf('plan', PLAN_FILE));
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(isClarification(parsed.data)).toBe(false);
    if (!isClarification(parsed.data)) expect(parsed.data.scope.category).toBe('洗衣液');
  });

  it('没有已确定品类：仍按代码判定澄清（不猜）', async () => {
    const state = await runResearch({
      rootDir,
      taskId: 'task-no-prior',
      topic: '为什么差评率最高',
      nodes: nodes(),
    });
    expect(state.state).toBe('CLARIFYING');
  });
});