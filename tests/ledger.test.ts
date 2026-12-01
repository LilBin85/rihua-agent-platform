import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Blackboard } from '../src/core/blackboard.js';
import { GLOBAL_BUDGET, MINUTE_MS, TASK_LOCK_FILE } from '../src/core/constants.js';
import type { NodeBudgets, PipelineLayout } from '../src/core/pipeline.js';
import {
  TaskLockError,
  acquireTaskLockSync,
} from '../src/core/harness/task-lock.js';
import {
  BudgetExceededError,
  Ledger,
  RequestJournalTransitionError,
  projectTaskAccounting,
  recoverRequestJournal,
} from '../src/core/ledger.js';
import { fakeClock } from './helpers/clock.js';

const TEST_LAYOUT: PipelineLayout = {
  taskSubdirs: ['raw', 'sessions'],
  nodeWriteDir: { plan: '.', scout: 'raw' },
  initialState: 'INIT',
  terminalStates: ['DONE', 'FAILED'],
};

const NODE_BUDGETS = {
  plan: { tokens: 60_000, toolCalls: 1, llmCalls: 3, wallclockMs: 2 * MINUTE_MS },
  scout: { tokens: 300_000, toolCalls: 50, llmCalls: 20, wallclockMs: 6 * MINUTE_MS },
} satisfies NodeBudgets;

/** 几乎不可能存在的 pid：用来模拟「已崩溃的进程」，而不真的结束当前进程。 */
const DEAD_PID = 0x7ffffff;

describe('ledger 预扣式核算（R-BUD-03）', () => {
  let rootDir: string;
  let blackboard: Blackboard;
  let ledger: Ledger;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-ledger-'));
    blackboard = Blackboard.open(rootDir, 'task-1', TEST_LAYOUT, fakeClock());
    ledger = new Ledger(blackboard, fakeClock(), NODE_BUDGETS);
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('提交后账本多一行，且用量计入预算', () => {
    const reservation = ledger.reserve({
      node: 'scout',
      type: 'tool',
      name: 'save_batch',
      tokens: 1_000,
      costCNY: 0.5,
    });
    ledger.commit(reservation);

    const lines = blackboard.readLedgerLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]?.status).toBe('ok');
    expect(lines[0]?.tokens).toBe(1_000);
    expect(ledger.usageOf('scout', 0)).toEqual({
      tokens: 1_000,
      toolCalls: 1,
      costCNY: 0.5,
      wallclockMs: 0,
    });
  });

  it('超预算时 reserve 直接抛错，不产生调用', () => {
    expect(() =>
      ledger.reserve({
        node: 'plan',
        type: 'llm',
        name: 'plan.complete',
        tokens: 500_000, // plan 档 tokens 上限 100k
        costCNY: 0,
      }),
    ).toThrow(BudgetExceededError);
    expect(blackboard.readLedgerLines()).toHaveLength(0);
  });

  it('失败回滚：预算恢复，账本仍留一行 status=failed 作为审计', () => {
    const reservation = ledger.reserve({
      node: 'scout',
      type: 'tool',
      name: 'save_batch',
      tokens: 2_000,
      costCNY: 1,
    });
    ledger.rollback(reservation);

    const lines = blackboard.readLedgerLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]?.status).toBe('failed');
    // 回滚后不占预算：同样的预扣可以再次通过
    expect(ledger.usageOf('scout', 0)).toEqual({
      tokens: 0,
      toolCalls: 0,
      costCNY: 0,
      wallclockMs: 0,
    });
    expect(() =>
      ledger.reserve({
        node: 'scout',
        type: 'tool',
        name: 'save_batch',
        tokens: 2_000,
        costCNY: 1,
      }),
    ).not.toThrow();
  });

  it('计数器由既有 ledger.jsonl 派生（续跑不丢账）', () => {
    const reservation = ledger.reserve({
      node: 'scout',
      type: 'llm',
      name: 'scout.turn',
      tokens: 3_000,
      costCNY: 2,
    });
    ledger.commit(reservation);

    const reopened = new Ledger(blackboard, fakeClock(), NODE_BUDGETS);
    expect(reopened.usageOf('scout', 0).tokens).toBe(3_000);
  });

  it('commit 的 actual 携带 inputTokens/outputTokens 时落进账本行', () => {
    const reservation = ledger.reserve({
      node: 'scout',
      type: 'llm',
      name: 'scout.turn',
      tokens: 0,
      costCNY: 0,
    });
    ledger.commit(reservation, {
      tokens: 1_000,
      costCNY: 0.5,
      cacheRead: 120,
      inputTokens: 680,
      outputTokens: 200,
    });

    const lines = blackboard.readLedgerLines();
    expect(lines[0]?.inputTokens).toBe(680);
    expect(lines[0]?.outputTokens).toBe(200);
    expect(lines[0]?.cacheRead).toBe(120);
    expect(lines[0]?.tokens).toBe(1_000);
  });

  it('commit 不带 inputTokens/outputTokens 时不写这两个键（tool 调用账本形态不变）', () => {
    const reservation = ledger.reserve({
      node: 'scout',
      type: 'tool',
      name: 'list_reviews',
      tokens: 0,
      costCNY: 0,
    });
    ledger.commit(reservation);

    const lines = blackboard.readLedgerLines();
    expect(lines[0]).not.toHaveProperty('inputTokens');
    expect(lines[0]).not.toHaveProperty('outputTokens');
  });
});

