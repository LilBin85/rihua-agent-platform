import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  TASK_LOCK_FILE,
  TASK_LOCK_RETRY_MS,
  TASK_LOCK_TIMEOUT_MS,
  TASK_LOCK_WRITE_GRACE_MS,
  TASK_RUN_LOCK_FILE,
} from '../constants.js';

/**
 * 单任务跨进程排他短锁（M7-1）：
 * - 通过 `fs.openSync(lockPath, 'wx')` 原子排他建锁，写入元数据后立即关闭文件句柄，
 *   避免 Windows 下打开句柄阻塞其他进程读取锁元数据；
 * - 仅当确认同机持有进程已退出（`ESRCH`）时原子重命名并清理过期锁；
 * - 跨主机、锁文件超宽限期仍损坏或持有者存活状态未知时一律 fail closed 抛错；
 * - 调用方严禁跨网络等待持锁，锁仅覆盖本地投影检查与单行日志追加。
 */

export type ProcessLiveness = 'alive' | 'dead' | 'unknown';

export type TaskLockErrorCode =
  | 'LOCK_TIMEOUT'
  | 'LOCK_CORRUPTED'
  | 'LOCK_FOREIGN_HOST'
  | 'LOCK_UNKNOWN_OWNER'
  | 'LOCK_IO_ERROR';

export class TaskLockError extends Error {
  constructor(
    readonly code: TaskLockErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'TaskLockError';
  }
}

const TaskLockMetadataSchema = z.object({
  pid: z.number().int().positive(),
  hostname: z.string().min(1),
  createdAtMs: z.number().nonnegative(),
  token: z.string().min(1),
});

export type TaskLockMetadata = z.infer<typeof TaskLockMetadataSchema>;

export interface TaskLockHandle {
  readonly lockPath: string;
  readonly token: string;
  release(): void;
}

export interface TaskLockOptions {
  readonly timeoutMs?: number;
  readonly retryMs?: number;
  readonly writeGraceMs?: number;
  readonly hostname?: string;
  readonly pid?: number;
  readonly now?: () => number;
  readonly isProcessAlive?: (pid: number) => ProcessLiveness;
  /** 锁文件名（默认 `.task.lock`）；M7-5 业务会话复用同一算法但使用 `.session.lock`。 */
  readonly lockFileName?: string;
}

/** 同机进程存活探测：`EPERM` 仍视为进程存在，仅 `ESRCH` 确证进程已退出。 */
export function detectProcessLiveness(pid: number): ProcessLiveness {
  if (!Number.isInteger(pid) || pid <= 0) return 'unknown';
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ESRCH') return 'dead';
    if (code === 'EPERM') return 'alive';
    return 'unknown';
  }
}

type AcquireAttempt =
  | { readonly kind: 'acquired'; readonly handle: TaskLockHandle }
  | { readonly kind: 'retry_now' }
  | { readonly kind: 'wait' };

function releaseLockFile(lockPath: string, token: string): void {
  try {
    if (!fs.existsSync(lockPath)) return;
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed = TaskLockMetadataSchema.safeParse(JSON.parse(raw));
    if (parsed.success && parsed.data.token !== token) {
      // 锁已被其他持有者接管，绝不误删他人锁文件
      return;
    }
    fs.unlinkSync(lockPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') return;
    throw error;
  }
}

function tryEvictDeadOwnerLock(lockPath: string, expectedToken: string, currentPid: number): void {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed = TaskLockMetadataSchema.safeParse(JSON.parse(raw));
    if (!parsed.success || parsed.data.token !== expectedToken) {
      return;
    }
    const staleTmp = `${lockPath}.stale-${currentPid}-${randomUUID()}`;
    fs.renameSync(lockPath, staleTmp);
    try {
      fs.unlinkSync(staleTmp);
    } catch {
      // 临时过期文件已被移除或无碍主锁重获
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'EPERM' || code === 'EACCES') {
      // 并发竞争者已完成清理，下一轮直接重试建锁即可
      return;
    }
    throw new TaskLockError('LOCK_IO_ERROR', `清理已退出进程的任务锁失败：${lockPath}`, {
      cause: error,
    });
  }
}

