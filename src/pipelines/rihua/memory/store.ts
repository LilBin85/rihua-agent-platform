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
 * 职责：读条目（坏行跳过）、原子写、写时合并（add/update/delete）与时态失效（R-MEM-03）、audit 追加。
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

/** 一次写入的合并决策（M8-2 / ADR 0017）：新增 / 修正 / 推翻已有条目。 */
export interface ConsolidationInput {
  readonly adds: readonly MemoryEntry[];
  readonly updates: readonly { targetId: string; entry: MemoryEntry }[];
  readonly deletes: readonly { targetId: string }[];
}

export interface ConsolidationOutcome {
  readonly added: MemoryEntry[];
  readonly updatedIds: string[];
  readonly deletedIds: string[];
  readonly skipped: number;
  readonly supersededCount: number;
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
   * 写时合并（架构 §8.3 写入路径第 4 步 / R-MEM-03 / M8-2）：
   * - `add`：同 `scope.category + 规范化 key` 的有效条目全部 `validTo=now`、`supersededBy=新 id`；
   *   新条目 `supersedes=[旧 ids]`；同 id 已存在则跳过（幂等）；
   * - `update`：目标条目失效并把新条目挂上去（新 id 与目标相同时跳过）；
   * - `delete`：目标条目失效，不设 `supersededBy`（无后继），原由由调用方写 audit；
   * - 全部决策合并为**一次**原子写；违反前置条件（目标不存在/已失效）抛错（编程错误，R-ERR-01 Fatal）。
   */
  applyConsolidation(input: ConsolidationInput, nowIso: string): ConsolidationOutcome {
    const { entries } = this.readEntries();
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    const added: MemoryEntry[] = [];
    const updatedIds: string[] = [];
    const deletedIds: string[] = [];
    let skipped = 0;
    let supersededCount = 0;

    const supersedeSameKey = (entry: MemoryEntry): string[] => {
      const key = normalizeKey(entry.key);
      const stale: string[] = [];
      for (const candidate of entries) {
        if (candidate.validTo !== null || candidate.id === entry.id) continue;
        if (candidate.scope.category !== entry.scope.category) continue;
        if (normalizeKey(candidate.key) !== key) continue;
        candidate.validTo = nowIso;
        candidate.supersededBy = entry.id;
        stale.push(candidate.id);
      }
      supersededCount += stale.length;
      return stale;
    };

    for (const { targetId } of input.deletes) {
      const target = byId.get(targetId);
      if (target === undefined || target.validTo !== null) {
        throw new Error(`记忆删除目标不存在或已失效：${targetId}`);
      }
      target.validTo = nowIso;
      deletedIds.push(targetId);
      supersededCount += 1;
    }

    for (const { targetId, entry } of input.updates) {
      const target = byId.get(targetId);
      if (target === undefined || target.validTo !== null) {
        throw new Error(`记忆更新目标不存在或已失效：${targetId}`);
      }
      if (entries.some((candidate) => candidate.id === entry.id && candidate.validTo === null)) {
        skipped += 1;
        continue;
      }
      const stale = supersedeSameKey(entry);
      if (!stale.includes(targetId)) {
        target.validTo = nowIso;
        target.supersededBy = entry.id;
        supersededCount += 1;
        stale.push(targetId);
      }
      const written: MemoryEntry = { ...entry, supersedes: [...new Set(stale)] };
      entries.push(written);
      updatedIds.push(written.id);
    }

    for (const entry of input.adds) {
      if (entries.some((candidate) => candidate.id === entry.id)) {
        skipped += 1;
        continue;
      }
      const written: MemoryEntry = { ...entry, supersedes: supersedeSameKey(entry) };
      entries.push(written);
      added.push(written);
    }

    if (added.length + updatedIds.length + deletedIds.length + supersededCount > 0) {
      this.saveEntries(entries);
    }
    return { added, updatedIds, deletedIds, skipped, supersededCount };
  }
}
