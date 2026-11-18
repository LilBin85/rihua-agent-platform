import type { NodeName } from './types.js';

/**
 * 常量集中一处（R-TYP-04）：逻辑里不出现裸数字。
 */

export interface Budget {
  tokens: number;
  toolCalls: number;
  llmCalls: number;
  wallclockMs: number;
}

export const MINUTE_MS = 60_000;

/**
 * 架构 §9.2 预算表默认值。
 * PLANNING 档在架构表中未列出，M2-7 回填：单次强模型调用 + 至多两次纠错重试，
 * 不需要工具调用额度（Plan 不调用工具），因此与 Analyst 档解耦。
 */
export const NODE_BUDGETS: Record<NodeName, Budget> = {
  // toolCalls 给 1：Plan 不调用工具，但 0 额度会被「已用 >= 上限」判成已耗尽
  plan: { tokens: 60_000, toolCalls: 1, llmCalls: 3, wallclockMs: 2 * MINUTE_MS },
  scout: { tokens: 300_000, toolCalls: 50, llmCalls: 20, wallclockMs: 6 * MINUTE_MS },
  analyst: { tokens: 100_000, toolCalls: 10, llmCalls: 3, wallclockMs: 3 * MINUTE_MS },
  designer: { tokens: 150_000, toolCalls: 5, llmCalls: 6, wallclockMs: 4 * MINUTE_MS },
  critic: { tokens: 80_000, toolCalls: 5, llmCalls: 4, wallclockMs: 3 * MINUTE_MS },
  // 代码节点：不发起任何 LLM/tool 调用，预算不参与守卫（M2-6）
  finalize: { tokens: 0, toolCalls: 0, llmCalls: 0, wallclockMs: MINUTE_MS },
  // M2.5 记忆写入（架构 §9.2）：DONE 后跑一次，失败不改变任务终态
  memory: { tokens: 20_000, toolCalls: 1, llmCalls: 2, wallclockMs: MINUTE_MS },
};

/** 架构 §4.3：返工上限 2 轮（REWORK ≤ 2），第 2 轮仍不过则降级收尾。 */
export const MAX_REWORK_ROUNDS = 2;

/** 状态机单次运行的转移上限：防死循环（R-ERR-01 的代码兜底，不靠人工盯）。 */
export const MAX_STATE_TRANSITIONS = 64;

/** 架构 §9.3：LLM 网络失败退避序列（重试 ≤3 次，2s / 4s / 8s）。 */
export const LLM_RETRY_DELAYS_MS = [2_000, 4_000, 8_000] as const;

/** 架构 §9.4：单次工具调用超时 10s，超时重试 1 次后标记该源不可用。 */
export const TOOL_TIMEOUT_MS = 10_000;
export const TOOL_RETRY_LIMIT = 1;

/** 架构 §9.2 / R-BUD-05：预算 80% 预警、100% 触发降级阶梯。 */
export const BUDGET_WARNING_RATIO = 0.8;

/** 降级阶梯第 2 步的上下文上限（字）：超了就截断，只保留任务关键段。 */
export const CONTEXT_MAX_CHARS = 8_000;

/** 降级阶梯第 3 步的范围上限（条）：范围收缩时只保留最重要的 N 项。 */
export const SCOPE_MAX_ITEMS = 3;

/** 架构 §8.4：Scout 上下文预算（估算 tokens，非计费口径），超限触发确定性压缩。 */
export const SCOUT_CONTEXT_MAX_TOKENS = 32_000;
/** 架构 §8.4：压缩时保留的最近轮次（按 assistant 消息计）。 */
export const SCOUT_COMPACT_KEEP_TURNS = 2;

// ---------------------------------------------------------------------------
// M2.5 长期记忆（架构 §8.3 / 纪律 §17 / 裁决 #17–#19）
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

/** 架构 §9.2：全局上限硬编码，不可被 plan.json 覆盖（R-BUD-06）。 */
export const GLOBAL_BUDGET: Budget = {
  tokens: 800_000,
  toolCalls: 120,
  llmCalls: 40,
  wallclockMs: 15 * MINUTE_MS,
};

/**
 * 单写者（架构 §8.2）：每个节点只能写自己的目录，'.' 表示任务根（plan.json）。
 */
export const NODE_WRITE_DIR: Record<NodeName, string> = {
  plan: '.',
  scout: 'raw',
  analyst: 'analysis',
  designer: 'design',
  critic: 'review',
  // 编排层合并者，唯一被允许在任务根写最终报告（架构 §4.2）
  finalize: '.',
  // M2.5：MemoryWriter 专属写区（架构 §8.1）
  memory: 'memory',
};

/** 架构 §8.1：任务目录的子区，建任务时一次建齐。 */
export const TASK_SUBDIRS = ['raw', 'analysis', 'design', 'review', 'memory'] as const;

export const STATE_FILE = 'state.json';
export const LEDGER_FILE = 'ledger.jsonl';
/** 事件日志（纪律 §14 裁决 #10）：与账本分文件，保证 ledger 行数 == 调用次数。 */
export const EVENTS_FILE = 'events.jsonl';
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

/** 幂等键与状态机共用的初始轮次（架构 §8.2：round 从 1 起）。 */
export const FIRST_ROUND = 1;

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
