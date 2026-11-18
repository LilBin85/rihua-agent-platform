import type { Blackboard } from '../../../core/blackboard.js';
import { ANSWER_MD, RESULT_FILE, UNDERSTANDING_FILE } from '../constants.js';
import {
  ChatbiResultSchema,
  UnderstandingSchema,
  type ChatbiResult,
  type MetricCatalogItem,
  type QueryToolResult,
  type Understanding,
} from '../types.js';

/**
 * VALIDATING + ANSWERING（M4-5，代码节点，无 LLM）：
 * - 校验项由代码判定（行数 / 空值 / 量纲范围），不靠模型自评（R-NOD-07 同源）；
 * - 答案 = 数字 + 口径解释 + 证据链（指标定义 / 生效过滤 / 时间范围 / queryId / 编译 SQL）。
 */

export interface ValidationOutcome {
  ok: boolean;
  gaps: string[];
}

export function validateQueryResult(
  result: QueryToolResult | undefined,
  understanding: Understanding,
): ValidationOutcome {
  if (result === undefined) return { ok: false, gaps: ['未取到查询结果'] };
  const gaps: string[] = [];
  if (result.rowCount === 0) gaps.push('查询结果为空：请检查时间范围或过滤条件');
  if (result.rows.length > 0 && result.rows.every((row) => row.value === null)) {
    gaps.push('查询区间内无数据（聚合值为 NULL），不能当作 0 汇报');
  }

  const unit = understanding.metric.length > 0 ? result.evidence.metric.unit : '';
  if (unit === 'ratio') {
    for (const row of result.rows) {
      if (row.value === null) continue;
      const value = Number(row.value);
      if (!Number.isFinite(value) || value < 0 || value > 1) {
        gaps.push(`量纲校验失败：比率型指标出现 ${String(row.value)}（应在 0–1）`);
        break;
      }
    }
  }
  if (unit === 'CNY' || unit === 'count') {
    for (const row of result.rows) {
      if (row.value !== null && Number(row.value) < 0) {
        gaps.push(`量纲校验失败：${unit} 指标出现负值 ${String(row.value)}`);
        break;
      }
    }
  }
  return { ok: gaps.length === 0, gaps };
}

function formatValue(value: unknown, unit: string): string {
  if (value === null || value === undefined) return '—';
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return String(value);
  if (unit === 'ratio') return `${(numeric * 100).toFixed(2)}%`;
  if (unit === 'CNY') return `¥${numeric.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}`;
  if (unit === 'score') return numeric.toFixed(2);
  return numeric.toLocaleString('zh-CN');
}

function rowsToMarkdown(result: QueryToolResult): string {
  const evidence = result.evidence;
  const columns = [...evidence.dimensions];
  if (evidence.granularity !== undefined) columns.push('period');
  columns.push('value');
  if (evidence.comparison !== undefined) columns.push('previous_value', 'growth');

  const header = `| ${columns.join(' | ')} |\n| ${columns.map(() => '---').join(' | ')} |`;
  const lines = result.rows.map((row) => {
    const cells = columns.map((column) => {
      if (column === 'value' || column === 'previous_value') return formatValue(row[column], evidence.metric.unit);
      if (column === 'growth') return formatValue(row[column], 'ratio');
      return String(row[column] ?? '—');
    });
    return `| ${cells.join(' | ')} |`;
  });
  return [header, ...lines].join('\n');
}

function evidenceBlock(result: QueryToolResult): string {
  const evidence = result.evidence;
  return [
    '## 口径与证据',
    `- 指标：${evidence.metric.label}（${evidence.metric.name}）`,
    `- 定义：${evidence.metric.description}`,
    `- 计算：\`${evidence.metric.expression}\``,
    `- 时间范围：${evidence.timeRange.start} ~ ${evidence.timeRange.end}${evidence.granularity === undefined ? '' : `，粒度 ${evidence.granularity}`}`,
    `- 生效过滤：${evidence.filters.map((filter) => `${filter.dimension} in [${filter.values.join('、')}]（${filter.source === 'role' ? '角色范围' : '用户条件'}）`).join('；') || '无'}`,
    `- 角色：${evidence.role}；queryId：${evidence.queryId}`,
    '',
    '编译后的 SQL（由语义层生成，agent 未手写）：',
    '```sql',
    result.sql ?? evidence.metric.expression,
    '```',
    `> 本答案数据为模拟数据，仅用于演示；指标口径以 data/dw/semantic-model.yaml 为准。`,
  ].join('\n');
}

