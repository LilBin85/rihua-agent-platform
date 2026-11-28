import type { ThinkingLevel } from '@earendil-works/pi-agent-core';
import {
  InMemoryCredentialStore,
  createAssistantMessageEventStream,
  createProvider,
  getCurrentSystemPrompt,
  getCurrentTools,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Message,
  type Model,
  type ProviderStreams,
  type SimpleStreamOptions,
  type Tool,
  type TranscriptContext,
  type Usage,
} from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import {
  ModelRuntime,
  type ModelRoute,
  type ModelRouteRequest,
} from '@earendil-works/pi-coding-agent';
import {
  CNY_PRICE_PER_MILLION_TOKENS,
  TIER_CONFIG,
  ZHIPU_PROVIDER_ID,
  type ModelId,
  type TierConfig,
  type ZhipuConfig,
} from '../llm-provider.js';
import type { HarnessRuntimeBinding, ModelTier, NodeName, ScoutProvider } from '../types.js';

/**
 * Pi ModelRuntime 与 VirtualModel 装配底座（M7-1）：
 * - 严格使用公开导出路径（R-ENV-06），不含任何业务逻辑（R-LAY-01），零 any（R-TYP-01）；
 * - 物理模型统一注册于隔离的 ModelRuntime（内存凭据存储、禁用远端目录拉取）；
 * - VirtualModel（harness/strong、harness/cheap）仅负责物理模型选择、80% 预算降档状态保持与重试路由，
 *   绝不掺入业务 Schema 校验逻辑。
 */

export const HARNESS_VIRTUAL_PROVIDER_ID = 'harness';
export const DETERMINISTIC_PROVIDER_ID = 'deterministic';

export const HARNESS_CONTEXT_WINDOW = 1_000_000;
export const HARNESS_MAX_TOKENS = 131_072;
const DEFAULT_DETERMINISTIC_INPUT_TOKENS = 100;
const DEFAULT_DETERMINISTIC_OUTPUT_TOKENS = 20;

const SUPPORTED_THINKING_LEVELS = ['off', 'low', 'medium', 'high'] as const;
const ALL_MODEL_IDS: readonly ModelId[] = ['glm-5.3', 'glm-5.3-flash'];

export interface VirtualRouterState {
  readonly lockedCheap?: boolean;
  readonly lastTier?: ModelTier;
}

export interface VirtualRouteHookContext {
  readonly requestedTier: ModelTier;
  readonly effectiveTier: ModelTier;
  readonly request: ModelRouteRequest<unknown>;
  readonly targetModel: Model<Api>;
  readonly targetThinkingLevel: ThinkingLevel;
}

export type VirtualRouteHook = (
  context: VirtualRouteHookContext,
) => void | ModelRoute<unknown> | Promise<void | ModelRoute<unknown>>;

export interface NormalizedPromptParts {
  readonly system: string;
  readonly messages: Message[];
  readonly tools: Tool[];
}

export type PartialUsageCounts = Partial<
  Pick<Usage, 'input' | 'output' | 'cacheRead' | 'cacheWrite' | 'totalTokens'>
>;

export interface ZhipuHarnessRuntimeOptions extends ZhipuConfig {
  readonly tierConfig?: Readonly<Record<ModelTier, TierConfig>>;
  readonly isBudgetWarning?: () => boolean;
  readonly onRoute?: VirtualRouteHook;
}

export interface DeterministicStreamRequest {
  readonly callIndex: number;
  readonly tier: ModelTier;
  readonly model: Model<Api>;
  readonly context: TranscriptContext;
  readonly options: SimpleStreamOptions | undefined;
  readonly prompt: NormalizedPromptParts;
}

export type DeterministicStreamResult =
  | AssistantMessageEventStream
  | string
  | Error
  | {
      readonly text: string;
      readonly usage?: PartialUsageCounts;
    };

