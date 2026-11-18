import type { Clock } from './blackboard.js';
import { LLM_RETRY_DELAYS_MS, TOOL_RETRY_LIMIT, TOOL_TIMEOUT_MS } from './constants.js';

/**
 * 重试与超时工具（架构 §9.3 网络退避 / §9.4 工具超时）。
 *
 * 关键约束（M2-8）：等待必须走注入的 Clock.sleep，测试用假时钟推进并记录退避序列，
 * 禁止在测试里真等 2s/4s/8s；超时用可被 vi.useFakeTimers 接管的 setTimeout。
 */

export class TimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`操作超时（${timeoutMs}ms）`);
    this.name = 'TimeoutError';
  }
}

export interface RetryEvent {
  attempt: number;
  delayMs: number;
  error: string;
}

export interface RetryOptions {
  clock: Clock;
  delaysMs?: readonly number[];
  onRetry?: (event: RetryEvent) => void;
}

/**
 * 指数退避重试（默认 2s / 4s / 8s，共 3 次重试 = 至多 4 次尝试）。
 * 全部失败时把最后一次错误原样上抛，由调用方决定降级（R-ERR-04）。
 */
export async function retryWithBackoff<T>(
  operation: () => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  const delays = options.delaysMs ?? LLM_RETRY_DELAYS_MS;
  let attempt = 0;

  for (;;) {
    try {
      return await operation();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt >= delays.length) throw error;
      const delayMs = delays[attempt] ?? 0;
      attempt += 1;
      options.onRetry?.({ attempt, delayMs, error: message });
      await options.clock.sleep(delayMs);
    }
  }
}

/** 给异步操作加超时；超时抛 TimeoutError，由调用方决定重试或标记不可用。 */
export async function withTimeout<T>(operation: () => Promise<T>, timeoutMs: number): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new TimeoutError(timeoutMs)), timeoutMs);
    operation().then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

export interface ToolCallOptions {
  timeoutMs?: number;
  retryLimit?: number;
}

/**
 * 工具调用兜底：超时 10s → 重试 1 次 → 仍失败上抛，由 Scout 标记该数据源不可用并记 gap
 * （架构 §9.4：单次工具调用超时，重试 1 次 → 失败则该源标记 unavailable）。
 */
export async function callToolWithTimeout<T>(
  operation: () => Promise<T>,
  options: ToolCallOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? TOOL_TIMEOUT_MS;
  const retryLimit = options.retryLimit ?? TOOL_RETRY_LIMIT;

  for (let attempt = 0; ; attempt += 1) {
    try {
      return await withTimeout(operation, timeoutMs);
    } catch (error) {
      if (!(error instanceof TimeoutError) || attempt >= retryLimit) throw error;
    }
  }
}
