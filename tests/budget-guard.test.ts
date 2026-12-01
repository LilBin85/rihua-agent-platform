import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { PRODUCT_DESIGNER_MAX_REWORK_ROUNDS } from '../src/agents/product-designer/constants.js';
import { Blackboard } from '../src/core/blackboard.js';
import {
  applyBudgetLadder,
  applyModelDowngrade,
  evaluateBudget,
  resolveBudgets,
  shouldFinishEarly,
  shrinkScope,
  truncateContext,
} from '../src/core/budget-guard.js';
import {
  CONTEXT_MAX_CHARS,
  GLOBAL_BUDGET,
  MINUTE_MS,
  SCOPE_MAX_ITEMS,
} from '../src/core/constants.js';
import { Ledger } from '../src/core/ledger.js';
import { runLlmNode } from '../src/core/llm-node.js';
import type { NodeBudgets, PipelineLayout } from '../src/core/pipeline.js';
import { fakeClock } from './helpers/clock.js';
import { createScriptedProvider } from './helpers/fake-llm-provider.js';

const LIMIT = { tokens: 1000, toolCalls: 10, llmCalls: 4, wallclockMs: 60_000 };

const TEST_LAYOUT: PipelineLayout = {
  taskSubdirs: ['design', 'sessions'],
  nodeWriteDir: {
    scout: 'raw',
    analyst: 'analysis',
    designer: 'design',
  },
  initialState: 'INIT',
  terminalStates: ['DONE', 'FAILED'],
};

const TEST_NODE_BUDGETS = {
  scout: { tokens: 300_000, toolCalls: 50, llmCalls: 20, wallclockMs: 6 * MINUTE_MS },
  analyst: { tokens: 100_000, toolCalls: 10, llmCalls: 3, wallclockMs: 3 * MINUTE_MS },
  designer: { tokens: 150_000, toolCalls: 5, llmCalls: 6, wallclockMs: 4 * MINUTE_MS },
} satisfies NodeBudgets;

describe('预算水位与阈值（R-BUD-05：80% 预警、100% 触发）', () => {
  it('79% → ok；80% → warning；100% → exceeded', () => {
    expect(evaluateBudget({ tokens: 790, toolCalls: 0, llmCalls: 0 }, LIMIT).level).toBe('ok');
    expect(evaluateBudget({ tokens: 800, toolCalls: 0, llmCalls: 0 }, LIMIT).level).toBe('warning');
    expect(evaluateBudget({ tokens: 1000, toolCalls: 0, llmCalls: 0 }, LIMIT).level).toBe('exceeded');
  });

  it('水位取各维度最大值，并指出水位最高的维度', () => {
    const status = evaluateBudget({ tokens: 100, toolCalls: 9, llmCalls: 0 }, LIMIT);
    expect(status.ratio).toBeCloseTo(0.9);
    expect(status.dimension).toBe('toolCalls');
    expect(status.level).toBe('warning');
  });

  it('0 额度维度不参与水位（代码节点不会被 0/0 判成超限）', () => {
    const status = evaluateBudget(
      { tokens: 0, toolCalls: 0, llmCalls: 0 },
      { tokens: 0, toolCalls: 0, llmCalls: 0, wallclockMs: 60_000 },
    );
    expect(status.ratio).toBe(0);
    expect(status.level).toBe('ok');
  });
});

describe('降级阶梯四步：每步一个函数（R-BUD-04）', () => {
  it('第 1 步 模型降档：strong → cheap，cheap 保持不变', () => {
    expect(applyModelDowngrade('strong')).toBe('cheap');
    expect(applyModelDowngrade('cheap')).toBe('cheap');
  });

  it('第 2 步 上下文截断：超长输入只保留前 N 字并标注降级', () => {
    const long = 'x'.repeat(CONTEXT_MAX_CHARS + 100);
    const truncated = truncateContext(long);
    expect(truncated.length).toBeLessThanOrEqual(CONTEXT_MAX_CHARS + 40);
    expect(truncated).toContain('上下文已截断');
    // 短输入原样返回（不制造无谓截断）
    expect(truncateContext('短输入')).toBe('短输入');
  });

  it('第 3 步 范围收缩：只保留最重要的 N 项', () => {
    expect(shrinkScope([1, 2, 3, 4, 5])).toEqual([1, 2, 3]);
    expect(shrinkScope([1, 2], 3)).toEqual([1, 2]);
    expect(shrinkScope([1, 2, 3, 4, 5]).length).toBe(SCOPE_MAX_ITEMS);
  });

  it('第 4 步 立即收尾：预算耗尽时不再发起调用', () => {
    expect(shouldFinishEarly({ ratio: 1.2, level: 'exceeded', dimension: 'tokens' })).toBe(true);
    expect(shouldFinishEarly({ ratio: 0.8, level: 'warning', dimension: 'tokens' })).toBe(false);

    const result = applyBudgetLadder({
      status: { ratio: 1.2, level: 'exceeded', dimension: 'tokens' },
      tier: 'strong',
      prompt: 'p',
    });
    expect(result.finish).toBe(true);
    expect(result.steps).toEqual(['immediate-finish']);
  });

  it('80% 预警时按序应用第 1/2/3 步，并给出可执行的降级参数', () => {
    const result = applyBudgetLadder({
      status: { ratio: 0.85, level: 'warning', dimension: 'tokens' },
      tier: 'strong',
      prompt: 'x'.repeat(CONTEXT_MAX_CHARS + 10),
      scopeSize: 10,
    });

    expect(result.finish).toBe(false);
    expect(result.tier).toBe('cheap'); // 第 1 步
    expect(result.prompt.length).toBeLessThan(CONTEXT_MAX_CHARS + 40); // 第 2 步
    expect(result.scopeLimit).toBe(SCOPE_MAX_ITEMS); // 第 3 步
    expect(result.steps).toEqual(['model-downgrade', 'context-truncate', 'scope-reduce']);
  });

  it('水位正常时不降级（不做无证据的防御）', () => {
    const result = applyBudgetLadder({
      status: { ratio: 0.1, level: 'ok', dimension: null },
      tier: 'strong',
      prompt: 'p',
    });
    expect(result).toMatchObject({ tier: 'strong', steps: [], finish: false, scopeLimit: null });
  });
});

