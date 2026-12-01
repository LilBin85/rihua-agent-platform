import { randomUUID } from 'node:crypto';
import type { AgentMessage, AgentToolResult } from '@earendil-works/pi-agent-core';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import {
  DefaultResourceLoader,
  SessionManager,
  createAgentSession,
  defineTool,
  type ExtensionFactory,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { z } from 'zod';
import { systemClock, type Blackboard, type Clock } from '../blackboard.js';
import { evaluateBudget } from '../budget-guard.js';
import {
  FIRST_ROUND,
  LLM_RETRY_DELAYS_MS,
  SUBAGENT_DEFAULT_MAX_OUTPUT_TOKENS,
  SUBAGENT_MAX_DEPTH,
  SUBAGENT_MAX_PARALLEL,
  SUBAGENT_MAX_RESULT_CHARS,
  SUBAGENT_TOOL_NAME,
} from '../constants.js';
import { BudgetExceededError, type AttemptReservation, type Ledger } from '../ledger.js';
import type { LlmProvider, ModelTier, NodeName, PlatformEvent } from '../types.js';
import {
  createCompactionDisabledExtension,
  createCompactionGuardExtension,
  resolveCompactionSettings,
  type HarnessCompactionPolicy,
} from './compaction.js';
import { resolveHarnessRuntimeBinding } from './model-runtime.js';
import { wrapAgentStreamWithBudget } from './request-budget.js';
import {
  createHarnessSettingsManager,
  type HarnessRetrySettingsOverride,
} from './structured-turn.js';
import {
  attachSessionTraceRecorder,
  type PolicyBlockedInput,
} from './trace-recorder.js';

/**
 * 进程内通用 Subagent 委托底座（M9-1）：
 * - 零业务逻辑（R-LAY-01），仅依赖 Pi SDK 公开导出（R-ENV-06），零 any（R-TYP-01）；
 * - 强制 Depth = 1 防递归约束：仅顶层编排器可持有委托工具，子代理不可再委托；
 * - 父子 AgentSession 共享同一份 Blackboard、Ledger 预扣账本与 Trace 时间线（含 parentRunId / parentToolCallId）。
 */

export type SubagentTool = ReturnType<typeof defineTool>;

export class SubagentRecursionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SubagentRecursionError';
  }
}

export interface SubagentSessionOutcome {
  readonly finalText: string;
  readonly turns: number;
  readonly gaps: readonly string[];
  readonly budgetExhausted: boolean;
  readonly errorMessage?: string;
}

export interface SubagentSessionResources {
  readonly systemPrompt: string;
  readonly tools?: readonly SubagentTool[];
  readonly toolNames?: readonly string[];
  readonly extensions?: readonly ExtensionFactory[];
  readonly compactionAnchor?: () => string | undefined;
  readonly formatOutput?: (outcome: SubagentSessionOutcome) => string | Promise<string>;
  readonly shouldStop?: () => boolean;
  readonly cleanup?: () => void | Promise<void>;
}

export interface SubagentExecutionContext {
  readonly subagentId: NodeName;
  readonly runId: string;
  readonly parentRunId: string;
  readonly parentToolCallId: string;
  readonly depth: number;
  readonly task: string;
  readonly context?: string;
  readonly round: number;
  readonly blackboard: Blackboard;
  readonly ledger: Ledger;
  readonly clock: Clock;
  readonly cwd: string;
  readonly deadlineMs: number;
  readonly recordPolicyBlocked: (input: PolicyBlockedInput) => void;
  readonly signal?: AbortSignal;
}

export interface SubagentSpec {
  readonly id: NodeName;
  readonly description: string;
  readonly tier: ModelTier;
  readonly maxTurns: number;
  readonly maxOutputTokens?: number;
  readonly compaction?: HarnessCompactionPolicy;
  readonly retrySettings?: HarnessRetrySettingsOverride;
  readonly buildResources: (
    ctx: SubagentExecutionContext,
  ) => SubagentSessionResources | Promise<SubagentSessionResources>;
}

