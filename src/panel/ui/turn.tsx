import { useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { ClarificationSchema, type Clarification } from '../../core/clarify';
import type { TaskSnapshot } from '../../core/inspect';
import { isFinished, type ConversationTask } from './conversation';
import { fetchArtifact, fetchFirstArtifact, fetchJson } from './api';
import { cleanUserMessage, displayTaskTitle } from './labels';
import { MarkdownBlocks, StructuredReportView } from './markdown-view';
import {
  answerCandidates,
  eventsToStories,
  parseMarkdown,
  parseStructuredReport,
  ROUTE_DECISION,
  stateLabel,
  SUPERVISOR_FINAL_RESPONSE,
} from './story';
import { AnswerCard } from './answer-card';
import { RuntimeTracePanel } from './runtime-trace';

/** 历史 `pipeline === 'route'` 任务的本地只读兼容契约（M9 移除 core/routing-schema 后不依赖后端路由模块）。 */
const LegacyRouteSuggestionSchema = z.object({
  label: z.string().min(1),
  prompt: z.string().min(1),
  kind: z.enum(['chatbi', 'research']),
});

const LegacyRouteRefusalSchema = z.object({
  title: z.string().min(1),
  message: z.string().min(1),
  reason: z.string().min(1),
  suggestions: z.array(LegacyRouteSuggestionSchema).min(1),
});

type LegacyRouteRefusal = z.infer<typeof LegacyRouteRefusalSchema>;

const SUPERVISOR_OUT_OF_SCOPE_SUGGESTIONS: readonly {
  readonly label: string;
  readonly kind: 'chatbi' | 'research';
  readonly prompt: string;
}[] = [
  {
    label: '语义层指标问数',
    kind: 'chatbi',
    prompt: '2025年华东洗衣凝珠 GMV 是多少？',
  },
  {
    label: '评论洞察与方案',
    kind: 'research',
    prompt: '调研洗衣凝珠消费者差评痛点并输出改进 PRD',
  },
  {
    label: '数据+评论混合分析',
    kind: 'research',
    prompt: '查出华南洗衣凝珠差评率飙升原因并结合评论输出改进 PRD',
  },
];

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

/** 调研报告卡（支持传入 M9 `design/final-report.md` 或历史 `final-report.md`）。 */
function ReportCard(props: { taskId: string; artifactPath?: string }) {
  const targetPath = props.artifactPath ?? 'final-report.md';
  const [markdown, setMarkdown] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    setMarkdown(null);
    setFailed(false);
    void fetchArtifact(props.taskId, targetPath)
      .then((text) => {
        if (cancelled) return;
        setMarkdown(text);
        setFailed(false);
      })
      .catch(() => {
        if (cancelled) return;
        setMarkdown(null);
        setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [props.taskId, targetPath]);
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
  refusal: LegacyRouteRefusal;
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

type SupervisorOutcome =
  | { readonly kind: 'loading' }
  | { readonly kind: 'report' }
  | { readonly kind: 'answer' }
  | { readonly kind: 'markdown'; readonly text: string; readonly outOfScope: boolean }
  | { readonly kind: 'empty' };

/** M9 Supervisor 终态结果视图：按节点与产物自动切换结构化报告、问数卡或通用回复/超纲引导。 */
function SupervisorOutcomeView(props: {
  snapshot: TaskSnapshot;
  onSuggest?: (question: string) => void;
  onRetryQuestion?: (question: string) => void;
}) {
  const { snapshot } = props;
  const hasDesignerNode = snapshot.nodes.some((node) => node.node === 'product-designer');
  const hasDesignerArtifact = snapshot.artifacts.some(
    (item) => item.path === 'design/final-report.md' && item.exists,
  );
  const hasDataNode = snapshot.nodes.some((node) => node.node === 'data-analyst');
  const hasDataArtifact = snapshot.artifacts.some(
    (item) => item.path === 'data/queries.json' && item.exists,
  );

  const [outcome, setOutcome] = useState<SupervisorOutcome>(() =>
    hasDesignerNode || hasDesignerArtifact
      ? { kind: 'report' }
      : hasDataArtifact
        ? { kind: 'answer' }
        : { kind: 'loading' },
  );

  useEffect(() => {
    if (hasDesignerNode || hasDesignerArtifact) {
      setOutcome({ kind: 'report' });
      return;
    }
    if (hasDataArtifact) {
      setOutcome({ kind: 'answer' });
      return;
    }

    let cancelled = false;
    setOutcome({ kind: 'loading' });

    const resolve = async (): Promise<void> => {
      try {
        await fetchArtifact(snapshot.taskId, 'design/final-report.md');
        if (!cancelled) setOutcome({ kind: 'report' });
        return;
      } catch {
        // 未产出设计报告，继续探测问数结果
      }

      if (hasDataNode) {
        try {
          await fetchArtifact(snapshot.taskId, 'data/queries.json');
          if (!cancelled) setOutcome({ kind: 'answer' });
          return;
        } catch {
          // 问数节点未落 queries.json（如数据源初始化失败），继续回落 final-response.md
        }
      } else {
        try {
          await fetchArtifact(snapshot.taskId, 'data/queries.json');
          if (!cancelled) setOutcome({ kind: 'answer' });
          return;
        } catch {
          // 无问数产物，回落 final-response.md
        }
      }

      let outOfScope = false;
      try {
        const resultRaw = await fetchArtifact(snapshot.taskId, 'result.json');
        const parsedResult = JSON.parse(resultRaw) as unknown;
        if (
          typeof parsedResult === 'object' &&
          parsedResult !== null &&
          'outOfScope' in parsedResult &&
          parsedResult.outOfScope === true
        ) {
          outOfScope = true;
        }
      } catch {
        // 无 result.json 或解析失败时按非超纲兜底
      }

      try {
        const finalMd = await fetchArtifact(snapshot.taskId, SUPERVISOR_FINAL_RESPONSE);
        if (!cancelled) setOutcome({ kind: 'markdown', text: finalMd, outOfScope });
      } catch {
        if (!cancelled) setOutcome({ kind: 'empty' });
      }
    };

    void resolve();
    return () => {
      cancelled = true;
    };
  }, [snapshot.taskId, snapshot.state, hasDesignerNode, hasDesignerArtifact, hasDataNode, hasDataArtifact]);

  const markdownBlocks = useMemo(
    () => (outcome.kind === 'markdown' ? parseMarkdown(outcome.text) : null),
    [outcome],
  );

  if (outcome.kind === 'loading') {
    return <p className="pending">正在加载分析结果…</p>;
  }
  if (outcome.kind === 'report') {
    return <ReportCard taskId={snapshot.taskId} artifactPath="design/final-report.md" />;
  }
  if (outcome.kind === 'answer') {
    return <AnswerCard snapshot={snapshot} onRetryQuestion={props.onRetryQuestion} />;
  }
  if (outcome.kind === 'markdown' && markdownBlocks !== null) {
    return (
      <>
        <section className="report">
          <MarkdownBlocks blocks={markdownBlocks} />
        </section>
        {outcome.outOfScope ? (
          <div className="refusal-grid" style={{ marginTop: 12 }}>
            {SUPERVISOR_OUT_OF_SCOPE_SUGGESTIONS.map((item) => (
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
        ) : null}
        {snapshot.state === 'FAILED' ? (
          <p className="caution">这个任务没有跑完，细节见上方步骤或缺口说明。</p>
        ) : null}
      </>
    );
  }
  return snapshot.state === 'FAILED' ? (
    <p className="caution">这个任务没有跑完，细节见上方步骤。</p>
  ) : null;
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
  const [refusal, setRefusal] = useState<LegacyRouteRefusal | null>(null);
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
    if (snapshot?.state !== 'CLARIFYING') {
      setClarify(null);
      return;
    }
    const candidates =
      snapshot.pipeline === 'supervisor'
        ? ['clarification.json', 'result.json']
        : snapshot.pipeline === 'route'
          ? [ROUTE_DECISION]
          : snapshot.pipeline === 'rihua'
            ? ['plan.json']
            : answerCandidates(snapshot.nodes, snapshot.pipeline);
    let active = true;
    void fetchFirstArtifact(taskId, candidates).then((content) => {
      if (!active || content === null) return;
      try {
        const data = JSON.parse(content) as unknown;
        const target =
          typeof data === 'object' &&
          data !== null &&
          'clarification' in data &&
          data.clarification !== undefined
            ? data.clarification
            : data;
        const parsed = ClarificationSchema.safeParse(target);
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
        const parsed = LegacyRouteRefusalSchema.safeParse(data.refusal);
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
                {snapshot.pipeline === 'supervisor' && (snapshot.state === 'DONE' || snapshot.state === 'FAILED') ? (
                  <SupervisorOutcomeView
                    snapshot={snapshot}
                    onSuggest={props.onSuggest}
                    onRetryQuestion={props.onRetryQuestion}
                  />
                ) : null}
                {snapshot.pipeline === 'route' && snapshot.state === 'DONE' && refusal !== null ? (
                  <OutOfScopeCard refusal={refusal} onSuggest={props.onSuggest} />
                ) : null}
                {snapshot.pipeline === 'chatbi' && (snapshot.state === 'DONE' || snapshot.state === 'DENIED') ? (
                  <AnswerCard snapshot={snapshot} onRetryQuestion={props.onRetryQuestion} />
                ) : null}
                {snapshot.state === 'DONE' && snapshot.pipeline === 'rihua' ? <ReportCard taskId={taskId} /> : null}
                {snapshot.pipeline !== 'supervisor' && snapshot.state === 'FAILED' ? (
                  <p className="caution">这个任务没有跑完，细节见上方步骤。</p>
                ) : null}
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
