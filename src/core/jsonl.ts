import type { z } from 'zod';

/**
 * 逐行解析 JSONL：跳过空行，`JSON.parse` 失败或不符合契约的行计入 `invalidRows`。
 * 按 R-ERR-03 只计数不静默，由调用方决定如何写缺口。
 */
export function parseJsonl<T>(
  raw: string,
  schema: z.ZodType<T>,
): { readonly rows: T[]; readonly invalidRows: number } {
  const rows: T[] = [];
  let invalidRows = 0;
  for (const line of raw.split('\n')) {
    if (line.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      invalidRows += 1;
      continue;
    }
    const result = schema.safeParse(parsed);
    if (!result.success) {
      invalidRows += 1;
      continue;
    }
    rows.push(result.data);
  }
  return { rows, invalidRows };
}
