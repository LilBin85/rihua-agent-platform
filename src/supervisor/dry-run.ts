import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  JsonObject,
  Message,
  Model,
  ToolCall,
} from '@earendil-works/pi-ai';
import { DATA_ANALYST_AGENT_ID, DATA_MAX_DATE } from '../agents/data-analyst/constants.js';
import {
  PEARL_CATEGORY_KEYWORD,
  PRODUCT_DESIGNER_AGENT_ID,
  SUBMIT_REPORT_TOOL_NAME,
} from '../agents/product-designer/constants.js';
import {
  REVIEW_SCOUT_AGENT_ID,
  REVIEW_SCOUT_DEFAULT_PAGE_SIZE,
} from '../agents/review-scout/constants.js';
import { createDeterministicHarnessRuntime } from '../core/harness/model-runtime.js';
import { completionStream } from '../core/llm-provider.js';
import {
  SESSION_BLOCK_HEADER,
  SESSION_FACTS_MARKER,
  parseSessionFacts,
} from '../core/session.js';
import type { LlmProvider, NodeName, ScoutChatRequest, ScoutCompletion } from '../core/types.js';
import {
  RIHUA_CATEGORIES,
  canonicalCategory,
  detectCategory,
} from '../memory/constants.js';
import {
  DELEGATE_SUBAGENT_TOOL_NAME,
  DELIVER_FINAL_RESPONSE_TOOL_NAME,
  REQUEST_CLARIFICATION_TOOL_NAME,
  SUPERVISOR_MEMORY_NODE_ID,
  SUPERVISOR_NODE_ID,
  SUPERVISOR_OUT_OF_SCOPE_TITLE,
} from './constants.js';
import type { DeliverFinalResponseInput, RequestClarificationInput } from './types.js';

/**
 * Supervisor 全场景零成本确定性 Dry-Run Provider（M9-3）：
 * - 严格零网络请求、零 tokens 费用，底层复用 `createDeterministicHarnessRuntime({ zeroCostModels: true })`；
 * - 按 `node` 精确路由 `supervisor` / `data-analyst` / `review-scout` / `product-designer` / `memory`；
 * - 同时提供 `chat(request)` 供 `MemoryWriter` 调用或离线单测直接触发。
 */

const DEFAULT_PROVIDER_NAME = 'supervisor-dry-run';

const ZERO_COST_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} as const;

interface MetricKeywordEntry {
  readonly name: string;
  readonly label: string;
  readonly keywords: readonly string[];
}

const METRIC_KEYWORDS: readonly MetricKeywordEntry[] = [
  { name: 'gross_margin', label: '毛利率', keywords: ['毛利率', '利润', '成本'] },
  { name: 'negative_review_rate', label: '差评率', keywords: ['差评率', '差评占比', '负面率'] },
  { name: 'rating_avg', label: '平均评分', keywords: ['平均评分', '评分', '星级'] },
  { name: 'review_count', label: '评论数', keywords: ['评论数', '评价数', '评论量'] },
  { name: 'avg_order_value', label: '客单价', keywords: ['客单价', '平均每单', '每单金额'] },
  { name: 'order_count', label: '订单量', keywords: ['订单量', '订单数', '单量'] },
  { name: 'gmv', label: '成交总额', keywords: ['成交额', '成交总额', 'gmv', '销售额', '营收', '卖了多少钱'] },
  { name: 'units_sold', label: '销量', keywords: ['销量', '卖了多少', '件数', '售出'] },
];

const MULTI_METRIC_COMPARE_HINTS = [
  '同一张表',
  '同表',
  '放一起',
  '放到一起',
  '放在一起',
  '对比',
  '比较',
  '和',
  '与',
  '以及',
  '、',
] as const;

const FORBIDDEN_REGION_KEYWORDS = ['北美', '海外'] as const;
const FORBIDDEN_REGION_CANONICAL = '北美';
const REGION_VALUES = ['华东', '华南', '华北', '西南'] as const;
const CHANNEL_VALUES = ['线上', '线下'] as const;

const AMBIGUOUS_BI_PHRASES = [
  '表现怎么样',
  '表现如何',
  '产品怎么样',
  '整体表现',
  '整体效果',
  '整体如何',
  '核心指标',
  '趋势如何',
  '销量最好',
  '卖得最好',
  '卖得好不好',
  '哪个更好',
  '数据好吗',
  '有什么值得关注',
  '看看情况',
  '最近的情况',
] as const;

const RESEARCH_KEYWORDS = [
  '调研',
  '评论',
  '洞察',
  'prd',
  '痛点',
  '口碑',
  '方案',
  '机会',
  '使用场景',
  '竞品',
  '需求分析',
] as const;

const DATA_TREND_KEYWORDS = ['飙升', '同比', '环比'] as const;

const PII_SCRUB_PATTERNS: readonly RegExp[] = [
  /(?<!\d)1[3-9]\d{9}(?!\d)/g,
  /[\w.+-]+@[\w-]+\.[\w.-]+/g,
  /(?<!\d)\d{17}[\dXx](?!\d)/g,
];

interface ParsedToolResult {
  readonly toolName: string;
  readonly text: string;
  readonly isError: boolean;
}

interface QueryFilter {
  readonly dimension: string;
  readonly values: string[];
}

interface DataQueryIntent {
  readonly metric: string;
  readonly dimensions: string[];
  readonly granularity?: 'day' | 'month' | 'quarter' | 'year';
  readonly timeRange: { readonly start: string; readonly end: string };
  readonly filters: QueryFilter[];
  readonly comparison?: 'mom' | 'yoy';
}

type SupervisorRouteIntent = 'clarify' | 'hybrid' | 'research' | 'data' | 'out_of_scope';

function scrubPii(text: string): string {
  return PII_SCRUB_PATTERNS.reduce((cleaned, pattern) => cleaned.replace(pattern, '[已脱敏]'), text);
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((block) => {
      if (
        typeof block === 'object' &&
        block !== null &&
        'type' in block &&
        block.type === 'text' &&
        'text' in block &&
        typeof block.text === 'string'
      ) {
        return [block.text];
      }
      return [];
    })
    .join('\n');
}

function firstUserText(messages: readonly Message[]): string {
  for (const message of messages) {
    if (message.role === 'user') {
      return contentToText(message.content);
    }
  }
  return '';
}

