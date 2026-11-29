import { createHash } from 'node:crypto';
import {
  GovernanceError,
  QueryDslSchema,
  type Dimension,
  type Metric,
  type QueryDsl,
  type Role,
  type SemanticModel,
} from './schema.js';
import { findMetric, findRole } from './model.js';

/**
 * 语义层编译器（M4-3）：YAML 指标字典 + 结构化 DSL + 角色 → 受控 SQL。
 *
 * 三条硬约束：
 * 1. 只接受结构化 DSL，**不接受任何模型传入的 SQL 片段**（契约层面没有 sql 字段）；
 * 2. 角色/范围约束在编译期注入 WHERE（compile-time governance），不是查完再过滤；
 * 3. 越权请求抛 GovernanceError，由上层转成 DENIED（R-ERR-03：不拿空结果冒充成功）。
 */

export interface EffectiveFilter {
  dimension: string;
  values: string[];
  source: 'role' | 'user';
}

export interface QueryEvidence {
  queryId: string;
  role: string;
  metric: Pick<Metric, 'name' | 'label' | 'description' | 'expression' | 'unit' | 'table'>;
  dimensions: string[];
  granularity?: string;
  timeRange: { start: string; end: string };
  filters: EffectiveFilter[];
  comparison?: 'mom' | 'yoy';
}

export interface CompiledQuery {
  sql: string;
  params: (string | number)[];
  evidence: QueryEvidence;
}

function invalid(message: string): never {
  throw new GovernanceError('invalid_query', message);
}

function parseDsl(raw: unknown): QueryDsl {
  const parsed = QueryDslSchema.safeParse(raw);
  if (!parsed.success) invalid(parsed.error.message);
  return parsed.data;
}

function requireMetric(model: SemanticModel, name: string): Metric {
  const metric = findMetric(model, name);
  if (metric === undefined) {
    throw new GovernanceError('unknown_metric', `未知指标：${name}`);
  }
  if (!metric.certified) {
    throw new GovernanceError('metric_forbidden', `指标未认证，禁止查询：${name}`);
  }
  return metric;
}

function requireRole(model: SemanticModel, name: string): Role {
  const role = findRole(model, name);
  if (role === undefined) {
    throw new GovernanceError('governance_scope', `未知角色：${name}`);
  }
  return role;
}

function dimensionOf(model: SemanticModel, name: string): Dimension {
  const dimension = model.dimensions.find((candidate) => candidate.name === name);
  if (dimension === undefined) invalid(`未知维度：${name}`);
  return dimension;
}

/**
 * 值域校验（F1/F2）：过滤器取值必须属于该维度的 canonical 取值域。
 * 治理优先：一个越权取值即使被填到别的维度，也按 governance_scope 拒绝，
 * 不能靠“换个维度名”绕过 role.scope。
 */
function assertFilterValues(model: SemanticModel, role: Role, dsl: QueryDsl): void {
  const ownersOf = (value: string): Dimension[] =>
    model.dimensions.filter((dimension) => dimension.values?.includes(value) === true);

  // 第一遍：越权优先。值属于某个 scope 维度且不在允许范围内 → DENIED。
  for (const filter of dsl.filters) {
    const own = dimensionOf(model, filter.dimension);
    for (const value of filter.values) {
      if (own.values?.includes(value) === true) continue;
      for (const owner of ownersOf(value)) {
        const scope = role.scope.find((item) => item.dimension === owner.name);
        if (scope !== undefined && !scope.values.includes(value)) {
          throw new GovernanceError(
            'governance_scope',
            `角色 ${role.name} 无权访问 ${owner.name}=${value}（允许：${scope.values.join('、')}）`,
          );
        }
      }
    }
  }

  // 第二遍：存在性/维度错配 → invalid_query，提示正确维度或可用取值。
  for (const filter of dsl.filters) {
    const own = dimensionOf(model, filter.dimension);
    const allowed = own.values;
    if (allowed === undefined) continue;
    const unknown = filter.values.filter((value) => !allowed.includes(value));
    if (unknown.length === 0) continue;
    const value = unknown[0] as string;
    const owners = ownersOf(value);
    if (owners.length === 1 && owners[0]?.name !== own.name) {
      const owner = owners[0] as Dimension;
      throw new GovernanceError(
        'invalid_query',
        `维度 ${own.name}（${own.label}）不接受取值「${value}」；该取值属于 ${owner.name}（${owner.label}）维度（可用：${(owner.values ?? []).join('、')}），请改用 dimension=${owner.name}`,
      );
    }
    throw new GovernanceError(
      'invalid_query',
      `维度 ${own.name}（${own.label}）不接受取值「${value}」；可用取值：${allowed.slice(0, 20).join('、')}`,
    );
  }
}

