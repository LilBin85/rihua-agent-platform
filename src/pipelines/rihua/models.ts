import {
  calculateCost,
  createModels,
  createProvider,
  envApiKeyAuth,
  type AssistantMessage,
  type Message,
  type Model,
  type MutableModels,
  type Tool,
} from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/compat';

/**
 * 模型档位与 provider 装配（R-TYP-05：具体 model id 只出现在本文件）。
 *
 * - provider 为智谱（Zhipu GLM），按量计费端点，base URL 从环境变量读（R-ENV-03）
 * - strong = glm-5.3（思考 high），cheap = glm-5.3-flash（思考 low）：对应架构 §2 的
 *   「采集用便宜模型、分析产出用强模型」成本分层
 * - 另提供 dry-run provider：不联网、零成本，用于门禁演示与链路自检
 */

export type ModelTier = 'strong' | 'cheap';

/** 思考强度取值与 pi-ai 的 ThinkingLevel 对齐（low/medium/high/max/minimal/xhigh）。 */
export type ReasoningEffort = 'low' | 'high';

export interface TierConfig {
  readonly modelId: ModelId;
  readonly reasoning: ReasoningEffort;
}

/** 本阶段允许出现的模型 id（新增模型必须同时补价目表）。 */
export type ModelId = 'glm-5.3' | 'glm-5.3-flash';

/**
 * 人民币价目表：元 / 百万 tokens（R-TYP-04 集中一处，逻辑里不出现裸数字）。
 * 缓存存储当前「限时免费」，故 cacheWrite 记 0；收费后只改这一处。
 */
export const CNY_PRICE_PER_MILLION_TOKENS: Record<
  ModelId,
  { input: number; output: number; cacheRead: number; cacheWrite: number }
> = {
  'glm-5.3': { input: 8, output: 28, cacheRead: 2, cacheWrite: 0 },
  'glm-5.3-flash': { input: 0.8, output: 2.8, cacheRead: 0.23, cacheWrite: 0 },
};

/**
 * 档位 → 模型映射（R-TYP-05：具体 model id 只在这里出现）。
 * 与架构 §2 的分层一致：采集用便宜快模型（cheap），分析与产出用强模型（strong）。
 * Scout 固定走 cheap；M2 的 Analyst/Designer/Critic 走 strong。
 */
export const TIER_CONFIG: Record<ModelTier, TierConfig> = {
  strong: { modelId: 'glm-5.3', reasoning: 'high' },
  cheap: { modelId: 'glm-5.3-flash', reasoning: 'low' },
};

export const ZHIPU_PROVIDER_ID = 'zhipu';
export const ZHIPU_API_KEY_ENV = 'ZHIPU_API_KEY';
export const ZHIPU_BASE_URL_ENV = 'ZHIPU_BASE_URL';

/** GLM 模型上下文与最大输出（与 pi-ai 内置目录一致）。 */
const MODEL_CONTEXT_WINDOW = 1_000_000;
const MODEL_MAX_TOKENS = 131_072;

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
}

/**
 * 从注入的环境变量读配置（不在本模块直接读 process.env，便于测试）。
 * ZHIPU_BASE_URL 必须是到版本号的端点，例如 `https://open.bigmodel.cn/api/paas/v4`
 * —— 不能带 `/chat/completions`，OpenAI SDK 会自己拼（openai-completions.js:542-548）。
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

/** 一次 chat 调用的结果：原始 AssistantMessage + 从账本角度要用的用量。 */
export interface ScoutCompletion {
  readonly message: AssistantMessage;
  readonly tokens: number;
  readonly costCNY: number;
}

export interface ScoutChatRequest {
  readonly tier: ModelTier;
  readonly system: string;
  readonly messages: Message[];
  readonly tools: Tool[];
}

/**
 * Scout 依赖的 provider 抽象（任务包要求：接口 + 注入，节点内不碰 env/fetch）。
 * 测试用 FakeProvider（确定性），生产用 createZhipuProvider。
 */
export interface ScoutProvider {
  readonly name: string;
  chat(request: ScoutChatRequest): Promise<ScoutCompletion>;
}

function createZhipuModels(config: ZhipuConfig): MutableModels {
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
  return models;
}

