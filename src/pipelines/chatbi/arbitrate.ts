import type { MetricCatalogItem } from './types.js';

/**
 * 口径候选集与规则裁决（M5-3，纯代码、无 IO）：
 * - 候选集必须由代码算：业务词（label / aliases）命中 ≥2 个认证指标才算"多口径"；
 * - 规则裁决只服务 --dry-run（零成本自检），真实模型走单次 LLM 裁决（nodes/arbitrate.ts）。
 *
 * 判别口径的语义原则：只有"独属于某个指标"的说法才能定口径；
 * 多个指标共用的说法（如「卖了多少」= 金额还是件数）说明问题本身有歧义，应建议澄清。
 */

function termsOf(metric: MetricCatalogItem): string[] {
  return [metric.label, ...(metric.aliases ?? [])].map((term) => term.toLowerCase());
}

export function candidateMetrics(
  question: string,
  catalog: readonly MetricCatalogItem[],
): MetricCatalogItem[] {
  const text = question.toLowerCase();
  return catalog.filter((metric) => termsOf(metric).some((term) => text.includes(term)));
}

export interface RuleArbitration {
  metric: string;
  confidence: number;
  reasoning: string;
}

/** 规则裁决：唯一命中"排他说法"的候选高置信胜出；否则建议澄清（confidence 低于阈值）。 */
export function ruleArbitrate(
  question: string,
  candidates: readonly MetricCatalogItem[],
): RuleArbitration {
  const text = question.toLowerCase();
  const scored = candidates.map((metric) => {
    const own = termsOf(metric);
    const others = candidates
      .filter((candidate) => candidate.name !== metric.name)
      .flatMap((candidate) => termsOf(candidate));
    const exclusive = own.filter((term) => text.includes(term) && !others.includes(term));
    return { metric, exclusive };
  });
  const winners = scored.filter((item) => item.exclusive.length > 0);
  const winner = winners.length === 1 ? winners[0] : undefined;
  if (winner === undefined) {
    return {
      metric: candidates[0]?.name ?? '',
      confidence: 0.5,
      reasoning: `问题只命中多个口径共用的说法，无法区分${candidates.map((item) => item.label).join(' / ')}`,
    };
  }
  return {
    metric: winner.metric.name,
    confidence: 0.85,
    reasoning: `问题出现「${winner.exclusive[0] ?? ''}」，该说法只属于${winner.metric.label}`,
  };
}
