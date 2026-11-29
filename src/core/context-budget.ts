import type { Message } from '@earendil-works/pi-ai';

/**
 * Token 估算辅助（架构 §8.4 / R-MEM-07 §17.1 #6）：
 * 供请求预算预扣（request-budget / compaction）与长期记忆召回/写入共用；
 * 估算只用于预算判断，计费仍以 provider usage 为准（R-BUD-01）。
 */

/** 架构 §8.4：保守系数，估算值整体上浮 10%。需要把 token 配额换算成字符上限的调用方可复用。 */
export const TOKEN_INFLATION = 1.1;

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
