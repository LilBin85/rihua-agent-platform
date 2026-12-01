import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ReviewScoutToolset } from '../../src/agents/review-scout/index.js';
import { Blackboard, systemClock } from '../../src/core/blackboard.js';
import { TASK_LOCK_FILE, TASK_RUN_LOCK_FILE } from '../../src/core/constants.js';
import {
  TaskLockError,
  acquireTaskRunLockSync,
  withTaskRunLock,
} from '../../src/core/harness/task-lock.js';
import { Ledger } from '../../src/core/ledger.js';
import type { PipelineLayout } from '../../src/core/pipeline.js';
import {
  createSupervisorDryRunProvider,
  createUnavailableDataAnalystToolset,
  runSupervisorTask,
} from '../../src/supervisor/index.js';

/** M7-11：任务执行级互斥锁（`.run.lock`）与账本短锁（`.task.lock`）的分工。 */

const TOPIC = '调研洗衣凝珠在年轻家庭市场的产品痛点';
const FAST_LOCK = { timeoutMs: 50, retryMs: 5, writeGraceMs: 20 } as const;

const TEST_LAYOUT: PipelineLayout = {
  taskSubdirs: ['raw', 'sessions'],
  nodeWriteDir: {
    supervisor: '.',
    scout: 'raw',
  },
  initialState: 'INIT',
  terminalStates: ['DONE', 'FAILED'],
};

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

  it('执行锁与账本短锁物理分立：持锁期间账本仍可正常预扣（不自锁）', async () => {
    const taskDir = path.join(rootDir, 'task-4');
    const handle = acquireTaskRunLockSync(taskDir, FAST_LOCK);
    try {
      const board = Blackboard.open(rootDir, 'task-4', TEST_LAYOUT, systemClock);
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

  it('withTaskRunLock 并发进入同任务目录时拒绝第二次执行并清理 .run.lock', async () => {
    const taskDir = path.join(rootDir, 'task-5-fast');
    const held = acquireTaskRunLockSync(taskDir, FAST_LOCK);
    try {
      await expect(
        withTaskRunLock(taskDir, () => 'should-not-run', FAST_LOCK),
      ).rejects.toBeInstanceOf(TaskLockError);
    } finally {
      held.release();
    }

    const value = await withTaskRunLock(taskDir, () => 'ok', FAST_LOCK);
    expect(value).toBe('ok');
    expect(fs.existsSync(path.join(taskDir, TASK_RUN_LOCK_FILE))).toBe(false);
  });

  it('runSupervisorTask：执行期间独占 .run.lock 并拦截同 taskId 并发，结束后清理锁文件', async () => {
    const taskId = 'task-sup-active';
    let concurrentDenied = false;
    const reviewScoutToolset: ReviewScoutToolset = {
      listReviews: () => {
        expect(fs.existsSync(lockPathOf(taskId, TASK_RUN_LOCK_FILE))).toBe(true);
        try {
          acquireTaskRunLockSync(path.join(rootDir, taskId), FAST_LOCK);
        } catch (error) {
          concurrentDenied = error instanceof TaskLockError && error.code === 'LOCK_TIMEOUT';
        }
        return {
          items: [
            {
              sourceId: 'jd-lock-1',
              platform: 'jd',
              category: '洗衣凝珠',
              rating: 2,
              text: '外膜溶解较慢',
            },
          ],
          total: 1,
        };
      },
    };

    const result = await runSupervisorTask({
      tasksDir: rootDir,
      taskId,
      input: TOPIC,
      dryRun: true,
      provider: createSupervisorDryRunProvider(),
      dataAnalystToolset: createUnavailableDataAnalystToolset('锁测试无需数仓'),
      reviewScoutToolset,
      enableMemory: false,
    });

    expect(result.state).toBe('DONE');
    expect(concurrentDenied).toBe(true);
    expect(fs.existsSync(lockPathOf(taskId, TASK_RUN_LOCK_FILE))).toBe(false);
  });

  it(
    'runSupervisorTask：同 taskId 被外部持锁时拒绝执行；释放后可正常跑完且不留锁',
    async () => {
      const taskId = 'task-sup-reject';
      const held = acquireTaskRunLockSync(path.join(rootDir, taskId), FAST_LOCK);
      const reviewScoutToolset: ReviewScoutToolset = {
        listReviews: () => ({
          items: [
            {
              sourceId: 'jd-lock-2',
              platform: 'jd',
              category: '洗衣凝珠',
              rating: 2,
              text: '快洗时外膜易残留',
            },
          ],
          total: 1,
        }),
      };

      try {
        await expect(
          runSupervisorTask({
            tasksDir: rootDir,
            taskId,
            input: TOPIC,
            dryRun: true,
            provider: createSupervisorDryRunProvider(),
            dataAnalystToolset: createUnavailableDataAnalystToolset('锁测试无需数仓'),
            reviewScoutToolset,
            enableMemory: false,
          }),
        ).rejects.toBeInstanceOf(TaskLockError);
      } finally {
        held.release();
      }

      const result = await runSupervisorTask({
        tasksDir: rootDir,
        taskId,
        input: TOPIC,
        dryRun: true,
        provider: createSupervisorDryRunProvider(),
        dataAnalystToolset: createUnavailableDataAnalystToolset('锁测试无需数仓'),
        reviewScoutToolset,
        enableMemory: false,
      });
      expect(result.state).toBe('DONE');
      expect(fs.existsSync(lockPathOf(taskId, TASK_RUN_LOCK_FILE))).toBe(false);
    },
    15_000,
  );
});
