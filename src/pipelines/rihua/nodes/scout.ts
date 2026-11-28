import { randomUUID } from 'node:crypto';
import {
  DefaultResourceLoader,
  SessionManager,
  createAgentSession,
  createCodemodeExtension,
  defineTool,
} from '@earendil-works/pi-coding-agent';
import type { ExtensionAPI, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { Tool } from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import { z } from 'zod';
import {
  LLM_RETRY_DELAYS_MS,
  PLAN_FILE,
  REVIEWS_FILE,
  SCOUT_COMPACT_KEEP_RECENT_TOKENS,
  SCOUT_COMPACT_TRIGGER_TOKENS,
  SCOUT_MAX_OUTPUT_TOKENS,
  TOOL_RETRY_LIMIT,
  TOOL_TIMEOUT_MS,
} from '../constants.js';
import { type ScoutProvider, type ModelTier } from '../models.js';
import { BudgetExceededError, type AttemptReservation } from '../../../core/ledger.js';
import { TimeoutError, withTimeout } from '../../../core/retry.js';
import { applySkills, type CustomSkillInjection } from '../skills.js';
import {
  createCompactionGuardExtension,
  resolveCompactionSettings,
  type HarnessCompactionPolicy,
} from '../../../core/harness/compaction.js';
import {
  createHarnessSettingsManager,
  type HarnessRetrySettingsOverride,
} from '../../../core/harness/structured-turn.js';
import { wrapAgentStreamWithBudget } from '../../../core/harness/request-budget.js';
import {
  attachSessionTraceRecorder,
  type PolicyBlockedInput,
} from '../../../core/harness/trace-recorder.js';
import type { NodeContext, NodeDefinition } from '../state-machine.js';
import { ResearchPlanSchema, ReviewSchema, type NodeOutput, type Review } from '../types.js';

/** Scout retains the existing collection gates and one graceful closing turn. */
export const SCOUT_MAX_ROUNDS = 15;
export const SCOUT_CLOSING_GRACE_TURNS = 1;
export const SCOUT_MARGINAL_GAIN_THRESHOLD = 0.05;
export const SCOUT_MARGINAL_GAIN_STREAK = 3;
export const SCOUT_DEFAULT_PAGE_SIZE = 20;
/** M7-7b：Scout 唯一的批量执行入口（Pi 的 codemode 工具名）。 */
export const SCOUT_CODEMODE_TOOL = 'codemode';
const SCOUT_TIER: ModelTier = 'cheap';
const PII_PATTERNS = [
  /(?<!\d)1[3-9]\d{9}(?!\d)/g,
  /[\w.+-]+@[\w-]+\.[\w.-]+/g,
  /\d{17}[\dXx]/g,
];

export interface ScoutToolset {
  listReviews(input: { category: string; platform?: string; limit: number; offset: number }):
    { items: Review[]; total: number } | Promise<{ items: Review[]; total: number }>;
}

/**
 * M7-7b：MCP 扩展由装配层构造，Scout 只负责挂载（不 import `src/mcp`，架构 §5.1）。
 * - `extension`：Pi 扩展工厂（MCP 连接 + 结果脱敏）；
 * - `gaps`：静态配置缺口（非法配置 / 缺环境变量 / 命名空间冲突）；
 * - `serverNamespaces`：运行后据此判定"该服务未提供任何可用工具"；
 * - `resourceToolNames`：Pi 只在服务声明 resources 时注册的只读工具名。
 */
export interface ScoutMcpBinding {
  readonly extension: ExtensionFactory;
  readonly gaps: readonly string[];
  readonly serverNamespaces: readonly { readonly server: string; readonly prefix: string }[];
  readonly resourceToolNames: readonly string[];
}

const ListReviewsArgsSchema = z.object({
  category: z.string().min(1),
  platform: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(200).default(SCOUT_DEFAULT_PAGE_SIZE),
  offset: z.number().int().min(0).default(0),
});
const SaveBatchArgsSchema = z.object({ sourceIds: z.array(z.string().min(1)).min(1) });

export const SCOUT_TOOLS: Tool[] = [
  {
    name: 'list_reviews', description: '按品类（可选平台）分页读取评论数据集，只读。返回 items 与 total；每条含 sourceId。',
    parameters: {
      type: 'object', properties: {
        category: { type: 'string', description: '品类' },
        platform: { type: 'string', description: '平台；缺省返回全部' },
        limit: { type: 'number', description: '每页条数，默认 20，最大 200' },
        offset: { type: 'number', description: '分页偏移，默认 0' },
      }, required: ['category'],
    },
  },
  {
    name: 'save_batch', description: '按 sourceId 去重并保存本批新增评论到 raw/reviews.jsonl。',
    parameters: {
      type: 'object', properties: { sourceIds: { type: 'array', items: { type: 'string' }, description: '评论 sourceId 列表' } },
      required: ['sourceIds'],
    },
  },
];

function scrubPii(text: string): string {
  return PII_PATTERNS.reduce((cleaned, pattern) => cleaned.replace(pattern, '[已脱敏]'), text);
}
function scrubReview(review: Review): Review { return { ...review, text: scrubPii(review.text) }; }
function scoutSystemPrompt(withMcp: boolean): string {
  return [
    '你是产品调研流水线里的采集 agent（Scout）。',
    '目标：按 plan 的品类与目标条数，用 list_reviews 分页读取评论，用 save_batch 把有价值的评论落库。',
    '规则：',
    '1. 只使用 list_reviews、save_batch 和已声明为只读的外部 MCP 工具，不要臆造数据。',
    '2. 优先覆盖差评（rating ≤ 2）与中评，它们是后续归因的主要材料。',
    '3. 每次 save_batch 只提交本轮新增的 sourceId，避免重复。',
    '4. 达到目标条数或认为已无新信息时，直接停止调用工具并简述你采集到了什么。',
    ...(withMcp
      ? ['5. 外部 MCP 工具没有直接声明给你，只能写 codemode 脚本调用：用 searchTools() 找到工具名后在脚本里 tools.<name>(args) 调用；只有声明为只读的工具可用，其它调用会被阻断。']
      : []),
  ].join('\n');
}

interface ToolOutcome { text: string; isError: boolean; newSaved: number; summary: string }
function createScoutTools(
  execute: (name: string, id: string, args: unknown, signal?: AbortSignal) => Promise<{ text: string; isError: boolean }>,
): ReturnType<typeof defineTool>[] {
  return [
    defineTool({
      name: 'list_reviews', label: 'list_reviews', description: SCOUT_TOOLS[0]!.description,
      parameters: Type.Object({
        category: Type.String({ minLength: 1 }), platform: Type.Optional(Type.String({ minLength: 1 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })), offset: Type.Optional(Type.Integer({ minimum: 0 })),
      }, { additionalProperties: false }),
      annotations: { readOnlyHint: true },
      execute: async (id, args, signal) => {
        const result = await execute('list_reviews', id, args, signal);
        return { content: [{ type: 'text', text: result.text }], details: {}, ...(result.isError ? { isError: true } : {}) };
      },
    }),
    defineTool({
      name: 'save_batch', label: 'save_batch', description: SCOUT_TOOLS[1]!.description,
      parameters: Type.Object({ sourceIds: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }) }, { additionalProperties: false }),
      execute: async (id, args, signal) => {
        const result = await execute('save_batch', id, args, signal);
        return { content: [{ type: 'text', text: result.text }], details: {}, ...(result.isError ? { isError: true } : {}) };
      },
    }),
  ];
}

