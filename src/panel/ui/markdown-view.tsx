import type { MarkdownBlock, ParsedReport } from './story';

/** 渲染解析后的 Markdown 块集合（标题/引用/列表/带横向滚动的紧凑表格）。 */
export function MarkdownBlocks({ blocks }: { blocks: MarkdownBlock[] }) {
  return (
    <>
      {blocks.map((block, index) => {
        if (block.type === 'h1') return <h2 key={index}>{block.text}</h2>;
        if (block.type === 'h2') return <h3 key={index}>{block.text}</h3>;
        if (block.type === 'h3') return <h4 key={index}>{block.text}</h4>;
        if (block.type === 'quote') {
          return (
            <blockquote key={index} className="md-quote">
              {block.text}
            </blockquote>
          );
        }
        if (block.type === 'list') {
          return (
            <ul key={index} className="md-list">
              {block.items.map((item, itemIndex) => (
                <li key={itemIndex}>{item}</li>
              ))}
            </ul>
          );
        }
        if (block.type === 'table') {
          return (
            <div key={index} className="table-scroll">
              <table className="data-table compact">
                <thead>
                  <tr>
                    {block.headers.map((header, headerIndex) => (
                      <th key={headerIndex}>{header}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, rowIndex) => (
                    <tr key={rowIndex}>
                      {row.map((cell, cellIndex) => (
                        <td key={cellIndex}>{cell}</td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        return <p key={index}>{block.text}</p>;
      })}
    </>
  );
}

/** 调研报告结构化视图：顶部状态标签、正文主栏与默认收起的技术附录。 */
export function StructuredReportView({ report }: { report: ParsedReport }) {
  return (
    <section className="report">
      {report.title !== null && report.title.trim().length > 0 ? (
        <h2 className="report-title">{report.title}</h2>
      ) : null}
      {report.metaChips.length > 0 ? (
        <div className="report-meta-chips">
          {report.metaChips.map((chip, index) => (
            <span key={index} className={`meta-chip ${chip.tone ?? 'dim'}`}>
              {chip.label}
            </span>
          ))}
        </div>
      ) : null}
      <MarkdownBlocks blocks={report.mainBlocks} />
      {report.appendixSections.length > 0 ? (
        <details className="report-appendix">
          <summary>查看交付物清单与引用溯源（技术核对）</summary>
          <div className="report-appendix-body">
            {report.appendixSections.map((section, index) => (
              <section key={index} className="report-appendix-section">
                <h3>{section.title}</h3>
                <MarkdownBlocks blocks={section.blocks} />
              </section>
            ))}
          </div>
        </details>
      ) : null}
    </section>
  );
}