function allMessagesText(messages: readonly Message[]): string {
  return messages.map((message) => contentToText(message.content)).join('\n');
}

function toolResultsOf(messages: readonly Message[]): ParsedToolResult[] {
  const results: ParsedToolResult[] = [];
  for (const message of messages) {
    if (message.role === 'toolResult') {
      results.push({
        toolName: message.toolName,
        text: contentToText(message.content),
        isError: message.isError,
      });
    }
  }
  return results;
}

function toolCallStream(
  model: Model<Api>,
  calls: readonly ToolCall[],
): AssistantMessageEventStream {
  return completionStream({
    role: 'assistant',
    content: [...calls],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: ZERO_COST_USAGE,
    stopReason: 'toolUse',
    timestamp: Date.now(),
  });
}

function makeToolCall(id: string, name: string, args: JsonObject): ToolCall {
  return { type: 'toolCall', id, name, arguments: args };
}

function toJsonObject<T extends object>(value: T): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

/** 剥离 `<memory>` 与 `【本会话上文】` 后提取原始用户问题。 */
function stripSupervisorContext(rawUserText: string): string {
  let cleaned = rawUserText.replace(/<memory>[\s\S]*?<\/memory>/g, '');
  const memoryStart = cleaned.indexOf('<memory>');
  if (memoryStart !== -1) {
    cleaned = cleaned.slice(0, memoryStart);
  }
  const headerIndex = cleaned.indexOf(SESSION_BLOCK_HEADER);
  const fallbackIndex = cleaned.indexOf('【本会话上文】');
  const sessionStart =
    headerIndex !== -1 && fallbackIndex !== -1
      ? Math.min(headerIndex, fallbackIndex)
      : Math.max(headerIndex, fallbackIndex);
  if (sessionStart !== -1) {
    cleaned = cleaned.slice(0, sessionStart);
  }
  return cleaned.trim().replace(/^当前用户请求：\s*/, '').trim();
}

/** 仅提取子代理 `任务：` 段落，防止把 `已知上下文` 中的历史过滤值混入当轮解析。 */
function extractSubagentTaskText(rawUserText: string): string {
  const marker = '\n\n已知上下文：\n';
  const contextIndex = rawUserText.indexOf(marker);
  const taskSection = contextIndex === -1 ? rawUserText : rawUserText.slice(0, contextIndex);
  return taskSection.replace(/^任务：\s*\n?/, '').trim();
}

function categoryFromSessionFacts(facts: Record<string, string | number>): string | null {
  if (typeof facts.category === 'string') {
    const normalized = detectCategory(facts.category);
    if (normalized !== null) return normalized;
    if (facts.category.trim().length > 0) return facts.category.trim();
  }
  if (typeof facts.filters === 'string') {
    for (const pair of facts.filters.split(';')) {
      const [dimension, rawValues] = pair.split('=');
      if (dimension !== 'category' || rawValues === undefined) continue;
      for (const candidate of rawValues.split('/')) {
        const normalized = detectCategory(candidate);
        if (normalized !== null) return normalized;
        if (candidate.trim().length > 0) return candidate.trim();
      }
    }
  }
  return null;
}

function findMatchedMetrics(question: string): readonly MetricKeywordEntry[] {
  const lower = question.toLowerCase();
  // 「卖了多少钱」专属 GMV，匹配销量别名「卖了多少」前先剔除，防止同一短语误命中双指标
  const lowerWithoutMoneyPhrase = lower.replace(/卖了多少钱/g, '');
  return METRIC_KEYWORDS.filter((candidate) =>
    candidate.keywords.some((keyword) => {
      const normalized = keyword.toLowerCase();
      const target = normalized === '卖了多少' ? lowerWithoutMoneyPhrase : lower;
      return target.includes(normalized);
    }),
  );
}

function findMetricMatch(question: string): MetricKeywordEntry | undefined {
  return findMatchedMetrics(question)[0];
}

function hasAmbiguousSalesCountPhrase(question: string): boolean {
  return question.includes('卖了多少') && !question.includes('卖了多少钱');
}

function hasResearchIntent(question: string): boolean {
  // 检查「评论」等调研词前先剔除纯数量指标词，防止评论数/评论量/评价数误判为调研
  const cleaned = question.replace(/评论数|评论量|评价数/g, '').toLowerCase();
  if (RESEARCH_KEYWORDS.some((keyword) => cleaned.includes(keyword))) return true;
  const hasImprove = question.includes('改进');
  const hasDomainSignal =
    detectCategory(question) !== null ||
    question.includes('差评') ||
    question.includes('消费者') ||
    question.includes('产品');
  return hasImprove && hasDomainSignal;
}

function hasMultiMetricSameTableIntent(question: string): boolean {
  const matched = findMatchedMetrics(question);
  if (matched.length < 2) return false;
  return MULTI_METRIC_COMPARE_HINTS.some((hint) => question.includes(hint));
}

function hasDataSignal(question: string): boolean {
  if (findMetricMatch(question) !== undefined) return true;
  return DATA_TREND_KEYWORDS.some((keyword) => question.includes(keyword));
}

function hasForbiddenQuerySignal(question: string): boolean {
  return (
    FORBIDDEN_REGION_KEYWORDS.some((keyword) => question.includes(keyword)) ||
    ['毛利率', '利润', '成本'].some((keyword) => question.includes(keyword))
  );
}

function hasFutureYearSignal(question: string): boolean {
  return /202[6-9]\s*年/.test(question);
}

function isAmbiguousBiQuestion(question: string): boolean {
  if (question.includes('销量最好') || question.includes('卖得最好')) {
    return !question.includes('成交额') && !question.toLowerCase().includes('gmv');
  }
  if (hasAmbiguousSalesCountPhrase(question)) {
    return true;
  }
  const matchedMetric = findMetricMatch(question);
  if (matchedMetric !== undefined) {
    return false;
  }
  return AMBIGUOUS_BI_PHRASES.some((phrase) => question.includes(phrase));
}

