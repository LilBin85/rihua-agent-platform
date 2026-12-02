import fs from 'node:fs';
import path from 'node:path';
import {
  EventSchema,
  TaskStateSchema,
  type PlatformEvent,
  type TaskState,
} from '../../src/core/types.js';

/** 读取 JSON 文件并按调用方 schema 解析。 */
function readJson<T>(filePath: string): T {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
}

/** 读取 JSONL 文件逐行过 Zod；文件不存在按空列表处理。 */
function readJsonl<T>(filePath: string, parse: (raw: unknown) => T): T[] {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => parse(JSON.parse(line) as unknown));
}

/** 读取任务目录下 events.jsonl（逐行过 Zod）。 */
export function readEvents(taskDir: string): PlatformEvent[] {
  return readJsonl(path.join(taskDir, 'events.jsonl'), (raw) => EventSchema.parse(raw));
}

/** 读取任务目录下 state.json（过 Zod）。 */
export function readState(taskDir: string): TaskState {
  return TaskStateSchema.parse(readJson(path.join(taskDir, 'state.json')));
}
