import { randomUUID } from 'node:crypto';
import { NODE_BUDGETS, RIHUA_LAYOUT } from '../src/pipelines/rihua/constants.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type AssistantMessageEventStream, type Model } from '@earendil-works/pi-ai';
import type { ScoutProvider } from '../src/pipelines/rihua/models.js';
import { createDeterministicHarnessRuntime } from '../src/core/harness/model-runtime.js';
import { Blackboard } from '../src/core/blackboard.js';
import {
  CLUSTERS_FILE,
  INSIGHTS_FILE,
  PLAN_FILE,
  REVIEWS_FILE,
} from '../src/pipelines/rihua/constants.js';
import { Ledger } from '../src/core/ledger.js';
import { runLlmNode } from '../src/core/llm-node.js';
import { createAnalystNode } from '../src/pipelines/rihua/nodes/analyst.js';
import { createScoutNode, type ScoutToolset } from '../src/pipelines/rihua/nodes/scout.js';
import type { Review } from '../src/pipelines/rihua/types.js';
import { CLOCK_BASE, fakeClock } from './helpers/clock.js';
import { createScriptedProvider } from './helpers/fake-llm-provider.js';

const TOPIC = '洗衣凝珠在年轻家庭市场的产品机会';

function fakeToolStream(model: Model<Api>, message: AssistantMessage): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const partial = { ...message, content: [], stopReason: 'pending' as const };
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

describe('故障注入 1/3：断网（provider 请求失败）', () => {
  it('按 2s/4s/8s 退避重试 3 次后返回 degraded + 缺口，不抛裸异常', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-3-scout-net-'));
    const sleepLog: number[] = [];
    const clock = fakeClock(CLOCK_BASE, sleepLog);
    const blackboard = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, clock);
    blackboard.initState('task-1');
    const ledger = new Ledger(blackboard, clock, {
      ...NODE_BUDGETS,
      plan: { ...NODE_BUDGETS.plan, llmCalls: 4 },
    });
    const provider = createScriptedProvider(() => new Error('网络不可达'));

    const output = await runLlmNode({
      node: 'plan',
      provider,
      ledger,
      clock,
      tier: 'strong',
      system: '测试',
      prompt: '调研命题：x',
      schema: z.object({ topic: z.string() }),
    });

    // 1 次初始调用 + 3 次退避重试
    expect(provider.calls).toBe(4);
    expect(sleepLog).toEqual([2_000, 4_000, 8_000]);
    expect(output.status).toBe('degraded');
    expect(output.data).toBeUndefined();
    expect(output.gaps?.some((gap) => gap.includes('退避重试 3 次'))).toBe(true);

    // 每次失败调用都留一行 failed 审计（账本行数 == 调用次数）
    const lines = blackboard.readLedgerLines();
    expect(lines).toHaveLength(4);
    expect(lines.every((line) => line.status === 'failed')).toBe(true);
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('Analyst 遇断网：仍产出 clusters.json 与降级 insights.md（R-ERR-04）', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-3-scout-net-analyst-'));
    const clock = fakeClock();
    const blackboard = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, clock);
    blackboard.initState('task-1');
    blackboard.writeJson('plan', PLAN_FILE, {
      topic: TOPIC,
      scope: { category: '洗衣凝珠', region: '全国', audience: '年轻家庭' },
      dataSources: ['dataset'],
      targetReviewCount: 200,
      deliverables: ['insights'],
    });
    blackboard.writeJsonl('scout', REVIEWS_FILE, [
      { sourceId: 'jd-1', platform: 'jd', category: '洗衣凝珠', rating: 2, text: '外膜没化' },
      { sourceId: 'jd-2', platform: 'jd', category: '洗衣凝珠', rating: 1, text: '快洗不化' },
    ]);
    const ledger = new Ledger(blackboard, clock, NODE_BUDGETS);

    const output = await createAnalystNode({
      provider: createScriptedProvider(() => new Error('网络不可达')),
    }).run({ taskId: 'task-1', topic: TOPIC, round: 1, blackboard, ledger, clock });

    expect(output.status).toBe('degraded');
    expect(output.gaps?.length).toBeGreaterThan(0);
    expect(blackboard.readFile('analyst', INSIGHTS_FILE)).not.toBeNull();
    expect(blackboard.readJsonOf('analyst', CLUSTERS_FILE)).toBeInstanceOf(Array);
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
});