/** 真 provider：配置缺失时在构造阶段就抛明确错误，不静默降级。 */
export function createZhipuProvider(config: ZhipuConfig): ScoutProvider {
  const models = createZhipuModels(config);

  return {
    name: ZHIPU_PROVIDER_ID,
    async chat(request: ScoutChatRequest): Promise<ScoutCompletion> {
      const tier = TIER_CONFIG[request.tier];
      const model = models.getModel(ZHIPU_PROVIDER_ID, tier.modelId);
      if (model === undefined) {
        throw new Error(`模型未在 provider 目录中注册：${tier.modelId}`);
      }

      const message = await models.completeSimple(
        model,
        { systemPrompt: request.system, messages: request.messages, tools: request.tools },
        { apiKey: config.apiKey, reasoning: tier.reasoning },
      );

      return {
        message,
        tokens: message.usage.totalTokens,
        costCNY: calculateCost(model, message.usage).total,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// dry-run provider：不联网、零成本，用于门禁演示与链路自检（--dry-run）
// ---------------------------------------------------------------------------

/** 取一条消息里的纯文本（三种 role 的 content 形态不同，统一成 string）。 */
function messageText(message: Message): string {
  if (message.role === 'toolResult' || message.role === 'assistant') {
    return message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
  }
  const content = message.content;
  return typeof content === 'string'
    ? content
    : content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
}

/** Scout 的首条用户消息固定含「品类：X；」，dry-run 从它取品类，避免硬编码业务值。 */
function extractCategory(messages: Message[]): string {
  for (const message of messages) {
    if (message.role !== 'user') continue;
    const matched = /品类：([^；\n]+)/.exec(messageText(message));
    if (matched?.[1] !== undefined) return matched[1].trim();
  }
  return '';
}

/** 从最近一条 toolResult 里取 list_reviews 返回的 sourceId，dry-run 用它构造 save_batch。 */
function extractSourceIds(messages: Message[]): string[] {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message === undefined || message.role !== 'toolResult') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(messageText(message));
    } catch {
      continue; // 不是 JSON（例如错误提示文本），换上一条继续找
    }
    if (typeof parsed !== 'object' || parsed === null || !('items' in parsed)) continue;
    const items = (parsed as { items?: unknown }).items;
    if (!Array.isArray(items)) continue;
    return items.flatMap((item) => {
      if (typeof item !== 'object' || item === null || !('sourceId' in item)) return [];
      return [String((item as { sourceId: unknown }).sourceId)];
    });
  }
  return [];
}

const DRY_RUN_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} as const;

/**
 * 确定性 provider：两轮工具调用 + 一轮收尾，全程零 tokens、零成本。
 * 只用于 `pnpm dev --dry-run` 与链路自检，不代表真实模型行为。
 */
export function createDryRunProvider(): ScoutProvider {
  const complete = (
    content: AssistantMessage['content'],
    stopReason: AssistantMessage['stopReason'] = 'toolUse',
  ): ScoutCompletion => ({
    message: {
      role: 'assistant',
      content,
      api: 'openai-completions',
      provider: 'dry-run',
      model: 'dry-run',
      usage: DRY_RUN_USAGE,
      stopReason,
      timestamp: Date.now(),
    },
    tokens: 0,
    costCNY: 0,
  });

  return {
    name: 'dry-run',
    async chat({ messages }: ScoutChatRequest): Promise<ScoutCompletion> {
      const round = messages.filter((message) => message.role === 'assistant').length + 1;

      if (round === 1) {
        return complete([
          { type: 'toolCall', id: 'dry-run-list', name: 'list_reviews', arguments: { category: extractCategory(messages), limit: 50, offset: 0 } },
        ]);
      }
      if (round === 2) {
        const ids = extractSourceIds(messages).slice(0, 5);
        if (ids.length > 0) {
          return complete([
            { type: 'toolCall', id: 'dry-run-save', name: 'save_batch', arguments: { sourceIds: ids } },
          ]);
        }
      }
      return complete(
        [{ type: 'text', text: '[dry-run] 采集完成，本次未调用任何真实模型。' }],
        'stop',
      );
    },
  };
}
