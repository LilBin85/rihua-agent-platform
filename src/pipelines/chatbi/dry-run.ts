import type { AssistantMessage, Message, Model, ToolCall } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import type { AgentRuntimeBinding, LlmProvider } from '../../core/types.js';
import { createDeterministicHarnessRuntime } from '../../core/harness/model-runtime.js';
import { completionStream, streamError } from '../../core/llm-provider.js';
import { parseSessionFacts } from '../../core/session.js';
import { candidateMetrics, ruleArbitrate } from './arbitrate.js';
import { DATA_MAX_DATE } from './constants.js';
import type { MetricCatalogItem } from './types.js';

/**
 * chatbi 的 dry-run provider（零成本链路自检，不是生产路径）：
 * 用确定性规则把问题映射成「指标 + 维度 + 时间范围」，再按理解结果发一次 query_metric。
 * 规则刻意只覆盖 50 题回归集的表达方式；真实语义理解走 LLM（createZhipuProvider）。
 */

const METRIC_KEYWORDS: { name: string; keywords: readonly string[] }[] = [
  { name: 'negative_review_rate', keywords: ['差评率', '差评占比', '负面率'] },
  { name: 'rating_avg', keywords: ['平均评分', '评分', '星级'] },
  { name: 'review_count', keywords: ['评论数', '评价数', '评论量'] },
  { name: 'avg_order_value', keywords: ['客单价', '平均每单', '每单金额'] },
  { name: 'order_count', keywords: ['订单量', '订单数', '单量'] },
  // 更具体的别名优先：「卖了多少钱」不能被「卖了多少」抢先匹配成销量（rc08 回归）
  { name: 'gmv', keywords: ['成交额', 'gmv', '销售额', '营收', '卖了多少钱'] },
  { name: 'units_sold', keywords: ['销量', '卖了多少', '件数', '售出'] },
];

const CATEGORY_VALUES = ['洗衣凝珠', '洗衣液', '柔顺剂'];
const REGION_VALUES = ['华东', '华南', '华北', '西南'];
const CHANNEL_VALUES = ['线上', '线下'];

const DRY_RUN_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} as const;

function completion(content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason'] = 'stop'): {
  message: AssistantMessage;
  tokens: number;
  costCNY: number;
} {
  return {
    message: {
      role: 'assistant',
      content,
      api: 'openai-completions',
      provider: 'chatbi-dry-run',
      model: 'chatbi-dry-run',
      usage: DRY_RUN_USAGE,
      stopReason,
      timestamp: 0,
    },
    tokens: 0,
    costCNY: 0,
  };
}

function messageText(messages: readonly Message[]): string {
  return JSON.stringify(messages).replaceAll('\\"', '"');
}

interface DryRunUnderstanding {
  intent: 'answer' | 'clarify';
  metric: string;
  dimensions: string[];
  granularity?: 'day' | 'month' | 'quarter' | 'year';
  timeRange: { start: string; end: string };
  filters: { dimension: string; values: string[] }[];
  comparison?: 'mom' | 'yoy';
  confidence: number;
  reason: string;
}

function timeRangeOf(question: string, fallback?: DryRunUnderstanding['timeRange']): DryRunUnderstanding['timeRange'] {
  const quarter = /(20\d{2})年?[Qq]([1-4])/.exec(question) ?? /(20\d{2})年第([一二三四])季度/.exec(question);
  if (quarter !== null) {
    const year = quarter[1] ?? '2025';
    const raw = quarter[2] ?? '1';
    const index = '一二三四'.includes(raw) ? '一二三四'.indexOf(raw) + 1 : Number(raw);
    const startMonth = (index - 1) * 3 + 1;
    const endMonth = startMonth + 2;
    return {
      start: `${year}-${String(startMonth).padStart(2, '0')}-01`,
      end: `${year}-${String(endMonth).padStart(2, '0')}-${endMonth === 12 ? 31 : 30}`,
    };
  }
  const year = /(20\d{2})年/.exec(question);
  if (year !== null) return { start: `${year[1]}-01-01`, end: `${year[1]}-12-31` };
  if (question.includes('最近三个月') || question.includes('近三个月')) {
    return { start: '2025-10-01', end: DATA_MAX_DATE };
  }
  if (question.includes('最近半年') || question.includes('近半年')) {
    return { start: '2025-07-01', end: DATA_MAX_DATE };
  }
  return fallback ?? { start: '2025-01-01', end: DATA_MAX_DATE };
}

