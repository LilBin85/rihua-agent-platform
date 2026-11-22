import {
  DESIGN_FEATURES_FILE,
  DESIGN_PROTOTYPE_FILE,
  FIRST_ROUND,
  INSIGHTS_FILE,
  PLAN_FILE,
  nodeOutputFile,
} from '../constants.js';
import { runLlmNode } from '../../../core/llm-node.js';
import type { LlmProvider, ModelTier } from '../models.js';
import { applySkills, type CustomSkillInjection } from '../skills.js';
import type { NodeContext, NodeDefinition } from '../state-machine.js';
import {
  PrdSchema,
  ResearchPlanSchema,
  type NodeOutput,
  type Prd,
  type ResearchPlan,
  type ReviewIssue,
} from '../types.js';

/**
 * Designer（架构 §5.2）：输入 insights.md + prd-writing-standard / ad-law-compliance skill，
 * 一次强模型调用产出 PRD 结构化数据，再由代码渲染三件产物：
 *   - design/prd.md（第 n 轮：prd-r{n}.md）
 *   - design/features.json
 *   - design/prototype-brief.md
 *
 * 为什么"模型出 JSON、代码渲染 Markdown"：prd.md 与 features.json 必须互相引用
 * （不许两份产物互不相干），同源渲染是结构上的保证；引用覆盖率（M2-5）也要从
 * features[].insightIds 取数，Markdown 不适合做数据源。
 */

const DESIGNER_TIER: ModelTier = 'strong';

const DESIGNER_SYSTEM_PROMPT = [
  '你是产品调研流水线里的产品方案节点（Designer）。',
  '输入是上游洞察报告（机会点 / 差评归因 / 需求优先级），输出一份可直接评审的 PRD。',
  '约束：',
  '- 需求必须可追溯到洞察：每条需求的 insightIds 只能引用输入里出现过的洞察 id；',
  '- 用户故事必须写明人群与收益，人群来自输入，不得凭空设定；',
  '- 验收标准必须可测（Given/When/Then 或等价形式）；',
  '- 不得输出输入之外的数据或功效数字；合规判断依据见下方注入的 skill。',
].join('\n');

/** 一次调用的输出契约：降级路径允许空 features，模型路径要求至少 1 条需求。 */
function buildPrdSchema() {
  return PrdSchema.superRefine((value, ctx) => {
    if (value.features.length === 0) {
      ctx.addIssue({ code: 'custom', message: '至少给出 1 条需求（features 不能为空）' });
    }
  });
}

function buildPrompt(
  topic: string,
  plan: ResearchPlan,
  insightsMarkdown: string,
  issues: readonly ReviewIssue[],
): string {
  return [
    `调研命题：${topic}`,
    `品类：${plan.scope.category}；区域：${plan.scope.region}；目标人群：${plan.scope.audience}`,
    '上游洞察报告（analysis/insights.md 原文）：',
    insightsMarkdown,
    '请据此产出 PRD：背景、目标、非目标、需求清单、风险与合规、指标、原型要点。',
    '需求控制在 3-6 条，P0 不超过 2 条；每条需求的 insightIds 引用上面的洞察 id。',
    '输出长度硬约束：每条需求的 description/userStory ≤80 字、验收标准每条 ≤50 字且 ≤2 条；background/goals/nonGoals/risks/metrics/prototypeBrief 各项精简，整体不要长篇展开。',
    ...(issues.length === 0
      ? []
      : [
          '',
          '本轮是返工（上一轮评审未通过）。必须逐条修复以下结构化问题，并在需求与验收标准中体现：',
          ...issues.map((issue) => `- [${issue.severity}] ${issue.location} → ${issue.suggestion}`),
        ]),
  ].join('\n');
}

/** 数据缺口 / 模型失败时的降级 PRD：不编造需求，只记录缺口与待验证事项。 */
function degradedPrd(topic: string): Prd {
  return {
    title: `${topic}：产品方案（数据缺口版）`,
    background: '上游未产出可用洞察，本版 PRD 只记录数据缺口与待验证事项，不提供无数据支撑的需求。',
    goals: ['补齐评论数据与洞察后重做本 PRD'],
    nonGoals: ['本期不定义具体功能范围', '不做无数据支撑的卖点与功效宣称'],
    features: [],
    risks: ['缺少数据支撑：任何功能判断都未经验证', '功效类表述无法通过合规审核'],
    metrics: ['待数据补齐后定义'],
    prototypeBrief: ['数据缺口，暂不产出原型稿'],
  };
}

