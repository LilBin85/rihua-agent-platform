import { compileQuery } from './semantic/compile.js';
import { executeCompiled } from './semantic/execute.js';
import { findMetric, findRole, loadSemanticModel } from './semantic/model.js';
import { GovernanceError, type Metric } from './semantic/schema.js';
import type { DuckDBConnection } from '@duckdb/node-api';
import { openReadOnlyConnection } from './semantic/execute.js';
import { DB_PATH } from './build-db.js';

/**
 * mcp-dw 的数据访问层（M4-4）：
 * 只读打开 DuckDB + 指标字典；所有查询必须经编译器（不提供任意 SQL 入口）。
 * 角色由装配层配置注入（演示单角色），模型无法指定或覆盖。
 */

export const DEFAULT_DW_ROLE = 'cn_analyst';

export interface DwOptions {
  dbPath?: string;
  role?: string;
  modelPath?: string;
}

export interface MetricSummary {
  name: string;
  label: string;
  description: string;
  aliases: string[];
  unit: Metric['unit'];
  dimensions: string[];
  /** 维度 canonical 取值域（只含该指标支持的维度），F1 注入提示词/工具面用。 */
  dimensionValues: Record<string, string[]>;
  time: Metric['time'];
}

export interface QueryResponse {
  rows: Record<string, unknown>[];
  rowCount: number;
  evidence: ReturnType<typeof compileQuery>['evidence'];
  /** 编译器产出的 SQL（审计用；问数 Agent 从未接触或手写它）。 */
  sql: string;
  note?: string;
}

export class DwDataSource {
  private constructor(
    private readonly connection: DuckDBConnection,
    private readonly model: ReturnType<typeof loadSemanticModel>,
    readonly role: string,
  ) {}

  static async create(options: DwOptions = {}): Promise<DwDataSource> {
    const model = loadSemanticModel(options.modelPath);
    const roleName = options.role ?? DEFAULT_DW_ROLE;
    if (findRole(model, roleName) === undefined) {
      throw new GovernanceError('governance_scope', `未知角色：${roleName}`);
    }
    const instance = await openReadOnlyConnection(options.dbPath ?? DB_PATH);
    return new DwDataSource(instance, model, roleName);
  }

  /** 指标发现：只返回角色可用且已认证的指标（最小权限）。 */
  searchMetrics(keyword?: string): { metrics: MetricSummary[]; note?: string } {
    const role = findRole(this.model, this.role);
    const allowed = new Set(role?.metrics ?? []);
    const normalized = keyword?.trim().toLowerCase() ?? '';
    const metrics = this.model.metrics
      .filter((metric) => metric.certified && allowed.has(metric.name))
      .filter((metric) =>
        normalized.length === 0
          ? true
          : [metric.name, metric.label, metric.description, ...metric.aliases].some((text) =>
              text.toLowerCase().includes(normalized),
            ),
      )
      .map((metric) => ({
        name: metric.name,
        label: metric.label,
        description: metric.description,
        aliases: metric.aliases,
        unit: metric.unit,
        dimensions: metric.dimensions,
        dimensionValues: this.dimensionValuesOf(metric),
        time: metric.time,
      }));
    return metrics.length > 0
      ? { metrics }
      : { metrics, note: `没有匹配「${keyword ?? ''}」的认证指标，可先用空关键词查看全部指标` };
  }

  /** 该指标支持维度的 canonical 取值域（F1：让模型看到“品类/产品”的真实取值）。 */
  private dimensionValuesOf(metric: Metric): Record<string, string[]> {
    const values: Record<string, string[]> = {};
    for (const name of metric.dimensions) {
      const dimension = this.model.dimensions.find((candidate) => candidate.name === name);
      if (dimension?.values !== undefined) values[name] = dimension.values;
    }
    return values;
  }

  /** 指标口径：定义、表达式、可用维度、时间行为与一个可直接提交的示例请求。 */
  describeMetric(name: string): unknown {
    return this.prepareDescribeMetric(name)();
  }

  prepareDescribeMetric(name: string): () => unknown {
    const metric = findMetric(this.model, name);
    if (metric === undefined) throw new GovernanceError('unknown_metric', `未知指标：${name}`);
    const role = findRole(this.model, this.role);
    if (role === undefined || !role.metrics.includes(metric.name)) {
      throw new GovernanceError('metric_forbidden', `角色 ${this.role} 无权查询指标 ${name}`);
    }
    return () => ({
      metric: {
        name: metric.name,
        label: metric.label,
        description: metric.description,
        expression: metric.expression,
        unit: metric.unit,
        certified: metric.certified,
      },
      dimensions: metric.dimensions,
      dimensionValues: this.dimensionValuesOf(metric),
      time: metric.time,
      exampleRequest: {
        metric: metric.name,
        dimensions: [metric.dimensions[0]],
        timeRange: { start: '2025-01-01', end: '2025-12-31' },
      },
    });
  }

  /** 受控查询：只接受结构化请求；编译期注入角色范围，越权抛 GovernanceError。 */
  prepareQueryMetric(rawRequest: unknown): () => Promise<QueryResponse> {
    const compiled = compileQuery(this.model, rawRequest, this.role);
    return () => this.executeQuery(compiled);
  }

  async queryMetric(rawRequest: unknown): Promise<QueryResponse> {
    return this.prepareQueryMetric(rawRequest)();
  }

  private async executeQuery(compiled: ReturnType<typeof compileQuery>): Promise<QueryResponse> {
    const executed = await executeCompiled(this.connection, compiled);
    const note =
      executed.rowCount === 0
        ? '查询无数据：请检查时间范围或维度取值'
        : executed.rows.every((row) => row.value === null)
          ? '区间内无数据（聚合值为 NULL），不代表指标为 0'
          : undefined;
    return { ...executed, sql: compiled.sql, ...(note === undefined ? {} : { note }) };
  }

  close(): void {
    this.connection.closeSync();
  }
}