/** 从会话要点里继承上一轮口径（M5.5-3）：问题本身没提指标时才用，属"追问"场景。 */
function inheritedUnderstanding(
  question: string,
  facts: Record<string, string | number>,
): DryRunUnderstanding | null {
  const metric = typeof facts.metric === 'string' ? facts.metric : '';
  if (!METRIC_KEYWORDS.some((candidate) => candidate.name === metric)) return null;

  const dimensions =
    typeof facts.dimensions === 'string'
      ? facts.dimensions.split(',').map((item) => item.trim()).filter((item) => item.length > 0)
      : [];
  const granularity =
    typeof facts.granularity === 'string' &&
    ['day', 'month', 'quarter', 'year'].includes(facts.granularity)
      ? (facts.granularity as DryRunUnderstanding['granularity'])
      : undefined;
  const timeRangeMatch =
    typeof facts.timeRange === 'string' ? /^(\d{4}-\d{2}-\d{2})~(\d{4}-\d{2}-\d{2})$/.exec(facts.timeRange) : null;
  const timeRange = timeRangeOf(question, timeRangeMatch === null
    ? undefined
    : { start: timeRangeMatch[1] ?? '', end: timeRangeMatch[2] ?? '' });

  const inherited: { dimension: string; values: string[] }[] =
    typeof facts.filters === 'string'
      ? facts.filters
          .split(';')
          .flatMap((item) => {
            const [dimension, values] = item.split('=');
            if (dimension === undefined || values === undefined) return [];
            return [{ dimension, values: values.split('/').filter((value) => value.length > 0) }];
          })
      : [];

  // 问题里明确提到的取值覆盖同一维度（"那华南呢" = 换区域，其余沿用）
  const overrides: { dimension: string; values: string[] }[] = [];
  const category = CATEGORY_VALUES.find((value) => question.includes(value));
  const region = REGION_VALUES.find((value) => question.includes(value));
  const channel = CHANNEL_VALUES.find((value) => question.includes(value));
  if (category !== undefined) overrides.push({ dimension: 'category', values: [category] });
  if (region !== undefined) overrides.push({ dimension: 'region', values: [region] });
  if (channel !== undefined) overrides.push({ dimension: 'channel', values: [channel] });

  const filters = [...inherited.filter((item) => !overrides.some((next) => next.dimension === item.dimension)), ...overrides];

  return {
    intent: 'answer',
    metric,
    dimensions,
    ...(granularity === undefined ? {} : { granularity }),
    timeRange,
    filters,
    confidence: 0.9,
    reason: `[dry-run] 沿用上文口径（指标 ${metric}），并按问题更新过滤条件`,
  };
}

export function dryRunUnderstanding(
  question: string,
  sessionFacts: Record<string, string | number> = {},
): DryRunUnderstanding {
  const metric = METRIC_KEYWORDS.find((candidate) =>
    candidate.keywords.some((keyword) => question.includes(keyword)),
  );
  if (metric === undefined) {
    const inherited = inheritedUnderstanding(question, sessionFacts);
    if (inherited !== null) return inherited;
    return {
      intent: 'clarify',
      metric: '',
      dimensions: [],
      timeRange: timeRangeOf(question),
      filters: [],
      confidence: 0.3,
      reason: '[dry-run] 问题中没有可识别的指标关键词，按歧义处理',
    };
  }
  const usesWord = (word: string, patterns: readonly string[]): boolean =>
    patterns.some((pattern) => question.includes(pattern)) && !question.includes(`不按${word}`);
  const dimensions: string[] = [];
  if (usesWord('品类', ['各品类', '分品类', '按品类', '品类分布'])) dimensions.push('category');
  if (usesWord('区域', ['各区域', '分区域', '按区域', '区域分布'])) dimensions.push('region');
  if (usesWord('渠道', ['各渠道', '分渠道', '按渠道', '渠道分布'])) dimensions.push('channel');
  if (usesWord('产品', ['各产品', '分产品', '按产品', '产品排名'])) dimensions.push('product');

  const filters: { dimension: string; values: string[] }[] = [];
  const category = CATEGORY_VALUES.find((value) => question.includes(value));
  const region = REGION_VALUES.find((value) => question.includes(value));
  const channel = CHANNEL_VALUES.find((value) => question.includes(value));
  if (category !== undefined && !dimensions.includes('category')) {
    filters.push({ dimension: 'category', values: [category] });
  }
  if (region !== undefined && !dimensions.includes('region')) {
    filters.push({ dimension: 'region', values: [region] });
  }
  if (channel !== undefined && !dimensions.includes('channel')) {
    filters.push({ dimension: 'channel', values: [channel] });
  }

  let granularity: DryRunUnderstanding['granularity'];
  if (question.includes('趋势') || question.includes('每月') || question.includes('月度') || question.includes('各月')) {
    granularity = 'month';
  } else if (question.includes('季度') && !question.includes('第')) {
    granularity = 'quarter';
  } else if (question.includes('每年') || question.includes('年度')) {
    granularity = 'year';
  }

  const comparison = question.includes('环比')
    ? ('mom' as const)
    : question.includes('同比')
      ? ('yoy' as const)
      : undefined;

  return {
    intent: 'answer',
    metric: metric.name,
    dimensions: comparison === undefined ? dimensions : [],
    ...(granularity === undefined ? {} : { granularity }),
    timeRange: timeRangeOf(question),
    filters,
    ...(comparison === undefined ? {} : { comparison }),
    confidence: 0.9,
    reason: `[dry-run] 规则解析：命中指标关键词 ${metric.name}`,
  };
}

