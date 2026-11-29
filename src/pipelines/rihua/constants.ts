import { FIRST_ROUND, MINUTE_MS, type Budget } from '../../core/constants.js';
import type { PipelineLayout } from '../../core/pipeline.js';
import type { RiHuaNodeName, RiHuaStateName } from './types.js';

/**
 * 常量集中一处（R-TYP-04）：逻辑里不出现裸数字。
 *
 * M4-1：节点预算 / 节点写区 / 任务子目录从 core 下放回本流水线，
 * 装配期以 `RIHUA_LAYOUT` 注入 blackboard（core 不再认识 rihua 的业务目录）。
 */

export type { Budget } from '../../core/constants.js';
export { MINUTE_MS, GLOBAL_BUDGET, MAX_STATE_TRANSITIONS } from '../../core/constants.js';
export { LLM_RETRY_DELAYS_MS, TOOL_TIMEOUT_MS, TOOL_RETRY_LIMIT } from '../../core/constants.js';
export { BUDGET_WARNING_RATIO, CONTEXT_MAX_CHARS, SCOPE_MAX_ITEMS } from '../../core/constants.js';
export { STATE_FILE, LEDGER_FILE, EVENTS_FILE, FIRST_ROUND } from '../../core/constants.js';

/** M7-10（R-MEM-07 §17.1）：Scout Pi 原生 compaction 触发阈值、保留窗口与单轮输出预扣上限。 */
export const SCOUT_COMPACT_TRIGGER_TOKENS = 32_000;
export const SCOUT_COMPACT_KEEP_RECENT_TOKENS = 8_000;
export const SCOUT_MAX_OUTPUT_TOKENS = 4_096;

// ---------------------------------------------------------------------------
// rihua 编排布局（架构 §8.1 六区 + §9.2 预算表 + §4.1 状态集）
// ---------------------------------------------------------------------------

export const MAX_REWORK_ROUNDS = 2;

/** 架构 §9.2 预算表默认值；PLANNING 档按裁决 #12 暂借 Analyst 档并在 M2-7 回填。 */
export const NODE_BUDGETS: Record<RiHuaNodeName, Budget> = {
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

export const NODE_WRITE_DIR: Record<RiHuaNodeName, string> = {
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

/** M5.5-2：统一入口的路由决策写区（不是编排节点，单独列出，避免污染节点枚举）。 */
export const ROUTE_WRITE_DIR = 'route';

export const RIHUA_TERMINAL_STATES: readonly RiHuaStateName[] = [
  'CLARIFYING',
  'DONE',
  'FAILED',
  'CANCELLED',
];

export const RIHUA_LAYOUT: PipelineLayout = {
  taskSubdirs: [...TASK_SUBDIRS, ROUTE_WRITE_DIR],
  nodeWriteDir: { ...NODE_WRITE_DIR, route: ROUTE_WRITE_DIR },
  initialState: 'INIT',
  terminalStates: RIHUA_TERMINAL_STATES,
};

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
/**
 * 绝对相关性门槛（M8-1）：剔除品类词后，query 至少要命中这么多个不同的词。
 *
 * 取 1 =「只要有一个非品类词重合就算相关」。取 2 会把计划里自己的示例
 * （`凝珠的差评集中在哪` 只与「差评」重合）也挡掉，等于让记忆永远不触发；
 * 词法检索没有其他相关性信号，1 是最小可解释值。
 */
export const MEMORY_RECALL_MIN_OVERLAP = 1;
/** MemoryWriter 的输入装配预算（架构 §8.3 写入路径第 1 步：≤6k token）。 */
export const MEMORY_WRITER_INPUT_TOKENS = 6_000;
/** 单段截断标记（`【降级：上下文已截断…】`）预留的 token，避免截断后反超总预算。 */
export const MEMORY_WRITER_SECTION_RESERVE_TOKENS = 64;
/** 写时合并（M8-2）：prompt 里最多带多少条同品类已有记忆供模型做 add/update/delete 决策。 */
export const MEMORY_CONSOLIDATION_CANDIDATES = 8;
/** MemoryWriter 候选上限（架构 §8.3：≤6 条）。 */
export const MEMORY_WRITER_MAX_CANDIDATES = 6;

export const PLAN_FILE = 'plan.json';
export const REVIEWS_FILE = 'reviews.jsonl';
/** M5.5-1：Analyst 取数落盘的数据中台事实快照（语义层受控口径）。 */
export const MARKET_FILE = 'market.json';

/**
 * M5.5-1：调研引用的数据中台指标集（固定 4 项，覆盖规模/件数/口碑/评分）。
 * 不开放成配置项：当前只有 Analyst 一个调用方，多一个开关就多一份维护税（R-SIM-02）。
 */
export const MARKET_METRIC_NAMES = [
  'gmv',
  'units_sold',
  'negative_review_rate',
  'rating_avg',
] as const;

/** 数据中台快照的时间窗：与演示数仓的完整年份对齐（2024–2025 数据，取最近完整年）。 */
export const MARKET_WINDOW = { start: '2025-01-01', end: '2025-12-31' } as const;
/** 架构 §8.1：Analyst 的两个产物，insights.md 为规范产出（checkpoint 记它）。 */
export const CLUSTERS_FILE = 'clusters.json';
export const INSIGHTS_FILE = 'insights.md';
/** 架构 §3 交付物链的终点：final-report.md（FINALIZING 代码节点汇编）。 */
export const FINAL_REPORT_FILE = 'final-report.md';

/**
 * 每个节点的规范产出文件名（架构 §8.1）。
 * checkpoint 记录的是「该节点产出的相对路径」，由这里推导，节点不必回传路径。
 */
export const NODE_OUTPUT_FILE: Record<RiHuaNodeName, string> = {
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
 */
export function nodeOutputFile(node: string, round: number): string {
  if (node === 'designer' && round > FIRST_ROUND) return `prd-r${round}.md`;
  if (node === 'critic') return `review-r${round}.md`;
  const file = NODE_OUTPUT_FILE[node as RiHuaNodeName];
  if (file === undefined) throw new Error(`rihua 未定义节点产出文件名：${node}`);
  return file;
}
