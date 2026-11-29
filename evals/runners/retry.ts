/**
 * 评测入口的瞬态失败重试（M7 真实跑批 F4）：
 * 只重试链路抖动（断连/超时/5xx），绝不重试业务结果（DONE/degraded/DENIED/CLARIFYING）。
 * 生产编排不引用本模块；它只在 evals/ 内生效，重试必须换新任务目录（见 harness.evalTaskId）。
 */

const TRANSIENT_FAILURE =
  /UND_ERR_SOCKET|other side closed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|fetch failed|network.?error|server_busy|overloaded|429|502|503|504/i;

/** 重试前固定等待：给 keep-alive/中转连接一个重新建连的窗口。 */
export const EVAL_RETRY_DELAY_MS = 2_000;

export function isTransientFailureText(text: string): boolean {
  return TRANSIENT_FAILURE.test(text);
}

export function failureTextOf(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

export interface EvalAttemptOptions {
  readonly attempts: number;
  readonly delayMs?: number;
  readonly onRetry?: (info: { label: string; attempt: number; reason: string }) => void;
  /** 测试注入；缺省 setTimeout。 */
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface EvalAttemptResult<T> {
  readonly value: T;
  readonly attempts: number;
}

/**
 * 最多 attempts 次：抛错时只有瞬态文本才重试；返回值只有调用方判定可重试才重试。
 * 非瞬态抛错原样上抛，避免把业务错误/编程错误吞成“重试过”。
 */
export async function runEvalAttempts<T>(
  label: string,
  run: (attempt: number) => Promise<T>,
  isRetryable: (value: T) => boolean,
  options: EvalAttemptOptions,
): Promise<EvalAttemptResult<T>> {
  const attempts = Math.max(1, Math.floor(options.attempts));
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt += 1) {
    try {
      const value = await run(attempt);
      if (attempt < attempts && isRetryable(value)) {
        options.onRetry?.({ label, attempt, reason: '返回可重试的瞬态失败状态' });
        await sleep(options.delayMs ?? EVAL_RETRY_DELAY_MS);
        continue;
      }
      return { value, attempts: attempt };
    } catch (error) {
      const reason = failureTextOf(error);
      if (attempt < attempts && isTransientFailureText(reason)) {
        options.onRetry?.({ label, attempt, reason });
        await sleep(options.delayMs ?? EVAL_RETRY_DELAY_MS);
        continue;
      }
      throw error;
    }
  }
}
