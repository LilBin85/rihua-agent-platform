import type { AssistantMessage, Message, Tool } from '@earendil-works/pi-ai';
import { z } from 'zod';
import { Blackboard, systemClock } from '../../src/core/blackboard.js';
import { Ledger } from '../../src/core/ledger.js';
import { GLOBAL_BUDGET } from '../../src/core/constants.js';
import { NODE_BUDGETS, RIHUA_LAYOUT } from '../../src/pipelines/rihua/constants.js';
import type { LlmProvider } from '../../src/core/types.js';
import { InsightsSchema, PrdSchema, type Feature, type Review, type TaskState } from '../../src/pipelines/rihua/types.js';
import { INSIGHTS_FILE } from '../../src/pipelines/rihua/constants.js';
import { listReviews } from '../../src/mcp/rihua-data/data-source.js';
import { EVAL_CONFIG, EVALS_TASKS_ROOT, evalTaskId } from './harness.js';

/**
 * A 档（架构 §10 对照基线）：一个强模型 agent 自主完成采集到 PRD，无编排骨架。
 * 工具只有 list_reviews 与 deliver_report 两个；deliver_report 即交付动作。
 * 产物落 tasks/evals/<taskId>/（与 B/C 同一目录契约），ledger 记录每次调用（R-BUD-01）。
 */

const A_MAX_ROUNDS = 15;

const DeliverableSchema = z.object({
  summary: z.string().min(1),
  insights: InsightsSchema.shape.insights,
  prd: PrdSchema,
});
type ADeliverable = z.infer<typeof DeliverableSchema>;

const LIST_REVIEWS_TOOL: Tool = {
  name: 'list_reviews',
  description: '按品类分页读取评论数据集，只读。返回 items 与 total；每条含 sourceId。',
  parameters: {
    type: 'object',
    properties: {
      category: { type: 'string', description: '品类，如「洗衣凝珠」' },
      limit: { type: 'number', description: '每页条数，默认 50，最大 200' },
      offset: { type: 'number', description: '分页偏移，默认 0' },
    },
    required: ['category'],
  },
};

const DELIVER_REPORT_TOOL: Tool = {
  name: 'deliver_report',
  description:
    '提交最终调研交付物（只能调用一次，调用后任务结束）：summary 摘要、insights 洞察数组（每条含 statement 与支撑它的 sourceIds）、prd 完整 PRD 结构。字段约束见 parameters 里的 JSON Schema，必须逐字段满足。',
  parameters: z.toJSONSchema(DeliverableSchema),
};

const A_SYSTEM_PROMPT = [
  '你是一名独立产品调研分析师，需要自主完成一次产品调研并交付成果。',
  `调研命题：${EVAL_CONFIG.topic}。品类：${EVAL_CONFIG.category}；目标材料条数：${EVAL_CONFIG.targetReviewCount}。`,
  '流程要求：',
  '1. 用 list_reviews 分页读取评论，优先覆盖差评（rating ≤ 2）与中评；',
  '2. 材料足够后，提炼洞察：每条洞察的 sourceIds 必须来自真实读到的评论 sourceId；',
  '3. 完成后调用 deliver_report 一次性提交 summary、insights（含 sourceIds）与 prd；',
  '4. prd 需含：背景、目标、非目标、需求清单（3-6 条，P0 ≤2，每条有验收标准与来源洞察 id）、风险（含合规）、指标、原型要点；全部内容精简，洞察 ≤6 条且每条 ≤100 字。',
].join('\n');

const ListArgsSchema = z.object({
  category: z.string().min(1),
  limit: z.number().int().min(1).max(200).default(50),
  offset: z.number().int().min(0).default(0),
});

interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

function toolCallsOf(message: AssistantMessage): ToolCall[] {
  return message.content.flatMap((block) =>
    block.type === 'toolCall' ? [{ id: block.id, name: block.name, arguments: block.arguments as Record<string, unknown> }] : [],
  );
}