export interface DeterministicHarnessRuntimeOptions {
  readonly providerId?: string;
  readonly baseUrl?: string;
  /** 为 true 时物理模型单价设为 0（供 --dry-run 零成本全链路自检使用）。 */
  readonly zeroCostModels?: boolean;
  readonly tierConfig?: Readonly<Record<ModelTier, TierConfig>>;
  readonly isBudgetWarning?: () => boolean;
  readonly onRoute?: VirtualRouteHook;
  readonly responder: (
    request: DeterministicStreamRequest,
  ) => DeterministicStreamResult | Promise<DeterministicStreamResult>;
}

function isVirtualRouterState(value: unknown): value is VirtualRouterState {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAssistantEventStream(
  value: DeterministicStreamResult,
): value is AssistantMessageEventStream {
  return (
    typeof value === 'object' &&
    value !== null &&
    !(value instanceof Error) &&
    'result' in value &&
    typeof value.result === 'function'
  );
}

function buildZeroCost(): Usage['cost'] {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
}

function buildUsage(partial?: PartialUsageCounts): Usage {
  const input = partial?.input ?? DEFAULT_DETERMINISTIC_INPUT_TOKENS;
  const output = partial?.output ?? DEFAULT_DETERMINISTIC_OUTPUT_TOKENS;
  const cacheRead = partial?.cacheRead ?? 0;
  const cacheWrite = partial?.cacheWrite ?? 0;
  const totalTokens = partial?.totalTokens ?? input + output + cacheRead + cacheWrite;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    cost: buildZeroCost(),
  };
}

/**
 * 从规范化的 TranscriptContext 中还原 system 提示词、非 system 对话消息与工具声明。
 */
export function extractNormalizedPromptParts(context: TranscriptContext): NormalizedPromptParts {
  return {
    system: getCurrentSystemPrompt(context.messages),
    messages: context.messages.filter((message) => message.role !== 'system'),
    tools: getCurrentTools(context.messages),
  };
}

/**
 * 构造确定性正常文本完成事件流（严格遵循 start -> done 协议）。
 */
export function createTextCompletionStream(
  model: Model<Api>,
  text: string,
  usage?: PartialUsageCounts,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const resolvedUsage = buildUsage(usage);
  const timestamp = Date.now();
  const partialMessage: AssistantMessage = {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: resolvedUsage,
    stopReason: 'pending',
    timestamp,
  };
  const finalMessage: AssistantMessage = {
    ...partialMessage,
    content: [{ type: 'text', text }],
    stopReason: 'stop',
  };

  queueMicrotask(() => {
    stream.push({ type: 'start', partial: partialMessage });
    stream.push({ type: 'done', reason: 'stop', message: finalMessage });
    stream.end(finalMessage);
  });

  return stream;
}

/**
 * 构造不可重试的预算拒绝错误事件流：
 * - 包含 `out of budget` 命中 Pi SDK 的 NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN，阻断 Agent-level retry；
 * - 避免出现任何上下文溢出关键词，防止误触发 compaction。
 */
export function createNonRetryableBudgetErrorStream(
  model: Model<Api>,
  reason: string,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const normalizedReason = reason.toLowerCase().includes('out of budget')
    ? reason
    : `Request rejected (out of budget): ${reason}`;
  const errorMessage: AssistantMessage = {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: buildZeroCost(),
    },
    stopReason: 'error',
    errorMessage: normalizedReason,
    timestamp: Date.now(),
  };

  queueMicrotask(() => {
    stream.push({ type: 'error', reason: 'error', error: errorMessage });
    stream.end(errorMessage);
  });

  return stream;
}

const NON_RETRYABLE_LIMIT_PATTERN =
  /out of budget|insufficient_quota|quota exceeded|billing|FreeUsageLimitError|GoUsageLimitError/i;
const RETRYABLE_TRANSIENT_PATTERN =
  /network.?error|fetch failed|503|502|504|429|timeout|timed? out|server_busy|unavailable|overloaded|socket hang up/i;

function normalizeTransientErrorMessage(text: string): string {
  if (NON_RETRYABLE_LIMIT_PATTERN.test(text) || RETRYABLE_TRANSIENT_PATTERN.test(text)) {
    return text;
  }
  return `network error: ${text}`;
}

