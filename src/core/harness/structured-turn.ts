import { randomUUID } from 'node:crypto';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import {
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  createAgentSession,
} from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import { systemClock, type Blackboard, type Clock } from '../blackboard.js';
import { applyBudgetLadder, describeDegradation, evaluateBudget } from '../budget-guard.js';
import { FIRST_ROUND, LLM_RETRY_DELAYS_MS } from '../constants.js';
import type { BudgetExceededError, Ledger } from '../ledger.js';
import type {
  HarnessRuntimeBinding,
  LlmProvider,
  ModelTier,
  NodeName,
  NodeOutput,
} from '../types.js';
import {
  createCompactionDisabledExtension,
  type HarnessCompactionSettings,
} from './compaction.js';
import { resolveHarnessRuntimeBinding } from './model-runtime.js';
import {
  wrapAgentStreamWithBudget,
  type RequestBudgetAttemptRecord,
} from './request-budget.js';
import { attachSessionTraceRecorder } from './trace-recorder.js';

/**
 * 基于真实 Pi AgentSession 的结构化单节点执行器（M7-1 §8.1 / §8.2 / §8.4）：
 * - 显式禁用 Pi native compaction 与 cacheWarming；
 * - 生产默认配置强制 `retry.provider.maxRetries = 0`，所有瞬态重试统一经由 Agent-level retry
 *   并重新穿过 `session.agent.streamFunction` 预算包装器；
 * - 严格隔离外部扩展、MCP、SKILL.md 与上下文文件，通过内联 `before_agent_start` 纯净透传业务 system prompt；
 * - 显式执行至多 3 次 JSON + Zod Schema 校验闭环（第 3 次若未触发预算降档则显式切向 strong，绝不伪造 provider 错误）。
 */

export const HARNESS_SELF_CORRECT_MAX = 3;
/**
 * 结构化 JSON 单轮默认最大输出 token 上限。
 *
 * 4096 实测不够：glm-5.3-flash 的 thinking 会吃满 4096，导致可见文本为 0
 * （C 档真实跑批 analyst/designer 共 5 次 stopReason=length、textlen=0）；
 * A 档中文长结构化交付物已用 16k 验证。该值只影响单次预扣上限，实际计费按真实输出。
 */
export const DEFAULT_STRUCTURED_MAX_OUTPUT_TOKENS = 16_384;

export interface HarnessRetrySettingsOverride {
  readonly enabled?: boolean;
  readonly maxRetries?: number;
  readonly baseDelayMs?: number;
  readonly provider?: {
    readonly timeoutMs?: number;
    readonly maxRetries?: number;
    readonly maxRetryDelayMs?: number;
  };
}

export interface HarnessStructuredTurnOptions<T> {
  readonly node: NodeName;
  readonly provider: LlmProvider;
  readonly blackboard: Blackboard;
  readonly ledger: Ledger;
  readonly clock: Clock;
  readonly tier: ModelTier;
  readonly system: string;
  readonly prompt: string;
  readonly schema: z.ZodType<T>;
  readonly round?: number;
  readonly runId?: string;
  readonly cwd?: string;
  readonly deadlineMs?: number;
  readonly minOutputTokens?: number;
  readonly requestedMaxOutputTokens?: number;
  readonly runtimeBinding?: HarnessRuntimeBinding;
  readonly retrySettings?: HarnessRetrySettingsOverride;
  /** 仅限 provider-level retry 隔离单测显式设为 true；生产路径恒为 false，强制锁死 provider.maxRetries = 0。 */
  readonly allowProviderRetryForTest?: boolean;
  readonly onCallOrBudgetFailure?: 'failed' | 'degraded';
  readonly onAttemptComplete?: (record: RequestBudgetAttemptRecord) => void;
}

/**
 * 构造注入 JSON Schema 约束的系统提示词（提示词措辞是模型侧契约，保持字节级不变）。
 */
export function buildStructuredSystemPrompt(system: string, schema: z.ZodType<unknown>): string {
  return [
    system,
    '',
    '输出格式：只输出一个 JSON 对象，不要 Markdown 代码块，不要任何解释文字。',
    'JSON 字符串值内不得出现英文双引号（"）；需要引用时用中文引号「」。',
    '字段约束（JSON Schema）：',
    JSON.stringify(z.toJSONSchema(schema)),
  ].join('\n');
}

