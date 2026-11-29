import { useEffect, useMemo, useState } from 'react';
import { ClarificationSchema, type Clarification } from '../../core/clarify';
import type { TaskSnapshot } from '../../core/inspect';
import { isFinished, type ConversationTask } from './conversation';
import { fetchArtifact, fetchFirstArtifact, fetchJson } from './api';
import { answerCandidates, eventsToStories, renderMiniMarkdown, ROUTE_DECISION, stateLabel } from './story';
import { AnswerCard } from './answer-card';
import { RuntimeTracePanel } from './runtime-trace';

/** 步骤行：浅灰、单行、可展开该步产物。 */
function StepLine(props: { taskId: string; story: ReturnType<typeof eventsToStories>[number] }) {
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<string | null>(null);
  const story = props.story;
  const artifact = /([\w\-./]+\.(?:json|md|jsonl))/.exec(story.detail)?.[1];

  const toggle = (): void => {
    if (artifact === undefined) return;
    setOpen((current) => !current);
    if (!open && detail === null) {
      fetchArtifact(props.taskId, artifact)
        .then(setDetail)
        .catch(() => setDetail(null));
    }
  };

  return (
    <div className={`step ${story.tone}`}>
      <button type="button" className="step-row" onClick={toggle} disabled={artifact === undefined}>
        <span className="step-dot" aria-hidden="true" />
        <span className="step-phase">{story.phase}</span>
        <span className="step-detail">{story.detail.replace(/[（(][\w./-]+\.(?:json|md|jsonl)[）)]/g, '').trim()}</span>
        {artifact === undefined ? null : <span className="step-toggle">{open ? '收起' : '详情'}</span>}
      </button>
      {open && detail !== null ? <pre className="step-artifact">{detail}</pre> : null}
    </div>
  );
}

function StepFlow(props: { snapshot: TaskSnapshot }) {
  const stories = useMemo(() => eventsToStories(props.snapshot.events), [props.snapshot]);
  const terminal = isFinished(props.snapshot.state);
  return (
    <div className="steps">
      {stories.map((story) => (
        <StepLine key={story.id} taskId={props.snapshot.taskId} story={story} />
      ))}
      {terminal ? null : (
        <div className="step running">
          <span className="step-dot pulse" aria-hidden="true" />
          <span className="step-phase">{stateLabel(props.snapshot.state)}</span>
          <span className="step-detail">进行中</span>
        </div>
      )}
    </div>
  );
}

/**
 * 用量与缓存命中率（只增一行，不改既有交互）。
 * 命中率口径同 src/usage.ts：cacheRead / (输入 tokens + cacheRead)；
 * 演示模式（账本 tokens 全 0）显示「演示模式无用量」，缺数据显示「无数据」，绝不冒充 0%。
 */
function UsageStrip(props: { snapshot: TaskSnapshot }) {
  const usage = props.snapshot.globalUsage;
  const hitRate =
    usage.tokens === 0
      ? '演示模式无用量'
      : usage.cacheHitRate === null
        ? '无数据'
        : `${(usage.cacheHitRate * 100).toFixed(2)}%`;
  return (
    <p className="usage-strip" title="缓存命中率 = cacheRead / (输入 tokens + cacheRead)">
      输入 {usage.inputTokens.toLocaleString('zh-CN')} / 输出 {usage.outputTokens.toLocaleString('zh-CN')} tokens
      {' · '}成本 ¥{usage.costCNY.toFixed(4)}
      {' · '}缓存命中率 {hitRate}
    </p>
  );
}

