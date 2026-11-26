import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ClarificationSchema, type Clarification } from '../../core/clarify';
import type { NodeSessionMeta, TaskSnapshot } from '../../core/inspect';
import { groupTasks, isFinished, type ConversationTask } from './conversation';
import {
  addManagedMcp,
  addManagedSkill,
  deleteManagedMcp,
  deleteManagedSkill,
  deleteSession,
  dispatchTask,
  fetchAgentSettings,
  fetchDataPlatform,
  fetchArtifact,
  fetchFirstArtifact,
  fetchJson,
  fetchTaskSessions,
  type AgentSettings,
  type DataPlatform,
  type ManagedSkillNode,
} from './api';
import {
  columnName,
  dimensionName,
  formatCell,
  formatMetric,
  growthText,
  metricName,
  tableName,
  unitName,
  unitOfMetric,
} from './labels';
import { LineChart, RadarChart } from './charts';
import { answerCandidates, buildRuntimeTimeline, CHATBI_ANSWER_MD, nodeLabel, ROUTE_DECISION, eventsToStories, renderMiniMarkdown, stateLabel, yearFallbackQuestion } from './story';
import './styles.css';

/**
 * 智能工作台（M5 交互第三轮）：
 * - 会话侧栏 + 单一对话流（问数/调研合并）；
 * - 执行步骤以浅灰步骤行内嵌聊天流；
 * - 答案卡以「结论数字」为主角（面试演示第一眼要有份量）；
 * - 所有内部标识（指标名/维度名/表名/表达式）一律中文化，技术细节只进折叠区。
 */

type SessionKind = 'chatbi' | 'rihua';
/** 发起类型：auto = 统一入口（先识别意图再分发，M5.5-2）。 */
type DispatchKind = SessionKind | 'auto';

const EXAMPLES: Record<SessionKind, string[]> = {
  chatbi: [
    '2025年各品类销量是多少',
    '2025年洗衣凝珠卖了多少钱',
    '2025年成交额环比趋势',
    '2025年各区域差评率',
  ],
  rihua: ['洗衣凝珠在年轻家庭市场的产品机会', '洗衣液的用户痛点与改进机会'],
};

/**
 * 会话 id（M5.5-3）：一段对话一个 id，追问时随 dispatch 传给后端。
 * 只允许 URL 安全字符，与 core/session.ts 的白名单一致；用时间戳 + 随机后缀，
 * 不依赖 crypto.randomUUID（旧内核/非安全上下文下不存在）。
 */
