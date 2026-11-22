import { z } from 'zod';
import {
  CLUSTERS_FILE,
  INSIGHTS_FILE,
  MARKET_FILE,
  PLAN_FILE,
  REVIEWS_FILE,
} from '../constants.js';
import {
  collectMarketSnapshot,
  renderMarketMarkdown,
  renderMarketPromptBlock,
  type MarketQuery,
} from '../market.js';
import { runLlmNode } from '../../../core/llm-node.js';
import { applySkills, type CustomSkillInjection } from '../skills.js';
import type { LlmProvider, ModelTier } from '../models.js';
import type { NodeContext, NodeDefinition } from '../state-machine.js';
import {
  AnalystOutputSchema,
  InsightsSchema,
  ResearchPlanSchema,
  ReviewSchema,
  type AnalystOutput,
  type Cluster,
  type Insight,
  type Insights,
  type NodeOutput,
  type ResearchPlan,
  type Review,
} from '../types.js';

/**
 * Analyst（架构 §5.2）：代码聚类 → 聚类摘要交强模型做归因与机会点排序。
 *
 * 分工：
 *   - 聚类、统计、sourceId 溯源校验全部是代码（确定性、可单测，R-NOD-07）；
 *   - 模型只做「解释与排序」，输入是聚类摘要（关键词/评分分布/代表 sourceId/截断样本），
 *     不是原始评论全文（架构 §5.2，控上下文）。
 *
 * 本节点只写 analysis/（单写者，架构 §8.2）。
 */

/** 聚类参数集中一处（R-NOD-06 / R-TYP-04）。 */
export const ANALYST_CLUSTER_K = 5;
export const ANALYST_MAX_KEYWORDS = 5;
export const ANALYST_SAMPLE_TEXTS = 2;
export const ANALYST_SAMPLE_TEXT_MAX_CHARS = 40;
/** 交给模型引用的代表 sourceId 上限：给全部 200 个只会烧 token。 */
export const ANALYST_REPRESENTATIVE_IDS = 8;
export const KMEANS_MAX_ITER = 50;

const ANALYST_TIER: ModelTier = 'strong';

/**
 * 中文分词策略：无外部 ML 库（任务包禁止项），用字符二元组近似词。
 * 汉字连续片段切 bigram，ASCII 字母数字整词保留。
 */
function tokenize(text: string): string[] {
  const tokens: string[] = [];
  const segments = text.toLowerCase().match(/[\p{Script=Han}]+|[a-z0-9]+/gu) ?? [];
  for (const segment of segments) {
    if (/^[a-z0-9]+$/.test(segment) || segment.length === 1) {
      tokens.push(segment);
      continue;
    }
    for (let index = 0; index < segment.length - 1; index += 1) {
      tokens.push(segment.slice(index, index + 2));
    }
  }
  return tokens;
}

/** 稀疏 tf-idf 向量（键为 term，已做 L2 归一化）。 */
type Vector = Map<string, number>;

function normalize(vector: Vector): Vector {
  let squared = 0;
  for (const weight of vector.values()) squared += weight * weight;
  const norm = Math.sqrt(squared);
  if (norm === 0) return vector;
  const normalized: Vector = new Map();
  for (const [term, weight] of vector) normalized.set(term, weight / norm);
  return normalized;
}

/** 语料级 tf-idf：tf 用词频/文档长度，idf 用 log((N+1)/(df+1))+1。 */
function buildVectors(texts: readonly string[]): Vector[] {
  const tokenized = texts.map(tokenize);
  const documentFrequency = new Map<string, number>();
  for (const tokens of tokenized) {
    for (const term of new Set(tokens)) {
      documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    }
  }

  return tokenized.map((tokens) => {
    const termFrequency = new Map<string, number>();
    for (const term of tokens) termFrequency.set(term, (termFrequency.get(term) ?? 0) + 1);

    const vector: Vector = new Map();
    for (const [term, count] of termFrequency) {
      const idf = Math.log((texts.length + 1) / ((documentFrequency.get(term) ?? 0) + 1)) + 1;
      vector.set(term, (count / Math.max(tokens.length, 1)) * idf);
    }
    // 全部 L2 归一化后，余弦相似度退化为点积
    return normalize(vector);
  });
}

