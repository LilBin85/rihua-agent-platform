import {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  envApiKeyAuth,
  type Api,
  type AssistantMessage,
  type Model,
} from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { createZhipuHarnessRuntime } from './harness/model-runtime.js';
import type {
  AgentRuntimeBinding,
  HarnessRuntimeBinding,
  ModelTier,
  NodeName,
  ScoutChatRequest,
  ScoutCompletion,
  ScoutProvider,
} from './types.js';

/**
 * 模型档位与真实 provider 装配（M4-1 从 rihua/models.ts 搬入 core）：
 * 第二个流水线（chatbi）也要用同一个智谱 provider，provider 属于平台底座而不是 rihua 业务。
 *
 * - provider 为智谱（Zhipu GLM），按量计费端点，base URL 从环境变量读（R-ENV-03）
 * - strong = glm-5.3（思考 high），cheap = glm-5.3-flash（思考 low）
 * - 具体 model id 只出现在本文件（R-TYP-05），业务代码只引用 strong / cheap 档位
 * - dry-run 的业务剧本仍在各流水线内，不进 core
 */

export type ReasoningEffort = 'low' | 'high';

export interface TierConfig {
  readonly modelId: ModelId;
  readonly reasoning: ReasoningEffort;
}

/** 本阶段允许出现的模型 id（新增模型必须同时补价目表）。 */
export type ModelId = 'glm-5.3' | 'glm-5.3-flash';

/** 人民币价目表：元 / 百万 tokens（R-TYP-04 集中一处，逻辑里不出现裸数字）。 */
export const CNY_PRICE_PER_MILLION_TOKENS: Record<
  ModelId,
  { input: number; output: number; cacheRead: number; cacheWrite: number }
> = {
  'glm-5.3': { input: 8, output: 28, cacheRead: 2, cacheWrite: 0 },
  'glm-5.3-flash': { input: 0.8, output: 2.8, cacheRead: 0.23, cacheWrite: 0 },
};

/** 档位 → 模型映射（R-TYP-05）。M3 定案：全 flash（用户签字，见纪律 §12 M3）。 */
export const TIER_CONFIG: Record<ModelTier, TierConfig> = {
  strong: { modelId: 'glm-5.3-flash', reasoning: 'low' },
  cheap: { modelId: 'glm-5.3-flash', reasoning: 'low' },
};

export const ZHIPU_PROVIDER_ID = 'zhipu';
export const ZHIPU_API_KEY_ENV = 'ZHIPU_API_KEY';
export const ZHIPU_BASE_URL_ENV = 'ZHIPU_BASE_URL';

const MODEL_CONTEXT_WINDOW = 1_000_000;
const MODEL_MAX_TOKENS = 131_072;
const TOKENS_PER_MILLION = 1_000_000;

