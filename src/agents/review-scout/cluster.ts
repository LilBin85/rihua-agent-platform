import {
  CLUSTERS_FILE,
  CLUSTER_K,
  CLUSTER_MAX_KEYWORDS,
  CLUSTER_REPRESENTATIVE_IDS,
  CLUSTER_SAMPLE_TEXTS,
  CLUSTER_SAMPLE_TEXT_MAX_CHARS,
  KMEANS_MAX_ITER,
  REVIEWS_FILE,
  REVIEW_NEGATIVE_RATING_MAX,
  REVIEW_SCOUT_WRITE_DIR,
} from './constants.js';
import type { Cluster, Review } from './types.js';

/**
 * 评论聚类与紧凑摘要渲染（确定性纯函数，R-NOD-03）：
 * - 无外部 ML 依赖、无 IO、无时间依赖；
 * - 中文连续片段切 bigram、ASCII 字母数字整词保留，经 TF-IDF + 最远优先初始化 + K-Means 聚类；
 * - 输出按「首次出现先后」稳定编号，样本截断至固定字符数，绝不透传原始评论全文。
 */

/** 稀疏 TF-IDF 向量（键为词元，已做 L2 归一化）。 */
type SparseVector = Map<string, number>;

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

function normalize(vector: SparseVector): SparseVector {
  let squared = 0;
  for (const weight of vector.values()) {
    squared += weight * weight;
  }
  const norm = Math.sqrt(squared);
  if (norm === 0) return vector;
  const normalized: SparseVector = new Map();
  for (const [term, weight] of vector) {
    normalized.set(term, weight / norm);
  }
  return normalized;
}

function buildVectors(texts: readonly string[]): SparseVector[] {
  const tokenized = texts.map(tokenize);
  const documentFrequency = new Map<string, number>();
  for (const tokens of tokenized) {
    for (const term of new Set(tokens)) {
      documentFrequency.set(term, (documentFrequency.get(term) ?? 0) + 1);
    }
  }

  return tokenized.map((tokens) => {
    const termFrequency = new Map<string, number>();
    for (const term of tokens) {
      termFrequency.set(term, (termFrequency.get(term) ?? 0) + 1);
    }

    const vector: SparseVector = new Map();
    for (const [term, count] of termFrequency) {
      const idf = Math.log((texts.length + 1) / ((documentFrequency.get(term) ?? 0) + 1)) + 1;
      vector.set(term, (count / Math.max(tokens.length, 1)) * idf);
    }
    // 全部 L2 归一化后，余弦相似度等价于向量点积
    return normalize(vector);
  });
}

function cosine(left: SparseVector, right: SparseVector): number {
  const [small, large] = left.size <= right.size ? [left, right] : [right, left];
  let dot = 0;
  for (const [term, weight] of small) {
    const other = large.get(term);
    if (other !== undefined) {
      dot += weight * other;
    }
  }
  return dot;
}

function centroidOf(vectors: readonly SparseVector[]): SparseVector {
  const sum: SparseVector = new Map();
  for (const vector of vectors) {
    for (const [term, weight] of vector) {
      sum.set(term, (sum.get(term) ?? 0) + weight);
    }
  }
  return normalize(sum);
}

/**
 * 最远优先确定性初始化（不使用随机数）：
 * 先取 TF-IDF 权重和最大的文档，之后每次取到已选中心最小余弦距离最大的文档；同分取最小下标。
 */