function cosine(left: Vector, right: Vector): number {
  const [small, large] = left.size <= right.size ? [left, right] : [right, left];
  let dot = 0;
  for (const [term, weight] of small) {
    const other = large.get(term);
    if (other !== undefined) dot += weight * other;
  }
  return dot;
}

function centroidOf(vectors: readonly Vector[]): Vector {
  const sum: Vector = new Map();
  for (const vector of vectors) {
    for (const [term, weight] of vector) sum.set(term, (sum.get(term) ?? 0) + weight);
  }
  return normalize(sum);
}

/**
 * 确定性初始化（最远优先，不用随机数）：
 * 先取 tf-idf 权重和最大的文档，之后每次取「到已选中心最小余弦距离」最大的文档。
 * 同分一律取下标最小者，保证同一输入恒得同一结果。
 */
function chooseInitialCentroids(vectors: readonly Vector[]): Vector[] {
  const k = Math.min(ANALYST_CLUSTER_K, vectors.length);
  const weightOf = (vector: Vector): number => {
    let total = 0;
    for (const weight of vector.values()) total += weight;
    return total;
  };

  let firstIndex = 0;
  let bestWeight = -1;
  vectors.forEach((vector, index) => {
    const weight = weightOf(vector);
    if (weight > bestWeight) {
      bestWeight = weight;
      firstIndex = index;
    }
  });

  const chosen = [firstIndex];
  while (chosen.length < k) {
    let candidateIndex = -1;
    let candidateDistance = -1;
    for (let index = 0; index < vectors.length; index += 1) {
      const vector = vectors[index];
      if (vector === undefined || chosen.includes(index)) continue;
      let nearest = Number.POSITIVE_INFINITY;
      for (const chosenIndex of chosen) {
        const chosenVector = vectors[chosenIndex];
        if (chosenVector === undefined) continue;
        nearest = Math.min(nearest, 1 - cosine(vector, chosenVector));
      }
      if (nearest > candidateDistance) {
        candidateDistance = nearest;
        candidateIndex = index;
      }
    }
    if (candidateIndex === -1) break;
    chosen.push(candidateIndex);
  }

  return chosen.flatMap((index) => {
    const vector = vectors[index];
    return vector === undefined ? [] : [new Map(vector)];
  });
}

function assignToNearest(vectors: readonly Vector[], centroids: readonly Vector[]): number[] {
  return vectors.map((vector) => {
    let bestCluster = 0;
    let bestSimilarity = Number.NEGATIVE_INFINITY;
    centroids.forEach((centroid, index) => {
      const similarity = cosine(vector, centroid);
      if (similarity > bestSimilarity) {
        bestSimilarity = similarity;
        bestCluster = index;
      }
    });
    return bestCluster;
  });
}

function kmeans(vectors: readonly Vector[]): { assignments: number[]; centroids: Vector[] } {
  let centroids = chooseInitialCentroids(vectors);
  let assignments = assignToNearest(vectors, centroids);

  for (let iteration = 0; iteration < KMEANS_MAX_ITER; iteration += 1) {
    const nextCentroids = centroids.map((previous, index) => {
      const members = vectors.filter((_, docIndex) => assignments[docIndex] === index);
      return members.length === 0 ? previous : centroidOf(members);
    });
    const nextAssignments = assignToNearest(vectors, nextCentroids);
    const stable = nextAssignments.every((value, index) => value === assignments[index]);
    centroids = nextCentroids;
    assignments = nextAssignments;
    if (stable) break;
  }

  return { assignments, centroids };
}

function topKeywords(vector: Vector, limit: number): string[] {
  return [...vector.entries()]
    .sort((left, right) => (right[1] - left[1] !== 0 ? right[1] - left[1] : left[0] < right[0] ? -1 : 1))
    .slice(0, limit)
    .map(([term]) => term);
}

