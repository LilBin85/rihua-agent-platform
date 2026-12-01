import { useEffect, useMemo, useState } from 'react';
import type { TaskSnapshot } from '../../core/inspect';
import { fetchFirstArtifact } from './api';
import { dimensionName, formatMetric, growthText, metricName, unitName } from './labels';
import {
  answerCandidates,
  CHATBI_ANSWER_MD,
  SUPERVISOR_FINAL_RESPONSE,
  yearFallbackQuestion,
} from './story';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface NormalizedAnswerView {
  readonly denied?: { readonly code: string; readonly message: string };
  readonly rows: Record<string, unknown>[];
  readonly evidence: Record<string, unknown>;
  readonly gaps: string[];
  readonly arbitration?: {
    readonly metric: string;
    readonly confidence: number;
    readonly reasoning: string;
    readonly alternatives: string[];
  };
  readonly selfCorrection?: { readonly rounds: number };
  readonly requestedTimeRange?: { readonly start: string; readonly end: string };
  readonly dataThrough?: string;
}

function normalizeAnswerPayload(raw: Record<string, unknown>): NormalizedAnswerView {
  const deniedRaw = isPlainObject(raw.denied) ? raw.denied : undefined;
  const denied =
    deniedRaw !== undefined &&
    typeof deniedRaw.code === 'string' &&
    typeof deniedRaw.message === 'string'
      ? { code: deniedRaw.code, message: deniedRaw.message }
      : undefined;

  if (Array.isArray(raw.queries)) {
    const records: Record<string, unknown>[] = [];
    for (const item of raw.queries) {
      if (isPlainObject(item)) records.push(item);
    }

    const hasValidValue = (record: Record<string, unknown>): boolean =>
      Array.isArray(record.rows) &&
      record.rows.some((row) => isPlainObject(row) && row.value !== null && row.value !== undefined);

    let chosen: Record<string, unknown> | undefined;
    for (let index = records.length - 1; index >= 0; index -= 1) {
      const candidate = records[index];
      if (candidate === undefined) continue;
      const validation = isPlainObject(candidate.validation) ? candidate.validation : undefined;
      if (validation?.ok !== false && hasValidValue(candidate)) {
        chosen = candidate;
        break;
      }
    }
    if (chosen === undefined) {
      for (let index = records.length - 1; index >= 0; index -= 1) {
        const candidate = records[index];
        if (candidate !== undefined && hasValidValue(candidate)) {
          chosen = candidate;
          break;
        }
      }
    }
    chosen ??= records.at(-1) ?? records[0];

    const rows: Record<string, unknown>[] = [];
    if (chosen !== undefined && Array.isArray(chosen.rows)) {
      for (const row of chosen.rows) {
        if (isPlainObject(row)) rows.push(row);
      }
    }
    const evidence = chosen !== undefined && isPlainObject(chosen.evidence) ? chosen.evidence : {};
    const validation =
      chosen !== undefined && isPlainObject(chosen.validation) ? chosen.validation : undefined;

    const mergedGaps: string[] = [];
    const pushGap = (value: unknown): void => {
      if (typeof value === 'string' && value.trim().length > 0 && !mergedGaps.includes(value)) {
        mergedGaps.push(value);
      }
    };
    if (Array.isArray(raw.gaps)) {
      for (const gap of raw.gaps) pushGap(gap);
    }
    if (validation !== undefined && Array.isArray(validation.gaps)) {
      for (const gap of validation.gaps) pushGap(gap);
    }

    const reqRangeRaw = isPlainObject(validation?.requestedTimeRange)
      ? validation.requestedTimeRange
      : isPlainObject(raw.requestedTimeRange)
        ? raw.requestedTimeRange
        : undefined;
    const requestedTimeRange =
      reqRangeRaw !== undefined &&
      typeof reqRangeRaw.start === 'string' &&
      typeof reqRangeRaw.end === 'string'
        ? { start: reqRangeRaw.start, end: reqRangeRaw.end }
        : undefined;

    const dataThrough =
      typeof validation?.dataThrough === 'string'
        ? validation.dataThrough
        : typeof raw.dataThrough === 'string'
          ? raw.dataThrough
          : undefined;

    const selfCorrection =
      typeof raw.selfCorrectionRounds === 'number' && raw.selfCorrectionRounds > 0
        ? { rounds: raw.selfCorrectionRounds }
        : undefined;

    return {
      ...(denied !== undefined ? { denied } : {}),
      rows,
      evidence,
      gaps: mergedGaps,
      ...(selfCorrection !== undefined ? { selfCorrection } : {}),
      ...(requestedTimeRange !== undefined ? { requestedTimeRange } : {}),
      ...(dataThrough !== undefined ? { dataThrough } : {}),
    };
  }

  const rows: Record<string, unknown>[] = [];
  if (Array.isArray(raw.rows)) {
    for (const row of raw.rows) {
      if (isPlainObject(row)) rows.push(row);
    }
  }
  const evidence = isPlainObject(raw.evidence) ? raw.evidence : {};
  const gaps = Array.isArray(raw.gaps)
    ? raw.gaps.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];

  const arbRaw = isPlainObject(raw.arbitration) ? raw.arbitration : undefined;
  const arbitration =
    arbRaw !== undefined &&
    typeof arbRaw.metric === 'string' &&
    typeof arbRaw.confidence === 'number' &&
    typeof arbRaw.reasoning === 'string' &&
    Array.isArray(arbRaw.alternatives)
      ? {
          metric: arbRaw.metric,
          confidence: arbRaw.confidence,
          reasoning: arbRaw.reasoning,
          alternatives: arbRaw.alternatives.filter((item): item is string => typeof item === 'string'),
        }
      : undefined;

  const scRaw = isPlainObject(raw.selfCorrection) ? raw.selfCorrection : undefined;
  const selfCorrection =
    scRaw !== undefined && typeof scRaw.rounds === 'number' ? { rounds: scRaw.rounds } : undefined;

  const reqRangeRaw = isPlainObject(raw.requestedTimeRange) ? raw.requestedTimeRange : undefined;
  const requestedTimeRange =
    reqRangeRaw !== undefined &&
    typeof reqRangeRaw.start === 'string' &&
    typeof reqRangeRaw.end === 'string'
      ? { start: reqRangeRaw.start, end: reqRangeRaw.end }
      : undefined;
  const dataThrough = typeof raw.dataThrough === 'string' ? raw.dataThrough : undefined;

  return {
    ...(denied !== undefined ? { denied } : {}),
    rows,
    evidence,
    gaps,
    ...(arbitration !== undefined ? { arbitration } : {}),
    ...(selfCorrection !== undefined ? { selfCorrection } : {}),
    ...(requestedTimeRange !== undefined ? { requestedTimeRange } : {}),
    ...(dataThrough !== undefined ? { dataThrough } : {}),
  };
}