function tryAcquireOnce(
  taskDir: string,
  resolved: {
    readonly writeGraceMs: number;
    readonly hostname: string;
    readonly pid: number;
    readonly now: () => number;
    readonly isProcessAlive: (pid: number) => ProcessLiveness;
    readonly lockFileName: string;
  },
): AcquireAttempt {
  fs.mkdirSync(taskDir, { recursive: true });
  const lockPath = path.join(taskDir, resolved.lockFileName);
  const token = randomUUID();
  const metadata: TaskLockMetadata = {
    pid: resolved.pid,
    hostname: resolved.hostname,
    createdAtMs: resolved.now(),
    token,
  };

  try {
    const fd = fs.openSync(lockPath, 'wx');
    try {
      fs.writeFileSync(fd, `${JSON.stringify(metadata)}\n`, 'utf8');
    } catch (writeError) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭异常，继续清理半截锁文件
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // 忽略清理异常，抛出原始写错误
      }
      throw new TaskLockError('LOCK_IO_ERROR', `写入任务锁元数据失败：${lockPath}`, {
        cause: writeError,
      });
    }
    fs.closeSync(fd);

    let released = false;
    return {
      kind: 'acquired',
      handle: {
        lockPath,
        token,
        release(): void {
          if (released) return;
          released = true;
          releaseLockFile(lockPath, token);
        },
      },
    };
  } catch (openError) {
    if (openError instanceof TaskLockError) throw openError;
    const code = (openError as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'EEXIST') {
      throw new TaskLockError('LOCK_IO_ERROR', `无法创建任务锁：${lockPath}`, { cause: openError });
    }
  }

  let stat: fs.Stats;
  let raw: string;
  try {
    stat = fs.statSync(lockPath);
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (readError) {
    const code = (readError as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') return { kind: 'retry_now' };
    throw new TaskLockError('LOCK_IO_ERROR', `无法读取既有任务锁：${lockPath}`, {
      cause: readError,
    });
  }

  let parsedMetadata: TaskLockMetadata | null = null;
  if (raw.trim().length > 0) {
    try {
      const parsed = TaskLockMetadataSchema.safeParse(JSON.parse(raw));
      if (parsed.success) parsedMetadata = parsed.data;
    } catch {
      parsedMetadata = null;
    }
  }

  if (parsedMetadata === null) {
    const ageMs = Math.max(0, resolved.now() - stat.mtimeMs);
    if (ageMs <= resolved.writeGraceMs) {
      return { kind: 'wait' };
    }
    throw new TaskLockError(
      'LOCK_CORRUPTED',
      `任务锁文件损坏且无法确认持有进程已退出（fail closed）：${lockPath}`,
    );
  }

  if (parsedMetadata.hostname !== resolved.hostname) {
    throw new TaskLockError(
      'LOCK_FOREIGN_HOST',
      `任务锁由其他主机（${parsedMetadata.hostname}）持有，拒绝清理（fail closed）：${lockPath}`,
    );
  }

  const liveness = resolved.isProcessAlive(parsedMetadata.pid);
  if (liveness === 'unknown') {
    throw new TaskLockError(
      'LOCK_UNKNOWN_OWNER',
      `无法确认任务锁持有进程（pid=${parsedMetadata.pid}）存活状态（fail closed）：${lockPath}`,
    );
  }
  if (liveness === 'dead') {
    tryEvictDeadOwnerLock(lockPath, parsedMetadata.token, resolved.pid);
    return { kind: 'retry_now' };
  }
  return { kind: 'wait' };
}

function normalizeOptions(options: TaskLockOptions = {}) {
  return {
    timeoutMs: options.timeoutMs ?? TASK_LOCK_TIMEOUT_MS,
    retryMs: Math.max(1, options.retryMs ?? TASK_LOCK_RETRY_MS),
    writeGraceMs: options.writeGraceMs ?? TASK_LOCK_WRITE_GRACE_MS,
    hostname: options.hostname ?? os.hostname(),
    pid: options.pid ?? process.pid,
    now: options.now ?? (() => Date.now()),
    isProcessAlive: options.isProcessAlive ?? detectProcessLiveness,
    lockFileName: options.lockFileName ?? TASK_LOCK_FILE,
  };
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, ms);
}

