import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createAssistantMessageEventStream,
  normalizeContext,
  type AssistantMessage,
  type Model,
} from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Blackboard, type Clock } from '../../src/core/blackboard.js';
import { TASK_LOCK_FILE, type Budget } from '../../src/core/constants.js';
import { createTextCompletionStream } from '../../src/core/harness/model-runtime.js';
import {
  wrapAgentStreamWithBudget,
  type RequestBudgetAttemptRecord,
} from '../../src/core/harness/request-budget.js';
import {
  TaskLockError,
  acquireTaskLockSync,
} from '../../src/core/harness/task-lock.js';
import {
  Ledger,
  RequestJournalTransitionError,
  buildAttemptJournalMap,
  recoverRequestJournal,
} from '../../src/core/ledger.js';
import { CNY_PRICE_PER_MILLION_TOKENS, calculateCnyCost } from '../../src/core/llm-provider.js';
import type { PipelineLayout } from '../../src/core/pipeline.js';
import { fakeClock } from '../helpers/clock.js';

/** 几乎不可能存在的 pid：用来模拟「已崩溃的进程」（M7-12 起在途预扣只回收同机已退出进程的）。 */
const DEAD_PID = 0x7ffffff;

const TEST_LAYOUT: PipelineLayout = {
  initialState: 'INIT',
  terminalStates: ['DONE', 'FAILED'],
  taskSubdirs: [],
  nodeWriteDir: { plan: '.' },
};

function createTestModel(overrides: Partial<Model<'openai-completions'>> = {}): Model<'openai-completions'> {
  const price = CNY_PRICE_PER_MILLION_TOKENS['glm-5.3-flash'];
  return {
    id: 'glm-5.3-flash',
    name: 'glm-5.3-flash',
    api: 'openai-completions',
    provider: 'zhipu',
    baseUrl: 'http://127.0.0.1:0/v4',
    reasoning: true,
    input: ['text'],
    cost: {
      input: price.input,
      output: price.output,
      cacheRead: price.cacheRead,
      cacheWrite: price.cacheWrite,
    },
    contextWindow: 128_000,
    maxTokens: 2_000,
    ...overrides,
  };
}

function makeContext(promptText = '请拆解结构化计划') {
  return normalizeContext({
    systemPrompt: '你是规划节点。',
    messages: [{ role: 'user', content: promptText, timestamp: 1_000 }],
  });
}

