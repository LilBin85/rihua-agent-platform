import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type JsonObject,
  type Model,
  type ToolCall,
} from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createDeterministicHarnessRuntime } from '../src/core/harness/model-runtime.js';
import type { LlmProvider } from '../src/core/types.js';
import { listReviews } from '../src/mcp/rihua-data/data-source.js';
import { runTierA } from '../evals/runners/tier-a.js';
import { EVAL_CONFIG, evalTaskId } from '../evals/runners/harness.js';

/**
 * M7-11：A 档（单 agent）从 legacy `provider.chat` 手写 loop 迁到 Pi AgentSession 后的行为门禁。
 * 全部用确定性假 provider，零出网、零成本。
 */

const FAST_LOCK = { timeoutMs: 200, retryMs: 5, writeGraceMs: 20 } as const;

let tasksRoot: string;

beforeEach(() => {
  tasksRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-11-tier-a-'));
});

afterEach(() => {
  fs.rmSync(tasksRoot, { recursive: true, force: true });
});

function toolCall(id: string, name: string, args: JsonObject): ToolCall {
  return { type: 'toolCall', id, name, arguments: args };
}

function assistantMessage(
  content: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'] = 'toolUse',
): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'openai-completions',
    provider: 'fake',
    model: 'fake-model',
    usage: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.parse('2026-01-01T00:00:00Z'),
  };
}