export interface CnyUsageBreakdown {
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

export function isKnownModelId(modelId: string): modelId is ModelId {
  return Object.hasOwn(CNY_PRICE_PER_MILLION_TOKENS, modelId);
}

/**
 * 按平台人民币价目表计算已知实际成本（绝不使用 SDK usage.cost.total）。
 */
export function calculateCnyCost(modelId: string, usage: CnyUsageBreakdown): number {
  if (!isKnownModelId(modelId)) return 0;
  const price = CNY_PRICE_PER_MILLION_TOKENS[modelId];
  const input = Math.max(0, usage.input);
  const output = Math.max(0, usage.output);
  const cacheRead = Math.max(0, usage.cacheRead ?? 0);
  const cacheWrite = Math.max(0, usage.cacheWrite ?? 0);
  return (
    (input * price.input +
      output * price.output +
      cacheRead * price.cacheRead +
      cacheWrite * price.cacheWrite) /
    TOKENS_PER_MILLION
  );
}

/**
 * 按预估输入与钳制后最大输出估算单次尝试的最高人民币成本。
 */
export function estimateMaxCnyCost(
  modelId: string,
  estimatedInputTokens: number,
  maxOutputTokens: number,
): number {
  if (!isKnownModelId(modelId)) return 0;
  const price = CNY_PRICE_PER_MILLION_TOKENS[modelId];
  const safeInput = Math.max(0, estimatedInputTokens);
  const safeOutput = Math.max(0, maxOutputTokens);
  return (safeInput * price.input + safeOutput * price.output) / TOKENS_PER_MILLION;
}

export class ProviderNotConfiguredError extends Error {
  constructor(readonly missing: readonly string[]) {
    super(
      `智谱 provider 未配置：缺少环境变量 ${missing.join('、')}。` +
        '请在本地 .env 里按 .env.example 的键名填写（取值不进仓库）。',
    );
    this.name = 'ProviderNotConfiguredError';
  }
}

export interface ZhipuConfig {
  readonly apiKey: string;
  readonly baseUrl: string;
  /** 可选注入自定义 fetch（供本地 loopback HTTP stub 单测使用）。 */
  readonly fetch?: typeof globalThis.fetch;
}

/**
 * 从注入的环境变量读配置（不在本模块直接读 process.env，便于测试）。
 * ZHIPU_BASE_URL 必须是到版本号的端点，不能带 `/chat/completions`。
 */
export function loadZhipuConfig(env: Record<string, string | undefined>): ZhipuConfig {
  const apiKey = env[ZHIPU_API_KEY_ENV];
  const baseUrl = env[ZHIPU_BASE_URL_ENV];
  const missing: string[] = [];
  if (apiKey === undefined || apiKey.length === 0) missing.push(ZHIPU_API_KEY_ENV);
  if (baseUrl === undefined || baseUrl.length === 0) missing.push(ZHIPU_BASE_URL_ENV);
  if (missing.length > 0 || apiKey === undefined || baseUrl === undefined) {
    throw new ProviderNotConfiguredError(missing);
  }
  return { apiKey, baseUrl };
}

function assistantError(error: unknown, model: Model<Api>): AssistantMessage {
  return {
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
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'error',
    errorMessage: error instanceof Error ? error.message : String(error),
    timestamp: Date.now(),
  };
}

export function streamError(error: unknown, model: Model<Api>): ReturnType<typeof createAssistantMessageEventStream> {
  const stream = createAssistantMessageEventStream();
  const message = assistantError(error, model);
  stream.push({ type: 'error', reason: 'error', error: message });
  stream.end(message);
  return stream;
}

export function completionStream(
  message: AssistantMessage,
): ReturnType<typeof createAssistantMessageEventStream> {
  const stream = createAssistantMessageEventStream();
  if (message.stopReason === 'pending') {
    const error = { ...message, stopReason: 'error' as const, errorMessage: 'Provider returned an unfinished response' };
    stream.push({ type: 'error', reason: 'error', error });
    stream.end(error);
    return stream;
  }
  if (message.stopReason === 'error' || message.stopReason === 'aborted') {
    stream.push({ type: 'error', reason: message.stopReason, error: message });
  } else {
    stream.push({ type: 'start', partial: message });
    stream.push({ type: 'done', reason: message.stopReason, message });
  }
  stream.end(message);
  return stream;
}

function buildModel(modelId: ModelId, baseUrl: string): Model<'openai-completions'> {
  const price = CNY_PRICE_PER_MILLION_TOKENS[modelId];
  return {
    id: modelId,
    name: modelId,
    api: 'openai-completions',
    provider: ZHIPU_PROVIDER_ID,
    baseUrl,
    reasoning: true,
    input: ['text'],
    cost: {
      input: price.input,
      output: price.output,
      cacheRead: price.cacheRead,
      cacheWrite: price.cacheWrite,
    },
    contextWindow: MODEL_CONTEXT_WINDOW,
    maxTokens: MODEL_MAX_TOKENS,
  };
}

/** 真 provider：配置缺失时在构造阶段就抛明确错误，不静默降级。 */
export function createZhipuProvider(config: ZhipuConfig): ScoutProvider {
  const models = createModels();
  models.setProvider(
    createProvider<'openai-completions'>({
      id: ZHIPU_PROVIDER_ID,
      name: 'Zhipu (智谱 GLM)',
      baseUrl: config.baseUrl,
      auth: { apiKey: envApiKeyAuth('Zhipu API key', [ZHIPU_API_KEY_ENV]) },
      models: [buildModel('glm-5.3', config.baseUrl), buildModel('glm-5.3-flash', config.baseUrl)],
      api: openAICompletionsApi(),
    }),
  );

  const modelOf = (tier: ModelTier): Model<Api> => {
    const modelId = TIER_CONFIG[tier].modelId;
    const model = models.getModel(ZHIPU_PROVIDER_ID, modelId);
    if (model === undefined) throw new Error(`模型未在 provider 目录中注册：${modelId}`);
    return model;
  };

  const streamFor = (tier: ModelTier): StreamFn => (model, context, options) => {
    try {
      return models.streamSimple(model, context, {
        ...options,
        apiKey: config.apiKey,
        reasoning: TIER_CONFIG[tier].reasoning,
      });
    } catch (error) {
      return streamError(error, model);
    }
  };

  return {
    name: ZHIPU_PROVIDER_ID,
    agentRuntime(tier: ModelTier): AgentRuntimeBinding {
      return { model: modelOf(tier), streamFn: streamFor(tier) };
    },
    createHarnessRuntime(context?: {
      readonly node?: NodeName;
      readonly isBudgetWarning?: () => boolean;
    }): Promise<HarnessRuntimeBinding> {
      return createZhipuHarnessRuntime({
        ...config,
        ...(context?.isBudgetWarning !== undefined
          ? { isBudgetWarning: context.isBudgetWarning }
          : {}),
      });
    },
    async chat(request: ScoutChatRequest): Promise<ScoutCompletion> {
      const tier = TIER_CONFIG[request.tier];
      const model = modelOf(request.tier);
      const message = await models.completeSimple(
        model,
        { systemPrompt: request.system, messages: request.messages, tools: request.tools },
        { apiKey: config.apiKey, reasoning: tier.reasoning, ...(config.fetch ? { fetch: config.fetch } : {}) },
      );

      return {
        message,
        tokens: message.usage.totalTokens,
        costCNY: calculateCnyCost(model.id, message.usage),
      };
    },
  };
}
