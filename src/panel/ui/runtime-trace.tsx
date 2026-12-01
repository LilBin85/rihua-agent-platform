import { useEffect, useMemo, useState } from 'react';
import type { NodeSessionMeta, TaskSnapshot } from '../../core/inspect';
import { fetchTaskSessions } from './api';
import { buildRuntimeTimeline, nodeLabel } from './story';

/**
 * M7-6：默认收起的运行轨迹与节点会话抽屉。
 * 合并呈现状态事件（events.jsonl）与 Pi 运行时轨迹（trace.jsonl），并在展开时按需拉取
 * `/api/tasks/:id/sessions` 受控元数据；绝不预览或请求原始 transcript/prompt/tool payload。
 */
export function RuntimeTracePanel(props: { snapshot: TaskSnapshot }) {
  const { snapshot } = props;
  const [open, setOpen] = useState(false);
  const [sessions, setSessions] = useState<NodeSessionMeta[] | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const timeline = useMemo(
    () => buildRuntimeTimeline(snapshot.events, snapshot.trace),
    [snapshot.events, snapshot.trace],
  );
  const traceCount = snapshot.trace.length;

  useEffect(() => {
    if (!open) return;
    let active = true;
    void fetchTaskSessions(snapshot.taskId)
      .then((body) => {
        if (!active) return;
        setSessions(body.sessions);
        setSessionError(null);
      })
      .catch((reason: unknown) => {
        if (!active) return;
        setSessionError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => {
      active = false;
    };
  // 只在展开/切换任务时拉一次：snapshot.updatedAt 会随 SSE 每秒变化，带上它会每秒重拉。
  }, [open, snapshot.taskId]);

  return (
    <details
      className="runtime-details"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        运行详情
        <span className="runtime-summary-meta">
          {traceCount > 0 ? `轨迹 ${traceCount} 条` : '仅状态事件'}
        </span>
      </summary>
      {open ? (
        <div className="runtime-body">
          {timeline.length === 0 ? (
            <p className="footnote">暂无运行轨迹记录。</p>
          ) : (
            <div className="trace-timeline">
              {timeline.map((item) => (
                <div
                  key={item.id}
                  className={`trace-row ${item.tone}${item.depth > 0 ? ' nested' : ''}`}
                  style={item.depth > 0 ? { marginLeft: `${item.depth * 14}px` } : undefined}
                >
                  <span className="trace-badge">{item.source === 'event' ? '状态' : '轨迹'}</span>
                  <span className="trace-label">{item.label}</span>
                  <span className="trace-detail">{item.detail}</span>
                </div>
              ))}
            </div>
          )}

          <div className="runtime-sessions">
            <p className="runtime-subhead">节点执行会话摘要（仅统计信息，不含原文）</p>
            {sessionError !== null ? <p className="caution">{sessionError}</p> : null}
            {sessions === null && sessionError === null ? (
              <p className="footnote">正在读取节点会话元数据…</p>
            ) : null}
            {sessions !== null && sessions.length === 0 ? (
              <p className="footnote">该任务无节点 Pi Session 文件记录。</p>
            ) : null}
            {sessions !== null && sessions.length > 0 ? (
              <div className="table-scroll">
                <table className="data-table compact">
                  <thead>
                    <tr>
                      <th>节点</th>
                      <th>文件</th>
                      <th className="num">消息 / 条目</th>
                      <th className="num">压缩</th>
                      <th className="num">大小</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sessions.map((item) => (
                      <tr key={`${item.node}/${item.fileName}`}>
                        <td>{nodeLabel(item.node)}</td>
                        <td>
                          <code>{item.fileName}</code>
                          {item.malformedLines > 0 ? `（坏行 ${item.malformedLines}）` : ''}
                        </td>
                        <td className="num">{item.messageCount} / {item.entryCount}</td>
                        <td className="num">{item.compactionCount}</td>
                        <td className="num">{item.sizeBytes.toLocaleString('zh-CN')} B</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
    </details>
  );
}
