import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDatabase } from '../src/mcp/dw/build-db.js';
import { readDataOverview, readSemanticDoc } from '../src/panel/workbench.js';

/**
 * 数据中台图表聚合（第七轮）。
 *
 * 三条要锁住的事实：
 * 1) 结构：6 维雷达 + 2 条品类序列 + 12 个月折线；
 * 2) 口径：雷达上的每个指标都能在语义层 YAML 里找到（口径只有一份，不在代码里另写）；
 * 3) 范围：序列只包含角色 scope 允许的品类（图表数字与问数答案同范围）。
 */

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-overview-'));
let dbFile: string;

beforeAll(async () => {
  dbFile = path.join(tmpDir, 'overview.duckdb');
  await buildDatabase(dbFile);
}, 120_000);

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('数据中台图表聚合', () => {
  it('雷达 6 维 × 角色范围内品类序列，且指标名都来自语义层', async () => {
    const overview = await readDataOverview({ dbFile });
    expect(overview.available).toBe(true);

    // 口径守卫：图上的指标必须都能在 YAML 指标字典里找到（不允许展示层发明指标）
    const semantic = readSemanticDoc();
    const known = new Set(semantic.metrics.map((metric) => metric.name));
    for (const dimension of overview.radar.dimensions) {
      expect(known.has(dimension.metric)).toBe(true);
      expect(dimension.label.length).toBeGreaterThan(0);
    }
    expect(overview.radar.dimensions).toHaveLength(6);

    // 范围守卫：序列 = 角色 scope 里的品类，且每条序列的数值数与维度数一致
    const role = semantic.roles[0];
    const scopeCategories = role?.scope.find((scope) => scope.dimension === 'category')?.values ?? [];
    expect(overview.radar.series.map((series) => series.label)).toEqual(scopeCategories);
    for (const series of overview.radar.series) {
      expect(series.values).toHaveLength(6);
      expect(series.values.every((value) => Number.isFinite(value) && value >= 0)).toBe(true);
    }

    // 成交额一定是非零的（固定种子数据在该窗口内必然有销售）
    const gmvIndex = overview.radar.dimensions.findIndex((dimension) => dimension.metric === 'gmv');
    expect(overview.radar.series.every((series) => (series.values[gmvIndex] ?? 0) > 0)).toBe(true);
  }, 120_000);

  it('折线 12 个月、时间窗与雷达一致，且序列与雷达同品类', async () => {
    const overview = await readDataOverview({ dbFile });
    expect(overview.trend.periods).toHaveLength(12);
    expect(overview.trend.periods.at(-1)).toBe('2025-12');
    expect(overview.trend.periods[0]).toBe('2025-01');
    expect(overview.trend.series.map((series) => series.label)).toEqual(
      overview.radar.series.map((series) => series.label),
    );
    for (const series of overview.trend.series) {
      expect(series.values).toHaveLength(12);
    }
    expect(overview.range.start).toBe('2025-01-01');
    expect(overview.range.end).toBe('2025-12-31');
    // 图注必须交代统计范围（角色范围 + 时间窗），否则读者无法判断数字可信度
    expect(overview.scopeNote).toContain('华东');
    expect(overview.scopeNote).toContain('2025-01-01');
  }, 120_000);

  it('数仓缺失时返回 available=false + 构建指引，而不是空图', async () => {
    const overview = await readDataOverview({ dbFile: path.join(tmpDir, 'missing.duckdb') });
    expect(overview.available).toBe(false);
    expect(overview.note).toContain('dw:build');
    expect(overview.radar.dimensions).toEqual([]);
    expect(overview.trend.periods).toEqual([]);
  });
});