/** 把一条 AssistantMessage 翻译成 Pi AgentSession 消费的流式事件序列。 */
function messageStream(model: Model<Api>, message: AssistantMessage): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const partial: AssistantMessage = { ...message, content: [], stopReason: 'pending' };
  queueMicrotask(() => {
    stream.push({ type: 'start', partial });
    for (const [contentIndex, block] of message.content.entries()) {
      if (block.type === 'toolCall') {
        stream.push({ type: 'toolcall_start', contentIndex, partial: message });
        stream.push({ type: 'toolcall_end', contentIndex, toolCall: block, partial: message });
      } else if (block.type === 'text') {
        stream.push({ type: 'text_start', contentIndex, partial: message });
        stream.push({ type: 'text_end', contentIndex, content: block.text, partial: message });
      }
    }
    stream.push({ type: 'done', reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop', message });
    stream.end(message);
  });
  return stream;
}

interface FakeProvider {
  readonly provider: LlmProvider;
  readonly calls: () => number;
}

/** 按调用序返回脚本化回复的假 provider（无真实网络、零成本）。 */
function createFakeProvider(
  script: (call: number) => AssistantMessage,
): FakeProvider {
  const state = { calls: 0 };
  const provider: LlmProvider = {
    name: 'tier-a-fake',
    chat: () => {
      throw new Error('A 档真实分支不应再走 legacy provider.chat');
    },
    createHarnessRuntime: () =>
      createDeterministicHarnessRuntime({
        providerId: 'tier-a-fake',
        zeroCostModels: true,
        responder: ({ model }) => {
          state.calls += 1;
          return messageStream(model, script(state.calls));
        },
      }),
  };
  return { provider, calls: () => state.calls };
}

/** 一份合法交付物：sourceIds 取自数据集真实 sourceId（引用必须能溯源）。 */
function deliverableArgs(sourceIds: readonly string[]): JsonObject {
  return {
    summary: 'A 档单 agent 测试摘要',
    insights: [
      {
        id: 'I-1',
        kind: 'opportunity',
        statement: '冷水速溶是差异化机会',
        sourceIds: sourceIds.slice(0, Math.max(1, sourceIds.length)),
      },
    ],
    prd: {
      title: '测试 PRD',
      background: '测试背景',
      goals: ['目标'],
      nonGoals: ['非目标'],
      features: [],
      risks: ['合规风险'],
      metrics: ['差评率'],
      prototypeBrief: ['原型要点'],
    },
  };
}

function datasetSourceIds(count: number): string[] {
  const page = listReviews({ category: EVAL_CONFIG.category, limit: 50, offset: 0 });
  return page.items.slice(0, count).map((review) => review.sourceId);
}

describe('A 档（tier-a）Pi AgentSession 迁移（M7-11）', () => {
  it('两轮完成交付：产物落盘、账本与请求日志对齐、trace 有起止、不留执行锁', async () => {
    const sourceIds = datasetSourceIds(2);
    expect(sourceIds.length).toBeGreaterThan(0);

    const fake = createFakeProvider((call) => {
      if (call === 1) {
        return assistantMessage([
          toolCall('call-list', 'list_reviews', { category: EVAL_CONFIG.category, limit: 10, offset: 0 }),
        ]);
      }
      if (call === 2) {
        return assistantMessage([toolCall('call-deliver', 'deliver_report', deliverableArgs(sourceIds))]);
      }
      return assistantMessage([{ type: 'text', text: '交付完成' }], 'stop');
    });

    const state = await runTierA(fake.provider, false, tasksRoot, { lockOptions: FAST_LOCK });

    expect(state.state).toBe('DONE');
    expect(state.gaps ?? []).toEqual([]);
    expect(fake.calls()).toBe(2);

    const taskDir = path.join(tasksRoot, evalTaskId('A'));
    for (const rel of ['raw/reviews.jsonl', 'analysis/insights.md', 'design/prd.md', 'design/features.json', 'state.json']) {
      expect(fs.existsSync(path.join(taskDir, rel)), rel).toBe(true);
    }
    expect(fs.readFileSync(path.join(taskDir, 'analysis/insights.md'), 'utf8')).toContain('I-1');
    expect(fs.existsSync(path.join(taskDir, '.run.lock'))).toBe(false);

    const ledger = fs
      .readFileSync(path.join(taskDir, 'ledger.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; attemptId: string });
    expect(ledger.filter((line) => line.type === 'llm')).toHaveLength(2);
    expect(ledger.filter((line) => line.type === 'tool')).toHaveLength(2);
    expect(new Set(ledger.map((line) => line.attemptId)).size).toBe(ledger.length);

    const requests = fs
      .readFileSync(path.join(taskDir, 'requests.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { state: string });
    expect(requests.filter((entry) => entry.state === 'dispatching')).toHaveLength(4);

    const trace = fs
      .readFileSync(path.join(taskDir, 'trace.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { kind: string });
    const kinds = new Set(trace.map((entry) => entry.kind));
    expect(kinds.has('agent.start')).toBe(true);
    expect(kinds.has('agent.end')).toBe(true);
    expect(kinds.has('request.start')).toBe(true);
    expect(fs.existsSync(path.join(taskDir, 'sessions', 'analyst'))).toBe(true);
  });

  it(`15 轮闸：一直只读评论、不交付 → 收尾记缺口并落 FAILED`, async () => {
    const fake = createFakeProvider((call) =>
      assistantMessage([
        toolCall(`call-list-${call}`, 'list_reviews', {
          category: EVAL_CONFIG.category,
          limit: 2,
          offset: call % 3,
        }),
      ]),
    );

    const state = await runTierA(fake.provider, false, tasksRoot, { lockOptions: FAST_LOCK });

    expect(state.state).toBe('FAILED');
    expect(state.gaps?.some((gap) => gap.includes('15 轮内未提交 deliver_report'))).toBe(true);
    expect(fs.existsSync(path.join(tasksRoot, evalTaskId('A'), 'raw', 'reviews.jsonl'))).toBe(false);
  });

  it('交付物校验失败时把错误回给模型并允许重试，最终合法交付即 DONE', async () => {
    const sourceIds = datasetSourceIds(1);
    const fake = createFakeProvider((call) => {
      if (call === 1) {
        return assistantMessage([
          toolCall('call-list', 'list_reviews', { category: EVAL_CONFIG.category, limit: 10, offset: 0 }),
        ]);
      }
      if (call === 2) {
        // 缺 summary：Pi 在执行前按同一份 JSON Schema 判为失败，作为工具错误回给模型
        return assistantMessage([
          toolCall('call-deliver-bad', 'deliver_report', { insights: [], prd: {} }),
        ]);
      }
      return assistantMessage([toolCall('call-deliver', 'deliver_report', deliverableArgs(sourceIds))]);
    });

    const state = await runTierA(fake.provider, false, tasksRoot, { lockOptions: FAST_LOCK });

    expect(state.state).toBe('DONE');
    expect(fake.calls()).toBe(3);
    // 非法调用不进账本（从未派发），但在 trace 里留下可见的失败工具结束记录
    const trace = fs
      .readFileSync(path.join(tasksRoot, evalTaskId('A'), 'trace.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { kind: string; toolCallId?: string; isError?: boolean });
    expect(
      trace.some(
        (entry) => entry.kind === 'tool.end' && entry.toolCallId === 'call-deliver-bad' && entry.isError === true,
      ),
    ).toBe(true);
  });

  it('dry-run 仍走确定性产物：零 provider 调用、零账本行、DONE', async () => {
    const fake = createFakeProvider(() => assistantMessage([{ type: 'text', text: '不应被调用' }], 'stop'));

    const state = await runTierA(fake.provider, true, tasksRoot, { lockOptions: FAST_LOCK });

    expect(state.state).toBe('DONE');
    expect(fake.calls()).toBe(0);
    const taskDir = path.join(tasksRoot, evalTaskId('A'));
    expect(fs.readFileSync(path.join(taskDir, 'analysis/insights.md'), 'utf8')).toContain('[dry-run]');
    expect(fs.existsSync(path.join(taskDir, 'ledger.jsonl'))).toBe(false);
  });

  it('模型请求失败时把 provider 错误原文写进 gaps（供评测入口判定瞬态）', async () => {
    const fake = createFakeProvider(() => {
      const message = assistantMessage([], 'error');
      message.errorMessage = 'Connection error: other side closed (UND_ERR_SOCKET)';
      return message;
    });

    const state = await runTierA(fake.provider, false, tasksRoot, { lockOptions: FAST_LOCK });

    expect(state.state).toBe('FAILED');
    expect(state.gaps?.some((gap) => gap.includes('UND_ERR_SOCKET'))).toBe(true);
  });
});
