import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EVENTS_FILE,
  LEDGER_FILE,
  REQUESTS_FILE,
  SESSION_CONVERSATION_FILE,
  TRACE_FILE,
} from '../src/core/constants.js';
import {
  acquireSessionLockSync,
  readSessionPendings,
  readSessionTurns,
  SESSION_TURNS_FILE,
  SessionBusyError,
} from '../src/core/session.js';
import { LedgerLineSchema, RequestJournalEntrySchema, TraceEntrySchema, type PlatformEvent } from '../src/core/types.js';
import { bootstrap, bootstrapAsk, bootstrapChatbi, deriveTaskId } from '../src/index.js';
import { INSIGHTS_FILE, NODE_BUDGETS, PLAN_FILE } from '../src/pipelines/rihua/constants.js';

const BUSINESS_SESSIONS_DIR = '_sessions';

describe('bootstrap', () => {
  it('入口占位可被引用', () => {
    expect(bootstrap).toBeTypeOf('function');
  });

  it('缺 --topic 时返回 null 且不落目录', async () => {
    await expect(bootstrap([])).resolves.toBeNull();
  });
});

describe('bootstrapAsk（统一入口，M5.5-2）', () => {
  it('缺 --input 时返回 null，不落目录、不调模型', async () => {
    await expect(bootstrapAsk([])).resolves.toBeNull();
    await expect(bootstrapAsk(['--input', '   '])).resolves.toBeNull();
  });
});

describe('deriveTaskId（纪律 §14 裁决 #13）', () => {
  it('同一命题恒得同一 id，续跑语义不变', () => {
    const topic = '洗衣凝珠在年轻家庭市场的产品机会';
    expect(deriveTaskId(topic)).toBe(deriveTaskId(topic));
  });

  it('前 40 字相同的不同命题必得不同 id，不会撞目录', () => {
    const prefix = '洗衣凝珠在年轻家庭市场的产品机会与竞争格局分析报告之补充说明';
    const withPrefix = (tail: string) => `${prefix.slice(0, 45)}${tail}`;
    const a = deriveTaskId(withPrefix('甲'));
    const b = deriveTaskId(withPrefix('乙'));
    expect(a).not.toBe(b);
  });

  it('id 含可读 slug 与 8 位哈希，且不含路径分隔符或空格', () => {
    const id = deriveTaskId('洗衣凝珠 在年轻家庭市场的产品机会/竞品');
    expect(id).toMatch(/^[^-].*-[0-9a-f]{8}$/);
    expect(id).not.toContain('/');
    expect(id).not.toContain('\\');
    expect(id).not.toContain(' ');
  });

  it('空命题退化为 task-<hash>', () => {
    expect(deriveTaskId('///')).toMatch(/^task-[0-9a-f]{8}$/);
  });

  it('会话盐（M5.5-3）：同一文本在不同会话里得到不同 id，slug 仍可读', () => {
    const text = '那华南呢';
    const a = deriveTaskId(text, 'session-a');
    const b = deriveTaskId(text, 'session-b');
    expect(a).not.toBe(b);
    expect(a.startsWith('那华南呢-')).toBe(true);
  });
});

function readJsonLinesRaw<T>(filePath: string, parse: (raw: unknown) => T): T[] {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => parse(JSON.parse(line)));
}

