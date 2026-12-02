import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VIRTUAL_MODEL_STATE_ENTRY } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Blackboard } from '../../src/core/blackboard.js';
import { evaluateBudget } from '../../src/core/budget-guard.js';
import type { Budget } from '../../src/core/constants.js';
import {
  createDeterministicHarnessRuntime,
  type DeterministicStreamRequest,
  type VirtualRouteHookContext,
} from '../../src/core/harness/model-runtime.js';
import { runHarnessStructuredTurn } from '../../src/core/harness/structured-turn.js';
import { Ledger } from '../../src/core/ledger.js';
import type { TierConfig } from '../../src/core/llm-provider.js';
import type { PipelineLayout } from '../../src/core/pipeline.js';
import type { LlmProvider, ModelTier } from '../../src/core/types.js';
import { fakeClock } from '../helpers/clock.js';

const TEST_LAYOUT: PipelineLayout = {
  initialState: 'INIT',
  terminalStates: ['DONE', 'FAILED'],
  taskSubdirs: [],
  nodeWriteDir: { plan: '.' },
};

const DISTINCT_TIERS: Readonly<Record<ModelTier, TierConfig>> = {
  strong: { modelId: 'glm-5.3', reasoning: 'high' },
  cheap: { modelId: 'glm-5.3-flash', reasoning: 'low' },
};

const PlanStubSchema = z.object({
  goal: z.string().min(1),
  steps: z.number().int().min(1).max(10),
});

function createDummyProvider(name = 'virtual-test'): LlmProvider {
  return {
    name,
    async chat() {
      throw new Error('不应走 legacy chat 路径');
    },
  };
}

/** 预置一条已结算历史用量：走现行 attempt 三段式（reserve → dispatching → settle）。 */
async function seedLedgerUsage(ledger: Ledger, tokens: number, costCNY: number): Promise<void> {
  const reservation = await ledger.reserveAttempt({
    node: 'plan',
    runId: 'seed',
    requestId: 'seed',
    attemptId: 'seed',
    modelId: 'glm-5.3-flash',
    estimatedInputTokens: tokens,
    requestedMaxOutputTokens: 1,
    modelMaxOutputTokens: tokens,
    estimatedCostCNY: costCNY,
  });
  await ledger.markAttemptDispatching(reservation);
  await ledger.settleAttempt(reservation, { status: 'ok', actualUsage: { tokens, costCNY } });
}

