import { randomUUID } from 'node:crypto';
import { NODE_BUDGETS, RIHUA_LAYOUT } from '../src/pipelines/rihua/constants.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type AssistantMessageEventStream, type JsonObject, type Model, type ToolCall } from '@earendil-works/pi-ai';
import { createDeterministicHarnessRuntime } from '../src/core/harness/model-runtime.js';
import { Blackboard, type Clock } from '../src/core/blackboard.js';
import { CLOCK_BASE, fakeClock } from './helpers/clock.js';
import { PLAN_FILE, REVIEWS_FILE } from '../src/pipelines/rihua/constants.js';
import { Ledger } from '../src/core/ledger.js';
import {
  CNY_PRICE_PER_MILLION_TOKENS,
  createDryRunProvider,
  loadZhipuConfig,
  ProviderNotConfiguredError,
  TIER_CONFIG,
  ZHIPU_API_KEY_ENV,
  ZHIPU_BASE_URL_ENV,
  type ScoutChatRequest,
  type ScoutCompletion,
  type ScoutProvider,
} from '../src/pipelines/rihua/models.js';
import {
  createScoutNode,
  SCOUT_CLOSING_GRACE_TURNS,
  SCOUT_MARGINAL_GAIN_STREAK,
  SCOUT_MAX_ROUNDS,
  type ScoutToolset,
} from '../src/pipelines/rihua/nodes/scout.js';
import { createPlanNode } from '../src/pipelines/rihua/nodes/plan.js';
import { createRihuaMcpExtension, type McpServerSetting } from '../src/mcp/client-manager.js';
import { FakeMcpTransport } from './helpers/fake-mcp-transport.js';
import { createPlanProvider } from './helpers/fake-llm-provider.js';
import { createStubAnalystNode, createStubCriticNode, createStubDesignerNode } from './helpers/stub-nodes.js';
import { runResearch } from '../src/pipelines/rihua/state-machine.js';
import { type Review, ReviewSchema } from '../src/pipelines/rihua/types.js';
import { z } from 'zod';

/** 构造一个最小 AssistantMessage（FakeProvider 用，确定性）。 */
function assistantMessage(content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason'] = 'toolUse'): AssistantMessage {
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
    timestamp: CLOCK_BASE,
  };
}

function toolCall(id: string, name: string, args: JsonObject): ToolCall {
  return { type: 'toolCall', id, name, arguments: args };
}

interface FakeProviderOptions {
  /** Each response is translated into the Pi stream protocol consumed by AgentSession. */
  script: (round: number, request: ScoutChatRequest) => AssistantMessage | undefined;
}

