/**
 * 图表几何的纯函数（第七轮：数据中台图表化）。
 *
 * 为什么自己写而不用图表库：本页只需要"雷达 + 折线"两张静态图，
 * 引 ECharts/Chart.js 等于为两个函数拖进几百 KB 与一条升级链（R-SIM-07）。
 * 这里只做算术，渲染在 charts.tsx 里用 SVG，因此这一层可以在 node 里直接单测。
 */

export interface Point {
  x: number;
  y: number;
}

/**
 * 按「每个维度在所有序列里的最大值」归一化到 0–100。
 *
 * 为什么按列而不是按全局：雷达图要比较的是"同一个维度上谁更强"，
 * 例如销量只在品类间比，不与成交额比（两者单位不同，跨列归一无意义）。
 * 全 0 列返回 0：不制造 NaN/Infinity，也不假装有数据。
 */
export function normalizeByColumn(series: readonly (readonly number[])[]): number[][] {
  const rows = series.length;
  const columns = series[0]?.length ?? 0;
  const maxima: number[] = [];
  for (let column = 0; column < columns; column += 1) {
    let max = 0;
    for (let row = 0; row < rows; row += 1) {
      const value = series[row]?.[column] ?? 0;
      if (Number.isFinite(value) && value > max) max = value;
    }
    maxima.push(max);
  }
  return series.map((values) =>
    Array.from({ length: columns }, (_, column) => {
      const max = maxima[column] ?? 0;
      const value = values[column] ?? 0;
      if (max <= 0 || !Number.isFinite(value)) return 0;
      return Math.max(0, Math.min(100, (value / max) * 100));
    }),
  );
}

/** 雷达图第 index 个轴上的点；ratio=0 在圆心，ratio=1 在外圈。12 点钟方向起顺时针。 */
export function radarPoint(
  index: number,
  count: number,
  ratio: number,
  radius: number,
  center: Point,
): Point {
  const angle = (Math.PI * 2 * index) / count - Math.PI / 2;
  const distance = radius * Math.max(0, Math.min(1, ratio));
  return {
    x: center.x + Math.cos(angle) * distance,
    y: center.y + Math.sin(angle) * distance,
  };
}

/** 一条序列的多边形顶点（顺序与维度一致，闭合由调用方用 <polygon> 完成）。 */
export function radarPolygon(
  ratios: readonly number[],
  radius: number,
  center: Point,
): Point[] {
  return ratios.map((ratio, index) => radarPoint(index, ratios.length, ratio / 100, radius, center));
}

/** 折线图的纵轴上限：取"好看"的整数刻度（1/2/5 × 10^n），避免轴标签是 3.7 万这种数。 */
export function niceMax(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(value));
  const normalized = value / magnitude;
  const step = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
  return step * magnitude;
}

export interface LineLayout {
  width: number;
  height: number;
  padLeft: number;
  padRight: number;
  padTop: number;
  padBottom: number;
}

/** 把数值序列铺到画布上：x 平均分配（首尾贴边），y 按 [0, max] 线性映射。 */
export function linePoints(values: readonly number[], max: number, layout: LineLayout): Point[] {
  const count = values.length;
  if (count === 0) return [];
  const innerWidth = layout.width - layout.padLeft - layout.padRight;
  const innerHeight = layout.height - layout.padTop - layout.padBottom;
  const safeMax = max > 0 ? max : 1;
  return values.map((value, index) => {
    const ratio = count === 1 ? 0.5 : index / (count - 1);
    const safeValue = Number.isFinite(value) ? value : 0;
    return {
      x: layout.padLeft + innerWidth * ratio,
      y: layout.padTop + innerHeight * (1 - Math.max(0, Math.min(1, safeValue / safeMax))),
    };
  });
}

/** SVG polyline 的 points 属性。 */
export function polyline(points: readonly Point[]): string {
  return points.map((point) => `${round(point.x)},${round(point.y)}`).join(' ');
}

/** 一位小数即可（60fps 无关，只是让 DOM 属性短一点、快照好比对）。 */
export function round(value: number): number {
  return Math.round(value * 10) / 10;
}