/**
 * 编译期治理：角色 scope 每个维度都必须能落到本次指标上（否则无法强制约束，直接拒绝），
 * 用户 filter 的值必须是角色允许值的子集，越权立即拒绝而不是事后过滤。
 */
function resolveFilters(
  model: SemanticModel,
  metric: Metric,
  role: Role,
  dsl: QueryDsl,
): EffectiveFilter[] {
  const filters: EffectiveFilter[] = [];

  for (const filter of dsl.filters) {
    if (!metric.dimensions.includes(filter.dimension)) {
      invalid(`指标 ${metric.name} 不支持维度 ${filter.dimension}`);
    }
  }

  for (const scope of role.scope) {
    if (!metric.dimensions.includes(scope.dimension)) {
      throw new GovernanceError(
        'metric_forbidden',
        `指标 ${metric.name} 缺少角色约束维度 ${scope.dimension}，无法保证数据边界`,
      );
    }
    const requested = dsl.filters.find((filter) => filter.dimension === scope.dimension);
    if (requested !== undefined) {
      const outside = requested.values.filter((value) => !scope.values.includes(value));
      if (outside.length > 0) {
        throw new GovernanceError(
          'governance_scope',
          `角色 ${role.name} 无权访问 ${scope.dimension}=${outside.join('、')}（允许：${scope.values.join('、')}）`,
        );
      }
    }
    filters.push({ dimension: scope.dimension, values: scope.values, source: 'role' });
  }

  assertFilterValues(model, role, dsl);

  for (const filter of dsl.filters) {
    filters.push({ dimension: filter.dimension, values: filter.values, source: 'user' });
  }
  return filters;
}

/** 需要 join 的维表（同一张表只 join 一次；日期直接用事实表时间列，不 join）。 */
function collectJoinTables(
  model: SemanticModel,
  selectedNames: readonly string[],
  filters: EffectiveFilter[],
): Dimension[] {
  const names = new Set([...selectedNames, ...filters.map((filter) => filter.dimension)]);
  const byTable = new Map<string, Dimension>();
  for (const name of names) {
    const dimension = dimensionOf(model, name);
    if (dimension.timeKey === true) continue;
    if (!byTable.has(dimension.table)) byTable.set(dimension.table, dimension);
  }
  return [...byTable.values()];
}

/** 时间粒度 → 可读的 period 表达式（输出形如 2025-03 / 2025-Q1 / 2025-03-01 / 2025）。 */
function periodExpression(granularity: NonNullable<QueryDsl['granularity']>, column: string): string {
  if (granularity === 'day') return `strftime(f.${column}, '%Y-%m-%d')`;
  if (granularity === 'month') return `strftime(f.${column}, '%Y-%m')`;
  if (granularity === 'year') return `strftime(f.${column}, '%Y')`;
  return `strftime(f.${column}, '%Y') || '-Q' || CAST(quarter(f.${column}) AS VARCHAR)`;
}

