import {
  DATA_ANALYST_GROWTH_JUMP_RATIO,
  DATA_ANALYST_MAX_SELF_CORRECT_ROUNDS,
  DATA_MAX_DATE,
} from './constants.js';
import type {
  DataAnalystQueryResult,
  DataQueriesFile,
  PersistedQueryRecord,
  QueryTimeRange,
  QueryValidationIssue,
  QueryValidationOutcome,
} from './types.js';

/**
 * 数据问数确定性校验与渲染（R-NOD-03 / R-NOD-07）：
 * - 纯函数、无 IO、无时间依赖；
 * - 校验项（未来区间 / 空结果 / 全 NULL / 量纲越界 / 同环比突变）全部由代码判定；
 * - 事实表 Markdown 直接从持久化结构渲染，模型只解释数字、不改算数字。
 */

function parseFiniteNumber(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return null;
    const numeric = Number(trimmed);
    return Number.isFinite(numeric) ? numeric : null;
  }
  return null;
}

/** 校验单次语义层查询结果是否可信，并返回结构化 `issues[]` 区分可纠正与不可纠正问题。 */
export function validateQueryResult(
  result: DataAnalystQueryResult | undefined,
  requestedTimeRange?: QueryTimeRange,
): QueryValidationOutcome {
  if (result === undefined) {
    const suggestion = '查询没有返回结果，请检查时间范围与过滤条件';
    return {
      ok: false,
      gaps: [suggestion],
      issues: [
        {
          code: 'empty_result',
          location: 'result',
          suggestion,
          correctable: false,
        },
      ],
    };
  }

  const effectiveRange = requestedTimeRange ?? result.evidence.timeRange;
  if (effectiveRange.start > DATA_MAX_DATE) {
    const suggestion = `请求区间没有数据：模拟数仓截至 ${DATA_MAX_DATE}，未替换为其他区间。`;
    return {
      ok: false,
      gaps: [suggestion],
      issues: [
        {
          code: 'empty_result',
          location: 'rows',
          suggestion,
          correctable: false,
        },
      ],
      outsideCoverage: true,
      requestedTimeRange: effectiveRange,
      dataThrough: DATA_MAX_DATE,
    };
  }

  const issues: QueryValidationIssue[] = [];
  const isEmpty = result.rowCount === 0 || result.rows.length === 0;
  const allNull =
    result.rows.length > 0 &&
    result.rows.every((row) => row.value === null || row.value === undefined);

  if (isEmpty || allNull) {
    issues.push({
      code: allNull ? 'null_values' : 'empty_result',
      location: allNull ? 'value' : 'rows',
      suggestion: allNull
        ? '查询区间内无数据（聚合值为 NULL），不能当作 0 汇报'
        : '查询结果为空：请检查时间范围或过滤条件',
      correctable: false,
    });
  }

  const unit = result.evidence.metric.unit;
  const invalidValue = result.rows.find((row) => {
    if (row.value === null || row.value === undefined) return false;
    const value = parseFiniteNumber(row.value);
    if (value === null) return true;
    if (unit === 'ratio') return value < 0 || value > 1;
    if (unit === 'CNY' || unit === 'count') return value < 0;
    return false;
  });
  if (invalidValue !== undefined) {
    issues.push({
      code: 'unit_mismatch',
      location: 'value',
      suggestion: `量纲校验失败：${unit} 指标出现 ${String(invalidValue.value)}（不在该指标合理值域）`,
      correctable: true,
    });
  }

  const hasComparison =
    result.evidence.comparison !== undefined ||
    result.rows.some((row) => row.growth !== undefined);
  if (hasComparison) {
    const jump = result.rows.find((row) => {
      if (row.growth === null || row.growth === undefined) return false;
      const growth = parseFiniteNumber(row.growth);
      return growth === null || Math.abs(growth) > DATA_ANALYST_GROWTH_JUMP_RATIO;
    });
    if (jump !== undefined) {
      issues.push({
        code: 'growth_jump',
        location: 'growth',
        suggestion: `同环比突变：growth=${String(jump.growth)} 超过 ±${DATA_ANALYST_GROWTH_JUMP_RATIO * 100}%，请核对对比基期与粒度`,
        correctable: true,
      });
    }
  }

  return {
    ok: issues.length === 0,
    gaps: issues.map((issue) => issue.suggestion),
    issues,
  };
}

function formatMetricValue(value: unknown, unit: string): string {
  if (value === null || value === undefined) return '—';
  const numeric = parseFiniteNumber(value);
  if (numeric === null) return String(value);
  if (unit === 'ratio') return `${(numeric * 100).toFixed(2)}%`;
  if (unit === 'CNY') return `¥${numeric.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}`;
  if (unit === 'score') return numeric.toFixed(2);
  return numeric.toLocaleString('zh-CN');
}

