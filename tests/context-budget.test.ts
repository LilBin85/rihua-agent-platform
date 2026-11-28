import { describe, expect, it } from 'vitest';
import type { AssistantMessage, Message } from '@earendil-works/pi-ai';
import { estimateMessageTokens, estimateTokens } from '../src/core/context-budget.js';
import { CLOCK_BASE, fakeClock } from './helpers/clock.js';

function userMessage(text: string): Message {
  return { role: 'user', content: text, timestamp: fakeClock().now() };
}

function assistantMessage(text: string, toolCallId?: string): AssistantMessage {
  return {
    role: 'assistant',
    content: [
      { type: 'text', text },
      ...(toolCallId === undefined
        ? []
        : [{ type: 'toolCall' as const, id: toolCallId, name: 'list_reviews', arguments: {} }]),
    ],
    api: 'openai-completions',
    provider: 'fake',
    model: 'fake-model',
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: toolCallId === undefined ? 'stop' : 'toolUse',
    timestamp: CLOCK_BASE,
  };
}

function toolResult(toolCallId: string, text: string): Message {
  return {
    role: 'toolResult',
    toolCallId,
    toolName: 'list_reviews',
    content: [{ type: 'text', text }],
    isError: false,
    timestamp: CLOCK_BASE,
  };
}

describe('estimateTokens（架构 §8.4 口径）', () => {
  it('CJK 按 1 token/字、其余按 4 字符/token，乘 1.1 保守系数', () => {
    expect(estimateTokens('洗衣凝珠')).toBe(Math.ceil(4 * 1.1)); // 5
    expect(estimateTokens('abcdefgh')).toBe(Math.ceil(2 * 1.1)); // 3
    // 2 个汉字 + 8 个 ASCII = (2 + 2) * 1.1 → 5
    expect(estimateTokens('洗衣凝珠abcd'.slice(0, 6))).toBe(Math.ceil((4 + 2 / 4) * 1.1));
  });
});

describe('estimateMessageTokens', () => {
  it('user 字符串、assistant 块（含 toolCall 参数）、toolResult 文本都可估算', () => {
    expect(estimateMessageTokens(userMessage('洗衣凝珠'))).toBe(Math.ceil(4 * 1.1));
    const assistant = assistantMessage('评论', 'call-1');
    expect(estimateMessageTokens(assistant)).toBeGreaterThan(0);
    expect(estimateMessageTokens(toolResult('call-1', '外膜没化'))).toBe(Math.ceil(4 * 1.1));
  });
});
