import type { CitationCoverage, Feature } from './types.js';

/**
 * 引用覆盖率（架构 §9.3「幻觉风险」检查）。
 *
 * 规则（R-NOD-07）：覆盖率只由代码计算，模型不参与，也不许在报告里自报。
 * 溯源链路：
 *   features.json 的 `insightIds`（任意 id，如 I-1、ins-01）
 *     → analysis/insights.md 里该洞察的「引用：sourceId」列表
 *       → 与 raw/reviews.jsonl 的 sourceId 集合比对。
 * 判定：一条需求只要有一条引用能落到真实评论上，就算「已溯源」；
 * 否则进 unverified，报告里标「未经数据验证」。
 */

/** 从 insights.md 解析洞察 id → 引用 sourceId 列表（渲染格式见 nodes/analyst.ts）。 */
export function parseInsightCitations(markdown: string): Map<string, string[]> {
  const citations = new Map<string, string[]>();
  const pattern = /^-\s+\*\*([^*\s]+)\*\*.*?引用：([^\n]+)/gm;
  for (const match of markdown.matchAll(pattern)) {
    const insightId = match[1];
    const raw = match[2];
    if (insightId === undefined || raw === undefined) continue;
    const sourceIds = raw
      .split(/[、,，\s]+/u)
      .map((token) => token.trim())
      .filter((token) => token.length > 0);
    citations.set(insightId, sourceIds);
  }
  return citations;
}

export interface CitationCoverageInput {
  features: readonly Feature[];
  insightsMarkdown: string;
  reviewSourceIds: ReadonlySet<string>;
}

export function computeCitationCoverage(input: CitationCoverageInput): CitationCoverage {
  const citations = parseInsightCitations(input.insightsMarkdown);
  const unverified: CitationCoverage['unverified'] = [];
  let coveredClaims = 0;

  for (const feature of input.features) {
    const resolved = feature.insightIds.some((insightId) => {
      const sourceIds = citations.get(insightId);
      return sourceIds !== undefined && sourceIds.some((sourceId) => input.reviewSourceIds.has(sourceId));
    });

    if (resolved) {
      coveredClaims += 1;
    } else {
      unverified.push({
        location: `features.json#${feature.id}`,
        statement: `${feature.name}：${feature.description}`,
      });
    }
  }

  const totalClaims = input.features.length;
  return {
    totalClaims,
    coveredClaims,
    ratio: totalClaims === 0 ? 0 : coveredClaims / totalClaims,
    unverified,
  };
}
