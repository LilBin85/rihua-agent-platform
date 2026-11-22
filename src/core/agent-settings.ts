import fs from 'node:fs';
import path from 'node:path';

/** Generic JSON document storage for local application configuration. */
export const DEFAULT_SETTINGS_FILE = path.resolve(process.cwd(), '.panel-data', 'agent-settings.json');

export function readJsonDocument(filePath = DEFAULT_SETTINGS_FILE): unknown {
  const file = path.resolve(filePath);
  if (!fs.existsSync(file)) return {};
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
  } catch (error) {
    throw new Error(`设置文件解析失败：${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

export function writeJsonDocument(filePath: string, document: unknown): void {
  const file = path.resolve(filePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
  fs.renameSync(temporary, file);
}
