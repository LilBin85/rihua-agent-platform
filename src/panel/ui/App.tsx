import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { groupTasks, isFinished, type ConversationTask } from './conversation';
import { deleteSession, dispatchTask, fetchJson } from './api';
import { cleanUserMessage, displayTaskTitle } from './labels';
import { stateLabel } from './story';
import { TaskTurn } from './turn';
import { DataView } from './data-view';
import { AgentSettingsView } from './settings-view';
import { ArtifactsPanel } from './artifacts-view';
import './styles.css';

/**
 * 智能工作台（对话气泡 + 紧凑胶囊 + 防遮挡产物栏）：
 * - 左侧导航 + 会话侧栏 + 中间双方气泡对话流；
 * - 执行过程收进助手气泡顶部的紧凑进度胶囊；
 * - 答案卡与调研报告结构化展示，技术溯源默认收起；
 * - 支持从底部或任意轮次打开右侧产物侧栏（宽屏三栏 / 窄屏浮层抽屉）。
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
        : ['CLARIFYING', 'DENIED', 'SELF_CORRECT'].includes(props.state)
          ? 'warn'
          : 'run';
  return <span className={`dot ${tone}`} title={stateLabel(props.state)} />;
}

function Workspace(props: {
  conversationId: string;
  turns: ConversationTask[];
  activeTaskId: string | undefined;
  deleting: boolean;
  dryRun: boolean;
  onDryRun: (value: boolean) => void;
  artifactsOpen: boolean;
  hasTask: boolean;
  onToggleArtifacts: () => void;
  onOpenArtifacts: (taskId: string) => void;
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
              <div className="intro-badge">
                <span className="dot run" aria-hidden="true" />
                <span>智能问数与产品调研工作台</span>
              </div>
              <h1>今天想了解什么？</h1>
              <p className="sub">问一个数据问题，或者给一个调研命题——我将自动识别意图并为你完成分析。</p>
              <div className="example-grid">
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
            </div>
          ) : null}
          {props.turns.map((task) => (
            <TaskTurn
              key={task.taskId}
              task={task}
              live={task.taskId === props.activeTaskId || (task === last && !isFinished(task.state))}
              onSettled={props.onSettled}
              onOpenArtifacts={props.onOpenArtifacts}
              onSuggest={!busy ? (question) => void send(question) : undefined}
              onRetryQuestion={task === last && !busy ? (question) => void sendWith('chatbi', question) : undefined}
              onPick={task === last && !busy ? (label, id) => {
                const base = (task.input ?? '').replace(/（.*）$/, '');
                if (task.pipeline === 'rihua') {
                  void sendWith('rihua', `${base}（品类：${label}）`);
                } else if (id === 'chatbi' || id === 'research') {
                  void sendWith(id === 'chatbi' ? 'chatbi' : 'rihua', base);
                } else {
                  const cleanLabel = label.replace(/（.*?）/, '');
                  const queryLabel = id === 'gmv' ? '成交额' : cleanLabel;
                  void send(`${base}（按${queryLabel}口径）`);
                }
              } : undefined}
            />
          ))}
          {pending === null ? null : (
            <section className="chat-turn">
              <div className="msg-row user">
                <div className="bubble user-bubble">{pending}</div>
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
                    <p className="pending">
                      <span className="pending-dot" aria-hidden="true" />
                      <span>正在启动任务…</span>
                    </p>
                  </div>
                </div>
              </div>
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
        <div className="composer-foot">
          <label className="dry-toggle">
            <input type="checkbox" checked={props.dryRun} onChange={(event) => props.onDryRun(event.target.checked)} />
            演示模式（不调用真实模型）
          </label>
          <button
            type="button"
            className={props.artifactsOpen ? 'artifact-toggle on' : 'artifact-toggle'}
            onClick={props.onToggleArtifacts}
            disabled={!props.hasTask}
            title="在右侧显示本轮任务的产物文件"
          >
            产物
          </button>
        </div>
      </div>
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
  /** 待确认删除的会话信息（点击 × 弹出警示弹窗，明确告知连带删除全部产物）。 */
  const [pendingDelete, setPendingDelete] = useState<{
    uiConversationId: string;
    apiConversationId: string;
    title: string;
    turnCount: number;
  } | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  /** 右侧产物栏状态：支持锁定查看某轮任务产物及加宽切换。 */
  const [artifactsOpen, setArtifactsOpen] = useState(false);
  const [artifactTaskId, setArtifactTaskId] = useState<string | null>(null);
  const [artifactsWide, setArtifactsWide] = useState(false);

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
    const normalizeConversationId = (task: ConversationTask): ConversationTask =>
      task.sessionId === selectedId && task.conversationId.startsWith('legacy-')
        ? { ...task, conversationId: selectedId }
        : task;
    const byId = new Map(tasks.map((raw) => {
      const task = normalizeConversationId(raw);
      return [task.taskId, task];
    }));
    for (const task of submitted) {
      const stored = byId.get(task.taskId);
      if (stored === undefined) byId.set(task.taskId, task);
      else if (isFinished(task.state) && !isFinished(stored.state)) {
        byId.set(task.taskId, { ...stored, state: task.state });
      }
    }
    return groupTasks([...byId.values()]);
  }, [tasks, submitted, selectedId]);
  const filtered = conversations.filter((turns) => filter === 'all' || turns.some((task) => task.pipeline === filter));
  const selected = conversations.find((turns) => turns[0]?.conversationId === selectedId) ?? [];
  /** 产物栏默认跟随当前会话最新一轮任务，也支持点击任意历史轮次的「查看产物」定格查看。 */
  const latestTaskId = selected.at(-1)?.taskId;
  const targetTaskId =
    artifactTaskId !== null && selected.some((task) => task.taskId === artifactTaskId)
      ? artifactTaskId
      : latestTaskId;
  const activeTaskId = submitted.find((task) => task.conversationId === selectedId && !isFinished(task.state))?.taskId;
  const persistedIds = new Set(tasks.map((task) => task.taskId));

  const openSession = (conversationId: string): void => {
    sessionStorage.setItem('rihua-conversation', conversationId);
    setSelectedId(conversationId);
    setArtifactTaskId(null);
    setArtifactsOpen(false);
    setView('chat');
  };
  const closeArtifacts = (): void => {
    setArtifactsOpen(false);
    setArtifactTaskId(null);
  };
  const toggleArtifacts = (): void => {
    if (artifactsOpen) {
      closeArtifacts();
    } else {
      setArtifactTaskId(null);
      setArtifactsOpen(true);
    }
  };
  const openTurnArtifacts = (taskId: string): void => {
    setArtifactTaskId(taskId);
    setArtifactsOpen(true);
  };
  const onSent = (task: ConversationTask): void => {
    if (sessionStorage.getItem('rihua-conversation') === null) {
      sessionStorage.setItem('rihua-conversation', task.conversationId);
    }
    setArtifactTaskId(null);
    setSubmitted((current) => [...current.filter((item) => item.taskId !== task.taskId), task]);
    void refreshTasks();
  };
  const onSettled = useCallback((taskId: string, state: string): void => {
    setSubmitted((current) => current.map((task) => task.taskId === taskId ? { ...task, state } : task));
    void refreshTasks();
  }, [refreshTasks]);

  useEffect(() => {
    if (pendingDelete === null || deletingId !== null) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        setPendingDelete(null);
        setDeleteError(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pendingDelete, deletingId]);

  const removeConversation = async (target: {
    uiConversationId: string;
    apiConversationId: string;
  }): Promise<void> => {
    if (deletingId !== null) return;
    setDeleteError(null);
    setDeletingId(target.apiConversationId);
    try {
      await deleteSession(target.apiConversationId);
      const deletedTaskIds = new Set(
        tasks.filter((item) => item.conversationId === target.apiConversationId).map((item) => item.taskId),
      );
      setPendingDelete(null);
      setTasks((current) => current.filter((item) => item.conversationId !== target.apiConversationId));
      setSubmitted((current) =>
        current.filter((item) => item.conversationId !== target.uiConversationId && !deletedTaskIds.has(item.taskId)),
      );
      if (selectedId === target.uiConversationId || sessionStorage.getItem('rihua-conversation') === target.uiConversationId) {
        openSession(newSessionId());
      }
    } catch (reason: unknown) {
      setDeleteError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setDeletingId(null);
      void refreshTasks();
    }
  };

  const showArtifacts = view === 'chat' && artifactsOpen && targetTaskId !== undefined;
  const shellClass = showArtifacts
    ? artifactsWide
      ? 'shell with-artifacts artifacts-wide'
      : 'shell with-artifacts'
    : 'shell';

  return (
    <div className={shellClass}>
      <aside className="rail">
        <div className="rail-head">
          <div className="brand-wrap">
            <span className="brand-mark" aria-hidden="true">
              <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M8 2.2 9.4 6.6 13.8 8 9.4 9.4 8 13.8 6.6 9.4 2.2 8 6.6 6.6Z" />
              </svg>
            </span>
            <span className="brand">日化智能体</span>
          </div>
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
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M2.5 3.5h11a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H6l-3.5 2.5V4.5a1 1 0 0 1 1-1Z" />
            </svg>
            <span>全部对话</span>
          </button>
          <button type="button" className={view === 'chat' && filter === 'chatbi' ? 'nav on' : 'nav'} onClick={() => { setView('chat'); setFilter('chatbi'); }}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 13V8.5M8 13V4M13 13V6.5" />
            </svg>
            <span>数据问答</span>
          </button>
          <button type="button" className={view === 'chat' && filter === 'rihua' ? 'nav on' : 'nav'} onClick={() => { setView('chat'); setFilter('rihua'); }}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="7" cy="7" r="4.25" />
              <path d="m10.5 10.5 3 3" />
            </svg>
            <span>产品调研</span>
          </button>
          <button type="button" className={view === 'data' ? 'nav on' : 'nav'} onClick={() => setView('data')}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <ellipse cx="8" cy="4" rx="5" ry="1.8" />
              <path d="M3 4v8c0 1 2.2 1.8 5 1.8s5-.8 5-1.8V4" />
              <path d="M3 8c0 1 2.2 1.8 5 1.8s5-.8 5-1.8" />
            </svg>
            <span>数据中台</span>
          </button>
          <button type="button" className={view === 'settings' ? 'nav on' : 'nav'} onClick={() => setView('settings')}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M2.5 5h2m3 0h6M2.5 11h6m3 0h2" />
              <circle cx="6" cy="5" r="1.5" />
              <circle cx="10" cy="11" r="1.5" />
            </svg>
            <span>扩展配置</span>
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
              const sessionTitle = cleanUserMessage(
                displayTaskTitle(first.input ?? undefined, first.taskId, first.pipeline),
              );
              const apiConversationId = tasks.find((item) => item.taskId === first.taskId)?.conversationId ?? conversationId;
              return (
                <div key={conversationId} className={conversationId === selectedId && view === 'chat' ? 'session on' : 'session'}>
                  <button type="button" className="session-main" onClick={() => openSession(conversationId)}>
                    <StateDot state={latest.state} />
                    <span className="session-text">{sessionTitle}</span>
                    <span className={`session-kind ${latest.pipeline ?? 'other'}`}>
                      {latest.pipeline === 'route' && latest.state === 'DONE'
                        ? '范围引导'
                        : (PIPELINE_LABEL[latest.pipeline ?? ''] ?? '未标注')}
                    </span>
                  </button>
                  {!canDelete ? null : (
                    <button
                      type="button"
                      className="session-remove"
                      title="删除对话及产物"
                      aria-label="删除对话及产物"
                      onClick={() => {
                        setDeleteError(null);
                        setPendingDelete({
                          uiConversationId: conversationId,
                          apiConversationId,
                          title: sessionTitle,
                          turnCount: turns.length,
                        });
                      }}
                    >
                      ×
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>

        <p className="rail-foot">本地运行 · 数据只读</p>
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
            artifactsOpen={artifactsOpen}
            hasTask={latestTaskId !== undefined}
            onToggleArtifacts={toggleArtifacts}
            onOpenArtifacts={openTurnArtifacts}
            onSent={onSent}
            onSettled={onSettled}
          />
        )}
      </main>
      {view === 'chat' && artifactsOpen && targetTaskId !== undefined ? (
        <ArtifactsPanel
          taskId={targetTaskId}
          wide={artifactsWide}
          onToggleWide={() => setArtifactsWide((current) => !current)}
          onClose={closeArtifacts}
        />
      ) : null}
      {pendingDelete === null ? null : (
        <div
          className="modal-backdrop"
          onClick={() => {
            if (deletingId === null) {
              setPendingDelete(null);
              setDeleteError(null);
            }
          }}
        >
          <div
            className="modal-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="delete-dialog-title"
            onClick={(event) => event.stopPropagation()}
          >
            <h2 id="delete-dialog-title" className="modal-title">确认彻底删除该对话？</h2>
            <p className="modal-target">
              将删除对话「{pendingDelete.title}」（共 {pendingDelete.turnCount} 轮任务）。
            </p>
            <p className="modal-warning">
              此操作不可撤销：将连带永久删除该对话下的全部任务目录与产物文件（含报告、产品方案、问数结果与执行记录），并从历史列表中彻底移除。
            </p>
            {deleteError === null ? null : <p className="caution">{deleteError}</p>}
            <div className="modal-actions">
              <button
                type="button"
                className="modal-btn"
                disabled={deletingId !== null}
                onClick={() => {
                  setPendingDelete(null);
                  setDeleteError(null);
                }}
              >
                取消
              </button>
              <button
                type="button"
                className="modal-btn danger"
                disabled={deletingId !== null}
                onClick={() => void removeConversation(pendingDelete)}
              >
                {deletingId !== null ? '删除中…' : '彻底删除（含产物）'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