describe('M7-8 全链路端到端集成回归（离线 dry-run）', () => {
  const tasksRoot = path.resolve(process.cwd(), 'tasks');
  const rihuaMemoryDir = path.join(tasksRoot, '_memory', 'rihua');
  let createdTaskIds: string[] = [];
  let createdSessionIds: string[] = [];
  let memoryExisted = false;
  let memorySnapshot = new Map<string, Buffer>();

  beforeEach(() => {
    createdTaskIds = [];
    createdSessionIds = [];
    memorySnapshot = new Map<string, Buffer>();
    memoryExisted = fs.existsSync(rihuaMemoryDir);
    if (memoryExisted) {
      for (const entry of fs.readdirSync(rihuaMemoryDir)) {
        const full = path.join(rihuaMemoryDir, entry);
        if (fs.statSync(full).isFile()) {
          memorySnapshot.set(entry, fs.readFileSync(full));
        }
      }
    }
  });

  afterEach(() => {
    for (const taskId of createdTaskIds) {
      fs.rmSync(path.join(tasksRoot, taskId), { recursive: true, force: true });
    }
    for (const sessionId of createdSessionIds) {
      fs.rmSync(path.join(tasksRoot, BUSINESS_SESSIONS_DIR, sessionId), { recursive: true, force: true });
    }
    if (!memoryExisted) {
      fs.rmSync(rihuaMemoryDir, { recursive: true, force: true });
    } else {
      fs.rmSync(rihuaMemoryDir, { recursive: true, force: true });
      fs.mkdirSync(rihuaMemoryDir, { recursive: true });
      for (const [name, content] of memorySnapshot) {
        fs.writeFileSync(path.join(rihuaMemoryDir, name), content);
      }
    }
  });

  it('跨流水线同 --session 正反向串联：透传锁无死锁、继承口径与跨轮品类', async () => {
    const uid = randomUUID().slice(0, 8);
    // 1. 正向：dev -> chatbi -> ask("那华南呢")
    const sForward = `m78-fwd-${uid}`;
    const t1 = `m78-f1-${uid}`;
    const t2 = `m78-f2-${uid}`;
    const t3 = `m78-f3-${uid}`;
    createdSessionIds.push(sForward);
    createdTaskIds.push(t1, t2, t3);

    const s1State = await bootstrap(['--topic', '调研洗衣凝珠机会点', '--task-id', t1, '--session', sForward, '--dry-run']);
    expect(s1State?.state).toBe('DONE');

    const s2Res = await bootstrapChatbi(['--ask', '2025年销量是多少', '--task-id', t2, '--session', sForward, '--dry-run']);
    expect(s2Res?.state).toBe('DONE');
    expect(s2Res?.status).toBe('ok');

    const s3Out = await bootstrapAsk(['--input', '那华南呢', '--task-id', t3, '--session', sForward, '--dry-run']);
    expect(s3Out?.kind).toBe('chatbi');

    const convLines = fs
      .readFileSync(path.join(tasksRoot, BUSINESS_SESSIONS_DIR, sForward, SESSION_CONVERSATION_FILE), 'utf8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as { type: string; customType?: string; message?: { role?: string } });
    expect(convLines.some((l) => l.type === 'custom_message' || l.message?.role === 'assistant')).toBe(false);
    expect(readSessionTurns(tasksRoot, sForward)).toHaveLength(3);

    const t3Events = readJsonLinesRaw(path.join(tasksRoot, t3, EVENTS_FILE), (raw) => raw as PlatformEvent);
    expect(t3Events.some((event) => event.name === 'session.context')).toBe(true);
    const t3Answer = JSON.parse(fs.readFileSync(path.join(tasksRoot, t3, 'answer', 'result.json'), 'utf8')) as {
      state: string;
      rows?: unknown[];
      evidence?: unknown;
    };
    expect(t3Answer.state).toBe('DONE');
    expect((t3Answer.rows ?? []).length).toBeGreaterThan(0);
    expect(JSON.stringify(t3Answer.evidence)).toContain('华南');

    // 2. 反向：chatbi(洗衣凝珠) -> ask("为什么差评率最高") 切 rihua 免澄清 DONE
    const sBackward = `m78-bwd-${uid}`;
    const r1 = `m78-b1-${uid}`;
    const r2 = `m78-b2-${uid}`;
    createdSessionIds.push(sBackward);
    createdTaskIds.push(r1, r2);

    const b1Res = await bootstrapChatbi(['--ask', '2025年洗衣凝珠销量是多少', '--task-id', r1, '--session', sBackward, '--dry-run']);
    expect(b1Res?.state).toBe('DONE');
    const b2Out = await bootstrapAsk(['--input', '为什么差评率最高', '--task-id', r2, '--session', sBackward, '--dry-run']);
    expect(b2Out?.kind).toBe('research');
    const b2State = JSON.parse(fs.readFileSync(path.join(tasksRoot, r2, 'state.json'), 'utf8')) as { state: string };
    expect(b2State.state).toBe('DONE');
  }, 30_000);

  it('旧 turns.jsonl 首次写入懒迁移保留原字节，同 taskId 重入幂等、新 taskId 增轮', async () => {
    const uid = randomUUID().slice(0, 8);
    const sessionId = `m78-mig-${uid}`;
    const tAsk = `m78-mig-ask-${uid}`;
    const tNext = `m78-mig-next-${uid}`;
    createdSessionIds.push(sessionId);
    createdTaskIds.push(tAsk, tNext);

    const turnsPath = path.join(tasksRoot, BUSINESS_SESSIONS_DIR, sessionId, SESSION_TURNS_FILE);
    fs.mkdirSync(path.dirname(turnsPath), { recursive: true });
    fs.writeFileSync(
      turnsPath,
      [
        JSON.stringify({ v: 1, sessionId, turn: 1, taskId: `old-1-${uid}`, pipeline: 'chatbi', input: '2024年销量是多少', at: 't1', summary: '销量：100' }),
        JSON.stringify({ v: 1, sessionId, turn: 2, taskId: `old-2-${uid}`, pipeline: 'rihua', input: '调研洗衣凝珠', at: 't2', summary: '调研完成' }),
      ].join('\n') + '\n',
      'utf8',
    );
    const legacyBefore = fs.readFileSync(turnsPath);

    // 只读查询不建 conversation.jsonl
    expect(readSessionTurns(tasksRoot, sessionId)).toHaveLength(2);
    expect(fs.existsSync(path.join(tasksRoot, BUSINESS_SESSIONS_DIR, sessionId, SESSION_CONVERSATION_FILE))).toBe(false);

    // 首次写入触发懒迁移
    const first = await bootstrapAsk(['--input', '2025年销量是多少', '--task-id', tAsk, '--session', sessionId, '--dry-run']);
    expect(first?.kind).toBe('chatbi');
    expect(fs.readFileSync(turnsPath)).toEqual(legacyBefore);
    const afterFirst = readSessionTurns(tasksRoot, sessionId);
    expect(afterFirst.map((t) => t.turn)).toEqual([1, 2, 3]);
    expect(afterFirst[0]?.legacySummary).toBe(true);
    expect(afterFirst[1]?.legacySummary).toBe(true);

    const routeCountBefore = readJsonLinesRaw(
      path.join(tasksRoot, tAsk, EVENTS_FILE),
      (raw) => raw as PlatformEvent,
    ).filter((e) => e.name === 'route.decided').length;

    // 同 taskId 断进程重入：不新增 turn、不重复路由
    await bootstrapAsk(['--input', '2025年销量是多少', '--task-id', tAsk, '--session', sessionId, '--dry-run']);
    expect(readSessionTurns(tasksRoot, sessionId).map((t) => t.turn)).toEqual([1, 2, 3]);
    const routeCountAfter = readJsonLinesRaw(
      path.join(tasksRoot, tAsk, EVENTS_FILE),
      (raw) => raw as PlatformEvent,
    ).filter((e) => e.name === 'route.decided').length;
    expect(routeCountAfter).toBe(routeCountBefore);

    // 新 taskId 分配下一轮
    await bootstrapAsk(['--input', '那华南呢', '--task-id', tNext, '--session', sessionId, '--dry-run']);
    expect(readSessionTurns(tasksRoot, sessionId).map((t) => t.turn)).toEqual([1, 2, 3, 4]);
  }, 30_000);

  it('入口级 summary_unavailable 告警与同 taskId 补齐收敛 + SessionBusyError 守卫', async () => {
    const uid = randomUUID().slice(0, 8);
    const sessionId = `m78-sum-${uid}`;
    const taskId = `m78-sum-t-${uid}`;
    createdSessionIds.push(sessionId);
    createdTaskIds.push(taskId);

    // 预置 DONE 态 + 合法 plan.json（放在 taskDir 根目录），但缺 analyst/insights.md，触发 commitSessionTurnSafely stderr 告警
    const taskDir = path.join(tasksRoot, taskId);
    fs.mkdirSync(taskDir, { recursive: true });
    fs.writeFileSync(
      path.join(taskDir, PLAN_FILE),
      JSON.stringify({
        topic: '调研洗衣凝珠机会点',
        scope: { category: '洗衣凝珠', region: '全国', audience: '年轻家庭' },
        subQuestions: ['核心痛点'],
        dataSources: ['dataset'],
        targetReviewCount: 100,
        deliverables: ['insights'],
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(taskDir, 'state.json'),
      JSON.stringify({
        taskId,
        pipeline: 'rihua',
        state: 'DONE',
        budgetPolicyVersion: 2,
        budgets: NODE_BUDGETS,
        startedAt: '2026-11-27T00:00:00.000Z',
        updatedAt: '2026-11-27T00:01:00.000Z',
        checkpoints: {},
      }),
      'utf8',
    );

    const stderrChunks: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderrChunks.push(String(chunk));
      return true;
    });
    try {
      await bootstrap(['--topic', '调研洗衣凝珠机会点', '--task-id', taskId, '--session', sessionId, '--dry-run']);
    } finally {
      spy.mockRestore();
    }

    expect(stderrChunks.join('')).toContain('summary_unavailable');
    expect(readSessionPendings(tasksRoot, sessionId)).toHaveLength(1);
    expect(readSessionTurns(tasksRoot, sessionId)).toEqual([]);

    // 补齐合法 insights.md 后同 taskId 重入，收敛为正式 turn 且 pendings 清零
    fs.mkdirSync(path.join(taskDir, 'analysis'), { recursive: true });
    fs.writeFileSync(
      path.join(taskDir, 'analysis', INSIGHTS_FILE),
      '- **I-1**（P0） 外膜冷水不溶是核心痛点 —— 引用：jd-2024-0001\n',
      'utf8',
    );

    await bootstrap(['--topic', '调研洗衣凝珠机会点', '--task-id', taskId, '--session', sessionId, '--dry-run']);
    expect(readSessionPendings(tasksRoot, sessionId)).toEqual([]);
    expect(readSessionTurns(tasksRoot, sessionId)).toHaveLength(1);

    // 持锁期间直接调 bootstrap 与 bootstrapChatbi 立即抛 SessionBusyError
    const scope = acquireSessionLockSync(tasksRoot, sessionId);
    try {
      await expect(
        bootstrap(['--topic', '调研洗衣凝珠机会点', '--session', sessionId, '--dry-run']),
      ).rejects.toBeInstanceOf(SessionBusyError);
      await expect(
        bootstrapChatbi(['--ask', '2025年销量是多少', '--session', sessionId, '--dry-run']),
      ).rejects.toBeInstanceOf(SessionBusyError);
    } finally {
      scope.lock.release();
    }
  });

  it('全链路四文件一致性（events / requests / ledger / trace）与脱敏扫描', async () => {
    const uid = randomUUID().slice(0, 8);
    const rihuaId = `m78-4f-r-${uid}`;
    const chatbiId = `m78-4f-c-${uid}`;
    createdTaskIds.push(rihuaId, chatbiId);

    const rihuaState = await bootstrap(['--topic', '调研洗衣凝珠机会点', '--task-id', rihuaId, '--dry-run']);
    expect(rihuaState?.state).toBe('DONE');
    const chatbiOutcome = await bootstrapAsk(['--input', '2025年销量是多少', '--task-id', chatbiId, '--dry-run']);
    expect(chatbiOutcome?.kind).toBe('chatbi');

    const checkFourFiles = (taskId: string, expectedExactTransitions: number) => {
      const dir = path.join(tasksRoot, taskId);
      const events = readJsonLinesRaw(path.join(dir, EVENTS_FILE), (raw) => raw as PlatformEvent);
      const transitions = events.filter((event) => event.name === 'state.transition');
      expect(transitions).toHaveLength(expectedExactTransitions);

      const ledgerLlm = readJsonLinesRaw(path.join(dir, LEDGER_FILE), (raw) => LedgerLineSchema.parse(raw)).filter(
        (line) => line.type === 'llm',
      );
      const requests = readJsonLinesRaw(path.join(dir, REQUESTS_FILE), (raw) => RequestJournalEntrySchema.parse(raw));
      const trace = readJsonLinesRaw(path.join(dir, TRACE_FILE), (raw) => TraceEntrySchema.parse(raw));

      const ledgerAttempts = ledgerLlm.map((l) => l.attemptId).filter((id): id is string => id !== undefined);
      const llmRequests = requests.filter((r) => !r.attemptId.startsWith('tool:'));
      const dispatchingAttempts = llmRequests.filter((r) => r.state === 'dispatching').map((r) => r.attemptId);
      const settledAttempts = llmRequests.filter((r) => r.state === 'settled').map((r) => r.attemptId);
      const traceReqStarts = trace.filter((t) => t.kind === 'request.start').map((t) => t.attemptId);
      const traceReqEnds = trace.filter((t) => t.kind === 'request.end').map((t) => t.attemptId);

      expect(new Set(ledgerAttempts).size).toBe(ledgerLlm.length);
      expect(new Set(ledgerAttempts)).toEqual(new Set(dispatchingAttempts));
      expect(new Set(ledgerAttempts)).toEqual(new Set(settledAttempts));
      expect(new Set(ledgerAttempts)).toEqual(new Set(traceReqStarts));
      expect(new Set(ledgerAttempts)).toEqual(new Set(traceReqEnds));

      const rawTrace = fs.readFileSync(path.join(dir, TRACE_FILE), 'utf8');
      expect(rawTrace).not.toContain('costCNY');
      expect(rawTrace).not.toMatch(/sk-[A-Za-z0-9]{10,}|Bearer\s+[A-Za-z0-9._-]+/);
      expect(rawTrace).not.toContain('SELECT ');
    };

    // rihua 正常完整链：INIT->PLANNING->COLLECTING->ANALYZING->DESIGNING->REVIEWING->FINALIZING->DONE (7) + memory DONE->DONE (1) = 8
    checkFourFiles(rihuaId, 8);
    // chatbi 正常完整链：ASKED->UNDERSTANDING->METRIC_MATCHING->QUERYING->VALIDATING->ANSWERING->DONE = 6
    checkFourFiles(chatbiId, 6);
  }, 30_000);
});