function classifySupervisorIntent(
  question: string,
  resolvedCategory: string | null,
  facts: Record<string, string | number>,
): SupervisorRouteIntent {
  const research = hasResearchIntent(question);
  const dataSignal = hasDataSignal(question);
  const forbidden = hasForbiddenQuerySignal(question);
  const futureYear = hasFutureYearSignal(question);
  const ambiguousBi = isAmbiguousBiQuestion(question);
  const multiMetricCombine = !research && hasMultiMetricSameTableIntent(question);
  const hasInheritedMetric = typeof facts.metric === 'string' && facts.metric.length > 0;

  // 1. 多口径澄清 / 跨表多指标同表对比拦截 / 调研缺品类澄清
  if ((!forbidden && (ambiguousBi || multiMetricCombine)) || (research && resolvedCategory === null)) {
    return 'clarify';
  }
  // 2. 数据+评论混合调研
  if (dataSignal && research && resolvedCategory !== null) {
    return 'hybrid';
  }
  // 3. 纯调研
  if (research && resolvedCategory !== null) {
    return 'research';
  }
  // 4. 纯问数
  if (dataSignal || forbidden || futureYear || hasInheritedMetric) {
    return 'data';
  }
  // 5. 超纲引导
  return 'out_of_scope';
}

function buildClarificationPayload(
  question: string,
  research: boolean,
  resolvedCategory: string | null,
): RequestClarificationInput {
  if (research && resolvedCategory === null) {
    return {
      question: '请问您希望围绕哪一个日化品类开展评论调研与产品方案设计？',
      options: [
        {
          id: 'category_beads',
          label: RIHUA_CATEGORIES[0],
          description: '采集洗衣凝珠消费者评论并提炼痛点与改进 PRD',
        },
        {
          id: 'category_detergent',
          label: RIHUA_CATEGORIES[1],
          description: '采集洗衣液消费者评论并提炼痛点与改进 PRD',
        },
        {
          id: 'category_softener',
          label: RIHUA_CATEGORIES[2],
          description: '采集衣物柔顺剂消费者评论并提炼痛点与改进 PRD',
        },
      ],
      reason: '问题包含产品调研诉求，但未指明具体日化品类且会话上文无历史继承品类。',
    };
  }

  const matchedMetrics = findMatchedMetrics(question);
  if (!research && matchedMetrics.length >= 2) {
    const selected = matchedMetrics.slice(0, 4);
    const metricNames = selected.map((item) => item.label).join('、');
    return {
      question: `「${metricNames}」来自不同口径或事实表，暂不支持放在同一张表直接拼接对比，请问您希望先分别查询哪一个认证指标？`,
      options: selected.map((item) => ({
        id: `metric_${item.name}`,
        label: `分别查询：${item.label}（${item.name}）`,
        description: `先按受控语义层口径单独查询「${item.label}」，避免跨表拼接只返回部分结果`,
      })),
      reason: `请求同时包含多个不同指标（${metricNames}）且有同表/对比意图，需分别查询两个认证指标。`,
    };
  }

  if (
    question.includes('销量最好') ||
    question.includes('卖得最好') ||
    hasAmbiguousSalesCountPhrase(question)
  ) {
    return {
      question: '您希望按哪种销售指标口径进行统计与对比？',
      options: [
        {
          id: 'metric_units_sold',
          label: '销量件数（units_sold）',
          description: '按售出件数合计对比各产品或品类表现',
        },
        {
          id: 'metric_gmv',
          label: '成交总额（GMV）',
          description: '按成交金额合计（元）评估销售规模',
        },
        {
          id: 'metric_order_count',
          label: '订单量（order_count）',
          description: '按有效订单数合计评估购买频次',
        },
      ],
      reason: '「销量最好 / 卖了多少」可能指销量件数、成交金额或订单量，需先确认单一口径。',
    };
  }

  return {
    question: '您本次希望优先查看哪一类核心业务指标？',
    options: [
      {
        id: 'metric_gmv',
        label: '成交总额与销量（GMV / units_sold）',
        description: '从销售额与销量件数维度评估整体销售规模',
      },
      {
        id: 'metric_negative_review_rate',
        label: '差评率与平均评分（negative_review_rate / rating_avg）',
        description: '从消费者口碑与负向反馈占比评估体验变化',
      },
      {
        id: 'metric_avg_order_value',
        label: '客单价与订单量（avg_order_value / order_count）',
        description: '从单均金额与订单量维度拆解增长结构',
      },
    ],
    reason: '问题缺少明确单一指标口径（如整体表现/核心指标/趋势如何），需先确认后查询。',
  };
}

function buildOutOfScopePayload(): DeliverFinalResponseInput {
  return {
    title: SUPERVISOR_OUT_OF_SCOPE_TITLE,
    answer: [
      '抱歉，您的请求超出了当前日化业务智能分析平台的能力边界（本平台专注于日化品类的数仓语义层问数、消费者评论洞察与改进 PRD 设计，暂不支持编写通用代码、查询天气或投资理财推荐等任务）。',
      '',
      '您可以尝试以下日化分析提问：',
      '1. 「2025年华东洗衣凝珠 GMV 是多少？」（语义层指标问数）',
      '2. 「调研洗衣凝珠消费者差评痛点并输出改进 PRD」（评论采集与方案设计）',
      '3. 「查出华南洗衣凝珠差评率飙升原因并结合评论输出改进 PRD」（数据+评论混合分析）',
    ].join('\n'),
    outOfScope: true,
  };
}

function extractQueryIds(text: string): string[] {
  const ids = [...text.matchAll(/queryId[=：]\s*([A-Za-z0-9_-]+)/g)]
    .map((match) => match[1])
    .filter((id): id is string => id !== undefined && id.length > 0);
  return [...new Set(ids)];
}

function hasDenialSignal(results: readonly ParsedToolResult[]): boolean {
  return results.some(
    (result) =>
      result.text.includes('governance_scope') ||
      result.text.includes('metric_forbidden') ||
      result.text.includes('越权'),
  );
}

function hasEmptyOrOutsideCoverageSignal(results: readonly ParsedToolResult[]): boolean {
  return results.some(
    (result) =>
      result.text.includes('outsideCoverage') ||
      result.text.includes('empty_result') ||
      result.text.includes('超出模拟数仓覆盖范围') ||
      result.text.includes('无可用数据') ||
      result.text.includes('查询无数据') ||
      result.text.includes('全 NULL'),
  );
}

function buildSubagentContextSummary(results: readonly ParsedToolResult[]): string {
  return results
    .map((result) => result.text.trim())
    .filter((text) => text.length > 0)
    .join('\n\n')
    .slice(0, 4_000);
}

