import { describe, expect, it } from 'vitest';
import { bm25Scores, tokenize } from '../src/pipelines/rihua/memory/bm25.js';

describe('tokenize（CJK 二元 + ASCII 词，裁决 #19）', () => {
  it('中文切二元组，英文切小写词', () => {
    expect(tokenize('外膜溶解')).toEqual(['外膜', '膜溶', '溶解']);
    expect(tokenize('Fresh Beads')).toEqual(['fresh', 'beads']);
    expect(tokenize('洗衣凝珠 laundry')).toEqual(['laundry', '洗衣', '衣凝', '凝珠']);
  });

  it('标点与空白不产生 token', () => {
    expect(tokenize('！？,、')).toEqual([]);
  });
});

describe('bm25Scores', () => {
  it('查询词命中的文档得分更高；无重叠时全为 0（弃答依据）', () => {
    const docs = [
      { id: 'a', text: '外膜溶解是差评第一归因' },
      { id: 'b', text: '包装破损率排第二' },
    ];
    const scores = bm25Scores('外膜溶解', docs);
    expect(scores.get('a')!).toBeGreaterThan(scores.get('b')!);
    expect(scores.get('a')).toBe(1); // 归一化后最高分为 1

    const noOverlap = bm25Scores('完全不相关的查询词', docs);
    expect(noOverlap.get('a')).toBe(0);
    expect(noOverlap.get('b')).toBe(0);
  });
});