export interface SubagentRunOptions {
  readonly task: string;
  readonly context?: string;
  readonly parentRunId: string;
  readonly parentToolCallId: string;
  readonly depth?: number;
  readonly runId?: string;
  readonly round?: number;
  readonly cwd?: string;
  readonly deadlineMs?: number;
  readonly provider: LlmProvider;
  readonly blackboard: Blackboard;
  readonly ledger: Ledger;
  readonly clock?: Clock;
  readonly signal?: AbortSignal;
}

export interface SubagentRunResult {
  readonly agent: NodeName;
  readonly runId: string;
  readonly status: 'ok' | 'degraded' | 'failed';
  readonly output: string;
  readonly truncated: boolean;
  readonly turns: number;
  readonly gaps: readonly string[];
  readonly errorMessage?: string;
}

export interface DelegateSubagentToolOptions {
  readonly specs: readonly SubagentSpec[];
  readonly parentNode: NodeName;
  readonly parentRunId: string;
  readonly parentDepth?: number;
  readonly provider: LlmProvider;
  readonly blackboard: Blackboard;
  readonly ledger: Ledger;
  readonly clock?: Clock;
  readonly cwd?: string;
  readonly round?: number;
  readonly deadlineMs?: number;
  readonly onPolicyBlocked?: (input: PolicyBlockedInput) => void;
  readonly onSubagentResult?: (result: SubagentRunResult) => void;
}

export interface DelegateToolDetails {
  readonly mode: 'single' | 'parallel' | 'blocked' | 'invalid';
  readonly results: readonly SubagentRunResult[];
  readonly isError: boolean;
}

export type DelegateExecutor = (
  toolCallId: string,
  rawArgs: unknown,
  signal?: AbortSignal,
) => Promise<AgentToolResult<DelegateToolDetails>>;

const DelegateItemSchema = z.object({
  agent: z.string().min(1),
  task: z.string().min(1),
  context: z.string().min(1).optional(),
});

const DelegateArgsSchema = z.object({
  agent: z.string().min(1).optional(),
  task: z.string().min(1).optional(),
  context: z.string().min(1).optional(),
  parallel: z.array(DelegateItemSchema).min(1).optional(),
});

const DELEGATE_PARAMETERS = Type.Object(
  {
    agent: Type.Optional(Type.String({ minLength: 1, description: '单派模式目标子代理标识' })),
    task: Type.Optional(Type.String({ minLength: 1, description: '交给子代理执行的具体任务指令' })),
    context: Type.Optional(Type.String({ minLength: 1, description: '可选前置背景或上一步已核验摘要' })),
    parallel: Type.Optional(
      Type.Array(
        Type.Object(
          {
            agent: Type.String({ minLength: 1 }),
            task: Type.String({ minLength: 1 }),
            context: Type.Optional(Type.String({ minLength: 1 })),
          },
          { additionalProperties: false },
        ),
        { minItems: 1, maxItems: SUBAGENT_MAX_PARALLEL, description: '并发派发多路独立子任务' },
      ),
    ),
  },
  { additionalProperties: false },
);

function findLatestAssistantMessage(messages: readonly AgentMessage[]): AssistantMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'assistant') return message;
  }
  return undefined;
}

function assistantTextOf(message: AssistantMessage | undefined): string {
  if (message === undefined) return '';
  return message.content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('')
    .trim();
}

function buildSubagentPrompt(task: string, context: string | undefined): string {
  if (context === undefined || context.trim().length === 0) return task;
  return `任务：\n${task}\n\n已知上下文：\n${context}`;
}

function truncateSubagentOutput(rawOutput: string): {
  readonly output: string;
  readonly truncated: boolean;
} {
  if (rawOutput.length <= SUBAGENT_MAX_RESULT_CHARS) {
    return { output: rawOutput, truncated: false };
  }
  const notice = '\n\n[内容过长，已确定性截断]';
  const limit = Math.max(0, SUBAGENT_MAX_RESULT_CHARS - notice.length);
  return {
    output: `${rawOutput.slice(0, limit)}${notice}`,
    truncated: true,
  };
}

function containsDelegationTool(resources: SubagentSessionResources): boolean {
  const inCustomTools = (resources.tools ?? []).some((tool) => tool.name === SUBAGENT_TOOL_NAME);
  const inToolNames = (resources.toolNames ?? []).includes(SUBAGENT_TOOL_NAME);
  return inCustomTools || inToolNames;
}

