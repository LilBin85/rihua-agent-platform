import {
  createCodemodeExtension,
  defineTool,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  type ExtensionHandler,
  type SessionShutdownEvent,
} from '@earendil-works/pi-coding-agent';
import { Type, type TSchema } from 'typebox';
import { z } from 'zod';
import {
  LLM_RETRY_DELAYS_MS,
  TOOL_RETRY_LIMIT,
  TOOL_TIMEOUT_MS,
} from '../../core/constants.js';
import { scrubPii } from '../../core/diagnostics.js';
import type { SubagentExecutionContext, SubagentSpec, SubagentTool } from '../../core/harness/subagent-runner.js';
import { parseJsonl } from '../../core/jsonl.js';
import { BudgetExceededError, type AttemptReservation } from '../../core/ledger.js';
import { TimeoutError, withTimeout } from '../../core/retry.js';
import { clusterReviews, renderCompactClusterSummary } from './cluster.js';
import {
  CLUSTERS_FILE,
  REVIEWS_FILE,
  REVIEW_SCOUT_AGENT_ID,
  REVIEW_SCOUT_CLOSING_GRACE_TURNS,
  REVIEW_SCOUT_CODEMODE_TOOL,
  REVIEW_SCOUT_COMPACT_KEEP_RECENT_TOKENS,
  REVIEW_SCOUT_COMPACT_TRIGGER_TOKENS,
  REVIEW_SCOUT_DEFAULT_TARGET_COUNT,
  REVIEW_SCOUT_MARGINAL_GAIN_STREAK,
  REVIEW_SCOUT_MARGINAL_GAIN_THRESHOLD,
  REVIEW_SCOUT_MAX_OUTPUT_TOKENS,
  REVIEW_SCOUT_MAX_PAGE_SIZE,
  REVIEW_SCOUT_MAX_ROUNDS,
  REVIEW_SCOUT_RECENT_TOOL_SUMMARIES,
  REVIEW_SCOUT_UNKNOWN_ID_PREVIEW_LIMIT,
} from './constants.js';
import {
  ListReviewsArgsSchema,
  ReviewSchema,
  SaveBatchArgsSchema,
  type ListReviewsArgs,
  type Review,
  type ReviewScoutSpecOptions,
  type ReviewScoutToolset,
} from './types.js';

export * from './constants.js';
export * from './types.js';
export { clusterReviews, renderCompactClusterSummary } from './cluster.js';

interface ToolOutcome {
  readonly text: string;
  readonly isError: boolean;
  readonly newSaved: number;
  readonly summary: string;
}

type ShutdownHandler = ExtensionHandler<SessionShutdownEvent>;

function scrubReview(review: Review): Review {
  return { ...review, text: scrubPii(review.text) };
}

function buildSystemPrompt(withMcp: boolean, targetReviewCount: number): string {
  return [
    '你是产品调研团队里的评论与情报采集子代理（ReviewScout）。',
    `目标：围绕主控交办的采集任务（目标约 ${targetReviewCount} 条），用 list_reviews 分页读取评论，用 save_batch 把有价值的评论去重落盘。`,
    '规则：',
    '1. 只使用 list_reviews、save_batch 和已声明为只读的外部 MCP 工具，不要臆造数据。',
    '2. 优先覆盖差评（rating ≤ 2）与中评，它们是后续归因的主要材料。',
    '3. 每次 save_batch 只提交本轮新增的 sourceId，避免重复。',
    '4. 达到目标条数或认为已无新信息时，直接停止调用工具并简述你采集到了什么。',
    ...(withMcp
      ? [
          '5. 外部 MCP 工具没有直接声明给你，只能写 codemode 脚本调用：用 searchTools() 找到工具名后在脚本里 tools.<name>(args) 调用；只有声明为只读的工具可用，其它调用会被阻断。',
        ]
      : []),
  ].join('\n');
}

/**
 * Zod 是工具参数契约唯一真源（R-TYP-02）；这里只把 Zod 派生的 JSON Schema 交给 Pi（同
 * `evals/runners/tier-a.ts` 的 `asToolParameters`），并按字段回填原描述文案（纯元数据，不改校验规则）。
 */
