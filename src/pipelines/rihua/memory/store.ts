import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  MEMORY_AUDIT_FILE,
  MEMORY_DIR,
  MEMORY_ENTRIES_FILE,
} from '../constants.js';
import {
  MemoryAuditLineSchema,
  MemoryEntrySchema,
  type MemoryAuditLine,
  type MemoryEntry,
} from '../types.js';

/**
 * 长期记忆 store（架构 §8.3）：tasks/_memory/<pipeline>/ 下的文件式存储。
 * 职责：读条目（坏行跳过）、原子写、同 scope+key 合并与时态失效（R-MEM-03）、audit 追加。
 * 不做任何校验之外的判断；单写者串行（R-MEM-02），多进程并发写明确不支持。
 */

/** 规范化主题键：小写、去空白与标点，保留汉字与字母数字。 */
export function normalizeKey(text: string): string {
  return text.trim().toLowerCase().replace(/[^\p{Script=Han}\w]+/gu, '');
}

/** 条目 id = mem-<sha1(scope.category|kind|key|text) 前 8 位>（架构 §8.3）。 */
export function memoryIdOf(scopeCategory: string, kind: string, key: string, text: string): string {
  const digest = createHash('sha1').update(`${scopeCategory}|${kind}|${key}|${text}`).digest('hex');
  return `mem-${digest.slice(0, 8)}`;
}

export class MemoryStore {
  readonly dir: string;
  private readonly entriesPath: string;
  private readonly auditPath: string;

  constructor(rootDir: string, pipeline: string) {
    this.dir = path.join(rootDir, MEMORY_DIR, pipeline);
    fs.mkdirSync(this.dir, { recursive: true });
    this.entriesPath = path.join(this.dir, MEMORY_ENTRIES_FILE);
    this.auditPath = path.join(this.dir, MEMORY_AUDIT_FILE);
  }

  /** 全量读取（含已失效条目）；坏行跳过并返回计数，不阻断召回（架构 §8.3 失败处置）。 */
  readEntries(): { entries: MemoryEntry[]; badLines: number } {
    if (!fs.existsSync(this.entriesPath)) return { entries: [], badLines: 0 };
    const lines = fs
      .readFileSync(this.entriesPath, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0);
    const entries: MemoryEntry[] = [];
    let badLines = 0;
    for (const line of lines) {
      try {
        entries.push(MemoryEntrySchema.parse(JSON.parse(line)));
      } catch {
        badLines += 1;
      }
    }
    return { entries, badLines };
  }

  /** 原子写（临时文件 + rename，架构 §8.3 写入路径第 5 步）。 */
  saveEntries(entries: readonly MemoryEntry[]): void {
    const tmp = `${this.entriesPath}.tmp`;
    const body = entries.map((entry) => JSON.stringify(entry)).join('\n');
    fs.writeFileSync(tmp, entries.length > 0 ? `${body}\n` : '', 'utf8');
    fs.renameSync(tmp, this.entriesPath);
  }

  appendAudit(line: Omit<MemoryAuditLine, 'v'>): void {
    const parsed = MemoryAuditLineSchema.parse({ v: 1, ...line });
    fs.appendFileSync(this.auditPath, `${JSON.stringify(parsed)}\n`, 'utf8');
  }

  /**
   * 合并 + 时态失效（架构 §8.3 写入路径第 4 步 / R-MEM-03）：
   * 同 scope.category + 规范化 key 的有效条目全部 validTo=now、supersededBy=新 id；
   * 新条目 supersedes 记旧 ids；同 id 已存在则跳过（幂等）。
   */
  applyNewEntries(
    newEntries: readonly MemoryEntry[],
    nowIso: string,
  ): { written: MemoryEntry[]; skipped: number; supersededCount: number } {
    const { entries } = this.readEntries();
    const written: MemoryEntry[] = [];
    let skipped = 0;
    let supersededCount = 0;

    for (const incoming of newEntries) {
      if (entries.some((entry) => entry.id === incoming.id)) {
        skipped += 1;
        continue;
      }
      const newKey = normalizeKey(incoming.key);
      const nowStale: MemoryEntry[] = [];
      for (const entry of entries) {
        if (
          entry.validTo !== null ||
          entry.scope.category !== incoming.scope.category ||
          normalizeKey(entry.key) !== newKey
        ) {
          continue;
        }
        entry.validTo = nowIso;
        entry.supersededBy = incoming.id;
        nowStale.push(entry);
      }
      supersededCount += nowStale.length;
      written.push({ ...incoming, supersedes: nowStale.map((entry) => entry.id) });
      entries.push({ ...incoming, supersedes: nowStale.map((entry) => entry.id) });
    }

    if (written.length > 0 || supersededCount > 0) this.saveEntries(entries);
    return { written, skipped, supersededCount };
  }
}