function appendLifecycleEvent(
  blackboard: Blackboard,
  clock: Clock,
  input: {
    readonly name: 'subagent.dispatched' | 'subagent.completed';
    readonly node: NodeName;
    readonly round: number;
    readonly guards: PlatformEvent['guards'];
    readonly reason: string;
  },
): void {
  blackboard.appendEvent({
    v: 1,
    ts: new Date(clock.now()).toISOString(),
    name: input.name,
    taskId: blackboard.taskId,
    node: input.node,
    round: input.round,
    from: input.node,
    to: input.node,
    guards: input.guards,
    reason: input.reason,
  });
}

/**
 * 在当前进程内拉起一个隔离的 Pi `AgentSession` 执行子任务：
 * 共享 Blackboard、Ledger 与 Trace 时间线，同时强制执行 Depth=1 防递归与轮次守卫。
 */
export async function runSubagent(
  spec: SubagentSpec,
  options: SubagentRunOptions,
): Promise<SubagentRunResult> {
  const depth = options.depth ?? 1;
  if (depth > SUBAGENT_MAX_DEPTH) {
    throw new SubagentRecursionError(
      `禁止递归委托子代理（subagent=${spec.id}, depth=${depth}, maxDepth=${SUBAGENT_MAX_DEPTH}）`,
    );
  }
  if (!Number.isInteger(spec.maxTurns) || spec.maxTurns <= 0) {
    throw new Error(`非法的子代理轮次上限（${spec.id}: ${spec.maxTurns}）`);
  }

  const clock = options.clock ?? systemClock;
  const { blackboard, ledger } = options;
  const subRunId = options.runId ?? randomUUID();
  const round = options.round ?? FIRST_ROUND;
  const cwd = options.cwd ?? blackboard.taskDir;
  const nodeLimit = ledger.limitOf(spec.id);
  const deadlineMs = Math.min(
    options.deadlineMs ?? Number.POSITIVE_INFINITY,
    clock.now() + nodeLimit.wallclockMs,
  );

  const policyHook: { record?: (input: PolicyBlockedInput) => void } = {};
  const resources = await spec.buildResources({
    subagentId: spec.id,
    runId: subRunId,
    parentRunId: options.parentRunId,
    parentToolCallId: options.parentToolCallId,
    depth,
    task: options.task,
    ...(options.context !== undefined ? { context: options.context } : {}),
    round,
    blackboard,
    ledger,
    clock,
    cwd,
    deadlineMs,
    recordPolicyBlocked: (input) => {
      policyHook.record?.(input);
    },
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });

  if (containsDelegationTool(resources)) {
    await resources.cleanup?.();
    throw new SubagentRecursionError(
      `子代理 ${spec.id} 不得注册委托工具 ${SUBAGENT_TOOL_NAME}（Depth=${SUBAGENT_MAX_DEPTH} 硬约束）`,
    );
  }

  const gaps: string[] = [];
  let turns = 0;
  let budgetExhausted = false;
  let executionErrorMessage: string | undefined;
  let pendingClockSleepMs = 0;
  let traceUnsubscribe: (() => void) | undefined;
  let retryUnsubscribe: (() => void) | undefined;
  let abortCleanup: (() => void) | undefined;
  let disposeSession: (() => void) | undefined;

  try {
    const binding = await resolveHarnessRuntimeBinding(options.provider, {
      node: spec.id,
      isBudgetWarning: () =>
        evaluateBudget(ledger.usedOf(spec.id), ledger.limitOf(spec.id)).level === 'warning',
    });

    const delegateBackoffToClock =
      clock !== systemClock && spec.retrySettings?.baseDelayMs === undefined;
    const effectiveRetrySettings: HarnessRetrySettingsOverride | undefined =
      delegateBackoffToClock
        ? { ...spec.retrySettings, baseDelayMs: 0 }
        : spec.retrySettings;
    const compactionSettings =
      spec.compaction !== undefined ? resolveCompactionSettings(spec.compaction) : undefined;
    const settingsManager = createHarnessSettingsManager(
      effectiveRetrySettings,
      false,
      compactionSettings,
    );

    const compactionExtension =
      spec.compaction !== undefined
        ? createCompactionGuardExtension({
            ledger,
            node: spec.id,
            clock,
            deadlineMs,
            buildAnchorBlock: resources.compactionAnchor,
          })
        : createCompactionDisabledExtension();

    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir: cwd,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPromptOverride: () => resources.systemPrompt,
      appendSystemPromptOverride: () => [],
      extensionFactories: [
        compactionExtension,
        (pi) => {
          pi.on('before_agent_start', () => ({ systemPrompt: resources.systemPrompt }));
        },
        ...(resources.extensions ?? []),
      ],
    });
    await resourceLoader.reload();

    const tools = resources.tools ?? [];
    const toolNames = resources.toolNames ?? tools.map((tool) => tool.name);
    const { sessionDir, sessionFile } = blackboard.sessionFileFor(spec.id, round, subRunId);
    const initialSelection = binding.getModelForTier(spec.tier);
    const { session } = await createAgentSession({
      cwd,
      modelRuntime: binding.modelRuntime,
      model: initialSelection.model,
      thinkingLevel: initialSelection.thinkingLevel,
      ...(toolNames.length === 0
        ? { noTools: 'all' as const, tools: [] }
        : {
            tools: [...toolNames],
            ...(tools.length > 0 ? { customTools: [...tools] } : {}),
          }),
      resourceLoader,
      settingsManager,
      sessionManager: SessionManager.open(sessionFile, sessionDir, cwd),
    });
    disposeSession = () => session.dispose();

    const trace = attachSessionTraceRecorder(session, {
      blackboard,
      clock,
      node: spec.id,
      runId: subRunId,
      round,
      parentRunId: options.parentRunId,
      parentToolCallId: options.parentToolCallId,
      getRequestId: () => `${subRunId}-turn-${turns + 1}`,
    });
    traceUnsubscribe = trace.unsubscribe;
    policyHook.record = trace.recordPolicyBlocked;

    retryUnsubscribe = session.subscribe((event) => {
      if (event.type !== 'auto_retry_start') return;
      if (delegateBackoffToClock) {
        const plannedDelayMs =
          LLM_RETRY_DELAYS_MS[event.attempt - 1] ??
          LLM_RETRY_DELAYS_MS[0] * 2 ** Math.max(0, event.attempt - 1);
        pendingClockSleepMs = plannedDelayMs;
        gaps.push(
          `子代理模型调用失败（${event.errorMessage}）：${plannedDelayMs}ms 后第 ${event.attempt} 次重试`,
        );
        return;
      }
      gaps.push(
        `子代理模型调用失败（${event.errorMessage}）：${event.delayMs}ms 后第 ${event.attempt} 次重试`,
      );
    });

    if (options.signal !== undefined) {
      if (options.signal.aborted) {
        void session.abort();
      } else {
        const onAbort = () => {
          void session.abort();
        };
        options.signal.addEventListener('abort', onAbort, { once: true });
        abortCleanup = () => options.signal?.removeEventListener('abort', onAbort);
      }
    }

    appendLifecycleEvent(blackboard, clock, {
      name: 'subagent.dispatched',
      node: spec.id,
      round,
      guards: { status: true, budget: true, schema: true, wallclock: true },
      reason: `开始执行子代理 ${spec.id}（runId=${subRunId}）`,
    });

    session.agent.toolExecution = 'sequential';
    session.agent.streamFunction = wrapAgentStreamWithBudget(session.agent.streamFunction, {
      ledger,
      clock,
      node: spec.id,
      runId: subRunId,
      round,
      parentRunId: options.parentRunId,
      parentToolCallId: options.parentToolCallId,
      deadlineMs,
      requestedMaxOutputTokens: spec.maxOutputTokens ?? SUBAGENT_DEFAULT_MAX_OUTPUT_TOKENS,
      getRequestId: () => `${subRunId}-turn-${turns + 1}`,
      beforeAttempt: delegateBackoffToClock
        ? async () => {
            if (pendingClockSleepMs > 0) {
              const delayMs = pendingClockSleepMs;
              pendingClockSleepMs = 0;
              await clock.sleep(delayMs);
            }
          }
        : undefined,
      onBudgetRejected: (error) => {
        budgetExhausted = true;
        gaps.push(`子代理模型预算耗尽（${error.dimension}）`);
      },
    });

    const previousFinishTurn = session.agent.finishTurn;
    session.agent.finishTurn = async (turn, signal) => {
      const decision = await previousFinishTurn?.(turn, signal);
      turns += 1;
      if (budgetExhausted) return { action: 'end' };
      if (turn.message.stopReason === 'error' || turn.message.stopReason === 'aborted') {
        return { action: 'end' };
      }
      if (resources.shouldStop?.()) return { action: 'end' };
      if (turns >= spec.maxTurns) {
        if (turn.toolResults.length > 0) {
          gaps.push(`子代理 ${spec.id} 达到 ${spec.maxTurns} 轮上限，已结束执行`);
        }
        return { action: 'end' };
      }
      return decision ?? undefined;
    };

    await session.bindExtensions({});
    await session.prompt(buildSubagentPrompt(options.task, options.context), {
      expandPromptTemplates: false,
    });

    const lastAssistant = findLatestAssistantMessage(session.messages);
    const finalText = assistantTextOf(lastAssistant);
    if (session.agent.state.errorMessage) {
      executionErrorMessage = session.agent.state.errorMessage;
    } else if (lastAssistant?.stopReason === 'error' || lastAssistant?.stopReason === 'aborted') {
      executionErrorMessage =
        lastAssistant.errorMessage ?? `子代理请求失败（${lastAssistant.stopReason}）`;
    }
    if (executionErrorMessage !== undefined && !budgetExhausted) {
      gaps.push(`子代理执行异常：${executionErrorMessage}`);
    }

    const formatted =
      resources.formatOutput !== undefined
        ? await resources.formatOutput({
            finalText,
            turns,
            gaps: [...gaps],
            budgetExhausted,
            ...(executionErrorMessage !== undefined ? { errorMessage: executionErrorMessage } : {}),
          })
        : finalText;

    const { output, truncated } = truncateSubagentOutput(formatted);
    if (truncated) {
      gaps.push(`子代理输出超过 ${SUBAGENT_MAX_RESULT_CHARS} 字符，已确定性截断`);
    }

    const status: SubagentRunResult['status'] =
      executionErrorMessage !== undefined && output.length === 0
        ? 'failed'
        : gaps.length > 0 || budgetExhausted || executionErrorMessage !== undefined
          ? 'degraded'
          : 'ok';

    appendLifecycleEvent(blackboard, clock, {
      name: 'subagent.completed',
      node: spec.id,
      round,
      guards: {
        status: status !== 'failed',
        budget: !budgetExhausted,
        schema: true,
        wallclock: clock.now() <= deadlineMs,
      },
      reason: `完成子代理 ${spec.id}（status=${status}, turns=${turns}）`,
    });

    return {
      agent: spec.id,
      runId: subRunId,
      status,
      output,
      truncated,
      turns,
      gaps,
      ...(executionErrorMessage !== undefined ? { errorMessage: executionErrorMessage } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    gaps.push(`子代理运行异常：${message}`);
    appendLifecycleEvent(blackboard, clock, {
      name: 'subagent.completed',
      node: spec.id,
      round,
      guards: {
        status: false,
        budget: !budgetExhausted,
        schema: true,
        wallclock: clock.now() <= deadlineMs,
      },
      reason: `子代理 ${spec.id} 执行失败（turns=${turns}）`,
    });
    return {
      agent: spec.id,
      runId: subRunId,
      status: 'failed',
      output: '',
      truncated: false,
      turns,
      gaps,
      errorMessage: message,
    };
  } finally {
    abortCleanup?.();
    traceUnsubscribe?.();
    retryUnsubscribe?.();
    disposeSession?.();
    await resources.cleanup?.();
  }
}

