import { FIRST_ROUND } from '../../core/constants.js';
import type { NodeName } from '../../core/types.js';

/**
 * 常量集中一处（R-TYP-04）：逻辑里不出现裸数字。
 *
 * M3 机械切片（R-LAY-07）：编排底座的通用常量已搬至 `src/core/constants.ts`，
 * 此处 re-export 保持既有 import 路径不变（R-TYP-06）；业务产物文件名与阈值留在本文件。
 */

export type { Budget } from '../../core/constants.js';
export { MINUTE_MS, NODE_BUDGETS, GLOBAL_BUDGET } from '../../core/constants.js';
export { MAX_REWORK_ROUNDS, MAX_STATE_TRANSITIONS } from '../../core/constants.js';
export { LLM_RETRY_DELAYS_MS, TOOL_TIMEOUT_MS, TOOL_RETRY_LIMIT } from '../../core/constants.js';
export { BUDGET_WARNING_RATIO, CONTEXT_MAX_CHARS, SCOPE_MAX_ITEMS } from '../../core/constants.js';
export { SCOUT_CONTEXT_MAX_TOKENS, SCOUT_COMPACT_KEEP_TURNS } from '../../core/constants.js';
export { STATE_FILE, LEDGER_FILE, EVENTS_FILE, FIRST_ROUND } from '../../core/constants.js';
export { NODE_WRITE_DIR, TASK_SUBDIRS } from '../../core/constants.js';

// ---------------------------------------------------------------------------
// 以下为 rihua 业务常量（任务目录六区的产物文件名 / rubric 阈值 / 记忆参数）
// ---------------------------------------------------------------------------

/** 长期记忆根目录：tasks/_memory/<pipeline>/（裁决 #17：运行期产物，不进 data/）。 */
export const MEMORY_DIR = '_memory';
export const MEMORY_ENTRIES_FILE = 'entries.jsonl';
export const MEMORY_AUDIT_FILE = 'audit.jsonl';
export const MEMORY_RESULT_FILE = 'result.json';

/** 架构 §8.3 读取路径：topK=6、渲染 token 预算 1200、置信度入库阈值 0.6、时间衰减半衰期 90 天。 */
export const MEMORY_RECALL_TOP_K = 6;
export const MEMORY_RECALL_TOKEN_BUDGET = 1200;
export const MEMORY_MIN_CONFIDENCE = 0.6;
export const MEMORY_HALF_LIFE_DAYS = 90;
/** priorFindings 上限（架构 §8.3：Plan 输出 ≤5 条）。 */
export const MEMORY_PRIOR_FINDINGS_MAX = 5;
/** MemoryWriter 的输入装配预算（架构 §8.3 写入路径第 1 步：≤6k token）。 */
export const MEMORY_WRITER_INPUT_TOKENS = 6_000;
/** MemoryWriter 候选上限（架构 §8.3：≤6 条）。 */
export const MEMORY_WRITER_MAX_CANDIDATES = 6;

export const PLAN_FILE = 'plan.json';
export const REVIEWS_FILE = 'reviews.jsonl';
/** 架构 §8.1：Analyst 的两个产物，insights.md 为规范产出（checkpoint 记它）。 */
export const CLUSTERS_FILE = 'clusters.json';
export const INSIGHTS_FILE = 'insights.md';
/** 架构 §3 交付物链的终点：final-report.md（FINALIZING 代码节点汇编）。 */
export const FINAL_REPORT_FILE = 'final-report.md';

/**
 * 每个节点的规范产出文件名（架构 §8.1）。
 * checkpoint 记录的是「该节点产出的相对路径」，由这里推导，节点不必回传路径。
 */
export const NODE_OUTPUT_FILE: Record<NodeName, string> = {
  plan: PLAN_FILE,
  scout: REVIEWS_FILE,
  analyst: INSIGHTS_FILE,
  designer: 'prd.md',
  critic: 'review.md',
  finalize: FINAL_REPORT_FILE,
  memory: MEMORY_RESULT_FILE,
};

/** 架构 §8.1：Designer 的三个产物（prd 按轮次命名，另外两个每轮覆盖）。 */
export const DESIGN_FEATURES_FILE = 'features.json';
export const DESIGN_PROTOTYPE_FILE = 'prototype-brief.md';

/** 架构 §4.3 / §9.3：Critic 的两个返工触发阈值（代码计算，模型不自评，R-NOD-07）。 */
export const CRITIC_SCORE_THRESHOLD = 3.5;
export const CITATION_COVERAGE_THRESHOLD = 0.8;

/**
 * 「固定产出文件名」与「按轮次命名」的冲突解法（M2-4 提案，架构 §8.1）：
 * 保留 NODE_OUTPUT_FILE 作为第 1 轮的规范名（契约只增不改），轮次命名集中在
 * 这一个函数里——state-machine 记账与节点写盘都调它，不可能两边算错。
 *   - designer：r1 → prd.md；r2 起 → prd-r{n}.md（架构 §8.1 的 prd-r{n}.md）
 *   - critic：r{n} → review-r{n}.md（架构 §8.1 只给了 review-r{n}.md 一种命名）
 *   - 其余节点不随轮次变化。
 */
export function nodeOutputFile(node: NodeName, round: number): string {
  if (node === 'designer' && round > FIRST_ROUND) return `prd-r${round}.md`;
  if (node === 'critic') return `review-r${round}.md`;
  return NODE_OUTPUT_FILE[node];
}
