import { z } from 'zod';
import type { AssistantMessage, Message, Tool, ToolCall } from '@earendil-works/pi-ai';
import { PLAN_FILE, REVIEWS_FILE } from '../constants.js';
import { TOOL_TIMEOUT_MS } from '../constants.js';
import { compactMessages } from '../../../core/context-budget.js';
import { type ScoutProvider, type ModelTier } from '../models.js';
import { callToolWithTimeout } from '../../../core/retry.js';
import { applySkills, type CustomSkillInjection } from '../skills.js';
import type { NodeContext, NodeDefinition } from '../state-machine.js';
import {
  ResearchPlanSchema,
  ReviewSchema,
  type NodeOutput,
  type Review,
} from '../types.js';

/**
 * Scout：唯一的 Agent 节点（架构 §5.1）。
 *
 * 四道闸里本包实现两道（任务包要求「至少 2 道」）：
 *   1. agent loop 轮次上限 15 轮
 *   2. 边际收益归零：连续 3 轮去重后新增 < 5%
 * 触发时不硬杀，而是把「汇总收尾」信号发给模型，给它一个收尾回合（R-NOD-02）。
 * 另外两道（返工上限、全局 wallclock）分别属 M2 与状态机的 wallclock 守卫。
 */

/** 闸门参数集中一处（R-TYP-04 / R-NOD-06）。 */
export const SCOUT_MAX_ROUNDS = 15;
/** 触发闸门后额外给模型的收尾回合数：不硬杀，让它汇总（R-NOD-02）。 */
export const SCOUT_CLOSING_GRACE_TURNS = 1;
export const SCOUT_MARGINAL_GAIN_THRESHOLD = 0.05;
export const SCOUT_MARGINAL_GAIN_STREAK = 3;
export const SCOUT_DEFAULT_PAGE_SIZE = 20;
/** 本阶段 Scout 固定用 cheap 档（采集是长上下文机械任务，架构 §2）。 */
const SCOUT_TIER: ModelTier = 'cheap';

/** Scout 可用的数据源（注入，节点内不碰 fs/env/fetch，R-NOD-04）。 */
export interface ScoutExternalToolResult {
  text: string;
  isError: boolean;
}

export interface ScoutToolset {
  listReviews(input: {
    category: string;
    platform?: string;
    limit: number;
    offset: number;
  }): { items: Review[]; total: number } | Promise<{ items: Review[]; total: number }>;
  externalTools?: Tool[];
  initialGaps?: string[];
  callExternalTool?(name: string, args: unknown): Promise<ScoutExternalToolResult>;
}

const ListReviewsArgsSchema = z.object({
  category: z.string().min(1),
  platform: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(200).default(SCOUT_DEFAULT_PAGE_SIZE),
  offset: z.number().int().min(0).default(0),
});

const SaveBatchArgsSchema = z.object({
  sourceIds: z.array(z.string().min(1)).min(1),
});

export const SCOUT_TOOLS: Tool[] = [
  {
    name: 'list_reviews',
    description:
      '按品类（可选平台）分页读取评论数据集，只读。返回 items 与 total；每条含 sourceId。',
    parameters: {
      type: 'object',
      properties: {
        category: { type: 'string', description: '品类，如「洗衣凝珠」' },
        platform: { type: 'string', description: '平台，如 jd / tmall；缺省返回全部' },
        limit: { type: 'number', description: '每页条数，默认 20，最大 200' },
        offset: { type: 'number', description: '分页偏移，默认 0' },
      },
      required: ['category'],
    },
  },
  {
    name: 'save_batch',
    description:
      '把选定评论按 sourceId 去重后保存到任务的 raw/reviews.jsonl，是本次采集唯一的落库入口。',
    parameters: {
      type: 'object',
      properties: {
        sourceIds: { type: 'array', items: { type: 'string' }, description: '要保存的评论 sourceId 列表' },
      },
      required: ['sourceIds'],
    },
  },
];

