import { useEffect, useMemo, useRef, useState } from 'react';
import { ClarificationSchema, type Clarification } from '../../core/clarify';
import type { TaskSnapshot } from '../../core/inspect';
import { RouteRefusalSchema, type RouteRefusal } from '../../core/routing-schema';
import { isFinished, type ConversationTask } from './conversation';
import { fetchArtifact, fetchFirstArtifact, fetchJson } from './api';
import { cleanUserMessage, displayTaskTitle } from './labels';
import { StructuredReportView } from './markdown-view';
import {
  answerCandidates,
  eventsToStories,
  parseStructuredReport,
  ROUTE_DECISION,
  stateLabel,
} from './story';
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

function capsuleStatus(
  state: string,
  terminal: boolean,
  pipeline?: string | null,
): { tone: 'ok' | 'warn' | 'bad' | 'run'; label: string } {
  if (pipeline === 'route' && state === 'DONE') return { tone: 'warn', label: '能力边界提示' };
  if (state === 'DONE') return { tone: 'ok', label: '已完成' };
  if (state === 'FAILED') return { tone: 'bad', label: '处理失败' };
  if (state === 'CANCELLED') return { tone: 'bad', label: '已取消' };
  if (state === 'CLARIFYING') return { tone: 'warn', label: '需要澄清' };
  if (state === 'DENIED') return { tone: 'warn', label: '权限受限' };
  if (!terminal) {
    const label = state === 'INIT' ? '正在启动' : `正在${stateLabel(state)}`;
    return { tone: state === 'SELF_CORRECT' ? 'warn' : 'run', label };
  }
  return { tone: 'ok', label: stateLabel(state) };
}

/** 紧凑进度胶囊：运行中自动展开，完成后自动收起，支持随时点击切换。 */
function StepCapsule(props: { snapshot: TaskSnapshot }) {
  const stories = useMemo(() => eventsToStories(props.snapshot.events), [props.snapshot]);
  const terminal = isFinished(props.snapshot.state);
  const [expanded, setExpanded] = useState(!terminal);
  const prevTerminal = useRef(terminal);

  useEffect(() => {
    if (!prevTerminal.current && terminal) {
      setExpanded(false);
    } else if (prevTerminal.current && !terminal) {
      setExpanded(true);
    }
    prevTerminal.current = terminal;
  }, [terminal]);

  const status = capsuleStatus(props.snapshot.state, terminal, props.snapshot.pipeline);

  return (
    <div className="step-capsule">
      <button
        type="button"
        className="step-capsule-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((current) => !current)}
      >
        <span className={`dot ${status.tone}`} aria-hidden="true" />
        <span className="step-capsule-status">{status.label}</span>
        <span className="step-capsule-count">共 {stories.length} 步</span>
        <span className="step-capsule-action">{expanded ? '收起' : '展开过程'}</span>
      </button>
      {expanded ? (
        <div className="step-capsule-list">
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
        </div>
      ) : null}
    </div>
  );
}

/**
 * 气泡底部紧凑元信息栏：模式标签、用量摘要（真实模式不出现英文 tokens）、
 * 查看产物入口及运行详情抽屉。
 */
