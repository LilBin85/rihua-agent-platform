import { describe, expect, it } from 'vitest';
import {
  checkFeatureRules,
  checkPrdSections,
  coverageOfInsights,
  matchGolden,
  summarizeLedger,
  type GoldenItem,
  type ParsedInsight,
} from '../evals/score.js';
import type { Feature } from '../src/agents/product-designer/types.js';
import type { LedgerLine } from '../src/core/types.js';

function feature(overrides: Partial<Feature> = {}): Feature {
  return {
    id: 'F-1',
    name: '需求一',
    description: '描述',
    priority: 'P1',
    userStory: '作为用户，我希望 X',
    acceptanceCriteria: ['Given/When/Then'],
    insightIds: ['I-1'],
    ...overrides,
  };
}

const PRD_OK = [
  '# PRD',
  '## 一、背景',
  '背景内容',
  '## 二、目标',
  '目标内容',
  '## 三、非目标',
  '非目标内容',
  '## 四、需求清单',
  '- F-1',
  '## 五、风险与合规',
  '- 广告法合规风险',
  '## 六、指标',
  '- 北极星',
  '## 七、原型要点',
  '- 原型',
].join('\n');

describe('checkPrdSections', () => {
  it('完整 PRD 8 项全过', () => {
    const results = checkPrdSections(PRD_OK);
    expect(results).toHaveLength(8);
    expect(results.every((r) => r.pass)).toBe(true);
  });

  it('缺非目标章节时 C-03 不过', () => {
    const results = checkPrdSections(PRD_OK.replace(/## 三、非目标[\s\S]*?(?=## 四)/, ''));
    expect(results.find((r) => r.id === 'C-03')?.pass).toBe(false);
    expect(results.find((r) => r.id === 'C-02')?.pass).toBe(true);
  });

  it('风险章节无合规类内容时 C-08 不过', () => {
    const results = checkPrdSections(PRD_OK.replace('广告法合规风险', '发货更快'));
    expect(results.find((r) => r.id === 'C-08')?.pass).toBe(false);
  });
});

describe('checkFeatureRules', () => {
  it('3 条可追溯需求全过', () => {
    const results = checkFeatureRules([feature(), feature({ id: 'F-2' }), feature({ id: 'F-3' })]);
    expect(results.every((r) => r.pass)).toBe(true);
  });

  it('P0 超过 2 条时 C-10 不过', () => {
    const features = [1, 2, 3].map((n) => feature({ id: `F-${n}`, priority: 'P0' }));
    const results = checkFeatureRules(features);
    expect(results.find((r) => r.id === 'C-10')?.pass).toBe(false);
  });

  it('缺来源洞察时 C-12 不过', () => {
    const results = checkFeatureRules([feature({ insightIds: [] }), feature({ id: 'F-2' }), feature({ id: 'F-3' })]);
    expect(results.find((r) => r.id === 'C-12')?.pass).toBe(false);
  });
});

describe('coverageOfInsights / summarizeLedger / matchGolden', () => {
  const valid = new Set(['a', 'b']);
  const insights: ParsedInsight[] = [
    { id: 'I-1', statement: 'x', sourceIds: ['a'] },
    { id: 'I-2', statement: 'y', sourceIds: ['missing'] },
  ];

  it('覆盖率只数可溯源洞察', () => {
    expect(coverageOfInsights(insights, valid)).toEqual({ covered: 1, total: 2, ratio: 0.5 });
    expect(coverageOfInsights([], valid).ratio).toBe(0);
  });

  it('ledger 汇总分类型计数', () => {
    const line = (type: 'llm' | 'tool'): LedgerLine => ({
      ts: 't', node: 'scout', type, name: 'n', tokens: 10, costCNY: 0.5, latencyMs: 1, status: 'ok',
    });
    const summary = summarizeLedger([line('llm'), line('llm'), line('tool')]);
    expect(summary).toEqual({ llmCalls: 2, toolCalls: 1, tokens: 30, costCNY: 1.5 });
  });

  it('golden 粗配按关键词命中洞察 id', () => {
    const golden: GoldenItem[] = [{ id: 'G-01', theme: '溶解', statement: 's', keywords: ['溶解', '冷水'] }];
    const hits = matchGolden(golden, [{ id: 'I-1', statement: '冷水溶解慢', sourceIds: [] }]).get('G-01');
    expect(hits).toEqual(['I-1']);
  });
});
