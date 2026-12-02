import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 脚本入口判定：`node/tsx <file>` 直接运行时为 true，被 import 时为 false。
 * 传入调用方的 `import.meta.url`（不能取本文件的——那样永远只匹配本文件）。
 */
export function isDirectRun(moduleUrl: string): boolean {
  const entry = process.argv[1];
  return entry !== undefined && path.resolve(entry) === fileURLToPath(moduleUrl);
}
