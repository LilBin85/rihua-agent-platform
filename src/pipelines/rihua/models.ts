import { createAssistantMessageEventStream, type Api, type AssistantMessage, type AssistantMessageEventStream, type Message, type Model, type ToolCall } from '@earendil-works/pi-ai';
import { createDeterministicHarnessRuntime } from '../../core/harness/model-runtime.js';
import type {
  HarnessRuntimeBinding,
  ScoutChatRequest,
  ScoutCompletion,
  ScoutProvider,
} from '../../core/types.js';

/**
 * rihua 的 dry-run provider 与 provider 公开 API 的兼容出口。
 *
 * M4-1：真实智谱 provider / 档位映射 / 价目表已搬入 `src/core/llm-provider.ts`
 * （chatbi 也要用同一套 provider，provider 属平台底座而非 rihua 业务）。
 * 本文件只保留 `--dry-run` 的业务剧本（plan/insights/prd/critic/memory 的确定性输出）。
 */

export {
  CNY_PRICE_PER_MILLION_TOKENS,
  ProviderNotConfiguredError,
  TIER_CONFIG,
  ZHIPU_API_KEY_ENV,
  ZHIPU_BASE_URL_ENV,
  ZHIPU_PROVIDER_ID,
  calculateCnyCost,
  createZhipuProvider,
  estimateMaxCnyCost,
  loadZhipuConfig,
  type CnyUsageBreakdown,
  type ModelId,
  type ReasoningEffort,
  type TierConfig,
  type ZhipuConfig,
} from '../../core/llm-provider.js';
export type {
  HarnessRuntimeBinding,
  ModelTier,
  ScoutCompletion,
  ScoutChatRequest,
  ScoutProvider,
  LlmProvider,
} from '../../core/types.js';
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
  // M5.5-3：会话追问里 Plan 会带「品类线索：X」，dry-run 据此换品类（否则永远只出洗衣凝珠）
  const hint = /品类线索：([^"\\\n；]+)/.exec(text)?.[1]?.trim();
  const scope =
    hint === undefined
      ? DRY_RUN_PLAN_FIELDS.scope
      : { ...DRY_RUN_PLAN_FIELDS.scope, category: hint };
  return JSON.stringify({ topic, ...DRY_RUN_PLAN_FIELDS, scope });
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
 *
 * M8-2：prompt 的「已有记忆」块里出现同 key 条目时输出 `update`（带 memoryId），
 * 否则 `add`——保证 dry-run 也能验证写时合并，且重复跑不会持续堆条目。
 */
function dryRunMemoryText(messages: Message[]): string {
  const text = JSON.stringify(messages).replaceAll('\\"', '"');
  const sourcePath = /\[sourcePath=([^\]]+)\]/.exec(text)?.[1] ?? 'analysis/insights.md';
  const ids = [...new Set([...text.matchAll(/"sourceId":"([^"]+)"/g)].map((m) => m[1]!))];
  const existing = new Map(
    [...text.matchAll(/\[memoryId=(mem-[a-z0-9]+)\] key=([^\s]+)/g)].map((m) => [m[2]!, m[1]!]),
  );
  const opFields = (key: string): { op: 'add' | 'update'; memoryId?: string } => {
    const memoryId = existing.get(key);
    return memoryId === undefined ? { op: 'add' as const } : { op: 'update' as const, memoryId };
  };
  return JSON.stringify({
    candidates: [
      {
        ...opFields('外膜溶解'),
        kind: 'insight',
        key: '外膜溶解',
        text: '[dry-run] 外膜溶解速度是洗衣凝珠差评的第一归因，冷水快溶是优先改进方向。',
        confidence: 0.9,
        importance: 4,
        sourcePath,
        ...(ids.length > 0 ? { sourceIds: ids.slice(0, 2) } : {}),
      },
      {
        ...opFields('洗衣凝珠调研'),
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
function toolCallCompletionStream(model: Model<Api>, call: ToolCall): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const partial: AssistantMessage = {
    role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'pending', timestamp: Date.now(),
  };
  const message: AssistantMessage = { ...partial, content: [call], stopReason: 'toolUse' };
  queueMicrotask(() => {
    stream.push({ type: 'start', partial });
    stream.push({ type: 'toolcall_start', contentIndex: 0, partial: message });
    stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: call, partial: message });
    stream.push({ type: 'done', reason: 'toolUse', message });
    stream.end(message);
  });
  return stream;
}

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
    createHarnessRuntime(context): Promise<HarnessRuntimeBinding> {
      const targetNode = context?.node ?? 'plan';
      return createDeterministicHarnessRuntime({
        providerId: 'dry-run',
        zeroCostModels: true,
        responder: ({ prompt, model }) => {
          const messages = [...prompt.messages];
          if (targetNode === 'plan') return dryRunPlanText(messages);
          if (targetNode === 'analyst') return dryRunInsightsText(messages);
          if (targetNode === 'designer') return dryRunPrdText(messages);
          if (targetNode === 'critic') return JSON.stringify({
            score: 4.2, summary: '[dry-run] 确定性评审：rubric 固定项与追溯性均满足。', issues: [],
          });
          if (targetNode === 'memory') return dryRunMemoryText(messages);

          const round = messages.filter((message) => message.role === 'assistant').length + 1;
          const { category, sourceIds } = dryRunInputs(messages);
          if (round === 1) return toolCallCompletionStream(model, {
            type: 'toolCall', id: 'dry-run-list', name: 'list_reviews', arguments: { category, limit: 50, offset: 0 },
          });
          if (round === 2 && sourceIds.length > 0) return toolCallCompletionStream(model, {
            type: 'toolCall', id: 'dry-run-save', name: 'save_batch', arguments: { sourceIds: sourceIds.slice(0, 5) },
          });
          return '[dry-run] 采集完成，本次未调用任何真实模型。';
        },
      });
    },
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