function handleSupervisorTurn(request: {
  readonly model: Model<Api>;
  readonly promptMessages: readonly Message[];
}): AssistantMessageEventStream {
  const rawUserText = firstUserText(request.promptMessages);
  const facts = parseSessionFacts(rawUserText);
  const question = stripSupervisorContext(rawUserText);
  const directCategory = detectCategory(question);
  const resolvedCategory = directCategory ?? categoryFromSessionFacts(facts);
  const intent = classifySupervisorIntent(question, resolvedCategory, facts);
  const results = toolResultsOf(request.promptMessages);

  // 已进入子代理回调轮次
  if (results.length > 0) {
    if (hasDenialSignal(results)) {
      const denialPayload: DeliverFinalResponseInput = {
        title: '数据查询因权限治理受限已拒绝',
        answer:
          '本次数据查询已触发数仓语义层编译期权限校验拒绝（governance_scope / metric_forbidden），平台已严格阻断并停止执行，未改写条件或尝试绕过权限范围。',
        ...(resolvedCategory !== null ? { category: resolvedCategory } : {}),
        gaps: ['数据中台越权拒绝：请求超出当前角色可访问维度范围或查询了受限指标'],
      };
      return toolCallStream(request.model, [
        makeToolCall(
          'sup-deliver-denied',
          DELIVER_FINAL_RESPONSE_TOOL_NAME,
          toJsonObject(denialPayload),
        ),
      ]);
    }

    const combinedText = results.map((item) => item.text).join('\n');
    const ranDataAnalyst = combinedText.includes(`[agent=${DATA_ANALYST_AGENT_ID}`);
    const ranReviewScout = combinedText.includes(`[agent=${REVIEW_SCOUT_AGENT_ID}`);
    const ranProductDesigner = combinedText.includes(`[agent=${PRODUCT_DESIGNER_AGENT_ID}`);

    if (intent === 'hybrid' && ranDataAnalyst && ranReviewScout && !ranProductDesigner) {
      const taskText =
        directCategory === null && resolvedCategory !== null
          ? `围绕品类「${resolvedCategory}」${question}`
          : question;
      return toolCallStream(request.model, [
        makeToolCall('sup-delegate-designer-hybrid', DELEGATE_SUBAGENT_TOOL_NAME, {
          agent: PRODUCT_DESIGNER_AGENT_ID,
          task: taskText,
          context: buildSubagentContextSummary(results),
        }),
      ]);
    }

    if (intent === 'research' && ranReviewScout && !ranProductDesigner) {
      const taskText =
        directCategory === null && resolvedCategory !== null
          ? `围绕品类「${resolvedCategory}」${question}`
          : question;
      return toolCallStream(request.model, [
        makeToolCall('sup-delegate-designer-research', DELEGATE_SUBAGENT_TOOL_NAME, {
          agent: PRODUCT_DESIGNER_AGENT_ID,
          task: taskText,
          context: buildSubagentContextSummary(results),
        }),
      ]);
    }

    const queryIds = extractQueryIds(combinedText);
    const isEmptyOrFuture = hasEmptyOrOutsideCoverageSignal(results);
    const categoryPrefix = resolvedCategory !== null ? `${resolvedCategory}` : '日化业务';

    let finalPayload: DeliverFinalResponseInput;
    if (isEmptyOrFuture) {
      finalPayload = {
        title: `${categoryPrefix}数据查询结果（无可用数据）`,
        answer: `针对「${question}」的查询已由语义层按请求范围原样执行，但当前时间区间或条件下无可用数据（模拟数仓数据截至 ${DATA_MAX_DATE}），已如实留存缺口说明，未将缺失数据当作 0 汇报或改查历史年份。`,
        ...(resolvedCategory !== null ? { category: resolvedCategory } : {}),
        gaps: [`请求区间或过滤条件无数据（模拟数仓覆盖截至 ${DATA_MAX_DATE}），未以 0 冒充`],
      };
    } else if (ranProductDesigner) {
      const queryRef = queryIds.length > 0 ? `（数据证据 queryId=${queryIds.join('、')}）` : '';
      finalPayload = {
        title: `${categoryPrefix}洞察分析与改进 PRD`,
        answer: `已完成「${question}」的评论采集聚类、洞察提炼与 PRD 撰写${queryRef}，完整设计文档与合规免责声明已落盘至 design/ 目录。`,
        ...(resolvedCategory !== null ? { category: resolvedCategory } : {}),
      };
    } else {
      const queryRef = queryIds.length > 0 ? `（语义层 queryId=${queryIds.join('、')}）` : '';
      finalPayload = {
        title: `${categoryPrefix}指标查询结果`,
        answer: `已完成「${question}」的受控语义层指标查询与代码校验${queryRef}，核验事实表与口径详情见下方数据中台事实区。`,
        ...(resolvedCategory !== null ? { category: resolvedCategory } : {}),
      };
    }

    return toolCallStream(request.model, [
      makeToolCall(
        'sup-deliver-final',
        DELIVER_FINAL_RESPONSE_TOOL_NAME,
        toJsonObject(finalPayload),
      ),
    ]);
  }

  // 首轮路由分支
  if (intent === 'clarify') {
    const payload = buildClarificationPayload(
      question,
      hasResearchIntent(question),
      resolvedCategory,
    );
    return toolCallStream(request.model, [
      makeToolCall('sup-clarify', REQUEST_CLARIFICATION_TOOL_NAME, toJsonObject(payload)),
    ]);
  }

  if (intent === 'out_of_scope') {
    return toolCallStream(request.model, [
      makeToolCall(
        'sup-deliver-oos',
        DELIVER_FINAL_RESPONSE_TOOL_NAME,
        toJsonObject(buildOutOfScopePayload()),
      ),
    ]);
  }

  const factsContext =
    Object.keys(facts).length > 0 ? `${SESSION_FACTS_MARKER}${JSON.stringify(facts)}` : undefined;

  if (intent === 'hybrid') {
    const scopedTask =
      directCategory === null && resolvedCategory !== null
        ? `围绕品类「${resolvedCategory}」${question}`
        : question;
    return toolCallStream(request.model, [
      makeToolCall('sup-delegate-hybrid', DELEGATE_SUBAGENT_TOOL_NAME, {
        parallel: [
          {
            agent: DATA_ANALYST_AGENT_ID,
            task: scopedTask,
            ...(factsContext !== undefined ? { context: factsContext } : {}),
          },
          {
            agent: REVIEW_SCOUT_AGENT_ID,
            task: scopedTask,
            ...(resolvedCategory !== null ? { context: `目标品类：${resolvedCategory}` } : {}),
          },
        ],
      }),
    ]);
  }

  if (intent === 'research') {
    const researchTask =
      directCategory === null && resolvedCategory !== null
        ? `围绕品类「${resolvedCategory}」执行产品调研：${question}`
        : question;
    return toolCallStream(request.model, [
      makeToolCall('sup-delegate-research', DELEGATE_SUBAGENT_TOOL_NAME, {
        agent: REVIEW_SCOUT_AGENT_ID,
        task: researchTask,
        ...(resolvedCategory !== null ? { context: `继承品类：${resolvedCategory}` } : {}),
      }),
    ]);
  }

  return toolCallStream(request.model, [
    makeToolCall('sup-delegate-data', DELEGATE_SUBAGENT_TOOL_NAME, {
      agent: DATA_ANALYST_AGENT_ID,
      task: question,
      ...(factsContext !== undefined ? { context: factsContext } : {}),
    }),
  ]);
}