/** 同步获取任务排他短锁；竞争等待超 `timeoutMs` 抛 `TaskLockError('LOCK_TIMEOUT')`。 */
export function acquireTaskLockSync(taskDir: string, options: TaskLockOptions = {}): TaskLockHandle {
  const resolved = normalizeOptions(options);
  const startedAt = resolved.now();
  let waitedMs = 0;

  for (;;) {
    const attempt = tryAcquireOnce(taskDir, resolved);
    if (attempt.kind === 'acquired') return attempt.handle;
    if (attempt.kind === 'retry_now') continue;

    const elapsedByClock = Math.max(0, resolved.now() - startedAt);
    const elapsed = Math.max(elapsedByClock, waitedMs);
    if (elapsed >= resolved.timeoutMs) {
      throw new TaskLockError(
        'LOCK_TIMEOUT',
        `获取任务锁超时（>${resolved.timeoutMs}ms）：${path.join(taskDir, resolved.lockFileName)}`,
      );
    }
    const stepMs = Math.min(resolved.retryMs, resolved.timeoutMs - elapsed);
    sleepSync(stepMs);
    waitedMs += stepMs;
  }
}

/** 在同步短锁保护下执行本地原子操作，确保异常时释放锁。 */
export function withTaskLockSync<T>(
  taskDir: string,
  fn: () => T,
  options: TaskLockOptions = {},
): T {
  const handle = acquireTaskLockSync(taskDir, options);
  try {
    return fn();
  } finally {
    handle.release();
  }
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** 异步退避获取任务排他短锁：竞争时让出事件循环，便于单进程并发协程排队竞争。 */
export async function acquireTaskLock(
  taskDir: string,
  options: TaskLockOptions = {},
  sleepFn: (ms: number) => Promise<void> = defaultSleep,
): Promise<TaskLockHandle> {
  const resolved = normalizeOptions(options);
  const startedAt = resolved.now();
  let waitedMs = 0;

  for (;;) {
    const attempt = tryAcquireOnce(taskDir, resolved);
    if (attempt.kind === 'acquired') return attempt.handle;
    if (attempt.kind === 'retry_now') continue;

    const elapsedByClock = Math.max(0, resolved.now() - startedAt);
    const elapsed = Math.max(elapsedByClock, waitedMs);
    if (elapsed >= resolved.timeoutMs) {
      throw new TaskLockError(
        'LOCK_TIMEOUT',
        `获取任务锁超时（>${resolved.timeoutMs}ms）：${path.join(taskDir, resolved.lockFileName)}`,
      );
    }
    const stepMs = Math.min(resolved.retryMs, resolved.timeoutMs - elapsed);
    await sleepFn(stepMs);
    waitedMs += stepMs;
  }
}

/** 在异步退避短锁保护下执行本地检查与日志追加（严禁在 `fn` 内等待网络请求）。 */
export async function withTaskLock<T>(
  taskDir: string,
  fn: () => T | Promise<T>,
  options: TaskLockOptions = {},
  sleepFn?: (ms: number) => Promise<void>,
): Promise<T> {
  const handle = await acquireTaskLock(taskDir, options, sleepFn);
  try {
    return await fn();
  } finally {
    handle.release();
  }
}

/**
 * 任务执行级互斥锁（M7-11）：`runResearch` / `runChatbi` / 评测 runner 在整段任务执行期间持有。
 *
 * 与账本短锁（`.task.lock`）**物理分立**——同进程内账本每次预扣都要抢 `.task.lock`，
 * 复用同一文件会让持锁任务在第一次记账时自我死锁。
 * 语义沿用既有 fail-closed 规则：只回收同机已退出进程的锁，跨主机/存活未知/损坏一律抛错。
 */
export function acquireTaskRunLockSync(
  taskDir: string,
  options: TaskLockOptions = {},
): TaskLockHandle {
  return acquireTaskLockSync(taskDir, { ...options, lockFileName: TASK_RUN_LOCK_FILE });
}

export async function withTaskRunLock<T>(
  taskDir: string,
  fn: () => T | Promise<T>,
  options: TaskLockOptions = {},
): Promise<T> {
  let handle: TaskLockHandle;
  try {
    handle = await acquireTaskLock(taskDir, { ...options, lockFileName: TASK_RUN_LOCK_FILE });
  } catch (error) {
    if (error instanceof TaskLockError && error.code === 'LOCK_TIMEOUT') {
      throw new TaskLockError(
        'LOCK_TIMEOUT',
        `任务 ${path.basename(taskDir)} 正在其他进程中执行，拒绝并发运行：${error.message}`,
        { cause: error },
      );
    }
    throw error;
  }
  try {
    return await fn();
  } finally {
    handle.release();
  }
}
