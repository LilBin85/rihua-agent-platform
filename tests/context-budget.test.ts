import { describe, expect, it } from 'vitest';
import type { AssistantMessage, Message } from '@earendil-works/pi-ai';
import {
  compactMessages,
  estimateMessageTokens,
  estimateTokens,
} from '../src/pipelines/rihua/context-budget.js';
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

describe('compactMessages（R-MEM-07：确定性压缩，不调模型）', () => {
  const summaries = new Map([
    ['call-1', 'list_reviews 读取 20 条，total=200'],
    ['call-2', 'save_batch 入库 5 条，累计 5 条'],
  ]);

  it('未超阈值返回 null，不动 messages', () => {
    const messages: Message[] = [
      userMessage('brief'),
      assistantMessage('r1', 'call-1'),
      toolResult('call-1', 'x'),
    ];
    expect(compactMessages(messages, summaries, { maxTokens: 10_000 })).toBeNull();
  });

  it('超阈值：保留 brief + 最近 2 个 assistant 轮次，更早 toolResult 换成一行摘要', () => {
    const messages: Message[] = [
      userMessage('调研命题：洗衣凝珠（任务 brief）'),
      assistantMessage('第 1 轮', 'call-1'),
      toolResult('call-1', JSON.stringify({ items: Array(200).fill('外膜没化') })),
      assistantMessage('第 2 轮', 'call-2'),
      toolResult('call-2', JSON.stringify({ items: Array(200).fill('包装破损') })),
      assistantMessage('第 3 轮', 'call-3'),
      toolResult('call-3', JSON.stringify({ items: Array(200).fill('留香持久') })),
    ];

    const result = compactMessages(messages, summaries, { maxTokens: 100, keepTurns: 2 });
    expect(result).not.toBeNull();
    expect(result!.compactedToolResults).toBe(1);
    expect(result!.afterTokens).toBeLessThan(result!.beforeTokens);

    const [brief, a1, tr1, a2, tr2, a3, tr3] = result!.messages;
    // brief 原样保留
    expect(brief).toBe(messages[0]);
    // 第 1 轮的 toolResult 被替换为执行时摘要；assistant 消息保留（toolCall id 配对不能断）
    expect(JSON.stringify(tr1)).toContain('[已清理] list_reviews 读取 20 条，total=200');
    expect(a1).toBe(messages[1]);
    // 最近 2 轮原样保留
    expect(a2).toBe(messages[3]);
    expect(tr2).toBe(messages[4]);
    expect(a3).toBe(messages[5]);
    expect(tr3).toBe(messages[6]);
  });

  it('assistant 轮次不足 keepTurns 时即使超限也不压缩（没有可清理的对象）', () => {
    const messages: Message[] = [
      userMessage('brief'),
      assistantMessage('r1', 'call-1'),
      toolResult('call-1', JSON.stringify({ items: Array(500).fill('外膜没化') })),
    ];
    expect(compactMessages(messages, summaries, { maxTokens: 100 })).toBeNull();
  });

  it('摘要缺失时使用兜底文案，不丢消息结构', () => {
    const messages: Message[] = [
      userMessage('brief'),
      assistantMessage('r1', 'call-x'),
      toolResult('call-x', JSON.stringify({ items: Array(500).fill('外膜没化') })),
      assistantMessage('r2', 'call-y'),
      toolResult('call-y', 'ok'),
      assistantMessage('r3', 'call-z'),
      toolResult('call-z', 'ok'),
    ];
    const result = compactMessages(messages, new Map(), { maxTokens: 100, keepTurns: 2 });
    expect(result).not.toBeNull();
    expect(JSON.stringify(result!.messages[2])).toContain('[已清理] 工具结果已压缩');
  });
});