/** dry-run 的确定性交付物：从已读评论构造，不调 provider，零成本（只验证 harness 管线）。 */
function dryRunDeliverable(reviews: readonly Review[]): ADeliverable {
  const ids = reviews.slice(0, 5).map((r) => r.sourceId);
  const feature = (n: number, name: string, insightId: string): Feature => ({
    id: `F-${n}`,
    name,
    description: `[dry-run] ${name}`,
    priority: n === 1 ? 'P0' : 'P1',
    userStory: `作为用户，我希望 ${name}`,
    acceptanceCriteria: [`Given 交付物，When 验收，Then ${name}可被测量`],
    insightIds: [insightId],
  });
  return {
    summary: '[dry-run] A 档确定性交付物，不代表真实模型结论。',
    insights: [
      { id: 'I-1', kind: 'negative_attribution', statement: '[dry-run] 冷水溶解与胶残留是最高频差评归因。', sourceIds: ids.slice(0, 2) },
      { id: 'I-2', kind: 'priority', statement: '[dry-run] 单次成本与囤货结块影响复购决策。', sourceIds: ids.slice(2, 4) },
      { id: 'I-3', kind: 'opportunity', statement: '[dry-run] 儿童误食风险是安全类首要顾虑。', sourceIds: ids.slice(4, 5) },
    ],
    prd: {
      title: `[dry-run] ${EVAL_CONFIG.topic}`,
      background: '[dry-run] A 档 dry-run 交付物。',
      goals: ['验证三档评测 harness 管线'],
      nonGoals: ['不追求内容质量'],
      features: [
        feature(1, '低温速溶膜配方', 'I-1'),
        feature(2, '成本透明定价页', 'I-2'),
        feature(3, '儿童安全锁包装', 'I-3'),
      ],
      risks: ['合规风险：功效宣称需广告法审核'],
      metrics: ['差评率', '复购率'],
      prototypeBrief: ['dry-run 原型要点'],
    },
  };
}

function renderInsightsMarkdown(topic: string, deliverable: ADeliverable, gaps: readonly string[]): string {
  const lines = [`# 洞察报告：${topic}`, '', `> 状态：A 档单 agent ｜ 洞察 ${deliverable.insights.length} 条`, '', '## 摘要', '', deliverable.summary, ''];
  for (const insight of deliverable.insights) {
    lines.push(`- **${insight.id}** ${insight.statement} —— 引用：${insight.sourceIds.join('、')}`);
  }
  lines.push('');
  if (gaps.length > 0) lines.push('## 缺口清单', '', ...gaps.map((g) => `- ${g}`), '');
  return lines.join('\n');
}

function renderPrdMarkdown(deliverable: ADeliverable): string {
  const prd = deliverable.prd;
  return [
    `# ${prd.title}`,
    '',
    '## 一、背景',
    '',
    prd.background,
    '',
    '## 二、目标',
    '',
    ...prd.goals.map((g) => `- ${g}`),
    '',
    '## 三、非目标',
    '',
    ...prd.nonGoals.map((g) => `- ${g}`),
    '',
    '## 四、需求清单',
    '',
    ...prd.features.map((f) => `- ${f.id} ${f.name}（${f.priority}）：${f.description}`),
    '',
    '## 五、风险与合规',
    '',
    ...prd.risks.map((r) => `- ${r}`),
    '',
    '## 六、指标',
    '',
    ...prd.metrics.map((m) => `- ${m}`),
    '',
    '## 七、原型要点',
    '',
    ...prd.prototypeBrief.map((p) => `- ${p}`),
    '',
  ].join('\n');
}

