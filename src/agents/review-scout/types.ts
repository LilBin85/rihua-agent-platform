import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import type { HarnessCompactionPolicy } from '../../core/harness/compaction.js';
import type { HarnessRetrySettingsOverride } from '../../core/harness/structured-turn.js';
import { REVIEW_SCOUT_DEFAULT_PAGE_SIZE, REVIEW_SCOUT_MAX_PAGE_SIZE } from './constants.js';

/**
 * 评论与情报采集子 Agent 契约（R-TYP-02：Zod Schema 为唯一真源）。
 * 与 `src/mcp/**` 和 `src/pipelines/**` 零耦合（R-LAY-08）。
 */

export const ReviewSchema = z.object({
  sourceId: z.string().min(1),
  platform: z.string().min(1),
  category: z.string().min(1),
  rating: z.number().min(1).max(5),
  text: z.string().min(1),
});
export type Review = z.infer<typeof ReviewSchema>;

export const ClusterSchema = z.object({
  clusterId: z.number().int().nonnegative(),
  size: z.number().int().positive(),
  keywords: z.array(z.string().min(1)),
  ratingAvg: z.number().min(1).max(5),
  /** 差评占比（rating ≤ 2），0–1。 */
  negativeRatio: z.number().min(0).max(1),
  sourceIds: z.array(z.string().min(1)).min(1),
  sampleTexts: z.array(z.string().min(1)),
});
export type Cluster = z.infer<typeof ClusterSchema>;

export const ListReviewsArgsSchema = z.object({
  category: z.string().min(1),
  platform: z.string().min(1).optional(),
  limit: z
    .number()
    .int()
    .min(1)
    .max(REVIEW_SCOUT_MAX_PAGE_SIZE)
    .default(REVIEW_SCOUT_DEFAULT_PAGE_SIZE),
  offset: z.number().int().min(0).default(0),
});
export type ListReviewsArgs = z.infer<typeof ListReviewsArgsSchema>;

export const SaveBatchArgsSchema = z.object({
  sourceIds: z.array(z.string().min(1)).min(1),
});
export type SaveBatchArgs = z.infer<typeof SaveBatchArgsSchema>;

export interface ReviewScoutToolset {
  listReviews(input: {
    category: string;
    platform?: string;
    limit: number;
    offset: number;
  }): { items: Review[]; total: number } | Promise<{ items: Review[]; total: number }>;
}

/**
 * 外部 MCP 扩展绑定契约（结构兼容原 `ScoutMcpBinding`，但不 import `src/mcp/`）。
 */
export interface ReviewScoutMcpBinding {
  readonly extension: ExtensionFactory;
  readonly gaps: readonly string[];
  readonly serverNamespaces: readonly { readonly server: string; readonly prefix: string }[];
  readonly resourceToolNames: readonly string[];
}

export interface ReviewScoutSpecOptions {
  readonly toolset: ReviewScoutToolset;
  readonly mcp?: ReviewScoutMcpBinding;
  readonly targetReviewCount?: number;
  readonly compactionPolicy?: HarnessCompactionPolicy;
  readonly retrySettings?: HarnessRetrySettingsOverride;
}
