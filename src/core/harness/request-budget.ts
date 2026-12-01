import { randomUUID } from 'node:crypto';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import {
  createAssistantMessageEventStream,
  getSystemMessageText,
  renderSystemMessageUpdate,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type TranscriptContext,
  type Usage,
} from '@earendil-works/pi-ai';
import type { Clock } from '../blackboard.js';
import { estimateMessageTokens, estimateTokens } from '../context-budget.js';
import {
  BudgetExceededError,
  type AttemptReservation,
  type Ledger,
} from '../ledger.js';
import { calculateCnyCost, estimateMaxCnyCost } from '../llm-provider.js';
import type { NodeName } from '../types.js';
import { createNonRetryableBudgetErrorStream } from './model-runtime.js';

/**
 * 唯一 Provider-Dispatch 请求预算包装器（M7-1 §8.3）：
 * 挂载于公开 `session.agent.streamFunction`，统一拦截首次请求与每次 Agent-level retry：
 * 1. 短锁 1：按规范化上下文估算输入 token，检查额度并写入 `reserved` 后立即释放锁；
 * 2. 短锁 2：调用底层流之前写入 `dispatching` 标记并立即释放锁，绝不跨网络持锁；
 * 3. 无锁执行底层 `baseStreamFn`（注入钳制后的 `maxTokens`）；
 * 4. 短锁 3：在向消费方推送终态事件前按 `attemptId` 幂等单次结算 `ledger.jsonl` 与 `settled`。
 */

const FALLBACK_MODEL_MAX_TOKENS = 16_384;

export interface RequestBudgetAttemptRecord {
  readonly attemptId: string;
  readonly requestId: string;
  readonly modelId: string;
  readonly estimatedInputTokens: number;
  readonly maxOutputTokens?: number;
  readonly budgetTokens?: number;
  readonly estimatedCostCNY?: number;
  readonly status: 'settled_ok' | 'settled_failed' | 'rejected_budget' | 'released_aborted';
  readonly usageEstimated?: boolean;
  readonly overrun?: boolean;
}

export interface WrapAgentStreamBudgetDeps {
  readonly ledger: Ledger;
  readonly clock: Clock;
  readonly node: NodeName;
  readonly runId: string;
  readonly round?: number;
  readonly parentRunId?: string;
  readonly parentToolCallId?: string;
  readonly operationName?: string;
  readonly getRequestId?: () => string;
  readonly deadlineMs?: number;
  readonly minOutputTokens?: number;
  readonly requestedMaxOutputTokens?: number;
  readonly beforeAttempt?: () => void | Promise<void>;
  readonly onBudgetRejected?: (error: BudgetExceededError) => void;
  readonly onAttemptComplete?: (record: RequestBudgetAttemptRecord) => void;
  /** 测试专用钩子：短锁 1 reserved 落盘释放锁后触发（用于模拟崩溃点 A 或并发争抢）。 */
  readonly afterReserved?: (reservation: AttemptReservation) => void | Promise<void>;
  /** 测试专用钩子：短锁 2 dispatching 落盘释放锁后触发（用于模拟崩溃点 B）。 */
  readonly afterDispatching?: (reservation: AttemptReservation) => void | Promise<void>;
  /** 测试专用钩子：短锁 3a 写入账本释放锁后、短锁 3b 写入 settled 前触发（用于模拟崩溃点 C）。 */
  readonly afterLedgerAppend?: (reservation: AttemptReservation) => void | Promise<void>;
}

/**
 * 估算规范化 TranscriptContext 的总输入 token（含折叠在 system 消息 sections/toolsAdded 中的提示词）。
 */
export function estimateTranscriptInputTokens(context: TranscriptContext): number {
  let sum = 0;
  let systemIndex = 0;
  for (const message of context.messages) {
    if (message.role === 'system') {
      const renderedText =
        systemIndex === 0 ? getSystemMessageText(message) : renderSystemMessageUpdate(message);
      systemIndex += 1;
      const toolJson =
        message.toolsAdded && message.toolsAdded.length > 0
          ? JSON.stringify(message.toolsAdded)
          : '';
      sum += estimateTokens(`${renderedText}${toolJson}`);
      continue;
    }
    if (message.role === 'assistant') {
      let thinkingText = '';
      for (const block of message.content) {
        if (block.type === 'thinking') thinkingText += block.thinking;
      }
      sum += estimateMessageTokens(message) + (thinkingText.length > 0 ? estimateTokens(thinkingText) : 0);
      continue;
    }
    sum += estimateMessageTokens(message);
  }
  return Math.max(1, sum);
}

function createZeroUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function createAbortedStream(model: Model<Api>, messageText: string): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const abortedMessage: AssistantMessage = {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: createZeroUsage(),
    stopReason: 'aborted',
    errorMessage: messageText,
    timestamp: Date.now(),
  };
  queueMicrotask(() => {
    stream.push({ type: 'error', reason: 'aborted', error: abortedMessage });
    stream.end(abortedMessage);
  });
  return stream;
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function hasReliableCompletionUsage(model: Model<Api>, usage: Usage | undefined): usage is Usage {
  if (usage === undefined) return false;
  if (
    !isFiniteNonNegative(usage.input) ||
    !isFiniteNonNegative(usage.output) ||
    !isFiniteNonNegative(usage.totalTokens)
  ) {
    return false;
  }
  const isZeroPricedModel = model.cost.input === 0 && model.cost.output === 0;
  if (isZeroPricedModel) return true;
  return usage.totalTokens > 0;
}

function extractPartialUsage(
  model: Model<Api>,
  usage: Usage | undefined,
): {
  readonly tokens: number;
  readonly costCNY: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheRead?: number;
} {
  if (usage === undefined) {
    return { tokens: 0, costCNY: 0 };
  }
  const input = isFiniteNonNegative(usage.input) ? Math.floor(usage.input) : 0;
  const output = isFiniteNonNegative(usage.output) ? Math.floor(usage.output) : 0;
  const cacheRead = isFiniteNonNegative(usage.cacheRead) ? Math.floor(usage.cacheRead) : 0;
  const cacheWrite = isFiniteNonNegative(usage.cacheWrite) ? Math.floor(usage.cacheWrite) : 0;
  const rawTotal = isFiniteNonNegative(usage.totalTokens)
    ? Math.floor(usage.totalTokens)
    : input + output + cacheRead + cacheWrite;
  const tokens = Math.max(0, rawTotal);
  const costCNY =
    tokens > 0
      ? calculateCnyCost(model.id, { input, output, cacheRead, cacheWrite })
      : 0;
  return {
    tokens,
    costCNY,
    ...(tokens > 0 ? { inputTokens: input, outputTokens: output, cacheRead } : {}),
  };
}

/**
 * 包装 `session.agent.streamFunction`，强制执行单次尝试预扣、短锁派发与幂等账本结算。
 */