describe('预算覆盖（R-BUD-06：可覆盖节点，不可超全局硬上限）', () => {
  it('覆盖节点预算生效；超过全局硬上限时被钳制；全局上限不变', () => {
    const resolved = resolveBudgets(
      {
        analyst: { tokens: 50_000 },
        designer: { tokens: 9_000_000, llmCalls: 999 },
      },
      TEST_NODE_BUDGETS,
    );

    expect(resolved.analyst!.tokens).toBe(50_000);
    expect(resolved.analyst!.llmCalls).toBe(TEST_NODE_BUDGETS.analyst.llmCalls); // 未覆盖的维度保持默认
    expect(resolved.designer!.tokens).toBe(GLOBAL_BUDGET.tokens); // 钳制
    expect(resolved.designer!.llmCalls).toBe(GLOBAL_BUDGET.llmCalls);
    expect(GLOBAL_BUDGET.tokens).toBe(800_000); // 全局上限常量未被改写
    // 未覆盖的节点完全用默认值
    expect(resolved.scout!).toEqual(TEST_NODE_BUDGETS.scout);
  });

  it('没有覆盖时返回默认预算表', () => {
    expect(resolveBudgets(undefined, TEST_NODE_BUDGETS)).toEqual(TEST_NODE_BUDGETS);
  });
});

describe('预算降级在节点执行底座里可见（R-BUD-05）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-budget-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('80% 预警：runLlmNode 自动降档到 cheap 调用，输出 status=degraded 且 gaps 含降级阶梯 1', async () => {
    const clock = fakeClock();
    const blackboard = Blackboard.open(rootDir, 'task-1', TEST_LAYOUT, clock);
    blackboard.initState('task-1');
    // 预置账本：designer 已用 120k tokens（150k 的 80%），模拟续跑时预算已消耗
    blackboard.appendLedgerLine({
      ts: new Date(clock.now()).toISOString(),
      node: 'designer',
      type: 'llm',
      name: 'designer.complete',
      tokens: 120_000,
      costCNY: 0.1,
      latencyMs: 10,
      status: 'ok',
    });
    const ledger = new Ledger(blackboard, clock, TEST_NODE_BUDGETS);

    const OutputSchema = z.object({
      title: z.string().min(1),
      count: z.number().int().positive(),
    });
    const provider = createScriptedProvider(() => JSON.stringify({ title: '冷水快溶方案', count: 3 }));
    const output = await runLlmNode({
      node: 'designer',
      provider,
      ledger,
      clock,
      tier: 'strong',
      system: '你是设计输出节点。',
      prompt: '调研命题：洗衣凝珠',
      schema: OutputSchema,
    });

    // 预算水位在执行底座内部被识别为 warning → 第 1 步降档
    expect(provider.requests[0]?.tier).toBe('cheap');
    expect(output.status).toBe('degraded');
    expect(output.data).toEqual({ title: '冷水快溶方案', count: 3 });
    expect(output.gaps?.some((gap) => gap.includes('降级阶梯 1'))).toBe(true);
    expect(output.gaps?.some((gap) => gap.includes('80%'))).toBe(true);
  });

  it('预算与自修上限常量集中：来自 product-designer 与 core/constants', () => {
    expect(PRODUCT_DESIGNER_MAX_REWORK_ROUNDS).toBe(2);
    expect(GLOBAL_BUDGET.tokens).toBe(800_000);
  });
});
