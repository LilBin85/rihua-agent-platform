import { describe, expect, it } from 'vitest';
import { yearFallbackQuestion } from '../src/panel/ui/story';

const requested = { start: '2026-01-01', end: '2026-12-31' };
const dataThrough = '2025-12-31';

describe('问数缺少指定年份的数据', () => {
  it('只更换完整年份，保留问题里的指标与筛选条件', () => {
    expect(yearFallbackQuestion('2026年华南洗衣凝珠销量是多少', requested, dataThrough))
      .toBe('2025年华南洗衣凝珠销量是多少');
  });

  it('多年份或非全年请求不提供一键替换', () => {
    expect(yearFallbackQuestion('比较2026年和2025年销量', requested, dataThrough)).toBeNull();
    expect(yearFallbackQuestion('2026年第一季度销量', { ...requested, end: '2026-03-31' }, dataThrough)).toBeNull();
  });
});
