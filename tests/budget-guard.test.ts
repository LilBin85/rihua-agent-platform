import { describe, expect, it } from 'vitest';
import {
  applyBudgetLadder,
  applyModelDowngrade,
  evaluateBudget,
  shouldFinishEarly,
  shrinkScope,
  truncateContext,
} from '../src/core/budget-guard.js';
import { CONTEXT_MAX_CHARS, SCOPE_MAX_ITEMS } from '../src/core/constants.js';

const LIMIT = { tokens: 1000, toolCalls: 10, llmCalls: 4, wallclockMs: 60_000 };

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