function MetaBar(props: { snapshot: TaskSnapshot; onOpenArtifacts?: (taskId: string) => void }) {
  const usage = props.snapshot.globalUsage;
  const isDemo = usage.tokens === 0;
  const hitRate =
    isDemo
      ? null
      : usage.cacheHitRate === null
        ? '无数据'
        : `${(usage.cacheHitRate * 100).toFixed(2)}%`;

  return (
    <div className="msg-meta-bar">
      <span className={isDemo ? 'meta-mode' : 'meta-mode real'}>
        {isDemo ? '演示模式' : '模型模式'}
      </span>
      {isDemo ? null : (
        <span
          className="meta-usage"
          title={hitRate === null ? undefined : `缓存命中率 ${hitRate}`}
        >
          ¥{usage.costCNY.toFixed(4)} · 输入 {usage.inputTokens.toLocaleString('zh-CN')} / 输出{' '}
          {usage.outputTokens.toLocaleString('zh-CN')}
        </span>
      )}
      <button
        type="button"
        className="meta-action-btn"
        onClick={() => props.onOpenArtifacts?.(props.snapshot.taskId)}
      >
        查看产物
      </button>
      <RuntimeTracePanel snapshot={props.snapshot} />
    </div>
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
  const parsed = useMemo(
    () => (markdown === null ? null : parseStructuredReport(markdown)),
    [markdown],
  );
  if (failed) return <p className="caution">无法读取这一轮的调研报告。</p>;
  if (parsed === null) return null;
  return <StructuredReportView report={parsed} />;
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
          <button
            key={option.id}
            type="button"
            className="clarify-btn"
            disabled={props.onPick === undefined}
            onClick={() => props.onPick?.(option.label, option.id)}
          >
            <span className="clarify-label">{option.label.replace(/（.*?）/, '')}</span>
            <span className="clarify-desc">{option.description}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function OutOfScopeCard(props: {
  refusal: RouteRefusal;
  onSuggest?: (question: string) => void;
}) {
  return (
    <div className="refusal-card">
      <div className="refusal-head">
        <span className="refusal-badge">能力边界</span>
        <h3 className="refusal-title">{props.refusal.title}</h3>
      </div>
      <p className="refusal-msg">{props.refusal.message}</p>
      <div className="refusal-grid">
        {props.refusal.suggestions.map((item) => (
          <button
            key={item.prompt}
            type="button"
            className="refusal-btn"
            disabled={props.onSuggest === undefined}
            onClick={() => props.onSuggest?.(item.prompt)}
          >
            <span className="refusal-btn-top">
              <span className="refusal-btn-label">{item.label}</span>
              <span className={`refusal-btn-kind ${item.kind}`}>
                {item.kind === 'chatbi' ? '问数据' : '做调研'}
              </span>
            </span>
            <span className="refusal-btn-prompt">{item.prompt}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function TaskTurn(props: {
  task: ConversationTask;
  onPick?: (label: string, id: string) => void;
  onSuggest?: (question: string) => void;
  onRetryQuestion?: (question: string) => void;
  onOpenArtifacts?: (taskId: string) => void;
  live: boolean;
  onSettled: (taskId: string, state: string) => void;
}) {
  const { task, live, onSettled } = props;
  const { taskId } = task;
  const [snapshot, setSnapshot] = useState<TaskSnapshot | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [clarify, setClarify] = useState<Clarification | null>(null);
  const [refusal, setRefusal] = useState<RouteRefusal | null>(null);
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

  useEffect(() => {
    if (snapshot?.pipeline !== 'route' || snapshot.state !== 'DONE') return;
    let active = true;
    void fetchFirstArtifact(taskId, [ROUTE_DECISION]).then((content) => {
      if (!active || content === null) return;
      try {
        const data = JSON.parse(content) as { refusal?: unknown };
        const parsed = RouteRefusalSchema.safeParse(data.refusal);
        setRefusal(parsed.success ? parsed.data : null);
      } catch {
        setRefusal(null);
      }
    });
    return () => { active = false; };
  }, [snapshot, taskId]);

  const userTitle = cleanUserMessage(displayTaskTitle(task.input ?? undefined, taskId, task.pipeline));

  return (
    <section className="chat-turn">
      <div className="msg-row user">
        <div className="bubble user-bubble">{userTitle}</div>
      </div>

      <div className="msg-row assistant">
        <div className="avatar assistant-avatar" aria-hidden="true">
          <svg
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M8 2.2 9.4 6.6 13.8 8 9.4 9.4 8 13.8 6.6 9.4 2.2 8 6.6 6.6Z" />
          </svg>
        </div>

        <div className="assistant-col">
          <div className="bubble assistant-bubble">
            {loadError !== null ? <p className="caution">{loadError}</p> : null}
            {snapshot === null && loadError === null ? (
              <p className="pending">
                <span className="pending-dot" aria-hidden="true" />
                <span>{finished ? '正在加载…' : '正在启动任务…'}</span>
              </p>
            ) : null}
            {snapshot !== null ? (
              <>
                <StepCapsule snapshot={snapshot} />
                {snapshot.skippedLines + snapshot.traceSkippedLines > 0 ? (
                  <p className="footnote">
                    已跳过 {snapshot.skippedLines + snapshot.traceSkippedLines} 行无法解析的记录（状态/账本 {snapshot.skippedLines} · 轨迹 {snapshot.traceSkippedLines}）。
                  </p>
                ) : null}
                {snapshot.state === 'CLARIFYING' && clarify !== null ? (
                  <Clarify question={clarify.question} options={clarify.options} onPick={props.onPick} />
                ) : null}
                {snapshot.pipeline === 'route' && snapshot.state === 'DONE' && refusal !== null ? (
                  <OutOfScopeCard refusal={refusal} onSuggest={props.onSuggest} />
                ) : null}
                {snapshot.pipeline === 'chatbi' && (snapshot.state === 'DONE' || snapshot.state === 'DENIED') ? (
                  <AnswerCard snapshot={snapshot} onRetryQuestion={props.onRetryQuestion} />
                ) : null}
                {snapshot.state === 'DONE' && snapshot.pipeline === 'rihua' ? <ReportCard taskId={taskId} /> : null}
                {snapshot.state === 'FAILED' ? <p className="caution">这个任务没有跑完，细节见上方步骤。</p> : null}
              </>
            ) : null}
          </div>

          {snapshot !== null ? (
            <MetaBar snapshot={snapshot} onOpenArtifacts={props.onOpenArtifacts} />
          ) : null}
        </div>
      </div>
    </section>
  );
}
