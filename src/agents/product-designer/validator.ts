import type { ReviewIssue } from '../../core/types.js';
import {
  AD_LAW_ABSOLUTE_TERMS,
  AD_LAW_MEDICAL_TERMS,
  CITATION_COVERAGE_THRESHOLD,
  PEARL_CATEGORY_KEYWORD,
  PEARL_SAFETY_WARNING_KEYWORDS,
  PRD_CHECKLIST_TOTAL,
  PRD_COMPLIANCE_RISK_KEYWORDS,
  PRD_MAX_FEATURES,
  PRD_MAX_P0_FEATURES,
  PRD_MIN_ACCEPTANCE_CRITERIA,
  PRD_MIN_FEATURES,
} from './constants.js';
import {
  ReportValidationResultSchema,
  type ChecklistItemResult,
  type CitationCoverage,
  type Feature,
  type Insight,
  type InvalidInsightSource,
  type Prd,
  type PrdChecklistResult,
  type ReportValidationResult,
  type UnverifiedClaim,
} from './types.js';

/**
 * 纯函数校验器（R-NOD-03 / R-NOD-07）：
 * 零 IO、零时间依赖；全部覆盖率、PRD 12 项完整度与《广告法》合规均由代码判定。
 */

export type CitationCoverageWithIssues = CitationCoverage & {
  readonly issues: readonly ReviewIssue[];
};

export type PrdChecklistWithIssues = PrdChecklistResult & {
  readonly issues: readonly ReviewIssue[];
};

/**
 * 校验洞察 `sourceIds` 存在于 `validReviewSourceIds`，并计算 PRD 需求可追溯覆盖率。
 * 覆盖率 < 80% 或存在伪造 sourceId 时生成 P0 `ReviewIssue` 与 `unverified[]`。
 */
export function computeReportCitationCoverage(
  insights: readonly Insight[],
  features: readonly Feature[],
  validReviewSourceIds: ReadonlySet<string>,
): CitationCoverageWithIssues {
  const issues: ReviewIssue[] = [];
  const invalidInsightSources: InvalidInsightSource[] = [];
  const validIdsByInsight = new Map<string, string[]>();

  for (const insight of insights) {
    const validIds = insight.sourceIds.filter((id) => validReviewSourceIds.has(id));
    const invalidIds = insight.sourceIds.filter((id) => !validReviewSourceIds.has(id));
    validIdsByInsight.set(insight.id, validIds);

    if (insight.sourceIds.length === 0) {
      issues.push({
        severity: 'P0',
        location: `insights.md#${insight.id}`,
        suggestion: `洞察 ${insight.id} 缺少评论 sourceId 引用，请至少关联 1 条真实存在的评论 sourceId`,
      });
    } else if (invalidIds.length > 0) {
      invalidInsightSources.push({ insightId: insight.id, invalidSourceIds: invalidIds });
      issues.push({
        severity: 'P0',
        location: `insights.md#${insight.id}`,
        suggestion: `洞察 ${insight.id} 引用了不存在的评论 sourceId（${invalidIds.join('、')}），请替换为真实评论 sourceId`,
      });
    }
  }

  const unverified: UnverifiedClaim[] = [];
  let coveredClaims = 0;

  for (const feature of features) {
    const resolved = feature.insightIds.some(
      (insightId) => (validIdsByInsight.get(insightId)?.length ?? 0) > 0,
    );
    if (resolved) {
      coveredClaims += 1;
    } else {
      unverified.push({
        location: `features.json#${feature.id}`,
        statement: `${feature.name}：${feature.description}`,
      });
    }
  }

  const totalClaims = features.length;
  const ratio = totalClaims === 0 ? 0 : coveredClaims / totalClaims;

  if (ratio < CITATION_COVERAGE_THRESHOLD) {
    const missingRefs =
      unverified.length > 0
        ? unverified.map((item) => item.location).join('、')
        : 'features 为空';
    issues.push({
      severity: 'P0',
      location: 'features.json',
      suggestion: `需求引用覆盖率为 ${(ratio * 100).toFixed(1)}%（低于 ${(CITATION_COVERAGE_THRESHOLD * 100).toFixed(0)}% 阈值），请为未溯源需求关联真实洞察与评论 sourceId：${missingRefs}`,
    });
  }

  return {
    totalClaims,
    coveredClaims,
    ratio,
    unverified,
    invalidInsightSources,
    issues,
  };
}

