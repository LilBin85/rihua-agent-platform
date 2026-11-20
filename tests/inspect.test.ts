import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Blackboard } from '../src/core/blackboard.js';
import { ArtifactPathError, listTasks, readArtifact, readTaskSnapshot } from '../src/core/inspect.js';
import { RIHUA_LAYOUT, NODE_BUDGETS } from '../src/pipelines/rihua/constants.js';
import { fakeClock } from './helpers/clock.js';

/** 观测读模型（M5-1）：只读、坏行不炸页、路径穿越拒绝、预算余量可算。 */

describe('任务观测读模型（core/inspect）', () => {
  let rootDir: string;
  let blackboard: Blackboard;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-inspect-'));
    blackboard = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, fakeClock());
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('无 state.json 的目录不出现在任务列表', () => {
    fs.mkdirSync(path.join(rootDir, '_memory'), { recursive: true });
    fs.mkdirSync(path.join(rootDir, 'not-a-task'), { recursive: true });
    blackboard.initState('task-1', { pipeline: 'rihua' });

    expect(listTasks(rootDir).map((task) => task.taskId)).toEqual(['task-1']);
  });

  it('坏行跳过并计数，快照仍可用', () => {
    const state = blackboard.initState('task-1', { pipeline: 'rihua' });
    blackboard.appendEvent({
      v: 1,
      ts: state.startedAt,
      name: 'state.transition',
      taskId: 'task-1',
      from: 'INIT',
      to: 'PLANNING',
      guards: { status: true, budget: true, schema: true, wallclock: true },
    });
    blackboard.appendLedgerLine({
      ts: state.startedAt,
      node: 'plan',
      type: 'llm',
      name: 'plan.call',
      tokens: 100,
      costCNY: 0.01,
      latencyMs: 5,
      status: 'ok',
    });
    fs.appendFileSync(blackboard.eventsPath, '{"broken":\n', 'utf8');
    fs.appendFileSync(blackboard.ledgerPath, 'not-json\n', 'utf8');

    const snapshot = readTaskSnapshot(rootDir, 'task-1');
    expect(snapshot).not.toBeNull();
    expect(snapshot?.events).toHaveLength(1);
    expect(snapshot?.skippedLines).toBe(2);
    expect(snapshot?.pipeline).toBe('rihua');
  });

  it('预算余量可算：state.budgets 提供上限，ledger 提供用量', () => {
    blackboard.initState('task-1', { pipeline: 'rihua' });
    blackboard.saveBudgets(NODE_BUDGETS);
    blackboard.appendLedgerLine({
      ts: new Date(0).toISOString(),
      node: 'scout',
      type: 'tool',
      name: 'list_reviews',
      tokens: 0,
      costCNY: 0,
      latencyMs: 3,
      status: 'ok',
    });

    const snapshot = readTaskSnapshot(rootDir, 'task-1');
    const scout = snapshot?.usage.find((item) => item.node === 'scout');
    expect(scout?.toolCalls).toBe(1);
    expect(scout?.limit?.toolCalls).toBe(NODE_BUDGETS.scout.toolCalls);
    expect(snapshot?.globalBudget.llmCalls).toBeGreaterThan(0);
  });

  it('产物读取限任务目录内，穿越被拒', () => {
    blackboard.initState('task-1', { pipeline: 'rihua' });
    blackboard.writeFile('plan', 'plan.json', '{"ok":true}\n');

    expect(readArtifact(rootDir, 'task-1', 'plan.json').content).toContain('"ok"');
    expect(() => readArtifact(rootDir, 'task-1', '../../package.json')).toThrow(ArtifactPathError);
    expect(() => readArtifact(rootDir, 'task-1', 'missing.json')).toThrow(ArtifactPathError);
  });

  it('快照暴露输入/输出 tokens、cacheRead 与缓存命中率', () => {
    blackboard.initState('task-1', { pipeline: 'rihua' });
    blackboard.appendLedgerLine({
      ts: new Date(0).toISOString(),
      node: 'plan',
      type: 'llm',
      name: 'plan.complete',
      tokens: 1_000,
      costCNY: 0.02,
      latencyMs: 5,
      status: 'ok',
      cacheRead: 200,
      inputTokens: 700,
      outputTokens: 100,
    });

    const snapshot = readTaskSnapshot(rootDir, 'task-1');
    expect(snapshot?.globalUsage.inputTokens).toBe(700);
    expect(snapshot?.globalUsage.outputTokens).toBe(100);
    expect(snapshot?.globalUsage.cacheRead).toBe(200);
    // 200 / (700 + 200)
    expect(snapshot?.globalUsage.cacheHitRate).toBeCloseTo(200 / 900);
    const plan = snapshot?.usage.find((item) => item.node === 'plan');
    expect(plan?.inputTokens).toBe(700);
    expect(plan?.cacheHitRate).toBeCloseTo(200 / 900);
  });

  it('旧账本行无输入字段时命中率为 null（无数据，不冒充 0%）', () => {
    blackboard.initState('task-1', { pipeline: 'rihua' });
    blackboard.appendLedgerLine({
      ts: new Date(0).toISOString(),
      node: 'plan',
      type: 'llm',
      name: 'plan.call',
      tokens: 500,
      costCNY: 0.01,
      latencyMs: 3,
      status: 'ok',
    });

    const snapshot = readTaskSnapshot(rootDir, 'task-1');
    expect(snapshot?.globalUsage.inputTokens).toBe(0);
    expect(snapshot?.globalUsage.cacheHitRate).toBeNull();
  });
});