function newSessionId(): string {
  return `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** 侧栏按任务实际的 pipeline 标注（含统一入口的"意图确认"任务）。 */
const PIPELINE_LABEL: Record<string, string> = { chatbi: '问数', rihua: '调研', route: '意图确认' };

function StateDot(props: { state: string }) {
  const tone =
    props.state === 'DONE'
      ? 'ok'
      : props.state === 'FAILED' || props.state === 'CANCELLED'
        ? 'bad'
        : props.state === 'DONE'
          ? 'ok'
          : ['CLARIFYING', 'DENIED', 'SELF_CORRECT'].includes(props.state)
            ? 'warn'
            : 'run';
  return <span className={`dot ${tone}`} title={stateLabel(props.state)} />;
}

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
      {stories.map((story, index) => (
        <StepLine key={index} taskId={props.snapshot.taskId} story={story} />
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

/**
 * M7-6：默认收起的运行轨迹与节点会话抽屉。
 * 合并呈现状态事件（events.jsonl）与 Pi 运行时轨迹（trace.jsonl），并在展开时按需拉取
 * `/api/tasks/:id/sessions` 受控元数据；绝不预览或请求原始 transcript/prompt/tool payload。
 */
function RuntimeTracePanel(props: { snapshot: TaskSnapshot }) {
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
  }, [open, snapshot.taskId, snapshot.updatedAt]);

  return (
    <details
      className="runtime-details"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        运行轨迹与节点会话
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
            <p className="runtime-subhead">节点 Pi Session 元数据（仅统计摘要，不展示原文）</p>
            {sessionError !== null ? <p className="caution">{sessionError}</p> : null}
            {sessions === null && sessionError === null ? (
              <p className="footnote">正在读取节点会话元数据…</p>
            ) : null}
            {sessions !== null && sessions.length === 0 ? (
              <p className="footnote">该任务无节点 Pi Session 文件记录。</p>
            ) : null}
            {sessions !== null && sessions.length > 0 ? (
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
            ) : null}
          </div>
        </div>
      ) : null}
    </details>
  );
}

/**
 * 答案产物路径：优先用 checkpoint（rihua 有），否则回落到 chatbi 的固定位置。
 *
 * 关键：chatbi 是线性流程、不写 checkpoint（`state.checkpoints` 为空），
 * 之前只从 checkpoint 找 answer 节点，导致 chatbi 的答案与澄清选项永远渲染不出来。
 */
/** 答案卡：结论数字为主角。 */
function AnswerCard(props: { snapshot: TaskSnapshot; onRetryQuestion?: (question: string) => void }) {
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

  const rows = (payload.rows as Record<string, unknown>[] | undefined) ?? [];
  const evidence = (payload.evidence as Record<string, unknown> | undefined) ?? {};
  const metric = (evidence.metric as { name?: string; label?: string; description?: string; unit?: string; expression?: string } | undefined) ?? {};
  const metricLabel = metric.label ?? metricName(metric.name);
  const dimensions = (evidence.dimensions as string[] | undefined) ?? [];
  const filters = (evidence.filters as { dimension: string; values: string[]; source: string }[] | undefined) ?? [];
  const timeRange = evidence.timeRange as { start: string; end: string } | undefined;
  const granularity = evidence.granularity as string | undefined;
  const comparison = evidence.comparison as string | undefined;
  const gaps = (payload.gaps as string[] | undefined) ?? [];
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
  const isScalar = rows.length === 1 && dimensions.length === 0 && granularity === undefined && !('period' in (rows[0] ?? {}));
  const first = rows[0];
  const periodLabel = granularity === 'month' ? '月' : granularity === 'quarter' ? '季度' : granularity === 'year' ? '年' : '日';

  return (
    <section className="conclusion">
      <p className="eyebrow">
        {metricLabel}
        {timeRange === undefined ? '' : ` · ${timeRange.start} 至 ${timeRange.end}`}
        {isDemo ? <span className="mode-tag" title="演示模式：确定性规则理解问题，数字来自同一数仓">演示</span> : <span className="mode-tag real" title="真实模式：模型理解问题">模型</span>}
      </p>

      {hasData && isScalar && first !== undefined ? (
        <p className="big-number">
          {formatMetric(first.value, metric.unit)}
          <span className="unit">{unitName(metric.unit)}</span>
        </p>
      ) : (
        <p className="big-number small">{hasData ? `${rows.length} 项` : '无数据'}</p>
      )}

      {hasData && !isScalar ? (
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
                      {rowTrend?.text.replace('较上期 ', '') ?? '—'}
                    </td>
                  ) : null}
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : null}

      {rows.length > 24 ? <p className="footnote">仅显示前 24 行，完整数据见下方「查看原始数据」。</p> : null}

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
        </div>
      ) : null}
    </section>
  );
}

/** 调研报告卡。 */
function ReportCard(props: { taskId: string }) {
  const [markdown, setMarkdown] = useState<string | null>(null);
  useEffect(() => {
    fetchArtifact(props.taskId, 'final-report.md').then(setMarkdown).catch(() => setMarkdown(null));
  }, [props.taskId]);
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

function TaskTurn(props: {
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
      const value = JSON.parse(event.data) as TaskSnapshot;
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

function Workspace(props: {
  conversationId: string;
  turns: ConversationTask[];
  activeTaskId: string | undefined;
  deleting: boolean;
  dryRun: boolean;
  onDryRun: (value: boolean) => void;
  onSent: (task: ConversationTask) => void;
  onSettled: (taskId: string, state: string) => void;
}) {
  const [input, setInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const thread = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const followBottom = useRef(true);
  const last = props.turns.at(-1);
  const busy = pending !== null || props.activeTaskId !== undefined || props.deleting;

  useLayoutEffect(() => {
    const scroller = thread.current;
    const body = content.current;
    if (scroller === null || body === null) return;
    const follow = (): void => {
      if (followBottom.current) scroller.scrollTop = scroller.scrollHeight;
    };
    const observer = new ResizeObserver(follow);
    observer.observe(body);
    observer.observe(scroller);
    follow();
    return () => observer.disconnect();
  }, []);

  const sendWith = async (mode: DispatchKind, text: string): Promise<void> => {
    const trimmed = text.trim();
    if (trimmed.length === 0 || busy) return;
    setError(null);
    followBottom.current = true;
    setPending(trimmed);
    const now = new Date().toISOString();
    try {
      const taskId = await dispatchTask(mode, trimmed, props.dryRun, props.conversationId);
      props.onSent({
        taskId, conversationId: props.conversationId, sessionId: props.conversationId,
        input: trimmed, pipeline: mode === 'auto' ? null : mode, state: 'INIT', turn: null, round: null,
        startedAt: now, updatedAt: now, degraded: false, gaps: [],
      });
      setInput('');
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setPending(null);
    }
  };

  const send = (text: string): Promise<void> => sendWith('auto', text);

  return (
    <div className="workspace">
      <div ref={thread} className="thread" tabIndex={0} aria-label="对话记录" onScroll={(event) => {
        const el = event.currentTarget;
        followBottom.current = el.scrollHeight - el.clientHeight - el.scrollTop < 48;
      }}>
        <div ref={content} className="thread-content">
          {props.turns.length === 0 && pending === null ? (
            <div className="thread-intro">
              <h1>今天想了解什么？</h1>
              <p className="sub">问一个数据问题，或者给一个调研命题——下面两组例子分别对应两种任务。</p>
              {(['chatbi', 'rihua'] as const).map((kind) => (
                <div className="example-group" key={kind}>
                  <p className="example-title">{kind === 'chatbi' ? '问数据' : '做调研'}</p>
                  <div className="examples">
                    {EXAMPLES[kind].map((example) => (
                      <button key={example} type="button" className="example" onClick={() => void send(example)}>
                        {example}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          ) : null}
          {props.turns.map((task) => (
            <TaskTurn key={task.taskId} task={task} live={task.taskId === props.activeTaskId || (task === last && !isFinished(task.state))} onSettled={props.onSettled}
              onRetryQuestion={task === last && !busy ? (question) => void sendWith('chatbi', question) : undefined}
              onPick={task === last && !busy ? (label, id) => {
                const base = (task.input ?? '').replace(/（.*）$/, '');
                if (task.pipeline === 'rihua') {
                  void sendWith('rihua', `${base}（品类：${label}）`);
                } else if (id === 'chatbi' || id === 'research') {
                  void sendWith(id === 'chatbi' ? 'chatbi' : 'rihua', base);
                } else {
                  void send(`${base}（按${label.replace(/（.*?）/, '')}口径，即${id}）`);
                }
              } : undefined}
            />
          ))}
          {pending === null ? null : (
            <section className="conversation-turn">
              <h2 className="thread-question">{pending}</h2>
              <p className="pending">正在启动任务…</p>
            </section>
          )}
        </div>
      </div>

      <div className="composer">
        {error === null ? null : <p className="caution">{error}</p>}
        <div className="input-wrap">
          <input
            value={input}
            placeholder="问一个数据问题，或给一个调研命题…（自动判断）"
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) void send(input);
            }}
          />
          <button type="button" className="send" disabled={busy} onClick={() => void send(input)} aria-label="发送">
            发送
          </button>
        </div>
        <label className="dry-toggle">
          <input type="checkbox" checked={props.dryRun} onChange={(event) => props.onDryRun(event.target.checked)} />
          演示模式（不调用真实模型）
        </label>
      </div>
    </div>
  );
}

function DataView() {
  const [data, setData] = useState<DataPlatform | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    fetchDataPlatform().then(setData).catch((reason: unknown) => setError(String(reason)));
  }, []);
  if (error !== null) return <p className="caution">{error}</p>;
  if (data === null) return <p className="footnote">加载中…</p>;
  const { semantic, warehouse, usage, overview } = data;
  return (
    <div className="data-page">
      <h1>数据中台</h1>
      <p className="sub">问数只能用下面这些已认证的口径回答。口径定义在这里，不在提示词里——这是答案可信的由来。</p>
      {semantic.synthetic ? <p className="footnote">以下指标与数据均为模拟数据，仅用于演示。</p> : null}

      <section className="block">
        <h2>数据概览</h2>
        {overview.available ? (
          <>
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
          </>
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
                <summary>技术定义</summary>
                <code>{metric.expression}</code>
                <p className="metric-meta" style={{ marginTop: 6 }}>
                  时间字段 {metric.time.column}，支持粒度 {metric.time.granularities.join('、')}，默认 {metric.time.default}
                </p>
              </details>            </article>
          ))}
        </div>
      </section>

      <section className="block">
        <h2>指标使用情况</h2>
        {usage.totalAnswers === 0 ? (
          <p className="metric-meta">还没有已完成的问数记录。问过一次之后，这里会统计每个口径被问了多少次。</p>
        ) : (
          <>
            <p className="metric-meta">基于 {usage.totalAnswers} 次已回答的提问统计（来自各任务的答案文件，不是手填的热度）。</p>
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
          </>
        )}
      </section>

      <section className="block">
        <h2>数据权限</h2>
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
      </section>

      <section className="block">
        <h2>数据仓库</h2>
        {warehouse.available ? (
          <>
            <p className="metric-meta">
              数据覆盖 {warehouse.dateRange?.min} 至 {warehouse.dateRange?.max}，固定随机种子生成，可完全复现。
            </p>
            {warehouse.tables.map((table) => (
              <details key={table.table} className="table-card">
                <summary>
                  <span className="table-name">{tableName(table.table)}</span>
                  <span className="metric-meta">
                    {table.rows.toLocaleString('zh-CN')} 行 · {table.columns.length} 个字段
                    {table.nullRate === undefined
                      ? ''
                      : ` · ${table.nullRate.column} 空值率 ${(table.nullRate.ratio * 100).toFixed(2)}%`}
                  </span>
                </summary>
                <div className="table-detail">
                  <p className="metric-meta">字段（中文名 + 物理名 + 类型；物理名留给核对的人）</p>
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
                    <>
                      <p className="metric-meta">
                        样例（前 {table.sample.length} 行，表头已中文化{table.columns.length > 6 ? '；表格可横向滚动' : ''}）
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
                      <details className="metric-tech">
                        <summary>原始表头与字段清单</summary>
                        <p className="metric-meta">样例列：{Object.keys(table.sample[0] ?? {}).join('、')}</p>
                      </details>
                    </>
                  ) : null}
                </div>
              </details>
            ))}
          </>
        ) : (
          <p className="caution">{warehouse.note}</p>
        )}
      </section>
    </div>
  );
}

const MANAGED_NODES: { id: ManagedSkillNode; label: string }[] = [
  { id: 'plan', label: '规划' },
  { id: 'scout', label: '采集' },
  { id: 'analyst', label: '分析' },
  { id: 'designer', label: '设计' },
  { id: 'critic', label: '评审' },
];

function AgentSettingsView() {
  const [settings, setSettings] = useState<AgentSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [mcpType, setMcpType] = useState<'stdio' | 'http'>('stdio');
  const [mcpName, setMcpName] = useState('');
  const [mcpCommand, setMcpCommand] = useState('');
  const [mcpArgs, setMcpArgs] = useState('');
  const [mcpEnvName, setMcpEnvName] = useState('');
  const [mcpEnvReference, setMcpEnvReference] = useState('');
  const [mcpUrl, setMcpUrl] = useState('');
  const [mcpHeader, setMcpHeader] = useState('');
  const [skillId, setSkillId] = useState('');
  const [skillName, setSkillName] = useState('');
  const [skillContent, setSkillContent] = useState('');
  const [skillNodes, setSkillNodes] = useState<ManagedSkillNode[]>(['analyst']);

  const load = useCallback(() => {
    setError(null);
    void fetchAgentSettings().then(setSettings).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)));
  }, []);
  useEffect(load, [load]);

  const submitMcp = async (): Promise<void> => {
    setBusy(true); setError(null);
    try {
      const next = mcpType === 'stdio'
        ? await addManagedMcp({ name: mcpName.trim(), type: 'stdio', command: mcpCommand.trim(), args: mcpArgs.split(/\s+/).filter(Boolean), ...(mcpEnvName.trim() === '' ? {} : { env: { [mcpEnvName.trim()]: mcpEnvReference.trim() } }), enabled: true })
        : await addManagedMcp({ name: mcpName.trim(), type: 'http', url: mcpUrl.trim(), ...(mcpHeader.trim() === '' ? {} : { headers: { Authorization: mcpHeader.trim() } }), enabled: true });
      setSettings(next); setMcpName(''); setMcpCommand(''); setMcpArgs(''); setMcpEnvName(''); setMcpEnvReference(''); setMcpUrl(''); setMcpHeader('');
    } catch (reason: unknown) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setBusy(false); }
  };

  const submitSkill = async (): Promise<void> => {
    setBusy(true); setError(null);
    try {
      const next = await addManagedSkill({ id: skillId.trim(), name: skillName.trim(), content: skillContent, nodes: skillNodes });
      setSettings(next); setSkillId(''); setSkillName(''); setSkillContent('');
    } catch (reason: unknown) { setError(reason instanceof Error ? reason.message : String(reason)); } finally { setBusy(false); }
  };

  const removeMcp = async (name: string): Promise<boolean> => {
    setBusy(true); setError(null);
    try { setSettings(await deleteManagedMcp(name)); return true; } catch (reason: unknown) { setError(reason instanceof Error ? reason.message : String(reason)); return false; } finally { setBusy(false); }
  };
  const removeSkill = async (id: string): Promise<boolean> => {
    setBusy(true); setError(null);
    try { setSettings(await deleteManagedSkill(id)); return true; } catch (reason: unknown) { setError(reason instanceof Error ? reason.message : String(reason)); return false; } finally { setBusy(false); }
  };

  if (settings === null) return <div className="settings-page"><p className="pending">正在读取工具与 Skill 设置…</p>{error === null ? null : <p className="caution">{error}</p>}</div>;
  return (
    <div className="settings-page">
      <div className="settings-head"><div><p className="eyebrow">运行时资产</p><h1>工具与 Skill</h1><p className="sub">已添加 MCP 视为受信任服务；只声明只读的工具提供给采集 Agent。自定义 Skill 按节点显式注入。</p></div><button type="button" className="text-btn" onClick={load}>刷新</button></div>
      {error === null ? null : <p className="caution">{error}</p>}
      <section className="settings-section">
        <div className="settings-section-head"><div><h2>MCP 服务</h2><p className="metric-meta">凭证只保存环境变量引用，例如 <code>{'${TOKEN}'}</code>。</p></div></div>
        {settings.mcpServers.length === 0 ? <p className="empty-line">还没有自定义 MCP 服务。</p> : settings.mcpServers.map((server) => (
          <div className="managed-row" key={server.name}><div><strong>{server.name}</strong><span className="tag">{server.type === 'stdio' ? 'stdio' : 'HTTP'}</span><p className="metric-meta">{server.type === 'stdio' ? `${server.command ?? ''} ${(server.args ?? []).join(' ')}${Object.keys(server.env ?? {}).length === 0 ? '' : ` · 环境变量：${Object.keys(server.env ?? {}).join(', ')}`}` : server.url}</p></div>{pendingDelete === `mcp:${server.name}` ? <span className="session-confirm"><button type="button" className="danger" disabled={busy} onClick={() => void removeMcp(server.name).then((ok) => { if (ok) setPendingDelete(null); })}>确认删除</button><button type="button" disabled={busy} onClick={() => setPendingDelete(null)}>取消</button></span> : <button type="button" className="danger text-btn" disabled={busy} onClick={() => setPendingDelete(`mcp:${server.name}`)}>删除</button>}</div>
        ))}
        <div className="settings-form">
          <label>名称<input value={mcpName} onChange={(event) => setMcpName(event.target.value)} placeholder="my-tools" /></label>
          <label>传输<select value={mcpType} onChange={(event) => setMcpType(event.target.value as 'stdio' | 'http')}><option value="stdio">stdio</option><option value="http">HTTP</option></select></label>
          {mcpType === 'stdio' ? <><label>命令<input value={mcpCommand} onChange={(event) => setMcpCommand(event.target.value)} placeholder="node" /></label><label>参数<input value={mcpArgs} onChange={(event) => setMcpArgs(event.target.value)} placeholder="server.js" /></label><label>环境变量名<input value={mcpEnvName} onChange={(event) => setMcpEnvName(event.target.value)} placeholder="API_TOKEN" /></label><label>环境变量引用<input value={mcpEnvReference} onChange={(event) => setMcpEnvReference(event.target.value)} placeholder={'${TOKEN}'} /></label></> : <><label>URL<input value={mcpUrl} onChange={(event) => setMcpUrl(event.target.value)} placeholder="https://localhost/mcp" /></label><label>Authorization（可选）<input value={mcpHeader} onChange={(event) => setMcpHeader(event.target.value)} placeholder={'Bearer ${TOKEN}'} /></label></>}
          <button type="button" className="new compact-action" disabled={busy || mcpName.trim() === '' || (mcpType === 'stdio' ? mcpCommand.trim() === '' : mcpUrl.trim() === '')} onClick={() => void submitMcp()}>添加 MCP</button>
        </div>
      </section>
      <section className="settings-section">
        <div className="settings-section-head"><div><h2>自定义 Skill</h2><p className="metric-meta">内置 Skill 仍由代码维护，不能从这里删除。</p></div></div>
        {settings.skills.length === 0 ? <p className="empty-line">还没有自定义 Skill。</p> : settings.skills.map((skill) => <div className="managed-row" key={skill.id}><div><strong>{skill.name}</strong><span className="tag">{skill.id}</span><p className="metric-meta">注入：{skill.nodes.map((node) => MANAGED_NODES.find((item) => item.id === node)?.label ?? node).join('、')}</p></div>{pendingDelete === `skill:${skill.id}` ? <span className="session-confirm"><button type="button" className="danger" disabled={busy} onClick={() => void removeSkill(skill.id).then((ok) => { if (ok) setPendingDelete(null); })}>确认删除</button><button type="button" disabled={busy} onClick={() => setPendingDelete(null)}>取消</button></span> : <button type="button" className="danger text-btn" disabled={busy} onClick={() => setPendingDelete(`skill:${skill.id}`)}>删除</button>}</div>)}
        <div className="settings-form">
          <label>标识<input value={skillId} onChange={(event) => setSkillId(event.target.value)} placeholder="evidence-check" /></label>
          <label>名称<input value={skillName} onChange={(event) => setSkillName(event.target.value)} placeholder="证据检查" /></label>
          <label>Markdown 正文<textarea rows={8} value={skillContent} onChange={(event) => setSkillContent(event.target.value)} placeholder="写下供模型判断的依据…" /></label>
          <fieldset><legend>注入节点</legend><div className="node-checks">{MANAGED_NODES.map((node) => <label key={node.id}><input type="checkbox" checked={skillNodes.includes(node.id)} onChange={(event) => setSkillNodes((current) => event.target.checked ? [...current, node.id] : current.filter((item) => item !== node.id))} />{node.label}</label>)}</div></fieldset>
          <button type="button" className="new compact-action" disabled={busy || skillId.trim() === '' || skillName.trim() === '' || skillContent.trim() === '' || skillNodes.length === 0} onClick={() => void submitSkill()}>添加 Skill</button>
        </div>
      </section>
    </div>
  );
}

export function App() {
  const [view, setView] = useState<'chat' | 'data' | 'settings'>('chat');
  const [dryRun, setDryRun] = useState(false);
  const [tasks, setTasks] = useState<ConversationTask[]>([]);
  const [submitted, setSubmitted] = useState<ConversationTask[]>([]);
  const [selectedId, setSelectedId] = useState(() => sessionStorage.getItem('rihua-conversation') ?? newSessionId());
  const [filter, setFilter] = useState<'all' | SessionKind>('all');
  /** 待确认删除的会话 id（两步确认：点 × → 行内出现"删除/取消"）。 */
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  /** 拉一次任务列表；发起/删除后立刻调用，不必等 4 秒轮询。 */
  const refreshTasks = useCallback(async (): Promise<void> => {
    try {
      const body = await fetchJson<{ tasks: (Omit<ConversationTask, 'conversationId'> & { conversationId?: string })[] }>('/api/tasks');
      setTasks(body.tasks
        .filter((task) => task.pipeline === 'chatbi' || task.pipeline === 'rihua' || task.pipeline === 'route')
        .map((task) => ({ ...task, conversationId: task.conversationId ?? task.sessionId ?? task.taskId })));
      const persisted = new Set(body.tasks.filter((task) => isFinished(task.state)).map((task) => task.taskId));
      setSubmitted((current) => current.filter((task) => !persisted.has(task.taskId)));
    } catch {
      // 列表刷新失败不影响当前详情
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const load = (): void => {
      if (cancelled) return;
      void refreshTasks();
    };
    load();
    const timer = setInterval(load, 4_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [refreshTasks]);

  const conversations = useMemo(() => {
    const byId = new Map(tasks.map((task) => [task.taskId, task]));
    for (const task of submitted) {
      const stored = byId.get(task.taskId);
      if (stored === undefined) byId.set(task.taskId, task);
      else if (isFinished(task.state) && !isFinished(stored.state)) {
        byId.set(task.taskId, { ...stored, state: task.state });
      }
    }
    return groupTasks([...byId.values()]);
  }, [tasks, submitted]);
  const filtered = conversations.filter((turns) => filter === 'all' || turns.some((task) => task.pipeline === filter));
  const selected = conversations.find((turns) => turns[0]?.conversationId === selectedId) ?? [];
  const activeTaskId = submitted.find((task) => task.conversationId === selectedId && !isFinished(task.state))?.taskId;
  const persistedIds = new Set(tasks.map((task) => task.taskId));

  const openSession = (conversationId: string): void => {
    sessionStorage.setItem('rihua-conversation', conversationId);
    setSelectedId(conversationId);
    setView('chat');
  };
  const onSent = (task: ConversationTask): void => {
    if (sessionStorage.getItem('rihua-conversation') === null) {
      sessionStorage.setItem('rihua-conversation', task.conversationId);
    }
    setSubmitted((current) => [...current.filter((item) => item.taskId !== task.taskId), task]);
    void refreshTasks();
  };
  const onSettled = useCallback((taskId: string, state: string): void => {
    setSubmitted((current) => current.map((task) => task.taskId === taskId ? { ...task, state } : task));
    void refreshTasks();
  }, [refreshTasks]);

  const removeConversation = async (conversationId: string): Promise<void> => {
    if (deletingId !== null) return;
    setDeleteError(null);
    setDeletingId(conversationId);
    try {
      await deleteSession(conversationId);
      setPendingDelete(null);
      setTasks((current) => current.filter((item) => item.conversationId !== conversationId));
      setSubmitted((current) => current.filter((item) => item.conversationId !== conversationId));
      if (sessionStorage.getItem('rihua-conversation') === conversationId) openSession(newSessionId());
    } catch (reason: unknown) {
      setDeleteError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setDeletingId(null);
      void refreshTasks();
    }
  };

  return (
    <div className="shell">
      <aside className="rail">
        <div className="rail-head">
          <span className="brand">日化智能体</span>
          <button
            type="button"
            className="new"
            onClick={() => openSession(newSessionId())}
            title="开始新对话"
          >
            新对话
          </button>
        </div>

        <nav className="rail-nav">
          <button type="button" className={view === 'chat' && filter === 'all' ? 'nav on' : 'nav'} onClick={() => { setView('chat'); setFilter('all'); }}>
            全部对话
          </button>
          <button type="button" className={filter === 'chatbi' ? 'nav on' : 'nav'} onClick={() => { setView('chat'); setFilter('chatbi'); }}>
            数据问答
          </button>
          <button type="button" className={filter === 'rihua' ? 'nav on' : 'nav'} onClick={() => { setView('chat'); setFilter('rihua'); }}>
            产品调研
          </button>
          <button type="button" className={view === 'data' ? 'nav on' : 'nav'} onClick={() => setView('data')}>
            数据中台
          </button>
          <button type="button" className={view === 'settings' ? 'nav on' : 'nav'} onClick={() => setView('settings')}>
            工具与 Skill
          </button>
        </nav>

        <div className="rail-list">
          {filtered.length === 0 ? (
            <p className="rail-empty">还没有对话</p>
          ) : (
            filtered.map((turns) => {
              const [first] = turns;
              if (first === undefined) return null;
              const latest = turns.at(-1) ?? first;
              const { conversationId } = first;
              const canDelete = turns.every((task) => isFinished(task.state) && persistedIds.has(task.taskId));
              return (
                <div key={conversationId} className={conversationId === selectedId && view === 'chat' ? 'session on' : 'session'}>
                  <button type="button" className="session-main" onClick={() => openSession(conversationId)}>
                    <StateDot state={latest.state} />
                    <span className="session-text">{first.input ?? first.taskId}</span>
                    <span className="session-kind">{PIPELINE_LABEL[latest.pipeline ?? ''] ?? '未标注'}</span>
                  </button>
                  {!canDelete ? null : pendingDelete === conversationId ? (
                    <span className="session-confirm">
                      <button type="button" className="danger" disabled={deletingId !== null} onClick={() => void removeConversation(conversationId)}>
                        {deletingId === conversationId ? '删除中…' : '删除对话'}
                      </button>
                      <button type="button" disabled={deletingId === conversationId} onClick={() => setPendingDelete(null)}>取消</button>
                    </span>
                  ) : (
                    <button type="button" className="session-remove" title="删除整段对话" aria-label="删除整段对话" onClick={() => setPendingDelete(conversationId)}>×</button>
                  )}
                </div>
              );
            })
          )}
        </div>

        <p className="rail-foot">本地运行 · 数据只读</p>
        {deleteError === null ? null : <p className="caution rail-error">{deleteError}</p>}
      </aside>

      <main className="main">
        {view === 'data' ? (
          <DataView />
        ) : view === 'settings' ? (
          <AgentSettingsView />
        ) : (
          <Workspace
            key={selectedId}
            conversationId={selectedId}
            turns={selected}
            activeTaskId={activeTaskId}
            deleting={deletingId === selectedId}
            dryRun={dryRun}
            onDryRun={setDryRun}
            onSent={onSent}
            onSettled={onSettled}
          />
        )}
      </main>
    </div>
  );
}