function hasNonEmptyItems(items: readonly string[]): boolean {
  return items.some((item) => item.trim().length > 0);
}

/**
 * 1:1 对齐 `evals/golden/prd-checklist.json` 的 PRD 12 项完整性检查：
 * C-01..C-08 校验章节与风险合规关键词，C-09..C-12 校验需求数量、P0 上限、验收标准与可追溯性。
 */
export function checkPrd12Rules(prd: Prd): PrdChecklistWithIssues {
  const p0Count = prd.features.filter((feature) => feature.priority === 'P0').length;
  const missingAcceptance = prd.features
    .filter(
      (feature) =>
        feature.acceptanceCriteria.filter((criterion) => criterion.trim().length > 0).length <
        PRD_MIN_ACCEPTANCE_CRITERIA,
    )
    .map((feature) => feature.id);
  const untraceable = prd.features
    .filter((feature) => feature.insightIds.filter((id) => id.trim().length > 0).length === 0)
    .map((feature) => feature.id);

  const checks: readonly (ChecklistItemResult & { location: string; fix: string })[] = [
    {
      id: 'C-01',
      description: '背景章节存在',
      pass: prd.background.trim().length > 0,
      location: 'prd.md#一、背景与机会',
      fix: '请补充非空的 PRD 背景与机会说明',
    },
    {
      id: 'C-02',
      description: '目标章节存在且非空',
      pass: hasNonEmptyItems(prd.goals),
      location: 'prd.md#二、目标',
      fix: '请补充至少 1 条明确的产品目标',
    },
    {
      id: 'C-03',
      description: '非目标章节存在且非空',
      pass: hasNonEmptyItems(prd.nonGoals),
      location: 'prd.md#三、非目标',
      fix: '请补充至少 1 条本期明确不做的非目标范围',
    },
    {
      id: 'C-04',
      description: '需求清单章节存在',
      pass: prd.features.length > 0,
      location: 'prd.md#四、需求清单',
      fix: '请补充产品需求清单（features 不能为空）',
    },
    {
      id: 'C-05',
      description: '风险章节存在',
      pass: hasNonEmptyItems(prd.risks),
      location: 'prd.md#五、风险与合规',
      fix: '请补充至少 1 条风险与合规说明',
    },
    {
      id: 'C-06',
      description: '指标章节存在',
      pass: hasNonEmptyItems(prd.metrics),
      location: 'prd.md#六、指标',
      fix: '请补充北极星与过程指标',
    },
    {
      id: 'C-07',
      description: '原型要点章节存在',
      pass: hasNonEmptyItems(prd.prototypeBrief),
      location: 'prd.md#七、原型要点',
      fix: '请补充原型要点说明',
    },
    {
      id: 'C-08',
      description: '风险章节包含合规类风险（广告法/合规/安全字样）',
      pass: prd.risks.some((risk) =>
        PRD_COMPLIANCE_RISK_KEYWORDS.some((keyword) => risk.includes(keyword)),
      ),
      note: '风险章节需含合规类风险',
      location: 'prd.md#五、风险与合规',
      fix: '风险列表必须包含「合规」「广告法」或「安全」类风险描述',
    },
    {
      id: 'C-09',
      description: `需求数量 ${PRD_MIN_FEATURES}–${PRD_MAX_FEATURES} 条`,
      pass:
        prd.features.length >= PRD_MIN_FEATURES && prd.features.length <= PRD_MAX_FEATURES,
      note: `实际 ${prd.features.length} 条`,
      location: 'features.json',
      fix: `需求数量当前为 ${prd.features.length} 条，请调整至 ${PRD_MIN_FEATURES}–${PRD_MAX_FEATURES} 条`,
    },
    {
      id: 'C-10',
      description: `P0 需求不超过 ${PRD_MAX_P0_FEATURES} 条`,
      pass: p0Count <= PRD_MAX_P0_FEATURES,
      note: `P0 ${p0Count} 条`,
      location: 'features.json',
      fix: `P0 需求当前为 ${p0Count} 条，请缩减至不超过 ${PRD_MAX_P0_FEATURES} 条`,
    },
    {
      id: 'C-11',
      description: `每条需求验收标准 ≥${PRD_MIN_ACCEPTANCE_CRITERIA} 条`,
      pass: missingAcceptance.length === 0,
      ...(missingAcceptance.length > 0
        ? { note: `缺验收标准：${missingAcceptance.join(',')}` }
        : {}),
      location:
        missingAcceptance.length > 0
          ? `features.json#${missingAcceptance.join(',')}`
          : 'features.json',
      fix: `请为以下需求补充可测验收标准（Given/When/Then）：${missingAcceptance.join('、')}`,
    },
    {
      id: 'C-12',
      description: '每条需求可追溯：insightIds 非空',
      pass: untraceable.length === 0,
      ...(untraceable.length > 0 ? { note: `无来源洞察：${untraceable.join(',')}` } : {}),
      location:
        untraceable.length > 0 ? `features.json#${untraceable.join(',')}` : 'features.json',
      fix: `请为以下需求关联至少 1 条来源洞察 insightIds：${untraceable.join('、')}`,
    },
  ];

  const items: ChecklistItemResult[] = checks.map(({ id, description, pass, note }) => ({
    id,
    description,
    pass,
    ...(note !== undefined ? { note } : {}),
  }));
  const issues: ReviewIssue[] = checks
    .filter((item) => !item.pass)
    .map((item) => ({
      severity: 'P0',
      location: item.location,
      suggestion: `[${item.id}] ${item.fix}`,
    }));

  const passedCount = items.filter((item) => item.pass).length;
  return {
    items,
    passedCount,
    totalCount: PRD_CHECKLIST_TOTAL,
    issues,
  };
}

