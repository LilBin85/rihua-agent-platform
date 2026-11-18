import type { NodeName } from './types.js';

/**
 * 常量集中一处（R-TYP-04）：逻辑里不出现裸数字。
 * 本文件是从 rihua/constants.ts 机械切片出的通用部分（R-LAY-07）；
 * 业务产物文件名留在 `pipelines/rihua/constants.ts`。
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

export const MAX_REWORK_ROUNDS = 2;

export const MAX_STATE_TRANSITIONS = 64;

export const LLM_RETRY_DELAYS_MS = [2_000, 4_000, 8_000] as const;

export const TOOL_TIMEOUT_MS = 10_000;
export const TOOL_RETRY_LIMIT = 1;

export const BUDGET_WARNING_RATIO = 0.8;

export const CONTEXT_MAX_CHARS = 8_000;

export const SCOPE_MAX_ITEMS = 3;

export const SCOUT_CONTEXT_MAX_TOKENS = 32_000;
export const SCOUT_COMPACT_KEEP_TURNS = 2;

export const STATE_FILE = 'state.json';
export const LEDGER_FILE = 'ledger.jsonl';
/** 事件日志（纪律 §14 裁决 #10）：与账本分文件，保证 ledger 行数 == 调用次数。 */
export const EVENTS_FILE = 'events.jsonl';

export const FIRST_ROUND = 1;

export const GLOBAL_BUDGET: Budget = {
  tokens: 800_000,
  toolCalls: 120,
  llmCalls: 40,
  wallclockMs: 15 * MINUTE_MS,
};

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
