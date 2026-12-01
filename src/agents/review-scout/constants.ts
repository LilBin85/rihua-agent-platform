import { MINUTE_MS, type Budget } from '../../core/constants.js';

/**
 * 评论与情报采集子 Agent（ReviewScout）集中常量（R-TYP-04）。
 * 所有阈值、预算、轮次守卫与聚类参数均在此处定义，逻辑层禁止出现裸数字。
 */

export const REVIEW_SCOUT_AGENT_ID = 'review-scout';
export const REVIEW_SCOUT_WRITE_DIR = 'raw';
export const REVIEWS_FILE = 'reviews.jsonl';
export const CLUSTERS_FILE = 'clusters.json';

export const REVIEW_SCOUT_BUDGET: Budget = {
  tokens: 300_000,
  toolCalls: 50,
  llmCalls: 20,
  wallclockMs: 6 * MINUTE_MS,
};

export const REVIEW_SCOUT_MAX_ROUNDS = 15;
export const REVIEW_SCOUT_CLOSING_GRACE_TURNS = 1;
export const REVIEW_SCOUT_MARGINAL_GAIN_THRESHOLD = 0.05;
export const REVIEW_SCOUT_MARGINAL_GAIN_STREAK = 3;
export const REVIEW_SCOUT_DEFAULT_PAGE_SIZE = 20;
export const REVIEW_SCOUT_MAX_PAGE_SIZE = 200;
export const REVIEW_SCOUT_DEFAULT_TARGET_COUNT = 200;
export const REVIEW_SCOUT_CODEMODE_TOOL = 'codemode';

export const REVIEW_SCOUT_COMPACT_TRIGGER_TOKENS = 32_000;
export const REVIEW_SCOUT_COMPACT_KEEP_RECENT_TOKENS = 8_000;
export const REVIEW_SCOUT_MAX_OUTPUT_TOKENS = 4_096;

/** 聚类参数（确定性纯函数消费）。 */
export const CLUSTER_K = 5;
export const CLUSTER_MAX_KEYWORDS = 5;
export const CLUSTER_SAMPLE_TEXTS = 2;
export const CLUSTER_SAMPLE_TEXT_MAX_CHARS = 40;
export const CLUSTER_REPRESENTATIVE_IDS = 8;
export const KMEANS_MAX_ITER = 50;

/** 差评判定阈值（rating ≤ 2）与摘要/提示裁剪上限。 */
export const REVIEW_NEGATIVE_RATING_MAX = 2;
export const REVIEW_SCOUT_RECENT_TOOL_SUMMARIES = 3;
export const REVIEW_SCOUT_UNKNOWN_ID_PREVIEW_LIMIT = 5;
