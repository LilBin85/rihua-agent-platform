import { describe, expect, it } from 'vitest';
import {
  ClarificationSchema,
  renderClarificationMarkdown,
  type Clarification,
} from '../src/core/clarify.js';

/** 澄清契约（M5-1）：选项数量边界 + 渲染契约。 */

function clarificationWith(count: number): Clarification {
  return {
    question: '要查哪个口径？',
    options: Array.from({ length: count }, (_, index) => ({
      id: `m${index}`,
      label: `指标${index}`,
      description: `第 ${index} 个口径`,
    })),
    reason: '同一业务词命中多个认证指标',
  };
}

describe('澄清契约（core/clarify）', () => {
  it('2–4 个选项通过校验', () => {
    expect(ClarificationSchema.safeParse(clarificationWith(2)).success).toBe(true);
    expect(ClarificationSchema.safeParse(clarificationWith(4)).success).toBe(true);
  });

  it('1 个或 5 个选项被拒收（不构成选择题 / 无法速读）', () => {
    expect(ClarificationSchema.safeParse(clarificationWith(1)).success).toBe(false);
    expect(ClarificationSchema.safeParse(clarificationWith(5)).success).toBe(false);
  });

  it('渲染包含每个候选的 label 与 id，并带原因', () => {
    const markdown = renderClarificationMarkdown('需要澄清', clarificationWith(2));
    expect(markdown).toContain('指标0');
    expect(markdown).toContain('m1');
    expect(markdown).toContain('同一业务词命中多个认证指标');
  });
});
