import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEventStream } from '@earendil-works/pi-ai';
import { Blackboard } from '../src/core/blackboard.js';
import { createDeterministicHarnessRuntime } from '../src/core/harness/model-runtime.js';
import {
  appendSessionTurn,
  beginSessionTurn,
  commitSessionTurn,
  readSessionPendings,
  SESSION_TURNS_FILE,
} from '../src/core/session.js';
import { RIHUA_LAYOUT } from '../src/pipelines/rihua/constants.js';
import { createTuiRuntime, runTui } from '../src/tui.js';
import {
  aggregateLines,
  globalUsage,
  renderSessionPendings,
  renderStats,
  sessionUsage,
  taskUsage,
} from '../src/usage.js';
import { fakeClock } from './helpers/clock.js';

const BUSINESS_SESSIONS_DIR = '_sessions';

/** 对话级用量统计（src/usage.ts）：输入/输出拆分、缓存命中率、跨 turn 累加、无数据不冒充 0%。 */

function line(overrides: Partial<Parameters<Blackboard['appendLedgerLine']>[0]> = {}) {
  return {
    ts: new Date(0).toISOString(),
    node: 'plan',
    type: 'llm' as const,
    name: 'plan.complete',
    tokens: 0,
    costCNY: 0,
    latencyMs: 0,
    status: 'ok' as const,
    ...overrides,
  };
}