describe('M7-1 Request Budget 包装器、跨进程短锁与三点崩溃恢复', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-1-request-budget-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function setupTask(
    planBudget: Budget = { tokens: 10_000, toolCalls: 0, llmCalls: 5, wallclockMs: 60_000 },
    clock: Clock = fakeClock(),
  ) {
    const blackboard = Blackboard.open(rootDir, 'task-budget', TEST_LAYOUT, clock);
    blackboard.initState('task-budget');
    const budgets = { plan: planBudget };
    const ledger = new Ledger(blackboard, clock, budgets);
    return { clock, blackboard, ledger, budgets };
  }

  it('requests.jsonl 四态约束：允许 reserved->released，严禁 dispatching->released', async () => {
    const { ledger, blackboard } = setupTask();

    const r1 = await ledger.reserveAttempt({
      node: 'plan',
      runId: 'run-1',
      requestId: 'req-1',
      attemptId: 'att-release-ok',
      modelId: 'glm-5.3-flash',
      estimatedInputTokens: 100,
      modelMaxOutputTokens: 500,
    });
    await ledger.releaseAttempt(r1, 'cancelled before dispatch');

    const r2 = await ledger.reserveAttempt({
      node: 'plan',
      runId: 'run-1',
      requestId: 'req-2',
      attemptId: 'att-dispatch-locked',
      modelId: 'glm-5.3-flash',
      estimatedInputTokens: 100,
      modelMaxOutputTokens: 500,
    });
    await ledger.markAttemptDispatching(r2);

    await expect(ledger.releaseAttempt(r2, 'illegal release')).rejects.toThrow(
      RequestJournalTransitionError,
    );

    const rawEntries = blackboard.readRequestJournalEntries();
    expect(() =>
      buildAttemptJournalMap([
        ...rawEntries,
        {
          v: 1,
          ts: new Date().toISOString(),
          taskId: 'task-budget',
          node: 'plan',
          runId: 'run-1',
          requestId: 'req-2',
          attemptId: 'att-dispatch-locked',
          state: 'released',
          reason: 'tampered',
        },
      ]),
    ).toThrow(RequestJournalTransitionError);
  });

  it('跨进程任务短锁：过期同机死亡 PID 可原子回收；存活/未知/跨主机/损坏一律等待或 fail closed', () => {
    const taskDir = path.join(rootDir, 'lock-cases');
    fs.mkdirSync(taskDir, { recursive: true });
    const lockFile = path.join(taskDir, TASK_LOCK_FILE);

    // 1. 死亡进程（ESRCH -> 'dead'）过期锁自动回收并重获
    fs.writeFileSync(
      lockFile,
      JSON.stringify({
        pid: 999_991,
        hostname: os.hostname(),
        createdAtMs: 1_000,
        token: 'dead-token',
      }),
      'utf8',
    );
    const recoveredHandle = acquireTaskLockSync(taskDir, {
      isProcessAlive: () => 'dead',
      timeoutMs: 100,
    });
    expect(fs.existsSync(lockFile)).toBe(true);
    recoveredHandle.release();
    expect(fs.existsSync(lockFile)).toBe(false);

    // 2. 存活进程（含 EPERM -> 'alive'）不误删，等待超时抛 LOCK_TIMEOUT
    const liveHandle = acquireTaskLockSync(taskDir, { isProcessAlive: () => 'alive' });
    expect(() =>
      acquireTaskLockSync(taskDir, {
        isProcessAlive: () => 'alive',
        timeoutMs: 30,
        retryMs: 10,
      }),
    ).toThrowError(expect.objectContaining({ name: 'TaskLockError', code: 'LOCK_TIMEOUT' }));
    liveHandle.release();

    // 3. 未知进程状态 fail closed（LOCK_UNKNOWN_OWNER）
    fs.writeFileSync(
      lockFile,
      JSON.stringify({
        pid: 888_888,
        hostname: os.hostname(),
        createdAtMs: 1_000,
        token: 'unknown-token',
      }),
      'utf8',
    );
    expect(() =>
      acquireTaskLockSync(taskDir, { isProcessAlive: () => 'unknown', timeoutMs: 50 }),
    ).toThrowError(expect.objectContaining({ code: 'LOCK_UNKNOWN_OWNER' }));
    fs.unlinkSync(lockFile);

    // 4. 跨主机锁 fail closed（LOCK_FOREIGN_HOST）
    fs.writeFileSync(
      lockFile,
      JSON.stringify({
        pid: process.pid,
        hostname: 'remote-node-host.invalid',
        createdAtMs: 1_000,
        token: 'foreign-token',
      }),
      'utf8',
    );
    expect(() => acquireTaskLockSync(taskDir, { timeoutMs: 50 })).toThrowError(
      expect.objectContaining({ code: 'LOCK_FOREIGN_HOST' }),
    );
    fs.unlinkSync(lockFile);

    // 5. 超过写入宽限期仍损坏的锁文件 fail closed（LOCK_CORRUPTED）
    fs.writeFileSync(lockFile, '{corrupted-json', 'utf8');
    const futureMs = Date.now() + 5_000;
    expect(() =>
      acquireTaskLockSync(taskDir, {
        now: () => futureMs,
        writeGraceMs: 50,
        timeoutMs: 100,
      }),
    ).toThrow(TaskLockError);
    fs.unlinkSync(lockFile);
  });

  it('dispatching 落盘后立即释放短锁，网络流挂起期间绝不持有 .task.lock，且按仓库人民币单价结算', async () => {
    const { ledger, blackboard, clock } = setupTask();
    const model = createTestModel({ maxTokens: 600 });
    const lockFile = path.join(blackboard.taskDir, TASK_LOCK_FILE);

    let releaseNetworkStream!: () => void;
    const networkGate = new Promise<void>((resolve) => {
      releaseNetworkStream = resolve;
    });

    let lockExistedDuringStream = true;
    let journalStatesDuringStream: string[] = [];

    const wrapped = wrapAgentStreamWithBudget(
      (reqModel) => {
        lockExistedDuringStream = fs.existsSync(lockFile);
        journalStatesDuringStream = blackboard
          .readRequestJournalEntries()
          .map((entry) => entry.state);

        const stream = createAssistantMessageEventStream();
        void (async () => {
          await networkGate;
          const msg: AssistantMessage = {
            role: 'assistant',
            content: [{ type: 'text', text: '{"ok":true}' }],
            api: reqModel.api,
            provider: reqModel.provider,
            model: reqModel.id,
            usage: {
              input: 200,
              output: 100,
              cacheRead: 50,
              cacheWrite: 0,
              totalTokens: 350,
              // 故意填入失真的 SDK total=999，断言入账只认仓库人民币价目表
              cost: { input: 999, output: 999, cacheRead: 999, cacheWrite: 0, total: 999 },
            },
            stopReason: 'stop',
            timestamp: clock.now(),
          };
          stream.push({ type: 'start', partial: { ...msg, content: [], stopReason: 'pending' } });
          stream.push({ type: 'done', reason: 'stop', message: msg });
          stream.end(msg);
        })();
        return stream;
      },
      { ledger, clock, node: 'plan', runId: 'run-lock-check' },
    );

    const outStream = await wrapped(model, makeContext());
    expect(lockExistedDuringStream).toBe(false);
    expect(journalStatesDuringStream).toEqual(['reserved', 'dispatching']);

    releaseNetworkStream();
    const result = await outStream.result();
    expect(result.stopReason).toBe('stop');

    const lines = blackboard.readLedgerLines();
    expect(lines).toHaveLength(1);
    const expectedCny = calculateCnyCost('glm-5.3-flash', {
      input: 200,
      output: 100,
      cacheRead: 50,
      cacheWrite: 0,
    });
    expect(lines[0]?.costCNY).toBeCloseTo(expectedCny, 10);
    expect(lines[0]?.tokens).toBe(350);
    expect(lines[0]?.usageEstimated).toBe(false);
    expect(blackboard.readRequestJournalEntries().map((e) => e.state)).toEqual([
      'reserved',
      'dispatching',
      'settled',
    ]);
    const trace = blackboard.readTraceEntries();
    const reqStart = trace.find((e) => e.kind === 'request.start');
    const reqEnd = trace.find((e) => e.kind === 'request.end');
    expect(reqStart).toMatchObject({ attemptId: lines[0]?.attemptId, modelId: 'glm-5.3-flash' });
    expect(reqEnd).toMatchObject({
      attemptId: lines[0]?.attemptId,
      modelId: 'glm-5.3-flash',
      status: 'ok',
      usageEstimated: false,
    });
  });

  it('预算不足时在派发前直接拒绝：零底层请求、零账本行，并返回不可重试 out of budget 错误流', async () => {
    const { ledger, blackboard, clock } = setupTask({
      tokens: 50, // 小于输入 + MIN_OUTPUT_TOKENS(64)
      toolCalls: 0,
      llmCalls: 3,
      wallclockMs: 60_000,
    });
    let baseCalls = 0;
    const records: RequestBudgetAttemptRecord[] = [];

    const wrapped = wrapAgentStreamWithBudget(
      (reqModel) => {
        baseCalls += 1;
        return createTextCompletionStream(reqModel, '{"ok":true}');
      },
      {
        ledger,
        clock,
        node: 'plan',
        runId: 'run-reject',
        onAttemptComplete: (rec) => records.push(rec),
      },
    );

    const stream = await wrapped(createTestModel(), makeContext('测试预算拒绝'));
    const finalMsg = await stream.result();

    expect(baseCalls).toBe(0);
    expect(finalMsg.stopReason).toBe('error');
    expect(finalMsg.errorMessage).toContain('out of budget');
    expect(blackboard.readLedgerLines()).toHaveLength(0);
    expect(blackboard.readRequestJournalEntries()).toHaveLength(0);
    expect(records[0]?.status).toBe('rejected_budget');
    const blockedTrace = blackboard.readTraceEntries().filter((e) => e.kind === 'request.blocked');
    expect(blockedTrace).toHaveLength(1);
    expect(blockedTrace[0]).toMatchObject({
      attemptId: records[0]?.attemptId,
      dimension: 'tokens',
      limit: 50,
    });
  });

  it('并发争抢最后一份剩余额度：在途预扣占住水位，仅放行 1 个请求进入底层派发', async () => {
    const { ledger, blackboard, clock } = setupTask({
      tokens: 420,
      toolCalls: 0,
      llmCalls: 5,
      wallclockMs: 60_000,
    });
    const model = createTestModel({ maxTokens: 400 });
    let dispatchedCount = 0;

    let notifyFirstReserved!: () => void;
    const firstReservedReady = new Promise<void>((resolve) => {
      notifyFirstReserved = resolve;
    });
    let allowFirstProceed!: () => void;
    const proceedGate = new Promise<void>((resolve) => {
      allowFirstProceed = resolve;
    });

    let sawFirst = false;
    const wrapped = wrapAgentStreamWithBudget(
      (reqModel) => {
        dispatchedCount += 1;
        return createTextCompletionStream(reqModel, '{"ok":true}', {
          input: 100,
          output: 50,
          totalTokens: 150,
        });
      },
      {
        ledger,
        clock,
        node: 'plan',
        runId: 'run-race',
        requestedMaxOutputTokens: 350,
        afterReserved: async () => {
          if (!sawFirst) {
            sawFirst = true;
            notifyFirstReserved();
            await proceedGate;
          }
        },
      },
    );

    const p1 = (async () => {
      const s = await wrapped(model, makeContext('并发请求 1'));
      return await s.result();
    })();

    await firstReservedReserved(firstReservedReady);

    const p2 = (async () => {
      const s = await wrapped(model, makeContext('并发请求 2'));
      return await s.result();
    })();

    const res2 = await p2;
    allowFirstProceed();
    const res1 = await p1;

    expect(dispatchedCount).toBe(1);
    expect([res1.stopReason, res2.stopReason].sort()).toEqual(['error', 'stop']);
    expect(blackboard.readLedgerLines()).toHaveLength(1);
  });

  it('error / aborted / 缺失 usage 时均按保守预扣结算；实际耗用超出 budgetTokens 标 overrun 并阻断后续调用', async () => {
    const { ledger, blackboard, clock } = setupTask({
      tokens: 5_000,
      toolCalls: 0,
      llmCalls: 10,
      wallclockMs: 60_000,
    });
    const model = createTestModel({ maxTokens: 300 });

    // 1) error stream
    const errWrapped = wrapAgentStreamWithBudget(
      (reqModel) => {
        const s = createAssistantMessageEventStream();
        const errMsg: AssistantMessage = {
          role: 'assistant',
          content: [],
          api: reqModel.api,
          provider: reqModel.provider,
          model: reqModel.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'error',
          errorMessage: '503 upstream busy',
          timestamp: clock.now(),
        };
        queueMicrotask(() => {
          s.push({ type: 'error', reason: 'error', error: errMsg });
          s.end(errMsg);
        });
        return s;
      },
      { ledger, clock, node: 'plan', runId: 'run-err', requestedMaxOutputTokens: 200 },
    );
    await (await errWrapped(model, makeContext())).result();

    // 2) done 但缺失有效 usage（totalTokens=0 在计费模型上视为无可靠 usage）
    const missingUsageWrapped = wrapAgentStreamWithBudget(
      (reqModel) =>
        createTextCompletionStream(reqModel, '{"ok":true}', {
          input: 0,
          output: 0,
          totalTokens: 0,
        }),
      { ledger, clock, node: 'plan', runId: 'run-no-usage', requestedMaxOutputTokens: 200 },
    );
    await (await missingUsageWrapped(model, makeContext())).result();

    const afterTwo = blackboard.readLedgerLines();
    expect(afterTwo).toHaveLength(2);
    expect(afterTwo[0]).toMatchObject({ status: 'failed', tokens: 0, usageEstimated: true });
    expect(afterTwo[1]).toMatchObject({ status: 'ok', tokens: 0, usageEstimated: true });
    expect(afterTwo[0]?.estimatedCostCNY).toBeGreaterThan(0);
    expect(ledger.usedOf('plan').tokens).toBe(
      (afterTwo[0]?.budgetTokens ?? 0) + (afterTwo[1]?.budgetTokens ?? 0),
    );

    // 3) 实际返回 tokens 超出预扣 budgetTokens -> 标记 overrun=true 并阻断下一次请求
    let postOverrunCalls = 0;
    const overrunWrapped = wrapAgentStreamWithBudget(
      (reqModel) => {
        postOverrunCalls += 1;
        return createTextCompletionStream(reqModel, '{"ok":true}', {
          input: 400,
          output: 400,
          totalTokens: 800, // 远超 requestedMaxOutputTokens(100) + estimatedInput
        });
      },
      { ledger, clock, node: 'plan', runId: 'run-overrun', requestedMaxOutputTokens: 100 },
    );

    const overrunMsg = await (await overrunWrapped(model, makeContext())).result();
    expect(overrunMsg.stopReason).toBe('stop');
    expect(ledger.hasNodeOverrun('plan')).toBe(true);
    expect(blackboard.readLedgerLines().at(-1)?.overrun).toBe(true);

    // 再次调用必须被 overrun 阻断，零派发
    const blockedMsg = await (await overrunWrapped(model, makeContext())).result();
    expect(blockedMsg.stopReason).toBe('error');
    expect(blockedMsg.errorMessage).toContain('out of budget');
    expect(postOverrunCalls).toBe(1);
  });

  it('三点崩溃模拟与重启幂等恢复：reserved 后释放、dispatching 后保守扣减、ledger 写入后补齐 settled 不双计', async () => {
    const clock = fakeClock();
    const budget: Budget = { tokens: 10_000, toolCalls: 0, llmCalls: 10, wallclockMs: 60_000 };
    const model = createTestModel({ maxTokens: 300 });

    // --- 崩溃点 A：reserved 落盘后崩溃（未进入 dispatching） ---
    const bbA = Blackboard.open(rootDir, 'crash-a', TEST_LAYOUT, clock);
    bbA.initState('crash-a');
    const ledgerA1 = new Ledger(bbA, clock, { plan: budget }, { pid: DEAD_PID });
    const wrapCrashA = wrapAgentStreamWithBudget(
      (m) => createTextCompletionStream(m, '{"ok":true}'),
      {
        ledger: ledgerA1,
        clock,
        node: 'plan',
        runId: 'run-a',
        afterReserved: () => {
          throw new Error('simulated crash A');
        },
      },
    );
    await expect(wrapCrashA(model, makeContext())).rejects.toThrow('simulated crash A');
    expect(bbA.readRequestJournalEntries().map((e) => e.state)).toEqual(['reserved']);
    expect(bbA.readLedgerLines()).toHaveLength(0);

    // 重启新 Ledger：自动把孤立 reserved 恢复为 released，额度归零
    const ledgerA2 = new Ledger(bbA, clock, { plan: budget });
    expect(bbA.readRequestJournalEntries().map((e) => e.state)).toEqual(['reserved', 'released']);
    expect(bbA.readLedgerLines()).toHaveLength(0);
    expect(ledgerA2.usedOf('plan').tokens).toBe(0);
    // 二次恢复幂等无新增行
    expect(recoverRequestJournal(bbA, clock)).toEqual({
      releasedAttemptIds: [],
      recoveredFailedAttemptIds: [],
      completedSettledAttemptIds: [],
    });

    // --- 崩溃点 B：dispatching 落盘后崩溃（无账本行） ---
    const bbB = Blackboard.open(rootDir, 'crash-b', TEST_LAYOUT, clock);
    bbB.initState('crash-b');
    const ledgerB1 = new Ledger(bbB, clock, { plan: budget }, { pid: DEAD_PID });
    const wrapCrashB = wrapAgentStreamWithBudget(
      (m) => createTextCompletionStream(m, '{"ok":true}'),
      {
        ledger: ledgerB1,
        clock,
        node: 'plan',
        runId: 'run-b',
        requestedMaxOutputTokens: 200,
        afterDispatching: () => {
          throw new Error('simulated crash B');
        },
      },
    );
    await expect(wrapCrashB(model, makeContext())).rejects.toThrow('simulated crash B');
    expect(bbB.readRequestJournalEntries().map((e) => e.state)).toEqual([
      'reserved',
      'dispatching',
    ]);
    expect(bbB.readLedgerLines()).toHaveLength(0);

    // 重启新 Ledger：自动补写 failed + usageEstimated=true 保守账本行与 settled
    const ledgerB2 = new Ledger(bbB, clock, { plan: budget });
    const linesB = bbB.readLedgerLines();
    expect(linesB).toHaveLength(1);
    expect(linesB[0]).toMatchObject({ status: 'failed', tokens: 0, usageEstimated: true });
    expect(bbB.readRequestJournalEntries().map((e) => e.state)).toEqual([
      'reserved',
      'dispatching',
      'settled',
    ]);
    expect(ledgerB2.usedOf('plan').tokens).toBe(linesB[0]?.budgetTokens);
    // 二次重启绝不双计
    const ledgerB3 = new Ledger(bbB, clock, { plan: budget });
    expect(bbB.readLedgerLines()).toHaveLength(1);
    expect(ledgerB3.usedOf('plan').tokens).toBe(linesB[0]?.budgetTokens);

    // --- 崩溃点 C：ledger.jsonl 已写入，但在写 settled 前中断 ---
    const bbC = Blackboard.open(rootDir, 'crash-c', TEST_LAYOUT, clock);
    bbC.initState('crash-c');
    const ledgerC1 = new Ledger(bbC, clock, { plan: budget }, { pid: DEAD_PID });
    const wrapCrashC = wrapAgentStreamWithBudget(
      (m) =>
        createTextCompletionStream(m, '{"ok":true}', {
          input: 80,
          output: 40,
          totalTokens: 120,
        }),
      {
        ledger: ledgerC1,
        clock,
        node: 'plan',
        runId: 'run-c',
        afterLedgerAppend: () => {
          throw new Error('simulated crash C');
        },
      },
    );
    const streamC = await wrapCrashC(model, makeContext());
    const msgC = await streamC.result();
    expect(msgC.stopReason).toBe('error');
    expect(bbC.readLedgerLines()).toHaveLength(1);
    expect(bbC.readRequestJournalEntries().map((e) => e.state)).toEqual([
      'reserved',
      'dispatching',
    ]);

    // 重启新 Ledger：只补写 settled，绝不重复追加第 2 条 ledger 行
    const ledgerC2 = new Ledger(bbC, clock, { plan: budget });
    expect(bbC.readLedgerLines()).toHaveLength(1);
    expect(bbC.readLedgerLines()[0]?.tokens).toBe(120);
    expect(bbC.readRequestJournalEntries().map((e) => e.state)).toEqual([
      'reserved',
      'dispatching',
      'settled',
    ]);
    expect(ledgerC2.usedOf('plan').tokens).toBe(120);
  });
});

async function firstReservedReserved(gate: Promise<void>): Promise<void> {
  await gate;
}
