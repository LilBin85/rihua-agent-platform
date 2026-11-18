import {
  calculateCost,
  createModels,
  createProvider,
  envApiKeyAuth,
  type AssistantMessage,
  type Message,
  type Model,
  type Tool,
} from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/compat';
import type { NodeName } from './types.js';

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
  /** 发起调用的节点名：dry-run provider 据此返回确定性结果，真 provider 忽略。 */
  readonly node?: NodeName;
}

/**
 * Scout 与各 LLM 节点共用的 provider 抽象（任务包要求：接口 + 注入，节点内不碰 env/fetch）。
 * 测试用 FakeProvider（确定性），生产用 createZhipuProvider。
 */
export interface ScoutProvider {
  readonly name: string;
  chat(request: ScoutChatRequest): Promise<ScoutCompletion>;
}

/** 语义别名：LLM 节点不叫 Scout，但复用同一个 provider 契约（R-TYP-05 档位抽象）。 */
export type LlmProvider = ScoutProvider;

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

/**
 * 从消息流里取 dry-run 需要两个值：品类（首条 user 消息固定写「品类：X；」）
 * 与已读到的 sourceId（list_reviews 结果）。序列化后一次正则扫描即可，
 * 不必按 role 逐个解构——这里只服务 --dry-run，不是生产路径。
 */