export interface ScoutNodeOptions {
  provider: ScoutProvider;
  toolset: ScoutToolset;
  /** M7-7b：装配层注入的 MCP 扩展（缺省 = 本机未配置 MCP，只走本地数据集）。 */
  mcp?: ScoutMcpBinding;
  customSkills?: readonly CustomSkillInjection[];
  /** M7-10：默认走集中常量 SCOUT_COMPACT_*；测试可注入小阈值验证真实触发链路。 */
  compactionPolicy?: HarnessCompactionPolicy;
  /** M7-10：可选重试覆盖（默认开启 1 次 Agent/摘要重试且锁死 provider retry = 0）。 */
  retrySettings?: HarnessRetrySettingsOverride;
}

export function createScoutNode(options: ScoutNodeOptions): NodeDefinition {
  const { provider, toolset, mcp } = options;
  const systemPrompt = applySkills('scout', scoutSystemPrompt(mcp !== undefined), undefined, options.customSkills);

  return {
    name: 'scout', dataSchema: z.array(ReviewSchema),
    async run(ctx: NodeContext): Promise<NodeOutput<Review[]>> {
      const startedMs = ctx.clock.now();
      const plan = ResearchPlanSchema.parse(ctx.blackboard.readJsonOf('plan', PLAN_FILE));
      const runId = randomUUID();
      const deadlineMs = startedMs + ctx.ledger.limitOf('scout').wallclockMs;
      const seen = new Map<string, Review>();
      const collected = new Map<string, Review>();
      const gaps = [...(mcp?.gaps ?? [])];
      for (const row of ctx.blackboard.readJsonl<unknown>('scout', REVIEWS_FILE)) {
        const parsed = ReviewSchema.safeParse(row);
        if (!parsed.success) continue;
        const review = scrubReview(parsed.data);
        collected.set(review.sourceId, review);
        seen.set(review.sourceId, review);
      }
      if (collected.size > 0) gaps.push(`从已保存批次续采：恢复 ${collected.size} 条历史评论`);

      const binding = await provider.createHarnessRuntime?.({ node: 'scout' });
      if (binding === undefined) throw new Error(`Provider "${provider.name}" 未配置 Scout harness runtime`);
      const cwd = process.cwd();
      const compactionSettings = resolveCompactionSettings(
        options.compactionPolicy ?? {
          triggerTokens: SCOUT_COMPACT_TRIGGER_TOKENS,
          keepRecentTokens: SCOUT_COMPACT_KEEP_RECENT_TOKENS,
        },
      );
      const settingsManager = createHarnessSettingsManager(
        options.retrySettings ?? {
          enabled: true,
          maxRetries: 1,
          baseDelayMs: LLM_RETRY_DELAYS_MS[0],
          provider: { maxRetries: 0 },
        },
        false,
        compactionSettings,
      );
      const admitted = new Map<string, AttemptReservation>();
      const summaries = new Map<string, string>();
      let savedThisRound = 0;
      let lowGainStreak = 0;
      let turns = 0;
      let toolAttempt = 0;
      let closingReason: string | null = null;
      let budgetDegraded = false;
      let fatalError: unknown;
      const requestClosing = (gap: string, signal: string): void => {
        gaps.push(gap);
        closingReason = gap;
        session.agent.steer({ role: 'user', content: signal, timestamp: ctx.clock.now() });
      };

      /** 账本自身失败不是业务失败：记录致命错误，终止本次 Scout，避免 checkpoint 记下账目不完整的成功。 */
      const settleTool = async (reservation: AttemptReservation, status: 'ok' | 'failed') => {
        try {
          await ctx.ledger.settleAttempt(reservation, { status, latencyMs: ctx.clock.now() - reservation.reservedAtMs });
        } catch (error) {
          fatalError = error;
          throw error;
        }
      };

      /** 派发前落 dispatching 标记；转移失败则释放尚未执行的 reservation 后上抛（账本基础设施失败，终止本次采集）。 */
      const dispatchTool = async (reservation: AttemptReservation) => {
        try {
          await ctx.ledger.markAttemptDispatching(reservation);
        } catch (error) {
          fatalError ??= error;
          await ctx.ledger.releaseAttempt(reservation, 'tool dispatch transition failed');
          throw error;
        }
      };

      const runTool = async (name: string, callId: string, rawArgs: unknown, signal?: AbortSignal) => {
        const reservation = admitted.get(callId);
        if (reservation === undefined) return { text: '工具调用未通过准入。', isError: true };
        admitted.delete(callId);
        if (signal?.aborted) {
          await ctx.ledger.releaseAttempt(reservation, 'tool aborted before dispatch');
          return { text: '工具调用已取消，未执行。', isError: true };
        }
        await dispatchTool(reservation);
        let outcome: ToolOutcome;
        try {
          if (name === 'list_reviews') {
            outcome = await executeListReviews(
              toolset, ListReviewsArgsSchema.parse(rawArgs), seen, gaps, reservation,
              async (retryNo) => {
                const retry = await ctx.ledger.reserveToolAttempt({
                  node: 'scout', runId, toolCallId: `${callId}-retry-${retryNo}-${++toolAttempt}`, name, deadlineMs,
                });
                await dispatchTool(retry);
                return retry;
              },
              settleTool,
            );
          } else if (name === 'save_batch') {
            outcome = executeSaveBatch(rawArgs, seen, collected, ctx);
          } else {
            throw new Error(`未知工具：${name}`);
          }
        } catch (error) {
          // list_reviews 的每个 attempt 已在 executeListReviews 内结算；其它工具按失败结算。
          if (name !== 'list_reviews') await settleTool(reservation, 'failed');
          // 保存失败必须终止本次采集；list_reviews 超时/额度拒绝按缺口处理，不伪造成平台失败。
          if (name === 'save_batch') fatalError ??= error;
          const message = scrubPii(error instanceof Error ? error.message : String(error));
          gaps.push(`工具 ${name} ${error instanceof BudgetExceededError ? '额度已耗尽' : '执行失败'}：${message}`);
          return { text: `工具执行失败：${message}`, isError: true };
        }
        if (name !== 'list_reviews') await settleTool(reservation, outcome.isError ? 'failed' : 'ok');
        if (outcome.isError) gaps.push(`工具 ${name} 失败：${outcome.text}`);
        savedThisRound += outcome.newSaved;
        summaries.set(callId, outcome.summary);
        return { text: outcome.text, isError: outcome.isError };
      };
      const policyHook: { record?: (input: PolicyBlockedInput) => void } = {};
      const tools = createScoutTools(runTool);
      /** 唯一允许的额外工具名：codemode 本体 + Pi 的只读资源工具（仅当服务声明 resources 时注册）。 */
      const allowedExtraTools = new Set<string>([SCOUT_CODEMODE_TOOL, ...(mcp?.resourceToolNames ?? [])]);
      /** 扩展工厂里的 `ctx` 只在绑定期有效，此处仅保留读取工具表的能力（运行后派生 MCP 缺口用）。 */
      const extensionApi: { current?: ExtensionAPI } = {};
      const policy: ExtensionFactory = (pi) => {
        extensionApi.current = pi;
        pi.on('tool_call', async ({ toolName, toolCallId, parentToolCallId, input }) => {
          const parent = parentToolCallId !== undefined ? { parentToolCallId } : {};
          if (closingReason !== null || fatalError !== undefined) {
            policyHook.record?.({
              target: 'tool',
              toolName,
              toolCallId,
              ...parent,
              code: 'closing_phase',
              reason: '采集已进入收尾阶段，阻断工具调用',
            });
            return { block: true, reason: '采集已进入收尾。' };
          }
          if (toolName.startsWith('mcp__')) {
            // codemode 曝光下 MCP 工具对模型不可见但可从脚本调用，只读门槛只能在此处按注解拦截。
            const annotations = pi.getAllTools().find((candidate) => candidate.name === toolName)?.annotations;
            if (annotations?.readOnlyHint !== true || annotations.destructiveHint === true) {
              gaps.push(`MCP 工具 ${toolName} 未声明只读，已阻断`);
              policyHook.record?.({ target: 'tool', toolName, toolCallId, ...parent, code: 'mcp_not_readonly', reason: 'MCP 工具未声明只读，调用已阻断' });
              return { block: true, reason: 'MCP 工具未声明只读，已阻断。' };
            }
          } else if (toolName === 'list_reviews' && !ListReviewsArgsSchema.safeParse(input).success) {
            gaps.push('工具 list_reviews 的业务参数校验失败');
            policyHook.record?.({
              target: 'tool',
              toolName,
              toolCallId,
              ...parent,
              code: 'invalid_args',
              reason: '工具 list_reviews 的业务参数校验失败',
            });
            return { block: true, reason: '工具参数不符合 Scout 业务约束。' };
          } else if (toolName === 'save_batch' && !SaveBatchArgsSchema.safeParse(input).success) {
            gaps.push('工具 save_batch 的业务参数校验失败');
            policyHook.record?.({
              target: 'tool',
              toolName,
              toolCallId,
              ...parent,
              code: 'invalid_args',
              reason: '工具 save_batch 的业务参数校验失败',
            });
            return { block: true, reason: '工具参数不符合 Scout 业务约束。' };
          } else if (toolName !== 'list_reviews' && toolName !== 'save_batch' && !allowedExtraTools.has(toolName)) {
            gaps.push(`工具 ${toolName} 不在只读白名单中`);
            policyHook.record?.({
              target: 'tool',
              toolName,
              toolCallId,
              ...parent,
              code: 'tool_not_allowed',
              reason: `工具 ${toolName} 不在只读白名单中`,
            });
            return { block: true, reason: '工具不在只读白名单中。' };
          }
          try {
            const reservation = await ctx.ledger.reserveToolAttempt({
              node: 'scout', runId, toolCallId: `${toolCallId}-${++toolAttempt}`, name: toolName, deadlineMs,
            });
            admitted.set(toolCallId, reservation);
            return undefined;
          } catch (error) {
            if (error instanceof BudgetExceededError) {
              gaps.push(`工具额度已耗尽（${error.dimension}）`);
              policyHook.record?.({
                target: 'tool',
                toolName,
                toolCallId,
                ...parent,
                code: 'tool_budget_exhausted',
                reason: `工具额度已耗尽（${error.dimension}）`,
              });
              return { block: true, reason: `工具额度已耗尽（${error.dimension}）。` };
            }
            fatalError = error;
            policyHook.record?.({
              target: 'tool',
              toolName,
              toolCallId,
              ...parent,
              code: 'tool_admission_failed',
              reason: '工具准入失败',
            });
            return { block: true, reason: '工具准入失败。' };
          }
        });
        // codemode / MCP / 资源工具由扩展执行，执行后在此补 dispatching 标记并结算；list_reviews/save_batch 已在 runTool 内处理。
        pi.on('tool_result', async (event) => {
          const reservation = admitted.get(event.toolCallId);
          if (reservation === undefined) return undefined;
          admitted.delete(event.toolCallId);
          try {
            await dispatchTool(reservation);
            await settleTool(reservation, event.isError ? 'failed' : 'ok');
          } catch {
            // dispatchTool/settleTool 已置 fatalError；钩子内抛错会被扩展管线吞掉，统一由收尾路径抛出。
          }
          return undefined;
        });
      };
      const compactionGuard = createCompactionGuardExtension({
        ledger: ctx.ledger,
        node: 'scout',
        clock: ctx.clock,
        deadlineMs,
        preserveLatestUserInput: false,
        buildAnchorBlock: () => {
          const recentSummaries = [...summaries.values()].slice(-3);
          return [
            `调研命题：${ctx.topic}`,
            `品类：${plan.scope.category}；目标采集条数：${plan.targetReviewCount}`,
            `已落盘进度：已入库 ${collected.size} 条评论（raw/${REVIEWS_FILE}）`,
            ...(recentSummaries.length > 0 ? [`最近工具记录：${recentSummaries.join('；')}`] : []),
          ].join('\n');
        },
        onCancelled: (info) => {
          if (info.reason === 'budget_exhausted') {
            budgetDegraded = true;
            gaps.push(`预算不足，跳过上下文压缩并按已落盘产物收尾（${info.detail}）`);
            closingReason ??= info.detail;
            return;
          }
          gaps.push(`跳过上下文压缩：${info.detail}`);
        },
      });
      const resourceLoader = new DefaultResourceLoader({
        cwd, agentDir: cwd, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true,
        noThemes: true, noContextFiles: true, systemPromptOverride: () => systemPrompt,
        appendSystemPromptOverride: () => [],
        extensionFactories: [
          compactionGuard,
          ...(mcp === undefined ? [] : [mcp.extension]),
          createCodemodeExtension({ models: false, mode: 'on' }),
          policy,
        ],
      });
      await resourceLoader.reload();
      const initial = binding.getModelForTier(SCOUT_TIER);
      const { sessionDir, sessionFile } = ctx.blackboard.sessionFileFor('scout', ctx.round, runId);
      const { session } = await createAgentSession({
        cwd, modelRuntime: binding.modelRuntime, model: initial.model, thinkingLevel: initial.thinkingLevel,
        tools: [...tools.map((tool) => tool.name), SCOUT_CODEMODE_TOOL], customTools: tools, resourceLoader, settingsManager,
        sessionManager: SessionManager.open(sessionFile, sessionDir, cwd),
      });
      const trace = attachSessionTraceRecorder(session, {
        blackboard: ctx.blackboard,
        clock: ctx.clock,
        taskId: ctx.taskId,
        node: 'scout',
        runId,
        round: ctx.round,
        getRequestId: () => `${runId}-turn-${turns + 1}`,
      });
      policyHook.record = trace.recordPolicyBlocked;

      try {
        await session.bindExtensions({});
        session.agent.toolExecution = 'sequential';
        session.agent.streamFunction = wrapAgentStreamWithBudget(session.agent.streamFunction, {
          ledger: ctx.ledger, clock: ctx.clock, node: 'scout', runId, round: ctx.round, deadlineMs,
          requestedMaxOutputTokens: SCOUT_MAX_OUTPUT_TOKENS,
          getRequestId: () => `${runId}-turn-${turns + 1}`,
          onBudgetRejected: (error) => {
            budgetDegraded = true;
            gaps.push(`模型预算耗尽（${error.dimension}）`);
          },
        });
        const previousFinishTurn = session.agent.finishTurn;
        session.agent.finishTurn = async (turn, signal) => {
          const previousDecision = await previousFinishTurn?.(turn, signal);
          turns += 1;
          if (fatalError !== undefined) return { action: 'end' };
          if (turn.message.stopReason === 'error' || turn.message.stopReason === 'aborted') {
            if (!gaps.some((gap) => gap.includes('模型预算耗尽'))) gaps.push('Scout 模型请求失败或已取消');
            return { action: 'end' };
          }
          if (previousDecision?.action === 'end' || closingReason !== null || turn.toolResults.length === 0) return { action: 'end' };
          const before = collected.size - savedThisRound;
          const gain = before === 0 ? 1 : savedThisRound / before;
          lowGainStreak = gain < SCOUT_MARGINAL_GAIN_THRESHOLD ? lowGainStreak + 1 : 0;
          savedThisRound = 0;
          if (collected.size >= plan.targetReviewCount) {
            requestClosing(`已达目标采集量 ${plan.targetReviewCount} 条`, '【系统信号】已达到目标采集量。请不要再调用工具，直接汇总你采集到的内容。');
          } else if (lowGainStreak >= SCOUT_MARGINAL_GAIN_STREAK) {
            requestClosing(
              `边际收益归零：连续 ${SCOUT_MARGINAL_GAIN_STREAK} 轮去重后新增低于 ${SCOUT_MARGINAL_GAIN_THRESHOLD * 100}%，提前终止采集`,
              '【系统信号】最近几轮几乎采集不到新评论，边际收益已归零。请立即停止调用工具，汇总已有数据并结束。',
            );
          } else if (turns >= SCOUT_MAX_ROUNDS) {
            requestClosing(
              `已达 Scout 轮次上限 ${SCOUT_MAX_ROUNDS} 轮，已向模型发出汇总收尾信号并保留 ${SCOUT_CLOSING_GRACE_TURNS} 个收尾回合`,
              `【系统信号】已用完 ${SCOUT_MAX_ROUNDS} 轮采集预算。请不要再调用工具，直接汇总已有数据并结束本次采集。`,
            );
          }
          return { action: 'continue' };
        };
        await session.prompt([
          `调研命题：${ctx.topic}`, `品类：${plan.scope.category}；目标采集条数：${plan.targetReviewCount}`,
          '请开始采集，并在达到目标或判断无新信息时停止。',
        ].join('\n'), { expandPromptTemplates: false });
        if (fatalError !== undefined) throw fatalError;
        if (session.agent.state.errorMessage && gaps.length === 0) gaps.push('Scout 模型请求失败或已取消');
        // ADR 0011 §矩阵 #7：连接失败不回调，运行后按"该服务没有任何工具注册"派生缺口。
        if (mcp !== undefined) {
          const registered = new Set((extensionApi.current?.getAllTools() ?? []).map((tool) => tool.name));
          for (const { server, prefix } of mcp.serverNamespaces) {
            const hasTools = [...registered].some((name) => name.startsWith(prefix));
            if (!hasTools) gaps.push(`MCP ${server} 未提供任何可用工具（连接失败或未声明只读），本次未使用该服务的外部数据`);
          }
        }
      } finally {
        trace.unsubscribe();
        // Pi 的 session.dispose() 不发 session_shutdown，MCP 扩展只能在该事件里关连接；不发会吊住进程。
        if (mcp !== undefined) {
          await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }).catch(() => undefined);
        }
        session.dispose();
        for (const [id, reservation] of admitted) await ctx.ledger.releaseAttempt(reservation, `tool ${id} did not dispatch`);
      }

      if (collected.size === 0) {
        gaps.push('本次采集未获得任何可用评论，下游分析将缺少原始数据');
        // Keep the empty artifact contract; successful business batches are written only by save_batch.
        ctx.blackboard.writeJsonl('scout', REVIEWS_FILE, []);
      }
      const reviews = [...collected.values()];
      return {
        node: 'scout',
        status: reviews.length === 0 || budgetDegraded ? 'degraded' : 'ok',
        data: reviews,
        usage: ctx.ledger.usageOf('scout', ctx.clock.now() - startedMs),
        gaps,
      };
    },
  };
}

