import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Blackboard } from '../src/core/blackboard.js';
import { appendSessionTurn, beginSessionTurn, commitSessionTurn, readSessionPendings } from '../src/core/session.js';
import { RIHUA_LAYOUT } from '../src/pipelines/rihua/constants.js';
import {
  aggregateLines,
  globalUsage,
  renderSessionPendings,
  renderStats,
  sessionUsage,
  taskUsage,
} from '../src/usage.js';
import { fakeClock } from './helpers/clock.js';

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
});