function truncate(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`;
}

/**
 * 代码聚类（架构 §5.2）：确定性纯函数——同一输入恒得同一输出。
 * 输出按「首个成员出现的先后」编号，不按大小重排，避免下游引用 id 漂移。
 */
export function clusterReviews(reviews: readonly Review[]): Cluster[] {
  if (reviews.length === 0) return [];

  const vectors = buildVectors(reviews.map((review) => review.text));
  const { assignments, centroids } = kmeans(vectors);

  const clusterIdsByFirstSeen = new Map<number, number>();
  assignments.forEach((rawId) => {
    if (!clusterIdsByFirstSeen.has(rawId)) clusterIdsByFirstSeen.set(rawId, clusterIdsByFirstSeen.size);
  });

  const members = new Map<number, number[]>();
  assignments.forEach((rawId, docIndex) => {
    const clusterId = clusterIdsByFirstSeen.get(rawId) ?? 0;
    const list = members.get(clusterId) ?? [];
    list.push(docIndex);
    members.set(clusterId, list);
  });

  return [...members.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([clusterId, docIndexes]) => {
      const clusterReviews = docIndexes.flatMap((index) => {
        const review = reviews[index];
        return review === undefined ? [] : [review];
      });
      const centroid = centroids[assignments[docIndexes[0] ?? 0] ?? 0] ?? new Map();
      const ratingSum = clusterReviews.reduce((sum, review) => sum + review.rating, 0);
      const negativeCount = clusterReviews.filter((review) => review.rating <= 2).length;

      // 代表样本：离质心最近的 N 条，截断后只作摘要（不存全文）
      const samples = docIndexes
        .flatMap((index) => {
          const review = reviews[index];
          const vector = vectors[index];
          return review === undefined || vector === undefined
            ? []
            : [{ review, similarity: cosine(vector, centroid) }];
        })
        .sort((left, right) => right.similarity - left.similarity)
        .slice(0, ANALYST_SAMPLE_TEXTS)
        .map((entry) => truncate(entry.review.text, ANALYST_SAMPLE_TEXT_MAX_CHARS));

      return {
        clusterId,
        size: clusterReviews.length,
        keywords: topKeywords(centroid, ANALYST_MAX_KEYWORDS),
        ratingAvg: ratingSum / clusterReviews.length,
        negativeRatio: negativeCount / clusterReviews.length,
        sourceIds: clusterReviews.map((review) => review.sourceId),
        sampleTexts: samples,
      };
    })
    .filter((cluster) => cluster.size > 0);
}

function buildInsightsSchema(knownIds: ReadonlySet<string>): z.ZodType<Insights> {
  return InsightsSchema.superRefine((value, ctx) => {
    if (value.insights.length === 0) {
      ctx.addIssue({ code: 'custom', message: '至少给出 1 条洞察' });
    }
    const unknown = [
      ...new Set(value.insights.flatMap((insight) => insight.sourceIds).filter((id) => !knownIds.has(id))),
    ];
    if (unknown.length > 0) {
      ctx.addIssue({
        code: 'custom',
        message: `引用了 reviews.jsonl 中不存在的 sourceId：${unknown.slice(0, 5).join('、')}`,
      });
    }
  });
}

/** 只给聚类摘要，不喂原始评论全文（架构 §5.2）。 */
function buildPrompt(
  topic: string,
  plan: ResearchPlan,
  clusters: readonly Cluster[],
  marketBlock: string,
  sessionContext?: string,
): string {
  const summaries = clusters.map((cluster) => ({
    clusterId: cluster.clusterId,
    size: cluster.size,
    keywords: cluster.keywords,
    ratingAvg: Number(cluster.ratingAvg.toFixed(2)),
    negativeRatio: Number(cluster.negativeRatio.toFixed(2)),
    representativeSourceIds: cluster.sourceIds.slice(0, ANALYST_REPRESENTATIVE_IDS),
    sampleTexts: cluster.sampleTexts,
  }));
  const total = clusters.reduce((sum, cluster) => sum + cluster.size, 0);

  return [
    `调研命题：${topic}`,
    `品类：${plan.scope.category}；区域：${plan.scope.region}；目标人群：${plan.scope.audience}`,
    `评论总数 ${total} 条，代码聚类为 ${clusters.length} 类。`,
    '聚类摘要（代码产出；representativeSourceIds 可直接引用，不得编造）：',
    JSON.stringify(summaries),
    marketBlock,
    sessionContext === undefined ? '' : sessionContext,
    '请输出 summary 与 insights：每条洞察至少引用 1 个上面出现过的 representativeSourceIds。',
    '输出长度硬约束：insights 控制在 4-6 条；每条 statement ≤100 字，只给结论与依据，不要展开 RICE 计算过程或重复聚类统计；summary ≤200 字。',
  ]
    .filter((line) => line.length > 0)
    .join('\n');
}

const ANALYST_SYSTEM_PROMPT = [
  '你是产品调研流水线里的分析节点（Analyst）。',
  '输入是代码聚类后的评论摘要（不是原始评论全文）；你的职责是做归因解释与机会点排序：',
  '把需求缺口讲成可落地的机会，把差评讲成可验证的成因，并给出需求优先级。',
  '约束：',
  '- 每条洞察的 sourceIds 必须来自输入里真实出现的 representativeSourceIds；',
  '- summary 用 3-5 句话概括全局结论；',
  '- 不要输出输入之外的事实或数字；',
  '- 判断框架见下方由编排层注入的 skill。',
].join('\n');

const KIND_TITLES: Record<Insight['kind'], string> = {
  opportunity: '机会点',
  negative_attribution: '差评归因',
  priority: '需求优先级',
};

function renderInsights(
  topic: string,
  output: AnalystOutput,
  status: 'ok' | 'degraded',
  gaps: readonly string[],
  marketMarkdown = '',
): string {
  const total = output.clusters.reduce((sum, cluster) => sum + cluster.size, 0);
  const lines: string[] = [
    `# 洞察报告：${topic}`,
    '',
    `> 状态：${status} ｜ 数据：raw/reviews.jsonl ${total} 条 → ${output.clusters.length} 个聚类 ｜ 生成：代码聚类 + 单次强模型归因`,
    '',
    '## 摘要',
    '',
    output.insights.summary,
    '',
  ];

  for (const kind of ['opportunity', 'negative_attribution', 'priority'] as const) {
    const items = output.insights.insights.filter((insight) => insight.kind === kind);
    if (items.length === 0) continue;
    lines.push(`## ${KIND_TITLES[kind]}`, '');
    for (const insight of items) {
      const priority = insight.priority === undefined ? '' : `（${insight.priority}）`;
      lines.push(`- **${insight.id}**${priority} ${insight.statement} —— 引用：${insight.sourceIds.join('、')}`);
    }
    lines.push('');
  }

  // M5.5-1：数据中台事实单独成段（数字由语义层产出，不经模型）
  if (marketMarkdown.length > 0) lines.push(marketMarkdown);

  if (gaps.length > 0) {
    lines.push('## 缺口清单', '');
    for (const gap of gaps) lines.push(`- ${gap}`);
    lines.push('');
  }

  return lines.join('\n');
}

