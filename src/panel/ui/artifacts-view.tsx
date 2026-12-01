import { useEffect, useMemo, useState } from 'react';
import type { TaskSnapshot } from '../../core/inspect';
import { fetchArtifact, fetchJson } from './api';
import { artifactLabel } from './labels';
import { MarkdownBlocks, StructuredReportView } from './markdown-view';
import { parseMarkdown, parseStructuredReport, cleanReportText } from './story';

/**
 * 产物侧栏（宽屏三栏 / 中窄屏浮层抽屉）：按任务列出产出文件并结构化预览。
 *
 * - supervisor 探测 M9 全部规范产物（`final-response.md`、`data/`、`raw/`、`design/` 等）；
 * - rihua 的产物清单来自 snapshot.artifacts（checkpoint.outputPath），并在终态 DONE 时补充探测 final-report.md；
 * - chatbi 不写 checkpoint，仅在 pipeline === 'chatbi' 时探测固定候选（answer/），避免跨流水线触发 400。
 * 只读：读取仍走既有 GET /api/tasks/:id/artifact，不新增后端接口。
 */

/** supervisor 的固定产物探测清单（存在才显示）。 */
const SUPERVISOR_CANDIDATES = [
  'design/final-report.md',
  'final-response.md',
  'result.json',
  'clarification.md',
  'clarification.json',
  'data/queries.json',
  'raw/clusters.json',
  'raw/reviews.jsonl',
  'design/insights.md',
  'design/prd.md',
  'design/features.json',
  'design/prototype-brief.md',
];

/** chatbi 的固定候选：仅 chatbi 流水线按此顺序探测（存在才显示）。 */
const CHATBI_CANDIDATES = ['answer/answer.md', 'answer/result.json'];

function isMarkdown(artifactPath: string): boolean {
  return artifactPath.toLowerCase().endsWith('.md');
}

function isJson(artifactPath: string): boolean {
  return artifactPath.toLowerCase().endsWith('.json');
}

function formatJsonContent(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    return JSON.stringify(parsed, null, 2);
  } catch {
    return raw;
  }
}

export function ArtifactsPanel(props: {
  taskId: string;
  wide: boolean;
  onToggleWide: () => void;
  onClose: () => void;
}) {
  const [files, setFiles] = useState<string[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [content, setContent] = useState<string | null>(null);
  const [contentError, setContentError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // 任务变了就整栏重置：文件清单、选中项、内容都不沿用上一轮。
  useEffect(() => {
    let cancelled = false;
    setFiles(null);
    setSelected(null);
    setContent(null);
    setContentError(null);
    setError(null);
    void fetchJson<TaskSnapshot>(`/api/tasks/${encodeURIComponent(props.taskId)}`)
      .then(async (snapshot) => {
        const refs = snapshot.artifacts.filter((item) => item.exists).map((item) => item.path);
        const candidates =
          snapshot.pipeline === 'supervisor'
            ? SUPERVISOR_CANDIDATES
            : snapshot.pipeline === 'chatbi'
              ? CHATBI_CANDIDATES
              : snapshot.pipeline === 'rihua' && snapshot.state === 'DONE'
                ? ['final-report.md']
                : [];
        const extras: string[] = [];
        for (const candidate of candidates) {
          if (refs.includes(candidate)) continue;
          try {
            await fetchArtifact(props.taskId, candidate);
            extras.push(candidate);
          } catch {
            // 候选不存在（该流水线没有这类产物），跳过。
          }
        }
        if (cancelled) return;
        const merged = [...new Set([...refs, ...extras])];
        const initial = merged.includes('design/final-report.md')
          ? 'design/final-report.md'
          : merged.includes('final-report.md')
            ? 'final-report.md'
            : merged.includes('final-response.md')
              ? 'final-response.md'
              : (merged.find(isMarkdown) ?? merged[0] ?? null);
        setFiles(merged);
        setSelected(initial);
        if (merged.length === 0) setError('这个任务还没有产物。');
      })
      .catch(() => {
        if (!cancelled) {
          setFiles([]);
          setError('无法读取任务详情。');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [props.taskId]);

  useEffect(() => {
    if (selected === null) return;
    let cancelled = false;
    setContent(null);
    setContentError(null);
    void fetchArtifact(props.taskId, selected)
      .then((text) => {
        if (!cancelled) {
          setContent(text);
          setContentError(null);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setContent(null);
          setContentError('无法读取该产物文件。');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [props.taskId, selected]);

  const isStructuredFinalReport =
    selected === 'final-report.md' || selected === 'design/final-report.md';
  const parsedReport = useMemo(
    () => (isStructuredFinalReport && content !== null ? parseStructuredReport(content) : null),
    [isStructuredFinalReport, content],
  );
  const parsedBlocks = useMemo(
    () =>
      selected !== null && !isStructuredFinalReport && isMarkdown(selected) && content !== null
        ? parseMarkdown(cleanReportText(content))
        : null,
    [selected, isStructuredFinalReport, content],
  );
  const formattedJson = useMemo(
    () => (selected !== null && isJson(selected) && content !== null ? formatJsonContent(content) : null),
    [selected, content],
  );

  return (
    <>
      <div className="artifacts-backdrop" onClick={props.onClose} aria-hidden="true" />
      <aside className={props.wide ? 'artifacts wide' : 'artifacts'} aria-label="任务产物">
        <header className="artifacts-head">
          <div className="artifacts-title-wrap">
            <span className="artifacts-title">任务产物</span>
            {selected === null ? null : (
              <span className="artifacts-subtitle">{artifactLabel(selected)}</span>
            )}
          </div>
          <div className="artifacts-head-actions">
            <button
              type="button"
              className="artifacts-wide-btn"
              onClick={props.onToggleWide}
            >
              {props.wide ? '还原' : '加宽'}
            </button>
            <button
              type="button"
              className="artifacts-close"
              onClick={props.onClose}
              aria-label="关闭产物栏"
            >
              ×
            </button>
          </div>
        </header>

        {files !== null && files.length > 0 ? (
          <nav className="artifacts-tabs" aria-label="产物文件">
            {files.map((file) => (
              <button
                key={file}
                type="button"
                className={file === selected ? 'artifact-tab on' : 'artifact-tab'}
                onClick={() => setSelected(file)}
                title={file}
              >
                {artifactLabel(file)}
              </button>
            ))}
          </nav>
        ) : null}

        <div className="artifacts-body">
          {files === null ? (
            <p className="pending">正在加载…</p>
          ) : error !== null ? (
            <p className="caution">{error}</p>
          ) : selected === null ? null : contentError !== null ? (
            <p className="caution">{contentError}</p>
          ) : content === null ? (
            <p className="pending">正在读取…</p>
          ) : parsedReport !== null ? (
            <StructuredReportView report={parsedReport} />
          ) : parsedBlocks !== null ? (
            <section className="report">
              <MarkdownBlocks blocks={parsedBlocks} />
            </section>
          ) : formattedJson !== null ? (
            <pre className="artifacts-raw">{formattedJson}</pre>
          ) : (
            <pre className="artifacts-raw">{content}</pre>
          )}
        </div>
      </aside>
    </>
  );
}
