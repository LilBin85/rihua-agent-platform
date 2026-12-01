import { round } from './chart-math';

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
  if (Math.abs(scaled) >= 100_000_000) return `${prefix}${round(scaled / 100_000_000)}亿${suffix}`;
  if (Math.abs(scaled) >= 10_000) return `${prefix}${round(scaled / 10_000)}万${suffix}`;
  if (Math.abs(scaled) >= 100 || Number.isInteger(scaled)) {
    return `${prefix}${Math.round(scaled).toLocaleString('zh-CN')}${suffix}`;
  }
  return `${prefix}${round(scaled)}${suffix}`;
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

/** 产物路径 → 中文业务名称映射（侧栏标签与报告交付物表格共用）。 */
const ARTIFACT_LABELS: Record<string, string> = {
  'final-response.md': '最终分析答复',
  'result.json': '任务结构化结果',
  'clarification.md': '澄清说明文档',
  'clarification.json': '澄清选项数据',
  'data/queries.json': '数据中台查询事实',
  'raw/clusters.json': '评论聚类结果',
  'design/insights.md': '市场洞察报告',
  'design/final-report.md': '最终调研报告',
  'final-report.md': '最终调研报告',
  'design/prd.md': '产品需求文档',
  'design/features.json': '功能需求清单',
  'design/prototype-brief.md': '原型设计说明',
  'analysis/insights.md': '市场洞察报告',
  'analysis/clusters.json': '评论聚类结果',
  'analysis/market.json': '数据中台事实',
  'plan.json': '调研执行计划',
  'raw/reviews.jsonl': '原始评论样本',
  'answer/answer.md': '问数结论报告',
  'answer/result.json': '问数结构化数据',
  'route/decision.json': '意图路由记录',
  'memory/result.json': '记忆提炼结果',
};

/** 节点目录前缀 → 中文阶段名（用于未命名通用产物如 design/result.json 的兜底映射）。 */
const NODE_DIR_LABELS: Record<string, string> = {
  data: '问数阶段',
  supervisor: '主控阶段',
  design: '设计阶段',
  analysis: '分析阶段',
  memory: '记忆阶段',
  review: '评审阶段',
  raw: '采集阶段',
  plan: '规划阶段',
  answer: '问数阶段',
  route: '路由阶段',
};

/**
 * 历史会话标题清洗：
 * 1) 优先展示用户原始提问（input）；
 * 2) 无 input 时剥离 taskId 中的内部前缀与哈希后缀，若仍无中文则按流水线返回中文兜底。
 */
export function displayTaskTitle(input: string | undefined, taskId: string, pipeline?: string | null): string {
  const trimmed = input?.trim();
  if (trimmed !== undefined && trimmed.length > 0) return trimmed;

  const cleaned = taskId
    .trim()
    .replace(/^demo-[0-9a-f]+-/i, '')
    .replace(/^ask-[0-9a-f]+-?/i, '')
    .replace(/-[0-9a-f]{6,12}$/i, '')
    .replace(/^-+|-+$/g, '')
    .trim();

  if (/\p{Script=Han}/u.test(cleaned)) return cleaned;
  if (pipeline === 'supervisor') return '历史智能分析';
  if (pipeline === 'chatbi') return '历史数据问答';
  if (pipeline === 'rihua') return '历史产品调研';
  if (pipeline === 'route') return '历史意图确认';
  return '历史对话';
}

/** 清除历史澄清回填里遗留的英文 id 尾缀（如 `（按成交总额口径，即gmv）` → `（按成交总额口径）`）。 */
export function cleanUserMessage(text: string): string {
  return text.replace(/[，,]即\s*[a-zA-Z0-9_]+(?=）|\))/g, '');
}

/** 将内部产物相对路径映射为易懂的中文业务名称，未命中固定表时按扩展名友好回落。 */
export function artifactLabel(artifactPath: string): string {
  const normalized = artifactPath.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  const exact = ARTIFACT_LABELS[normalized];
  if (exact !== undefined) return exact;

  const reviewMatch = /^review\/review-r(\d+)\.md$/.exec(normalized);
  if (reviewMatch?.[1] !== undefined) return `专家评审报告（第 ${reviewMatch[1]} 轮）`;

  const prdMatch = /^design\/prd-r(\d+)\.md$/.exec(normalized);
  if (prdMatch?.[1] !== undefined) return `产品需求文档（第 ${prdMatch[1]} 轮）`;

  const parts = normalized.split('/');
  const base = parts.at(-1) ?? normalized;
  const parentDir = parts.length >= 2 ? parts[0] : undefined;
  const lower = base.toLowerCase();
  // 针对通用名 result.json / result.md，按所在节点目录前缀转为易懂的阶段中文名
  if (parentDir !== undefined && NODE_DIR_LABELS[parentDir] !== undefined) {
    const dirLabel = NODE_DIR_LABELS[parentDir];
    if (lower === 'result.json' || lower === 'result.jsonl') return `${dirLabel}数据`;
    if (lower === 'result.md') return `${dirLabel}文档`;
  }

  if (lower.endsWith('.md')) {
    const stem = base.slice(0, -3);
    return stem.length > 0 ? `${stem}文档` : '文档';
  }
  if (lower.endsWith('.jsonl')) {
    const stem = base.slice(0, -6);
    return stem.length > 0 ? `${stem}数据` : '数据';
  }
  if (lower.endsWith('.json')) {
    const stem = base.slice(0, -5);
    return stem.length > 0 ? `${stem}数据` : '数据';
  }
  return base.length > 0 ? base : artifactPath;
}
