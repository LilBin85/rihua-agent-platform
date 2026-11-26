/**
 * 平台常量集中一处（R-TYP-04）：逻辑里不出现裸数字。
 * M4-1：节点预算表 / 节点写区 / 任务子目录属于各流水线的布局，已移至
 * `pipelines/<pipeline>/constants.ts`，由装配层注入 core（见 core/pipeline.ts）。
 */

export interface Budget {
  tokens: number;
  toolCalls: number;
  llmCalls: number;
  wallclockMs: number;
}

export const MINUTE_MS = 60_000;

export const MAX_STATE_TRANSITIONS = 64;

export const LLM_RETRY_DELAYS_MS = [2_000, 4_000, 8_000] as const;

export const TOOL_TIMEOUT_MS = 10_000;
export const TOOL_RETRY_LIMIT = 1;

export const BUDGET_WARNING_RATIO = 0.8;

export const CONTEXT_MAX_CHARS = 8_000;

export const SCOPE_MAX_ITEMS = 3;

export const SCOUT_CONTEXT_MAX_TOKENS = 32_000;
export const SCOUT_COMPACT_KEEP_TURNS = 2;

/**
 * M5.5-3 会话上下文上限：最近 3 轮、注入块总字符 1200。
 * 3 轮够覆盖"追问 + 再追问"，再多就会把当轮输入挤出注意力（蓝图 §3.5 的上下文预算口径）。
 */
export const SESSION_MAX_TURNS = 3;
export const SESSION_MAX_CHARS = 1_200;

export const STATE_FILE = 'state.json';
export const LEDGER_FILE = 'ledger.jsonl';
/** 事件日志（纪律 §14 裁决 #10）：与账本分文件，保证 ledger 行数 == 调用次数。 */
export const EVENTS_FILE = 'events.jsonl';
/** 请求预扣与结算状态日志（M7-1）：持久化在途额度占用与崩溃恢复凭据。 */
export const REQUESTS_FILE = 'requests.jsonl';
/** 单任务跨进程排他短锁文件名（M7-1）：仅包裹毫秒级检查与单行追加，不跨网络持有。 */
export const TASK_LOCK_FILE = '.task.lock';
/** 任务内节点级会话记录子目录名（M7-1）。 */
export const SESSIONS_DIR = 'sessions';

export const TASK_LOCK_TIMEOUT_MS = 5_000;
export const TASK_LOCK_RETRY_MS = 20;
export const TASK_LOCK_WRITE_GRACE_MS = 100;

/** 单次模型调用准入所需的最小可用输出 token 下限（M7-1）。 */
export const MIN_OUTPUT_TOKENS = 64;

export const FIRST_ROUND = 1;

export const GLOBAL_BUDGET: Budget = {
  tokens: 800_000,
  toolCalls: 120,
  llmCalls: 40,
  wallclockMs: 15 * MINUTE_MS,
};

/** 统一入口路由分类单任务预算上限（单次分类 + 瞬态重试余量，不调用工具）。 */
export const ROUTE_NODE_BUDGET: Budget = {
  tokens: 20_000,
  toolCalls: 0,
  llmCalls: 4,
  wallclockMs: MINUTE_MS,
};
export const ROUTE_MAX_OUTPUT_TOKENS = 512;