describe('M7-1 请求预扣日志、四态流转、三点崩溃恢复与分栏投影', () => {
  let rootDir: string;
  let blackboard: Blackboard;
  let ledger: Ledger;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-ledger-m7-'));
    blackboard = Blackboard.open(rootDir, 'task-m7', TEST_LAYOUT, fakeClock());
    blackboard.initState('task-m7', { pipeline: 'rihua' });
    ledger = new Ledger(blackboard, fakeClock(), NODE_BUDGETS);
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('正常流转：reserved -> dispatching -> settled，幂等结算不双写账本', async () => {
    const res = await ledger.reserveAttempt({
      node: 'plan',
      runId: 'run-1',
      requestId: 'req-1',
      attemptId: 'att-1',
      modelId: 'glm-5.3-flash',
      estimatedInputTokens: 1_000,
      requestedMaxOutputTokens: 2_000,
      modelMaxOutputTokens: 8_000,
      estimatedCostCNY: 0.0064,
    });

    expect(res.maxOutputTokens).toBe(2_000);
    expect(res.budgetTokens).toBe(3_000);
    // 在途 reserved 期间即占用预算水位
    expect(ledger.usedOf('plan')).toEqual({ tokens: 3_000, toolCalls: 0, llmCalls: 1 });

    await ledger.markAttemptDispatching(res);
    const line1 = await ledger.settleAttempt(res, {
      status: 'ok',
      actualUsage: {
        tokens: 1_250,
        costCNY: 0.0015,
        inputTokens: 950,
        outputTokens: 300,
        cacheRead: 100,
      },
    });
    // 重复结算同一 attemptId 必须幂等
    const line2 = await ledger.settleAttempt(res, {
      status: 'ok',
      actualUsage: { tokens: 9_999, costCNY: 9.9 },
    });

    expect(line2).toEqual(line1);
    expect(blackboard.readLedgerLines()).toHaveLength(1);
    expect(blackboard.readRequestJournalEntries().map((e) => e.state)).toEqual([
      'reserved',
      'dispatching',
      'settled',
    ]);
    // 结算后按真实 tokens 计预算占用，不残留保守预扣
    expect(ledger.usedOf('plan')).toEqual({ tokens: 1_250, toolCalls: 0, llmCalls: 1 });
    expect(ledger.usageOf('plan', 15)).toEqual({
      tokens: 1_250,
      toolCalls: 0,
      costCNY: 0.0015,
      wallclockMs: 15,
    });
  });

  it('未进入 dispatching 可释放预扣；进入 dispatching 后严禁转为 released', async () => {
    const r1 = await ledger.reserveAttempt({
      node: 'plan',
      runId: 'run-1',
      requestId: 'req-1',
      attemptId: 'att-release-ok',
      modelId: 'glm-5.3-flash',
      estimatedInputTokens: 500,
      requestedMaxOutputTokens: 500,
      modelMaxOutputTokens: 4_000,
      estimatedCostCNY: 0.002,
    });
    await ledger.releaseAttempt(r1, 'cancelled before stream');
    expect(ledger.usedOf('plan')).toEqual({ tokens: 0, toolCalls: 0, llmCalls: 0 });
    expect(blackboard.readLedgerLines()).toHaveLength(0);

    const r2 = await ledger.reserveAttempt({
      node: 'plan',
      runId: 'run-1',
      requestId: 'req-2',
      attemptId: 'att-dispatched',
      modelId: 'glm-5.3-flash',
      estimatedInputTokens: 500,
      requestedMaxOutputTokens: 500,
      modelMaxOutputTokens: 4_000,
      estimatedCostCNY: 0.002,
    });
    await ledger.markAttemptDispatching(r2);

    await expect(ledger.releaseAttempt(r2, 'illegal release')).rejects.toThrow(
      RequestJournalTransitionError,
    );
  });

  it('三点崩溃恢复：A(reserved后释放) / B(dispatching后保守结算) / C(已写账本仅补settled)', async () => {
    // M7-12：在途预扣只回收「同机 + 进程确证已退出」的，所以用已死 pid 模拟崩溃进程。
    const crashLedger = new Ledger(blackboard, fakeClock(), NODE_BUDGETS, { pid: DEAD_PID });

    // 崩溃点 A：仅 reserved
    await crashLedger.reserveAttempt({
      node: 'plan',
      runId: 'run-a',
      requestId: 'req-a',
      attemptId: 'att-crash-a',
      modelId: 'glm-5.3-flash',
      estimatedInputTokens: 400,
      requestedMaxOutputTokens: 600,
      modelMaxOutputTokens: 4_000,
      estimatedCostCNY: 0.002,
    });

    // 崩溃点 B：已 dispatching，未写 ledger
    const resB = await crashLedger.reserveAttempt({
      node: 'plan',
      runId: 'run-b',
      requestId: 'req-b',
      attemptId: 'att-crash-b',
      modelId: 'glm-5.3-flash',
      estimatedInputTokens: 1_000,
      requestedMaxOutputTokens: 1_500,
      modelMaxOutputTokens: 4_000,
      estimatedCostCNY: 0.005,
    });
    await crashLedger.markAttemptDispatching(resB);

    // 崩溃点 C：已写 ledger，但短锁 3b 写 settled 前中断
    const resC = await crashLedger.reserveAttempt({
      node: 'plan',
      runId: 'run-c',
      requestId: 'req-c',
      attemptId: 'att-crash-c',
      modelId: 'glm-5.3-flash',
      estimatedInputTokens: 800,
      requestedMaxOutputTokens: 1_200,
      modelMaxOutputTokens: 4_000,
      estimatedCostCNY: 0.004,
    });
    await crashLedger.markAttemptDispatching(resC);
    await expect(
      crashLedger.settleAttempt(resC, {
        status: 'ok',
        actualUsage: { tokens: 900, costCNY: 0.0012 },
        afterLedgerAppend: () => {
          throw new Error('simulated process crash before settled marker');
        },
      }),
    ).rejects.toThrow('simulated process crash before settled marker');

    // 模拟重启恢复
    const summary = recoverRequestJournal(blackboard, fakeClock());
    expect(summary).toEqual({
      releasedAttemptIds: ['att-crash-a'],
      recoveredFailedAttemptIds: ['att-crash-b'],
      completedSettledAttemptIds: ['att-crash-c'],
    });

    // 二次重启恢复必须完全幂等（无任何新增动作、不双计）
    const reopened = new Ledger(blackboard, fakeClock(), NODE_BUDGETS);
    expect(recoverRequestJournal(blackboard, fakeClock())).toEqual({
      releasedAttemptIds: [],
      recoveredFailedAttemptIds: [],
      completedSettledAttemptIds: [],
    });

    const lines = blackboard.readLedgerLines();
    expect(lines).toHaveLength(2); // B 的保守恢复行 + C 的原账本行（未重复写！）
    // 预算占用 = B 的保守预扣 (2500) + C 的实际用量 (900) = 3400，调用数 = 2（A 已释放不计）
    expect(reopened.usedOf('plan')).toEqual({ tokens: 3_400, toolCalls: 0, llmCalls: 2 });
    // 实际用量信封只计 C 的已知真实值 (900 / 0.0012)，B 的估算不混入实际 tokens/costCNY
    expect(reopened.usageOf('plan', 0)).toEqual({
      tokens: 900,
      toolCalls: 0,
      costCNY: 0.0012,
      wallclockMs: 0,
    });
    const proj = reopened.accountingProjection().perNode.get('plan');
    expect(proj?.estimatedCostCNY).toBeCloseTo(0.005);
    expect(proj?.usageEstimatedCalls).toBe(1);
  });

  it('同机存活的在途 LLM 预扣不被第二个 Ledger 回收', async () => {
    // M7-12 回归：以前只有工具预扣带 owner，LLM 预扣会被任何第二个 Ledger 误当崩溃残留回收，
    // 原调用随后 settle 就抛 RequestJournalTransitionError（或预算少计）。
    const live = new Ledger(blackboard, fakeClock(), NODE_BUDGETS);
    const reservation = await live.reserveAttempt({
      node: 'plan',
      runId: 'run-live',
      requestId: 'req-live',
      attemptId: 'att-live',
      modelId: 'glm-5.3-flash',
      estimatedInputTokens: 400,
      requestedMaxOutputTokens: 600,
      modelMaxOutputTokens: 4_000,
      estimatedCostCNY: 0.002,
    });

    // 第二个 Ledger 构造会跑一次崩溃恢复：在途预扣必须原样保留
    new Ledger(blackboard, fakeClock(), NODE_BUDGETS);
    expect(blackboard.readRequestJournalEntries().map((entry) => entry.state)).toEqual(['reserved']);

    await live.markAttemptDispatching(reservation);
    await live.settleAttempt(reservation, {
      status: 'ok',
      actualUsage: { tokens: 900, costCNY: 0.0012 },
    });
    expect(blackboard.readRequestJournalEntries().map((entry) => entry.state)).toEqual([
      'reserved',
      'dispatching',
      'settled',
    ]);
    expect(blackboard.readLedgerLines()).toHaveLength(1);
    // 结算发生在第二个 Ledger 构造之后：投影按落盘重算，不能停留在预扣值（1000）。
    expect(new Ledger(blackboard, fakeClock(), NODE_BUDGETS).usedOf('plan')).toEqual({
      tokens: 900,
      toolCalls: 0,
      llmCalls: 1,
    });
  });

  it('同机已退出进程的 LLM 预扣被回收为保守失败行', async () => {
    // 已派发（dispatching）后进程死亡：重启只能按保守预扣补一条 failed 账本行。
    const crashed = new Ledger(blackboard, fakeClock(), NODE_BUDGETS);
    const reservation = await crashed.reserveAttempt({
      node: 'plan',
      runId: 'run-dead',
      requestId: 'req-dead',
      attemptId: 'att-dead',
      modelId: 'glm-5.3-flash',
      estimatedInputTokens: 400,
      requestedMaxOutputTokens: 600,
      modelMaxOutputTokens: 4_000,
      estimatedCostCNY: 0.002,
    });
    await crashed.markAttemptDispatching(reservation);

    // 用 isProcessAlive 注入"持锁进程已退出"，跨平台可复现（不赌某个 pid 一定不存在）。
    const restarted = new Ledger(blackboard, fakeClock(), NODE_BUDGETS, {
      isProcessAlive: () => 'dead',
    });
    const lines = blackboard.readLedgerLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ status: 'failed', usageEstimated: true });
    expect(restarted.usedOf('plan').tokens).toBe(lines[0]?.budgetTokens);
  });

  it('实际耗用超出预扣时标记 overrun 并阻断该节点后续新调用', async () => {
    const res = await ledger.reserveAttempt({
      node: 'plan',
      runId: 'run-1',
      requestId: 'req-1',
      attemptId: 'att-overrun',
      modelId: 'glm-5.3-flash',
      estimatedInputTokens: 500,
      requestedMaxOutputTokens: 500,
      modelMaxOutputTokens: 4_000,
      estimatedCostCNY: 0.002,
    });
    await ledger.markAttemptDispatching(res);
    const settled = await ledger.settleAttempt(res, {
      status: 'ok',
      actualUsage: { tokens: 1_500, costCNY: 0.003 },
    });

    expect(settled.overrun).toBe(true);
    expect(ledger.hasNodeOverrun('plan')).toBe(true);
    expect(ledger.isExhausted('plan')).toBe(true);

    await expect(
      ledger.reserveAttempt({
        node: 'plan',
        runId: 'run-1',
        requestId: 'req-2',
        attemptId: 'att-blocked',
        modelId: 'glm-5.3-flash',
        estimatedInputTokens: 100,
        requestedMaxOutputTokens: 100,
        modelMaxOutputTokens: 4_000,
      }),
    ).rejects.toThrow(BudgetExceededError);
  });

  it('并发争抢最后一个额度：短锁串行化后仅放行 1 个请求', async () => {
    ledger.updateBudgets({
      ...NODE_BUDGETS,
      plan: { tokens: 1_500, toolCalls: 1, llmCalls: 3, wallclockMs: 60_000 },
    });

    const Outcomes = await Promise.allSettled([
      ledger.reserveAttempt({
        node: 'plan',
        runId: 'run-1',
        requestId: 'req-c1',
        attemptId: 'att-c1',
        modelId: 'glm-5.3-flash',
        estimatedInputTokens: 500,
        requestedMaxOutputTokens: 500,
        modelMaxOutputTokens: 1_000,
      }),
      ledger.reserveAttempt({
        node: 'plan',
        runId: 'run-1',
        requestId: 'req-c2',
        attemptId: 'att-c2',
        modelId: 'glm-5.3-flash',
        estimatedInputTokens: 500,
        requestedMaxOutputTokens: 500,
        modelMaxOutputTokens: 1_000,
      }),
    ]);

    const fulfilled = Outcomes.filter((item) => item.status === 'fulfilled');
    const rejected = Outcomes.filter((item) => item.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(BudgetExceededError);
    expect(blackboard.readRequestJournalEntries()).toHaveLength(1);
  });

  it('任务短锁边界：仅已退出同机进程可回收过期锁，跨机/损坏/未知状态一律 fail closed', () => {
    const lockPath = path.join(blackboard.taskDir, TASK_LOCK_FILE);

    // 1. 已退出进程（dead）可自动清理并获取新锁
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999999, hostname: os.hostname(), createdAtMs: 1, token: 'dead-tok' }),
      'utf8',
    );
    const acquired = acquireTaskLockSync(blackboard.taskDir, {
      isProcessAlive: () => 'dead',
      timeoutMs: 100,
    });
    acquired.release();
    expect(fs.existsSync(lockPath)).toBe(false);

    // 2. 跨主机锁 fail closed
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 1234, hostname: 'other-host', createdAtMs: 1, token: 'foreign' }),
      'utf8',
    );
    expect(() =>
      acquireTaskLockSync(blackboard.taskDir, { hostname: 'local-host', timeoutMs: 50 }),
    ).toThrowError(TaskLockError);
    fs.unlinkSync(lockPath);

    // 3. 持有进程状态未知（unknown）fail closed
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 1234, hostname: os.hostname(), createdAtMs: 1, token: 'unk' }),
      'utf8',
    );
    expect(() =>
      acquireTaskLockSync(blackboard.taskDir, {
        isProcessAlive: () => 'unknown',
        timeoutMs: 50,
      }),
    ).toThrowError(TaskLockError);
    fs.unlinkSync(lockPath);

    // 4. 超过写入宽限期仍损坏的锁文件 fail closed
    fs.writeFileSync(lockPath, '{corrupted', 'utf8');
    const futureNow = Date.now() + 10_000;
    expect(() =>
      acquireTaskLockSync(blackboard.taskDir, {
        now: () => futureNow,
        writeGraceMs: 50,
        timeoutMs: 50,
      }),
    ).toThrowError(TaskLockError);
    fs.unlinkSync(lockPath);
  });

  it.each(['node', 'global'] as const)('并发争抢最后一个工具额度（%s）', async (scope) => {
    const toolCalls = scope === 'node' ? 1 : GLOBAL_BUDGET.toolCalls + 1;
    const budgets = { ...NODE_BUDGETS, scout: { tokens: 0, llmCalls: 0, toolCalls, wallclockMs: 100 } };
    if (scope === 'global') {
      for (let i = 1; i < GLOBAL_BUDGET.toolCalls; i += 1) {
        blackboard.appendLedgerLine({
          ts: new Date(0).toISOString(), node: 'other', type: 'tool', name: 'lookup',
          tokens: 0, costCNY: 0, latencyMs: 0, status: 'ok',
        });
      }
    }
    ledger.updateBudgets(budgets);
    const peer = new Ledger(blackboard, fakeClock(), budgets);
    const input = { node: 'scout', runId: 'run', name: 'lookup' };
    const results = await Promise.allSettled([
      ledger.reserveToolAttempt({ ...input, toolCallId: 'one' }),
      peer.reserveToolAttempt({ ...input, toolCallId: 'two' }),
    ]);
    const admitted = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(admitted).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(BudgetExceededError);
    expect(rejected[0]?.reason).toMatchObject({ dimension: 'toolCalls', limit: scope === 'node' ? 1 : GLOBAL_BUDGET.toolCalls });
    const reservation = admitted[0]!.value;
    expect(reservation).not.toHaveProperty('modelId');
    expect(blackboard.readRequestJournalEntries()).toEqual([
      expect.objectContaining({ state: 'reserved', kind: 'tool' }),
    ]);

    const reopened = new Ledger(blackboard, fakeClock(), budgets);
    expect(reopened.usedOf('scout')).toEqual({ tokens: 0, toolCalls: 1, llmCalls: 0 });
    await expect(reopened.reserveToolAttempt({ ...input, toolCallId: 'three' })).rejects.toThrow(BudgetExceededError);
    await ledger.markAttemptDispatching(reservation);
    expect(new Ledger(blackboard, fakeClock(), budgets).accountingProjection().perNode.get('scout')?.toolCalls).toBe(1);
    const line = await ledger.settleAttempt(reservation, { status: 'failed' });
    expect(line).toMatchObject({ type: 'tool', name: 'lookup', tokens: 0, costCNY: 0, status: 'failed', toolDispatch: 'dispatched' });
    expect(line).not.toHaveProperty('budgetTokens');
    await expect(ledger.settleAttempt(reservation, { status: 'ok' })).resolves.toEqual(line);
    expect(ledger.usedOf('scout')).toEqual({ tokens: 0, toolCalls: 1, llmCalls: 0 });
  });

  it('工具恢复：未派发释放，已派发结果未知，已落账只补 settled', async () => {
    const input = { node: 'scout', name: 'lookup' };
    const unstarted = await ledger.reserveToolAttempt({ ...input, runId: 'a:b', toolCallId: 'c' });
    const unknown = await ledger.reserveToolAttempt({ ...input, runId: 'a', toolCallId: 'b:c' });
    const recorded = await ledger.reserveToolAttempt({ ...input, runId: 'a', toolCallId: 'c' });
    expect(new Set([unstarted.attemptId, unknown.attemptId, recorded.attemptId]).size).toBe(3);
    await expect(ledger.reserveToolAttempt({ ...input, runId: 'a', toolCallId: 'c' })).rejects.toThrow(RequestJournalTransitionError);
    await expect(ledger.reserveToolAttempt({ ...input, runId: 'a', toolCallId: 'late', deadlineMs: -1 })).rejects.toMatchObject({ dimension: 'wallclockMs' });
    await ledger.markAttemptDispatching(unknown);
    await ledger.markAttemptDispatching(recorded);
    await expect(ledger.releaseAttempt(unknown, 'too late')).rejects.toThrow(RequestJournalTransitionError);
    await expect(ledger.settleAttempt(recorded, {
      status: 'ok', afterLedgerAppend: () => { throw new Error('simulated crash'); },
    })).rejects.toThrow('simulated crash');

    const crashedOwner = { isProcessAlive: (): 'dead' => 'dead' };
    expect(recoverRequestJournal(blackboard, fakeClock(), crashedOwner)).toEqual({
      releasedAttemptIds: [unstarted.attemptId],
      recoveredFailedAttemptIds: [unknown.attemptId],
      completedSettledAttemptIds: [recorded.attemptId],
    });
    const reopened = new Ledger(blackboard, fakeClock(), NODE_BUDGETS, crashedOwner);
    const lines = blackboard.readLedgerLines();
    expect(lines).toHaveLength(2);
    expect(lines.find((line) => line.attemptId === unknown.attemptId)).toMatchObject({
      type: 'tool', name: 'lookup', status: 'failed', toolDispatch: 'unknown', tokens: 0, costCNY: 0,
    });
    expect(reopened.usedOf('scout')).toEqual({ tokens: 0, toolCalls: 2, llmCalls: 0 });
    expect(reopened.accountingProjection().global.usageEstimatedCalls).toBe(0);
    const next = await reopened.reserveToolAttempt({ ...input, runId: 'next', toolCallId: 'c' });
    await reopened.releaseAttempt(next, 'aborted before dispatch');
    expect(reopened.usedOf('scout').toolCalls).toBe(2);
  });

  it('projectTaskAccounting：历史无 budgetTokens 的 failed 行计 0，新格式 failed 行按保守预扣计入', () => {
    const proj = projectTaskAccounting([
      {
        ts: new Date(0).toISOString(),
        node: 'plan',
        type: 'llm',
        name: 'legacy.failed',
        tokens: 0,
        costCNY: 0,
        latencyMs: 5,
        status: 'failed',
      },
      {
        ts: new Date(0).toISOString(),
        node: 'plan',
        type: 'llm',
        name: 'm7.failed',
        tokens: 0,
        costCNY: 0,
        latencyMs: 10,
        status: 'failed',
        attemptId: 'att-f1',
        budgetTokens: 2_000,
        usageEstimated: true,
        estimatedCostCNY: 0.004,
      },
    ]);

    const plan = proj.perNode.get('plan');
    expect(plan?.tokens).toBe(0);
    expect(plan?.costCNY).toBe(0);
    expect(plan?.budgetTokens).toBe(2_000);
    expect(plan?.budgetLlmCalls).toBe(1);
    expect(plan?.llmCalls).toBe(2);
    expect(plan?.estimatedCostCNY).toBeCloseTo(0.004);
    expect(plan?.usageEstimatedCalls).toBe(1);
  });
});