/** 调研报告卡。 */
function ReportCard(props: { taskId: string }) {
  const [markdown, setMarkdown] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void fetchArtifact(props.taskId, 'final-report.md')
      .then((text) => {
        if (cancelled) return;
        setMarkdown(text);
        setFailed(text === null);
      })
      .catch(() => {
        if (cancelled) return;
        setMarkdown(null);
        setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [props.taskId]);
  if (failed) return <p className="caution">无法读取这一轮的调研报告。</p>;
  if (markdown === null) return null;
  return (
    <section className="report">
      {renderMiniMarkdown(markdown).map((block, index) => {
        if (block.type === 'h1') return <h2 key={index}>{block.text}</h2>;
        if (block.type === 'h2') return <h3 key={index}>{block.text}</h3>;
        if (block.type === 'quote') return <p key={index} className="footnote">{block.text}</p>;
        if (block.type === 'row') return <p key={index} className="table-row">{block.text.replace(/\|/g, ' · ')}</p>;
        return <p key={index}>{block.text.replace(/\*\*/g, '')}</p>;
      })}
    </section>
  );
}

function Clarify(props: {
  question: string;
  options: Clarification['options'];
  onPick?: (label: string, id: string) => void;
}) {
  return (
    <div className="clarify">
      <p className="clarify-q">{props.question}</p>
      <div className="clarify-options">
        {props.options.map((option) => (
          <button key={option.id} type="button" className="clarify-btn" disabled={props.onPick === undefined} onClick={() => props.onPick?.(option.label, option.id)}>
            <span className="clarify-label">{option.label.replace(/（.*?）/, '')}</span>
            <span className="clarify-desc">{option.description}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function TaskTurn(props: {
  task: ConversationTask;
  onPick?: (label: string, id: string) => void;
  onRetryQuestion?: (question: string) => void;
  live: boolean;
  onSettled: (taskId: string, state: string) => void;
}) {
  const { task, live, onSettled } = props;
  const { taskId } = task;
  const [snapshot, setSnapshot] = useState<TaskSnapshot | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [clarify, setClarify] = useState<Clarification | null>(null);
  const finished = isFinished(task.state);

  useEffect(() => {
    const url = `/api/tasks/${encodeURIComponent(taskId)}`;
    let active = true;
    if (!live) {
      void fetchJson<TaskSnapshot>(url).then((value) => {
        if (active) {
          setSnapshot(value);
          setLoadError(null);
        }
      }).catch(() => {
        if (active) setLoadError((current) => current ?? '无法读取这一轮的任务详情。');
      });
      return () => { active = false; };
    }

    const stream = new EventSource(`${url}/stream`);
    stream.onmessage = (event: MessageEvent<string>) => {
      let value: TaskSnapshot;
      try {
        value = JSON.parse(event.data) as TaskSnapshot;
      } catch {
        // 坏帧（写完前被读到/半行 JSON）：丢弃这一帧，保留上一帧快照继续等下一帧。
        return;
      }
      setSnapshot(value);
      setLoadError(null);
      if (isFinished(value.state)) {
        stream.close();
        onSettled(taskId, value.state);
      }
    };
    stream.addEventListener('timeout', () => {
      stream.close();
      setLoadError('任务未能启动，请重试。');
      onSettled(taskId, 'FAILED');
    });
    return () => stream.close();
  }, [taskId, live, onSettled]);

  useEffect(() => {
    if (snapshot?.state !== 'CLARIFYING') return;
    const candidates = snapshot.pipeline === 'route' ? [ROUTE_DECISION]
      : snapshot.pipeline === 'rihua' ? ['plan.json']
      : answerCandidates(snapshot.nodes);
    const isResearch = snapshot.pipeline === 'rihua';
    let active = true;
    void fetchFirstArtifact(taskId, candidates).then((content) => {
      if (!active || content === null) return;
      try {
        const data = JSON.parse(content) as { clarification?: unknown };
        const parsed = ClarificationSchema.safeParse(isResearch ? data : data.clarification);
        setClarify(parsed.success ? parsed.data : null);
      } catch {
        setClarify(null);
      }
    });
    return () => { active = false; };
  }, [snapshot, taskId]);

  return (
    <section className="conversation-turn">
      <h2 className="thread-question">{task.input ?? taskId}</h2>
      {loadError !== null ? <p className="caution">{loadError}</p> : null}
      {snapshot === null && loadError === null ? <p className="pending">{finished ? '正在加载…' : '正在启动任务…'}</p> : null}
      {snapshot !== null ? (
        <>
          <StepFlow snapshot={snapshot} />
          <UsageStrip snapshot={snapshot} />
          {snapshot.skippedLines + snapshot.traceSkippedLines > 0 ? (
            <p className="footnote">
              已跳过 {snapshot.skippedLines + snapshot.traceSkippedLines} 行无法解析的记录（状态/账本 {snapshot.skippedLines} · 轨迹 {snapshot.traceSkippedLines}）。
            </p>
          ) : null}
          <RuntimeTracePanel snapshot={snapshot} />
          {snapshot.state === 'CLARIFYING' && clarify !== null ? (
            <Clarify question={clarify.question} options={clarify.options} onPick={props.onPick} />
          ) : null}
          {snapshot.pipeline === 'chatbi' && (snapshot.state === 'DONE' || snapshot.state === 'DENIED') ? (
            <AnswerCard snapshot={snapshot} onRetryQuestion={props.onRetryQuestion} />
          ) : null}
          {snapshot.state === 'DONE' && snapshot.pipeline === 'rihua' ? <ReportCard taskId={taskId} /> : null}
          {snapshot.state === 'FAILED' ? <p className="caution">这个任务没有跑完，细节见上方步骤。</p> : null}
        </>
      ) : null}
    </section>
  );
}
