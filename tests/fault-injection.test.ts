import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AssistantMessage, ToolCall } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  FINAL_REPORT_FILE,
  PRODUCT_DESIGNER_AGENT_ID,
  PRODUCT_DESIGNER_BUDGET,
  PRODUCT_DESIGNER_WRITE_DIR,
  REPORT_DISCLAIMER_TEXT,
  SUBMIT_REPORT_TOOL_NAME,
  UNVERIFIED_DATA_TAG,
} from '../src/agents/product-designer/constants.js';
import { createProductDesignerSubagentSpec } from '../src/agents/product-designer/index.js';
import {
  CLUSTERS_FILE,
  REVIEWS_FILE,
  REVIEW_SCOUT_AGENT_ID,
  REVIEW_SCOUT_BUDGET,
  REVIEW_SCOUT_WRITE_DIR,
  createReviewScoutSubagentSpec,
  type Review,
  type ReviewScoutToolset,
} from '../src/agents/review-scout/index.js';
import { Blackboard } from '../src/core/blackboard.js';
import { MINUTE_MS } from '../src/core/constants.js';
import { createDeterministicHarnessRuntime } from '../src/core/harness/model-runtime.js';
import { runHarnessStructuredTurn } from '../src/core/harness/structured-turn.js';
import { runSubagent } from '../src/core/harness/subagent-runner.js';
import { Ledger } from '../src/core/ledger.js';
import { completionStream } from '../src/core/llm-provider.js';
import type { NodeBudgets, PipelineLayout } from '../src/core/pipeline.js';
import type { LlmProvider } from '../src/core/types.js';
import { CLOCK_BASE, fakeClock } from './helpers/clock.js';
import { createScriptedProvider } from './helpers/fake-llm-provider.js';

const TOPIC = '洗衣凝珠在年轻家庭市场的产品机会';

const TEST_LAYOUT: PipelineLayout = {
  taskSubdirs: [REVIEW_SCOUT_WRITE_DIR, PRODUCT_DESIGNER_WRITE_DIR, 'sessions'],
  nodeWriteDir: {
    plan: '.',
    [REVIEW_SCOUT_AGENT_ID]: REVIEW_SCOUT_WRITE_DIR,
    [PRODUCT_DESIGNER_AGENT_ID]: PRODUCT_DESIGNER_WRITE_DIR,
  },
  initialState: 'INIT',
  terminalStates: ['DONE', 'FAILED'],
};

const TEST_BUDGETS = {
  plan: { tokens: 60_000, toolCalls: 1, llmCalls: 4, wallclockMs: 2 * MINUTE_MS },
  [REVIEW_SCOUT_AGENT_ID]: REVIEW_SCOUT_BUDGET,
  [PRODUCT_DESIGNER_AGENT_ID]: PRODUCT_DESIGNER_BUDGET,
} satisfies NodeBudgets;