describe('M7-1 VirtualModel 物理路由、异常安全、80% 降档保持与显式 Schema 纠错合约测试', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-1-virtual-model-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  const ampleBudget: Budget = {
    tokens: 40_000,
    toolCalls: 0,
    llmCalls: 10,
    wallclockMs: 60_000,
  };

  it('harness/strong 与 harness/cheap 正确路由至各自物理模型与 thinkingLevel', async () => {
    const clock = fakeClock();
    const captured: DeterministicStreamRequest[] = [];
    const binding = await createDeterministicHarnessRuntime({
      tierConfig: DISTINCT_TIERS,
      responder: (req) => {
        captured.push(req);
        return JSON.stringify({ goal: '路由验证', steps: 2 });
      },
    });

    const bb1 = Blackboard.open(rootDir, 'task-strong', TEST_LAYOUT, clock);
    bb1.initState('task-strong');
    const outStrong = await runHarnessStructuredTurn({
      node: 'plan',
      provider: createDummyProvider(),
      runtimeBinding: binding,
      blackboard: bb1,
      ledger: new Ledger(bb1, clock, { plan: ampleBudget }),
      clock,
      tier: 'strong',
      system: '测试强档路由',
      prompt: '执行拆解',
      schema: PlanStubSchema,
    });

    const bb2 = Blackboard.open(rootDir, 'task-cheap', TEST_LAYOUT, clock);
    bb2.initState('task-cheap');
    const outCheap = await runHarnessStructuredTurn({
      node: 'plan',
      provider: createDummyProvider(),
      runtimeBinding: binding,
      blackboard: bb2,
      ledger: new Ledger(bb2, clock, { plan: ampleBudget }),
      clock,
      tier: 'cheap',
      system: '测试轻档路由',
      prompt: '执行拆解',
      schema: PlanStubSchema,
    });

    expect(outStrong.status).toBe('ok');
    expect(outCheap.status).toBe('ok');
    expect(captured).toHaveLength(2);
    expect(captured[0]?.model.id).toBe('glm-5.3');
    expect(captured[0]?.options?.reasoning).toBe('high');
    expect(captured[1]?.model.id).toBe('glm-5.3-flash');
    expect(captured[1]?.options?.reasoning).toBe('low');
  });

  it('VirtualModel route() 抛错时：零底层流派发、零伪造 LLM 账单、返回 failed 信封', async () => {
    const clock = fakeClock();
    let responderCalls = 0;
    const binding = await createDeterministicHarnessRuntime({
      tierConfig: DISTINCT_TIERS,
      onRoute: () => {
        throw new Error('virtual router unavailable');
      },
      responder: () => {
        responderCalls += 1;
        return JSON.stringify({ goal: '不应触发', steps: 1 });
      },
    });

    const bb = Blackboard.open(rootDir, 'task-route-fail', TEST_LAYOUT, clock);
    bb.initState('task-route-fail');
    const ledger = new Ledger(bb, clock, { plan: ampleBudget });

    const output = await runHarnessStructuredTurn({
      node: 'plan',
      provider: createDummyProvider(),
      runtimeBinding: binding,
      blackboard: bb,
      ledger,
      clock,
      tier: 'strong',
      system: '路由异常测试',
      prompt: '执行拆解',
      schema: PlanStubSchema,
      retrySettings: { enabled: false },
    });

    expect(output.status).toBe('failed');
    expect(responderCalls).toBe(0);
    expect(bb.readLedgerLines()).toHaveLength(0);
    expect(bb.readRequestJournalEntries()).toHaveLength(0);
  });

  it('schema-invalid 显式纠错序列：默认 cheap -> cheap -> strong（且不伪造 retry 原因给 VirtualModel）', async () => {
    const clock = fakeClock();
    const routeHistory: VirtualRouteHookContext[] = [];
    const captured: DeterministicStreamRequest[] = [];

    const binding = await createDeterministicHarnessRuntime({
      tierConfig: DISTINCT_TIERS,
      onRoute: (ctx) => {
        routeHistory.push(ctx);
      },
      responder: (req) => {
        captured.push(req);
        if (req.callIndex < 3) {
          return JSON.stringify({ goal: '', steps: 99 }); // 违反 schema
        }
        return JSON.stringify({ goal: '第三次升档修正成功', steps: 4 });
      },
    });

    const bb = Blackboard.open(rootDir, 'task-escalate', TEST_LAYOUT, clock);
    bb.initState('task-escalate');
    const ledger = new Ledger(bb, clock, { plan: ampleBudget });

    const output = await runHarnessStructuredTurn({
      node: 'plan',
      provider: createDummyProvider(),
      runtimeBinding: binding,
      blackboard: bb,
      ledger,
      clock,
      tier: 'cheap',
      system: '测试纠错升档',
      prompt: '生成结构化结果',
      schema: PlanStubSchema,
    });

    expect(output.status).toBe('ok');
    expect(output.data).toEqual({ goal: '第三次升档修正成功', steps: 4 });
    expect(captured.map((c) => c.model.id)).toEqual([
      'glm-5.3-flash',
      'glm-5.3-flash',
      'glm-5.3',
    ]);
    expect(captured.map((c) => c.tier)).toEqual(['cheap', 'cheap', 'strong']);
    // 显式纠错均是正常 user 轮，绝不伪造 reason === 'retry' 或 failed 响应给 VirtualModel
    expect(routeHistory.every((r) => r.request.reason !== 'retry')).toBe(true);
    expect(routeHistory.every((r) => r.request.failed === undefined)).toBe(true);
  });

  it('80% 预算水位降档与状态保持：降为 cheap 后写会话状态，且第 3 次纠错禁止升回 strong', async () => {
    const clock = fakeClock();
    const bb = Blackboard.open(rootDir, 'task-budget-lock', TEST_LAYOUT, clock);
    bb.initState('task-budget-lock');

    // 先写入一条历史已用 8,200 / 10,000（82% >= 80% warning）的账本记录
    const planBudget: Budget = {
      tokens: 10_000,
      toolCalls: 0,
      llmCalls: 10,
      wallclockMs: 60_000,
    };
    const ledger = new Ledger(bb, clock, { plan: planBudget });
    await seedLedgerUsage(ledger, 8_200, 0.01);

    const captured: DeterministicStreamRequest[] = [];
    let warningTriggered = true;
    const binding = await createDeterministicHarnessRuntime({
      tierConfig: DISTINCT_TIERS,
      isBudgetWarning: () => warningTriggered,
      responder: (req) => {
        captured.push(req);
        // 即使第 1 次后外部标志改回 false，session router state 与 degradedByBudget 也必须锁死 cheap
        warningTriggered = false;
        if (req.callIndex < 3) {
          return JSON.stringify({ goal: '', steps: 0 });
        }
        return JSON.stringify({ goal: '预算降档锁定成功', steps: 3 });
      },
    });

    const output = await runHarnessStructuredTurn({
      node: 'plan',
      provider: createDummyProvider(),
      runtimeBinding: binding,
      blackboard: bb,
      ledger,
      clock,
      tier: 'strong',
      runId: 'run-locked',
      requestedMaxOutputTokens: 200,
      system: '测试预算降档锁死',
      prompt: '生成降档结果',
      schema: PlanStubSchema,
    });

    expect(output.status).toBe('degraded');
    expect(output.data).toEqual({ goal: '预算降档锁定成功', steps: 3 });
    expect(output.gaps?.some((g) => g.includes('模型降档'))).toBe(true);

    // 三次尝试全部保持 cheap（glm-5.3-flash / low），第 3 次绝不升回 strong（glm-5.3）
    expect(captured.map((c) => c.model.id)).toEqual([
      'glm-5.3-flash',
      'glm-5.3-flash',
      'glm-5.3-flash',
    ]);
    expect(captured.map((c) => c.tier)).toEqual(['cheap', 'cheap', 'cheap']);

    // 会话文件内落盘了 VirtualModel 降档锁定状态条目
    const { sessionFile } = bb.sessionFileFor('plan', 1, 'run-locked');
    const sessionContent = fs.readFileSync(sessionFile, 'utf8');
    expect(sessionContent).toContain(VIRTUAL_MODEL_STATE_ENTRY);
    expect(sessionContent).toContain('"lockedCheap":true');
  });

  it('瞬态重试路由分测：reason === retry 且 failed.model.id === glm-5.3，跨过 80% 水位自动降档至 cheap 并持久化 lockedCheap', async () => {
    const clock = fakeClock();
    const bb = Blackboard.open(rootDir, 'task-retry-downgrade', TEST_LAYOUT, clock);
    bb.initState('task-retry-downgrade');

    const planBudget: Budget = {
      tokens: 10_000,
      toolCalls: 0,
      llmCalls: 10,
      wallclockMs: 60_000,
    };
    const ledger = new Ledger(bb, clock, { plan: planBudget });
    await seedLedgerUsage(ledger, 4_000, 0.01);

    const routeHistory: VirtualRouteHookContext[] = [];
    const captured: DeterministicStreamRequest[] = [];
    const binding = await createDeterministicHarnessRuntime({
      tierConfig: DISTINCT_TIERS,
      isBudgetWarning: () => evaluateBudget(ledger.usedOf('plan'), ledger.limitOf('plan')).level === 'warning',
      onRoute: (ctx) => {
        routeHistory.push(ctx);
      },
      responder: (req) => {
        captured.push(req);
        if (req.callIndex === 1) {
          return new Error('503 Service Unavailable');
        }
        return JSON.stringify({ goal: '重试跨阈值降档成功', steps: 2 });
      },
    });

    const output = await runHarnessStructuredTurn({
      node: 'plan',
      provider: createDummyProvider(),
      runtimeBinding: binding,
      blackboard: bb,
      ledger,
      clock,
      tier: 'strong',
      runId: 'run-retry-downgrade',
      requestedMaxOutputTokens: 4_000,
      system: '测试瞬态重试路由降档',
      prompt: '生成结构化计划',
      schema: PlanStubSchema,
    });

    expect(output.status).toBe('ok');
    expect(output.data).toEqual({ goal: '重试跨阈值降档成功', steps: 2 });
    expect(captured.map((c) => c.model.id)).toEqual(['glm-5.3', 'glm-5.3-flash']);
    expect(captured.map((c) => c.tier)).toEqual(['strong', 'cheap']);

    const retryRoute = routeHistory.find((r) => r.request.reason === 'retry');
    expect(retryRoute).toBeDefined();
    expect(retryRoute?.request.failed?.model.id).toBe('glm-5.3');
    expect(retryRoute?.effectiveTier).toBe('cheap');
    expect(retryRoute?.targetModel.id).toBe('glm-5.3-flash');

    const { sessionFile } = bb.sessionFileFor('plan', 1, 'run-retry-downgrade');
    const sessionContent = fs.readFileSync(sessionFile, 'utf8');
    expect(sessionContent).toContain(VIRTUAL_MODEL_STATE_ENTRY);
    expect(sessionContent).toContain('"lockedCheap":true');
  });
});
