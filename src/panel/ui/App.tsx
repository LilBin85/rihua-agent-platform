import { useCallback, useEffect, useMemo, useState } from 'react';
import type { TaskSnapshot, TaskSummary } from '../../core/inspect';
import {
  deleteSession,
  dispatchTask,
  fetchDataPlatform,
  fetchArtifact,
  fetchFirstArtifact,
  fetchJson,
  type DataPlatform,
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
import { answerCandidates, CHATBI_ANSWER_MD, ROUTE_DECISION, eventsToStories, renderMiniMarkdown, stateLabel } from './story';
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
  const terminal = ['DONE', 'FAILED', 'CLARIFYING', 'DENIED', 'CANCELLED'].includes(props.snapshot.state);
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
 * 答案产物路径：优先用 checkpoint（rihua 有），否则回落到 chatbi 的固定位置。
 *
 * 关键：chatbi 是线性流程、不写 checkpoint（`state.checkpoints` 为空），
 * 之前只从 checkpoint 找 answer 节点，导致 chatbi 的答案与澄清选项永远渲染不出来。
 */
/** 答案卡：结论数字为主角。 */
function AnswerCard(props: { snapshot: TaskSnapshot }) {
  const [payload, setPayload] = useState<Record<string, unknown> | null>(null);
  const [showEvidence, setShowEvidence] = useState(false);
  const candidates = useMemo(() => answerCandidates(props.snapshot.nodes), [props.snapshot]);
  const candidatesKey = candidates.join('|');
  // 演示模式与真实模式查的是同一个数仓，数字相同；区别在"听懂问题"那一层。
  // 判定依据：演示 provider 不消耗 token，账本里该任务 tokens 恒为 0（账本是唯一事实源）。
  const isDemo = props.snapshot.globalUsage.tokens === 0;

  useEffect(() => {
    let cancelled = false;
    void fetchFirstArtifact(props.snapshot.taskId, candidates).then((content) => {
      if (cancelled || content === null) return;
      try {
        setPayload(JSON.parse(content) as Record<string, unknown>);
      } catch {
        setPayload(null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [props.snapshot.taskId, candidatesKey, candidates]);

  if (payload === null) return null;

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

  const isScalar = rows.length === 1 && dimensions.length === 0;
  const first = rows[0];
  const trend =
    comparison !== undefined && first !== undefined && 'growth' in first ? growthText(first.growth) : null;
  const periodLabel = granularity === 'month' ? '月' : granularity === 'quarter' ? '季度' : granularity === 'year' ? '年' : '日';

  return (
    <section className="conclusion">
      <p className="eyebrow">
        {metricLabel}
        {timeRange === undefined ? '' : ` · ${timeRange.start.slice(0, 4)}${timeRange.start.slice(5, 7) === '01' ? '年' : '年起'}`}
        {isDemo ? <span className="mode-tag" title="演示模式：确定性规则理解问题，数字来自同一数仓">演示</span> : <span className="mode-tag real" title="真实模式：模型理解问题">模型</span>}
      </p>

      {isScalar && first !== undefined ? (
        <p className="big-number">
          {formatMetric(first.value, metric.unit)}
          <span className="unit">{unitName(metric.unit)}</span>
        </p>
      ) : (
        <p className="big-number small">{rows.length === 0 ? '无数据' : `${rows.length} 项`}</p>
      )}

      {trend !== null && trend.text.length > 0 ? (
        <p className={`trend ${trend.tone}`}>{trend.text}</p>
      ) : null}

      {rows.length > 0 && (!isScalar || dimensions.length > 0) ? (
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
          这个结果经过 {selfCorrection.rounds} 次自动核对修正（例如把超出数据范围的时间窗收回到最近可查区间）。
        </p>
      ) : null}

      {arbitration !== undefined ? (
        <p className="footnote">
          你这句话可能对应不止一个口径，已按「{metricName(arbitration.metric)}」作答
          （置信度 {Math.round(arbitration.confidence * 100)}%）。其他可能：{arbitration.alternatives.map(metricName).join('、')}。
        </p>
      ) : null}

      <div className="conclusion-actions">
        <button type="button" className="text-btn" onClick={() => setShowEvidence(!showEvidence)}>
          {showEvidence ? '收起口径说明' : '这个数字怎么来的'}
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
  options: { id: string; label: string; description: string }[];
  onPick: (label: string, id: string) => void;
}) {
  return (
    <div className="clarify">
      <p className="clarify-q">这句话有几种理解，你想看哪一个？</p>
      <div className="clarify-options">
        {props.options.map((option) => (
          <button key={option.id} type="button" className="clarify-btn" onClick={() => props.onPick(option.label, option.id)}>
            <span className="clarify-label">{option.label.replace(/（.*?）/, '')}</span>
            <span className="clarify-desc">{option.description}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function Workspace(props: {
  session: TaskSummary | null;
  onSession: (taskId: string) => void;
}) {
  const { session } = props;
  const sessionId = session?.taskId ?? null;
  /** M5.5-3：会话 id 由前端生成（一段对话一个 id），追问靠它继承上文。 */
  const [threadId, setThreadId] = useState<string>(() => newSessionId());
  const [input, setInput] = useState('');
  const [dryRun, setDryRun] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<TaskSnapshot | null>(null);
  const [clarify, setClarify] = useState<{ id: string; label: string; description: string }[] | null>(null);
  /** 刚发起、等服务端出现任务目录时的本地占位（避免"点了没反应"）。 */
  const [pending, setPending] = useState<{ mode: DispatchKind; question: string } | null>(null);

  // 选了新对话就换一个会话 id：避免把两段无关的对话串成一串追问
  useEffect(() => {
    if (sessionId === null) setThreadId(newSessionId());
  }, [sessionId]);

  // 已有任务带 sessionId 时继续那段对话（如从侧栏点开旧会话再追问）
  const activeSessionId = session?.sessionId ?? threadId;

  useEffect(() => {
    if (sessionId === null) {
      setSnapshot(null);
      setClarify(null);
      return;
    }
    const encoded = encodeURIComponent(sessionId);
    let closed = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let closeStream: () => void = () => {};

    void fetchJson<TaskSnapshot>(`/api/tasks/${encoded}`)
      .then((value) => {
        if (!closed) setSnapshot(value);
      })
      .catch(() => {});

    /**
     * SSE 订阅。注意两件事：
     * ① 任务刚发起时目录可能还没建好，服务端会挂起连接等目录出现（不能 404，
     *    否则 EventSource 永久断开、结果一次性砸出来）；
     * ② 连接断开（服务端重启/超时）后要自己重连，否则页面永久停在旧状态。
     */
    const connect = (): void => {
      if (closed) return;
      const stream = new EventSource(`/api/tasks/${encoded}/stream`);
      stream.onmessage = (event: MessageEvent<string>) => setSnapshot(JSON.parse(event.data) as TaskSnapshot);
      stream.onerror = () => {
        stream.close();
        if (closed) return;
        retryTimer = setTimeout(connect, 1_500);
      };
      closeStream = () => stream.close();
    };
    connect();

    return () => {
      closed = true;
      if (retryTimer !== undefined) clearTimeout(retryTimer);
      closeStream();
    };
    // 依赖 taskId 而不是 session 对象：列表每 4 秒轮询会产生新对象，
    // 若依赖对象会导致 SSE 被反复重建（进度看起来一顿一顿的）。
  }, [sessionId]);

  useEffect(() => {
    // 澄清选项的两个来源：chatbi 写在 answer/result.json；统一入口写成 route/decision.json。
    if (snapshot === null || snapshot.state !== 'CLARIFYING') {
      setClarify(null);
      return;
    }
    if (snapshot.pipeline !== 'chatbi' && snapshot.pipeline !== 'route') {
      setClarify(null);
      return;
    }
    const candidates =
      snapshot.pipeline === 'route' ? [ROUTE_DECISION] : answerCandidates(snapshot.nodes);
    let cancelled = false;
    void fetchFirstArtifact(snapshot.taskId, candidates).then((content) => {
      if (cancelled || content === null) {
        setClarify(null);
        return;
      }
      try {
        const data = JSON.parse(content) as {
          clarification?: { options: { id: string; label: string; description: string }[] };
        };
        setClarify(data.clarification?.options ?? null);
      } catch {
        setClarify(null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [snapshot]);

  const send = async (text: string): Promise<void> => {
    // 统一入口：不先选类型，由路由判断（M5.5-2）
    await sendWith('auto', text);
  };

  /**
   * 发起任务。点击后立刻进入"启动中"占位（乐观 UI）：
   * dispatch 只是 spawn 子进程（实测 ~55ms 返回），但任务目录要 1 秒后才出现，
   * 这期间若什么都不显示，用户会以为没反应——所以先本地占位再等真实快照。
   */
  const sendWith = async (mode: DispatchKind, text: string): Promise<void> => {
    const trimmed = text.trim();
    if (trimmed.length === 0) return;
    setError(null);
    setPending({ mode, question: trimmed });
    try {
      const taskId = await dispatchTask(mode, trimmed, dryRun, activeSessionId);
      props.onSession(taskId);
      setInput('');
    } catch (reason: unknown) {
      setPending(null);
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  // 真实快照一到就撤掉占位（含"目录还没出现"的那段空窗）
  useEffect(() => {
    if (snapshot !== null) setPending(null);
  }, [snapshot]);

  const finished = snapshot !== null && ['DONE', 'FAILED', 'CLARIFYING', 'DENIED', 'CANCELLED'].includes(snapshot.state);

  return (
    <div className="workspace">
      <div className="thread">
        {session === null && pending === null ? (
          <div className="thread-intro">
            <h1>今天想了解什么？</h1>
            <p className="sub">问一个数据问题，或者给一个调研命题——下面两组例子分别对应两种任务。</p>

            <div className="example-group">
              <p className="example-title">问数据</p>
              <div className="examples">
                {EXAMPLES.chatbi.map((example) => (
                  <button key={example} type="button" className="example" onClick={() => void send(example)}>
                    {example}
                  </button>
                ))}
              </div>
            </div>

            <div className="example-group">
              <p className="example-title">做调研</p>
              <div className="examples">
                {EXAMPLES.rihua.map((example) => (
                  <button key={example} type="button" className="example" onClick={() => void send(example)}>
                    {example}
                  </button>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <>
            <h2 className="thread-question">{session?.input ?? pending?.question ?? ''}</h2>
            {snapshot === null ? (
              // 任务目录还没出现（子进程启动中）。给明确的等待叙事，而不是一行小字。
              <div className="pending">
                <span className="pending-dot" aria-hidden="true" />
                <span>
                  {session?.pipeline === 'rihua'
                    ? '正在启动调研流水线：采集评论 → 分析洞察 → 设计方案 → 专家评审，大约几秒到一分钟。'
                    : session?.pipeline === 'route'
                      ? '正在判断这句话该查数据还是做调研。'
                      : '正在启动问数流水线：理解问题 → 匹配指标 → 查询数据。'}
                </span>
              </div>
            ) : (
              <>
                <StepFlow snapshot={snapshot} />
                {clarify !== null ? (
                  <Clarify
                    options={clarify}
                    onPick={(_label, id) => {
                      // 统一入口的选项 id 就是目标流水线（chatbi / research）；chatbi 口径澄清是指标名，
                      // 两种情况都用"带模式重新发起"处理不了，这里按 id 判断即可。
                      const base = (session?.input ?? pending?.question ?? '').replace(/（.*）$/, '');
                      if (id === 'chatbi' || id === 'research') {
                        void sendWith(id === 'chatbi' ? 'chatbi' : 'rihua', base);
                        return;
                      }
                      void send(`${base}（按${_label.replace(/（.*?）/, '')}口径，即${id}）`);
                    }}
                  />
                ) : null}
                {finished && snapshot.state === 'DONE' && snapshot.pipeline === 'chatbi' ? (
                  <AnswerCard snapshot={snapshot} />
                ) : null}
                {finished && snapshot.state === 'DONE' && snapshot.pipeline === 'rihua' ? (
                  <ReportCard taskId={snapshot.taskId} />
                ) : null}
                {snapshot.state === 'FAILED' ? <p className="caution">这个任务没有跑完，细节见上方步骤。</p> : null}
              </>
            )}
          </>
        )}
      </div>

      <div className="composer">
        {error === null ? null : <p className="caution">{error}</p>}
        <div className="input-wrap">
          <input
            value={input}
            placeholder="问一个数据问题，或给一个调研命题…（自动判断）"
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void send(input);
            }}
          />
          <button type="button" className="send" onClick={() => void send(input)} aria-label="发送">
            发送
          </button>
        </div>
        <label className="dry-toggle">
          <input type="checkbox" checked={dryRun} onChange={(event) => setDryRun(event.target.checked)} />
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

export function App() {
  const [view, setView] = useState<'chat' | 'data'>('chat');
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [filter, setFilter] = useState<'all' | SessionKind>('all');
  /** 待确认删除的会话 id（两步确认：点 × → 行内出现"删除/取消"）。 */
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  /** 拉一次任务列表；发起/删除后立刻调用，不必等 4 秒轮询。 */
  const refreshTasks = useCallback(async (): Promise<void> => {
    try {
      const body = await fetchJson<{ tasks: TaskSummary[] }>('/api/tasks');
      // 统一入口的意图确认任务也列出来（用户点完选项后才知道结果去哪了）
      setTasks(
        body.tasks.filter((task) => task.pipeline === 'chatbi' || task.pipeline === 'rihua' || task.pipeline === 'route'),
      );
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

  const filtered = useMemo(
    () => (filter === 'all' ? tasks : tasks.filter((task) => task.pipeline === filter)),
    [tasks, filter],
  );
  const selected = useMemo(() => tasks.find((task) => task.taskId === selectedId) ?? null, [tasks, selectedId]);

  const openSession = useCallback((taskId: string): void => {
    setSelectedId(taskId);
    setView('chat');
  }, []);

  /** 删除一条对话：两步确认（点 × 后在同一行出现"删除/取消"），成功后刷新列表。 */
  const removeSession = async (taskId: string): Promise<void> => {
    try {
      await deleteSession(taskId);
      setPendingDelete(null);
      setTasks((current) => current.filter((task) => task.taskId !== taskId));
      setSelectedId((current) => (current === taskId ? null : current));
    } catch (reason: unknown) {
      setDeleteError(reason instanceof Error ? reason.message : String(reason));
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
            onClick={() => {
              setSelectedId(null);
              setView('chat');
            }}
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
        </nav>

        <div className="rail-list">
          {filtered.length === 0 ? (
            <p className="rail-empty">还没有对话</p>
          ) : (
            filtered.map((task) => (
              <div key={task.taskId} className={task.taskId === selectedId && view === 'chat' ? 'session on' : 'session'}>
                <button type="button" className="session-main" onClick={() => openSession(task.taskId)}>
                  <StateDot state={task.state} />
                  <span className="session-text">{task.input ?? task.taskId}</span>
                  <span className="session-kind">{PIPELINE_LABEL[task.pipeline ?? ''] ?? '未标注'}</span>
                </button>
                {pendingDelete === task.taskId ? (
                  <span className="session-confirm">
                    <button
                      type="button"
                      className="danger"
                      onClick={() => {
                        void removeSession(task.taskId);
                      }}
                    >
                      删除
                    </button>
                    <button type="button" onClick={() => setPendingDelete(null)}>
                      取消
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    className="session-remove"
                    title="删除这条对话"
                    onClick={() => setPendingDelete(task.taskId)}
                  >
                    ×
                  </button>
                )}
              </div>
            ))
          )}
        </div>

        <p className="rail-foot">本地运行 · 数据只读</p>
        {deleteError === null ? null : <p className="caution rail-error">{deleteError}</p>}
      </aside>

      <main className="main">
        {view === 'data' ? (
          <DataView />
        ) : (
          <Workspace
            session={selected}
            onSession={(taskId) => {
              openSession(taskId);
              void refreshTasks();
            }}
          />
        )}
      </main>
    </div>
  );
}
