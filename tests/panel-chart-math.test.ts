import { describe, expect, it } from 'vitest';
import {
  linePoints,
  niceMax,
  normalizeByColumn,
  polyline,
  radarPoint,
  radarPolygon,
} from '../src/panel/ui/chart-math.js';

/**
 * 图表几何（第七轮）：这些函数决定"图上的点画在哪"，
 * 错了会画出 NaN 路径或超出画布的折线，但页面不会报错——所以必须单测。
 */

const LAYOUT = { width: 640, height: 260, padLeft: 54, padRight: 14, padTop: 14, padBottom: 30 };

describe('雷达归一化：按列（同一指标）比较，不跨指标比较', () => {
  it('每列按该列最大值归一，最大值恒为 100', () => {
    const normalized = normalizeByColumn([
      [100, 50],
      [50, 100],
    ]);
    expect(normalized[0]).toEqual([100, 50]);
    expect(normalized[1]).toEqual([50, 100]);
  });

  it('全 0 列返回 0，不产生 NaN/Infinity', () => {
    const normalized = normalizeByColumn([
      [0, 10],
      [0, 20],
    ]);
    expect(normalized[0]).toEqual([0, 50]);
    expect(Number.isFinite(normalized[1]?.[0] ?? Number.NaN)).toBe(true);
    expect(normalized[1]?.[0]).toBe(0);
  });

  it('负数与非有限值被夹到合法区间', () => {
    const normalized = normalizeByColumn([
      [-5, Number.POSITIVE_INFINITY],
      [10, 10],
    ]);
    expect(normalized[0]?.[0]).toBe(0);
    for (const row of normalized) {
      for (const value of row) {
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(100);
      }
    }
  });
});

describe('雷达几何', () => {
  it('第一个轴在正上方（12 点钟），ratio=1 落在半径上', () => {
    const point = radarPoint(0, 6, 1, 100, { x: 0, y: 0 });
    expect(point.x).toBeCloseTo(0, 6);
    expect(point.y).toBeCloseTo(-100, 6);
  });

  it('ratio=0 在圆心；点数等于维度数', () => {
    const center = { x: 160, y: 160 };
    expect(radarPoint(3, 6, 0, 100, center)).toEqual({ x: 160, y: 160 });
    expect(radarPolygon([100, 50, 0, 100, 50, 0], 100, center)).toHaveLength(6);
  });
});

describe('折线几何', () => {
  it('首点贴左内边、末点贴右内边，y 在坐标区内', () => {
    const points = linePoints([0, 50, 100], 100, LAYOUT);
    expect(points[0]?.x).toBe(LAYOUT.padLeft);
    expect(points[2]?.x).toBe(LAYOUT.width - LAYOUT.padRight);
    for (const point of points) {
      expect(point.y).toBeGreaterThanOrEqual(LAYOUT.padTop);
      expect(point.y).toBeLessThanOrEqual(LAYOUT.height - LAYOUT.padBottom);
    }
    // 值越大越靠上
    expect(points[0]?.y).toBeGreaterThan(points[2]?.y ?? 0);
  });

  it('单点居中；空序列返回空数组；max=0 不除零', () => {
    expect(linePoints([42], 100, LAYOUT)[0]?.x).toBeCloseTo(
      LAYOUT.padLeft + (LAYOUT.width - LAYOUT.padLeft - LAYOUT.padRight) / 2,
      6,
    );
    expect(linePoints([], 100, LAYOUT)).toEqual([]);
    const zero = linePoints([0, 0], 0, LAYOUT);
    expect(zero.every((point) => Number.isFinite(point.y))).toBe(true);
  });

  it('polyline 输出逗号分隔坐标，无 NaN', () => {
    const text = polyline(linePoints([1, 2, 3], 3, LAYOUT));
    expect(text).not.toContain('NaN');
    expect(text.split(' ')).toHaveLength(3);
  });
});

describe('纵轴刻度取整', () => {
  it('取 1/2/5 × 10^n，保证轴标签是整数', () => {
    expect(niceMax(0)).toBe(1);
    expect(niceMax(7)).toBe(10);
    expect(niceMax(12)).toBe(20);
    expect(niceMax(340)).toBe(500);
    expect(niceMax(5824428)).toBe(10000000);
  });
});
