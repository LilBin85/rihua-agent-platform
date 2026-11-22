import { describe, expect, it } from 'vitest';
import { computeCitationCoverage, parseInsightCitations } from '../src/pipelines/rihua/citations.js';
import type { Feature } from '../src/pipelines/rihua/types.js';

const INSIGHTS_MARKDOWN = [
  '# 洞察报告',
  '',
  '- **I-1** 外膜速溶是主要机会 —— 引用：jd-2、jd-3',
  '- **I-2** 包装受潮归因 —— 引用：tm-1',
].join('\n');

const REVIEW_IDS = new Set(['jd-2', 'jd-3', 'tm-1']);

function feature(id: string, insightIds: string[]): Feature {
  return {
    id,
    name: `需求${id}`,
    description: '测试需求',
    priority: 'P1',
    userStory: '作为用户，我希望测试，以便验收',
    acceptanceCriteria: ['Given 条件，When 操作，Then 结果'],
    insightIds,
  };
}

describe('引用覆盖率：代码计算（R-NOD-07）', () => {
  it('解析 insights.md 的洞察 → sourceId 映射', () => {
    const citations = parseInsightCitations(INSIGHTS_MARKDOWN);
    expect(citations.get('I-1')).toEqual(['jd-2', 'jd-3']);
    expect(citations.get('I-2')).toEqual(['tm-1']);
  });

  it('全引用：每条需求都能溯源到真实评论 → 100%', () => {
    const coverage = computeCitationCoverage({
      features: [feature('F-1', ['I-1']), feature('F-2', ['I-2'])],
      insightsMarkdown: INSIGHTS_MARKDOWN,
      reviewSourceIds: REVIEW_IDS,
    });

    expect(coverage.totalClaims).toBe(2);
    expect(coverage.coveredClaims).toBe(2);
    expect(coverage.ratio).toBe(1);
    expect(coverage.unverified).toEqual([]);
  });

  it('半引用：一条需求引用了不存在的洞察 id → 50%，并列出未验证表述', () => {
    const coverage = computeCitationCoverage({
      features: [feature('F-1', ['I-1']), feature('F-2', ['I-9'])],
      insightsMarkdown: INSIGHTS_MARKDOWN,
      reviewSourceIds: REVIEW_IDS,
    });

    expect(coverage.ratio).toBe(0.5);
    expect(coverage.coveredClaims).toBe(1);
    expect(coverage.unverified).toHaveLength(1);
    expect(coverage.unverified[0]?.location).toBe('features.json#F-2');
  });

  it('零引用：需求没有 insightIds → 0%', () => {
    const coverage = computeCitationCoverage({
      features: [feature('F-1', []), feature('F-2', [])],
      insightsMarkdown: INSIGHTS_MARKDOWN,
      reviewSourceIds: REVIEW_IDS,
    });

    expect(coverage.ratio).toBe(0);
    expect(coverage.unverified).toHaveLength(2);
  });

  it('洞察引用的 sourceId 不在 reviews.jsonl 里 → 视为未溯源（防幻觉引用）', () => {
    const coverage = computeCitationCoverage({
      features: [feature('F-1', ['I-2'])],
      insightsMarkdown: INSIGHTS_MARKDOWN,
      reviewSourceIds: new Set(['jd-2']),
    });

    expect(coverage.ratio).toBe(0);
    expect(coverage.unverified).toHaveLength(1);
  });

  it('没有需求（数据缺口降级）时覆盖率为 0，且不做除零异常', () => {
    const coverage = computeCitationCoverage({
      features: [],
      insightsMarkdown: INSIGHTS_MARKDOWN,
      reviewSourceIds: REVIEW_IDS,
    });

    expect(coverage).toMatchObject({ totalClaims: 0, coveredClaims: 0, ratio: 0, unverified: [] });
  });

  it('支持模型生成的任意洞察 id（如 ins-01、neg-pour）', () => {
    const markdown = [
      '# 洞察报告',
      '',
      '- **ins-01**（P1） 文本 —— 引用：jd-2024-0004、jd-2024-0038',
      '- **neg-pour** 文本 —— 引用：jd-1',
    ].join('\n');

    const citations = parseInsightCitations(markdown);
    expect(citations.get('ins-01')).toEqual(['jd-2024-0004', 'jd-2024-0038']);
    expect(citations.get('neg-pour')).toEqual(['jd-1']);

    const coverage = computeCitationCoverage({
      features: [feature('F-1', ['ins-01']), feature('F-2', ['neg-pour'])],
      insightsMarkdown: markdown,
      reviewSourceIds: new Set(['jd-2024-0004', 'jd-2024-0038', 'jd-1']),
    });
    expect(coverage.ratio).toBe(1);
    expect(coverage.coveredClaims).toBe(2);
    expect(coverage.unverified).toEqual([]);
  });
});