/** 读回 Scout 的产出：坏行丢弃并计数，不阻断下游（R-ERR-03：缺口要可见）。 */
function readReviews(ctx: NodeContext): { reviews: Review[]; invalidCount: number } {
  const rows = ctx.blackboard.readJsonl<unknown>('scout', REVIEWS_FILE);
  const reviews: Review[] = [];
  let invalidCount = 0;
  for (const row of rows) {
    const parsed = ReviewSchema.safeParse(row);
    if (parsed.success) reviews.push(parsed.data);
    else invalidCount += 1;
  }
  return { reviews, invalidCount };
}

export interface AnalystNodeOptions {
  provider: LlmProvider;
  /**
   * M5.5-1：数据中台取数（装配层注入 mcp-dw 适配；缺省 = 本任务不接数据中台）。
   * 为什么在 Analyst 而不是 Scout：调研要的是"已认证口径的事实"，不是自由取数；
   * 一次固定指标集比给 agent 加一个取数工具更省轮次、更可复现（R-SIM-01 三问）。
   */
  market?: MarketQuery;
  customSkills?: readonly CustomSkillInjection[];
}

/** 每次指标查询记一行 tool 账（R-BUD-01：LLM 与工具调用都要入账）。 */
function withLedger(query: MarketQuery, ctx: NodeContext): MarketQuery {
  return {
    async queryMetric(input) {
      const reservation = ctx.ledger.reserve({
        node: 'analyst',
        type: 'tool',
        name: `market.${input.metric}`,
        tokens: 0,
        costCNY: 0,
      });
      try {
        const result = await query.queryMetric(input);
        ctx.ledger.commit(reservation);
        return result;
      } catch (error) {
        ctx.ledger.rollback(reservation);
        throw error;
      }
    },
  };
}