interface DelegateCallItem {
  readonly agent: NodeName;
  readonly task: string;
  readonly context?: string;
}

type ParsedDelegateCall =
  | { readonly ok: true; readonly mode: 'single' | 'parallel'; readonly items: readonly DelegateCallItem[] }
  | { readonly ok: false; readonly message: string };

function parseDelegateRequest(
  rawArgs: unknown,
  specMap: ReadonlyMap<NodeName, SubagentSpec>,
): ParsedDelegateCall {
  const parsed = DelegateArgsSchema.safeParse(rawArgs);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((issue) => issue.message).join('；');
    return { ok: false, message: `委托参数不合法：${detail}` };
  }

  const data = parsed.data;
  const hasParallel = data.parallel !== undefined;
  const hasSingleField = data.agent !== undefined || data.task !== undefined || data.context !== undefined;

  if (hasParallel && hasSingleField) {
    return { ok: false, message: '不能同时指定单派字段（agent/task）与并发数组（parallel）' };
  }
  if (!hasParallel && (data.agent === undefined || data.task === undefined)) {
    return { ok: false, message: '单派模式必须同时提供 agent 与 task，或改用 parallel 并发数组' };
  }

  const mode: 'single' | 'parallel' = hasParallel ? 'parallel' : 'single';
  const items: DelegateCallItem[] = hasParallel
    ? data.parallel!
    : [{ agent: data.agent!, task: data.task!, ...(data.context !== undefined ? { context: data.context } : {}) }];

  if (items.length > SUBAGENT_MAX_PARALLEL) {
    return {
      ok: false,
      message: `并发委托数量超限（${items.length} > ${SUBAGENT_MAX_PARALLEL}），请拆分批次调用`,
    };
  }

  const available = [...specMap.keys()].join('、');
  for (const item of items) {
    if (!specMap.has(item.agent)) {
      return {
        ok: false,
        message: `未知子代理：${item.agent}（可用子代理：${available}）`,
      };
    }
  }

  return { ok: true, mode, items };
}