function derivedParameters(
  schema: z.ZodType,
  descriptions: Readonly<Record<string, string>>,
): TSchema {
  return z.toJSONSchema(schema, {
    override: (ctx) => {
      const field =
        ctx.path.length === 2 && ctx.path[0] === 'properties' ? String(ctx.path[1]) : '';
      const description = descriptions[field];
      if (description !== undefined) ctx.jsonSchema.description = description;
    },
  }) as unknown as TSchema;
}

const SAVE_BATCH_PARAMETERS = derivedParameters(SaveBatchArgsSchema, {
  sourceIds: '评论 sourceId 列表',
});

function createScoutTools(
  execute: (
    name: string,
    callId: string,
    args: unknown,
    signal?: AbortSignal,
  ) => Promise<{ readonly text: string; readonly isError: boolean }>,
): SubagentTool[] {
  return [
    defineTool({
      name: 'list_reviews',
      label: 'list_reviews',
      description: '按品类（可选平台）分页读取评论数据集，只读。返回 items 与 total；每条含 sourceId。',
      // list_reviews 暂留 TypeBox：`ListReviewsArgsSchema` 的 `limit`/`offset` 带 `.default()`，
      // 由它派生的 JSON Schema 会把两者升级为 required（output 模式）或丢掉 `additionalProperties:false`（input 模式），
      // 与现有契约不等价，按「以原 TypeBox 行为为准」保留。
      parameters: Type.Object(
        {
          category: Type.String({ minLength: 1, description: '品类' }),
          platform: Type.Optional(Type.String({ minLength: 1, description: '平台；缺省返回全部' })),
          limit: Type.Optional(
            Type.Integer({
              minimum: 1,
              maximum: REVIEW_SCOUT_MAX_PAGE_SIZE,
              description: '每页条数，默认 20，最大 200',
            }),
          ),
          offset: Type.Optional(Type.Integer({ minimum: 0, description: '分页偏移，默认 0' })),
        },
        { additionalProperties: false },
      ),
      annotations: { readOnlyHint: true },
      execute: async (id, args, signal) => {
        const result = await execute('list_reviews', id, args, signal);
        return {
          content: [{ type: 'text', text: result.text }],
          details: {},
          ...(result.isError ? { isError: true } : {}),
        };
      },
    }),
    defineTool({
      name: 'save_batch',
      label: 'save_batch',
      description: '按 sourceId 去重并保存本批新增评论到 raw/reviews.jsonl。',
      parameters: SAVE_BATCH_PARAMETERS,
      execute: async (id, args, signal) => {
        const result = await execute('save_batch', id, args, signal);
        return {
          content: [{ type: 'text', text: result.text }],
          details: {},
          ...(result.isError ? { isError: true } : {}),
        };
      },
    }),
  ];
}

function loadPersistedReviews(
  ctx: SubagentExecutionContext,
  gaps: string[],
): { readonly seen: Map<string, Review>; readonly collected: Map<string, Review> } {
  const seen = new Map<string, Review>();
  const collected = new Map<string, Review>();
  const raw = ctx.blackboard.readFile(REVIEW_SCOUT_AGENT_ID, REVIEWS_FILE);
  if (raw === null) return { seen, collected };

  const { rows, invalidRows } = parseJsonl(raw, ReviewSchema);
  for (const parsed of rows) {
    const review = scrubReview(parsed);
    collected.set(review.sourceId, review);
    seen.set(review.sourceId, review);
  }

  if (invalidRows > 0) {
    gaps.push(`断点恢复跳过 ${invalidRows} 行格式不合法的历史评论`);
  }
  if (collected.size > 0) {
    gaps.push(`从已保存批次续采：恢复 ${collected.size} 条历史评论`);
  }
  return { seen, collected };
}

/**
 * 轻薄包装外部 MCP 扩展：`subagent-runner.ts` 在退出时仅调用 `resources.cleanup()` 而非发射 `session_shutdown`，
 * 故在扩展加载期捕获其 `session_shutdown` 回调与 `ExtensionContext`，并在 `cleanup()` 主动触发关停以防进程吊起。
 */