describe('用量聚合（src/usage）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-usage-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  /** 建一个最小可被 listTasks 识别的任务，追加若干账本行。 */
  function seedTask(taskId: string, lines: ReturnType<typeof line>[]): Blackboard {
    const board = Blackboard.open(rootDir, taskId, RIHUA_LAYOUT, fakeClock());
    board.initState(taskId, { pipeline: 'rihua' });
    for (const entry of lines) board.appendLedgerLine(entry);
    return board;
  }

  it('aggregateLines：输入/输出/缓存分别累加，命中率 = cacheRead/(input+cacheRead)', () => {
    const stats = aggregateLines([
      line({ inputTokens: 800, outputTokens: 200, tokens: 1_000, costCNY: 0.1, latencyMs: 40 }),
      line({ inputTokens: 300, outputTokens: 100, tokens: 400, costCNY: 0.05, cacheRead: 100, latencyMs: 60 }),
    ]);
    expect(stats.inputTokens).toBe(1_100);
    expect(stats.outputTokens).toBe(300);
    expect(stats.cacheRead).toBe(100);
    expect(stats.totalTokens).toBe(1_400);
    expect(stats.costCNY).toBeCloseTo(0.15);
    expect(stats.llmCalls).toBe(2);
    expect(stats.totalLatencyMs).toBe(100);
    expect(stats.avgLatencyMs).toBe(50);
    // 100 / (1100 + 100)
    expect(stats.cacheHitRate).toBeCloseTo(100 / 1_200);
  });

  it('无输入 token 数据时命中率为 null（不写 0%）', () => {
    const stats = aggregateLines([line({ tokens: 500, inputTokens: 0, outputTokens: 500 })]);
    expect(stats.cacheHitRate).toBeNull();
  });

  it('旧账本行缺 inputTokens/outputTokens 按 0 处理，不报错', () => {
    const stats = aggregateLines([line({ tokens: 300, costCNY: 0.02 })]);
    expect(stats.inputTokens).toBe(0);
    expect(stats.outputTokens).toBe(0);
    expect(stats.totalTokens).toBe(300);
    expect(stats.cacheHitRate).toBeNull();
  });

  it('taskUsage：读单任务账本；任务不存在返回 null', () => {
    seedTask('task-1', [
      line({ node: 'scout', type: 'llm', name: 'scout.turn.1', tokens: 1_000, inputTokens: 800, outputTokens: 200, costCNY: 0.2 }),
      line({ node: 'scout', type: 'tool', name: 'list_reviews', latencyMs: 10 }),
    ]);
    const stats = taskUsage(rootDir, 'task-1');
    expect(stats?.taskIds).toEqual(['task-1']);
    expect(stats?.llmCalls).toBe(1);
    expect(stats?.toolCalls).toBe(1);
    expect(stats?.inputTokens).toBe(800);
    expect(stats?.outputTokens).toBe(200);
    expect(taskUsage(rootDir, 'missing')).toBeNull();
  });

  it('sessionUsage：跨 turn 累加，同一 taskId 只算一次', () => {
    seedTask('task-1', [line({ tokens: 100, inputTokens: 80, outputTokens: 20, costCNY: 0.1 })]);
    seedTask('task-2', [line({ tokens: 200, inputTokens: 150, outputTokens: 50, costCNY: 0.2 })]);
    appendSessionTurn(rootDir, { sessionId: 's1', taskId: 'task-1', pipeline: 'rihua', input: '一', summary: '一' });
    appendSessionTurn(rootDir, { sessionId: 's1', taskId: 'task-2', pipeline: 'rihua', input: '二', summary: '二' });
    // 同一 taskId 在后续轮重复出现（续跑），不应重复计入
    appendSessionTurn(rootDir, { sessionId: 's1', taskId: 'task-2', pipeline: 'rihua', input: '二', summary: '二' });

    const stats = sessionUsage(rootDir, 's1');
    expect(stats.taskIds).toEqual(['task-1', 'task-2']);
    expect(stats.totalTokens).toBe(300);
    expect(stats.inputTokens).toBe(230);
    expect(stats.costCNY).toBeCloseTo(0.3);
  });

  it('sessionUsage：begin/commit 语义下同一 taskId 续跑不重复计入', () => {
    seedTask('task-a', [line({ tokens: 100, costCNY: 0.1 })]);
    seedTask('task-b', [line({ tokens: 200, costCNY: 0.2 })]);
    beginSessionTurn(rootDir, 's2', { taskId: 'task-a', pipeline: 'rihua', input: '一' });
    commitSessionTurn(rootDir, 's2', { taskId: 'task-a', draft: { status: 'ok', summary: '一' } });
    beginSessionTurn(rootDir, 's2', { taskId: 'task-b', pipeline: 'rihua', input: '二' });
    commitSessionTurn(rootDir, 's2', { taskId: 'task-b', draft: { status: 'ok', summary: '二' } });

    // 同 taskId 重入：复用原轮次，不追加成功轮
    expect(beginSessionTurn(rootDir, 's2', { taskId: 'task-b', pipeline: 'rihua', input: '二' }).turn).toBe(2);
    expect(
      commitSessionTurn(rootDir, 's2', { taskId: 'task-b', draft: { status: 'ok', summary: '重复' } }),
    ).toEqual({ written: false, turn: 2 });

    const stats = sessionUsage(rootDir, 's2');
    expect(stats.taskIds).toEqual(['task-a', 'task-b']);
    expect(stats.totalTokens).toBe(300);
    expect(stats.costCNY).toBeCloseTo(0.3);
  });

  it('sessionUsage：summary_unavailable 的未结算轮次可见（数量与状态）', () => {
    beginSessionTurn(rootDir, 's3', { taskId: 'task-pending', pipeline: 'rihua', input: '调研洗衣凝珠' });
    commitSessionTurn(rootDir, 's3', {
      taskId: 'task-pending',
      draft: { status: 'summary_unavailable', gaps: ['缺少 analysis/insights.md'] },
    });

    const pendings = readSessionPendings(rootDir, 's3');
    expect(pendings).toHaveLength(1);
    expect(pendings[0]).toMatchObject({ turn: 1, status: 'summary_unavailable' });
    expect(renderSessionPendings(pendings)).toBe('待补摘要：1 轮（summary_unavailable）');
    expect(renderSessionPendings([])).toBe('');
  });

  it('globalUsage：总量累加 + Top N 按成本降序', () => {
    seedTask('cheap', [line({ tokens: 100, costCNY: 0.01 })]);
    seedTask('pricey', [line({ tokens: 900, costCNY: 0.9 })]);
    const { stats, topTasks } = globalUsage(rootDir);
    expect(stats.taskIds.sort()).toEqual(['cheap', 'pricey']);
    expect(stats.totalTokens).toBe(1_000);
    expect(stats.costCNY).toBeCloseTo(0.91);
    expect(topTasks.map((task) => task.taskId)).toEqual(['pricey', 'cheap']);
  });

  it('renderStats：tokens 全 0 显示「演示模式无用量」，不显示命中率百分比', () => {
    const text = renderStats('演示任务', aggregateLines([line({ tokens: 0 })]));
    expect(text).toContain('演示模式无用量');
    expect(text).not.toContain('%');
  });

  it('renderStats：有 token 但无缓存分母显示「无数据」', () => {
    const text = renderStats('真任务', aggregateLines([line({ tokens: 500, inputTokens: 0, outputTokens: 500 })]));
    expect(text).toContain('无数据');
    expect(text).not.toContain('0.00%');
  });

  it('M7-1 分栏统计：已知实际成本与保守估算成本/预算占用严格分栏，兼容历史无预扣行', () => {
    const board = seedTask('task-m7-usage', [
      // 历史失败行：预算占用为 0
      line({ status: 'failed', tokens: 0, costCNY: 0, latencyMs: 5 }),
      // M7-1 已结算正常行
      line({
        status: 'ok',
        tokens: 1_000,
        inputTokens: 700,
        outputTokens: 300,
        costCNY: 0.002,
        latencyMs: 30,
        attemptId: 'att-ok',
        budgetTokens: 800,
        usageEstimated: false,
        overrun: true,
      }),
      // M7-1 缺用量失败行
      line({
        status: 'failed',
        tokens: 0,
        costCNY: 0,
        latencyMs: 15,
        attemptId: 'att-est',
        budgetTokens: 2_500,
        usageEstimated: true,
        estimatedCostCNY: 0.005,
      }),
    ]);

    // 再加一条在途 dispatching 记录
    board.appendRequestJournal({
      v: 1,
      ts: new Date(10).toISOString(),
      taskId: 'task-m7-usage',
      node: 'plan',
      runId: 'run-1',
      requestId: 'req-live',
      attemptId: 'att-live',
      state: 'reserved',
      modelId: 'glm-5.3-flash',
      estimatedInputTokens: 400,
      maxOutputTokens: 600,
      budgetTokens: 1_000,
      estimatedCostCNY: 0.003,
    });
    board.appendRequestJournal({
      v: 1,
      ts: new Date(11).toISOString(),
      taskId: 'task-m7-usage',
      node: 'plan',
      runId: 'run-1',
      requestId: 'req-live',
      attemptId: 'att-live',
      state: 'dispatching',
    });

    const stats = taskUsage(rootDir, 'task-m7-usage');
    expect(stats).not.toBeNull();
    expect(stats?.totalTokens).toBe(1_000);
    expect(stats?.costCNY).toBeCloseTo(0.002);
    // 预算占用 = 0(旧失败) + 1000(超额实际) + 2500(新失败预扣) + 1000(在途 dispatching) = 4500
    expect(stats?.budgetTokens).toBe(4_500);
    expect(stats?.estimatedCostCNY).toBeCloseTo(0.008);
    expect(stats?.usageEstimatedCalls).toBe(2);
    expect(stats?.overrun).toBe(true);
    expect(stats?.llmCalls).toBe(4);

    const rendered = renderStats('分栏任务', stats!);
    expect(rendered).toContain('预算占用 tokens');
    expect(rendered).toContain('4,500');
    expect(rendered).toContain('估算成本（未确认）');
    expect(rendered).toContain('¥0.0080');
    expect(rendered).toContain('预算超额（overrun）');
  });

  it('M7-8：_tui-* 任务可由 taskUsage 精确分栏统计，globalUsage 自动跳过不崩溃', async () => {
    const printCode = await runTui(
      ['--profile', 'rihua', '--dry-run', '--print', '看看差评', '--task-id', '_tui-usage-print'],
      { rootDir },
    );
    expect(printCode).toBe(0);
    const printStats = taskUsage(rootDir, '_tui-usage-print');
    expect(printStats).not.toBeNull();
    expect(printStats?.llmCalls).toBeGreaterThanOrEqual(1);
    expect(printStats?.budgetTokens).toBe(0);

    // 再构造一个流式 abort 的 _tui-* 任务验证 usageEstimatedCalls 与 estimatedCostCNY
    const binding = await createDeterministicHarnessRuntime({
      providerId: 'tui-usage-abort',
      zeroCostModels: true,
      responder: ({ model, options }) => {
        const stream: AssistantMessageEventStream = createAssistantMessageEventStream();
        const empty: AssistantMessage = {
          role: 'assistant',
          content: [],
          api: 'openai-completions',
          provider: model.provider,
          model: model.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'aborted',
          timestamp: Date.now(),
        };
        stream.push({ type: 'start', partial: { ...empty, stopReason: 'pending' } });
        const finish = (): void => {
          const aborted: AssistantMessage = { ...empty, errorMessage: 'Request aborted' };
          stream.push({ type: 'error', reason: 'aborted', error: aborted });
          stream.end(aborted);
        };
        if (options?.signal?.aborted === true) finish();
        else options?.signal?.addEventListener('abort', finish, { once: true });
        return stream;
      },
    });
    const runtime = await createTuiRuntime({
      profile: 'rihua',
      taskId: '_tui-usage-abort',
      rootDir,
      dryRun: true,
      binding,
    });
    try {
      await runtime.host.session.bindExtensions({});
      const pending = runtime.host.session.prompt('中断请求', { expandPromptTemplates: false }).catch(() => undefined);
      while (!runtime.blackboard.readRequestJournalEntries().some((entry) => entry.state === 'dispatching')) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await runtime.host.session.abort();
      await pending;
    } finally {
      await runtime.host.dispose().catch(() => undefined);
      await runtime.release().catch(() => undefined);
    }

    const abortStats = taskUsage(rootDir, '_tui-usage-abort');
    expect(abortStats?.usageEstimatedCalls).toBe(1);
    expect(abortStats?.budgetTokens).toBeGreaterThan(0);
    expect(abortStats?.estimatedCostCNY).toBeGreaterThanOrEqual(0);

    seedTask('normal-task', [line({ tokens: 120, costCNY: 0.01 })]);
    const global = globalUsage(rootDir);
    expect(global.stats.taskIds).toEqual(['normal-task']);
  }, 30_000);

  it('M7-8：旧 turns.jsonl 只读统计不迁移，懒迁移前后 sessionUsage 统计一致', () => {
    seedTask('legacy-t1', [line({ tokens: 100, inputTokens: 80, outputTokens: 20, costCNY: 0.1 })]);
    seedTask('legacy-t2', [line({ tokens: 200, inputTokens: 150, outputTokens: 50, costCNY: 0.2 })]);
    const legacyFile = path.join(rootDir, BUSINESS_SESSIONS_DIR, 's-legacy', SESSION_TURNS_FILE);
    fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
    fs.writeFileSync(
      legacyFile,
      [
        JSON.stringify({ v: 1, sessionId: 's-legacy', turn: 1, taskId: 'legacy-t1', pipeline: 'chatbi', input: '一', at: 't1', summary: '一' }),
        JSON.stringify({ v: 1, sessionId: 's-legacy', turn: 2, taskId: 'legacy-t2', pipeline: 'chatbi', input: '二', at: 't2', summary: '二' }),
      ].join('\n') + '\n',
      'utf8',
    );

    const before = sessionUsage(rootDir, 's-legacy');
    expect(fs.existsSync(path.join(rootDir, BUSINESS_SESSIONS_DIR, 's-legacy', 'conversation.jsonl'))).toBe(false);

    // beginSessionTurn 触发一次性迁移但不增加已提交轮次，便于对比迁移前后口径
    beginSessionTurn(rootDir, 's-legacy', { taskId: 'legacy-t3', pipeline: 'chatbi', input: '三' });
    const after = sessionUsage(rootDir, 's-legacy');
    expect(after.taskIds).toEqual(before.taskIds);
    expect(after.totalTokens).toBe(before.totalTokens);
    expect(after.costCNY).toBeCloseTo(before.costCNY);
  });

  it('M7-8：CLI 入口覆盖全局、--task、--session（含待补摘要）、互斥报错与损坏文件报错', () => {
    const cliRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-usage-cli-'));
    try {
      const cliTasks = path.join(cliRoot, 'tasks');
      const board = Blackboard.open(cliTasks, 'cli-t1', RIHUA_LAYOUT, fakeClock());
      board.initState('cli-t1', { pipeline: 'rihua' });
      board.appendLedgerLine(line({ tokens: 500, inputTokens: 400, outputTokens: 100, costCNY: 0.05 }));
      beginSessionTurn(cliTasks, 'cli-s1', { taskId: 'cli-t1', pipeline: 'rihua', input: '一' });
      commitSessionTurn(cliTasks, 'cli-s1', { taskId: 'cli-t1', draft: { status: 'ok', summary: '完成' } });
      beginSessionTurn(cliTasks, 'cli-s1', { taskId: 'cli-t2', pipeline: 'rihua', input: '二' });
      commitSessionTurn(cliTasks, 'cli-s1', {
        taskId: 'cli-t2',
        draft: { status: 'summary_unavailable', gaps: ['缺少 insights.md'] },
      });

      const brokenConv = path.join(cliTasks, BUSINESS_SESSIONS_DIR, 'cli-broken', 'conversation.jsonl');
      fs.mkdirSync(path.dirname(brokenConv), { recursive: true });
      fs.writeFileSync(brokenConv, '{"broken":\n', 'utf8');

      const tsxCli = path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
      const usageScript = path.resolve(process.cwd(), 'src', 'usage.ts');
      const runCli = (args: string[]) =>
        spawnSync(process.execPath, [tsxCli, usageScript, ...args], { cwd: cliRoot, encoding: 'utf8' });

      const globalRes = runCli([]);
      expect(globalRes.status).toBe(0);
      expect(globalRes.stdout).toContain('Top 成本任务');
      expect(globalRes.stdout).toContain('cli-t1');

      const taskRes = runCli(['--task', 'cli-t1']);
      expect(taskRes.status).toBe(0);
      expect(taskRes.stdout).toContain('单次问答：cli-t1');

      const sessionRes = runCli(['--session', 'cli-s1']);
      expect(sessionRes.status).toBe(0);
      expect(sessionRes.stdout).toContain('待补摘要：1 轮（summary_unavailable）');

      const conflictRes = runCli(['--task', 'cli-t1', '--session', 'cli-s1']);
      expect(conflictRes.status).toBe(1);
      expect(conflictRes.stderr).toContain('不能同时使用');

      const brokenRes = runCli(['--session', 'cli-broken']);
      expect(brokenRes.status).toBe(1);
      expect(brokenRes.stderr).toContain('读取会话用量失败');
    } finally {
      fs.rmSync(cliRoot, { recursive: true, force: true });
    }
    // 5 次真实 tsx 子进程启动：20 路并行满载时单次可达 6-10s，30s 会偶然触顶（M7 门禁实测 32929ms 超时，单跑 12.2s）
  }, 120_000);
});
