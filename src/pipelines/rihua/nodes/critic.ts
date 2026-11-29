import {
  CITATION_COVERAGE_THRESHOLD,
  CRITIC_SCORE_THRESHOLD,
  DESIGN_FEATURES_FILE,
  INSIGHTS_FILE,
  REVIEWS_FILE,
  nodeOutputFile,
} from '../constants.js';
import { computeCitationCoverage } from '../citations.js';
import type { Blackboard } from '../../../core/blackboard.js';
import { runLlmNode } from '../../../core/llm-node.js';
import type { LlmProvider, ModelTier } from '../models.js';
import { applySkills, type CustomSkillInjection } from '../skills.js';
import type { NodeContext, NodeDefinition } from '../state-machine.js';
import {
  CriticOutputSchema,
  CriticReviewSchema,
  FeaturesFileSchema,
  ReviewSchema,
  type CitationCoverage,
  type CriticOutput,
  type CriticReview,
  type Feature,
  type NodeOutput,
} from '../types.js';

/**
 * Critic（架构 §5.2 / §4.3）：单次强模型调用给评分与结构化 issues；
 * 三个返工触发条件（评分 < 3.5、覆盖率 < 80%、存在 P0）全部由代码判定（R-NOD-07）。
 *
 * 输入：prd.md + features.json + 代码算出的引用覆盖率。
 * 输出：review/review-r{n}.md（评分、结论、覆盖率、P0/P1/P2 问题、修订意见、rubric 固定项）。
 * 只读 design/ 与 analysis/，只写 review/（单写者）。
 */

const CRITIC_TIER: ModelTier = 'strong';

/** rubric 固定项：广告法合规检查不可跳过（R-DAT-05），具体判断依据由注入的 skill 提供。 */
const CRITIC_RUBRIC = [
  '评审 rubric（固定项，逐项检查）：',
  '1. 需求可追溯：每条需求是否有洞察/数据支撑；',
  '2. 验收标准可测：是否存在"体验更好"这类不可测表述；',
  '3. 结构完整：背景/目标/非目标/需求/风险/指标是否齐备；',
  '4. 广告法合规：绝对化用语、未标注来源的功效数字、医疗暗示、安全警示缺失（依据注入的 ad-law-compliance skill）；',
  '5. 数据一致性：PRD 中的数字是否与输入一致，不得出现输入之外的数据。',
].join('\n');

const CRITIC_SYSTEM_PROMPT = [
  '你是产品调研流水线里的评审节点（Critic）。',
  '输入是一份 PRD、它的需求清单，以及代码算出的引用覆盖率。',
  '你的职责：给出 0-5 分评分、结构化问题清单（severity=P0/P1/P2、location、suggestion）与总结。',
  '约束：',
  '- 问题必须可定位（指到具体章节或需求 id），建议必须可执行；',
  '- 不得改写 PRD，不得输出 PRD 之外的数据；',
  '- 引用覆盖率由代码给出，不要自行估算或复述数字；',
  '- rubric 固定项必须逐项检查，尤其是广告法合规。',
].join('\n');

/** 模型输出契约：评分低于阈值时必须给出问题；评分不允许为 null（null 只用于降级）。 */
function buildReviewSchema() {
  return CriticReviewSchema.superRefine((value, ctx) => {
    if (value.score === null) {
      ctx.addIssue({ code: 'custom', message: 'score 不能为空' });
      return;
    }
    if (value.score < CRITIC_SCORE_THRESHOLD && value.issues.length === 0) {
      ctx.addIssue({ code: 'custom', message: '评分低于阈值时必须给出至少 1 条问题' });
    }
  });
}

/** 架构 §4.3：三个返工触发条件全部由代码判定。 */
export function computeVerdict(review: CriticReview, coverage: CitationCoverage): 'pass' | 'rework' {
  if (review.score === null) return 'rework';
  if (review.score < CRITIC_SCORE_THRESHOLD) return 'rework';
  if (coverage.ratio < CITATION_COVERAGE_THRESHOLD) return 'rework';
  if (review.issues.some((issue) => issue.severity === 'P0')) return 'rework';
  return 'pass';
}

function buildPrompt(
  prdMarkdown: string,
  features: readonly Feature[],
  coverage: CitationCoverage,
): string {
  const coverageText = `引用覆盖率（代码计算）：${coverage.coveredClaims}/${coverage.totalClaims} = ${(coverage.ratio * 100).toFixed(1)}%；阈值 ${(CITATION_COVERAGE_THRESHOLD * 100).toFixed(0)}%`;
  const featureText = features
    .map(
      (feature) =>
        `- ${feature.id} ${feature.name}（${feature.priority}）验收标准 ${feature.acceptanceCriteria.length} 条；来源洞察 ${feature.insightIds.join('、') || '无'}`,
    )
    .join('\n');

  return [
    '待评审 PRD（design/prd.md 原文）：',
    prdMarkdown,
    '',
    '需求清单摘要（features.json）：',
    featureText || '（无需求）',
    '',
    coverageText,
    '',
    CRITIC_RUBRIC,
    '',
    `请按 rubric 评分（0-5，阈值 ${CRITIC_SCORE_THRESHOLD}）并给出结构化问题。`,
  ].join('\n');
}

function degradedReview(reason: string): CriticReview {
  return {
    score: null,
    summary: `评审未产出合法结果：${reason}`,
    issues: [
      {
        severity: 'P0',
        location: 'review',
        suggestion: '重跑 Critic；若连续失败需人工介入',
      },
    ],
  };
}