function wrapMcpExtension(
  mcpExtension: ExtensionFactory,
  gaps: string[],
): {
  readonly extension: ExtensionFactory;
  readonly closeMcp: () => Promise<void>;
} {
  const shutdownHandlers: ShutdownHandler[] = [];
  let latestCtx: ExtensionContext | undefined;
  let shutdownDispatched = false;

  const extension: ExtensionFactory = async (pi) => {
    const captureContext = (_event: unknown, extCtx: ExtensionContext): void => {
      latestCtx = extCtx;
    };
    pi.on('session_start', captureContext);
    pi.on('tool_call', captureContext);
    pi.on('tool_result', captureContext);

    const wrappedPi = new Proxy(pi, {
      get(target, prop) {
        if (prop === 'on') {
          const interceptOn: ExtensionAPI['on'] = (event: string, handler: unknown) => {
            if (event === 'session_shutdown') {
              const shutdownHandler = handler as ShutdownHandler;
              shutdownHandlers.push(shutdownHandler);
              return target.on('session_shutdown', async (shutdownEvent, extCtx) => {
                latestCtx ??= extCtx;
                if (shutdownDispatched) return;
                shutdownDispatched = true;
                await shutdownHandler(shutdownEvent, extCtx);
              });
            }
            return Reflect.apply(target.on, target, [event, handler]) as () => void;
          };
          return interceptOn;
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function'
          ? (value as (...args: never[]) => unknown).bind(target)
          : value;
      },
    });

    await mcpExtension(wrappedPi);
  };

  const closeMcp = async (): Promise<void> => {
    if (shutdownDispatched || shutdownHandlers.length === 0) return;
    shutdownDispatched = true;
    if (latestCtx === undefined) return;
    const shutdownEvent: SessionShutdownEvent = { type: 'session_shutdown', reason: 'quit' };
    for (const handler of shutdownHandlers) {
      try {
        await handler(shutdownEvent, latestCtx);
      } catch (error) {
        const message = scrubPii(error instanceof Error ? error.message : String(error));
        gaps.push(`关闭 MCP 连接失败：${message}`);
      }
    }
  };

  return { extension, closeMcp };
}

async function executeListReviews(
  toolset: ReviewScoutToolset,
  args: ListReviewsArgs,
  seen: Map<string, Review>,
  gaps: string[],
  firstReservation: AttemptReservation,
  reserveRetry: (retryNo: number) => Promise<AttemptReservation>,
  settleAttempt: (reservation: AttemptReservation, status: 'ok' | 'failed') => Promise<void>,
): Promise<ToolOutcome> {
  let page: { items: Review[]; total: number } | undefined;
  let lastError: unknown;
  for (let attempt = 0; attempt <= TOOL_RETRY_LIMIT; attempt += 1) {
    // 每次真实尝试（含超时重试）各自预扣与结算，确保账本行数与调用次数严格对齐。
    const reservation = attempt === 0 ? firstReservation : await reserveRetry(attempt);
    try {
      page = await withTimeout(async () => await toolset.listReviews(args), TOOL_TIMEOUT_MS);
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
    gaps.push(
      `工具 list_reviews 失败（超时阈值 ${TOOL_TIMEOUT_MS}ms，已重试 ${TOOL_RETRY_LIMIT} 次）：${message}；该数据源标记不可用`,
    );
    return {
      text: `工具调用失败：${message}。请不要再调用 list_reviews，直接汇总已有数据。`,
      isError: true,
      newSaved: 0,
      summary: 'list_reviews 调用失败，该数据源标记不可用',
    };
  }

  if (page === undefined) {
    throw new Error('list_reviews 未取得结果');
  }

  const items = page.items.map((item) => scrubReview(ReviewSchema.parse(item)));
  let unseen = 0;
  for (const review of items) {
    if (!seen.has(review.sourceId)) unseen += 1;
    seen.set(review.sourceId, review);
  }

  if (items.length === 0) {
    return {
      text: `无匹配评论（category=${args.category}）。可尝试换平台或减小 offset。total=${page.total}`,
      isError: false,
      newSaved: 0,
      summary: `list_reviews 无匹配评论（total=${page.total}）`,
    };
  }

  return {
    text: JSON.stringify({ total: page.total, unseenInPage: unseen, items }),
    isError: false,
    newSaved: 0,
    summary: `list_reviews 读取 ${items.length} 条，累计已读 ${seen.size} 条，total=${page.total}`,
  };
}

function executeSaveBatch(
  args: unknown,
  seen: Map<string, Review>,
  collected: Map<string, Review>,
  ctx: SubagentExecutionContext,
): ToolOutcome {
  const parsed = SaveBatchArgsSchema.safeParse(args);
  if (!parsed.success) {
    throw new Error(`save_batch 参数不合法：${parsed.error.message}`);
  }

  const added: string[] = [];
  const unknownIds: string[] = [];
  for (const sourceId of parsed.data.sourceIds) {
    const review = seen.get(sourceId);
    if (review === undefined) {
      unknownIds.push(sourceId);
      continue;
    }
    if (!collected.has(review.sourceId)) {
      collected.set(review.sourceId, scrubReview(review));
      added.push(review.sourceId);
    }
  }

  try {
    ctx.blackboard.writeJsonl(REVIEW_SCOUT_AGENT_ID, REVIEWS_FILE, [...collected.values()]);
  } catch (error) {
    for (const id of added) {
      collected.delete(id);
    }
    throw error;
  }

  const note =
    unknownIds.length > 0
      ? `；未在已读取结果中的 sourceId 已忽略 ${unknownIds.length} 个：${unknownIds.slice(0, REVIEW_SCOUT_UNKNOWN_ID_PREVIEW_LIMIT).join(',')}`
      : '';

  return {
    text: `已入库 ${added.length} 条，累计 ${collected.size} 条${note}`,
    isError: false,
    newSaved: added.length,
    summary: `save_batch 入库 ${added.length} 条，累计 ${collected.size} 条`,
  };
}

/**
 * 构造评论与情报采集子 Agent 规格（供 `supervisor` 经 `runSubagent` / `delegate_subagent` 调用）。
 */
export function createReviewScoutSubagentSpec(options: ReviewScoutSpecOptions): SubagentSpec {
  const { toolset, mcp } = options;
  const targetReviewCount = options.targetReviewCount ?? REVIEW_SCOUT_DEFAULT_TARGET_COUNT;
  const systemPrompt = buildSystemPrompt(mcp !== undefined, targetReviewCount);

  return {
    id: REVIEW_SCOUT_AGENT_ID,
    description:
      '评论与情报采集子代理：按品类分页读取评论并脱敏落盘 raw/reviews.jsonl，支持外部只读 MCP（codemode）与自动聚类落盘 raw/clusters.json，返回紧凑聚类摘要。',
    tier: 'cheap',
    maxTurns: REVIEW_SCOUT_MAX_ROUNDS + REVIEW_SCOUT_CLOSING_GRACE_TURNS,
    maxOutputTokens: REVIEW_SCOUT_MAX_OUTPUT_TOKENS,
    compaction: options.compactionPolicy ?? {
      triggerTokens: REVIEW_SCOUT_COMPACT_TRIGGER_TOKENS,
      keepRecentTokens: REVIEW_SCOUT_COMPACT_KEEP_RECENT_TOKENS,
    },
    retrySettings: options.retrySettings ?? {
      enabled: true,
      maxRetries: 1,
      baseDelayMs: LLM_RETRY_DELAYS_MS[0],
      provider: { maxRetries: 0 },
    },
    buildResources: (ctx) => {
      const gaps: string[] = [...(mcp?.gaps ?? [])];
      const { seen, collected } = loadPersistedReviews(ctx, gaps);
      const admitted = new Map<string, AttemptReservation>();
      const summaries: string[] = [];
      let savedThisRound = 0;
      let lowGainStreak = 0;
      let rounds = 0;
      let toolAttempt = 0;
      let closingReason: string | null = null;
      let closingGraceDone = false;
      let fatalError: unknown;
      let extensionApi: ExtensionAPI | undefined;

      const settleTool = async (
        reservation: AttemptReservation,
        status: 'ok' | 'failed',
      ): Promise<void> => {
        try {
          await ctx.ledger.settleAttempt(reservation, {
            status,
            latencyMs: Math.max(0, ctx.clock.now() - reservation.reservedAtMs),
          });
        } catch (error) {
          fatalError ??= error;
          throw error;
        }
      };

      const dispatchTool = async (reservation: AttemptReservation): Promise<void> => {
        try {
          await ctx.ledger.markAttemptDispatching(reservation);
        } catch (error) {
          fatalError ??= error;
          await ctx.ledger.releaseAttempt(reservation, 'tool dispatch transition failed');
          throw error;
        }
      };

      const runTool = async (
        name: string,
        callId: string,
        rawArgs: unknown,
        signal?: AbortSignal,
      ): Promise<{ readonly text: string; readonly isError: boolean }> => {
        const reservation = admitted.get(callId);
        if (reservation === undefined) {
          return { text: '工具调用未通过准入。', isError: true };
        }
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
              toolset,
              ListReviewsArgsSchema.parse(rawArgs),
              seen,
              gaps,
              reservation,
              async (retryNo) => {
                const retry = await ctx.ledger.reserveToolAttempt({
                  node: REVIEW_SCOUT_AGENT_ID,
                  runId: ctx.runId,
                  toolCallId: `${callId}-retry-${retryNo}-${++toolAttempt}`,
                  name,
                  deadlineMs: ctx.deadlineMs,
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
          if (name !== 'list_reviews') {
            await settleTool(reservation, 'failed');
          }
          if (name === 'save_batch') {
            fatalError ??= error;
          }
          const message = scrubPii(error instanceof Error ? error.message : String(error));
          gaps.push(
            `工具 ${name} ${error instanceof BudgetExceededError ? '额度已耗尽' : '执行失败'}：${message}`,
          );
          return { text: `工具执行失败：${message}`, isError: true };
        }

        if (name !== 'list_reviews') {
          await settleTool(reservation, outcome.isError ? 'failed' : 'ok');
        }
        if (outcome.isError) {
          gaps.push(`工具 ${name} 失败：${outcome.text}`);
        }
        savedThisRound += outcome.newSaved;
        summaries.push(outcome.summary);
        return { text: outcome.text, isError: outcome.isError };
      };

      const tools = createScoutTools(runTool);
      const allowedExtraTools = new Set<string>([
        REVIEW_SCOUT_CODEMODE_TOOL,
        ...(mcp?.resourceToolNames ?? []),
      ]);
      const wrappedMcp = mcp === undefined ? undefined : wrapMcpExtension(mcp.extension, gaps);

      const policyAndLifecycleExtension: ExtensionFactory = (pi) => {
        extensionApi = pi;

        const requestClosing = async (gap: string, signal: string): Promise<void> => {
          gaps.push(gap);
          closingReason = gap;
          pi.sendUserMessage(signal, {
            deliverAs: 'steer',
            expandPromptTemplates: false,
          });
          // 让出微任务，确保 AgentSession.sendUserMessage 在 turn_end 返回前完成入队
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        };

        pi.on('session_compact_failed', (event) => {
          if (event.reason === 'manual') return;
          if (ctx.ledger.isExhausted(REVIEW_SCOUT_AGENT_ID) || ctx.clock.now() > ctx.deadlineMs) {
            gaps.push('预算不足，跳过上下文压缩并按已落盘产物收尾');
            closingReason ??= '预算不足，跳过上下文压缩';
          }
        });

        pi.on('tool_call', async ({ toolName, toolCallId, parentToolCallId, input }) => {
          const parent = parentToolCallId !== undefined ? { parentToolCallId } : {};
          if (closingReason !== null || fatalError !== undefined) {
            ctx.recordPolicyBlocked({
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
            const annotations = pi
              .getAllTools()
              .find((candidate) => candidate.name === toolName)?.annotations;
            if (annotations?.readOnlyHint !== true || annotations.destructiveHint === true) {
              gaps.push(`MCP 工具 ${toolName} 未声明只读，已阻断`);
              ctx.recordPolicyBlocked({
                target: 'tool',
                toolName,
                toolCallId,
                ...parent,
                code: 'mcp_not_readonly',
                reason: 'MCP 工具未声明只读，调用已阻断',
              });
              return { block: true, reason: 'MCP 工具未声明只读，已阻断。' };
            }
          } else if (toolName === 'list_reviews' && !ListReviewsArgsSchema.safeParse(input).success) {
            gaps.push('工具 list_reviews 的业务参数校验失败');
            ctx.recordPolicyBlocked({
              target: 'tool',
              toolName,
              toolCallId,
              ...parent,
              code: 'invalid_args',
              reason: '工具 list_reviews 的业务参数校验失败',
            });
            return { block: true, reason: '工具参数不符合 ReviewScout 业务约束。' };
          } else if (toolName === 'save_batch' && !SaveBatchArgsSchema.safeParse(input).success) {
            gaps.push('工具 save_batch 的业务参数校验失败');
            ctx.recordPolicyBlocked({
              target: 'tool',
              toolName,
              toolCallId,
              ...parent,
              code: 'invalid_args',
              reason: '工具 save_batch 的业务参数校验失败',
            });
            return { block: true, reason: '工具参数不符合 ReviewScout 业务约束。' };
          } else if (
            toolName !== 'list_reviews' &&
            toolName !== 'save_batch' &&
            !allowedExtraTools.has(toolName)
          ) {
            gaps.push(`工具 ${toolName} 不在只读白名单中`);
            ctx.recordPolicyBlocked({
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
              node: REVIEW_SCOUT_AGENT_ID,
              runId: ctx.runId,
              toolCallId: `${toolCallId}-${++toolAttempt}`,
              name: toolName,
              deadlineMs: ctx.deadlineMs,
            });
            admitted.set(toolCallId, reservation);
            return undefined;
          } catch (error) {
            if (error instanceof BudgetExceededError) {
              gaps.push(`工具额度已耗尽（${error.dimension}）`);
              ctx.recordPolicyBlocked({
                target: 'tool',
                toolName,
                toolCallId,
                ...parent,
                code: 'tool_budget_exhausted',
                reason: `工具额度已耗尽（${error.dimension}）`,
              });
              return { block: true, reason: `工具额度已耗尽（${error.dimension}）。` };
            }
            fatalError ??= error;
            ctx.recordPolicyBlocked({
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

        // codemode / mcp__* / 资源工具由 Pi 扩展自行执行，在 tool_result 补 dispatching 与结算。
        pi.on('tool_result', async (event) => {
          const reservation = admitted.get(event.toolCallId);
          if (reservation === undefined) return undefined;
          admitted.delete(event.toolCallId);
          try {
            await dispatchTool(reservation);
            await settleTool(reservation, event.isError ? 'failed' : 'ok');
            summaries.push(`${event.toolName} ${event.isError ? '失败' : '完成'}`);
          } catch (error) {
            fatalError ??= error;
          }
          return undefined;
        });

        pi.on('turn_end', async (event) => {
          if (fatalError !== undefined) {
            closingGraceDone = true;
            return;
          }
          if (event.outcome === 'error' || event.outcome === 'aborted') {
            return;
          }
          if (closingReason !== null) {
            // 收尾回合结束后置 shouldStop()=true，防止在 maxTurns 处多计一次超限 gap
            closingGraceDone = true;
            return;
          }
          if (event.toolResults.length === 0) {
            return;
          }

          rounds += 1;
          const before = collected.size - savedThisRound;
          const gain = before === 0 ? 1 : savedThisRound / before;
          lowGainStreak = gain < REVIEW_SCOUT_MARGINAL_GAIN_THRESHOLD ? lowGainStreak + 1 : 0;
          savedThisRound = 0;

          if (collected.size >= targetReviewCount) {
            await requestClosing(
              `已达目标采集量 ${targetReviewCount} 条`,
              '【系统信号】已达到目标采集量。请不要再调用工具，直接汇总你采集到的内容。',
            );
          } else if (lowGainStreak >= REVIEW_SCOUT_MARGINAL_GAIN_STREAK) {
            await requestClosing(
              `边际收益归零：连续 ${REVIEW_SCOUT_MARGINAL_GAIN_STREAK} 轮去重后新增低于 ${REVIEW_SCOUT_MARGINAL_GAIN_THRESHOLD * 100}%，提前终止采集`,
              '【系统信号】最近几轮几乎采集不到新评论，边际收益已归零。请立即停止调用工具，汇总已有数据并结束。',
            );
          } else if (rounds >= REVIEW_SCOUT_MAX_ROUNDS) {
            await requestClosing(
              `已达 ReviewScout 轮次上限 ${REVIEW_SCOUT_MAX_ROUNDS} 轮，已向模型发出汇总收尾信号并保留 ${REVIEW_SCOUT_CLOSING_GRACE_TURNS} 个收尾回合`,
              `【系统信号】已用完 ${REVIEW_SCOUT_MAX_ROUNDS} 轮采集预算。请不要再调用工具，直接汇总已有数据并结束本次采集。`,
            );
          }
        });
      };

      return {
        systemPrompt,
        tools,
        toolNames: [...tools.map((tool) => tool.name), REVIEW_SCOUT_CODEMODE_TOOL],
        extensions: [
          ...(wrappedMcp === undefined ? [] : [wrappedMcp.extension]),
          createCodemodeExtension({ models: false, mode: 'on' }),
          policyAndLifecycleExtension,
        ],
        compactionAnchor: () => {
          const recentSummaries = summaries.slice(-REVIEW_SCOUT_RECENT_TOOL_SUMMARIES);
          return [
            `任务指令：${ctx.task}`,
            `目标采集条数：${targetReviewCount}`,
            `已落盘进度：已入库 ${collected.size} 条评论（raw/${REVIEWS_FILE}）`,
            ...(recentSummaries.length > 0
              ? [`最近工具记录：${recentSummaries.join('；')}`]
              : []),
          ].join('\n');
        },
        shouldStop: () => closingGraceDone || fatalError !== undefined,
        formatOutput: (outcome) => {
          if (fatalError !== undefined) {
            throw fatalError;
          }
          if (mcp !== undefined) {
            const registered = new Set(
              (extensionApi?.getAllTools() ?? []).map((tool) => tool.name),
            );
            for (const { server, prefix } of mcp.serverNamespaces) {
              const hasTools = [...registered].some((name) => name.startsWith(prefix));
              if (!hasTools) {
                gaps.push(
                  `MCP ${server} 未提供任何可用工具（连接失败或未声明只读），本次未使用该服务的外部数据`,
                );
              }
            }
          }

          if (collected.size === 0) {
            gaps.push('本次采集未获得任何可用评论，下游分析将缺少原始数据');
            ctx.blackboard.writeJsonl(REVIEW_SCOUT_AGENT_ID, REVIEWS_FILE, []);
          }

          const reviews = [...collected.values()];
          const clusters = clusterReviews(reviews);
          ctx.blackboard.writeJson(REVIEW_SCOUT_AGENT_ID, CLUSTERS_FILE, clusters);

          const mergedGaps = [...new Set([...gaps, ...outcome.gaps])];
          return renderCompactClusterSummary(reviews, clusters, mergedGaps);
        },
        cleanup: async () => {
          await wrappedMcp?.closeMcp();
          for (const [id, reservation] of admitted) {
            try {
              await ctx.ledger.releaseAttempt(reservation, `tool ${id} did not dispatch`);
            } catch (error) {
              const message = scrubPii(error instanceof Error ? error.message : String(error));
              gaps.push(`释放未派发工具预扣失败（${id}）：${message}`);
            }
          }
          admitted.clear();
        },
      };
    },
  };
}
