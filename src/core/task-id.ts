import { createHash } from 'node:crypto';

/**
 * 任务 id 生成（纪律 §14 裁决 #13）：输入 slug（≤40 字）+ 输入哈希前 8 位。
 *
 * 同一输入恒得同一 id（续跑语义不变）；不同输入即使前 40 字相同也必得不同 id。
 * `salt` 用于会话续问：同一会话里相同文本的不同轮次也要落到不同目录，
 * 但 slug 仍取原文，便于面板阅读。
 */
export function deriveTaskId(input: string, salt?: string): string {
  const slug = input
    .replace(/[^\p{Script=Han}\w]+/gu, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
  const digest = createHash('sha1')
    .update(salt === undefined ? input : `${salt}\u0000${input}`)
    .digest('hex')
    .slice(0, 8);
  return slug.length > 0 ? `${slug}-${digest}` : `task-${digest}`;
}