function scoutSystemPrompt(externalTools: readonly Tool[]): string {
  return [
    '你是产品调研流水线里的采集 agent（Scout）。',
    '目标：按 plan 的品类与目标条数，用 list_reviews 分页读取评论，用 save_batch 把有价值的评论落库。',
    '规则：',
    '1. 只使用 list_reviews、save_batch 和以下明确标注的只读外部工具，不要臆造数据。',
    '2. 优先覆盖差评（rating ≤ 2）与中评，它们是后续归因的主要材料。',
    '3. 每次 save_batch 只提交本轮新增的 sourceId，避免重复。',
    '4. 达到目标条数或认为已无新信息时，直接停止调用工具并简述你采集到了什么。',
    ...(externalTools.length === 0 ? [] : ['', '可用的只读 MCP 工具：', ...externalTools.map((tool) => `- ${tool.name}: ${tool.description ?? ''}`)]),
  ].join('\n');
}

function toolCallsOf(message: AssistantMessage): ToolCall[] {
  return message.content.filter((block): block is ToolCall => block.type === 'toolCall');
}

interface ToolOutcome {
  text: string;
  isError: boolean;
  /** 本轮因本次调用而新增入库的条数（用于边际收益计算）。 */
  newSaved: number;
  /** 一行摘要（架构 §8.4）：上下文压缩时替换旧 toolResult 全文用。 */
  summary: string;
}

async function executeListReviews(
  toolset: ScoutToolset,
  args: unknown,
  seen: Map<string, Review>,
  gaps: string[],
): Promise<ToolOutcome> {
  const parsed = ListReviewsArgsSchema.safeParse(args);
  if (!parsed.success) {
    return { text: `参数不合法：${parsed.error.message}`, isError: true, newSaved: 0, summary: 'list_reviews 参数不合法' };
  }

  // 架构 §9.4：单次工具调用超时 10s → 重试 1 次 → 仍失败则标记该源不可用并记 gap
  let page: { items: Review[]; total: number };
  try {
    page = await callToolWithTimeout(() => Promise.resolve(toolset.listReviews(parsed.data)));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    gaps.push(
      `工具 list_reviews 失败（超时阈值 ${TOOL_TIMEOUT_MS}ms，已重试 1 次）：${message}；该数据源标记不可用`,
    );
    return {
      text: `工具调用失败：${message}。请不要再调用 list_reviews，直接汇总已有数据。`,
      isError: true,
      newSaved: 0,
      summary: 'list_reviews 调用失败，该数据源标记不可用',
    };
  }
  if (page.items.length === 0) {
    return {
      text: `无匹配评论（category=${parsed.data.category}）。可尝试换平台或减小 offset。total=${page.total}`,
      isError: false,
      newSaved: 0,
      summary: `list_reviews 无匹配评论（total=${page.total}）`,
    };
  }

  let unseen = 0;
  for (const review of page.items) {
    if (!seen.has(review.sourceId)) unseen += 1;
    seen.set(review.sourceId, review);
  }

  return {
    text: JSON.stringify({ total: page.total, unseenInPage: unseen, items: page.items }),
    isError: false,
    newSaved: 0,
    summary: `list_reviews 读取 ${page.items.length} 条，累计已读 ${seen.size} 条，total=${page.total}`,
  };
}

function executeSaveBatch(
  args: unknown,
  seen: Map<string, Review>,
  collected: Map<string, Review>,
): ToolOutcome {
  const parsed = SaveBatchArgsSchema.safeParse(args);
  if (!parsed.success) {
    return { text: `参数不合法：${parsed.error.message}`, isError: true, newSaved: 0, summary: 'save_batch 参数不合法' };
  }

  const unknownIds: string[] = [];
  let newSaved = 0;
  for (const sourceId of parsed.data.sourceIds) {
    const review = seen.get(sourceId);
    if (review === undefined) {
      unknownIds.push(sourceId);
      continue;
    }
    if (!collected.has(review.sourceId)) {
      collected.set(review.sourceId, review);
      newSaved += 1;
    }
  }

  const note =
    unknownIds.length > 0
      ? `；未在已读取结果中的 sourceId 已忽略 ${unknownIds.length} 个：${unknownIds.slice(0, 5).join(',')}`
      : '';
  return {
    text: `已入库 ${newSaved} 条，累计 ${collected.size} 条${note}`,
    isError: false,
    newSaved,
    summary: `save_batch 入库 ${newSaved} 条，累计 ${collected.size} 条`,
  };
}

export interface ScoutNodeOptions {
  provider: ScoutProvider;
  toolset: ScoutToolset;
  customSkills?: readonly CustomSkillInjection[];
}

