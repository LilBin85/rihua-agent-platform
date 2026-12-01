import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Blackboard } from '../src/core/blackboard.js';
import type { PipelineLayout } from '../src/core/pipeline.js';
import { fakeClock } from './helpers/clock.js';

const TASK_SUBDIRS = ['raw', 'analysis', 'design', 'review', 'memory'] as const;
const PLAN_FILE = 'plan.json';

const TEST_LAYOUT: PipelineLayout = {
  taskSubdirs: [...TASK_SUBDIRS, 'route'],
  nodeWriteDir: {
    plan: '.',
    scout: 'raw',
    analyst: 'analysis',
    designer: 'design',
    critic: 'review',
    finalize: '.',
    memory: 'memory',
    route: 'route',
  },
  initialState: 'INIT',
  terminalStates: ['CLARIFYING', 'DONE', 'FAILED', 'CANCELLED'],
};

describe('blackboard 目录布局与落盘（架构 §8.1/§8.2）', () => {
  let rootDir: string;
  let blackboard: Blackboard;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-bb-'));
    blackboard = Blackboard.open(rootDir, 'task-1', TEST_LAYOUT, fakeClock());
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('建任务时五区一次建齐', () => {
    for (const sub of TASK_SUBDIRS) {
      expect(fs.existsSync(path.join(blackboard.taskDir, sub))).toBe(true);
    }
  });

  it('单写者：每个节点的落点只在自己目录内', () => {
    expect(blackboard.relativePathFor('plan', PLAN_FILE)).toBe('plan.json');
    expect(blackboard.relativePathFor('scout', 'reviews.jsonl')).toBe('raw/reviews.jsonl');
    expect(blackboard.relativePathFor('analyst', 'insights.md')).toBe('analysis/insights.md');
    expect(blackboard.relativePathFor('designer', 'prd.md')).toBe('design/prd.md');
    expect(blackboard.relativePathFor('critic', 'review.md')).toBe('review/review.md');
  });

  it('JSONL 往返读取', () => {
    blackboard.writeJsonl('scout', 'reviews.jsonl', [{ a: 1 }, { a: 2 }]);
    expect(blackboard.readJsonl<{ a: number }>('scout', 'reviews.jsonl')).toEqual([
      { a: 1 },
      { a: 2 },
    ]);
  });

  it('state.json 往返，checkpoint 可缺省', () => {
    const state = blackboard.initState('task-1');
    expect(state.state).toBe('INIT');
    expect(state.checkpoints).toEqual({});

    blackboard.saveState({
      ...state,
      state: 'COLLECTING',
      checkpoints: {
        plan: {
          node: 'plan',
          round: 1,
          status: 'ok',
          outputPath: 'plan.json',
          usage: { tokens: 0, toolCalls: 0, costCNY: 0, wallclockMs: 1 },
          updatedAt: state.updatedAt,
        },
      },
    });

    const reloaded = blackboard.loadState();
    expect(reloaded?.state).toBe('COLLECTING');
    expect(reloaded?.checkpoints.plan?.outputPath).toBe('plan.json');
    expect(reloaded?.checkpoints.scout).toBeUndefined();
  });

  it('事件带 v 版本号写入 events.jsonl，与 ledger 分离（纪律 §14 裁决 #10）', () => {
    blackboard.appendEvent({
      v: 1,
      ts: new Date(1_700_000_000_000).toISOString(),
      name: 'state.transition',
      taskId: 'task-1',
      node: 'plan',
      round: 1,
      from: 'INIT',
      to: 'PLANNING',
      guards: { status: true, budget: true, schema: true, wallclock: true },
    });

    const events = blackboard.readEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.v).toBe(1);
    expect(events[0]?.from).toBe('INIT');
    expect(fs.existsSync(blackboard.ledgerPath)).toBe(false);
    expect(fs.existsSync(blackboard.tracePath)).toBe(false);
  });

  it('M7-11：writeJsonl 覆盖写为原子替换，内容完整且不留临时文件', () => {
    blackboard.writeJsonl('scout', 'reviews.jsonl', [{ a: 1 }, { a: 2 }, { a: 3 }]);
    blackboard.writeJsonl('scout', 'reviews.jsonl', [{ a: 9 }]);

    expect(blackboard.readJsonl<{ a: number }>('scout', 'reviews.jsonl')).toEqual([{ a: 9 }]);
    const leftovers = fs
      .readdirSync(path.join(blackboard.taskDir, 'raw'))
      .filter((name) => name.includes('.tmp-'));
    expect(leftovers).toEqual([]);
  });

  it('M7-11：writeFile 是整体替换而非追加', () => {
    blackboard.writeFile('analyst', 'insights.md', '第一版\n');
    blackboard.writeFile('analyst', 'insights.md', '第二版\n');
    expect(blackboard.readFile('analyst', 'insights.md')).toBe('第二版\n');
  });

  it('M7-11：写入失败时清理临时文件并抛原始错误', () => {
    // 目标路径已是目录：rename 必然失败，用来验证临时文件被清理、错误不被吞
    const target = path.join(blackboard.taskDir, 'raw', 'blocked.json');
    fs.mkdirSync(target, { recursive: true });

    expect(() => blackboard.writeFile('scout', 'blocked.json', '{}')).toThrow();
    const leftovers = fs
      .readdirSync(path.join(blackboard.taskDir, 'raw'))
      .filter((name) => name.includes('.tmp-'));
    expect(leftovers).toEqual([]);
    expect(fs.statSync(target).isDirectory()).toBe(true);
  });

  it('M7-6：blackboard 暴露 taskId，appendTrace/readTraceEntries 往返且与 events/ledger 物理隔离', () => {
    expect(blackboard.taskId).toBe('task-1');
    expect(blackboard.readTraceEntries()).toEqual([]);
    expect(fs.existsSync(blackboard.tracePath)).toBe(false);

    blackboard.appendTrace({
      schemaVersion: 1,
      ts: new Date(1_700_000_000_000).toISOString(),
      taskId: blackboard.taskId,
      node: 'plan',
      runId: 'run-bb-1',
      round: 1,
      kind: 'agent.start',
      modelId: 'glm-5.3-flash',
      thinkingLevel: 'low',
    });

    const entries = blackboard.readTraceEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      schemaVersion: 1,
      taskId: 'task-1',
      node: 'plan',
      runId: 'run-bb-1',
      kind: 'agent.start',
    });
    expect(fs.existsSync(blackboard.eventsPath)).toBe(false);
    expect(fs.existsSync(blackboard.ledgerPath)).toBe(false);
  });
});
