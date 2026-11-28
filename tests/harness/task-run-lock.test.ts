import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ReviewSchema } from '../../src/pipelines/rihua/types.js';
import { RIHUA_LAYOUT, REVIEWS_FILE } from '../../src/pipelines/rihua/constants.js';
import { Blackboard, systemClock } from '../../src/core/blackboard.js';
import { TASK_LOCK_FILE, TASK_RUN_LOCK_FILE } from '../../src/core/constants.js';
import { Ledger } from '../../src/core/ledger.js';
import {
  TaskLockError,
  acquireTaskRunLockSync,
} from '../../src/core/harness/task-lock.js';
import { createPlanNode } from '../../src/pipelines/rihua/nodes/plan.js';
import { runResearch, type NodeDefinition } from '../../src/pipelines/rihua/state-machine.js';
import { runChatbi } from '../../src/pipelines/chatbi/state-machine.js';
import type { LlmProvider } from '../../src/core/types.js';
import { createPlanProvider } from '../helpers/fake-llm-provider.js';
import {
  createStubAnalystNode,
  createStubCriticNode,
  createStubDesignerNode,
} from '../helpers/stub-nodes.js';

/** M7-11：任务执行级互斥锁（`.run.lock`）与账本短锁（`.task.lock`）的分工。 */

const TOPIC = '洗衣凝珠在年轻家庭市场的产品机会';
const FAST_LOCK = { timeoutMs: 50, retryMs: 5, writeGraceMs: 20 } as const;

let rootDir: string;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-11-run-lock-'));
});

afterEach(() => {
  fs.rmSync(rootDir, { recursive: true, force: true });
});

function lockPathOf(taskId: string, fileName: string): string {
  return path.join(rootDir, taskId, fileName);
}

/** 只占位不采集的 Scout 桩：跑通编排器但不产生真实数据。 */
function createStubScoutNode(): NodeDefinition {
  return {
    name: 'scout',
    dataSchema: ReviewSchema.array(),
    run: async (ctx) => {
      const startedMs = ctx.clock.now();
      ctx.blackboard.writeJsonl('scout', REVIEWS_FILE, []);
      return {
        node: 'scout',
        status: 'ok',
        data: [],
        usage: ctx.ledger.usageOf('scout', ctx.clock.now() - startedMs),
      };
    },
  };
}

function nodes(): NodeDefinition[] {
  return [
    createPlanNode({ provider: createPlanProvider() }),
    createStubScoutNode(),
    createStubAnalystNode(),
    createStubDesignerNode(),
    createStubCriticNode(),
  ];
}

describe('任务执行级互斥锁（M7-11）', () => {
  it('同名任务第二次获取立即超时，并给出可读原因', () => {
    const handle = acquireTaskRunLockSync(path.join(rootDir, 'task-1'), FAST_LOCK);
    try {
      let error: unknown;
      try {
        acquireTaskRunLockSync(path.join(rootDir, 'task-1'), FAST_LOCK);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(TaskLockError);
      expect((error as TaskLockError).code).toBe('LOCK_TIMEOUT');
    } finally {
      handle.release();
    }
  });

  it('释放后同一任务可重新获取，且不留锁文件', () => {
    const taskDir = path.join(rootDir, 'task-2');
    acquireTaskRunLockSync(taskDir, FAST_LOCK).release();

    expect(fs.existsSync(lockPathOf('task-2', TASK_RUN_LOCK_FILE))).toBe(false);
    acquireTaskRunLockSync(taskDir, FAST_LOCK).release();
  });

  it('同机已退出进程的锁可被回收', () => {
    const taskDir = path.join(rootDir, 'task-3');
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(
      lockPathOf('task-3', TASK_RUN_LOCK_FILE),
      `${JSON.stringify({
        pid: 999_999,
        hostname: os.hostname(),
        createdAtMs: Date.now(),
        token: 'stale-token',
      })}\n`,
      'utf8',
    );

    const handle = acquireTaskRunLockSync(taskDir, {
      ...FAST_LOCK,
      isProcessAlive: () => 'dead',
    });
    handle.release();
    expect(fs.existsSync(lockPathOf('task-3', TASK_RUN_LOCK_FILE))).toBe(false);
  });

  it('执行锁与账本短锁物理分立：持仓期间账本仍可正常预扣（不自锁）', async () => {
    const taskDir = path.join(rootDir, 'task-4');
    const handle = acquireTaskRunLockSync(taskDir, FAST_LOCK);
    try {
      const board = Blackboard.open(rootDir, 'task-4', RIHUA_LAYOUT, systemClock);
      board.initState('task-4');
      const ledger = new Ledger(board, systemClock, {
        scout: { tokens: 1_000, toolCalls: 1, llmCalls: 1, wallclockMs: 1_000 },
      });
      await expect(
        ledger.reserveToolAttempt({ node: 'scout', runId: 'r', toolCallId: 'c', name: 'list_reviews' }),
      ).resolves.toMatchObject({ kind: 'tool' });
      expect(fs.existsSync(lockPathOf('task-4', TASK_LOCK_FILE))).toBe(false);
    } finally {
      handle.release();
    }
  });

  it('runResearch：同 taskId 被其他进程持锁时拒绝执行；释放后可正常跑完且不留锁', async () => {
    const taskId = 'task-5';
    const held = acquireTaskRunLockSync(path.join(rootDir, taskId), FAST_LOCK);
    try {
      await expect(
        runResearch({ rootDir, taskId, topic: TOPIC, nodes: nodes(), lockOptions: FAST_LOCK }),
      ).rejects.toBeInstanceOf(TaskLockError);
    } finally {
      held.release();
    }

    const state = await runResearch({
      rootDir,
      taskId,
      topic: TOPIC,
      nodes: nodes(),
      lockOptions: FAST_LOCK,
    });
    expect(state.state).toBe('DONE');
    expect(fs.existsSync(lockPathOf(taskId, TASK_RUN_LOCK_FILE))).toBe(false);
  });

  it('runChatbi：同 taskId 被其他进程持锁时拒绝执行', async () => {
    const taskId = 'task-6';
    const held = acquireTaskRunLockSync(path.join(rootDir, taskId), FAST_LOCK);
    const neverCalled: LlmProvider = {
      name: 'never',
      chat: () => {
        throw new Error('锁准入失败时不应触达 provider');
      },
    };
    try {
      await expect(
        runChatbi({
          rootDir,
          taskId,
          question: '2025年销量是多少',
          provider: neverCalled,
          toolset: {
            searchMetrics: () => ({ metrics: [] }),
            describeMetric: () => ({}),
            queryMetric: () => {
              throw new Error('锁准入失败时不应触达工具集');
            },
          },
          catalog: [],
          lockOptions: FAST_LOCK,
        }),
      ).rejects.toBeInstanceOf(TaskLockError);
    } finally {
      held.release();
    }
  });
});
