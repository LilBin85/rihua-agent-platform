import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import {
  SemanticModelSchema,
  type Metric,
  type Role,
  type SemanticModel,
} from './schema.js';

/**
 * 指标字典的装配与引用完整性校验（M4-2）：
 * YAML 只被这一个入口解析成 SemanticModel，其余模块一律消费校验后的对象。
 */

/** 星型模型的事实表与其外键列（编译期校验 join path 是否落在真实列上）。 */
export const FACT_TABLES: Readonly<Record<string, readonly string[]>> = {
  fact_sales: ['date_key', 'product_key', 'region_key', 'channel_key'],
  fact_reviews: ['date_key', 'product_key', 'region_key', 'channel_key'],
};

export const DEFAULT_SEMANTIC_MODEL_PATH = path.resolve(process.cwd(), 'data/dw/semantic-model.yaml');

function fail(message: string): never {
  throw new Error(`指标字典校验失败：${message}`);
}

/** schema + 引用完整性：维度/指标/角色之间的交叉引用必须全部存在。 */
export function parseSemanticModel(raw: unknown): SemanticModel {
  const parsed = SemanticModelSchema.safeParse(raw);
  if (!parsed.success) fail(parsed.error.message);
  const model = parsed.data;

  const dimensions = new Map(model.dimensions.map((dimension) => [dimension.name, dimension]));
  if (dimensions.size !== model.dimensions.length) fail('维度名重复');
  if (new Set(model.metrics.map((metric) => metric.name)).size !== model.metrics.length) {
    fail('指标名重复');
  }
  if (new Set(model.roles.map((role) => role.name)).size !== model.roles.length) fail('角色名重复');

  /**
   * 取值域完整性（F1/F2）：非时间维度必须声明 values；同一取值只能属于一个维度
   * （编译期的 value→dimension 提示与越权判定依赖这一唯一性）。
   */
  const valueOwners = new Map<string, string>();
  for (const dimension of model.dimensions) {
    if (dimension.timeKey === true) {
      if (dimension.values !== undefined) fail(`时间维度 ${dimension.name} 不应声明 values`);
      continue;
    }
    if (dimension.values === undefined) fail(`维度 ${dimension.name} 缺少 values 取值域`);
    for (const value of dimension.values) {
      const owner = valueOwners.get(value);
      if (owner !== undefined) {
        fail(`维度取值重复：「${value}」同时出现在 ${owner} 与 ${dimension.name}`);
      }
      valueOwners.set(value, dimension.name);
    }
  }

  for (const metric of model.metrics) {
    const factColumns = FACT_TABLES[metric.table];
    if (factColumns === undefined) fail(`指标 ${metric.name} 引用未知事实表 ${metric.table}`);
    if (!factColumns.includes(metric.time.column)) {
      fail(`指标 ${metric.name} 的时间列 ${metric.time.column} 不在 ${metric.table}`);
    }
    for (const name of metric.dimensions) {
      const dimension = dimensions.get(name);
      if (dimension === undefined) fail(`指标 ${metric.name} 引用未知维度 ${name}`);
      if (!factColumns.includes(dimension.join.factKey)) {
        fail(`维度 ${name} 的 join.factKey=${dimension.join.factKey} 不在 ${metric.table}`);
      }
    }
    if (!metric.dimensions.includes('region') && !metric.dimensions.includes('category')) {
      fail(`指标 ${metric.name} 缺少可治理维度（region/category 至少一个）`);
    }
  }

  for (const role of model.roles) {
    for (const name of role.metrics) {
      const metric = model.metrics.find((candidate) => candidate.name === name);
      if (metric === undefined) fail(`角色 ${role.name} 引用未知指标 ${name}`);
      if (!metric.certified) fail(`角色 ${role.name} 引用未认证指标 ${name}`);
    }
    for (const scope of role.scope) {
      const dimension = dimensions.get(scope.dimension);
      if (dimension === undefined) {
        fail(`角色 ${role.name} 的 scope 引用未知维度 ${scope.dimension}`);
      }
      for (const value of scope.values) {
        if (dimension.values !== undefined && !dimension.values.includes(value)) {
          fail(`角色 ${role.name} 的 scope 取值 ${scope.dimension}=${value} 不在该维度取值域`);
        }
      }
    }
  }

  return model;
}

export function loadSemanticModel(file: string = DEFAULT_SEMANTIC_MODEL_PATH): SemanticModel {
  return parseSemanticModel(parse(fs.readFileSync(file, 'utf8')) as unknown);
}

export function findMetric(model: SemanticModel, name: string): Metric | undefined {
  return model.metrics.find((metric) => metric.name === name);
}

export function findRole(model: SemanticModel, name: string): Role | undefined {
  return model.roles.find((role) => role.name === name);
}