function createTransientErrorStream(model: Model<Api>, error: unknown): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const text = error instanceof Error ? error.message : String(error);
  const errorMessage: AssistantMessage = {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: buildZeroCost(),
    },
    stopReason: 'error',
    errorMessage: normalizeTransientErrorMessage(text),
    timestamp: Date.now(),
  };

  queueMicrotask(() => {
    stream.push({ type: 'error', reason: 'error', error: errorMessage });
    stream.end(errorMessage);
  });

  return stream;
}

function buildPhysicalChatModels(
  providerId: string,
  baseUrl: string,
  zeroCostModels = false,
): Model<'openai-completions'>[] {
  return ALL_MODEL_IDS.map((modelId) => {
    const price = zeroCostModels
      ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      : CNY_PRICE_PER_MILLION_TOKENS[modelId];
    return {
      id: modelId,
      name: modelId,
      api: 'openai-completions',
      provider: providerId,
      baseUrl,
      reasoning: true,
      input: ['text'],
      cost: {
        input: price.input,
        output: price.output,
        cacheRead: price.cacheRead,
        cacheWrite: price.cacheWrite,
      },
      contextWindow: HARNESS_CONTEXT_WINDOW,
      maxTokens: HARNESS_MAX_TOKENS,
      compat: {
        thinkingFormat: 'zai',
        maxTokensField: 'max_tokens',
      },
    };
  });
}

function attachVirtualTierModels(params: {
  readonly modelRuntime: ModelRuntime;
  readonly physicalProviderId: string;
  readonly tierConfig: Readonly<Record<ModelTier, TierConfig>>;
  readonly isBudgetWarning?: () => boolean;
  readonly onRoute?: VirtualRouteHook;
  readonly onResolvedTier?: (tier: ModelTier) => void;
}): HarnessRuntimeBinding {
  const { modelRuntime, physicalProviderId, tierConfig, isBudgetWarning, onRoute, onResolvedTier } =
    params;

  for (const tier of ['strong', 'cheap'] as const) {
    modelRuntime.registerVirtualModel({
      provider: HARNESS_VIRTUAL_PROVIDER_ID,
      id: tier,
      name: `harness-${tier}`,
      thinkingLevels: SUPPORTED_THINKING_LEVELS,
      contextWindow: HARNESS_CONTEXT_WINDOW,
      maxTokens: HARNESS_MAX_TOKENS,
      input: ['text'],
      route: async (request: ModelRouteRequest<unknown>): Promise<ModelRoute<unknown>> => {
        const previousState = isVirtualRouterState(request.state) ? request.state : undefined;
        const lockedCheap = previousState?.lockedCheap === true || isBudgetWarning?.() === true;
        const effectiveTier: ModelTier = lockedCheap ? 'cheap' : tier;
        const targetEntry = tierConfig[effectiveTier];
        const targetModel = modelRuntime.getPhysicalModel(physicalProviderId, targetEntry.modelId);
        if (targetModel === undefined) {
          throw new Error(
            `未找到物理模型：${physicalProviderId}/${targetEntry.modelId}`,
          );
        }
        const targetThinkingLevel: ThinkingLevel = targetEntry.reasoning;

        const customRoute = await onRoute?.({
          requestedTier: tier,
          effectiveTier,
          request,
          targetModel,
          targetThinkingLevel,
        });
        if (customRoute !== undefined) {
          onResolvedTier?.(effectiveTier);
          return customRoute;
        }

        onResolvedTier?.(effectiveTier);

        const nextState: unknown = lockedCheap
          ? previousState?.lockedCheap === true
            ? request.state
            : ({ lockedCheap: true, lastTier: 'cheap' } satisfies VirtualRouterState)
          : request.state;

        return {
          model: targetModel,
          thinkingLevel: targetThinkingLevel,
          state: nextState,
        };
      },
    });
  }

  // 确保虚拟模型目录快照同步刷新完毕
  return {
    modelRuntime,
    getModelForTier(tier: ModelTier): {
      readonly model: Model<Api>;
      readonly thinkingLevel: ThinkingLevel;
    } {
      const virtualModel = modelRuntime.getModel(HARNESS_VIRTUAL_PROVIDER_ID, tier);
      if (virtualModel === undefined) {
        throw new Error(`未找到虚拟档位模型：${HARNESS_VIRTUAL_PROVIDER_ID}/${tier}`);
      }
      return {
        model: virtualModel,
        thinkingLevel: tierConfig[tier].reasoning,
      };
    },
  };
}