async function executeListReviews(
  toolset: ScoutToolset,
  args: unknown,
  seen: Map<string, Review>,
  gaps: string[],
  firstReservation: AttemptReservation,
  reserveRetry: (retryNo: number) => Promise<AttemptReservation>,
  settleAttempt: (reservation: AttemptReservation, status: 'ok' | 'failed') => Promise<void>,
): Promise<ToolOutcome> {
  const parsed = ListReviewsArgsSchema.safeParse(args);
  if (!parsed.success) return { text: `参数不合法：${parsed.error.message}`, isError: true, newSaved: 0, summary: 'list_reviews 参数不合法' };
  let page: { items: Review[]; total: number } | undefined;
  let lastError: unknown;
  for (let attempt = 0; attempt <= TOOL_RETRY_LIMIT; attempt += 1) {
    // 每次真实执行（含超时重试）各自预扣、各自结算，避免一次 reservation 覆盖两次执行。
    const reservation = attempt === 0 ? firstReservation : await reserveRetry(attempt);
    try {
      page = await withTimeout(() => Promise.resolve(toolset.listReviews(parsed.data)), TOOL_TIMEOUT_MS);
    } catch (error) {
      lastError = error;
      await settleAttempt(reservation, 'failed');
      if (!(error instanceof TimeoutError) || attempt >= TOOL_RETRY_LIMIT) break;
      continue;
    }
    await settleAttempt(reservation, 'ok');
    lastError = undefined;
    break;
  }
  if (lastError !== undefined) {
    const message = scrubPii(lastError instanceof Error ? lastError.message : String(lastError));
    gaps.push(`工具 list_reviews 失败（超时阈值 ${TOOL_TIMEOUT_MS}ms，已重试 ${TOOL_RETRY_LIMIT} 次）：${message}；该数据源标记不可用`);
    return { text: `工具调用失败：${message}。请不要再调用 list_reviews，直接汇总已有数据。`, isError: true, newSaved: 0, summary: 'list_reviews 调用失败，该数据源标记不可用' };
  }
  if (page === undefined) throw new Error('list_reviews 未取得结果');
  const items = page.items.map((item) => scrubReview(ReviewSchema.parse(item)));
  let unseen = 0;
  for (const review of items) {
    if (!seen.has(review.sourceId)) unseen += 1;
    seen.set(review.sourceId, review);
  }
  if (items.length === 0) return {
    text: `无匹配评论（category=${parsed.data.category}）。可尝试换平台或减小 offset。total=${page.total}`,
    isError: false, newSaved: 0, summary: `list_reviews 无匹配评论（total=${page.total}）`,
  };
  return {
    text: JSON.stringify({ total: page.total, unseenInPage: unseen, items }), isError: false, newSaved: 0,
    summary: `list_reviews 读取 ${items.length} 条，累计已读 ${seen.size} 条，total=${page.total}`,
  };
}