export function createAnalystNode(options: AnalystNodeOptions): NodeDefinition {
  // 判断依据在装配期解析：漏配注入会在节点构造时就报错，而不是跑起来才发现（架构 §7）
  const system = applySkills('analyst', ANALYST_SYSTEM_PROMPT, undefined, options.customSkills);

  return {
    name: 'analyst',
    dataSchema: AnalystOutputSchema,
    async run(ctx: NodeContext): Promise<NodeOutput<AnalystOutput>> {
      const startedMs = ctx.clock.now();
      const { reviews, invalidCount } = readReviews(ctx);
      const clusters = clusterReviews(reviews);
      ctx.blackboard.writeJson('analyst', CLUSTERS_FILE, clusters);

      const gaps: string[] = [];
      if (invalidCount > 0) {
        gaps.push(`raw/reviews.jsonl 有 ${invalidCount} 行不符合 Review 契约，已跳过`);
      }

      // 空数据：不调用模型，产出带缺口声明的可用产物（R-ERR-04）
      if (clusters.length === 0) {
        gaps.push('raw/reviews.jsonl 为空：Analyst 未调用模型，insights.md 仅含缺口声明');
        if (options.market !== undefined) {
          gaps.push('数据中台：无评论聚类结果，本次未发起指标查询');
        }
        const data: AnalystOutput = {
          clusters: [],
          insights: {
            summary: '本次调研未采集到可用评论，无法聚类与归因；下游交付物将缺少数据支撑。',
            insights: [],
          },
        };
        ctx.blackboard.writeFile('analyst', INSIGHTS_FILE, renderInsights(ctx.topic, data, 'degraded', gaps));
        return {
          node: 'analyst',
          status: 'degraded',
          data,
          usage: ctx.ledger.usageOf('analyst', ctx.clock.now() - startedMs),
          gaps,
        };
      }

      const plan = ResearchPlanSchema.parse(ctx.blackboard.readJsonOf('plan', PLAN_FILE));

      // M5.5-1：数据中台事实（单指标失败只记缺口，不阻断调研）
      let marketMarkdown = '';
      let marketBlock = '';
      if (options.market !== undefined) {
        const snapshot = await collectMarketSnapshot(
          withLedger(options.market, ctx),
          plan.scope.category,
          ctx.clock,
        );
        ctx.blackboard.writeJson('analyst', MARKET_FILE, snapshot);
        marketMarkdown = renderMarketMarkdown(snapshot);
        marketBlock = renderMarketPromptBlock(snapshot);
        gaps.push(...snapshot.gaps.map((gap) => `数据中台：${gap}`));
      }

      const knownIds = new Set(reviews.map((review) => review.sourceId));
      const output = await runLlmNode<Insights>({
        node: 'analyst',
        provider: options.provider,
        ledger: ctx.ledger,
        clock: ctx.clock,
        tier: ANALYST_TIER,
        system,
        prompt: buildPrompt(ctx.topic, plan, clusters, marketBlock, ctx.sessionContext),
        schema: buildInsightsSchema(knownIds),
      });

      // 模型归因失败：保留聚类结论，降级但不静默（R-ERR-04）
      if (output.status === 'failed' || output.data === undefined) {
        const failedGaps = [
          ...gaps,
          ...(output.gaps ?? []),
          'insights.md 降级为仅含聚类摘要：下游 Design 缺少归因输入',
        ];
        const data: AnalystOutput = {
          clusters,
          insights: { summary: '强模型归因未产出合法结果，本轮仅保留代码聚类结果。', insights: [] },
        };
        ctx.blackboard.writeFile(
          'analyst',
          INSIGHTS_FILE,
          renderInsights(ctx.topic, data, 'degraded', failedGaps, marketMarkdown),
        );
        return {
          node: 'analyst',
          status: 'degraded',
          data,
          usage: output.usage,
          gaps: failedGaps,
        };
      }

      const data: AnalystOutput = { clusters, insights: output.data };
      // 预算降级也必须在节点状态上可见（R-BUD-05）
      const degraded = output.status === 'degraded';
      if (output.gaps !== undefined) gaps.push(...output.gaps);
      const nodeGaps = gaps;
      ctx.blackboard.writeFile(
        'analyst',
        INSIGHTS_FILE,
        renderInsights(ctx.topic, data, degraded ? 'degraded' : 'ok', nodeGaps, marketMarkdown),
      );
      return {
        node: 'analyst',
        status: degraded ? 'degraded' : 'ok',
        data,
        usage: output.usage,
        ...(gaps.length > 0 ? { gaps } : {}),
      };
    },
  };
}