/**
 * 创建智谱真实（或 loopback HTTP stub）ModelRuntime 绑定。
 */
export async function createZhipuHarnessRuntime(
  options: ZhipuHarnessRuntimeOptions,
): Promise<HarnessRuntimeBinding> {
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });

  const baseApi = openAICompletionsApi();
  const api: ProviderStreams =
    options.fetch === undefined
      ? baseApi
      : {
          stream: (model, context, streamOptions) =>
            baseApi.stream(model, context, {
              ...streamOptions,
              fetch: streamOptions?.fetch ?? options.fetch,
            }),
          streamSimple: (model, context, streamOptions) =>
            baseApi.streamSimple(model, context, {
              ...streamOptions,
              fetch: streamOptions?.fetch ?? options.fetch,
            }),
        };

  const provider = createProvider<'openai-completions'>({
    id: ZHIPU_PROVIDER_ID,
    name: 'Zhipu (GLM)',
    baseUrl: options.baseUrl,
    auth: {
      apiKey: {
        name: 'Zhipu API key',
        check: async () => ({ type: 'api_key', source: 'injected config' }),
        resolve: async () => ({
          auth: { apiKey: options.apiKey, baseUrl: options.baseUrl },
          source: 'injected config',
        }),
      },
    },
    models: buildPhysicalChatModels(ZHIPU_PROVIDER_ID, options.baseUrl, false),
    api,
  });

  modelRuntime.registerNativeProvider(provider);
  await modelRuntime.refresh({ allowNetwork: false, providers: [ZHIPU_PROVIDER_ID] });

  const binding = attachVirtualTierModels({
    modelRuntime,
    physicalProviderId: ZHIPU_PROVIDER_ID,
    tierConfig: options.tierConfig ?? TIER_CONFIG,
    isBudgetWarning: options.isBudgetWarning,
    onRoute: options.onRoute,
  });
  await modelRuntime.refresh({ allowNetwork: false, providers: [HARNESS_VIRTUAL_PROVIDER_ID] });
  return binding;
}

/**
 * 创建零网络依赖的确定性/捕获型 ModelRuntime 绑定（供 --dry-run 与合约测试复用）。
 */