function understandingFromPrompt(text: string): DryRunUnderstanding | null {
  const match = /已解析请求（必须优先使用）：(\{.*?\})(?:\\n|"|$)/s.exec(text);
  if (match === null || match[1] === undefined) return null;
  try {
    const parsed = JSON.parse(match[1]) as DryRunUnderstanding;
    return parsed;
  } catch {
    return null;
  }
}

const DRY_RUN_MODEL: Model<'openai-completions'> = {
  id: 'chatbi-dry-run',
  name: 'ChatBI dry-run',
  api: 'openai-completions',
  provider: 'chatbi-dry-run',
  baseUrl: 'http://localhost',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 1_024,
};

export function createChatbiDryRunProvider(catalog: readonly MetricCatalogItem[]): LlmProvider {
  const provider: LlmProvider = {
    name: 'chatbi-dry-run',
    async chat({ messages, node }) {
      if (node === 'understand') {
        const text = messageText(messages);
        const question = /用户问题：([^"\\\n]+)/.exec(text)?.[1]?.trim() ?? '';
        // M5.5-3：追问（如「那华南呢」）没有指标词时，继承上文要点里的指标与口径
        const understanding = dryRunUnderstanding(question, parseSessionFacts(text));
        const allowed = new Set(catalog.map((metric) => metric.name));
        return completion([
          {
            type: 'text',
            text: JSON.stringify(
              understanding.intent === 'answer' && !allowed.has(understanding.metric)
                ? { ...understanding, intent: 'clarify', confidence: 0.3 }
                : understanding,
            ),
          },
        ]);
      }

      if (node === 'arbitrate') {
        // 确定性裁决：候选集与规则都来自代码（与真实模型的输入完全一致，只是选择过程固定）
        const text = messageText(messages);
        const question = /用户问题：([^"\\\n]+)/.exec(text)?.[1]?.trim() ?? '';
        const candidates = candidateMetrics(question, catalog);
        return completion([{ type: 'text', text: JSON.stringify(ruleArbitrate(question, candidates)) }]);
      }

      if (node === 'query') {
        const text = messageText(messages);
        const assistantTurns = messages.filter((message) => message.role === 'assistant').length;
        const understanding = understandingFromPrompt(text);
        if (assistantTurns === 0 && understanding !== null && understanding.metric.length > 0) {
          if (text.includes('自纠错')) {
            return completion([{ type: 'text', text: '[dry-run] 无法自动修正该类校验问题。' }]);
          }
          const call: ToolCall = {
            type: 'toolCall',
            id: 'dry-run-query',
            name: 'query_metric',
            arguments: {
              metric: understanding.metric,
              dimensions: understanding.dimensions,
              ...(understanding.granularity === undefined ? {} : { granularity: understanding.granularity }),
              timeRange: understanding.timeRange,
              filters: understanding.filters,
              ...(understanding.comparison === undefined ? {} : { comparison: understanding.comparison }),
            },
          };
          return completion([call], 'toolUse');
        }
        return completion([{ type: 'text', text: '[dry-run] 查询完成。' }]);
      }

      return completion([{ type: 'text', text: '[dry-run] 无操作。' }]);
    },
  };

  const streamFn: StreamFn = async (_model, context) => {
    try {
      const output = await provider.chat({
        tier: 'strong',
        system: '',
        messages: context.messages,
        tools: [],
        node: 'query',
      });
      return await completionStream(output.message);
    } catch (error) {
      return streamError(error, DRY_RUN_MODEL);
    }
  };

  provider.agentRuntime = (): AgentRuntimeBinding => ({ model: DRY_RUN_MODEL, streamFn });
  provider.createHarnessRuntime = (context) => createDeterministicHarnessRuntime({
    providerId: provider.name,
    zeroCostModels: true,
    responder: async ({ model, prompt }) => {
      const { message } = await provider.chat({
        tier: 'strong',
        ...prompt,
        node: context?.node ?? 'query',
      });
      return completionStream({ ...message, model: model.id, provider: model.provider, api: model.api });
    },
  });
  return provider;
}
