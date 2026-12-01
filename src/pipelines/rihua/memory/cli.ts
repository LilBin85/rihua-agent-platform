import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { MemoryEntrySchema, type MemoryEntry } from '../../../memory/types.js';

/**
 * `pnpm memory:list`（纪律附录 B）：查看长期记忆。
 *   --store <dir>  指定 store 目录（缺省 tasks/_memory/rihua）
 *   --all          含已失效条目（缺省只显示 validTo 为空的有效条目）
 * 只读，不写任何文件。
 */

function readFlag(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index === -1) return undefined;
  return argv[index + 1];
}

function main(): void {
  const argv = process.argv.slice(2);
  const storeDir = readFlag(argv, '--store') ?? path.join('tasks', '_memory', 'rihua');
  const showAll = argv.includes('--all');
  const entriesPath = path.join(storeDir, 'entries.jsonl');

  if (!existsSync(entriesPath)) {
    process.stdout.write(`长期记忆为空（${entriesPath} 不存在）\n`);
    return;
  }

  const entries: MemoryEntry[] = [];
  let badLines = 0;
  for (const line of readFileSync(entriesPath, 'utf8').split('\n')) {
    if (line.trim().length === 0) continue;
    try {
      entries.push(MemoryEntrySchema.parse(JSON.parse(line)));
    } catch {
      badLines += 1;
    }
  }

  const shown = showAll ? entries : entries.filter((entry) => entry.validTo === null);
  process.stdout.write(
    `store=${storeDir} 条目=${shown.length}${showAll ? '' : '（仅有效）'}${badLines > 0 ? ` 坏行=${badLines}` : ''}\n`,
  );
  for (const entry of shown) {
    const validity = entry.validTo === null ? '有效' : `已失效(${entry.validTo})`;
    process.stdout.write(
      [
        entry.id,
        entry.kind,
        entry.key,
        `scope=${entry.scope.category}`,
        `conf=${entry.confidence}`,
        `imp=${entry.importance}`,
        validity,
        entry.text,
      ].join(' | ') + '\n',
    );
  }
}

main();