function rowsToMarkdown(
  record: PersistedQueryRecord,
  visibleRows: readonly Record<string, unknown>[],
): string {
  const { evidence } = record;
  const columns = [...evidence.dimensions];
  if (evidence.granularity !== undefined) columns.push('period');
  columns.push('value');
  const hasComparison =
    evidence.comparison !== undefined ||
    visibleRows.some((row) => row.previous_value !== undefined || row.growth !== undefined);
  if (hasComparison) columns.push('previous_value', 'growth');

  const header = `| ${columns.join(' | ')} |\n| ${columns.map(() => '---').join(' | ')} |`;
  const lines = visibleRows.map((row) => {
    const cells = columns.map((column) => {
      if (column === 'value' || column === 'previous_value') {
        return formatMetricValue(row[column], evidence.metric.unit);
      }
      if (column === 'growth') {
        return formatMetricValue(row[column], 'ratio');
      }
      return String(row[column] ?? '—');
    });
    return `| ${cells.join(' | ')} |`;
  });
  return [header, ...lines].join('\n');
}

function renderSingleQuerySection(record: PersistedQueryRecord, index: number): string {
  const { evidence, validation } = record;
  const metric = evidence.metric;
  const outsideCoverage =
    validation.outsideCoverage === true || evidence.timeRange.start > DATA_MAX_DATE;
  const visibleRows = outsideCoverage
    ? record.rows.filter((row) => row.value === null || row.value === undefined)
    : record.rows;
  const hasData = visibleRows.some((row) => row.value !== null && row.value !== undefined);
  const singleScalar =
    visibleRows.length === 1 &&
    evidence.dimensions.length === 0 &&
    evidence.granularity === undefined;

  const summary = !hasData
    ? `${metric.label}：无数据`
    : singleScalar
      ? `${metric.label}：${formatMetricValue(visibleRows[0]?.value, metric.unit)}`
      : `${metric.label}：共 ${visibleRows.length} 行结果`;

  const filtersText =
    evidence.filters
      .map(
        (filter) =>
          `${filter.dimension} in [${filter.values.join('、')}]（${filter.source === 'role' ? '角色范围' : '用户条件'}）`,
      )
      .join('；') || '无';

  const lines: string[] = [
    `## 查询 #${index + 1}：${metric.label}（${metric.name}）`,
    '',
    `**结论**：${summary}`,
  ];

  if (!validation.ok) {
    lines.push(`> 校验提示（degraded）：${validation.gaps.join('；')}`);
  }

  lines.push('', hasData ? rowsToMarkdown(record, visibleRows) : '（查询无数据）', '');
  lines.push(
    '### 口径与证据',
    `- 指标：${metric.label}（${metric.name}）`,
    `- 定义：${metric.description}`,
    `- 计算：\`${metric.expression}\`（单位：${metric.unit}）`,
    `- 时间范围：${evidence.timeRange.start} ~ ${evidence.timeRange.end}${evidence.granularity === undefined ? '' : `，粒度 ${evidence.granularity}`}`,
  );
  if (outsideCoverage) {
    lines.push(
      `- 数据覆盖截至：${validation.dataThrough ?? DATA_MAX_DATE}（请求区间超出模拟数仓覆盖范围，未替换为其他区间）`,
    );
  }
  lines.push(
    `- 生效过滤：${filtersText}`,
    `- 角色：${evidence.role}；queryId：${evidence.queryId}`,
    '',
    '编译后的 SQL（由语义层生成，agent 未手写）：',
    '```sql',
    record.sql ?? metric.expression,
    '```',
  );
  return lines.join('\n');
}

/** 直接从 `data/queries.json` 渲染完整数据中台事实 Markdown（数值由代码渲染，不经模型改算）。 */
export function renderQueriesFactMarkdown(file: DataQueriesFile): string {
  const sections: string[] = [];

  if (file.denied !== undefined) {
    sections.push(
      [
        '# 数据中台查询结果（已拒绝）',
        '',
        `**拒绝原因**（${file.denied.code}）：${file.denied.message}`,
        '',
        '> 角色/范围约束在语义层编译期强制注入，不能通过改写问题绕过。',
      ].join('\n'),
    );
  } else {
    sections.push('# 数据中台查询事实');
  }

  if (file.queries.length > 0) {
    sections.push(
      ...file.queries.map((record, index) => renderSingleQuerySection(record, index)),
    );
  } else if (file.denied === undefined) {
    sections.push('（本次未取到可用数据中台查询结果）');
  }

  const governanceMeta: string[] = [];
  if (file.selfCorrectionRounds > 0) {
    governanceMeta.push(
      `- 自纠错轮次：${file.selfCorrectionRounds} / ${DATA_ANALYST_MAX_SELF_CORRECT_ROUNDS}`,
    );
  }
  if (file.rawSqlRejected > 0) {
    governanceMeta.push(`- 已拦截裸 SQL 工具调用：${file.rawSqlRejected} 次`);
  }
  if (file.gaps.length > 0) {
    governanceMeta.push(...file.gaps.map((gap) => `- 缺口：${gap}`));
  }

  if (governanceMeta.length > 0) {
    sections.push(['## 校验与缺口声明', '', ...governanceMeta].join('\n'));
  }

  sections.push(
    '> 本答案数据为模拟数据，仅用于演示；指标口径与数值由语义层及代码直接渲染，模型未参与计算。',
  );

  return sections.join('\n\n');
}
