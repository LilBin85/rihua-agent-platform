import { linePoints, niceMax, normalizeByColumn, polyline, radarPoint, radarPolygon, round } from './chart-math';
import { formatAxis, formatMetric } from './labels';

/**
 * 零依赖 SVG 图表（数据中台概览）。
 *
 * 只做两件事：画结构对比（雷达）与画时间趋势（折线）。
 * 几何全部来自 chart-math.ts（纯函数、可单测），这里只负责把点变成 SVG 元素。
 * 颜色走 CSS 变量（s1 靛蓝 / s2 天青），与工作台浅色体系同源；不使用第三方图表库（R-SIM-07）。
 */

export interface ChartSeries {
  label: string;
  values: number[];
}

const SERIES_CLASS = ['s1', 's2'] as const;

function seriesClass(index: number): string {
  return SERIES_CLASS[index] ?? 's1';
}

/**
 * 雷达图：每个指标一轴，按列归一化后画多边形。
 *
 * 画布刻意做成横向偏宽（380×300）而不是正方形：左右两侧的轴标签是中文四字词，
 * 正方形画布下会被裁掉（实测："平均评分""评论数"只剩半个字）。
 */
export function RadarChart(props: {
  dimensions: { label: string; unit: string }[];
  series: ChartSeries[];
}) {
  const width = 380;
  const height = 300;
  const center = { x: width / 2, y: height / 2 };
  const radius = 100;
  const count = props.dimensions.length;
  if (count < 3 || props.series.length === 0) return null;

  const normalized = normalizeByColumn(props.series.map((item) => item.values));
  const rings = [0.25, 0.5, 0.75, 1];

  return (
    <figure className="chart">
      <svg
        className="radar"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`六维对比：${props.series.map((item) => item.label).join('、')}`}
      >
        {rings.map((ring) => (
          <polygon
            key={ring}
            className="chart-grid"
            points={polyline(radarPolygon(Array.from({ length: count }, () => ring * 100), radius, center))}
          />
        ))}
        {props.dimensions.map((dimension, index) => {
          const tip = radarPoint(index, count, 1, radius, center);
          const labelAt = radarPoint(index, count, 1, radius + 18, center);
          return (
            <g key={dimension.label}>
              <line className="chart-spoke" x1={center.x} y1={center.y} x2={tip.x} y2={tip.y} />
              <text
                className="chart-axis-label"
                x={labelAt.x}
                y={labelAt.y}
                textAnchor={labelAt.x > center.x + 4 ? 'start' : labelAt.x < center.x - 4 ? 'end' : 'middle'}
                dominantBaseline="middle"
              >
                {dimension.label}
              </text>
            </g>
          );
        })}
        {normalized.map((ratios, index) => (
          <polygon
            key={props.series[index]?.label ?? index}
            className={`chart-area ${seriesClass(index)}`}
            points={polyline(radarPolygon(ratios, radius, center))}
          />
        ))}
      </svg>
      <figcaption className="chart-legend">
        {props.series.map((item, index) => (
          <span key={item.label} className="legend-item">
            <span className={`legend-dot ${seriesClass(index)}`} aria-hidden="true" />
            {item.label}
          </span>
        ))}
      </figcaption>
    </figure>
  );
}

/** 折线图：横轴为期间（月），纵轴 0 到"好看的整数上限"，每条序列一条线 + 数据点。 */
export function LineChart(props: {
  periods: string[];
  series: ChartSeries[];
  unit: string;
  /** 纵轴刻度数（含 0） */
  ticks?: number;
}) {
  // viewBox 宽度贴近实际显示宽度，padRight 留足末尾月份标签边距，避免卡片边缘裁切。
  const layout = { width: 460, height: 250, padLeft: 66, padRight: 18, padTop: 12, padBottom: 28 };
  if (props.periods.length === 0 || props.series.length === 0) return null;

  const rawMax = Math.max(
    0,
    ...props.series.flatMap((item) => item.values.filter((value) => Number.isFinite(value))),
  );
  const max = niceMax(rawMax);
  const tickCount = props.ticks ?? 4;
  const tickValues = Array.from({ length: tickCount + 1 }, (_, index) => (max * index) / tickCount);
  const innerWidth = layout.width - layout.padLeft - layout.padRight;
  // 期间标签最多显示 6 个，避免 12 个月挤成一团
  const labelStride = Math.max(1, Math.ceil(props.periods.length / 6));

  return (
    <figure className="chart">
      <svg
        className="line-chart"
        viewBox={`0 0 ${layout.width} ${layout.height}`}
        role="img"
        aria-label={`趋势对比：${props.series.map((item) => item.label).join('、')}`}
      >
        {tickValues.map((value) => {
          const y = layout.padTop + (layout.height - layout.padTop - layout.padBottom) * (1 - (max === 0 ? 0 : value / max));
          return (
            <g key={value}>
              <line className="chart-grid-line" x1={layout.padLeft} y1={round(y)} x2={layout.width - layout.padRight} y2={round(y)} />
              <text className="chart-axis-label" x={layout.padLeft - 8} y={round(y)} textAnchor="end" dominantBaseline="middle">
                {formatAxis(value, props.unit)}
              </text>
            </g>
          );
        })}
        {props.periods.map((period, index) =>
          index % labelStride === 0 ? (
            <text
              key={period}
              className="chart-axis-label"
              x={round(layout.padLeft + (innerWidth * (props.periods.length === 1 ? 0.5 : index / (props.periods.length - 1))))}
              y={layout.height - 10}
              textAnchor="middle"
            >
              {period}
            </text>
          ) : null,
        )}
        {props.series.map((item, index) => {
          const points = linePoints(item.values, max, layout);
          return (
            <g key={item.label}>
              <polyline className={`chart-line ${seriesClass(index)}`} points={polyline(points)} />
              {points.map((point, pointIndex) => (
                <circle
                  key={pointIndex}
                  className={`chart-dot ${seriesClass(index)}`}
                  cx={round(point.x)}
                  cy={round(point.y)}
                  r={2.8}
                >
                  <title>{`${item.label} ${props.periods[pointIndex] ?? ''}：${formatMetric(item.values[pointIndex], props.unit)}`}</title>
                </circle>
              ))}
            </g>
          );
        })}
      </svg>
      <figcaption className="chart-legend">
        {props.series.map((item, index) => (
          <span key={item.label} className="legend-item">
            <span className={`legend-dot ${seriesClass(index)}`} aria-hidden="true" />
            {item.label}
          </span>
        ))}
      </figcaption>
    </figure>
  );
}
