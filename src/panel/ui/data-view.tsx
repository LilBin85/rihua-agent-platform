import { useEffect, useState } from 'react';
import { fetchDataPlatform, type DataPlatform } from './api';
import { LineChart, RadarChart } from './charts';
import { columnName, dimensionName, formatCell, metricName, tableName, unitName, unitOfMetric } from './labels';

/** 数据中台只读视图：展示语义层指标、数据概览图表、权限边界与仓库样例。 */
export function DataView() {
  const [data, setData] = useState<DataPlatform | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetchDataPlatform()
      .then((value) => {
        if (cancelled) return;
        setData(value);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => {
      cancelled = true;
    };
  }, []);
  if (error !== null) return <div className="data-page"><p className="caution">{error}</p></div>;
  if (data === null) {
    return (
      <div className="data-page">
        <p className="pending">
          <span className="pending-dot" aria-hidden="true" />
          正在加载数据中台…
        </p>
      </div>
    );
  }
  const { semantic, warehouse, usage, overview } = data;
  return (
    <div className="data-page">
      <header className="page-head">
        <div>
          <p className="eyebrow">语义层与数据底座</p>
          <h1>数据中台</h1>
          <p className="sub">问数只能用下面这些已认证的口径回答。口径定义在这里，不在提示词里——这是答案可信的由来。</p>
        </div>
        {semantic.synthetic ? <span className="meta-chip dim">模拟演示数据集</span> : null}
      </header>
      {semantic.synthetic ? <p className="footnote">以下指标与数据均为固定随机种子生成的模拟数据，仅用于演示。</p> : null}

      <section className="block">
        <h2>数据概览</h2>
        {overview.available ? (
          <div className="data-card">
            <p className="footnote">{overview.scopeNote}</p>
            <div className="chart-row">
              <div className="chart-cell">
                <p className="chart-title">品类结构对比（六维）</p>
                <RadarChart
                  dimensions={overview.radar.dimensions.map((item) => ({ label: item.label, unit: item.unit }))}
                  series={overview.radar.series}
                />
                <p className="footnote">
                  每个指标按「品类间的最大值」归一化到 0–100 分，只表示结构强弱，不是绝对值；差评率刻意不在图上（它越低越好，混进来会被读反）。
                </p>
              </div>
              <div className="chart-cell">
                <p className="chart-title">{overview.trend.label}月度趋势（按品类对比）</p>
                <LineChart periods={overview.trend.periods} series={overview.trend.series} unit={overview.trend.unit} />
                <p className="footnote">
                  同一时间窗内的月度合计，单位为{unitName(overview.trend.unit) || '—'}；悬停数据点可看具体数值。
                </p>
              </div>
            </div>
          </div>
        ) : (
          <p className="caution">{overview.note ?? '暂无图表数据'}</p>
        )}
      </section>

      <section className="block">
        <h2>认证指标</h2>
        <div className="metric-grid">
          {semantic.metrics.map((metric) => (
            <article key={metric.name} className="metric-card">
              <div className="metric-card-head">
                <span className="metric-label">{metric.label}</span>
                {metric.certified ? <span className="tag ok">已认证</span> : <span className="tag">未认证</span>}
              </div>
              <p className="metric-desc">{metric.description}</p>
              <p className="metric-meta">
                单位 {unitOfMetric(metric.description, metric.unit) || '—'} · 可按 {metric.dimensions.map(dimensionName).join('、')} 拆分
              </p>
              {metric.aliases.length > 0 ? (
                <p className="metric-meta">也常被叫做：{metric.aliases.join('、')}</p>
              ) : null}
              <p className="metric-meta">
                计算依据：{tableName(metric.table)} 的 {metric.columns.map(columnName).join('、') || '—'}
                {metric.dimensions.length > 0
                  ? `；按 ${metric.dimensions
                      .map((name) => {
                        const dimension = semantic.dimensions.find((item) => item.name === name);
                        return dimension === undefined ? dimensionName(name) : `${dimensionName(name)}（取自${tableName(dimension.table)}）`;
                      })
                      .join('、')} 分组`
                  : ''}
              </p>
              <details className="metric-tech">
                <summary>技术定义（开发核对用）</summary>
                <div className="metric-tech-body">
                  <code>{metric.expression}</code>
                  <p className="metric-meta">
                    时间字段 {metric.time.column}，支持粒度 {metric.time.granularities.join('、')}，默认 {metric.time.default}
                  </p>
                </div>
              </details>
            </article>
          ))}
        </div>
      </section>

      <section className="block">
        <h2>指标使用情况</h2>
        <div className="data-card">
          {usage.totalAnswers === 0 ? (
            <p className="metric-meta">还没有已完成的问数记录。问过一次之后，这里会统计每个口径被问了多少次。</p>
          ) : (
            <>
              <p className="metric-meta">基于 {usage.totalAnswers} 次已回答的提问统计（来自各任务的答案文件，不是手填的热度）。</p>
              <div className="table-scroll">
                <table className="data-table compact">
                  <thead><tr><th>指标</th><th className="num">被问次数</th></tr></thead>
                  <tbody>
                    {usage.byMetric.map((item) => (
                      <tr key={item.name}>
                        <td>{metricName(item.name)}</td>
                        <td className="num">{item.count}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </div>
      </section>

      <section className="block">
        <h2>数据权限</h2>
        <div className="role-grid">
          {semantic.roles.map((role) => (
            <div key={role.name} className="role">
              <p className="role-name">{role.label}</p>
              <p className="role-scope">
                可查看 {role.metrics.map(metricName).join('、')}；数据范围限定在{' '}
                {role.scope.map((scope) => `${dimensionName(scope.dimension)}（${scope.values.join('、')}）`).join('，')}。
                超出范围的请求会在生成查询时直接拒绝，而不是查完再筛掉。
              </p>
            </div>
          ))}
        </div>
      </section>

      <section className="block">
        <h2>数据仓库</h2>
        {warehouse.available ? (
          <>
            <p className="metric-meta">
              {warehouse.dateRange === undefined
                ? '数据为固定随机种子生成，可完全复现。'
                : `数据覆盖 ${warehouse.dateRange.min} 至 ${warehouse.dateRange.max}，固定随机种子生成，可完全复现。`}
            </p>
            <div className="table-list">
              {warehouse.tables.map((table) => (
                <details key={table.table} className="table-card">
                  <summary>
                    <span className="table-name">{tableName(table.table)}</span>
                    <span className="metric-meta">
                      {table.rows.toLocaleString('zh-CN')} 行 · {table.columns.length} 个字段
                      {table.nullRate === undefined
                        ? ''
                        : ` · ${columnName(table.nullRate.column)} 空值率 ${(table.nullRate.ratio * 100).toFixed(2)}%`}
                    </span>
                  </summary>
                  <div className="table-detail">
                    {table.sample.length > 0 ? (
                      <>
                        <p className="metric-meta">
                          样例预览（前 {table.sample.length} 行，表头已中文化{table.columns.length > 6 ? '；表格可横向滚动' : ''}）
                        </p>
                        <div className="table-scroll">
                          <table className="data-table compact">
                            <thead>
                              <tr>
                                {Object.keys(table.sample[0] ?? {}).map((column) => (
                                  <th key={column}>{columnName(column)}</th>
                                ))}
                              </tr>
                            </thead>
                            <tbody>
                              {table.sample.map((row, index) => (
                                <tr key={index}>
                                  {Object.keys(table.sample[0] ?? {}).map((column) => {
                                    const value = row[column];
                                    // 编号与日期是标识不是量，原样显示；金额/计数/评分按中文习惯格式化
                                    const numeric =
                                      typeof value === 'number' ? formatCell(column, value) : String(value ?? '—');
                                    return (
                                      <td key={column} className={typeof value === 'number' ? 'num' : undefined}>
                                        {numeric}
                                      </td>
                                    );
                                  })}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </>
                    ) : (
                      <p className="metric-meta">暂无样例行数据。</p>
                    )}
                    <details className="metric-tech">
                      <summary>技术字段对照（开发核对用）</summary>
                      <div className="metric-tech-body">
                        <ul className="column-list">
                          {table.columns.map((column) => (
                            <li key={column.name}>
                              <span className="column-cn">{columnName(column.name)}</span>
                              <code className="column-physical">{column.name}</code>
                              <span className="metric-meta">{column.type}</span>
                            </li>
                          ))}
                        </ul>
                        {table.sample.length > 0 ? (
                          <p className="metric-meta">原始表头：{Object.keys(table.sample[0] ?? {}).join('、')}</p>
                        ) : null}
                      </div>
                    </details>
                  </div>
                </details>
              ))}
            </div>
          </>
        ) : (
          <p className="caution">{warehouse.note}</p>
        )}
      </section>
    </div>
  );
}