export async function createDeterministicHarnessRuntime(
  options: DeterministicHarnessRuntimeOptions,
): Promise<HarnessRuntimeBinding> {
  const providerId = options.providerId ?? DETERMINISTIC_PROVIDER_ID;
  const baseUrl = options.baseUrl ?? 'http://127.0.0.1:0/deterministic';
  const tierConfig = options.tierConfig ?? TIER_CONFIG;
  const pendingRoutedTiers: ModelTier[] = [];
  let callIndex = 0;

  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });

  const inferTierFromModel = (modelId: string): ModelTier => {
    if (tierConfig.strong.modelId !== tierConfig.cheap.modelId) {
      return modelId === tierConfig.strong.modelId ? 'strong' : 'cheap';
    }
    return 'strong';
  };

  const dispatchStream = (
    model: Model<Api>,
    context: TranscriptContext,
    streamOptions?: SimpleStreamOptions,
  ): AssistantMessageEventStream => {
    callIndex += 1;
    const currentCall = callIndex;
    const tier = pendingRoutedTiers.shift() ?? inferTierFromModel(model.id);
    const prompt = extractNormalizedPromptParts(context);

    const outer = createAssistantMessageEventStream();
    void (async () => {
      try {
        const response = await options.responder({
          callIndex: currentCall,
          tier,
          model,
          context,
          options: streamOptions,
          prompt,
        });

        let inner: AssistantMessageEventStream;
        if (typeof response === 'string') {
          inner = createTextCompletionStream(
            model,
            response,
            options.zeroCostModels
              ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }
              : undefined,
          );
        } else if (response instanceof Error) {
          inner = createTransientErrorStream(model, response);
        } else if (isAssistantEventStream(response)) {
          inner = response;
        } else {
          inner = createTextCompletionStream(model, response.text, response.usage);
        }

        for await (const event of inner) {
          outer.push(event);
        }
        const finalMessage = await inner.result();
        outer.end(finalMessage);
      } catch (error) {
        const errStream = createTransientErrorStream(model, error);
        for await (const event of errStream) {
          outer.push(event);
        }
        outer.end(await errStream.result());
      }
    })();

    return outer;
  };

  const provider = createProvider<'openai-completions'>({
    id: providerId,
    name: providerId,
    baseUrl,
    auth: {
      apiKey: {
        name: 'Deterministic key',
        check: async () => ({ type: 'api_key', source: 'deterministic' }),
        resolve: async () => ({ auth: { apiKey: 'deterministic' }, source: 'deterministic' }),
      },
    },
    models: buildPhysicalChatModels(providerId, baseUrl, options.zeroCostModels ?? false),
    api: {
      stream: (model, context, streamOptions) => dispatchStream(model, context, streamOptions),
      streamSimple: (model, context, streamOptions) => dispatchStream(model, context, streamOptions),
    },
  });

  modelRuntime.registerNativeProvider(provider);
  await modelRuntime.refresh({ allowNetwork: false, providers: [providerId] });

  const binding = attachVirtualTierModels({
    modelRuntime,
    physicalProviderId: providerId,
    tierConfig,
    isBudgetWarning: options.isBudgetWarning,
    onRoute: options.onRoute,
    onResolvedTier: (resolvedTier) => {
      pendingRoutedTiers.push(resolvedTier);
    },
  });
  await modelRuntime.refresh({ allowNetwork: false, providers: [HARNESS_VIRTUAL_PROVIDER_ID] });
  return binding;
}

/**
 * 解析节点执行所需的 HarnessRuntimeBinding：
 * 优先调用 provider.createHarnessRuntime(context)；
 * 仅当外部测试桩未定义 createHarnessRuntime 时，通过确定性运行时桥接至 provider.chat()。
 */
export async function resolveHarnessRuntimeBinding(
  provider: ScoutProvider,
  context?: {
    readonly node?: NodeName;
    readonly isBudgetWarning?: () => boolean;
  },
): Promise<HarnessRuntimeBinding> {
  if (provider.createHarnessRuntime !== undefined) {
    return await provider.createHarnessRuntime(context);
  }

  return await createDeterministicHarnessRuntime({
    providerId: provider.name || DETERMINISTIC_PROVIDER_ID,
    zeroCostModels: true,
    isBudgetWarning: context?.isBudgetWarning,
    responder: async (req) => {
      try {
        const completion = await provider.chat({
          tier: req.tier,
          system: req.prompt.system,
          messages: req.prompt.messages,
          tools: req.prompt.tools,
          ...(context?.node !== undefined ? { node: context.node } : {}),
        });
        if (
          completion.message.stopReason === 'error' ||
          completion.message.stopReason === 'aborted'
        ) {
          return new Error(
            completion.message.errorMessage ?? `模型调用失败（${completion.message.stopReason}）`,
          );
        }
        const text = completion.message.content
          .flatMap((block) => (block.type === 'text' ? [block.text] : []))
          .join('');
        const msgUsage = completion.message.usage;
        const totalTokens =
          msgUsage.totalTokens > 0 ? msgUsage.totalTokens : completion.tokens;
        return {
          text,
          usage: {
            input: msgUsage.input,
            output: msgUsage.output,
            cacheRead: msgUsage.cacheRead,
            cacheWrite: msgUsage.cacheWrite,
            totalTokens,
          },
        };
      } catch (error) {
        return error instanceof Error ? error : new Error(String(error));
      }
    },
  });
}
