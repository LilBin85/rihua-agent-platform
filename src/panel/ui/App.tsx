import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { groupTasks, isFinished, type ConversationTask } from './conversation';
import { deleteSession, dispatchTask, fetchJson } from './api';
import { stateLabel } from './story';
import { TaskTurn } from './turn';
import { DataView } from './data-view';
import { AgentSettingsView } from './settings-view';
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