export async function runTierA(provider: LlmProvider, dryRun: boolean): Promise<TaskState> {
  const clock = systemClock;
  const blackboard = Blackboard.open(EVALS_TASKS_ROOT, evalTaskId('A'), RIHUA_LAYOUT, clock);
  // A 档是 15 轮单 agent loop，不能套 analyst 的「单次调用+重试」档；
  // 用全局预算档做 A 档的 agent loop 上限（复用既有常量，不自造数字，R-TYP-04）
  const agentBudgets = { ...NODE_BUDGETS, analyst: GLOBAL_BUDGET };
  const ledger = new Ledger(blackboard, clock, agentBudgets);
  const gaps: string[] = [];
  const reviews: Review[] = [];

  const startedMs = clock.now();
  let deliverable: ADeliverable | null = null;

  if (dryRun) {
    // 确定性冒烟：直接从数据集构造交付物，不经 provider（只验证 harness 管线）
    const page = listReviews({ category: EVAL_CONFIG.category, limit: 50, offset: 0 });
    reviews.push(...page.items);
    deliverable = dryRunDeliverable(reviews);
  } else {
    const messages: Message[] = [
      { role: 'user', content: `请开始调研并交付。命题：${EVAL_CONFIG.topic}`, timestamp: clock.now() },
    ];
    const tools = [LIST_REVIEWS_TOOL, DELIVER_REPORT_TOOL];

    for (let round = 1; round <= A_MAX_ROUNDS && deliverable === null; round += 1) {
      const reservation = ledger.reserve({
        node: 'analyst',
        type: 'llm',
        name: `agent-a.turn.${round}`,
        tokens: 0,
        costCNY: 0,
        startedMs: clock.now(),
      });
      let completion;
      try {
        completion = await provider.chat({ tier: 'strong', system: A_SYSTEM_PROMPT, messages, tools, node: 'analyst' });
      } catch (error) {
        ledger.rollback(reservation);
        throw error;
      }
      ledger.commit(reservation, {
        tokens: completion.tokens,
        costCNY: completion.costCNY,
        cacheRead: completion.message.usage.cacheRead,
        inputTokens: completion.message.usage.input,
        outputTokens: completion.message.usage.output,
      });
      messages.push(completion.message);

      for (const call of toolCallsOf(completion.message)) {
        const toolReservation = ledger.reserve({ node: 'analyst', type: 'tool', name: call.name, tokens: 0, costCNY: 0 });
        ledger.commit(toolReservation);
        if (call.name === 'list_reviews') {
          const parsed = ListArgsSchema.safeParse(call.arguments);
          if (!parsed.success) {
            gaps.push(`list_reviews 参数不合法（round ${round}）`);
            continue;
          }
          const page = listReviews(parsed.data);
          // 增量 + 截断回传：只给新条目、文本截 80 字，避免 loop 上下文线性膨胀（全量回传实测单档烧 30 万 tokens）
          const seen = new Set(reviews.map((r) => r.sourceId));
          const fresh = page.items
            .filter((r) => !seen.has(r.sourceId))
            .map((r) => ({ sourceId: r.sourceId, rating: r.rating, text: r.text.slice(0, 80) }));
          reviews.push(...page.items);
          messages.push({
            role: 'toolResult',
            toolCallId: call.id,
            toolName: call.name,
            content: [{ type: 'text', text: JSON.stringify({ total: page.total, newItems: fresh }) }],
            isError: false,
            timestamp: clock.now(),
          });
        } else if (call.name === 'deliver_report') {
          const parsed = DeliverableSchema.safeParse(call.arguments);
          if (!parsed.success) {
            gaps.push(`deliver_report 未通过校验（round ${round}）：${parsed.error.message}`);
            continue;
          }
          deliverable = parsed.data;
        } else {
          gaps.push(`未知工具 ${call.name}（round ${round}）`);
        }
      }
    }
    if (deliverable === null) gaps.push(`A 档 ${A_MAX_ROUNDS} 轮内未提交 deliver_report`);
  }

  if (deliverable !== null) {
    blackboard.writeJsonl('scout', 'reviews.jsonl', reviews);
    blackboard.writeFile('analyst', INSIGHTS_FILE, renderInsightsMarkdown(EVAL_CONFIG.topic, deliverable, gaps));
    blackboard.writeFile('designer', 'prd.md', renderPrdMarkdown(deliverable));
    blackboard.writeJson('designer', 'features.json', { features: deliverable.prd.features });
  }

  const state: TaskState = {
    taskId: evalTaskId('A'),
    state: deliverable === null ? 'FAILED' : 'DONE',
    startedAt: new Date(startedMs).toISOString(),
    updatedAt: new Date(clock.now()).toISOString(),
    checkpoints: {},
    ...(gaps.length > 0 ? { gaps } : {}),
  };
  blackboard.saveState(state);
  return state;
}