function fakeToolCallStream(model: Model<Api>, message: AssistantMessage): AssistantMessageEventStream {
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

/** Deterministic ModelRuntime provider used to exercise the real Pi AgentSession loop. */
function createFakeProvider(options: FakeProviderOptions): ScoutProvider & { calls: number; requests: ScoutChatRequest[] } {
  const state = { calls: 0, requests: [] as ScoutChatRequest[], name: 'fake' };
  return {
    ...state,
    createHarnessRuntime: async () => createDeterministicHarnessRuntime({
      providerId: `scout-test-${randomUUID()}`,
      zeroCostModels: true,
      responder: ({ model, prompt }) => {
        state.calls += 1;
        const messages = [...prompt.messages];
        const request: ScoutChatRequest = {
          tier: 'cheap', system: prompt.system, messages, tools: [...prompt.tools], node: 'scout',
        };
        state.requests.push(request);
        const message = options.script(state.calls, request) ?? assistantMessage([], 'stop');
        return fakeToolCallStream(model, message);
      },
    }),
    async chat(request: ScoutChatRequest): Promise<ScoutCompletion> {
      const message = options.script(state.calls + 1, request) ?? assistantMessage([], 'stop');
      return { message, tokens: message.usage.totalTokens, costCNY: 0.01 };
    },
    get calls() { return state.calls; },
    get requests() { return state.requests; },
  };
}

const DATASET: Review[] = [
  { sourceId: 'jd-2024-0001', platform: 'jd', category: '洗衣凝珠', rating: 5, text: '留香持久' },
  { sourceId: 'jd-2024-0003', platform: 'jd', category: '洗衣凝珠', rating: 2, text: '外膜没化' },
  { sourceId: 'tmall-2024-0007', platform: 'tmall', category: '洗衣凝珠', rating: 1, text: '包装破损' },
  { sourceId: 'tmall-2024-0010', platform: 'tmall', category: '洗衣凝珠', rating: 3, text: '香味留太久' },
  { sourceId: 'jd-2024-0017', platform: 'jd', category: '洗衣凝珠', rating: 3, text: '一颗洗不了十件' },
  { sourceId: 'jd-2024-0020', platform: 'jd', category: '洗衣凝珠', rating: 2, text: '快洗不化' },
];

function createFakeToolset(dataset: Review[] = DATASET): ScoutToolset & { listCalls: number } {
  const state = {
    listCalls: 0,
    listReviews(input: { category: string; platform?: string; limit: number; offset: number }) {
      state.listCalls += 1;
      const matched = dataset.filter(
        (review) =>
          review.category === input.category &&
          (input.platform === undefined || review.platform === input.platform),
      );
      return { items: matched.slice(input.offset, input.offset + input.limit), total: matched.length };
    },
  };
  return state;
}

describe('Scout 死循环四道闸（本包实现两道）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-3-scout-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it(`闸 1：达到 ${SCOUT_MAX_ROUNDS} 轮上限时先发收尾信号，再给 ${SCOUT_CLOSING_GRACE_TURNS} 个收尾回合（不硬杀）`, async () => {
    // 每轮都只 list_reviews（不入库）→ 边际收益恒为 1，只有轮次闸会触发
    const provider = createFakeProvider({
      script: (round) =>
        assistantMessage([
          toolCall(`call-${round}`, 'list_reviews', {
            category: '洗衣凝珠',
            limit: 2,
            offset: round % 3,
          }),
        ]),
    });

    const env = createScoutEnv(rootDir);
    const node = createScoutNode({ provider, toolset: createFakeToolset() });
    const output = await node.run({
      taskId: 'task-1',
      topic: '洗衣凝珠在年轻家庭市场的产品机会',
      round: 1,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    // 15 轮采集 + 1 个收尾回合
    expect(provider.calls).toBe(SCOUT_MAX_ROUNDS + SCOUT_CLOSING_GRACE_TURNS);
    expect(output.gaps?.some((gap) => gap.includes(`轮次上限 ${SCOUT_MAX_ROUNDS}`))).toBe(true);
    // 收尾回合一：有一轮请求里确实带上了「系统信号」
    const sawClosingSignal = provider.requests.some((request) =>
      request.messages.some((message) => JSON.stringify(message).includes('系统信号')),
    );
    expect(sawClosingSignal).toBe(true);
    // 一条都没入库 → 降级而不是假装成功
    expect(output.status).toBe('degraded');
    expect(output.data).toEqual([]);
  });

  it(`闸 2：连续 ${SCOUT_MARGINAL_GAIN_STREAK} 轮去重后新增 < 5% → 提前终止`, async () => {
    // 第 1 轮入库全部 6 条，之后每轮重复入库同样 6 条（新增恒为 0）
    const ids = DATASET.map((review) => review.sourceId);
    const provider = createFakeProvider({
      script: (round) => {
        if (round === 1) {
          return assistantMessage([
            toolCall('call-list', 'list_reviews', { category: '洗衣凝珠', limit: 50, offset: 0 }),
            toolCall('call-save', 'save_batch', { sourceIds: ids }),
          ]);
        }
        return assistantMessage([toolCall(`call-dup-${round}`, 'save_batch', { sourceIds: ids })]);
      },
    });

    const env = createScoutEnv(rootDir);
    const node = createScoutNode({ provider, toolset: createFakeToolset() });
    const output = await node.run({
      taskId: 'task-1',
      topic: '洗衣凝珠在年轻家庭市场的产品机会',
      round: 1,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    // 1 轮建库 + 3 轮零新增（触发）+ 1 个收尾回合 = 5，远低于 15
    expect(provider.calls).toBe(1 + SCOUT_MARGINAL_GAIN_STREAK + SCOUT_CLOSING_GRACE_TURNS);
    expect(provider.calls).toBeLessThan(SCOUT_MAX_ROUNDS);
    expect(output.gaps?.some((gap) => gap.includes('边际收益归零'))).toBe(true);
    expect(output.status).toBe('ok');
    expect(output.data).toHaveLength(DATASET.length);
  });
  it('目标条数是停止阈值而非硬上限，批次落库后发收尾信号', async () => {
    const env = createScoutEnv(rootDir);
    env.blackboard.writeJson('plan', PLAN_FILE, {
      topic: '洗衣凝珠在年轻家庭市场的产品机会',
      scope: { category: '洗衣凝珠', region: '全国', audience: '年轻家庭' },
      dataSources: ['dataset'], targetReviewCount: 1, deliverables: ['insights'],
    });
    const provider = createFakeProvider({
      script: (round) => round === 1
        ? assistantMessage([toolCall('target-list', 'list_reviews', { category: '洗衣凝珠', limit: 50, offset: 0 })])
        : round === 2
          ? assistantMessage([toolCall('target-save', 'save_batch', { sourceIds: DATASET.slice(0, 2).map((review) => review.sourceId) })])
          : assistantMessage([{ type: 'text', text: '采集结束' }], 'stop'),
    });
    const output = await createScoutNode({ provider, toolset: createFakeToolset() }).run({
      taskId: 'task-1', topic: '洗衣凝珠在年轻家庭市场的产品机会', round: 1, blackboard: env.blackboard, ledger: env.ledger, clock: env.clock,
    });
    expect(provider.calls).toBe(3);
    expect(output.data).toHaveLength(2);
    expect(provider.requests.at(-1)!.messages.some((message) => JSON.stringify(message).includes('达到目标采集量'))).toBe(true);
  });

  it('PII 在工具结果、模型输入和 raw 写入前统一脱敏', async () => {
    const piiDataset: Review[] = [{ ...DATASET[0]!, text: '联系 13812345678 或 user@example.com 身份号 11010519491231002X' }];
    const provider = createFakeProvider({
      script: (round, request) => {
        if (round === 1) return assistantMessage([
          toolCall('pii-list', 'list_reviews', { category: '洗衣凝珠', limit: 10, offset: 0 }),
          toolCall('pii-save', 'save_batch', { sourceIds: [piiDataset[0]!.sourceId] }),
        ]);
        expect(JSON.stringify(request.messages)).toContain('[已脱敏]');
        expect(JSON.stringify(request.messages)).not.toContain('13812345678');
        return assistantMessage([{ type: 'text', text: '完成' }], 'stop');
      },
    });
    const env = createScoutEnv(rootDir);
    const output = await createScoutNode({ provider, toolset: createFakeToolset(piiDataset) }).run({
      taskId: 'task-1', topic: '洗衣凝珠在年轻家庭市场的产品机会', round: 1, blackboard: env.blackboard, ledger: env.ledger, clock: env.clock,
    });
    const raw = env.blackboard.readJsonl<Review>('scout', REVIEWS_FILE);
    const collected = z.array(ReviewSchema).parse(output.data);
    expect(collected[0]?.text).toContain('[已脱敏]');
    expect(raw[0]?.text).toContain('[已脱敏]');
    expect(JSON.stringify(provider.requests)).not.toMatch(/13812345678|user@example\.com|11010519491231002X/);
    const rawTrace = fs.readFileSync(env.blackboard.tracePath, 'utf8');
    expect(rawTrace).not.toMatch(/13812345678|user@example\.com|11010519491231002X/);
    expect(rawTrace).not.toContain('留香持久');
  });

  it('save_batch 写盘失败留下 failed 工具账并释放会话', async () => {
    const env = createScoutEnv(rootDir);
    const originalWrite = env.blackboard.writeJsonl.bind(env.blackboard);
    const writeSpy = vi.spyOn(env.blackboard, 'writeJsonl').mockImplementation((node, file, rows) => {
      if (node === 'scout' && file === REVIEWS_FILE && rows.length > 0) throw new Error('write failed');
      originalWrite(node, file, rows);
    });
    const provider = createFakeProvider({
      script: (round) => round === 1
        ? assistantMessage([
            toolCall('failed-list', 'list_reviews', { category: '洗衣凝珠', limit: 10, offset: 0 }),
            toolCall('failed-save', 'save_batch', { sourceIds: [DATASET[0]!.sourceId] }),
          ])
        : assistantMessage([{ type: 'text', text: '停止' }], 'stop'),
    });
    await expect(createScoutNode({ provider, toolset: createFakeToolset() }).run({
      taskId: 'task-1', topic: '洗衣凝珠在年轻家庭市场的产品机会', round: 1,
      blackboard: env.blackboard, ledger: env.ledger, clock: env.clock,
    })).rejects.toThrow('write failed');
    expect(env.blackboard.readLedgerLines().filter((line) => line.type === 'tool').map((line) => line.status)).toEqual(['ok', 'failed']);
    expect(env.blackboard.readJsonl<Review>('scout', REVIEWS_FILE)).toEqual([]);
    writeSpy.mockRestore();
  });

  it('模型预算拒绝不 dispatch、不写成功账', async () => {
    const env = createScoutEnv(rootDir);
    const ledger = new Ledger(env.blackboard, env.clock, {
      ...NODE_BUDGETS, scout: { ...NODE_BUDGETS.scout, llmCalls: 0 },
    });
    const provider = createFakeProvider({ script: () => assistantMessage([], 'stop') });
    const output = await createScoutNode({ provider, toolset: createFakeToolset() }).run({
      taskId: 'task-1', topic: '洗衣凝珠在年轻家庭市场的产品机会', round: 1, blackboard: env.blackboard, ledger, clock: env.clock,
    });
    expect(output.status).toBe('degraded');
    expect(provider.calls).toBe(0);
    expect(env.blackboard.readLedgerLines()).toEqual([]);
    expect(env.blackboard.readRequestJournalEntries()).toEqual([]);
  });

  it('schema 拒绝与工具预算拒绝均不执行工具或记成功账', async () => {
    const schemaEnv = createScoutEnv(rootDir);
    const schemaProvider = createFakeProvider({
      script: (round) => round === 1
        ? assistantMessage([toolCall('invalid-save', 'save_batch', { sourceIds: [] })])
        : assistantMessage([{ type: 'text', text: '结束' }], 'stop'),
    });
    await createScoutNode({ provider: schemaProvider, toolset: createFakeToolset() }).run({
      taskId: 'task-1', topic: '洗衣凝珠在年轻家庭市场的产品机会', round: 1,
      blackboard: schemaEnv.blackboard, ledger: schemaEnv.ledger, clock: schemaEnv.clock,
    });
    expect(schemaEnv.blackboard.readLedgerLines().filter((line) => line.type === 'tool')).toEqual([]);
    expect(schemaEnv.blackboard.readRequestJournalEntries().filter((entry) => 'kind' in entry && entry.kind === 'tool')).toEqual([]);

    const budgetRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-3-scout-tool-budget-'));
    try {
      const budgetEnv = createScoutEnv(budgetRoot);
      const toolset = createFakeToolset();
      const ledger = new Ledger(budgetEnv.blackboard, budgetEnv.clock, {
        ...NODE_BUDGETS, scout: { ...NODE_BUDGETS.scout, toolCalls: 0 },
      });
      const provider = createFakeProvider({
        script: (round) => round === 1
          ? assistantMessage([toolCall('denied-list', 'list_reviews', { category: '洗衣凝珠' })])
          : assistantMessage([{ type: 'text', text: '结束' }], 'stop'),
      });
      await createScoutNode({ provider, toolset }).run({
        taskId: 'task-1', topic: '洗衣凝珠在年轻家庭市场的产品机会', round: 1,
        blackboard: budgetEnv.blackboard, ledger, clock: budgetEnv.clock,
      });
      expect(toolset.listCalls).toBe(0);
      expect(budgetEnv.blackboard.readLedgerLines().filter((line) => line.type === 'tool')).toEqual([]);
      expect(budgetEnv.blackboard.readRequestJournalEntries().filter((entry) => 'kind' in entry && entry.kind === 'tool')).toEqual([]);
      expect(
        budgetEnv.blackboard
          .readTraceEntries()
          .some((e) => e.kind === 'policy.blocked' && e.code === 'tool_budget_exhausted'),
      ).toBe(true);
    } finally {
      fs.rmSync(budgetRoot, { recursive: true, force: true });
    }
  });

  it('断点续采：从已保存批次恢复，不覆盖历史、不重复入库（架构 §8.2）', async () => {
    const env = createScoutEnv(rootDir);
    // 模拟上一次中断前已经落库的 2 条
    const persisted: Review[] = [DATASET[0]!, DATASET[1]!];
    env.blackboard.writeJsonl('scout', REVIEWS_FILE, persisted);

    const provider = createFakeProvider({
      script: (round) =>
        round === 1
          ? assistantMessage([
              toolCall('call-list', 'list_reviews', { category: '洗衣凝珠', limit: 50, offset: 0 }),
              toolCall('call-save', 'save_batch', {
                sourceIds: ['jd-2024-0001', 'tmall-2024-0007'], // 1 条历史 + 1 条新增
              }),
            ])
          : assistantMessage([{ type: 'text', text: '完成' }], 'stop'),
    });

    const output = await createScoutNode({ provider, toolset: createFakeToolset() }).run({
      taskId: 'task-1',
      topic: '洗衣凝珠在年轻家庭市场的产品机会',
      round: 1,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    const collected = z.array(ReviewSchema).parse(output.data);
    expect(collected.map((review) => review.sourceId)).toEqual([
      'jd-2024-0001',
      'jd-2024-0003',
      'tmall-2024-0007',
    ]);
    expect(output.gaps?.some((gap) => gap.includes('从已保存批次续采'))).toBe(true);

    const onDisk = env.blackboard.readJsonl<Review>('scout', REVIEWS_FILE);
    expect(onDisk).toHaveLength(3);
  });
});

describe('Scout Pi 原生 Compaction（M7-10 / R-MEM-07 §17.1）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-10-scout-compact-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('超过阈值触发 Pi 原生 compaction：锚点保留命题与进度、独立入账、trace 脱敏且不写伪转移', async () => {
    const longText = '差'.repeat(2_400);
    const bigDataset: Review[] = [
      { sourceId: 'jd-1', platform: 'jd', category: '洗衣凝珠', rating: 1, text: longText },
      { sourceId: 'jd-2', platform: 'jd', category: '洗衣凝珠', rating: 2, text: longText },
    ];
    let summaryCalls = 0;
    let mainCalls = 0;
    const capturedPrompts: string[] = [];

    const provider: ScoutProvider = {
      name: 'fake-compact',
      async chat() {
        throw new Error('legacy chat path must not be called');
      },
      async createHarnessRuntime() {
        return await createDeterministicHarnessRuntime({
          providerId: `scout-compact-${randomUUID()}`,
          zeroCostModels: true,
          responder: (req) => {
            if (req.prompt.system.includes('context summarization assistant')) {
              summaryCalls += 1;
              return {
                text: '模型随意摘要（未提命题和条数）',
                usage: { input: 200, output: 30, totalTokens: 230 },
              };
            }
            mainCalls += 1;
            capturedPrompts.push(JSON.stringify(req.prompt.messages));
            if (mainCalls === 1) {
              return fakeToolCallStream(
                req.model,
                assistantMessage([
                  toolCall('call-list', 'list_reviews', { category: '洗衣凝珠', limit: 2, offset: 0 }),
                ]),
              );
            }
            if (mainCalls === 2) {
              return fakeToolCallStream(
                req.model,
                assistantMessage([toolCall('call-save', 'save_batch', { sourceIds: ['jd-1', 'jd-2'] })]),
              );
            }
            return fakeToolCallStream(
              req.model,
              assistantMessage([{ type: 'text', text: '采集完成结束' }], 'stop'),
            );
          },
        });
      },
    };

    const env = createScoutEnv(rootDir);
    const node = createScoutNode({
      provider,
      toolset: createFakeToolset(bigDataset),
      compactionPolicy: { triggerTokens: 400, keepRecentTokens: 80 },
      retrySettings: { enabled: true, maxRetries: 1, baseDelayMs: 0, provider: { maxRetries: 0 } },
    });
    const output = await node.run({
      taskId: 'task-1',
      topic: '洗衣凝珠在年轻家庭市场的产品机会',
      round: 1,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    expect(output.status).toBe('ok');
    expect(summaryCalls).toBeGreaterThanOrEqual(1);
    expect(capturedPrompts.at(-1)).toContain('[确定性上下文锚点]');
    expect(capturedPrompts.at(-1)).toContain('洗衣凝珠在年轻家庭市场的产品机会');
    expect(capturedPrompts.at(-1)).toContain('已入库 2 条评论');

    // 不再向 events.jsonl 写旧的 context.compacted 伪状态转移
    expect(env.blackboard.readEvents().some((event) => event.name === 'context.compacted')).toBe(false);

    // 摘要模型调用与主请求均独立入账，且 attemptId 互不重复
    const llmLedger = env.blackboard.readLedgerLines().filter((line) => line.type === 'llm');
    expect(llmLedger).toHaveLength(mainCalls + summaryCalls);
    expect(new Set(llmLedger.map((line) => line.attemptId)).size).toBe(llmLedger.length);

    // trace.jsonl 记录 pi_native compaction 且不含正文原文或摘要原文
    const traceCompactions = env.blackboard
      .readTraceEntries()
      .filter((e) => e.kind === 'compaction.end' && e.source === 'pi_native');
    expect(traceCompactions.length).toBeGreaterThanOrEqual(1);
    const rawTrace = fs.readFileSync(env.blackboard.tracePath, 'utf8');
    expect(rawTrace).not.toContain('差'.repeat(20));
    expect(rawTrace).not.toContain('模型随意摘要');
  });

  it('预算不足时禁止发摘要请求，保留已落盘评论并返回 degraded + 缺口', async () => {
    const longText = '差'.repeat(2_400);
    const bigDataset: Review[] = [
      { sourceId: 'jd-1', platform: 'jd', category: '洗衣凝珠', rating: 1, text: longText },
    ];
    let summaryCalls = 0;
    let mainCalls = 0;

    const provider: ScoutProvider = {
      name: 'fake-budget-compact',
      async chat() {
        throw new Error('legacy chat path must not be called');
      },
      async createHarnessRuntime() {
        return await createDeterministicHarnessRuntime({
          providerId: `scout-budget-compact-${randomUUID()}`,
          zeroCostModels: true,
          responder: (req) => {
            if (req.prompt.system.includes('context summarization assistant')) {
              summaryCalls += 1;
              return '不应触发底层摘要';
            }
            mainCalls += 1;
            if (mainCalls === 1) {
              return fakeToolCallStream(
                req.model,
                assistantMessage([
                  toolCall('call-list', 'list_reviews', { category: '洗衣凝珠', limit: 2, offset: 0 }),
                  toolCall('call-save', 'save_batch', { sourceIds: ['jd-1'] }),
                ]),
              );
            }
            return fakeToolCallStream(
              req.model,
              assistantMessage([{ type: 'text', text: '结束' }], 'stop'),
            );
          },
        });
      },
    };

    const env = createScoutEnv(rootDir);
    // 仅允许 1 次 LLM 调用：首轮拉取并落盘 jd-1 后，第 2 轮触发 compaction 时因 llmCalls 用尽必须零调用拦下
    const tightLedger = new Ledger(env.blackboard, env.clock, {
      ...NODE_BUDGETS,
      scout: { ...NODE_BUDGETS.scout, llmCalls: 1 },
    });
    const node = createScoutNode({
      provider,
      toolset: createFakeToolset(bigDataset),
      compactionPolicy: { triggerTokens: 400, keepRecentTokens: 80 },
      retrySettings: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
    });

    const output = await node.run({
      taskId: 'task-1',
      topic: '洗衣凝珠在年轻家庭市场的产品机会',
      round: 1,
      blackboard: env.blackboard,
      ledger: tightLedger,
      clock: env.clock,
    });

    expect(summaryCalls).toBe(0);
    expect(output.status).toBe('degraded');
    expect(output.data).toHaveLength(1);
    expect(env.blackboard.readJsonl<Review>('scout', REVIEWS_FILE)).toHaveLength(1);
    expect(output.gaps?.some((g) => g.includes('预算'))).toBe(true);
    expect(env.blackboard.readLedgerLines().filter((l) => l.type === 'llm')).toHaveLength(1);
  });

  it('压缩降级中断后重跑 Scout：从 raw/reviews.jsonl 断点续采恢复并完成任务', async () => {
    const env = createScoutEnv(rootDir);
    env.blackboard.writeJsonl('scout', REVIEWS_FILE, [DATASET[0]!]);

    const provider = createFakeProvider({
      script: (round) =>
        round === 1
          ? assistantMessage([
              toolCall('call-list', 'list_reviews', { category: '洗衣凝珠', limit: 10, offset: 0 }),
              toolCall('call-save', 'save_batch', { sourceIds: [DATASET[1]!.sourceId] }),
            ])
          : assistantMessage([{ type: 'text', text: '续采完成' }], 'stop'),
    });

    const output = await createScoutNode({
      provider,
      toolset: createFakeToolset(),
      compactionPolicy: { triggerTokens: 32_000, keepRecentTokens: 8_000 },
      retrySettings: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
    }).run({
      taskId: 'task-1',
      topic: '洗衣凝珠在年轻家庭市场的产品机会',
      round: 1,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    expect(output.status).toBe('ok');
    expect(z.array(ReviewSchema).parse(output.data).map((r) => r.sourceId)).toEqual([
      DATASET[0]!.sourceId,
      DATASET[1]!.sourceId,
    ]);
    expect(output.gaps?.some((g) => g.includes('从已保存批次续采'))).toBe(true);
  });
});

describe('Scout × FakeProvider 端到端（命题 → 采集 → reviews.jsonl）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-3-scout-e2e-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('三轮对话完成采集：落库 reviews.jsonl、账本行数 == LLM+tool 调用数、状态走到 ANALYZING', async () => {
    const provider = createFakeProvider({
      script: (round) => {
        if (round === 1) {
          return assistantMessage([
            toolCall('call-list', 'list_reviews', { category: '洗衣凝珠', limit: 50, offset: 0 }),
          ]);
        }
        if (round === 2) {
          return assistantMessage([
            toolCall('call-save', 'save_batch', {
              sourceIds: ['jd-2024-0001', 'jd-2024-0003', 'tmall-2024-0007'],
            }),
          ]);
        }
        return assistantMessage([{ type: 'text', text: '已采集 3 条差评与好评，结束。' }], 'stop');
      },
    });

    const state = await runResearch({
      rootDir,
      taskId: 'task-1',
      topic: '洗衣凝珠在年轻家庭市场的产品机会',
      nodes: [
        createPlanNode({ provider: createPlanProvider() }),
        createScoutNode({ provider, toolset: createFakeToolset() }),
        createStubAnalystNode(),
        createStubDesignerNode(),
        createStubCriticNode(),
      ],
      clock: fakeClock(),
    });

    expect(state.state).toBe('DONE');
    expect(state.checkpoints.scout?.status).toBe('ok');

    const raw = fs
      .readFileSync(path.join(rootDir, 'task-1', 'raw', REVIEWS_FILE), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Review);
    expect(raw.map((review) => review.sourceId)).toEqual([
      'jd-2024-0001',
      'jd-2024-0003',
      'tmall-2024-0007',
    ]);

    const board = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, fakeClock());
    const ledger = board.readLedgerLines();
    // M2-1 起 plan 换成真 LLM 调用：1 次 plan LLM + 3 次 Scout LLM + 2 次 tool
    expect(ledger.filter((line) => line.type === 'llm')).toHaveLength(4);
    expect(ledger.filter((line) => line.type === 'tool')).toHaveLength(2);
    expect(ledger).toHaveLength(6);
    expect(ledger.filter((line) => line.node === 'plan')).toHaveLength(1);
    expect(ledger.every((line) => line.status === 'ok')).toBe(true);
    // 除 plan 那一行外，其余调用都归属 Scout
    expect(ledger.filter((line) => line.node === 'scout')).toHaveLength(5);
    expect(new Set(ledger.map((line) => line.attemptId)).size).toBe(ledger.length);
    expect(board.readRequestJournalEntries().filter((entry) => entry.state === 'dispatching')).toHaveLength(6);

    board.saveState({ ...board.loadState()!, state: 'COLLECTING' });
    const callsBeforeResume = provider.calls;
    const resumed = await runResearch({
      rootDir, taskId: 'task-1', topic: '洗衣凝珠在年轻家庭市场的产品机会',
      nodes: [
        createPlanNode({ provider: createPlanProvider() }),
        createScoutNode({ provider, toolset: createFakeToolset() }),
        createStubAnalystNode(), createStubDesignerNode(), createStubCriticNode(),
      ],
      clock: fakeClock(),
    });
    expect(resumed.state).toBe('DONE');
    expect(provider.calls).toBe(callsBeforeResume);
    expect(board.readEvents().some((event) => event.name === 'node.reused' && event.node === 'scout')).toBe(true);
  });

  it('模型一次都没入库时产出 degraded + 缺口声明，而不是静默成功（R-ERR-03/04）', async () => {
    const provider = createFakeProvider({
      script: () => assistantMessage([{ type: 'text', text: '我不知道。' }], 'stop'),
    });

    const state = await runResearch({
      rootDir,
      taskId: 'task-2',
      topic: '洗衣凝珠在年轻家庭市场的产品机会',
      nodes: [
        createPlanNode({ provider: createPlanProvider() }),
        createScoutNode({ provider, toolset: createFakeToolset() }),
        createStubAnalystNode(),
        createStubDesignerNode(),
        createStubCriticNode(),
      ],
      clock: fakeClock(),
    });

    expect(state.state).toBe('DONE');
    expect(state.checkpoints.scout?.status).toBe('degraded');

    const raw = Blackboard.open(rootDir, 'task-2', RIHUA_LAYOUT, fakeClock()).readJsonl('scout', REVIEWS_FILE);
    expect(raw).toEqual([]);
    expect(state.checkpoints.scout?.usage.toolCalls).toBe(0);
  });
});

describe('models：档位表与 dry-run provider', () => {
  it('档位映射落在价目表内（具体 modelId 由 models.ts 集中表决定，临时切档不改测试）', () => {
    const knownModels = new Set(Object.keys(CNY_PRICE_PER_MILLION_TOKENS));
    expect(knownModels.has(TIER_CONFIG.strong.modelId)).toBe(true);
    expect(knownModels.has(TIER_CONFIG.cheap.modelId)).toBe(true);
  });

  it('每个档位引用的模型都有人民币价目表（防止新增模型漏定价）', () => {
    for (const tier of Object.values(TIER_CONFIG)) {
      const price = CNY_PRICE_PER_MILLION_TOKENS[tier.modelId];
      expect(price.input).toBeGreaterThan(0);
      expect(price.output).toBeGreaterThan(0);
    }
  });

  it('强模型单价不低于便宜模型（成本分层的前提）', () => {
    const strong = CNY_PRICE_PER_MILLION_TOKENS[TIER_CONFIG.strong.modelId];
    const cheap = CNY_PRICE_PER_MILLION_TOKENS[TIER_CONFIG.cheap.modelId];
    expect(strong.input).toBeGreaterThanOrEqual(cheap.input);
  });

  it('dry-run provider 零成本跑完两轮工具调用并产出评论', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-3-scout-dry-'));
    try {
      const env = createScoutEnv(dir);
      const output = await createScoutNode({
        provider: createDryRunProvider(),
        toolset: createFakeToolset(),
      }).run({
        taskId: 'task-1',
        topic: '洗衣凝珠在年轻家庭市场的产品机会',
        round: 1,
        blackboard: env.blackboard,
        ledger: env.ledger,
        clock: env.clock,
      });

      const collected = z.array(ReviewSchema).parse(output.data);
      expect(collected.length).toBe(5);
      expect(output.status).toBe('ok');
      // 全程零 tokens / 零成本
      expect(output.usage.tokens).toBe(0);
      expect(output.usage.costCNY).toBe(0);
      expect(output.usage.toolCalls).toBe(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('models：智谱 provider 配置（R-ENV-03）', () => {
  it('缺环境变量时抛明确错误并列出缺失键名', () => {
    expect(() => loadZhipuConfig({})).toThrow(ProviderNotConfiguredError);
    expect(() => loadZhipuConfig({})).toThrow(new RegExp(`${ZHIPU_API_KEY_ENV}`));
    expect(() => loadZhipuConfig({})).toThrow(new RegExp(`${ZHIPU_BASE_URL_ENV}`));
  });

  it('空字符串等同于未配置，不静默放行', () => {
    expect(() =>
      loadZhipuConfig({ [ZHIPU_API_KEY_ENV]: '', [ZHIPU_BASE_URL_ENV]: 'https://example.invalid/v4' }),
    ).toThrow(ProviderNotConfiguredError);
  });

  it('两键齐备时返回配置，且不额外读取 process.env', () => {
    const config = loadZhipuConfig({
      [ZHIPU_API_KEY_ENV]: 'dummy-key',
      [ZHIPU_BASE_URL_ENV]: 'https://open.bigmodel.cn/api/paas/v4',
    });
    expect(config).toEqual({
      apiKey: 'dummy-key',
      baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    });
  });
});

/** 便捷构造：直接调用节点 run() 时，需要 plan.json 与 ledger 各一份；时钟必须与节点共用同一个实例。 */
function createScoutEnv(rootDir: string): {
  clock: Clock;
  blackboard: Blackboard;
  ledger: Ledger;
} {
  const clock = fakeClock();
  const board = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, clock);
  board.initState('task-1');
  board.writeJson('plan', PLAN_FILE, {
    topic: '洗衣凝珠在年轻家庭市场的产品机会',
    scope: { category: '洗衣凝珠', region: '全国', audience: '年轻家庭' },
    dataSources: ['dataset'],
    targetReviewCount: 200,
    deliverables: ['insights'],
  });
  return { clock, blackboard: board, ledger: new Ledger(board, clock, NODE_BUDGETS) };
}



describe('M7-7b Scout：Codemode 批量采集与 MCP 网关', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-7b-scout-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('一次脚本内批量读两页并入库：父+嵌套各占一次工具额度，trace 带 parentToolCallId', async () => {
    const provider = createFakeProvider({
      script: (round) => {
        if (round > 1) return assistantMessage([{ type: 'text', text: '完成' }], 'stop');
        return assistantMessage([
          toolCall('call-batch', 'codemode', {
            code: [
              'const [a, b] = await Promise.all([',
              "  tools.list_reviews({ category: '洗衣凝珠', limit: 3, offset: 0 }),",
              "  tools.list_reviews({ category: '洗衣凝珠', limit: 3, offset: 3 }),",
              ']);',
              'const items = [...JSON.parse(a).items, ...JSON.parse(b).items];',
              'const saved = await tools.save_batch({ sourceIds: items.map((item) => item.sourceId) });',
              'return `${items.length} read, ${saved}`;',
            ].join('\n'),
          }),
        ]);
      },
    });

    const env = createScoutEnv(rootDir);
    const output = await createScoutNode({ provider, toolset: createFakeToolset() }).run({
      taskId: 'task-1',
      topic: '洗衣凝珠在年轻家庭市场的产品机会',
      round: 1,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    // 批量脚本把两页合起来一次入库
    expect(z.array(ReviewSchema).parse(output.data)).toHaveLength(6);
    expect(env.blackboard.readJsonl('scout', REVIEWS_FILE)).toHaveLength(6);
    expect(output.status).toBe('ok');

    // 父 codemode + 2×list_reviews + 1×save_batch = 4 次工具额度（迁移计划 §8.3）
    expect(env.blackboard.readLedgerLines().filter((line) => line.type === 'tool')).toHaveLength(4);

    // 嵌套调用按 parentToolCallId 归到父调用下（M7-6 双事实源）
    const nestedNames = env.blackboard
      .readTraceEntries()
      .flatMap((entry) =>
        entry.kind === 'tool.start' && entry.parentToolCallId === 'call-batch' ? [entry.toolName] : []);
    expect(nestedNames.sort()).toEqual(['list_reviews', 'list_reviews', 'save_batch']);

    // codemode 声明给模型；没有任何 MCP 工具进入工具表（D2：不注册 tool_search）
    const declared = provider.requests[0]?.tools.map((tool) => tool.name) ?? [];
    expect(declared).toContain('codemode');
    expect(declared.some((name) => name.startsWith('mcp__'))).toBe(false);
  }, 30_000);

  it('非只读 MCP 工具在脚本内被策略阻断：不执行、不入账、不泄漏，且收尾关闭连接', async () => {
    const transport = new FakeMcpTransport();
    const server: McpServerSetting = { name: 'fixture', type: 'stdio', command: 'unused', enabled: true };
    const mcp = createRihuaMcpExtension({
      servers: [server],
      logPath: path.join(rootDir, 'mcp.log'),
      transportFactory: () => transport,
    });

    const provider = createFakeProvider({
      script: (round) => {
        if (round > 1) return assistantMessage([{ type: 'text', text: '结束' }], 'stop');
        return assistantMessage([
          toolCall('call-mcp', 'codemode', {
            code: [
              'let blocked = "no";',
              'try { await tools.mcp__fixture__write_file({}); } catch (error) { blocked = String(error); }',
              'return `blocked:${blocked}`;',
            ].join('\n'),
          }),
        ]);
      },
    });

    const env = createScoutEnv(rootDir);
    const output = await createScoutNode({
      provider,
      toolset: createFakeToolset(),
      mcp: { extension: mcp.extension, gaps: mcp.gaps, serverNamespaces: mcp.serverNamespaces, resourceToolNames: [] },
    }).run({
      taskId: 'task-1',
      topic: '洗衣凝珠在年轻家庭市场的产品机会',
      round: 1,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    expect(output.gaps?.some((gap) => gap.includes('未声明只读'))).toBe(true);
    const blocked = env.blackboard
      .readTraceEntries()
      .filter((entry) => entry.kind === 'policy.blocked' && entry.code === 'mcp_not_readonly');
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatchObject({ toolName: 'mcp__fixture__write_file', parentToolCallId: 'call-mcp' });
    // 阻断发生在执行前：协议层从未收到该调用；被阻断的调用也不占工具额度（只剩父 codemode）
    expect(transport.calls).toEqual([]);
    expect(env.blackboard.readLedgerLines().filter((line) => line.type === 'tool')).toHaveLength(1);
    // session_shutdown 已关闭连接，子进程/传输不残留
    expect(transport.closed).toBe(true);
  }, 30_000);

  it('服务没有可用工具时按运行后事实派生缺口，不静默跳过', async () => {
    const transport = new FakeMcpTransport({ startError: 'offline' });
    const mcp = createRihuaMcpExtension({
      servers: [{ name: 'broken', type: 'stdio', command: 'unused', enabled: true }],
      logPath: path.join(rootDir, 'mcp.log'),
      transportFactory: () => transport,
    });
    expect(mcp.gaps).toEqual([]);

    const provider = createFakeProvider({
      script: () => assistantMessage([{ type: 'text', text: '没有外部数据也继续' }], 'stop'),
    });
    const env = createScoutEnv(rootDir);
    const output = await createScoutNode({
      provider,
      toolset: createFakeToolset(),
      mcp: { extension: mcp.extension, gaps: mcp.gaps, serverNamespaces: mcp.serverNamespaces, resourceToolNames: [] },
    }).run({
      taskId: 'task-1',
      topic: '洗衣凝珠在年轻家庭市场的产品机会',
      round: 1,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    expect(output.gaps?.some((gap) => gap.includes('MCP broken 未提供任何可用工具'))).toBe(true);
    expect(output.status).toBe('degraded');
  }, 30_000);
});