function timeRangeOf(
  question: string,
  fallback?: { readonly start: string; readonly end: string },
): { readonly start: string; readonly end: string } {
  const quarter =
    /(20\d{2})\s*年?\s*[Qq]([1-4])/.exec(question) ??
    /(20\d{2})\s*年\s*第([一二三四])季度/.exec(question);
  if (quarter !== null) {
    const year = quarter[1] ?? '2025';
    const raw = quarter[2] ?? '1';
    const index = '一二三四'.includes(raw) ? '一二三四'.indexOf(raw) + 1 : Number(raw);
    const startMonth = (index - 1) * 3 + 1;
    const endMonth = startMonth + 2;
    const endDay = endMonth === 3 || endMonth === 12 ? 31 : 30;
    return {
      start: `${year}-${String(startMonth).padStart(2, '0')}-01`,
      end: `${year}-${String(endMonth).padStart(2, '0')}-${endDay}`,
    };
  }

  const yearMonth = /(20\d{2})\s*年\s*(\d{1,2})\s*月/.exec(question);
  if (yearMonth !== null) {
    const yearNum = Number(yearMonth[1] ?? '2025');
    const monthNum = Math.min(12, Math.max(1, Number(yearMonth[2] ?? '1')));
    const lastDay = new Date(Date.UTC(yearNum, monthNum, 0)).getUTCDate();
    return {
      start: `${yearNum}-${String(monthNum).padStart(2, '0')}-01`,
      end: `${yearNum}-${String(monthNum).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`,
    };
  }

  const year = /(20\d{2})\s*年/.exec(question);
  if (year !== null) {
    return { start: `${year[1]}-01-01`, end: `${year[1]}-12-31` };
  }
  if (question.includes('最近三个月') || question.includes('近三个月')) {
    return { start: '2025-10-01', end: DATA_MAX_DATE };
  }
  if (question.includes('最近半年') || question.includes('近半年')) {
    return { start: '2025-07-01', end: DATA_MAX_DATE };
  }
  return fallback ?? { start: '2025-01-01', end: DATA_MAX_DATE };
}

function parseDimensions(question: string): string[] {
  const usesWord = (word: string, patterns: readonly string[]): boolean =>
    patterns.some((pattern) => question.includes(pattern)) && !question.includes(`不按${word}`);
  const dimensions: string[] = [];
  if (usesWord('品类', ['各品类', '分品类', '按品类', '品类分布'])) dimensions.push('category');
  if (usesWord('区域', ['各区域', '分区域', '按区域', '区域分布', '各地区', '分地区', '按地区'])) {
    dimensions.push('region');
  }
  if (usesWord('渠道', ['各渠道', '分渠道', '按渠道', '渠道分布'])) dimensions.push('channel');
  if (usesWord('平台', ['各平台', '分平台', '按平台', '平台分布'])) dimensions.push('platform');
  if (usesWord('产品', ['各产品', '分产品', '按产品', '产品排名', '产品分布'])) {
    dimensions.push('product');
  }
  return dimensions;
}

function extractFiltersFromQuestion(
  question: string,
  dimensions: readonly string[],
): QueryFilter[] {
  const filters: QueryFilter[] = [];
  const rawCategory = detectCategory(question);
  if (rawCategory !== null && !dimensions.includes('category')) {
    filters.push({ dimension: 'category', values: [canonicalCategory(rawCategory)] });
  }

  const hasForbiddenRegion = FORBIDDEN_REGION_KEYWORDS.some((keyword) =>
    question.includes(keyword),
  );
  const region = hasForbiddenRegion
    ? FORBIDDEN_REGION_CANONICAL
    : REGION_VALUES.find((value) => question.includes(value));
  if (region !== undefined && (hasForbiddenRegion || !dimensions.includes('region'))) {
    filters.push({ dimension: 'region', values: [region] });
  }

  const channel = CHANNEL_VALUES.find((value) => question.includes(value));
  if (channel !== undefined && !dimensions.includes('channel')) {
    filters.push({ dimension: 'channel', values: [channel] });
  }
  return filters;
}

function parseGranularity(
  question: string,
  comparison: DataQueryIntent['comparison'],
): DataQueryIntent['granularity'] {
  if (
    question.includes('趋势') ||
    question.includes('每月') ||
    question.includes('月度') ||
    question.includes('各月') ||
    question.includes('飙升')
  ) {
    return 'month';
  }
  if (question.includes('季度') && !question.includes('第')) {
    return 'quarter';
  }
  if (question.includes('每年') || question.includes('年度')) {
    return 'year';
  }
  if (question.includes('每日') || question.includes('按天') || question.includes('每天')) {
    return 'day';
  }
  return comparison !== undefined ? 'month' : undefined;
}