export function createScoutNode(options: ScoutNodeOptions): NodeDefinition {
  const { provider, toolset } = options;
  const externalTools = toolset.externalTools ?? [];
  const systemPrompt = applySkills('scout', scoutSystemPrompt(externalTools), undefined, options.customSkills);
  const scoutTools = [...SCOUT_TOOLS, ...externalTools];

  return {
    name: 'scout',
    dataSchema: z.array(ReviewSchema),
    async run(ctx: NodeContext): Promise<NodeOutput<Review[]>> {
      const startedMs = ctx.clock.now();
      const plan = ResearchPlanSchema.parse(ctx.blackboard.readJsonOf('plan', PLAN_FILE));

      const seen = new Map<string, Review>();
      const collected = new Map<string, Review>();
      const gaps: string[] = [...(toolset.initialGaps ?? [])];

      // 断点续采（架构 §8.2）：上次中断时已落库的批次先读回内存，
      // 否则重跑会从空集合开始，把上一轮已写入的 raw/reviews.jsonl 覆盖掉。
      const persisted = ctx.blackboard.readJsonl<unknown>('scout', REVIEWS_FILE);
      for (const row of persisted) {
        const parsed = ReviewSchema.safeParse(row);
        if (!parsed.success) continue; // 坏行丢弃，不阻断续采
        collected.set(parsed.data.sourceId, parsed.data);
        seen.set(parsed.data.sourceId, parsed.data);
      }
      if (collected.size > 0) {
        gaps.push(`从已保存批次续采：恢复 ${collected.size} 条历史评论`);
      }

      // let：工作记忆压缩会整体替换数组（架构 §8.4）
      let messages: Message[] = [
        {
          role: 'user',
          content: [
            `调研命题：${ctx.topic}`,
            `品类：${plan.scope.category}；目标采集条数：${plan.targetReviewCount}`,
            '请开始采集，并在达到目标或判断无新信息时停止。',
          ].join('\n'),
          timestamp: ctx.clock.now(),
        },
      ];
      let lowGainStreak = 0;
      let closingReason: string | null = null;
      /** 架构 §8.4：每个 toolResult 的一行摘要，压缩旧轮次时替换全文用。 */
      const summaries = new Map<string, string>();

      /** 闸门触发：记缺口 + 推收尾信号，给模型一个收尾回合而不是硬杀（R-NOD-02）。 */
      const requestClosing = (gap: string, signal: string): void => {
        gaps.push(gap);
        closingReason = gap;
        messages.push({ role: 'user', content: signal, timestamp: ctx.clock.now() });
      };

      const runTurn = async (round: number): Promise<AssistantMessage> => {
        // 先预扣（占用一次 LLM 调用额度），再发起调用；失败则回滚并留 failed 审计行（R-BUD-03）
        const startedMs = ctx.clock.now();
        const reservation = ctx.ledger.reserve({
          node: 'scout',
          type: 'llm',
          name: `scout.turn.${round}`,
          tokens: 0,
          costCNY: 0,
          startedMs,
        });

        let completion;
        try {
          completion = await provider.chat({
            tier: SCOUT_TIER,
            system: systemPrompt,
            messages,
            tools: scoutTools,
          });
        } catch (error) {
          ctx.ledger.rollback(reservation);
          throw error;
        }

        // 真实用量只有事后才知道，按 actual 入账；latencyMs 由 startedMs 起算
        ctx.ledger.commit(reservation, {
          tokens: completion.tokens,
          costCNY: completion.costCNY,
          cacheRead: completion.message.usage.cacheRead,
          inputTokens: completion.message.usage.input,
          outputTokens: completion.message.usage.output,
        });
        return completion.message;
      };

      /** 每次 tool 调用也落一行账本（R-BUD-01：LLM 与 tool 调用都要记账）。 */
      const recordToolCall = (name: string): void => {
        const reservation = ctx.ledger.reserve({
          node: 'scout',
          type: 'tool',
          name,
          tokens: 0,
          costCNY: 0,
        });
        ctx.ledger.commit(reservation);
      };

      const lastRound = SCOUT_MAX_ROUNDS + SCOUT_CLOSING_GRACE_TURNS;

      for (let round = 1; round <= lastRound; round += 1) {
        const message = await runTurn(round);
        messages.push(message);

        const calls = toolCallsOf(message);
        let savedThisRound = 0;
        for (const call of calls) {
          const outcome =
            call.name === 'list_reviews'
              ? await executeListReviews(toolset, call.arguments, seen, gaps)
              : call.name === 'save_batch'
                ? executeSaveBatch(call.arguments, seen, collected)
                : toolset.callExternalTool !== undefined && externalTools.some((tool) => tool.name === call.name)
                  ? await toolset.callExternalTool(call.name, call.arguments).then((result) => ({
                      ...result,
                      newSaved: 0,
                      summary: `MCP ${call.name} ${result.isError ? '调用失败' : '调用完成'}`,
                    }))
                  : { text: `未知工具：${call.name}`, isError: true, newSaved: 0, summary: `未知工具 ${call.name}` };
          if (outcome.isError) gaps.push(`工具 ${call.name} 失败：${outcome.text}`);
          recordToolCall(call.name);
          savedThisRound += outcome.newSaved;
          summaries.set(call.id, outcome.summary);
          messages.push({
            role: 'toolResult',
            toolCallId: call.id,
            toolName: call.name,
            content: [{ type: 'text', text: outcome.text }],
            isError: outcome.isError,
            timestamp: ctx.clock.now(),
          });
        }

        // save_batch 是唯一落库入口：每轮结束把当前集合同步到 raw/reviews.jsonl
        if (savedThisRound > 0) {
          ctx.blackboard.writeJsonl('scout', REVIEWS_FILE, [...collected.values()]);
        }

        // 工作记忆（架构 §8.4）：超上下文预算时确定性压缩旧轮次，发事件；不写 ledger（无调用发生）
        const compaction = compactMessages(messages, summaries);
        if (compaction !== null) {
          messages = compaction.messages;
          ctx.blackboard.appendEvent({
            v: 1,
            ts: new Date(ctx.clock.now()).toISOString(),
            name: 'context.compacted',
            taskId: ctx.taskId,
            node: 'scout',
            round,
            from: 'COLLECTING',
            to: 'COLLECTING',
            guards: { status: true, budget: true, schema: true, wallclock: true },
            reason: `上下文压缩：清理 ${compaction.compactedToolResults} 条工具结果，估算 ${compaction.beforeTokens} → ${compaction.afterTokens} tokens`,
          });
        }

        if (closingReason !== null) break; // 收尾回合已拿到回复
        if (calls.length === 0) break; // 模型自己收尾

        const before = collected.size - savedThisRound;
        const gain = before === 0 ? 1 : savedThisRound / before;
        lowGainStreak = gain < SCOUT_MARGINAL_GAIN_THRESHOLD ? lowGainStreak + 1 : 0;

        if (collected.size >= plan.targetReviewCount) {
          requestClosing(
            `已达目标采集量 ${plan.targetReviewCount} 条`,
            '【系统信号】已达到目标采集量。请不要再调用工具，直接汇总你采集到的内容。',
          );
        } else if (lowGainStreak >= SCOUT_MARGINAL_GAIN_STREAK) {
          requestClosing(
            `边际收益归零：连续 ${SCOUT_MARGINAL_GAIN_STREAK} 轮去重后新增低于 ${SCOUT_MARGINAL_GAIN_THRESHOLD * 100}%，提前终止采集`,
            '【系统信号】最近几轮几乎采集不到新评论，边际收益已归零。请立即停止调用工具，汇总已有数据并结束。',
          );
        } else if (round >= SCOUT_MAX_ROUNDS) {
          requestClosing(
            `已达 Scout 轮次上限 ${SCOUT_MAX_ROUNDS} 轮，已向模型发出汇总收尾信号并保留 ${SCOUT_CLOSING_GRACE_TURNS} 个收尾回合`,
            `【系统信号】已用完 ${SCOUT_MAX_ROUNDS} 轮采集预算。请不要再调用工具，直接汇总已有数据并结束本次采集。`,
          );
        }
      }

      if (collected.size === 0) {
        gaps.push('本次采集未获得任何可用评论，下游分析将缺少原始数据');
      }

      const reviews = [...collected.values()];
      ctx.blackboard.writeJsonl('scout', REVIEWS_FILE, reviews);

      return {
        node: 'scout',
        status: reviews.length === 0 ? 'degraded' : 'ok',
        data: reviews,
        usage: ctx.ledger.usageOf('scout', ctx.clock.now() - startedMs),
        gaps,
      };
    },
  };
}
