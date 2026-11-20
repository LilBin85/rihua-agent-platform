/**
 * 展示层词表（M5 交互整改第三轮）：任何内部标识符都不上屏。
 *
 * 原则：用户看到的是业务语言（成交总额 / 品类 / 元），技术标识（gmv / category /
 * SUM(f.revenue)）只允许出现在"技术细节"折叠区，供懂行的人核对——面试演示时
 * 这层折叠本身就是"我知道自己在做什么"的证据。
 */

export const METRIC_NAMES: Record<string, string> = {
  gmv: '成交总额',
  units_sold: '销量',
  order_count: '订单量',
  avg_order_value: '客单价',
  review_count: '评论数',
  negative_review_rate: '差评率',
  rating_avg: '平均评分',
};

export const DIMENSION_NAMES: Record<string, string> = {
  product: '产品',
  category: '品类',
  region: '区域',
  channel: '渠道',
  date: '日期',
};

export const UNIT_NAMES: Record<string, string> = {
  CNY: '元',
  count: '件',
  ratio: '%',
  score: '分',
};

/**
 * 物理列名 → 中文（第七轮：数据中台表格中文化）。
 *
 * 数仓样例表的表头原先是 `date_key / product_key / ...`，对不懂数仓的人是噪音。
 * 覆盖 6 张表的全部字段；表里出现的新字段回落到中性词（不打印内部标识），
 * 与 metricName 的既有约定一致。技术折叠区（字段清单、编译 SQL）仍保留原始标识。
 */
export const COLUMN_NAMES: Record<string, string> = {
  date_key: '日期',
  year: '年',
  month: '月',
  day: '日',
  quarter: '季度',
  product_key: '产品编号',
  sku: '商品编码',
  product_name: '产品名称',
  category: '品类',
  price_band: '价格带',
  list_price: '标价',
  region_key: '区域编号',
  region: '区域',
  channel_key: '渠道编号',
  channel: '渠道',
  units: '销量',
  revenue: '成交额',
  order_count: '订单量',
  review_count: '评论数',
  negative_count: '差评数',
  rating_sum: '评分总分',
};

export const TABLE_NAMES: Record<string, string> = {
  fact_sales: '销售明细',
  fact_reviews: '评论明细',
  dim_product: '产品档案',
  dim_region: '区域档案',
  dim_channel: '渠道档案',
  dim_date: '日期档案',
};

/** 指标名 → 中文；查不到时返回中性词而不是原样打印内部标识（避免"数据库字段感"）。 */
export function metricName(name: string | undefined): string {
  if (name === undefined || name.length === 0) return '结果';
  return METRIC_NAMES[name] ?? '该指标';
}

export function dimensionName(name: string): string {
  return DIMENSION_NAMES[name] ?? '维度';
}

export function unitName(unit: string | undefined): string {
  return unit === undefined ? '' : (UNIT_NAMES[unit] ?? '');
}

/**
 * 指标的真实计量单位：`count` 只是"计数"这一类型，具体是件/单/条由指标决定。
 * 语义层每个指标的口径描述都写了「（单位：X）」，从那里取比另建一张表更不会漂移
 * （新建表就得在 YAML 和词表两处维护同一个事实）。取不到时回落到类型名。
 */
export function unitOfMetric(description: string, unit: string | undefined): string {
  const matched = /（单位：([^）]+)）/.exec(description);
  return matched?.[1] ?? unitName(unit);
}

export function tableName(table: string): string {
  return TABLE_NAMES[table] ?? '数据表';
}

/** 物理列名 → 中文；查不到时回中性词（不把 date_key 这种内部标识打上屏）。 */
export function columnName(column: string): string {
  return COLUMN_NAMES[column] ?? '字段';
}

/**
 * 样例表单元格：按列语义格式化数值（金额加 ¥、计数加千分位、编号与日期原样）。
 * 只服务"数据仓库样例"这一处展示，不追求通用——问数结果的格式化走 formatMetric。
 */
const MONEY_COLUMNS = new Set(['revenue', 'list_price']);
const IDENTIFIER_COLUMNS = new Set(['product_key', 'region_key', 'channel_key', 'date_key']);

export function formatCell(column: string, value: number): string {
  if (IDENTIFIER_COLUMNS.has(column)) return String(value);
  if (MONEY_COLUMNS.has(column)) {
    return `¥${value.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}`;
  }
  if (column === 'rating_sum') return value.toLocaleString('zh-CN', { maximumFractionDigits: 1 });
  return value.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
}

/**
 * 坐标轴刻度的紧凑写法：`¥10,000,000` 这种标签在窄容器里会被截断，
 * 因此上万用「万」、上亿用「亿」（中文读者对这两个量级最熟，且长度固定）。
 * 图表刻度只需要可比，不需要精确到元——精确值在图注与答案卡里。
 */
export function formatAxis(value: number, unit: string | undefined): string {
  if (!Number.isFinite(value)) return '';
  const prefix = unit === 'CNY' ? '¥' : '';
  const suffix = unit === 'ratio' ? '%' : '';
  const scaled = unit === 'ratio' ? value * 100 : value;
  if (Math.abs(scaled) >= 100_000_000) return `${prefix}${trimZero(scaled / 100_000_000)}亿${suffix}`;
  if (Math.abs(scaled) >= 10_000) return `${prefix}${trimZero(scaled / 10_000)}万${suffix}`;
  if (Math.abs(scaled) >= 100 || Number.isInteger(scaled)) {
    return `${prefix}${Math.round(scaled).toLocaleString('zh-CN')}${suffix}`;
  }
  return `${prefix}${trimZero(scaled)}${suffix}`;
}

function trimZero(value: number): string {
  return String(Math.round(value * 10) / 10);
}

/** 数值 + 单位的人话格式化（百分比两位小数、金额千分位、计数整数）。 */
export function formatMetric(value: unknown, unit: string | undefined): string {
  if (value === null || value === undefined) return '—';
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return '—';
  if (unit === 'ratio') return `${(numeric * 100).toFixed(1)}%`;
  if (unit === 'CNY') return `¥${numeric.toLocaleString('zh-CN', { maximumFractionDigits: 0 })}`;
  if (unit === 'score') return `${numeric.toFixed(2)} 分`;
  return numeric.toLocaleString('zh-CN', { maximumFractionDigits: 0 });
}

/** 把「比上期」数值翻译成人话趋势。 */
export function growthText(growth: unknown): { text: string; tone: 'up' | 'down' | 'flat' } {
  const numeric = Number(growth);
  if (!Number.isFinite(numeric)) return { text: '', tone: 'flat' };
  const pct = (numeric * 100).toFixed(1);
  if (numeric > 0.001) return { text: `较上期 +${pct}%`, tone: 'up' };
  if (numeric < -0.001) return { text: `较上期 ${pct}%`, tone: 'down' };
  return { text: '与上期基本持平', tone: 'flat' };
}