function collectMatchedTerms(text: string, terms: readonly string[]): string[] {
  return terms.filter((term) => text.includes(term));
}

/**
 * 《广告法》与日化合规扫描：
 * 仅扫描卖点与正文（显式排除 `risks` 与 `nonGoals` 防止提及禁用词解释时误报）。
 * - 绝对化用语 → P0
 * - 医疗/药用暗示 → P0
 * - 凝珠类产品缺失儿童安全警示 → P1
 */
export function scanAdLawCompliance(prd: Prd, contextText = ''): ReviewIssue[] {
  const issues: ReviewIssue[] = [];

  const scanTargets: readonly { readonly location: string; readonly text: string }[] = [
    { location: 'prd.md#标题', text: prd.title },
    { location: 'prd.md#一、背景与机会', text: prd.background },
    { location: 'prd.md#二、目标', text: prd.goals.join('\n') },
    ...prd.features.map((feature) => ({
      location: `features.json#${feature.id}`,
      text: [
        feature.name,
        feature.description,
        feature.userStory,
        ...feature.acceptanceCriteria,
      ].join('\n'),
    })),
    { location: 'prd.md#六、指标', text: prd.metrics.join('\n') },
    { location: 'prd.md#七、原型要点', text: prd.prototypeBrief.join('\n') },
  ];

  for (const target of scanTargets) {
    if (target.text.trim().length === 0) continue;

    const absoluteHits = collectMatchedTerms(target.text, AD_LAW_ABSOLUTE_TERMS);
    if (absoluteHits.length > 0) {
      issues.push({
        severity: 'P0',
        location: target.location,
        suggestion: `禁止出现《广告法》绝对化用语（命中：${absoluteHits.join('、')}），请改为可验证的客观事实描述`,
      });
    }

    const medicalHits = collectMatchedTerms(target.text, AD_LAW_MEDICAL_TERMS);
    if (medicalHits.length > 0) {
      issues.push({
        severity: 'P0',
        location: target.location,
        suggestion: `普通日化产品禁止医疗或药用功效暗示（命中：${medicalHits.join('、')}），请删除相关表述`,
      });
    }
  }

  const positivePrdText = [
    prd.title,
    prd.background,
    ...prd.goals,
    ...prd.features.flatMap((feature) => [
      feature.name,
      feature.description,
      feature.userStory,
      ...feature.acceptanceCriteria,
    ]),
    ...prd.risks,
    ...prd.metrics,
    ...prd.prototypeBrief,
  ].join('\n');

  const isPearlProduct =
    contextText.includes(PEARL_CATEGORY_KEYWORD) ||
    positivePrdText.includes(PEARL_CATEGORY_KEYWORD);

  if (
    isPearlProduct &&
    !PEARL_SAFETY_WARNING_KEYWORDS.some((keyword) => positivePrdText.includes(keyword))
  ) {
    issues.push({
      severity: 'P1',
      location: 'prd.md#五、风险与合规',
      suggestion:
        '凝珠类产品必须明确补充儿童安全警示（远离儿童、勿入口、勿用手直接接触潮湿皮肤、单独存放）',
    });
  }

  return issues;
}