function formatSingleResultText(result: SubagentRunResult): string {
  if (result.status === 'failed') {
    const detail = result.errorMessage ?? (result.gaps.join('；') || '未产出可用结果');
    return `[agent=${result.agent} status=failed]\n执行失败：${detail}`;
  }
  const parts = [`[agent=${result.agent} status=${result.status}]`, result.output || '（无文本输出）'];
  if (result.gaps.length > 0) {
    parts.push('', '[缺口与提醒]', ...result.gaps.map((gap) => `- ${gap}`));
  }
  return parts.join('\n');
}

function formatDelegateToolText(
  mode: 'single' | 'parallel',
  results: readonly SubagentRunResult[],
): string {
  if (mode === 'single' && results.length === 1) {
    return formatSingleResultText(results[0]!);
  }
  return results
    .map((result, index) => `### 子任务 #${index + 1}\n${formatSingleResultText(result)}`)
    .join('\n\n');
}

/**
 * 构造无宿主要求的委托执行器（供 `createDelegateSubagentTool` 与隔离单测共用）。
 */
export function createDelegateExecutor(options: DelegateSubagentToolOptions): {
  readonly specSummary: string;
  readonly execute: DelegateExecutor;
} {
  const specMap = new Map<NodeName, SubagentSpec>();
  for (const spec of options.specs) {
    if (specMap.has(spec.id)) {
      throw new Error(`重复注册的子代理标识：${spec.id}`);
    }
    specMap.set(spec.id, spec);
  }
  if (specMap.size === 0) {
    throw new Error('createDelegateSubagentTool 至少需要一个 SubagentSpec');
  }

  const clock = options.clock ?? systemClock;
  const parentDepth = options.parentDepth ?? 0;
  const specSummary = options.specs
    .map((spec) => `- ${spec.id}: ${spec.description}`)
    .join('\n');

  const execute: DelegateExecutor = async (toolCallId, rawArgs, signal) => {
    if (parentDepth >= SUBAGENT_MAX_DEPTH) {
      const reason = `当前层级（depth=${parentDepth}）已达委托上限（${SUBAGENT_MAX_DEPTH}），禁止再次委托`;
      options.onPolicyBlocked?.({
        target: 'tool',
        toolName: SUBAGENT_TOOL_NAME,
        toolCallId,
        code: 'subagent_depth_exceeded',
        reason,
      });
      return {
        content: [{ type: 'text' as const, text: reason }],
        details: { mode: 'blocked', results: [], isError: true },
        isError: true,
      };
    }

    const parsed = parseDelegateRequest(rawArgs, specMap);
    if (!parsed.ok) {
      return {
        content: [{ type: 'text' as const, text: parsed.message }],
        details: { mode: 'invalid', results: [], isError: true },
        isError: true,
      };
    }

    let reservation: AttemptReservation;
    try {
      reservation = await options.ledger.reserveToolAttempt({
        node: options.parentNode,
        runId: options.parentRunId,
        toolCallId,
        name: SUBAGENT_TOOL_NAME,
        deadlineMs: options.deadlineMs,
      });
    } catch (error) {
      if (error instanceof BudgetExceededError) {
        const reason = `委托工具额度已耗尽（${error.dimension}）`;
        options.onPolicyBlocked?.({
          target: 'tool',
          toolName: SUBAGENT_TOOL_NAME,
          toolCallId,
          code: 'tool_budget_exhausted',
          reason,
        });
        return {
          content: [{ type: 'text' as const, text: `${reason}。` }],
          details: { mode: parsed.mode, results: [], isError: true },
          isError: true,
        };
      }
      throw error;
    }

    try {
      await options.ledger.markAttemptDispatching(reservation);
    } catch (error) {
      await options.ledger.releaseAttempt(reservation, 'delegate tool dispatch marker failed');
      throw error;
    }

    const runOne = async (item: DelegateCallItem): Promise<SubagentRunResult> => {
      const spec = specMap.get(item.agent)!;
      try {
        return await runSubagent(spec, {
          task: item.task,
          ...(item.context !== undefined ? { context: item.context } : {}),
          parentRunId: options.parentRunId,
          parentToolCallId: toolCallId,
          depth: parentDepth + 1,
          ...(options.round !== undefined ? { round: options.round } : {}),
          ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
          ...(options.deadlineMs !== undefined ? { deadlineMs: options.deadlineMs } : {}),
          provider: options.provider,
          blackboard: options.blackboard,
          ledger: options.ledger,
          clock,
          ...(signal !== undefined ? { signal } : {}),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          agent: spec.id,
          runId: '',
          status: 'failed',
          output: '',
          truncated: false,
          turns: 0,
          gaps: [`子代理派发失败：${message}`],
          errorMessage: message,
        };
      }
    };

    const results =
      parsed.mode === 'single'
        ? [await runOne(parsed.items[0]!)]
        : await Promise.all(parsed.items.map((item) => runOne(item)));

    const allFailed = results.every((result) => result.status === 'failed');
    await options.ledger.settleAttempt(reservation, {
      status: allFailed ? 'failed' : 'ok',
      name: SUBAGENT_TOOL_NAME,
      latencyMs: Math.max(0, clock.now() - reservation.reservedAtMs),
    });

    for (const result of results) {
      options.onSubagentResult?.(result);
    }

    return {
      content: [{ type: 'text' as const, text: formatDelegateToolText(parsed.mode, results) }],
      details: { mode: parsed.mode, results, isError: allFailed },
      ...(allFailed ? { isError: true } : {}),
    };
  };

  return { specSummary, execute };
}

/**
 * 构造供主控编排器使用的 `delegate_subagent` 工具（支持单派与有限并发，共享账本预扣与父子 Trace）。
 */
export function createDelegateSubagentTool(options: DelegateSubagentToolOptions) {
  const { specSummary, execute } = createDelegateExecutor(options);
  return defineTool<typeof DELEGATE_PARAMETERS, DelegateToolDetails>({
    name: SUBAGENT_TOOL_NAME,
    label: SUBAGENT_TOOL_NAME,
    description: [
      `将独立子任务委托给专职子代理执行（单派 { agent, task } 或并发 { parallel: [...] }，并发上限 ${SUBAGENT_MAX_PARALLEL}）。`,
      '可用子代理：',
      specSummary,
    ].join('\n'),
    parameters: DELEGATE_PARAMETERS,
    execute: (toolCallId, rawArgs, signal) => execute(toolCallId, rawArgs, signal),
  });
}