function renderReview(
  round: number,
  review: CriticReview,
  coverage: CitationCoverage,
  verdict: 'pass' | 'rework',
  status: 'ok' | 'degraded',
  gaps: readonly string[],
): string {
  const lines: string[] = [
    `# 评审报告（r${round}）`,
    '',
    `> 结论：${verdict} ｜ 评分：${review.score === null ? '未产出' : `${review.score}/5`} ｜ 引用覆盖率：${(coverage.ratio * 100).toFixed(1)}%（${coverage.coveredClaims}/${coverage.totalClaims}） ｜ 状态：${status}`,
    '',
    '## 一、总结',
    '',
    review.summary,
    '',
    '## 二、引用覆盖率（代码计算，模型不参与）',
    '',
    `- 覆盖率：${(coverage.ratio * 100).toFixed(1)}%（阈值 ${(CITATION_COVERAGE_THRESHOLD * 100).toFixed(0)}%）`,
    `- 已溯源需求：${coverage.coveredClaims} / ${coverage.totalClaims}`,
    '',
  ];

  if (coverage.unverified.length > 0) {
    lines.push('### 未经数据验证的表述', '');
    for (const claim of coverage.unverified) {
      lines.push(`- \`${claim.location}\` ${claim.statement} 【未经数据验证】`);
    }
    lines.push('');
  }

  lines.push('## 三、问题清单', '');
  if (review.issues.length === 0) {
    lines.push('（无）', '');
  }
  for (const severity of ['P0', 'P1', 'P2'] as const) {
    const items = review.issues.filter((issue) => issue.severity === severity);
    if (items.length === 0) continue;
    lines.push(`### ${severity}`, '');
    for (const issue of items) {
      lines.push(`- 位置：${issue.location} ｜ 修订建议：${issue.suggestion}`);
    }
    lines.push('');
  }

  lines.push('## 四、rubric 固定项', '', '已逐项检查（依据注入的 ad-law-compliance skill）：', '');
  lines.push(
    '- 需求可追溯 / 验收标准可测 / 结构完整 / 广告法合规 / 数据一致性',
    '',
  );

  if (gaps.length > 0) {
    lines.push('## 缺口清单', '');
    for (const gap of gaps) lines.push(`- ${gap}`);
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * features.json 的读取：缺失 / 非法 JSON / schema 不合规一律降级为 0 条需求 + 原因（R-ERR-04）。
 * 与「文件缺失」同口径：Critic 只是评审节点，产物坏了不该把整条任务打成 FAILED。
 */
function loadFeaturesFile(blackboard: Blackboard): {
  features: Feature[];
  issue: string | null;
} {
  const file = `design/${DESIGN_FEATURES_FILE}`;
  const text = blackboard.readFile('designer', DESIGN_FEATURES_FILE);
  if (text === null) return { features: [], issue: `${file} 缺失` };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { features: [], issue: `${file} 不是合法 JSON（${reason}）` };
  }
  const parsed = FeaturesFileSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    return { features: [], issue: `${file} 校验失败（${detail}）` };
  }
  return { features: parsed.data.features, issue: null };
}

export interface CriticNodeOptions {
  provider: LlmProvider;
  customSkills?: readonly CustomSkillInjection[];
}

export function createCriticNode(options: CriticNodeOptions): NodeDefinition {
  const system = applySkills('critic', CRITIC_SYSTEM_PROMPT, undefined, options.customSkills);

  return {
    name: 'critic',
    dataSchema: CriticOutputSchema,
    async run(ctx: NodeContext): Promise<NodeOutput<CriticOutput>> {
      const gaps: string[] = [];

      const prdMarkdown = ctx.blackboard.readFile('designer', nodeOutputFile('designer', ctx.round));
      const { features, issue: featuresIssue } = loadFeaturesFile(ctx.blackboard);
      if (prdMarkdown === null) gaps.push('design/prd.md 缺失：评审只能基于空 PRD 进行');
      if (featuresIssue !== null) gaps.push(`${featuresIssue}：引用覆盖率按 0 条需求计算`);
      const insightsMarkdown = ctx.blackboard.readFile('analyst', INSIGHTS_FILE) ?? '';
      const reviewSourceIds = new Set(
        ctx.blackboard
          .readJsonl<unknown>('scout', REVIEWS_FILE)
          .flatMap((row) => {
            const parsed = ReviewSchema.safeParse(row);
            return parsed.success ? [parsed.data.sourceId] : [];
          }),
      );

      const coverage = computeCitationCoverage({ features, insightsMarkdown, reviewSourceIds });

      let review: CriticReview;
      let status: 'ok' | 'degraded';

      const output = await runLlmNode({
        node: 'critic',
        provider: options.provider,
        ledger: ctx.ledger,
        clock: ctx.clock,
        tier: CRITIC_TIER,
        system,
        prompt: buildPrompt(prdMarkdown ?? '', features, coverage),
        schema: buildReviewSchema(),
      });

      if (output.status === 'failed' || output.data === undefined) {
        gaps.push(...(output.gaps ?? []), 'Critic 未产出合法评审：降级为 P0 待重跑');
        review = degradedReview('模型三次输出未通过契约校验');
        status = 'degraded';
      } else {
        review = output.data;
        // 预算降级也必须在节点状态上可见（R-BUD-05）
        status = output.status === 'degraded' ? 'degraded' : 'ok';
        if (output.gaps !== undefined) gaps.push(...output.gaps);
      }
      const usage = output.usage;

      const verdict = computeVerdict(review, coverage);
      ctx.blackboard.writeFile(
        'critic',
        nodeOutputFile('critic', ctx.round),
        renderReview(ctx.round, review, coverage, verdict, status, gaps),
      );

      const data: CriticOutput = { review, coverage, verdict };
      return {
        node: 'critic',
        status,
        data,
        usage,
        ...(gaps.length > 0 ? { gaps } : {}),
      };
    },
  };
}
