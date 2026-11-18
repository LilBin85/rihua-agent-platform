import type { AssistantMessage, Message, ToolCall } from '@earendil-works/pi-ai';
import type { LlmProvider } from '../../core/types.js';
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
  { name: 'units_sold', keywords: ['销量', '卖了多少', '件数', '售出'] },
  { name: 'gmv', keywords: ['成交额', 'gmv', '销售额', '营收', '卖了多少钱'] },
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

function timeRangeOf(question: string): { start: string; end: string } {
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
  return { start: '2025-01-01', end: DATA_MAX_DATE };
}

export function dryRunUnderstanding(question: string): DryRunUnderstanding {
  const metric = METRIC_KEYWORDS.find((candidate) =>
    candidate.keywords.some((keyword) => question.includes(keyword)),
  );
  if (metric === undefined) {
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

export function createChatbiDryRunProvider(catalog: readonly MetricCatalogItem[]): LlmProvider {
  return {
    name: 'chatbi-dry-run',
    async chat({ messages, node }) {
      if (node === 'understand') {
        const text = messageText(messages);
        const question = /用户问题：([^"\\\n]+)/.exec(text)?.[1]?.trim() ?? '';
        const understanding = dryRunUnderstanding(question);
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

      if (node === 'query') {
        const text = messageText(messages);
        const assistantTurns = messages.filter((message) => message.role === 'assistant').length;
        const understanding = understandingFromPrompt(text);
        if (assistantTurns === 0 && understanding !== null && understanding.metric.length > 0) {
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
}