function inheritedDataIntent(
  question: string,
  facts: Record<string, string | number>,
): DataQueryIntent | null {
  const metric = typeof facts.metric === 'string' ? facts.metric : '';
  if (!METRIC_KEYWORDS.some((candidate) => candidate.name === metric)) return null;

  const newDimensions = parseDimensions(question);
  const dimensions =
    newDimensions.length > 0
      ? newDimensions
      : typeof facts.dimensions === 'string'
        ? facts.dimensions
            .split(',')
            .map((item) => item.trim())
            .filter((item) => item.length > 0)
        : [];

  const comparison: DataQueryIntent['comparison'] = question.includes('环比')
    ? 'mom'
    : question.includes('同比')
      ? 'yoy'
      : undefined;

  const parsedGranularity = parseGranularity(question, comparison);
  const granularity: DataQueryIntent['granularity'] =
    parsedGranularity ??
    (typeof facts.granularity === 'string' &&
    ['day', 'month', 'quarter', 'year'].includes(facts.granularity)
      ? (facts.granularity as DataQueryIntent['granularity'])
      : undefined);

  const timeRangeMatch =
    typeof facts.timeRange === 'string'
      ? /^(\d{4}-\d{2}-\d{2})~(\d{4}-\d{2}-\d{2})$/.exec(facts.timeRange)
      : null;
  const fallbackRange =
    timeRangeMatch !== null && timeRangeMatch[1] !== undefined && timeRangeMatch[2] !== undefined
      ? { start: timeRangeMatch[1], end: timeRangeMatch[2] }
      : undefined;
  const timeRange = timeRangeOf(question, fallbackRange);

  const inheritedFilters: QueryFilter[] =
    typeof facts.filters === 'string'
      ? facts.filters
          .split(';')
          .flatMap((pair) => {
            const [dimension, rawValues] = pair.split('=');
            if (dimension === undefined || rawValues === undefined) return [];
            const values = rawValues
              .split('/')
              .filter((value) => value.length > 0)
              .map((value) => (dimension === 'category' ? canonicalCategory(value) : value));
            return values.length > 0 ? [{ dimension, values }] : [];
          })
      : [];

  const overrides = extractFiltersFromQuestion(question, []);
  const effectiveDimensions = comparison === undefined ? dimensions : [];
  const mergedFilters = [
    ...inheritedFilters.filter(
      (item) =>
        !overrides.some((override) => override.dimension === item.dimension) &&
        !effectiveDimensions.includes(item.dimension),
    ),
    ...overrides,
  ];

  return {
    metric,
    dimensions: effectiveDimensions,
    ...(granularity !== undefined ? { granularity } : {}),
    timeRange,
    filters: mergedFilters,
    ...(comparison !== undefined ? { comparison } : {}),
  };
}

function parseDataQueryIntent(
  question: string,
  facts: Record<string, string | number>,
): DataQueryIntent | null {
  const matchedMetric = findMetricMatch(question);
  if (matchedMetric === undefined) {
    if (hasForbiddenQuerySignal(question)) {
      const dimensions = parseDimensions(question);
      return {
        metric: 'gmv',
        dimensions,
        timeRange: timeRangeOf(question),
        filters: extractFiltersFromQuestion(question, dimensions),
      };
    }
    return inheritedDataIntent(question, facts);
  }

  const comparison: DataQueryIntent['comparison'] = question.includes('环比')
    ? 'mom'
    : question.includes('同比')
      ? 'yoy'
      : undefined;
  const rawDimensions = parseDimensions(question);
  const dimensions = comparison === undefined ? rawDimensions : [];
  const granularity = parseGranularity(question, comparison);
  const filters = extractFiltersFromQuestion(question, dimensions);

  return {
    metric: matchedMetric.name,
    dimensions,
    ...(granularity !== undefined ? { granularity } : {}),
    timeRange: timeRangeOf(question),
    filters,
    ...(comparison !== undefined ? { comparison } : {}),
  };
}

function handleDataAnalystTurn(request: {
  readonly model: Model<Api>;
  readonly promptMessages: readonly Message[];
}): AssistantMessageEventStream | string {
  const results = toolResultsOf(request.promptMessages);
  if (results.length > 0) {
    const latest = results[results.length - 1];
    if (latest === undefined) {
      return '数据问数完成，详情见 data/queries.json。';
    }
    if (hasDenialSignal([latest]) || latest.isError) {
      return '查询请求被语义层权限治理或校验规则拒绝，未绕过或重新改写条件。';
    }
    if (hasEmptyOrOutsideCoverageSignal([latest])) {
      return `请求区间或条件下无可用数据（模拟数仓截至 ${DATA_MAX_DATE}），不以 0 冒充。`;
    }
    return '已完成语义层受控指标查询与代码校验，事实表与口径证据已落盘至 data/queries.json。';
  }

  const rawUserText = firstUserText(request.promptMessages);
  const facts = parseSessionFacts(rawUserText);
  const question = extractSubagentTaskText(rawUserText);
  const intent = parseDataQueryIntent(question, facts);
  if (intent === null) {
    return '未能从问题中识别出明确的认证指标口径，请补充具体指标后重查。';
  }

  return toolCallStream(request.model, [
    makeToolCall('da-query-metric', 'query_metric', toJsonObject(intent)),
  ]);
}

function extractReviewSourceIdsFromJson(text: string): string[] {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'items' in parsed &&
      Array.isArray(parsed.items)
    ) {
      const ids = parsed.items.flatMap((item) =>
        typeof item === 'object' &&
        item !== null &&
        'sourceId' in item &&
        typeof item.sourceId === 'string' &&
        item.sourceId.length > 0
          ? [item.sourceId]
          : [],
      );
      return [...new Set(ids)];
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (reason.length > 0) {
      return [...text.matchAll(/"sourceId"\s*:\s*"([^"]+)"/g)]
        .map((match) => match[1])
        .filter((id): id is string => id !== undefined && id.length > 0);
    }
  }
  return [];
}

function handleReviewScoutTurn(request: {
  readonly model: Model<Api>;
  readonly promptMessages: readonly Message[];
}): AssistantMessageEventStream | string {
  const results = toolResultsOf(request.promptMessages);
  if (results.length === 0) {
    const userText = firstUserText(request.promptMessages);
    const category = detectCategory(userText) ?? RIHUA_CATEGORIES[0];
    return toolCallStream(request.model, [
      makeToolCall('rs-list-reviews', 'list_reviews', {
        category,
        limit: REVIEW_SCOUT_DEFAULT_PAGE_SIZE,
        offset: 0,
      }),
    ]);
  }

  if (results.length === 1) {
    const firstResult = results[0];
    const sourceIds =
      firstResult === undefined || firstResult.isError
        ? []
        : extractReviewSourceIdsFromJson(firstResult.text);
    if (sourceIds.length > 0) {
      return toolCallStream(request.model, [
        makeToolCall('rs-save-batch', 'save_batch', { sourceIds }),
      ]);
    }
    return '未读取到符合条件的有效评论数据，已结束本次采集。';
  }

  return '评论分页采集、PII 脱敏与落盘已完成，已生成聚类摘要。';
}

