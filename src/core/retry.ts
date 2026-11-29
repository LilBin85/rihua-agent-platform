/**
 * 超时工具（架构 §9.4 工具超时）。
 *
 * 只保留实际在用的 `withTimeout`/`TimeoutError`：LLM 退避重试已由 Pi 的
 * `retrySettings`（structured-turn/scout）承接，工具重试由调用方按
 * `TOOL_RETRY_LIMIT` 显式写循环，`retryWithBackoff`/`callToolWithTimeout` 全仓零调用。
 */

export class TimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`操作超时（${timeoutMs}ms）`);
    this.name = 'TimeoutError';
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