/**
 * 重试提示（F3）：长度截断与 JSON 解析失败的根因不同，提示必须能执行；
 * 保留“上一次输出未通过校验”前缀，兼容既有用例与日志检索。
 */
export function buildCorrectionPrompt(
  lastValidationError: string,
  lastStopReason: string | undefined,
): string {
  const hint =
    lastStopReason === 'length'
      ? '上次输出因达到长度上限被截断：请先输出完整 JSON 对象，减少思考与解释文字。'
      : lastValidationError.startsWith('输出不是合法 JSON')
        ? '上次输出无法解析为 JSON：请检查字符串值内没有英文双引号、没有裸换行，并输出完整 JSON 对象。'
        : '请修正后重新输出，只输出一个 JSON 对象。';
  return `上一次输出未通过校验：${lastValidationError}\n${hint}`;
}

/**
 * 构造隔离内存 SettingsManager（生产默认强制关闭 compaction、cacheWarming 与 provider retry；
 * 仅允许 M7-10 过门禁的 profile 显式传入启用配置）。
 */
export function createHarnessSettingsManager(
  retrySettings?: HarnessRetrySettingsOverride,
  allowProviderRetryForTest = false,
  compaction?: HarnessCompactionSettings,
): SettingsManager {
  const providerMaxRetries =
    allowProviderRetryForTest === true ? (retrySettings?.provider?.maxRetries ?? 0) : 0;

  return SettingsManager.inMemory(
    {
      compaction:
        compaction?.enabled === true
          ? {
              enabled: true,
              ...(compaction.reserveTokens !== undefined
                ? { reserveTokens: compaction.reserveTokens }
                : {}),
              ...(compaction.keepRecentTokens !== undefined
                ? { keepRecentTokens: compaction.keepRecentTokens }
                : {}),
            }
          : { enabled: false },
      cacheWarming: 'off',
      retry: {
        enabled: retrySettings?.enabled ?? true,
        maxRetries: retrySettings?.maxRetries ?? LLM_RETRY_DELAYS_MS.length,
        baseDelayMs: retrySettings?.baseDelayMs ?? LLM_RETRY_DELAYS_MS[0],
        provider: {
          ...(retrySettings?.provider?.timeoutMs !== undefined
            ? { timeoutMs: retrySettings.provider.timeoutMs }
            : {}),
          ...(retrySettings?.provider?.maxRetryDelayMs !== undefined
            ? { maxRetryDelayMs: retrySettings.provider.maxRetryDelayMs }
            : {}),
          maxRetries: providerMaxRetries,
        },
      },
    },
    { projectTrusted: false },
  );
}

type JsonParseResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: string };

function tryParseJson(text: string): JsonParseResult {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function parseJsonObjectText(text: string): JsonParseResult {
  const direct = tryParseJson(text);
  if (direct.ok) return direct;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return direct;
  return tryParseJson(text.slice(start, end + 1));
}

/** 提取 assistant 消息的可见文本（无消息时为空串）。 */
export function assistantTextOf(message: AssistantMessage | undefined): string {
  if (message === undefined) return '';
  return message.content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('')
    .trim();
}

function validateStructuredMessage<T>(
  message: AssistantMessage,
  schema: z.ZodType<T>,
): { readonly ok: true; readonly data: T } | { readonly ok: false; readonly error: string } {
  const text = assistantTextOf(message);
  if (text.length === 0) {
    return { ok: false, error: '模型未返回任何文本内容' };
  }
  const parsedJson = parseJsonObjectText(text);
  if (!parsedJson.ok) {
    return { ok: false, error: `输出不是合法 JSON：${parsedJson.error}` };
  }
  const validated = schema.safeParse(parsedJson.value);
  if (!validated.success) {
    return { ok: false, error: `JSON 未通过 schema 校验：${validated.error.message}` };
  }
  return { ok: true, data: validated.data };
}

export function findLatestAssistantMessage(
  messages: readonly { role: string }[],
): AssistantMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const candidate = messages[index];
    if (candidate !== undefined && candidate.role === 'assistant') {
      return candidate as AssistantMessage;
    }
  }
  return undefined;
}

