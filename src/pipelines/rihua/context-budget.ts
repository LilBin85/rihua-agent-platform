import type { Message } from '@earendil-works/pi-ai';
import { SCOUT_COMPACT_KEEP_TURNS, SCOUT_CONTEXT_MAX_TOKENS } from './constants.js';

/**
 * 工作记忆（架构 §8.4）：任务内的上下文预算与压缩。
 * 全部是确定性代码，不额外调模型（R-MEM-07）；估算只用于预算判断，
 * 计费仍以 provider usage 为准（R-BUD-01）。
 */

/** 架构 §8.4：保守系数，估算值整体上浮 10%。 */
const TOKEN_INFLATION = 1.1;

/** CJK 按约 1 token/字，其余按 4 字符/token，乘保守系数。 */
export function estimateTokens(text: string): number {
  let han = 0;
  let total = 0;
  for (const ch of text) {
    total += 1;
    if (/\p{Script=Han}/u.test(ch)) han += 1;
  }
  return Math.ceil((han + (total - han) / 4) * TOKEN_INFLATION);
}

/** 一条消息的估算 tokens：user 字符串 / assistant 块（含 toolCall 参数）/ toolResult 文本。 */
export function estimateMessageTokens(message: Message): number {
  const { content } = message;
  if (typeof content === 'string') return estimateTokens(content);
  let text = '';
  for (const block of content) {
    if (block.type === 'text') text += block.text;
    if (block.type === 'toolCall') text += JSON.stringify(block.arguments);
  }
  return estimateTokens(text);
}

export interface Compaction {
  messages: Message[];
  compactedToolResults: number;
  beforeTokens: number;
  afterTokens: number;
}

/**
 * Scout 每轮结束调用：估算超 `maxTokens` 时，保留首条任务 brief（messages[0]）
 * 与最近 `keepTurns` 个 assistant 轮次，更早的 toolResult 内容替换为执行时记录的一行摘要。
 * 未超限或可保留的轮次不足时返回 null（不动 messages）。
 *
 * @param summaryOf toolCallId → 执行时记录的一行摘要（Scout 在执行工具时就记好）
 */
export function compactMessages(
  messages: readonly Message[],
  summaryOf: ReadonlyMap<string, string>,
  options: { maxTokens?: number; keepTurns?: number } = {},
): Compaction | null {
  const maxTokens = options.maxTokens ?? SCOUT_CONTEXT_MAX_TOKENS;
  const keepTurns = options.keepTurns ?? SCOUT_COMPACT_KEEP_TURNS;

  const beforeTokens = messages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
  if (beforeTokens <= maxTokens) return null;

  const assistantIndices = messages
    .map((m, i) => (m.role === 'assistant' ? i : -1))
    .filter((i) => i >= 0);
  if (assistantIndices.length <= keepTurns) return null;

  const cut = assistantIndices[assistantIndices.length - keepTurns]!;
  let compactedToolResults = 0;
  const next = messages.map((message, i) => {
    if (i === 0 || i >= cut || message.role !== 'toolResult') return message;
    compactedToolResults += 1;
    const summary = summaryOf.get(message.toolCallId) ?? '工具结果已压缩';
    return {
      ...message,
      content: [{ type: 'text' as const, text: `[已清理] ${summary}` }],
    };
  });

  return {
    messages: next,
    compactedToolResults,
    beforeTokens,
    afterTokens: next.reduce((sum, m) => sum + estimateMessageTokens(m), 0),
  };
}
