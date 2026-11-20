import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Blackboard } from '../src/core/blackboard.js';
import { appendSessionTurn } from '../src/core/session.js';
import { RIHUA_LAYOUT } from '../src/pipelines/rihua/constants.js';
import {
  aggregateLines,
  globalUsage,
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
});
