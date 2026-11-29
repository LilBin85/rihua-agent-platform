import { describe, expect, it } from 'vitest';
import { bm25Scores, tokenize } from '../src/pipelines/rihua/memory/bm25.js';

describe('tokenize（CJK 二元 + ASCII 词，裁决 #19）', () => {
  it('中文切二元组，英文切小写词，按出现顺序输出', () => {
    expect(tokenize('外膜溶解')).toEqual(['外膜', '膜溶', '溶解']);
    expect(tokenize('Fresh Beads')).toEqual(['fresh', 'beads']);
    expect(tokenize('洗衣凝珠 laundry')).toEqual(['洗衣', '衣凝', '凝珠', 'laundry']);
  });

  it('标点与空白只作分隔，不跨段拼字（M8-1）', () => {
    expect(tokenize('！？,、')).toEqual([]);
    expect(tokenize('外膜，溶解慢。盒装破损、粘连')).toEqual([
      '外膜',
      '溶解',
      '解慢',
      '盒装',
      '装破',
      '破损',
      '粘连',
    ]);
  });

  it('单字汉字保留自身', () => {
    expect(tokenize('膜')).toEqual(['膜']);
  });
});

describe('bm25Scores', () => {
  it('查询词命中的文档得分更高；无重叠时全为 0（弃答依据）', () => {
    const docs = [
      { id: 'a', text: '外膜溶解是差评第一归因' },
      { id: 'b', text: '包装破损率排第二' },
    ];
    const scores = bm25Scores('外膜溶解', docs);
    expect(scores.get('a')!.score).toBeGreaterThan(scores.get('b')!.score);
    expect(scores.get('a')!.score).toBe(1); // 归一化后最高分为 1
    expect(scores.get('a')!.overlap).toBe(3);

    const noOverlap = bm25Scores('完全不相关的查询词', docs);
    expect(noOverlap.get('a')).toEqual({ score: 0, overlap: 0 });
    expect(noOverlap.get('b')).toEqual({ score: 0, overlap: 0 });
  });

  it('overlap 与批量无关：通用词只贡献固定命中数，不随批量放大', () => {
    const docs = [
      { id: 'a', text: '洗衣凝珠差评集中在包装' },
      { id: 'b', text: '洗衣凝珠好评集中在省事' },
    ];
    const scores = bm25Scores('洗衣凝珠差评', docs);
    expect(scores.get('a')!.overlap).toBe(5); // 洗衣/衣凝/凝珠/珠差/差评
    expect(scores.get('b')!.overlap).toBe(3); // 洗衣/衣凝/凝珠
  });
});