function dryRunInputs(messages: Message[]): { category: string; sourceIds: string[] } {
  // 工具结果里的 JSON 是二次编码的（字符串套字符串），先还原转义引号再扫描
  const text = JSON.stringify(messages).replaceAll('\\"', '"');
  const category = /品类：([^；\\"]+)/.exec(text)?.[1]?.trim() ?? '';
  const ids = [...text.matchAll(/"sourceId":"([^"]+)"/g)].flatMap((match) =>
    match[1] === undefined ? [] : [match[1]],
  );
  return { category, sourceIds: [...new Set(ids)] };
}

/**
 * --dry-run 的确定性 plan：只服务链路自检，不代表模型真实的拆解结果。
 * category 必须与本地数据集一致，否则 Scout 采不到数据（数据集只有洗衣凝珠）。
 */
const DRY_RUN_PLAN_FIELDS = {
  scope: { category: '洗衣凝珠', region: '全国', audience: '年轻家庭' },
  dataSources: ['dataset'],
  targetReviewCount: 200,
  deliverables: ['insights', 'prd', 'review-report'],
} as const;

function dryRunPlanText(messages: Message[]): string {
  const text = JSON.stringify(messages).replaceAll('\\"', '"');
  const topic = /调研命题：([^"\\\n]+)/.exec(text)?.[1]?.trim() ?? '';
  return JSON.stringify({ topic, ...DRY_RUN_PLAN_FIELDS });
}

/**
 * --dry-run 的确定性 insights：从提示词里的 representativeSourceIds 取值，
 * 保证引用一定能被代码溯源校验通过（也顺带验证了"引用必须真实存在"这条链路）。
 */
function dryRunInsightsText(messages: Message[]): string {
  const text = JSON.stringify(messages).replaceAll('\\"', '"');
  const ids = [
    ...new Set(
      [...text.matchAll(/"representativeSourceIds":\[(.*?)\]/g)].flatMap((match) =>
        [...(match[1] ?? '').matchAll(/"([^"]+)"/g)].flatMap((id) => (id[1] === undefined ? [] : [id[1]])),
      ),
    ),
  ];
  const pick = (index: number): string => ids[index % Math.max(ids.length, 1)] ?? '';
  return JSON.stringify({
    summary: '[dry-run] 基于代码聚类摘要生成的确定性洞察，不代表真实模型结论。',
    insights: [
      {
        id: 'I-1',
        kind: 'opportunity',
        statement: '[dry-run] 机会点：外膜溶解速度与快洗场景适配是主要改进方向。',
        sourceIds: [pick(0)],
      },
      {
        id: 'I-2',
        kind: 'negative_attribution',
        statement: '[dry-run] 差评归因：溶解性不足与单次成本感知是差评主因。',
        sourceIds: [pick(1)],
      },
      {
        id: 'I-3',
        kind: 'priority',
        statement: '[dry-run] 需求优先级：优先解决溶解性（P0），再优化留香与包装（P1）。',
        sourceIds: [pick(2)],
        priority: 'P0',
      },
    ],
  });
}

/**
 * --dry-run 的确定性 PRD：从提示词里的洞察 id（`**I-n**`）取引用，保证 features
 * 与 prd.md 的追溯关系在零成本链路里也是真的。
 */
function dryRunPrdText(messages: Message[]): string {
  const text = JSON.stringify(messages).replaceAll('\\"', '"');
  const insightIds = [...new Set([...text.matchAll(/\*\*(I-\d+)\*\*/g)].flatMap((match) => (match[1] === undefined ? [] : [match[1]])))];
  const idsFor = (index: number): string[] => {
    const id = insightIds[index % Math.max(insightIds.length, 1)];
    return id === undefined ? [] : [id];
  };
  const feature = (id: string, name: string, priority: 'P0' | 'P1' | 'P2', insightIndex: number) => ({
    id,
    name,
    description: `[dry-run] ${name}的确定性描述。`,
    priority,
    userStory: `作为年轻家庭用户，我希望${name}，以便日常洗衣更省事。`,
    acceptanceCriteria: ['Given 目标人群，When 使用产品，Then 对应体验指标可被测量'],
    insightIds: idsFor(insightIndex),
  });
  return JSON.stringify({
    title: '[dry-run] 洗衣凝珠年轻家庭产品方案',
    background: '[dry-run] 基于上游洞察生成的确定性 PRD，不代表真实模型结论。',
    goals: ['解决外膜溶解与快洗适配问题'],
    nonGoals: ['不做香型创新', '不做新渠道拓展'],
    features: [
      feature('F-1', '冷水快溶外膜', 'P0', 0),
      feature('F-2', '防潮密封包装', 'P1', 1),
      feature('F-3', '单次用量指引', 'P2', 2),
    ],
    risks: ['溶解性改进需配方测试支撑', '功效宣称需合规审核'],
    metrics: ['差评率下降', '复购率提升'],
    prototypeBrief: ['商详页卖点区突出速溶与防潮', '洗护指引卡片说明投放量与程序选择'],
  });
}

/**
 * --dry-run 的确定性 MemoryWriter 候选：从提示词里的 sourcePath 标注取路径、
 * sourceId 取引用，保证候选校验（白名单 / sourceIds 存在性）在零成本链路里也是真的。
 */
function dryRunMemoryText(messages: Message[]): string {
  const text = JSON.stringify(messages).replaceAll('\\"', '"');
  const sourcePath = /\[sourcePath=([^\]]+)\]/.exec(text)?.[1] ?? 'analysis/insights.md';
  const ids = [...new Set([...text.matchAll(/"sourceId":"([^"]+)"/g)].map((m) => m[1]!))];
  return JSON.stringify({
    candidates: [
      {
        kind: 'insight',
        key: '外膜溶解',
        text: '[dry-run] 外膜溶解速度是洗衣凝珠差评的第一归因，冷水快溶是优先改进方向。',
        confidence: 0.9,
        importance: 4,
        sourcePath,
        ...(ids.length > 0 ? { sourceIds: ids.slice(0, 2) } : {}),
      },
      {
        kind: 'episode',
        key: '洗衣凝珠调研',
        text: '[dry-run] 本次围绕洗衣凝珠年轻家庭市场完成评论采集、洞察提炼与 PRD 设计。',
        confidence: 0.8,
        importance: 2,
        sourcePath,
      },
    ],
  });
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
    async chat({ messages, node }: ScoutChatRequest): Promise<ScoutCompletion> {
      // plan 与 analyst 不调用工具，靠 node 标识与 Scout 的采集剧本区分（真 provider 忽略该字段）
      if (node === 'plan') {
        return complete([{ type: 'text', text: dryRunPlanText(messages) }], 'stop');
      }
      if (node === 'analyst') {
        return complete([{ type: 'text', text: dryRunInsightsText(messages) }], 'stop');
      }
      if (node === 'designer') {
        return complete([{ type: 'text', text: dryRunPrdText(messages) }], 'stop');
      }
      if (node === 'critic') {
        return complete(
          [
            {
              type: 'text',
              text: JSON.stringify({
                score: 4.2,
                summary: '[dry-run] 确定性评审：rubric 固定项与追溯性均满足。',
                issues: [],
              }),
            },
          ],
          'stop',
        );
      }
      if (node === 'memory') {
        return complete([{ type: 'text', text: dryRunMemoryText(messages) }], 'stop');
      }

      const round = messages.filter((message) => message.role === 'assistant').length + 1;
      const { category, sourceIds } = dryRunInputs(messages);

      if (round === 1) {
        return complete([
          {
            type: 'toolCall',
            id: 'dry-run-list',
            name: 'list_reviews',
            arguments: { category, limit: 50, offset: 0 },
          },
        ]);
      }
      if (round === 2 && sourceIds.length > 0) {
        return complete([
          {
            type: 'toolCall',
            id: 'dry-run-save',
            name: 'save_batch',
            arguments: { sourceIds: sourceIds.slice(0, 5) },
          },
        ]);
      }
      return complete(
        [{ type: 'text', text: '[dry-run] 采集完成，本次未调用任何真实模型。' }],
        'stop',
      );
    },
  };
}
