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

  it('原始 transcript（sessions/**）不作为产物预览，其它产物仍可读', () => {
    blackboard.initState('task-1', { pipeline: 'rihua' });
    blackboard.writeFile('plan', 'plan.json', '{"ok":true}\n');
    const { sessionFile } = blackboard.sessionFileFor('scout', 1, 'x');
    fs.writeFileSync(sessionFile, '{"role":"user"}\n', 'utf8');

    const transcript = path.relative(path.join(rootDir, 'task-1'), sessionFile).replace(/\\/g, '/');
    expect(transcript).toBe('sessions/scout/r1-x.jsonl');
    expect(() => readArtifact(rootDir, 'task-1', transcript)).toThrow(ArtifactPathError);
    expect(() => readArtifact(rootDir, 'task-1', 'sessions')).toThrow(ArtifactPathError);
    // Windows 分隔符与 ./ 前缀同样按 transcript 处理
    expect(() => readArtifact(rootDir, 'task-1', 'sessions\\scout\\r1-x.jsonl')).toThrow(ArtifactPathError);
    expect(() => readArtifact(rootDir, 'task-1', './sessions/scout/r1-x.jsonl')).toThrow(ArtifactPathError);

    // 非 sessions 首段的产物不受影响
    expect(readArtifact(rootDir, 'task-1', 'plan.json').content).toContain('"ok"');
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

  it('M7-1 分栏投影：区分实际 tokens/costCNY 与保守预扣 budgetTokens/estimatedCostCNY，兼容历史无预扣行', () => {
    blackboard.initState('task-1', { pipeline: 'rihua' });
    blackboard.saveBudgets(NODE_BUDGETS);

    // 1. 历史失败行（无 budgetTokens）：预算占用计 0
    blackboard.appendLedgerLine({
      ts: new Date(0).toISOString(),
      node: 'plan',
      type: 'llm',
      name: 'plan.legacy-failed',
      tokens: 0,
      costCNY: 0,
      latencyMs: 4,
      status: 'failed',
    });
    // 2. 新格式已结算估算失败行：实际 0，保守预扣 1800
    blackboard.appendLedgerLine({
      ts: new Date(1).toISOString(),
      node: 'plan',
      type: 'llm',
      name: 'plan.est-failed',
      tokens: 0,
      costCNY: 0,
      latencyMs: 12,
      status: 'failed',
      attemptId: 'att-settled-fail',
      budgetTokens: 1_800,
      usageEstimated: true,
      estimatedCostCNY: 0.0036,
    });
    // 3. 新格式正常超额行：预扣 1000，实际 1200 -> overrun=true
    blackboard.appendLedgerLine({
      ts: new Date(2).toISOString(),
      node: 'plan',
      type: 'llm',
      name: 'plan.overrun-ok',
      tokens: 1_200,
      costCNY: 0.0024,
      latencyMs: 20,
      status: 'ok',
      inputTokens: 900,
      outputTokens: 300,
      attemptId: 'att-settled-ok',
      budgetTokens: 1_000,
      usageEstimated: false,
      overrun: true,
    });
    // 4. 在途 dispatching 尚未写账本行 + 一行坏 requests.jsonl
    blackboard.appendRequestJournal({
      v: 1,
      ts: new Date(3).toISOString(),
      taskId: 'task-1',
      node: 'plan',
      runId: 'run-live',
      requestId: 'req-live',
      attemptId: 'att-inflight',
      state: 'reserved',
      modelId: 'glm-5.3-flash',
      estimatedInputTokens: 300,
      maxOutputTokens: 700,
      budgetTokens: 1_000,
      estimatedCostCNY: 0.002,
    });
    blackboard.appendRequestJournal({
      v: 1,
      ts: new Date(4).toISOString(),
      taskId: 'task-1',
      node: 'plan',
      runId: 'run-live',
      requestId: 'req-live',
      attemptId: 'att-inflight',
      state: 'dispatching',
    });
    fs.appendFileSync(blackboard.requestsPath, '{"broken-request":\n', 'utf8');

    const snapshot = readTaskSnapshot(rootDir, 'task-1');
    expect(snapshot).not.toBeNull();
    expect(snapshot?.skippedLines).toBe(1);
    // 实际用量仅含第 3 条已知值，绝不混入估算
    expect(snapshot?.globalUsage.tokens).toBe(1_200);
    expect(snapshot?.globalUsage.costCNY).toBeCloseTo(0.0024);
    // 预算占用 = 1800(新失败) + 1200(实际) + 1000(在途 dispatching) = 4000
    expect(snapshot?.globalUsage.budgetTokens).toBe(4_000);
    expect(snapshot?.globalUsage.estimatedCostCNY).toBeCloseTo(0.0056);
    expect(snapshot?.globalUsage.usageEstimatedCalls).toBe(2);
    expect(snapshot?.globalUsage.overrun).toBe(true);
    expect(snapshot?.globalUsage.llmCalls).toBe(4);

    const plan = snapshot?.usage.find((item) => item.node === 'plan');
    expect(plan?.budgetTokens).toBe(4_000);
    expect(plan?.overrun).toBe(true);
  });
});
