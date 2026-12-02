import fs from 'node:fs';
import path from 'node:path';
import {
  DATA_QUERIES_FILE,
  DataQueriesFileSchema,
  type DataQueriesFile,
  type PersistedQueryRecord,
} from '../src/agents/data-analyst/index.js';

/** 读取任务产物 `data/queries.json`（不存在返回 undefined）。 */
export function readQueriesFile(taskDir: string): DataQueriesFile | undefined {
  const queriesPath = path.join(taskDir, 'data', DATA_QUERIES_FILE);
  if (!fs.existsSync(queriesPath)) return undefined;
  return DataQueriesFileSchema.parse(JSON.parse(fs.readFileSync(queriesPath, 'utf8')) as unknown);
}

/** 主查询：首个校验通过的查询；全部不通过时取末条。 */
export function primaryQueryOf(queriesFile: DataQueriesFile | undefined): PersistedQueryRecord | undefined {
  if (queriesFile === undefined || queriesFile.queries.length === 0) return undefined;
  return (
    queriesFile.queries.find((query) => query.validation.ok) ??
    queriesFile.queries[queriesFile.queries.length - 1]
  );
}