export function compileQuery(model: SemanticModel, rawDsl: unknown, roleName: string): CompiledQuery {
  const dsl = parseDsl(rawDsl);
  const metric = requireMetric(model, dsl.metric);
  const role = requireRole(model, roleName);

  if (!role.metrics.includes(metric.name)) {
    throw new GovernanceError('metric_forbidden', `角色 ${role.name} 无权查询指标 ${metric.name}`);
  }
  if (dsl.timeRange.start > dsl.timeRange.end) invalid('timeRange.start 不能晚于 timeRange.end');

  const selectedDimensions = dsl.dimensions.map((name) => dimensionOf(model, name));
  for (const name of dsl.dimensions) {
    if (!metric.dimensions.includes(name)) invalid(`指标 ${metric.name} 不支持维度 ${name}`);
  }
  if (dsl.granularity !== undefined && !metric.time.granularities.includes(dsl.granularity)) {
    invalid(`指标 ${metric.name} 不支持时间粒度 ${dsl.granularity}`);
  }
  if (dsl.comparison !== undefined && (dsl.dimensions.length > 0 || dsl.granularity === undefined)) {
    invalid('时间对比（环比/同比）只支持无维度的时间序列');
  }

  const effectiveFilters = resolveFilters(model, metric, role, dsl);
  const params: (string | number)[] = [];
  const joins = collectJoinTables(model, dsl.dimensions, effectiveFilters).map((dimension) => ({
    dimension,
    alias: `d_${dimension.table}`,
  }));
  const aliasOf = (name: string): string => {
    const dimension = dimensionOf(model, name);
    return `d_${dimension.table}.${dimension.identifier}`;
  };

  const selectParts: string[] = [];
  const groupParts: string[] = [];
  for (const dimension of selectedDimensions) {
    selectParts.push(`${aliasOf(dimension.name)} AS ${dimension.name}`);
    groupParts.push(aliasOf(dimension.name));
  }

  const expression = metric.expression;
  const hasPeriod = dsl.granularity !== undefined;
  if (hasPeriod) {
    const period = periodExpression(dsl.granularity!, metric.time.column);
    selectParts.push(`${period} AS period`);
    groupParts.push(period);
  }
  selectParts.push(`${expression} AS value`);
  if (dsl.comparison !== undefined) {
    const lag = dsl.comparison === 'mom' ? 1 : 12;
    selectParts.push(`LAG(${expression}, ${lag}) OVER (ORDER BY period) AS previous_value`);
    selectParts.push(
      `ROUND(((${expression}) - LAG(${expression}, ${lag}) OVER (ORDER BY period)) / NULLIF(LAG(${expression}, ${lag}) OVER (ORDER BY period), 0), 4) AS growth`,
    );
  }

  const whereParts = [`f.${metric.time.column} BETWEEN ? AND ?`];
  params.push(dsl.timeRange.start, dsl.timeRange.end);
  for (const filter of effectiveFilters) {
    whereParts.push(`${aliasOf(filter.dimension)} IN (${filter.values.map(() => '?').join(', ')})`);
    params.push(...filter.values);
  }

  const lines = [`SELECT ${selectParts.join(', ')}`, `FROM ${metric.table} f`];
  for (const join of joins) {
    lines.push(
      `JOIN ${join.dimension.table} ${join.alias} ON f.${join.dimension.join.factKey} = ${join.alias}.${join.dimension.join.dimKey}`,
    );
  }
  lines.push(`WHERE ${whereParts.join(' AND ')}`);
  if (groupParts.length > 0) lines.push(`GROUP BY ${groupParts.join(', ')}`);
  lines.push(hasPeriod ? 'ORDER BY period' : 'ORDER BY 1');
  lines.push('LIMIT ?');
  params.push(dsl.limit);

  const sql = lines.join('\n');
  const queryId = createHash('sha1')
    .update(`${role.name}|${sql}|${JSON.stringify(params)}`)
    .digest('hex')
    .slice(0, 12);

  return {
    sql,
    params,
    evidence: {
      queryId,
      role: role.name,
      metric: {
        name: metric.name,
        label: metric.label,
        description: metric.description,
        expression: metric.expression,
        unit: metric.unit,
        table: metric.table,
      },
      dimensions: dsl.dimensions,
      ...(dsl.granularity === undefined ? {} : { granularity: dsl.granularity }),
      timeRange: dsl.timeRange,
      filters: effectiveFilters,
      ...(dsl.comparison === undefined ? {} : { comparison: dsl.comparison }),
    },
  };
}