function executeSaveBatch(args: unknown, seen: Map<string, Review>, collected: Map<string, Review>, ctx: NodeContext): ToolOutcome {
  const parsed = SaveBatchArgsSchema.safeParse(args);
  if (!parsed.success) throw new Error(`save_batch 参数不合法：${parsed.error.message}`);
  const added: string[] = [];
  const unknownIds: string[] = [];
  for (const sourceId of parsed.data.sourceIds) {
    const review = seen.get(sourceId);
    if (review === undefined) { unknownIds.push(sourceId); continue; }
    if (!collected.has(review.sourceId)) {
      collected.set(review.sourceId, scrubReview(review));
      added.push(review.sourceId);
    }
  }
  try {
    // JSONL replacement is not atomic; only fully completed batches are resumable after interruption.
    ctx.blackboard.writeJsonl('scout', REVIEWS_FILE, [...collected.values()]);
  } catch (error) {
    for (const id of added) collected.delete(id);
    throw error;
  }
  const note = unknownIds.length > 0 ? `；未在已读取结果中的 sourceId 已忽略 ${unknownIds.length} 个：${unknownIds.slice(0, 5).join(',')}` : '';
  return {
    text: `已入库 ${added.length} 条，累计 ${collected.size} 条${note}`, isError: false, newSaved: added.length,
    summary: `save_batch 入库 ${added.length} 条，累计 ${collected.size} 条`,
  };
}