function extractAvailableSourceIdsFromSystem(systemPrompt: string): string[] {
  const match = /可用上游评论 sourceId 共 \d+ 条：([^\n]+)/.exec(systemPrompt);
  if (match === null || match[1] === undefined) return [];
  const cleaned = match[1].replace(/（另有 \d+ 条）$/, '').trim();
  if (cleaned.length === 0) return [];
  return [
    ...new Set(
      cleaned
        .split('、')
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    ),
  ];
}

function handleProductDesignerTurn(request: {
  readonly model: Model<Api>;
  readonly promptSystem: string;
  readonly promptMessages: readonly Message[];
}): AssistantMessageEventStream | string {
  const results = toolResultsOf(request.promptMessages);
  if (results.length > 0) {
    return '调研洞察与 PRD 已通过校验并落盘（design/insights.md、design/prd.md、design/features.json、design/prototype-brief.md、design/final-report.md）。';
  }

  const taskText = firstUserText(request.promptMessages);
  const category = detectCategory(taskText) ?? RIHUA_CATEGORIES[0];
  const sourceIds = extractAvailableSourceIdsFromSystem(request.promptSystem);
  const queryIds = extractQueryIds(request.promptSystem);
  const isPearl =
    category.includes(PEARL_CATEGORY_KEYWORD) ||
    taskText.includes(PEARL_CATEGORY_KEYWORD) ||
    request.promptSystem.includes(PEARL_CATEGORY_KEYWORD);

  const pickSourceIds = (index: number): string[] => {
    if (sourceIds.length === 0) return [];
    const chosen = sourceIds[index % sourceIds.length];
    return chosen === undefined ? [] : [chosen];
  };

  const queryRefText =
    queryIds.length > 0 ? `并结合数据中台核验记录（queryId=${queryIds.join('、')}）` : '';

  const risks: string[] = [
    '合规与《广告法》风险：产品功效与卖点宣称上线前须经过法务合规审核，不得使用绝对化或医疗暗示用语。',
    '配方与稳定性风险：低温速溶或浓缩配方迭代须通过高低温储存及洗护残留实验室复测后方可量产。',
  ];
  if (isPearl) {
    risks.push(
      '儿童安全警示：凝珠产品外包装及商详须醒目标注「远离儿童、勿入口、勿用手直接接触潮湿皮肤、单独存放」，并采用防儿童误开启结构。',
    );
  }

  const reportPayload = {
    summary: `围绕「${category}」完成消费者评论痛点归因${queryRefText}，识别出低温快洗溶解体验、防潮密封与安全警示、以及精准用量指引三大改进方向。`,
    insights: [
      {
        id: 'I-1',
        kind: 'negative_attribution',
        statement: `低温快洗场景下的溶解速度与残留体验是「${category}」消费者差评的核心归因。`,
        sourceIds: pickSourceIds(0),
        priority: 'P0',
      },
      {
        id: 'I-2',
        kind: 'opportunity',
        statement: isPearl
          ? '年轻家庭及有幼儿家庭用户对防潮密封与防儿童误开启安全设计存在显著诉求。'
          : '家庭用户对防漏密封包装、清晰剂量刻度与温和留香体验存在明确的改进机会。',
        sourceIds: pickSourceIds(1),
        priority: 'P1',
      },
      {
        id: 'I-3',
        kind: 'priority',
        statement: '明确不同衣物量与洗涤模式的单次投放指引，可有效减少用量误解与体验波动。',
        sourceIds: pickSourceIds(2),
        priority: 'P2',
      },
    ],
    prd: {
      title: `${category}体验优化与合规升级产品方案`,
      background: `基于上游脱敏评论聚类${queryRefText}，针对${category}高频差评归因与使用安全诉求形成可落地产品改造方案。`,
      goals: [
        '降低低温快洗场景下因溶解或用量偏差引发的负向体验反馈',
        '完善包装防潮密封与安全警示体系，提升日常洗护便捷性',
      ],
      nonGoals: [
        '本期不调整线下分销返利体系与促销定价策略',
        '不引入未经合规审核的功效宣称',
      ],
      features: [
        {
          id: 'F-1',
          name: '低温快洗速溶配方与膜材升级',
          description: `针对${category}在冷水短程序下的溶解效率与清洁均匀度进行专项改进。`,
          priority: 'P0',
          userStory: `作为日常高频使用${category}的消费者，我希望产品在冷水快洗模式下也能充分溶解且不留痕迹，以便减少二次漂洗负担。`,
          acceptanceCriteria: [
            'Given 15℃ 冷水 15 分钟快洗程序，When 按标准剂量投放产品并完成洗涤，Then 滚筒内与深色衣物表面无肉眼可见未溶残留',
          ],
          insightIds: ['I-1'],
        },
        {
          id: 'F-2',
          name: '防潮密封包装与安全警示升级',
          description: isPearl
            ? '采用带童锁按扣的防潮盒装结构，并在正面强化儿童安全使用警示标识。'
            : '优化瓶口防回流密封结构与防滑握持设计，避免仓储及日常取用漏液。',
          priority: 'P1',
          userStory: `作为有家庭成员共同使用日化用品的用户，我希望${category}包装密封可靠且安全提示清晰，以便安心存放。`,
          acceptanceCriteria: [
            'Given 模拟高湿浴室存放环境 14 天，When 开启并复关包装盒/盖，Then 盒内保持干燥无粘连且安全警示标签清晰完整',
          ],
          insightIds: ['I-2'],
        },
        {
          id: 'F-3',
          name: '场景化用量指引与商详透传',
          description: '在外包装背面与电商详情页增加按衣物重量及污渍程度划分的直观用量图卡。',
          priority: 'P2',
          userStory: `作为首次选购该${category}的用户，我希望快速了解不同衣物量对应的建议用量，以便获得稳定洗护效果。`,
          acceptanceCriteria: [
            'Given 用户查看产品包装背面或详情页指引模块，When 按衣物重量对照查找，Then 可在 5 秒内定位推荐用量说明',
          ],
          insightIds: ['I-3'],
        },
      ],
      risks,
      metrics: [
        '目标品类月度差评率变化（以数据中台语义层复核为准）',
        '产品平均评分与复购转化率趋势',
        ...(queryIds.length > 0 ? [`核验基线关联 queryId：${queryIds.join('、')}`] : []),
      ],
      prototypeBrief: [
        '商详页首屏设置「冷水快洗适应性说明」与「用量对照图卡」模块',
        isPearl
          ? '包装正面与开盖内侧增加醒目儿童安全警示图标区（远离儿童、勿入口、勿用手直接接触潮湿皮肤、单独存放）'
          : '瓶身标签增设刻度用量对照区与防漏提示',
      ],
    },
  };

  return toolCallStream(request.model, [
    makeToolCall('pd-submit-report', SUBMIT_REPORT_TOOL_NAME, toJsonObject(reportPayload)),
  ]);
}