function chooseInitialCentroids(vectors: readonly SparseVector[]): SparseVector[] {
  const k = Math.min(CLUSTER_K, vectors.length);
  const weightOf = (vector: SparseVector): number => {
    let total = 0;
    for (const weight of vector.values()) {
      total += weight;
    }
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

function assignToNearest(
  vectors: readonly SparseVector[],
  centroids: readonly SparseVector[],
): number[] {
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

function kmeans(vectors: readonly SparseVector[]): {
  readonly assignments: number[];
  readonly centroids: SparseVector[];
} {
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

function topKeywords(vector: SparseVector, limit: number): string[] {
  return [...vector.entries()]
    .sort((left, right) =>
      right[1] - left[1] !== 0 ? right[1] - left[1] : left[0] < right[0] ? -1 : 1,
    )
    .slice(0, limit)
    .map(([term]) => term);
}

function truncateText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}…`;
}

/**
 * 确定性评论聚类：同一输入恒得同一聚类结果与稳定编号。
 */
export function clusterReviews(reviews: readonly Review[]): Cluster[] {
  if (reviews.length === 0) return [];

  const vectors = buildVectors(reviews.map((review) => review.text));
  const { assignments, centroids } = kmeans(vectors);

  const clusterIdsByFirstSeen = new Map<number, number>();
  for (const rawId of assignments) {
    if (!clusterIdsByFirstSeen.has(rawId)) {
      clusterIdsByFirstSeen.set(rawId, clusterIdsByFirstSeen.size);
    }
  }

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
      const clusterItems = docIndexes.flatMap((index) => {
        const review = reviews[index];
        return review === undefined ? [] : [review];
      });
      const firstDocIndex = docIndexes[0] ?? 0;
      const rawClusterIndex = assignments[firstDocIndex] ?? 0;
      const centroid = centroids[rawClusterIndex] ?? new Map<string, number>();
      const ratingSum = clusterItems.reduce((sum, review) => sum + review.rating, 0);
      const negativeCount = clusterItems.filter(
        (review) => review.rating <= REVIEW_NEGATIVE_RATING_MAX,
      ).length;

      // 代表样本：离质心最近的 N 条，截断后只作摘要（禁止透传原文全文）
      const samples = docIndexes
        .flatMap((index) => {
          const review = reviews[index];
          const vector = vectors[index];
          return review === undefined || vector === undefined
            ? []
            : [{ review, similarity: cosine(vector, centroid) }];
        })
        .sort((left, right) => right.similarity - left.similarity)
        .slice(0, CLUSTER_SAMPLE_TEXTS)
        .map((entry) => truncateText(entry.review.text, CLUSTER_SAMPLE_TEXT_MAX_CHARS));

      return {
        clusterId,
        size: clusterItems.length,
        keywords: topKeywords(centroid, CLUSTER_MAX_KEYWORDS),
        ratingAvg: ratingSum / clusterItems.length,
        negativeRatio: negativeCount / clusterItems.length,
        sourceIds: clusterItems.map((review) => review.sourceId),
        sampleTexts: samples,
      };
    })
    .filter((cluster) => cluster.size > 0);
}

/**
 * 渲染紧凑聚类摘要返回给主控 Supervisor（禁止透传原始评论全文，样本仅取截断摘要）。
 */
export function renderCompactClusterSummary(
  reviews: readonly Review[],
  clusters: readonly Cluster[],
  gaps: readonly string[],
): string {
  const reviewsPath = `${REVIEW_SCOUT_WRITE_DIR}/${REVIEWS_FILE}`;
  const clustersPath = `${REVIEW_SCOUT_WRITE_DIR}/${CLUSTERS_FILE}`;
  const lines: string[] = [
    `评论采集与聚类摘要：共 ${reviews.length} 条有效评论，聚为 ${clusters.length} 个主题簇。`,
    `产物文件：\`${reviewsPath}\`、\`${clustersPath}\``,
  ];

  if (clusters.length > 0) {
    lines.push('', '### 聚类摘要');
    for (const cluster of clusters) {
      const keywordsText = cluster.keywords.length > 0 ? cluster.keywords.join('、') : '无';
      const representativeIds = cluster.sourceIds.slice(0, CLUSTER_REPRESENTATIVE_IDS).join(', ');
      const sampleSummary =
        cluster.sampleTexts.length > 0
          ? cluster.sampleTexts.map((sample) => `「${sample}」`).join('；')
          : '无';
      lines.push(
        `- 聚类 #${cluster.clusterId}（规模：${cluster.size}，均分：${cluster.ratingAvg.toFixed(2)}，差评率：${(cluster.negativeRatio * 100).toFixed(1)}%）`,
        `  - 关键词：${keywordsText}`,
        `  - 代表 sourceIds：${representativeIds}`,
        `  - 截断样本：${sampleSummary}`,
      );
    }
  } else {
    lines.push('', '### 聚类摘要', '- 无可用评论，未生成主题簇。');
  }

  if (gaps.length > 0) {
    lines.push('', '### 缺口与说明', ...gaps.map((gap) => `- ${gap}`));
  }

  return lines.join('\n');
}