describe('故障注入 1/3：断网（provider 请求失败）', () => {
  it('按 2s/4s/8s 退避重试 3 次后结构化回合返回 degraded + 缺口，不抛裸异常（真实 AgentSession）', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-3-net-llm-'));
    const sleepLog: number[] = [];
    const clock = fakeClock(CLOCK_BASE, sleepLog);
    const blackboard = Blackboard.open(rootDir, 'task-1', TEST_LAYOUT, clock);
    blackboard.initState('task-1');
    const ledger = new Ledger(blackboard, clock, TEST_BUDGETS);
    const provider = createScriptedProvider(() => new Error('网络不可达'));

    const output = await runHarnessStructuredTurn({
      node: 'plan',
      provider,
      blackboard,
      ledger,
      clock,
      tier: 'strong',
      system: '测试',
      prompt: '调研命题：x',
      schema: z.object({ topic: z.string() }),
      onCallOrBudgetFailure: 'degraded',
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

  it('product-designer 遇断网：仍产出降级 final-report.md 与缺口清单（R-ERR-04）', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm9-4-net-designer-'));
    const clock = fakeClock();
    const blackboard = Blackboard.open(rootDir, 'task-1', TEST_LAYOUT, clock);
    blackboard.initState('task-1');
    blackboard.writeJsonl(REVIEW_SCOUT_AGENT_ID, REVIEWS_FILE, [
      { sourceId: 'jd-1', platform: 'jd', category: '洗衣凝珠', rating: 2, text: '外膜没化' },
      { sourceId: 'jd-2', platform: 'jd', category: '洗衣凝珠', rating: 1, text: '快洗不化' },
    ]);
    const ledger = new Ledger(blackboard, clock, TEST_BUDGETS);

    const result = await runSubagent(createProductDesignerSubagentSpec(), {
      task: TOPIC,
      parentRunId: 'sup-run-net',
      parentToolCallId: 'del-net',
      provider: createScriptedProvider(() => new Error('网络不可达')),
      blackboard,
      ledger,
      clock,
    });

    expect(result.status).toBe('degraded');
    expect(result.gaps.length).toBeGreaterThan(0);

    const finalReport = blackboard.readFile(PRODUCT_DESIGNER_AGENT_ID, FINAL_REPORT_FILE);
    expect(finalReport).not.toBeNull();
    expect(finalReport).toContain('状态：degraded');
    expect(finalReport).toContain('## 四、缺口清单');
    expect(finalReport).toContain(REPORT_DISCLAIMER_TEXT);

    const designerLines = blackboard
      .readLedgerLines()
      .filter((line) => line.node === PRODUCT_DESIGNER_AGENT_ID);
    expect(designerLines.length).toBeGreaterThan(0);
    expect(designerLines.every((line) => line.status === 'failed')).toBe(true);
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
});

describe('故障注入 2/3：空数据源', () => {
  it('review-scout 遇空 reviews：写入空 raw/reviews.jsonl 与 raw/clusters.json 并声明缺口', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm9-4-empty-scout-'));
    const clock = fakeClock();
    const blackboard = Blackboard.open(rootDir, 'task-1', TEST_LAYOUT, clock);
    blackboard.initState('task-1');
    const ledger = new Ledger(blackboard, clock, TEST_BUDGETS);

    let callIndex = 0;
    const provider: LlmProvider = {
      name: 'fake-empty-scout',
      async chat() {
        throw new Error('不应走 legacy chat');
      },
      async createHarnessRuntime() {
        return await createDeterministicHarnessRuntime({
          providerId: `fault-empty-scout-${randomUUID()}`,
          zeroCostModels: true,
          responder: ({ model }) => {
            callIndex += 1;
            if (callIndex === 1) {
              const call: ToolCall = {
                type: 'toolCall',
                id: 'empty-list',
                name: 'list_reviews',
                arguments: { category: '洗衣凝珠', limit: 20, offset: 0 },
              };
              return completionStream({
                role: 'assistant',
                content: [call],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
                stopReason: 'toolUse',
                timestamp: CLOCK_BASE,
              });
            }
            return '未查到任何评论，直接汇总。';
          },
        });
      },
    };

    const result = await runSubagent(
      createReviewScoutSubagentSpec({ toolset: { listReviews: () => ({ items: [], total: 0 }) } }),
      {
        task: '采集洗衣凝珠评论',
        parentRunId: 'sup-run-empty',
        parentToolCallId: 'del-empty',
        provider,
        blackboard,
        ledger,
        clock,
      },
    );

    expect(blackboard.readJsonl(REVIEW_SCOUT_AGENT_ID, REVIEWS_FILE)).toEqual([]);
    expect(blackboard.readJsonOf(REVIEW_SCOUT_AGENT_ID, CLUSTERS_FILE)).toEqual([]);
    expect(result.output).toContain('共 0 条有效评论');
    expect(result.output).toContain('本次采集未获得任何可用评论');
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('product-designer 遇空 raw/reviews.jsonl：产出带缺口与未验证标注的降级报告', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm9-4-empty-designer-'));
    const clock = fakeClock();
    const blackboard = Blackboard.open(rootDir, 'task-1', TEST_LAYOUT, clock);
    blackboard.initState('task-1');
    blackboard.writeJsonl(REVIEW_SCOUT_AGENT_ID, REVIEWS_FILE, []);
    const ledger = new Ledger(blackboard, clock, TEST_BUDGETS);

    const provider = createScriptedProvider((call) =>
      call === 1
        ? '上游评论为空，结束执行。'
        : '结束。',
    );
    const result = await runSubagent(createProductDesignerSubagentSpec(), {
      task: TOPIC,
      parentRunId: 'sup-run-empty-pd',
      parentToolCallId: 'del-empty-pd',
      provider,
      blackboard,
      ledger,
      clock,
    });

    expect(result.output).toContain('status=degraded');
    expect(result.output).toContain(UNVERIFIED_DATA_TAG);
    const finalReport = blackboard.readFile(PRODUCT_DESIGNER_AGENT_ID, FINAL_REPORT_FILE) ?? '';
    expect(finalReport).toContain('状态：degraded');
    expect(finalReport).toContain('不含任何有效评论数据');
    expect(finalReport).toContain(`模型未调用 ${SUBMIT_REPORT_TOOL_NAME}`);
    expect(finalReport).toContain('## 四、缺口清单');
    expect(finalReport).toContain(UNVERIFIED_DATA_TAG);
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

  it('review-scout 遇 list_reviews 挂起：10s 超时 → 重试 1 次 → 记 gap 并继续，产物仍落盘', async () => {
    vi.useFakeTimers();
    const clock = fakeClock();
    const blackboard = Blackboard.open(rootDir, 'task-1', TEST_LAYOUT, clock);
    blackboard.initState('task-1');
    const ledger = new Ledger(blackboard, clock, TEST_BUDGETS);

    const hangingToolset: ReviewScoutToolset = {
      // 永不 resolve：模拟 MCP server 挂死
      listReviews: () => new Promise<{ items: Review[]; total: number }>(() => {}),
    };

    let calls = 0;
    const provider: LlmProvider = {
      name: 'fake',
      async chat() {
        throw new Error('legacy chat path must not be called');
      },
      async createHarnessRuntime() {
        return await createDeterministicHarnessRuntime({
          providerId: `scout-fault-${randomUUID()}`,
          zeroCostModels: true,
          responder: () => {
            calls += 1;
            const message =
              calls === 1
                ? assistantMessage([
                    {
                      type: 'toolCall',
                      id: 'call-1',
                      name: 'list_reviews',
                      arguments: { category: '洗衣凝珠', limit: 20, offset: 0 },
                    },
                  ])
                : assistantMessage([{ type: 'text', text: '工具不可用，汇总已有数据。' }], 'stop');
            return completionStream(message);
          },
        });
      },
    };

    const runPromise = runSubagent(
      createReviewScoutSubagentSpec({ toolset: hangingToolset }),
      {
        task: TOPIC,
        parentRunId: 'sup-run-timeout',
        parentToolCallId: 'del-timeout',
        provider,
        blackboard,
        ledger,
        clock,
      },
    );

    // 超时 10s + 重试 1 次 = 20s（假时钟推进，不真等）
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await runPromise;

    expect(result.output).toContain('list_reviews');
    expect(result.output).toContain('不可用');
    expect(result.output).toContain('本次采集未获得任何可用评论');
    expect(blackboard.readFile(REVIEW_SCOUT_AGENT_ID, REVIEWS_FILE)).not.toBeNull();

    const toolLines = blackboard
      .readLedgerLines()
      .filter((line) => line.node === REVIEW_SCOUT_AGENT_ID && line.type === 'tool');
    expect(toolLines).toHaveLength(2);
    expect(toolLines.every((line) => line.status === 'failed')).toBe(true);
    expect(new Set(toolLines.map((line) => line.attemptId)).size).toBe(2);

    const journal = blackboard.readRequestJournalEntries();
    const toolAttemptIds = new Set(
      journal
        .filter((entry) => entry.state === 'reserved' && entry.node === REVIEW_SCOUT_AGENT_ID && entry.kind === 'tool')
        .map((entry) => entry.attemptId),
    );
    expect(toolAttemptIds.size).toBe(2);
    expect(
      journal.filter((entry) => entry.state === 'dispatching' && toolAttemptIds.has(entry.attemptId)),
    ).toHaveLength(2);
  });
});