export function wrapAgentStreamWithBudget(
  baseStreamFn: StreamFn,
  deps: WrapAgentStreamBudgetDeps,
): StreamFn {
  return async (model, context, options) => {
    if (deps.beforeAttempt !== undefined) {
      await deps.beforeAttempt();
    }
    const attemptId = randomUUID();
    const requestId = deps.getRequestId?.() ?? randomUUID();
    const estimatedInputTokens = estimateTranscriptInputTokens(context);
    const modelMaxOutputTokens =
      model.maxTokens > 0 ? model.maxTokens : FALLBACK_MODEL_MAX_TOKENS;
    const requestedMaxOutputTokens = options?.maxTokens ?? deps.requestedMaxOutputTokens;
    const traceBase = () => ({
      schemaVersion: 1 as const,
      ts: new Date(deps.clock.now()).toISOString(),
      taskId: deps.ledger.blackboard.taskId,
      node: deps.node,
      runId: deps.runId,
      ...(deps.round !== undefined ? { round: deps.round } : {}),
      ...(deps.parentRunId !== undefined && deps.parentRunId.length > 0
        ? { parentRunId: deps.parentRunId }
        : {}),
      ...(deps.parentToolCallId !== undefined && deps.parentToolCallId.length > 0
        ? { parentToolCallId: deps.parentToolCallId }
        : {}),
    });

    let reservation: AttemptReservation;
    try {
      reservation = await deps.ledger.reserveAttempt({
        node: deps.node,
        runId: deps.runId,
        requestId,
        attemptId,
        modelId: model.id,
        estimatedInputTokens,
        requestedMaxOutputTokens,
        modelMaxOutputTokens,
        minOutputTokens: deps.minOutputTokens,
        estimateCostCNY: (inTokens, maxOut) => estimateMaxCnyCost(model.id, inTokens, maxOut),
        deadlineMs: deps.deadlineMs,
      });
    } catch (error) {
      if (error instanceof BudgetExceededError) {
        deps.ledger.blackboard.appendTrace({
          ...traceBase(),
          kind: 'request.blocked',
          requestId,
          attemptId,
          modelId: model.id,
          dimension: error.dimension,
          limit: error.limit,
          estimatedInputTokens,
        });
        deps.onBudgetRejected?.(error);
        deps.onAttemptComplete?.({
          attemptId,
          requestId,
          modelId: model.id,
          estimatedInputTokens,
          status: 'rejected_budget',
        });
        return createNonRetryableBudgetErrorStream(
          model,
          `BudgetGuard: node ${deps.node} out of budget (${error.dimension}, limit=${error.limit})`,
        );
      }
      throw error;
    }

    if (options?.signal?.aborted) {
      await deps.ledger.releaseAttempt(reservation, 'aborted before dispatch');
      deps.ledger.blackboard.appendTrace({
        ...traceBase(),
        kind: 'request.end',
        requestId,
        attemptId,
        modelId: model.id,
        status: 'aborted',
        durationMs: 0,
      });
      deps.onAttemptComplete?.({
        attemptId,
        requestId,
        modelId: model.id,
        estimatedInputTokens,
        maxOutputTokens: reservation.maxOutputTokens,
        budgetTokens: reservation.budgetTokens,
        estimatedCostCNY: reservation.estimatedCostCNY,
        status: 'released_aborted',
      });
      return createAbortedStream(model, 'Request aborted before dispatch');
    }

    if (deps.afterReserved !== undefined) {
      await deps.afterReserved(reservation);
    }

    // 短锁 2：落盘 dispatching 后锁立即释放，后续网络流全程无锁执行
    await deps.ledger.markAttemptDispatching(reservation);

    if (deps.afterDispatching !== undefined) {
      await deps.afterDispatching(reservation);
    }

    const dispatchedAtMs = deps.clock.now();
    deps.ledger.blackboard.appendTrace({
      ...traceBase(),
      kind: 'request.start',
      requestId,
      attemptId,
      modelId: model.id,
      estimatedInputTokens,
      maxOutputTokens: reservation.maxOutputTokens,
    });

    const outer = createAssistantMessageEventStream();
    let settlementStarted = false;
    let settledPromise: Promise<void> | undefined;

    const settleOnce = (
      terminalKind: 'done' | 'error',
      finalMessage: AssistantMessage | undefined,
    ): Promise<void> => {
      if (settledPromise !== undefined) return settledPromise;
      settlementStarted = true;
      settledPromise = (async () => {
        const isCleanDone =
          terminalKind === 'done' &&
          finalMessage !== undefined &&
          finalMessage.stopReason !== 'error' &&
          finalMessage.stopReason !== 'aborted';

        if (isCleanDone && hasReliableCompletionUsage(model, finalMessage.usage)) {
          const usage = finalMessage.usage;
          const costCNY = calculateCnyCost(model.id, usage);
          const line = await deps.ledger.settleAttempt(reservation, {
            status: 'ok',
            name: deps.operationName ?? `${deps.node}.complete`,
            actualUsage: {
              tokens: Math.floor(usage.totalTokens),
              costCNY,
              inputTokens: Math.floor(usage.input),
              outputTokens: Math.floor(usage.output),
              cacheRead: Math.floor(usage.cacheRead),
            },
            usageEstimated: false,
            afterLedgerAppend:
              deps.afterLedgerAppend !== undefined
                ? () => deps.afterLedgerAppend!(reservation)
                : undefined,
          });
          deps.ledger.blackboard.appendTrace({
            ...traceBase(),
            kind: 'request.end',
            requestId,
            attemptId,
            modelId: model.id,
            status: 'ok',
            durationMs: Math.max(0, deps.clock.now() - dispatchedAtMs),
            usageEstimated: false,
            ...(line.overrun === true ? { overrun: true } : {}),
          });
          deps.onAttemptComplete?.({
            attemptId,
            requestId,
            modelId: model.id,
            estimatedInputTokens,
            maxOutputTokens: reservation.maxOutputTokens,
            budgetTokens: reservation.budgetTokens,
            estimatedCostCNY: reservation.estimatedCostCNY,
            status: 'settled_ok',
            usageEstimated: false,
            overrun: line.overrun === true,
          });
          return;
        }

        const partial = extractPartialUsage(model, finalMessage?.usage);
        const ledgerStatus: 'ok' | 'failed' = isCleanDone ? 'ok' : 'failed';
        const line = await deps.ledger.settleAttempt(reservation, {
          status: ledgerStatus,
          name: deps.operationName ?? `${deps.node}.complete`,
          tokens: partial.tokens,
          costCNY: partial.costCNY,
          ...(partial.inputTokens !== undefined ? { inputTokens: partial.inputTokens } : {}),
          ...(partial.outputTokens !== undefined ? { outputTokens: partial.outputTokens } : {}),
          ...(partial.cacheRead !== undefined ? { cacheRead: partial.cacheRead } : {}),
          usageEstimated: true,
          afterLedgerAppend:
            deps.afterLedgerAppend !== undefined
              ? () => deps.afterLedgerAppend!(reservation)
              : undefined,
        });
        const traceStatus: 'ok' | 'failed' | 'aborted' =
          finalMessage?.stopReason === 'aborted' ? 'aborted' : ledgerStatus;
        deps.ledger.blackboard.appendTrace({
          ...traceBase(),
          kind: 'request.end',
          requestId,
          attemptId,
          modelId: model.id,
          status: traceStatus,
          durationMs: Math.max(0, deps.clock.now() - dispatchedAtMs),
          usageEstimated: true,
          ...(line.overrun === true ? { overrun: true } : {}),
        });
        deps.onAttemptComplete?.({
          attemptId,
          requestId,
          modelId: model.id,
          estimatedInputTokens,
          maxOutputTokens: reservation.maxOutputTokens,
          budgetTokens: reservation.budgetTokens,
          estimatedCostCNY: reservation.estimatedCostCNY,
          status: ledgerStatus === 'ok' ? 'settled_ok' : 'settled_failed',
          usageEstimated: true,
          overrun: line.overrun === true,
        });
      })();
      return settledPromise;
    };

    void (async () => {
      try {
        const inner = await baseStreamFn(model, context, {
          ...options,
          maxTokens: reservation.maxOutputTokens,
        });
        let sawTerminalEvent = false;

        for await (const event of inner) {
          if (event.type === 'done') {
            sawTerminalEvent = true;
            await settleOnce('done', event.message);
            outer.push(event);
            outer.end(event.message);
            return;
          }
          if (event.type === 'error') {
            sawTerminalEvent = true;
            await settleOnce('error', event.error);
            outer.push(event);
            outer.end(event.error);
            return;
          }
          outer.push(event);
        }

        if (!sawTerminalEvent) {
          const fallbackMessage: AssistantMessage = {
            role: 'assistant',
            content: [],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: createZeroUsage(),
            stopReason: options?.signal?.aborted ? 'aborted' : 'error',
            errorMessage: options?.signal?.aborted
              ? 'Request aborted'
              : 'Stream ended without terminal event',
            timestamp: Date.now(),
          };
          await settleOnce('error', fallbackMessage);
          outer.push({
            type: 'error',
            reason: fallbackMessage.stopReason === 'aborted' ? 'aborted' : 'error',
            error: fallbackMessage,
          });
          outer.end(fallbackMessage);
        }
      } catch (error) {
        const isAborted = options?.signal?.aborted === true;
        const failureMessage: AssistantMessage = {
          role: 'assistant',
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: createZeroUsage(),
          stopReason: isAborted ? 'aborted' : 'error',
          errorMessage: error instanceof Error ? error.message : String(error),
          timestamp: Date.now(),
        };
        if (!settlementStarted) {
          try {
            await settleOnce('error', failureMessage);
          } catch (settleError) {
            failureMessage.errorMessage =
              settleError instanceof Error ? settleError.message : String(settleError);
          }
        }
        outer.push({
          type: 'error',
          reason: isAborted ? 'aborted' : 'error',
          error: failureMessage,
        });
        outer.end(failureMessage);
      }
    })();

    return outer;
  };
}