export interface RetryBackoffBridge {
  /** 调用方未显式指定 `baseDelayMs` 且时钟非系统时钟时，退避需要由 `clock.sleep` 推进。 */
  readonly effectiveRetrySettings: HarnessRetrySettingsOverride | undefined;
  /** 传给 `wrapAgentStreamWithBudget` 的重试等待（不桥接时钟时为 `undefined`）。 */
  readonly beforeAttempt: (() => Promise<void>) | undefined;
  /** 订阅 `auto_retry_start` 时调用：按桥接模式记录 gap 或只暂存待睡眠时长。 */
  handleAutoRetryStart(event: {
    readonly attempt: number;
    readonly delayMs: number;
    readonly errorMessage: string;
  }): void;
}

/**
 * Agent-level 重试退避桥（M7-1）：自定义时钟（测试假时钟）下退避必须经 `clock.sleep`，
 * 否则真实 `setTimeout` 会让假时钟断言失效；生产路径保持 Pi 自己的退避。
 */
export function createRetryBackoffBridge(options: {
  readonly clock: Clock;
  readonly retrySettings?: HarnessRetrySettingsOverride;
  readonly gapPrefix: string;
  readonly pushGap: (gap: string) => void;
}): RetryBackoffBridge {
  const delegateBackoffToClock =
    options.clock !== systemClock && options.retrySettings?.baseDelayMs === undefined;
  let pendingClockSleepMs = 0;

  return {
    effectiveRetrySettings: delegateBackoffToClock
      ? { ...options.retrySettings, baseDelayMs: 0 }
      : options.retrySettings,
    beforeAttempt: delegateBackoffToClock
      ? async () => {
          if (pendingClockSleepMs > 0) {
            const delayMs = pendingClockSleepMs;
            pendingClockSleepMs = 0;
            await options.clock.sleep(delayMs);
          }
        }
      : undefined,
    handleAutoRetryStart(event): void {
      if (delegateBackoffToClock) {
        const plannedDelayMs =
          LLM_RETRY_DELAYS_MS[event.attempt - 1] ??
          LLM_RETRY_DELAYS_MS[0] * 2 ** Math.max(0, event.attempt - 1);
        pendingClockSleepMs = plannedDelayMs;
        options.pushGap(
          `${options.gapPrefix}（${event.errorMessage}）：${plannedDelayMs}ms 后第 ${event.attempt} 次重试`,
        );
        return;
      }
      options.pushGap(
        `${options.gapPrefix}（${event.errorMessage}）：${event.delayMs}ms 后第 ${event.attempt} 次重试`,
      );
    },
  };
}

/**
 * 运行单节点 Pi AgentSession 结构化输出回合（含预算阶梯、请求级预扣与至多 3 次显式 Schema 纠错）。
 */