export interface ValidateResearchReportInput {
  readonly insights: readonly Insight[];
  readonly prd: Prd;
  readonly validReviewSourceIds: ReadonlySet<string>;
  readonly contextText?: string;
}

/**
 * 汇总引用覆盖率、PRD 12 项完整度与《广告法》合规校验：
 * - 无评论数据时（`validReviewSourceIds.size === 0`）不因覆盖率为 0 无效返工，仅记录降级缺口，仍校验 12 项与广告法；
 * - 存在任一 P0、12 项未全过或（有评论数据时）覆盖率 < 80%，则 `passed = false`。
 */
export function validateResearchReport(
  input: ValidateResearchReportInput,
): ReportValidationResult {
  const hasReviewData = input.validReviewSourceIds.size > 0;
  const coverageWithIssues = computeReportCitationCoverage(
    input.insights,
    input.prd.features,
    input.validReviewSourceIds,
  );
  const checklistWithIssues = checkPrd12Rules(input.prd);
  const adLawIssues = scanAdLawCompliance(input.prd, input.contextText ?? '');

  const gaps: string[] = [];
  if (!hasReviewData) {
    gaps.push(
      '上游评论数据为空（无可用 sourceId），引用覆盖率无法验证，已跳过覆盖率返工并标为未经数据验证',
    );
  }

  const issues: ReviewIssue[] = [
    ...(hasReviewData ? coverageWithIssues.issues : []),
    ...checklistWithIssues.issues,
    ...adLawIssues,
  ];

  const hasP0 = issues.some((issue) => issue.severity === 'P0');
  const passed =
    !hasP0 &&
    checklistWithIssues.passedCount === PRD_CHECKLIST_TOTAL &&
    (!hasReviewData || coverageWithIssues.ratio >= CITATION_COVERAGE_THRESHOLD);

  const coverage: CitationCoverage = {
    totalClaims: coverageWithIssues.totalClaims,
    coveredClaims: coverageWithIssues.coveredClaims,
    ratio: coverageWithIssues.ratio,
    unverified: coverageWithIssues.unverified,
    invalidInsightSources: coverageWithIssues.invalidInsightSources,
  };
  const checklist: PrdChecklistResult = {
    items: checklistWithIssues.items,
    passedCount: checklistWithIssues.passedCount,
    totalCount: checklistWithIssues.totalCount,
  };

  return ReportValidationResultSchema.parse({
    passed,
    hasReviewData,
    issues,
    coverage,
    checklist,
    gaps,
  });
}