describe('故障注入 2/3：空数据源（reviews.jsonl 为空）', () => {
  it('不调用模型、产出带缺口的 insights.md 与空 clusters.json', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-3-scout-empty-'));
    const clock = fakeClock();
    const blackboard = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, clock);
    blackboard.initState('task-1');
    blackboard.writeJson('plan', PLAN_FILE, {
      topic: TOPIC,
      scope: { category: '洗衣凝珠', region: '全国', audience: '年轻家庭' },
      dataSources: ['dataset'],
      targetReviewCount: 200,
      deliverables: ['insights'],
    });
    blackboard.writeJsonl('scout', REVIEWS_FILE, []);
    const ledger = new Ledger(blackboard, clock, NODE_BUDGETS);
    const provider = createScriptedProvider(() => '{}');

    const output = await createAnalystNode({ provider }).run({
      taskId: 'task-1',
      topic: TOPIC,
      round: 1,
      blackboard,
      ledger,
      clock,
    });

    expect(output.status).toBe('degraded');
    expect(provider.calls).toBe(0);
    expect(output.gaps?.some((gap) => gap.includes('为空'))).toBe(true);
    expect(blackboard.readJsonOf('analyst', CLUSTERS_FILE)).toEqual([]);
    const insights = blackboard.readFile('analyst', INSIGHTS_FILE) ?? '';
    expect(insights).toContain('缺口清单');
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
});

describe('故障注入 3/3：工具超时（10s，重试 1 次）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-3-scout-timeout-'));
  });

  afterEach(() => {
    vi.useRealTimers();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function assistantMessage(
    content: AssistantMessage['content'],
    stopReason: AssistantMessage['stopReason'] = 'toolUse',
  ): AssistantMessage {
    return {
      role: 'assistant',
      content,
      api: 'openai-completions',
      provider: 'fake',
      model: 'fake',
      usage: {
        input: 10,
        output: 10,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 20,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason,
      timestamp: CLOCK_BASE,
    };
  }

  it('list_reviews 挂起：10s 超时 → 重试 1 次 → 记 gap 并继续，产物仍落盘', async () => {
    vi.useFakeTimers();
    const clock = fakeClock();
    const blackboard = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, clock);
    blackboard.initState('task-1');
    blackboard.writeJson('plan', PLAN_FILE, {
      topic: TOPIC,
      scope: { category: '洗衣凝珠', region: '全国', audience: '年轻家庭' },
      dataSources: ['dataset'],
      targetReviewCount: 200,
      deliverables: ['reviews'],
    });
    const ledger = new Ledger(blackboard, clock, NODE_BUDGETS);

    const hangingToolset: ScoutToolset = {
      // 永不 resolve：模拟 MCP server 挂死
      listReviews: () => new Promise<{ items: Review[]; total: number }>(() => {}),
    };

    let calls = 0;
    const provider: ScoutProvider = {
      name: 'fake',
      async chat() { throw new Error('legacy chat path must not be called'); },
      async createHarnessRuntime() {
        return await createDeterministicHarnessRuntime({
          providerId: `scout-fault-${randomUUID()}`, zeroCostModels: true,
          responder: ({ model }) => {
            calls += 1;
            const message = calls === 1
              ? assistantMessage([{
                  type: 'toolCall', id: 'call-1', name: 'list_reviews',
                  arguments: { category: '洗衣凝珠', limit: 20, offset: 0 },
                }])
              : assistantMessage([{ type: 'text', text: '工具不可用，汇总已有数据。' }], 'stop');
            return fakeToolStream(model, message);
          },
        });
      },
    };

    const runPromise = createScoutNode({ provider, toolset: hangingToolset }).run({
      taskId: 'task-1',
      topic: TOPIC,
      round: 1,
      blackboard,
      ledger,
      clock,
    });

    // 超时 10s + 重试 1 次 = 20s（假时钟推进，不真等）
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    const output = await runPromise;

    expect(output.gaps?.some((gap) => gap.includes('list_reviews') && gap.includes('不可用'))).toBe(true);
    // 一条评论都没采到 → degraded，而不是静默成功
    expect(output.status).toBe('degraded');
    expect(blackboard.readFile('scout', REVIEWS_FILE)).not.toBeNull();
    const toolLines = blackboard.readLedgerLines().filter((line) => line.node === 'scout' && line.type === 'tool');
    expect(toolLines).toHaveLength(2);
    expect(toolLines.every((line) => line.status === 'failed')).toBe(true);
    expect(new Set(toolLines.map((line) => line.attemptId)).size).toBe(2);
    const journal = blackboard.readRequestJournalEntries();
    const toolAttemptIds = new Set(journal.filter((entry) => entry.state === 'reserved' && entry.node === 'scout' && entry.kind === 'tool').map((entry) => entry.attemptId));
    expect(toolAttemptIds.size).toBe(2);
    expect(journal.filter((entry) => entry.state === 'dispatching' && toolAttemptIds.has(entry.attemptId))).toHaveLength(2);
  });
});