export function buildAnswer(
  question: string,
  understanding: Understanding,
  result: QueryToolResult,
  validation: ValidationOutcome,
): { markdown: string; result: ChatbiResult } {
  const metric = result.evidence.metric;
  const single = result.rows.length === 1 && understanding.dimensions.length === 0 && result.rows[0] !== undefined;
  const summary = single
    ? `${metric.label}：${formatValue(result.rows[0]?.value, metric.unit)}`
    : `${metric.label}：共 ${result.rowCount} 行结果`;

  const markdown = [
    `# 问数回答：${question}`,
    '',
    `**结论**：${summary}`,
    validation.ok ? '' : `> 校验提示（degraded）：${validation.gaps.join('；')}`,
    '',
    result.rowCount > 0 ? rowsToMarkdown(result) : '（查询无数据）',
    '',
    evidenceBlock(result),
  ]
    .filter((line) => line !== '')
    .join('\n');

  const payload: ChatbiResult = {
    taskId: '',
    question,
    state: 'DONE',
    status: validation.ok ? 'ok' : 'degraded',
    metric: metric.name,
    rows: result.rows,
    evidence: result.evidence as unknown as Record<string, unknown>,
    ...(validation.ok ? {} : { gaps: validation.gaps }),
  };
  return { markdown, result: payload };
}

export function buildClarification(
  question: string,
  understanding: Understanding,
  catalog: readonly MetricCatalogItem[],
): { markdown: string; result: ChatbiResult } {
  const options =
    catalog.length >= 2
      ? catalog.slice(0, 4).map((metric) => `${metric.label}（${metric.name}）：${metric.description}`)
      : ['成交总额（gmv）：看整体销售规模', '销量（units_sold）：看件数口径'];
  const markdown = [
    `# 需要澄清：${question}`,
    '',
    '这个问题有多种可能的口径，请补充一个选项后我再查询：',
    '',
    ...options.map((option, index) => `${index + 1}. ${option}`),
    '',
    `> 解析置信度：${understanding.confidence.toFixed(2)}（低于阈值），原因：${understanding.reason}`,
  ].join('\n');
  return {
    markdown,
    result: {
      taskId: '',
      question,
      state: 'CLARIFYING',
      status: 'clarifying',
      clarification: { question, options },
    },
  };
}

export function buildDenied(
  question: string,
  denied: { code: string; message: string },
): { markdown: string; result: ChatbiResult } {
  const markdown = [
    `# 请求被拒绝：${question}`,
    '',
    `**原因**（${denied.code}）：${denied.message}`,
    '',
    '> 角色/范围约束在语义层编译期强制注入，不能通过改写问题绕过。',
  ].join('\n');
  return {
    markdown,
    result: { taskId: '', question, state: 'DENIED', status: 'denied', denied },
  };
}

/** 落盘：answer/answer.md + answer/result.json（taskId 由编排层补齐后写入）。 */
export function writeAnswer(
  blackboard: Blackboard,
  answer: { markdown: string; result: ChatbiResult },
  taskId: string,
): ChatbiResult {
  const parsed = ChatbiResultSchema.parse({ ...answer.result, taskId });
  blackboard.writeFile('answer', ANSWER_MD, `${answer.markdown}\n`);
  blackboard.writeJson('answer', RESULT_FILE, parsed);
  return parsed;
}

export function readUnderstanding(blackboard: Blackboard): Understanding | null {
  const raw = blackboard.readJsonOf('understand', UNDERSTANDING_FILE);
  if (raw === null) return null;
  const parsed = UnderstandingSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