export async function runHarnessStructuredTurn<T>(
  options: HarnessStructuredTurnOptions<T>,
): Promise<NodeOutput<T>> {
  const { node, blackboard, ledger, clock, schema } = options;
  const startedMs = clock.now();
  const round = options.round ?? FIRST_ROUND;
  const runId = options.runId ?? randomUUID();
  const cwd = options.cwd ?? blackboard.taskDir;

  const usage = (): NodeOutput<T>['usage'] => ledger.usageOf(node, clock.now() - startedMs);
  const failureStatus = options.onCallOrBudgetFailure ?? 'failed';

  /** 节点预算闸门 trace（两处仅 reason 文案不同，字段集完全一致）。 */
  const appendBudgetGateTrace = (reason: string): void => {
    blackboard.appendTrace({
      schemaVersion: 1,
      ts: new Date(clock.now()).toISOString(),
      taskId: blackboard.taskId,
      node,
      runId,
      round,
      kind: 'policy.blocked',
      target: 'llm',
      code: 'node_budget_gate',
      reason,
    });
  };

  if (ledger.hasNodeOverrun(node)) {
    appendBudgetGateTrace('节点已发生预算超支（overrun），拒绝发起新的模型请求');
    return {
      node,
      status: failureStatus,
      usage: usage(),
      gaps: ['节点已发生预算超支（overrun）：拒绝发起新的模型请求'],
    };
  }

  const initialBudgetStatus = evaluateBudget(ledger.usedOf(node), ledger.limitOf(node));
  const ladder = applyBudgetLadder({
    status: initialBudgetStatus,
    tier: options.tier,
    prompt: options.prompt,
  });

  const degradationGaps: string[] =
    ladder.steps.length === 0
      ? []
      : [
          `预算水位 ${(initialBudgetStatus.ratio * 100).toFixed(0)}%（${initialBudgetStatus.level}）`,
          ...ladder.steps.map(describeDegradation),
        ];
  let degradedByBudget = ladder.steps.length > 0;

  const envelope = (
    status: 'ok' | 'degraded' | 'failed',
    data?: T,
    extraGaps: readonly string[] = [],
  ): NodeOutput<T> => {
    const mergedGaps = [...degradationGaps, ...extraGaps];
    return {
      node,
      status,
      ...(data === undefined ? {} : { data }),
      usage: usage(),
      ...(mergedGaps.length > 0 ? { gaps: mergedGaps } : {}),
    };
  };

  if (ladder.finish) {
    appendBudgetGateTrace('节点预算已耗尽，前置拦截模型请求');
    return envelope(failureStatus, undefined, [
      failureStatus === 'degraded'
        ? '预算已耗尽：本次未发起模型调用，直接以部分结果收尾'
        : '预算已耗尽：本次未发起模型调用',
    ]);
  }

  const binding =
    options.runtimeBinding ??
    (await resolveHarnessRuntimeBinding(options.provider, {
      node,
      isBudgetWarning: () =>
        evaluateBudget(ledger.usedOf(node), ledger.limitOf(node)).level === 'warning',
    }));

  const fullSystemPrompt = buildStructuredSystemPrompt(options.system, schema);
  const retryGaps: string[] = [];
  const retryBridge = createRetryBackoffBridge({
    clock,
    retrySettings: options.retrySettings,
    gapPrefix: '模型调用失败',
    pushGap: (gap) => retryGaps.push(gap),
  });
  const settingsManager = createHarnessSettingsManager(
    retryBridge.effectiveRetrySettings,
    options.allowProviderRetryForTest ?? false,
  );

  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPromptOverride: () => fullSystemPrompt,
    appendSystemPromptOverride: () => [],
    extensionFactories: [
      createCompactionDisabledExtension(),
      (pi) => {
        pi.on('before_agent_start', () => ({ systemPrompt: fullSystemPrompt }));
      },
    ],
  });
  await resourceLoader.reload();

  const { sessionDir, sessionFile } = blackboard.sessionFileFor(node, round, runId);
  const sessionManager = SessionManager.open(sessionFile, sessionDir, cwd);
  const initialSelection = binding.getModelForTier(ladder.tier);

  const { session } = await createAgentSession({
    cwd,
    modelRuntime: binding.modelRuntime,
    model: initialSelection.model,
    thinkingLevel: initialSelection.thinkingLevel,
    noTools: 'all',
    tools: [],
    resourceLoader,
    settingsManager,
    sessionManager,
  });

  let budgetRejection: BudgetExceededError | undefined;
  let currentRequestId = `${runId}-turn-1`;

  const trace = attachSessionTraceRecorder(session, {
    blackboard,
    clock,
    node,
    runId,
    round,
    getRequestId: () => currentRequestId,
  });

  const unsubscribe = session.subscribe((event) => {
    if (event.type === 'auto_retry_start') {
      retryBridge.handleAutoRetryStart(event);
    }
  });

  session.agent.streamFunction = wrapAgentStreamWithBudget(session.agent.streamFunction, {
    ledger,
    clock,
    node,
    runId,
    round,
    getRequestId: () => currentRequestId,
    deadlineMs: options.deadlineMs,
    minOutputTokens: options.minOutputTokens,
    requestedMaxOutputTokens:
      options.requestedMaxOutputTokens ?? DEFAULT_STRUCTURED_MAX_OUTPUT_TOKENS,
    beforeAttempt: retryBridge.beforeAttempt,
    onBudgetRejected: (err) => {
      budgetRejection = err;
    },
    onAttemptComplete: options.onAttemptComplete,
  });

  try {
    await session.bindExtensions({});

    let lastValidationError = '';
    let lastStopReason: string | undefined;

    for (let attempt = 1; attempt <= HARNESS_SELF_CORRECT_MAX; attempt += 1) {
      currentRequestId = `${runId}-turn-${attempt}`;

      if (attempt > 1) {
        if (ledger.hasNodeOverrun(node)) {
          return envelope(failureStatus, undefined, [
            ...retryGaps,
            '模型实际耗用超出预扣额度（overrun）：终止后续纠错重试',
          ]);
        }

        const midBudget = evaluateBudget(ledger.usedOf(node), ledger.limitOf(node));
        if (midBudget.level === 'exceeded') {
          return envelope(failureStatus, undefined, [
            ...retryGaps,
            describeDegradation('immediate-finish'),
            `预算在纠错前已耗尽（${midBudget.dimension ?? 'tokens'}）`,
          ]);
        }
        if (midBudget.level === 'warning' && !degradedByBudget) {
          degradedByBudget = true;
          degradationGaps.push(
            `预算水位 ${(midBudget.ratio * 100).toFixed(0)}%（warning）`,
            describeDegradation('model-downgrade'),
          );
          const cheapSelection = binding.getModelForTier('cheap');
          await session.setModel(cheapSelection.model);
          session.setThinkingLevel(cheapSelection.thinkingLevel);
        }
      }

      if (attempt === HARNESS_SELF_CORRECT_MAX && !degradedByBudget) {
        const strongSelection = binding.getModelForTier('strong');
        if (
          session.model?.provider !== strongSelection.model.provider ||
          session.model?.id !== strongSelection.model.id
        ) {
          await session.setModel(strongSelection.model);
        }
        if (session.thinkingLevel !== strongSelection.thinkingLevel) {
          session.setThinkingLevel(strongSelection.thinkingLevel);
        }
      }

      const promptText =
        attempt === 1
          ? ladder.prompt
          : buildCorrectionPrompt(lastValidationError, lastStopReason);

      await session.prompt(promptText, { expandPromptTemplates: false });

      if (budgetRejection !== undefined) {
        return envelope(failureStatus, undefined, [
          ...retryGaps,
          describeDegradation('immediate-finish'),
          `预算耗尽（${budgetRejection.dimension}，上限 ${budgetRejection.limit}）`,
        ]);
      }

      const lastAssistant = findLatestAssistantMessage(session.messages);
      if (lastAssistant === undefined) {
        return envelope(failureStatus, undefined, [...retryGaps, '模型会话未产生响应消息']);
      }

      if (lastAssistant.stopReason === 'error' || lastAssistant.stopReason === 'aborted') {
        const errorMessage = lastAssistant.errorMessage ?? '未知错误';
        const failureGap =
          retryGaps.length > 0 && failureStatus === 'degraded'
            ? `模型调用连续失败（已退避重试 ${retryGaps.length} 次）：${errorMessage}`
            : `模型调用失败（${lastAssistant.stopReason}）：${errorMessage}`;
        return envelope(failureStatus, undefined, [...retryGaps, failureGap]);
      }

      const validation = validateStructuredMessage(lastAssistant, schema);
      if (validation.ok) {
        return envelope(degradedByBudget ? 'degraded' : 'ok', validation.data);
      }

      lastValidationError = validation.error;
      lastStopReason = lastAssistant.stopReason;
    }

    const lastFailure =
      lastStopReason === 'length' ? '输出达到长度上限' : lastValidationError;
    return envelope('failed', undefined, [
      ...retryGaps,
      `LLM 输出连续 ${HARNESS_SELF_CORRECT_MAX} 次未通过 schema 校验（最后一次：${lastFailure}）`,
    ]);
  } catch (error) {
    // 本模块契约是「异常也返回失败信封 + gaps」：抛出去会把整个任务打成 FAILED，
    // 而这类失败（扩展绑定、会话创建、setModel、prompt）本来是可降级的。
    const message = error instanceof Error ? error.message : String(error);
    return envelope(failureStatus, undefined, [...retryGaps, `模型会话执行失败：${message}`]);
  } finally {
    trace.unsubscribe();
    unsubscribe();
    session.dispose();
  }
}
