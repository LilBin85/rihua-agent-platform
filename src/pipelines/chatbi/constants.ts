import { MINUTE_MS, type Budget } from '../../core/constants.js';
import type { PipelineLayout } from '../../core/pipeline.js';
import type { ChatbiNodeName, ChatbiStateName } from './types.js';

/**
 * chatbi 布局与常量（M4-5）。节点预算不在架构 §9.2 表内（该表是 rihua 的），
 * 这里按同样口径给问数三个步骤定档，集中在常量表里（R-TYP-04）。
 */

export const CHATBI_NODE_BUDGETS: Record<ChatbiNodeName, Budget> = {
  // 理解 = 单次 LLM + 至多两次纠错重试
  understand: { tokens: 60_000, toolCalls: 1, llmCalls: 3, wallclockMs: 2 * MINUTE_MS },
  // 查询 = 小型 agent loop（≤6 轮）+ 语义层工具调用
  query: { tokens: 200_000, toolCalls: 12, llmCalls: 8, wallclockMs: 5 * MINUTE_MS },
  // 校验/作答都是代码节点，不发起调用
  validate: { tokens: 0, toolCalls: 0, llmCalls: 0, wallclockMs: MINUTE_MS },
  answer: { tokens: 0, toolCalls: 0, llmCalls: 0, wallclockMs: MINUTE_MS },
};

export const CHATBI_TERMINAL_STATES: readonly ChatbiStateName[] = [
  'DONE',
  'CLARIFYING',
  'DENIED',
  'FAILED',
];

export const CHATBI_LAYOUT: PipelineLayout = {
  taskSubdirs: ['understanding', 'query', 'answer'],
  nodeWriteDir: {
    understand: 'understanding',
    query: 'query',
    validate: 'query',
    answer: 'answer',
  },
  initialState: 'ASKED',
  terminalStates: CHATBI_TERMINAL_STATES,
};

export const UNDERSTANDING_FILE = 'understanding.json';
export const QUERY_RESULT_FILE = 'result.json';
export const VALIDATION_FILE = 'validation.json';
export const ANSWER_MD = 'answer.md';
export const RESULT_FILE = 'result.json';

/** 问数 Agent 最多 6 轮（架构 §5 的 chatbi agent loop 保守上限，集中在常量）。 */
export const CHATBI_MAX_QUERY_ROUNDS = 6;

/** 置信度阈值：低于它进 CLARIFYING，出选项而不是瞎猜（蓝图 §4.1）。 */
export const CHATBI_MIN_CONFIDENCE = 0.7;

/** 当前模拟数据截止日：所有相对时间表达式的确定性锚点（不用 Date.now，保证可复现）。 */
export const DATA_MAX_DATE = '2025-12-31';

/**
 * 问数 Agent 系统提示词：约束是"只选指标、不写 SQL"，
 * 工具面本身没有 SQL 参数（契约级保证），提示词只是第二道。
 */
export const QUERY_AGENT_SYSTEM_PROMPT = [
  '你是智能问数流水线里的查询 agent。',
  '你的任务：根据用户问题与已解析的结构化请求，用语义层工具取到数据。',
  '规则：',
  '1. 只能调用 search_metrics / describe_metric / query_metric 三个工具。',
  '2. 禁止编写 SQL；query_metric 只接受结构化参数（指标名、维度、时间范围、过滤条件）。',
  '3. 指标口径不确定时先 describe_metric，再 query_metric。',
  '4. 拿到一次非空查询结果后即可停止，不要重复查询同一问题。',
  '5. 工具返回错误（尤其越权 governance_scope）时如实报告，不要绕过或改写请求。',
].join('\n');
