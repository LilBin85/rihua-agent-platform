import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import type { CompiledQuery } from './compile.js';

/**
 * 受控执行（M4-3）：只执行编译器产出的 SQL 与参数，不提供任意 SQL 入口。
 */

export interface QueryResult {
  rows: Record<string, unknown>[];
  rowCount: number;
  evidence: CompiledQuery['evidence'];
}

export async function executeCompiled(
  connection: DuckDBConnection,
  compiled: CompiledQuery,
): Promise<QueryResult> {
  const result = await connection.run(compiled.sql, compiled.params);
  const rows = (await result.getRowObjectsJson()) as Record<string, unknown>[];
  return { rows, rowCount: rows.length, evidence: compiled.evidence };
}

/** 只读连接（MCP server 与测试共用）：调用方负责 close。 */
export async function openReadOnlyConnection(dbPath: string): Promise<DuckDBConnection> {
  const instance = await DuckDBInstance.create(dbPath, { access_mode: 'READ_ONLY' });
  return instance.connect();
}
