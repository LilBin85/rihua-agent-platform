import { useEffect, useMemo, useState } from 'react';
import type { TaskSnapshot } from '../../core/inspect';
import { fetchFirstArtifact } from './api';
import { dimensionName, formatMetric, growthText, metricName, unitName } from './labels';
import { answerCandidates, CHATBI_ANSWER_MD, yearFallbackQuestion } from './story';

/**
 * 答案产物路径：优先用 checkpoint（rihua 有），否则回落到 chatbi 的固定位置。
 *
 * 关键：chatbi 是线性流程、不写 checkpoint（`state.checkpoints` 为空），
 * 之前只从 checkpoint 找 answer 节点，导致 chatbi 的答案与澄清选项永远渲染不出来。
 */
/** 答案卡：结论数字为主角。 */
export function AnswerCard(props: { snapshot: TaskSnapshot; onRetryQuestion?: (question: string) => void }) {
  const [payload, setPayload] = useState<Record<string, unknown> | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [showEvidence, setShowEvidence] = useState(false);
  const candidates = useMemo(() => answerCandidates(props.snapshot.nodes), [props.snapshot]);
  const candidatesKey = candidates.join('|');
  // 演示模式与真实模式查的是同一个数仓，数字相同；区别在"听懂问题"那一层。
  // 判定依据：演示 provider 不消耗 token，账本里该任务 tokens 恒为 0（账本是唯一事实源）。
  const isDemo = props.snapshot.globalUsage.tokens === 0;

  useEffect(() => {
    let cancelled = false;
    void fetchFirstArtifact(props.snapshot.taskId, candidates).then((content) => {
      if (cancelled) return;
      try {
        if (content === null) throw new Error('结果文件缺失');
        const parsed: unknown = JSON.parse(content);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('结果格式无效');
        setPayload(parsed as Record<string, unknown>);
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

  const denied = payload.denied as { code: string; message: string } | undefined;
  if (denied !== undefined) {
    return (
      <section className="conclusion denied">
        <p className="eyebrow">无法回答</p>
        <p className="conclusion-text">{denied.message}</p>
        <p className="footnote">该数据超出当前角色的查看范围。权限在查询生成时就已生效，换个问法也绕不过去。</p>
      </section>
    );
  }

  const rows = Array.isArray(payload.rows) ? (payload.rows as Record<string, unknown>[]) : [];
  const evidence =
    payload.evidence !== null && typeof payload.evidence === 'object'
      ? (payload.evidence as Record<string, unknown>)
      : {};
  const metric = (evidence.metric as { name?: string; label?: string; description?: string; unit?: string; expression?: string } | undefined) ?? {};
  const metricLabel = metric.label ?? metricName(metric.name);
  const dimensions = Array.isArray(evidence.dimensions) ? (evidence.dimensions as string[]) : [];
  const filters = Array.isArray(evidence.filters)
    ? (evidence.filters as { dimension: string; values: string[]; source: string }[])
    : [];
  const timeRange = evidence.timeRange as { start: string; end: string } | undefined;
  const granularity = evidence.granularity as string | undefined;
  const comparison = evidence.comparison as string | undefined;
  const gaps = Array.isArray(payload.gaps) ? (payload.gaps as string[]) : [];
  const arbitration = payload.arbitration as
    | { metric: string; confidence: number; reasoning: string; alternatives: string[] }
    | undefined;
  const selfCorrection = payload.selfCorrection as { rounds: number } | undefined;

  const requestedTimeRange = payload.requestedTimeRange as typeof timeRange;
  const dataThrough = payload.dataThrough as string | undefined;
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
                    void fetchFirstArtifact(props.snapshot.taskId, [CHATBI_ANSWER_MD]).then((text) => {
                      if (text !== null) setPayload({ ...payload, _md: text });
                    });
                  }}
                >
                  查看完整结果文件
                </button>
              </dd>
            </dl>
            {typeof payload._md === 'string' ? <pre className="step-artifact">{payload._md}</pre> : null}
          </details>
        </div>
      ) : null}
    </section>
  );
}