function renderPrd(
  prd: Prd,
  round: number,
  status: 'ok' | 'degraded',
  gaps: readonly string[],
): string {
  const lines: string[] = [
    `# ${prd.title}`,
    '',
    `> 状态：${status} ｜ 轮次：r${round} ｜ 输入：analysis/insights.md ｜ 产物：prd.md + ${DESIGN_FEATURES_FILE} + ${DESIGN_PROTOTYPE_FILE}`,
    '',
    '## 一、背景与机会',
    '',
    prd.background,
    '',
    '## 二、目标',
    '',
    ...prd.goals.map((goal) => `- ${goal}`),
    '',
    '## 三、非目标',
    '',
    ...prd.nonGoals.map((item) => `- ${item}`),
    '',
    '## 四、需求清单',
    '',
  ];

  if (prd.features.length === 0) {
    lines.push('（无：数据缺口，未定义需求）', '');
  }

  for (const feature of prd.features) {
    lines.push(`### ${feature.id} ${feature.name}（${feature.priority}）`, '');
    lines.push(`- 描述：${feature.description}`);
    lines.push(`- 用户故事：${feature.userStory}`);
    lines.push('- 验收标准：');
    for (const criterion of feature.acceptanceCriteria) lines.push(`  - ${criterion}`);
    const sources = feature.insightIds.length === 0 ? '（无引用）' : feature.insightIds.join('、');
    lines.push(`- 来源洞察：${sources}`, '');
  }

  lines.push('## 五、风险与合规', '', ...prd.risks.map((risk) => `- ${risk}`), '');
  lines.push('## 六、指标', '', ...prd.metrics.map((metric) => `- ${metric}`), '');
  lines.push('## 七、原型要点', '', ...prd.prototypeBrief.map((item) => `- ${item}`), '');

  if (gaps.length > 0) {
    lines.push('## 缺口清单', '');
    for (const gap of gaps) lines.push(`- ${gap}`);
    lines.push('');
  }

  return lines.join('\n');
}

function renderPrototypeBrief(prd: Prd, round: number): string {
  const lines: string[] = [
    `# 原型说明：${prd.title}`,
    '',
    `> 轮次：r${round} ｜ 需求来源：prd.md 的 ${prd.features.length} 条需求`,
    '',
    '## 原型范围',
    '',
    ...prd.prototypeBrief.map((item) => `- ${item}`),
    '',
    '## 需求到页面的映射',
    '',
  ];

  if (prd.features.length === 0) {
    lines.push('（无：数据缺口，暂不定义页面）');
  }
  for (const feature of prd.features) {
    lines.push(`- ${feature.id} ${feature.name}（${feature.priority}）：详情页 / 商详卖点区`);
  }
  lines.push('');
  return lines.join('\n');
}

export interface DesignerNodeOptions {
  provider: LlmProvider;
  customSkills?: readonly CustomSkillInjection[];
}

export function createDesignerNode(options: DesignerNodeOptions): NodeDefinition {
  // 判断依据在装配期解析（架构 §7）
  const system = applySkills('designer', DESIGNER_SYSTEM_PROMPT, undefined, options.customSkills);

  return {
    name: 'designer',
    dataSchema: PrdSchema,
    async run(ctx: NodeContext): Promise<NodeOutput<Prd>> {
      const startedMs = ctx.clock.now();
      const plan = ResearchPlanSchema.parse(ctx.blackboard.readJsonOf('plan', PLAN_FILE));
      const insightsMarkdown = ctx.blackboard.readFile('analyst', INSIGHTS_FILE);

      const gaps: string[] = [];
      // 返工轮次：上一轮评审的结构化 issues 由状态机经 state 注入（M2-6）
      const issues = ctx.round > FIRST_ROUND ? (ctx.state?.issues ?? []) : [];
      let prd: Prd;
      let status: 'ok' | 'degraded';
      let usage = ctx.ledger.usageOf('designer', ctx.clock.now() - startedMs);

      if (insightsMarkdown === null) {
        gaps.push('analysis/insights.md 缺失：Designer 未调用模型，只产出数据缺口版 PRD');
        prd = degradedPrd(ctx.topic);
        status = 'degraded';
      } else {
        const output = await runLlmNode({
          node: 'designer',
          provider: options.provider,
          ledger: ctx.ledger,
          clock: ctx.clock,
          tier: DESIGNER_TIER,
          system,
          prompt: buildPrompt(ctx.topic, plan, insightsMarkdown, issues),
          schema: buildPrdSchema(),
        });

        if (output.status === 'failed' || output.data === undefined) {
          gaps.push(...(output.gaps ?? []), 'Designer 未拿到合法 PRD：降级为数据缺口版，供 Critic 判级');
          prd = degradedPrd(ctx.topic);
          status = 'degraded';
        } else {
          prd = output.data;
          // 预算降级也必须在节点状态上可见（R-BUD-05）
          status = output.status === 'degraded' ? 'degraded' : 'ok';
          if (output.gaps !== undefined) gaps.push(...output.gaps);
        }
        usage = output.usage;
      }

      // 三件产物一次落盘：prd 按轮次命名，features/prototype 每轮覆盖（架构 §8.1）
      ctx.blackboard.writeFile('designer', nodeOutputFile('designer', ctx.round), renderPrd(prd, ctx.round, status, gaps));
      ctx.blackboard.writeJson('designer', DESIGN_FEATURES_FILE, { features: prd.features });
      ctx.blackboard.writeFile('designer', DESIGN_PROTOTYPE_FILE, renderPrototypeBrief(prd, ctx.round));

      return {
        node: 'designer',
        status,
        data: prd,
        usage,
        ...(gaps.length > 0 ? { gaps } : {}),
      };
    },
  };
}
