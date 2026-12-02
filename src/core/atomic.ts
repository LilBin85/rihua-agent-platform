import { randomUUID } from 'node:crypto';
import fs from 'node:fs';

/**
 * 同目录临时文件 + `rename` 原子替换（M7-11）：
 * 读者只会看到旧的完整版本或新的完整版本，崩溃/中断不可能留下半截文件。
 * `rename` 失败时清理临时文件并重抛原始错误；只承诺「无半截文件」，不承诺 fsync 级持久性。
 */
export function writeFileAtomicSync(file: string, content: string): void {
  const temporary = `${file}.tmp-${process.pid}-${randomUUID()}`;
  fs.writeFileSync(temporary, content, 'utf8');
  try {
    fs.renameSync(temporary, file);
  } catch (error) {
    try {
      fs.unlinkSync(temporary);
    } catch {
      // 忽略临时文件清理异常，保留原始重命名错误
    }
    throw error;
  }
}
