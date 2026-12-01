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

/**
 * M5.5-3 会话上下文上限：最近 3 轮、注入块总字符 1200。
 * 3 轮够覆盖"追问 + 再追问"，再多就会把当轮输入挤出注意力（蓝图 §3.5 的上下文预算口径）。
 */
export const SESSION_MAX_TURNS = 3;
export const SESSION_MAX_CHARS = 1_200;

/**
 * 跨任务业务会话存储（M7-5）：Pi v3 conversation 文件与单写者锁。
 * 与任务内节点 transcript（`SESSIONS_DIR = 'sessions'`）物理隔离，禁止混用。
 */
export const SESSION_CONVERSATION_FILE = 'conversation.jsonl';
/** 首次写入旧会话时的临时文件前缀（同目录原子发布）。 */
export const SESSION_CONVERSATION_TEMP_PREFIX = 'conversation.jsonl.tmp-';
/**
 * 新文件初始化用的固定 synthetic user marker（Pi 1.5.2 只有 user/assistant message 才落盘）。
 * 不含用户/业务原文，也不进入任何模型上下文（该文件不交给 AgentSession）。
 */
export const SESSION_CONVERSATION_MARKER = '会话索引占位（系统生成，不是用户消息）';
/** 业务会话单写者锁文件名（放在 `_sessions/<sessionId>/` 下）。 */
export const SESSION_LOCK_FILE = '.session.lock';
/** 业务轮次 custom entry 类型：pending 先于 turn 写入，二者都不进入 prompt。 */
export const SESSION_CUSTOM_TYPE_TURN = 'harness.turn';
export const SESSION_CUSTOM_TYPE_PENDING = 'harness.turn.pending';

export const STATE_FILE = 'state.json';
export const LEDGER_FILE = 'ledger.jsonl';
/** 事件日志（纪律 §14 裁决 #10）：与账本分文件，保证 ledger 行数 == 调用次数。 */
export const EVENTS_FILE = 'events.jsonl';
/** 运行时轨迹日志（M7-6）：仅记录受控元数据，与状态事件及成本账本物理分离。 */
export const TRACE_FILE = 'trace.jsonl';
/** 请求预扣与结算状态日志（M7-1）：持久化在途额度占用与崩溃恢复凭据。 */
export const REQUESTS_FILE = 'requests.jsonl';
/** 单任务跨进程排他短锁文件名（M7-1）：仅包裹毫秒级检查与单行追加，不跨网络持有。 */
export const TASK_LOCK_FILE = '.task.lock';
/**
 * 任务执行级互斥锁（M7-11）：与账本短锁**物理分立**，否则持锁进程内第一次账本追加即自我死锁。
 * 由 `runResearch` / `runChatbi` / 评测 runner 在整段任务执行期间持有。
 */
export const TASK_RUN_LOCK_FILE = '.run.lock';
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

/** M9-1：进程内 Subagent 委托通用常量（集中配置，零业务词，R-TYP-04）。 */
export const SUBAGENT_TOOL_NAME = 'delegate_subagent';
export const SUBAGENT_MAX_PARALLEL = 3;
export const SUBAGENT_MAX_RESULT_CHARS = 16_000;
export const SUBAGENT_DEFAULT_MAX_OUTPUT_TOKENS = 4_096;
export const SUBAGENT_MAX_DEPTH = 1;