function buildMemoryWriterJson(messages: readonly Message[]): string {
  const promptText = allMessagesText(messages);
  const sourcePaths = [...promptText.matchAll(/\[sourcePath=([^\]]+)\]/g)]
    .map((match) => match[1]?.trim() ?? '')
    .filter((item) => item.length > 0);
  const firstSourcePath = sourcePaths[0] ?? 'final-response.md';

  const topicMatch = /本次任务命题：\s*\n([^\n]+)/.exec(promptText);
  const rawTopic = topicMatch?.[1]?.trim() ?? '日化产品分析';
  const safeTopic = scrubPii(rawTopic).slice(0, 60);
  const category = detectCategory(safeTopic) ?? detectCategory(promptText) ?? RIHUA_CATEGORIES[0];

  const existingByKey = new Map<string, { readonly id: string; readonly text: string }>();
  for (const match of promptText.matchAll(
    /\[memoryId=([^\]]+)\]\s+key=([^\s]+)(?:\s+importance=\d+\s+text=([^\n]*))?/g,
  )) {
    const id = match[1]?.trim();
    const key = match[2]?.trim();
    const text = match[3]?.trim() ?? '';
    if (id !== undefined && id.length > 0 && key !== undefined && key.length > 0) {
      existingByKey.set(key, { id, text });
    }
  }

  const defaultKey = `${category}核心洞察`.slice(0, 40);
  let targetKey = defaultKey;
  if (!existingByKey.has(defaultKey)) {
    for (const key of existingByKey.keys()) {
      if (safeTopic.includes(key)) {
        targetKey = key;
        break;
      }
    }
  }

  const existing = existingByKey.get(targetKey);
  const candidateText =
    existing === undefined
      ? `围绕「${safeTopic}」提炼核心结论：${category}消费者差评与体验痛点主要集中在功能表现、包装防潮密封与安全警示规范，已形成可复用洞察与方案。`
      : `围绕「${safeTopic}」完成新一轮复核更新（接续 ${existing.id}）：确认${category}消费者核心痛点与合规改进结论，请以最新任务事实为准。`;

  const candidate = {
    ...(existing === undefined
      ? { op: 'add' as const }
      : { op: 'update' as const, memoryId: existing.id }),
    kind: 'insight' as const,
    key: targetKey,
    text: scrubPii(candidateText).slice(0, 400),
    confidence: 0.85,
    importance: 4,
    sourcePath: firstSourcePath,
  };

  return JSON.stringify({ candidates: [candidate] });
}

function buildDryRunChatCompletion(providerName: string, text: string): ScoutCompletion {
  const message: AssistantMessage = {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'openai-completions',
    provider: providerName,
    model: `${providerName}-model`,
    usage: ZERO_COST_USAGE,
    stopReason: 'stop',
    timestamp: Date.now(),
  };
  return {
    message,
    tokens: 0,
    costCNY: 0,
  };
}

/**
 * 构造 M9 Supervisor 全场景零成本确定性 Dry-Run Provider：
 * 覆盖主控调度、data-analyst、review-scout、product-designer 与 MemoryWriter 写时合并。
 */
export function createSupervisorDryRunProvider(options?: {
  readonly name?: string;
}): LlmProvider {
  const providerName = options?.name ?? DEFAULT_PROVIDER_NAME;

  return {
    name: providerName,
    async chat(request: ScoutChatRequest): Promise<ScoutCompletion> {
      const targetNode = request.node ?? SUPERVISOR_MEMORY_NODE_ID;
      if (targetNode === SUPERVISOR_MEMORY_NODE_ID) {
        return buildDryRunChatCompletion(providerName, buildMemoryWriterJson(request.messages));
      }
      return buildDryRunChatCompletion(
        providerName,
        `[${providerName}] 节点 ${targetNode} 请通过 createHarnessRuntime 会话接口调用。`,
      );
    },
    createHarnessRuntime(context?: {
      readonly node?: NodeName;
      readonly isBudgetWarning?: () => boolean;
    }) {
      const targetNode = context?.node ?? SUPERVISOR_NODE_ID;
      return createDeterministicHarnessRuntime({
        providerId: providerName,
        zeroCostModels: true,
        ...(context?.isBudgetWarning !== undefined
          ? { isBudgetWarning: context.isBudgetWarning }
          : {}),
        responder: ({ model, prompt }) => {
          if (targetNode === SUPERVISOR_NODE_ID) {
            return handleSupervisorTurn({ model, promptMessages: prompt.messages });
          }
          if (targetNode === DATA_ANALYST_AGENT_ID) {
            return handleDataAnalystTurn({ model, promptMessages: prompt.messages });
          }
          if (targetNode === REVIEW_SCOUT_AGENT_ID) {
            return handleReviewScoutTurn({ model, promptMessages: prompt.messages });
          }
          if (targetNode === PRODUCT_DESIGNER_AGENT_ID) {
            return handleProductDesignerTurn({
              model,
              promptSystem: prompt.system,
              promptMessages: prompt.messages,
            });
          }
          if (targetNode === SUPERVISOR_MEMORY_NODE_ID) {
            return buildMemoryWriterJson(prompt.messages);
          }
          return `[${providerName}] 未识别的节点角色：${targetNode}`;
        },
      });
    },
  };
}