/**
 * 答案产物路径：优先用 M9 data/queries.json 或 checkpoint，否则回落到 chatbi 的固定位置。
 */
/** 答案卡：结论数字为主角。 */
export function AnswerCard(props: { snapshot: TaskSnapshot; onRetryQuestion?: (question: string) => void }) {
  const [payload, setPayload] = useState<Record<string, unknown> | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [showEvidence, setShowEvidence] = useState(false);
  const [markdownDetail, setMarkdownDetail] = useState<string | null>(null);
  const candidates = useMemo(
    () => answerCandidates(props.snapshot.nodes, props.snapshot.pipeline),
    [props.snapshot],
  );
  const candidatesKey = candidates.join('|');
  // 演示模式与真实模式查的是同一个数仓，数字相同；区别在"听懂问题"那一层。
  // 判定依据：演示 provider 不消耗 token，账本里该任务 tokens 恒为 0（账本是唯一事实源）。
  const isDemo = props.snapshot.globalUsage.tokens === 0;

  useEffect(() => {
    let cancelled = false;
    setMarkdownDetail(null);
    void fetchFirstArtifact(props.snapshot.taskId, candidates).then((content) => {
      if (cancelled) return;
      try {
        if (content === null) throw new Error('结果文件缺失');
        const parsed: unknown = JSON.parse(content);
        if (!isPlainObject(parsed)) throw new Error('结果格式无效');
        setPayload(parsed);
        setLoadFailed(false);
      } catch {
        setPayload(null);
        setLoadFailed(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [props.snapshot.taskId, candidatesKey, candidates]);

  if (loadFailed) return <p className="caution">无法读取这一轮的问数结果。</p>;
  if (payload === null) return <p className="pending">正在读取结果…</p>;

  const view = normalizeAnswerPayload(payload);
  if (view.denied !== undefined) {
    return (
      <section className="conclusion denied">
        <p className="eyebrow">无法回答</p>
        <p className="conclusion-text">{view.denied.message}</p>
        <p className="footnote">该数据超出当前角色的查看范围。权限在查询生成时就已生效，换个问法也绕不过去。</p>
      </section>
    );
  }

  const { rows, evidence, gaps, arbitration, selfCorrection, requestedTimeRange, dataThrough } = view;
  const metric = (isPlainObject(evidence.metric) ? evidence.metric : {}) as {
    name?: string;
    label?: string;
    description?: string;
    unit?: string;
    expression?: string;
  };
  const metricLabel = metric.label ?? metricName(metric.name);
  const dimensions = Array.isArray(evidence.dimensions)
    ? evidence.dimensions.filter((item): item is string => typeof item === 'string')
    : [];
  const filters = Array.isArray(evidence.filters)
    ? evidence.filters.filter(
        (item): item is { dimension: string; values: string[]; source: string } =>
          isPlainObject(item) &&
          typeof item.dimension === 'string' &&
          Array.isArray(item.values) &&
          typeof item.source === 'string',
      )
    : [];
  const timeRange =
    isPlainObject(evidence.timeRange) &&
    typeof evidence.timeRange.start === 'string' &&
    typeof evidence.timeRange.end === 'string'
      ? { start: evidence.timeRange.start, end: evidence.timeRange.end }
      : undefined;
  const granularity = typeof evidence.granularity === 'string' ? evidence.granularity : undefined;
  const comparison = typeof evidence.comparison === 'string' ? evidence.comparison : undefined;

  const fallbackQuestion = requestedTimeRange !== undefined && dataThrough !== undefined
    ? yearFallbackQuestion(props.snapshot.input ?? '', requestedTimeRange, dataThrough)
    : null;
  const hasData = rows.some((row) => row.value != null);
  const first = rows[0];
  const isSingleRow = hasData && rows.length === 1 && first !== undefined;
  const periodLabel = granularity === 'month' ? '月' : granularity === 'quarter' ? '季度' : granularity === 'year' ? '年' : '日';
  const singleRowTags = isSingleRow
    ? [
        ...dimensions.map((dimension) => `${dimensionName(dimension)}：${String(first[dimension] ?? '—')}`),
        ...(first.period !== undefined && first.period !== null ? [`期间：${String(first.period)}`] : []),
      ]
    : [];
  const singleRowTrend =
    isSingleRow && comparison !== undefined && 'growth' in first ? growthText(first.growth) : null;
  const detailDocCandidates =
    props.snapshot.pipeline === 'supervisor'
      ? [SUPERVISOR_FINAL_RESPONSE, CHATBI_ANSWER_MD]
      : [CHATBI_ANSWER_MD, SUPERVISOR_FINAL_RESPONSE];

  return (
    <section className="conclusion">
      <p className="eyebrow">
        {metricLabel}
        {timeRange === undefined ? '' : ` · ${timeRange.start} 至 ${timeRange.end}`}
        {isDemo ? <span className="mode-tag" title="演示模式：确定性规则理解问题，数字来自同一数仓">演示</span> : <span className="mode-tag real" title="真实模式：模型理解问题">模型</span>}
      </p>

      {!hasData ? (
        <p className="big-number small">暂无数据</p>
      ) : isSingleRow ? (
        <>
          <p className="big-number">
            {formatMetric(first.value, metric.unit)}
            <span className="unit">{unitName(metric.unit)}</span>
          </p>
          {singleRowTags.length > 0 || (singleRowTrend !== null && singleRowTrend.text.length > 0) ? (
            <div className="single-row-meta">
              {singleRowTags.map((tag) => (
                <span key={tag} className="single-row-tag">{tag}</span>
              ))}
              {singleRowTrend !== null && singleRowTrend.text.length > 0 ? (
                <span className={`trend-pill ${singleRowTrend.tone}`}>{singleRowTrend.text}</span>
              ) : null}
            </div>
          ) : null}
        </>
      ) : (
        <p className="result-count">共 {rows.length} 项明细</p>
      )}

      {hasData && !isSingleRow ? (
        <div className="table-scroll">
          <table className="data-table">
            <thead>
              <tr>
                {dimensions.length === 0 && !('period' in (first ?? {})) ? <th>项目</th> : null}
                {dimensions.map((dimension) => <th key={dimension}>{dimensionName(dimension)}</th>)}
                {granularity !== undefined ? <th>期间</th> : null}
                <th className="num">数值</th>
                {comparison !== undefined ? <th className="num">变化</th> : null}
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, 24).map((row, index) => {
                const rowTrend = comparison !== undefined && 'growth' in row ? growthText(row.growth) : null;
                return (
                  <tr key={index}>
                    {dimensions.length === 0 && !('period' in row) ? <td>{`第 ${index + 1} 项`}</td> : null}
                    {dimensions.map((dimension) => (
                      <td key={dimension}>{String(row[dimension] ?? '—')}</td>
                    ))}
                    {granularity !== undefined ? <td className="muted-cell">{String(row.period ?? '—')}</td> : null}
                    <td className="num">{formatMetric(row.value, metric.unit)}</td>
                    {comparison !== undefined ? (
                      <td className={`num ${rowTrend?.tone === 'up' ? 'up' : rowTrend?.tone === 'down' ? 'down' : ''}`}>
                        {rowTrend !== null && rowTrend.text !== '' ? (
                          <span className={`trend-pill ${rowTrend.tone}`}>
                            {rowTrend.text.replace('较上期 ', '')}
                          </span>
                        ) : (
                          '—'
                        )}
                      </td>
                    ) : null}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}

      {rows.length > 24 ? <p className="footnote">仅显示前 24 行，完整数据见下方「技术溯源」或右侧「查看产物」。</p> : null}

      {gaps.length > 0 ? <p className="caution">{gaps.join('；')}</p> : null}

      {selfCorrection !== undefined ? (
        <p className="footnote">
          已自动重查 {selfCorrection.rounds} 次，实际查询区间见上方。
        </p>
      ) : null}

      {arbitration !== undefined ? (
        <p className="footnote">
          你这句话可能对应不止一个口径，已按「{metricName(arbitration.metric)}」作答
          （置信度 {Math.round(arbitration.confidence * 100)}%）。其他可能：{arbitration.alternatives.map(metricName).join('、')}。
        </p>
      ) : null}

      <div className="conclusion-actions">
        {fallbackQuestion !== null && props.onRetryQuestion !== undefined ? (
          <button type="button" className="text-btn" onClick={() => props.onRetryQuestion?.(fallbackQuestion)}>
            改查 {dataThrough?.slice(0, 4)} 年
          </button>
        ) : null}
        <button type="button" className="text-btn" onClick={() => setShowEvidence(!showEvidence)}>
          {showEvidence ? '收起口径说明' : hasData ? '这个数字怎么来的' : '查看查询口径'}
        </button>
      </div>

      {showEvidence ? (
        <div className="evidence">
          <dl>
            <dt>指标定义</dt>
            <dd>{metric.description}</dd>
            {timeRange === undefined ? null : (
              <>
                <dt>统计区间</dt>
                <dd>
                  {timeRange.start} 至 {timeRange.end}
                  {granularity === undefined ? '' : `，按${periodLabel}汇总`}
                </dd>
              </>
            )}
            <dt>生效的数据范围</dt>
            <dd>
              {filters.length === 0
                ? '全部数据'
                : filters
                    .map(
                      (filter) =>
                        `${dimensionName(filter.dimension)} 限定为 ${filter.values.join('、')}${filter.source === 'role' ? '（角色权限）' : '（你的提问）'}`,
                    )
                    .join('；')}
            </dd>
          </dl>
          <details className="evidence-tech">
            <summary>技术溯源（开发核对用）</summary>
            <dl>
              <dt>计算方式</dt>
              <dd><code>{metric.expression ?? '—'}</code></dd>
              {typeof evidence.queryId === 'string' ? (
                <>
                  <dt>查询编号</dt>
                  <dd><code>{evidence.queryId}</code></dd>
                </>
              ) : null}
              <dt>原始数据</dt>
              <dd>
                <button
                  type="button"
                  className="text-btn"
                  onClick={() => {
                    void fetchFirstArtifact(props.snapshot.taskId, detailDocCandidates).then((text) => {
                      if (text !== null) setMarkdownDetail(text);
                    });
                  }}
                >
                  查看完整结果文件
                </button>
              </dd>
            </dl>
            {markdownDetail !== null ? <pre className="step-artifact">{markdownDetail}</pre> : null}
          </details>
        </div>
      ) : null}
    </section>
  );
}
