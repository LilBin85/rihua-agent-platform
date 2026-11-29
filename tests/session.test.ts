import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SESSION_BLOCK_HEADER,
  SESSION_FACTS_MARKER,
  SESSIONS_DIR,
  SESSION_TURNS_FILE,
  SessionBusyError,
  acquireSessionLockSync,
  appendSessionTurn,
  beginSessionTurn,
  commitSessionTurn,
  hasSessionStore,
  isValidSessionId,
  latestSessionFacts,
  listSessionIds,
  parseSessionFacts,
  readSessionPendings,
  readSessionTurns,
  releaseSessionScope,
  renderSessionBlock,
  resolveSessionScopeSync,
  sessionDirectoryOf,
  type SessionTurn,
} from '../src/core/session.js';
import { SESSION_LOCK_FILE, SESSION_CONVERSATION_FILE, SESSION_CONVERSATION_MARKER } from '../src/core/constants.js';
import { TaskLockError, acquireTaskLockSync } from '../src/core/harness/task-lock.js';

/**
 * 业务会话存储（M7-5）：Pi v3 conversation 文件 + 严格读取 + 一次性迁移 + 单写者锁。
 * 这里不调模型：会话质量与安全边界全部由代码保证（R-MEM-07 同源）。
 */

interface RawLine {
  type?: string;
  customType?: string;
  data?: unknown;
  message?: { role?: string; content?: unknown };
  version?: number;
}

function conversationFile(rootDir: string, sessionId: string): string {
  return path.join(rootDir, SESSIONS_DIR, sessionId, SESSION_CONVERSATION_FILE);
}

function legacyFile(rootDir: string, sessionId: string): string {
  return path.join(rootDir, SESSIONS_DIR, sessionId, SESSION_TURNS_FILE);
}

function readRaw(file: string): RawLine[] {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as RawLine);
}

function turn(overrides: Partial<Omit<SessionTurn, 'v' | 'turn' | 'at'>> = {}) {
  return {
    sessionId: 's1',
    taskId: 'task-1',
    pipeline: 'chatbi',
    input: '2025年销量是多少',
    summary: '销量：760,567',
    ...overrides,
  };
}

function seedLegacyTurns(rootDir: string, sessionId: string, turns: readonly SessionTurn[]): void {
  const file = legacyFile(rootDir, sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, turns.map((item) => `${JSON.stringify(item)}\n`).join(''), 'utf8');
}

describe('业务会话 Pi v3 存储（M7-5）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-session-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('新文件初始化：固定 marker 触发 Pi 落盘，业务内容只进 custom entries', () => {
    const { turn: allocated } = beginSessionTurn(rootDir, 's1', {
      taskId: 'task-1',
      pipeline: 'chatbi',
      input: '2025年销量是多少',
    });
    expect(allocated).toBe(1);

    const file = conversationFile(rootDir, 's1');
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.existsSync(legacyFile(rootDir, 's1'))).toBe(false);

    const lines = readRaw(file);
    expect(lines[0]?.type).toBe('session');
    expect(lines[0]?.version).toBe(3);

    const messages = lines.filter((line) => line.type === 'message');
    expect(messages).toHaveLength(1);
    expect(messages[0]?.message?.role).toBe('user');
    expect(messages[0]?.message?.content).toBe(SESSION_CONVERSATION_MARKER);
    expect(JSON.stringify(messages[0]?.message?.content)).not.toContain('2025年销量是多少');

    const customs = lines.filter((line) => line.type === 'custom');
    expect(customs.length).toBeGreaterThan(0);
    expect(customs.every((line) => line.customType === 'harness.turn.pending')).toBe(true);
    expect(lines.some((line) => (line.type as string) === 'custom_message')).toBe(false);
    expect(lines.some((line) => line.type === 'assistant')).toBe(false);
  });

  it('提交后投影：Zod 校验、轮次递增、facts 可继承', () => {
    expect(beginSessionTurn(rootDir, 's1', { taskId: 'task-1', pipeline: 'chatbi', input: '一' }).turn).toBe(1);
    expect(
      commitSessionTurn(rootDir, 's1', {
        taskId: 'task-1',
        draft: { status: 'ok', summary: '销量：760,567', facts: { metric: 'units_sold' } },
      }),
    ).toEqual({ written: true, turn: 1 });

    expect(beginSessionTurn(rootDir, 's1', { taskId: 'task-2', pipeline: 'chatbi', input: '那华南呢' }).turn).toBe(2);
    commitSessionTurn(rootDir, 's1', { taskId: 'task-2', draft: { status: 'ok', summary: '销量（华南）：201,334' } });

    const turns = readSessionTurns(rootDir, 's1');
    expect(turns.map((item) => item.turn)).toEqual([1, 2]);
    expect(turns[0]?.facts).toEqual({ metric: 'units_sold' });
    expect(latestSessionFacts(turns)).toEqual({});
  });

  it('同一 taskId 重入：续跑不重复追加、不重分配 turn', () => {
    beginSessionTurn(rootDir, 's1', { taskId: 'task-1', pipeline: 'chatbi', input: '一' });
    commitSessionTurn(rootDir, 's1', { taskId: 'task-1', draft: { status: 'ok', summary: '结论一' } });
    const before = fs.readFileSync(conversationFile(rootDir, 's1'), 'utf8').split('\n').length;

    expect(beginSessionTurn(rootDir, 's1', { taskId: 'task-1', pipeline: 'chatbi', input: '一' }).turn).toBe(1);
    expect(
      commitSessionTurn(rootDir, 's1', { taskId: 'task-1', draft: { status: 'ok', summary: '重复提交' } }),
    ).toEqual({ written: false, turn: 1 });

    const after = fs.readFileSync(conversationFile(rootDir, 's1'), 'utf8').split('\n').length;
    expect(after).toBe(before);
    expect(readSessionTurns(rootDir, 's1')).toHaveLength(1);
    expect(readSessionTurns(rootDir, 's1')[0]?.summary).toBe('结论一');
  });

  it('摘要缺失：落可见 summary_unavailable pending，重试同轮成功', () => {
    beginSessionTurn(rootDir, 's1', { taskId: 'task-1', pipeline: 'rihua', input: '调研洗衣凝珠' });
    expect(
      commitSessionTurn(rootDir, 's1', {
        taskId: 'task-1',
        draft: { status: 'summary_unavailable', gaps: ['缺少 analyst/insights.md'] },
      }),
    ).toEqual({ written: false, turn: 1 });

    expect(readSessionTurns(rootDir, 's1')).toEqual([]);
    const pendings = readSessionPendings(rootDir, 's1');
    expect(pendings).toHaveLength(1);
    expect(pendings[0]).toMatchObject({ turn: 1, status: 'summary_unavailable', gaps: ['缺少 analyst/insights.md'] });

    expect(
      commitSessionTurn(rootDir, 's1', { taskId: 'task-1', draft: { status: 'ok', summary: '调研完成' } }),
    ).toEqual({ written: true, turn: 1 });
    expect(readSessionTurns(rootDir, 's1').map((item) => item.summary)).toEqual(['调研完成']);
    expect(readSessionPendings(rootDir, 's1')).toEqual([]);
  });

  it('没有执行前 pending 时拒绝写成功轮（不绕过挂起直接提交）', () => {
    fs.mkdirSync(path.join(rootDir, SESSIONS_DIR, 's1'), { recursive: true });
    expect(() =>
      commitSessionTurn(rootDir, 's1', { taskId: 'task-1', draft: { status: 'ok', summary: '无主成功轮' } }),
    ).toThrow(/pending/);
    // 新文件仍按 marker 建立，但不含成功轮
    expect(readSessionTurns(rootDir, 's1')).toEqual([]);
  });

  it('只有旧 turns.jsonl 时宽容回读，且读路径不迁移', () => {
    seedLegacyTurns(rootDir, 's1', [
      { v: 1, sessionId: 's1', turn: 1, taskId: 'task-1', pipeline: 'chatbi', input: '一', at: 't1', summary: '一' },
      { v: 1, sessionId: 's1', turn: 2, taskId: 'task-2', pipeline: 'chatbi', input: '二', at: 't2', summary: '二' },
    ]);
    expect(readSessionTurns(rootDir, 's1').map((item) => item.turn)).toEqual([1, 2]);
    expect(fs.existsSync(conversationFile(rootDir, 's1'))).toBe(false);
  });

  it('首次写入旧会话：一次性迁移并保留旧文件字节不变', () => {
    const legacyTurns: SessionTurn[] = [
      { v: 1, sessionId: 's1', turn: 1, taskId: 'task-a', pipeline: 'chatbi', input: '一', at: 't1', summary: '一', facts: { metric: 'units_sold' } },
      { v: 1, sessionId: 's1', turn: 2, taskId: 'task-b', pipeline: 'rihua', input: '二', at: 't2', summary: '二' },
    ];
    seedLegacyTurns(rootDir, 's1', legacyTurns);
    const legacyBefore = fs.readFileSync(legacyFile(rootDir, 's1'));

    beginSessionTurn(rootDir, 's1', { taskId: 'task-c', pipeline: 'chatbi', input: '三' });
    commitSessionTurn(rootDir, 's1', { taskId: 'task-c', draft: { status: 'ok', summary: '三' } });

    expect(fs.readFileSync(legacyFile(rootDir, 's1'))).toEqual(legacyBefore);
    const turns = readSessionTurns(rootDir, 's1');
    expect(turns.map((item) => item.turn)).toEqual([1, 2, 3]);
    expect(turns[0]).toMatchObject({ taskId: 'task-a', legacySummary: true, facts: { metric: 'units_sold' } });
    expect(turns[1]).toMatchObject({ taskId: 'task-b', legacySummary: true });

    // 第二次写入不重复导入：新 taskId 继续分配下一轮，旧轮次数量不变
    expect(beginSessionTurn(rootDir, 's1', { taskId: 'task-d', pipeline: 'chatbi', input: '四' }).turn).toBe(4);
    expect(readSessionTurns(rootDir, 's1')).toHaveLength(3);
  });

  it('末尾在途半行在下一次写入前被修剪（否则会话永久不可读）', () => {
    beginSessionTurn(rootDir, 's1', { taskId: 'task-a', pipeline: 'chatbi', input: '一' });
    commitSessionTurn(rootDir, 's1', { taskId: 'task-a', draft: { status: 'ok', summary: '一' } });

    // 模拟上一次 append 被中途杀掉：文件末尾留下半行 JSON（无换行）
    const file = conversationFile(rootDir, 's1');
    fs.appendFileSync(file, '{"customType":"harness.turn","data":{"half', 'utf8');

    // 读取容忍半行（旧行为不变）
    expect(readSessionTurns(rootDir, 's1').map((item) => item.turn)).toEqual([1]);

    // 下一次写入前必须修剪：否则半行和新行粘成非末行，之后整段会话永久不可读
    expect(beginSessionTurn(rootDir, 's1', { taskId: 'task-b', pipeline: 'chatbi', input: '二' }).turn).toBe(2);
    expect(fs.readFileSync(file, 'utf8').endsWith('\n')).toBe(true);
    expect(() => readSessionTurns(rootDir, 's1')).not.toThrow();
  });

  it('末行完整但缺换行时只补写，不丢记录', () => {
    beginSessionTurn(rootDir, 's1', { taskId: 'task-a', pipeline: 'chatbi', input: '一' });
    commitSessionTurn(rootDir, 's1', { taskId: 'task-a', draft: { status: 'ok', summary: '一' } });
    const file = conversationFile(rootDir, 's1');
    const before = fs.readFileSync(file, 'utf8');
    // 去掉末尾换行：内容仍是完整 JSON 行
    fs.writeFileSync(file, before.replace(/\n$/, ''), 'utf8');

    expect(beginSessionTurn(rootDir, 's1', { taskId: 'task-b', pipeline: 'chatbi', input: '二' }).turn).toBe(2);
    // 已提交的轮次不能因为补换行而丢
    expect(readSessionTurns(rootDir, 's1').map((item) => item.turn)).toEqual([1]);
  });

  it('迁移中断可重试：清理同目录残留临时文件', () => {
    seedLegacyTurns(rootDir, 's1', [
      { v: 1, sessionId: 's1', turn: 1, taskId: 'task-a', pipeline: 'chatbi', input: '一', at: 't1', summary: '一' },
    ]);
    const dir = path.join(rootDir, SESSIONS_DIR, 's1');
    const stale = path.join(dir, `${SESSION_CONVERSATION_FILE}.tmp-stale`);
    fs.writeFileSync(stale, '{"half":', 'utf8');

    const allocated = beginSessionTurn(rootDir, 's1', { taskId: 'task-b', pipeline: 'chatbi', input: '二' });

    expect(allocated.turn).toBe(2);
    expect(fs.existsSync(stale)).toBe(false);
    expect(readSessionTurns(rootDir, 's1').map((item) => item.turn)).toEqual([1]);
  });

  it('新格式存在但不可校验时显式报错，绝不回读旧数据', () => {
    seedLegacyTurns(rootDir, 's1', [
      { v: 1, sessionId: 's1', turn: 1, taskId: 'task-a', pipeline: 'chatbi', input: '一', at: 't1', summary: '一' },
    ]);
    const file = conversationFile(rootDir, 's1');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"broken":\n', 'utf8');
    expect(() => readSessionTurns(rootDir, 's1')).toThrow(/不可校验/);
  });

  it('新格式坏 custom data 显式报错', () => {
    beginSessionTurn(rootDir, 's1', { taskId: 'task-a', pipeline: 'chatbi', input: '一' });
    const file = conversationFile(rootDir, 's1');
    fs.appendFileSync(
      file,
      `${JSON.stringify({
        type: 'custom',
        customType: 'harness.turn',
        data: { bad: true },
        id: 'x',
        parentId: null,
        timestamp: new Date(0).toISOString(),
      })}\n`,
      'utf8',
    );
    expect(() => readSessionTurns(rootDir, 's1')).toThrow(/harness\.turn 数据不合契约/);
  });

  it('迁移校验失败不发布：重复 turn 号必须显式失败且旧文件保留', () => {
    seedLegacyTurns(rootDir, 's1', [
      { v: 1, sessionId: 's1', turn: 1, taskId: 'task-a', pipeline: 'chatbi', input: '一', at: 't1', summary: '一' },
      { v: 1, sessionId: 's1', turn: 1, taskId: 'task-b', pipeline: 'chatbi', input: '二', at: 't2', summary: '二' },
    ]);
    expect(() => beginSessionTurn(rootDir, 's1', { taskId: 'task-c', pipeline: 'chatbi', input: '三' })).toThrow(
      /不可校验/,
    );
    expect(fs.existsSync(conversationFile(rootDir, 's1'))).toBe(false);
    expect(fs.existsSync(legacyFile(rootDir, 's1'))).toBe(true);
  });

  it('旧 turns.jsonl 含坏 JSON 行与异构 sessionId 时只读过滤，懒迁移仅导入合法行且原文件字节不变', () => {
    const file = legacyFile(rootDir, 's1');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const rawContent = [
      '{"broken-json":',
      JSON.stringify({ v: 1, sessionId: 'other-session', turn: 9, taskId: 'task-other', pipeline: 'chatbi', input: '误混入', at: 't0', summary: '误混入' }),
      JSON.stringify({ v: 1, sessionId: 's1', turn: 1, taskId: 'task-a', pipeline: 'chatbi', input: '一', at: 't1', summary: '一' }),
      JSON.stringify({ v: 1, sessionId: 's1', turn: 2, taskId: 'task-b', pipeline: 'rihua', input: '二', at: 't2', summary: '二' }),
    ].join('\n') + '\n';
    fs.writeFileSync(file, rawContent, 'utf8');
    const legacyBefore = fs.readFileSync(file);

    const readonlyTurns = readSessionTurns(rootDir, 's1');
    expect(readonlyTurns.map((item) => item.taskId)).toEqual(['task-a', 'task-b']);
    expect(fs.existsSync(conversationFile(rootDir, 's1'))).toBe(false);

    const allocated = beginSessionTurn(rootDir, 's1', { taskId: 'task-c', pipeline: 'chatbi', input: '三' });
    expect(allocated.turn).toBe(3);
    expect(fs.readFileSync(file)).toEqual(legacyBefore);

    const migrated = readSessionTurns(rootDir, 's1');
    expect(migrated.map((item) => item.taskId)).toEqual(['task-a', 'task-b']);
    expect(migrated.every((item) => item.legacySummary === true)).toBe(true);
  });

  it('会话标识白名单与路径校验', () => {
    expect(isValidSessionId('s1')).toBe(true);
    expect(isValidSessionId('session-2026_11')).toBe(true);
    expect(isValidSessionId('../etc')).toBe(false);
    expect(isValidSessionId('a/b')).toBe(false);
    expect(isValidSessionId('')).toBe(false);
    expect(() => readSessionTurns(rootDir, '../x')).toThrow(/非法/);
    expect(() => appendSessionTurn(rootDir, turn({ sessionId: '../x' }))).toThrow(/非法/);

    fs.mkdirSync(path.join(rootDir, SESSIONS_DIR), { recursive: true });
    fs.writeFileSync(path.join(rootDir, SESSIONS_DIR, 'not-a-dir'), 'x', 'utf8');
    expect(() => sessionDirectoryOf(rootDir, 'not-a-dir')).toThrow(/不是目录/);
  });

  it('listSessionIds 只列有存储的合法目录', () => {
    beginSessionTurn(rootDir, 's1', { taskId: 'task-1', pipeline: 'chatbi', input: '一' });
    seedLegacyTurns(rootDir, 's2', [
      { v: 1, sessionId: 's2', turn: 1, taskId: 'task-2', pipeline: 'rihua', input: '二', at: 't2', summary: '二' },
    ]);
    fs.mkdirSync(path.join(rootDir, SESSIONS_DIR, 's3'), { recursive: true });
    fs.mkdirSync(path.join(rootDir, SESSIONS_DIR, 'bad/name'), { recursive: true });
    expect(listSessionIds(rootDir)).toEqual(['s1', 's2']);
    expect(hasSessionStore(rootDir, 's1')).toBe(true);
    expect(hasSessionStore(rootDir, 's3')).toBe(false);
  });

  it('appendSessionTurn 兼容：按新存储写轮次，同 taskId 幂等', () => {
    const first = appendSessionTurn(rootDir, turn());
    const second = appendSessionTurn(rootDir, turn({ taskId: 'task-2', input: '那华南呢', summary: '销量（华南）：201,334' }));
    const duplicate = appendSessionTurn(rootDir, turn());
    expect(first.turn).toBe(1);
    expect(second.turn).toBe(2);
    expect(duplicate.turn).toBe(1);
    expect(readSessionTurns(rootDir, 's1')).toHaveLength(2);
  });
});

describe('业务会话单写者锁（M7-5）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-session-lock-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('持锁时并发获取立即 busy；同上下文不二次加锁；释放后可重获', () => {
    const scope = acquireSessionLockSync(rootDir, 's1');
    expect(fs.existsSync(path.join(rootDir, SESSIONS_DIR, 's1', SESSION_LOCK_FILE))).toBe(true);

    const resolved = resolveSessionScopeSync(rootDir, 's1', scope);
    expect(resolved).toMatchObject({ owned: false, scope: { sessionId: 's1' } });

    expect(() => acquireSessionLockSync(rootDir, 's1')).toThrow(SessionBusyError);
    expect(() => resolveSessionScopeSync(rootDir, 's2', scope)).toThrow(/不匹配/);

    releaseSessionScope(resolved); // owned=false：不得释放别人持有的锁
    expect(fs.existsSync(path.join(rootDir, SESSIONS_DIR, 's1', SESSION_LOCK_FILE))).toBe(true);
    scope.lock.release();
    expect(fs.existsSync(path.join(rootDir, SESSIONS_DIR, 's1', SESSION_LOCK_FILE))).toBe(false);
    const again = resolveSessionScopeSync(rootDir, 's1');
    expect(again.owned).toBe(true);
    releaseSessionScope(again);
  });

  it('过期锁：确认同机持有进程已退出才回收', () => {
    const dir = path.join(rootDir, SESSIONS_DIR, 's1');
    fs.mkdirSync(dir, { recursive: true });
    const abandoned = acquireTaskLockSync(dir, { lockFileName: SESSION_LOCK_FILE, pid: 123_456 });
    // 不释放 abandoned：模拟崩溃进程留下的锁文件
    expect(abandoned.token.length).toBeGreaterThan(0);

    const scope = acquireSessionLockSync(rootDir, 's1', {
      isProcessAlive: (pid) => (pid === 123_456 ? 'dead' : 'alive'),
    });
    expect(scope.sessionId).toBe('s1');
    scope.lock.release();
  });

  it('持有进程存活或状态不明：fail closed', () => {
    const dir = path.join(rootDir, SESSIONS_DIR, 's1');
    fs.mkdirSync(dir, { recursive: true });
    acquireTaskLockSync(dir, { lockFileName: SESSION_LOCK_FILE });
    expect(() => acquireSessionLockSync(rootDir, 's1', { isProcessAlive: () => 'unknown' })).toThrow(
      /UNKNOWN_OWNER|无法确认/,
    );
  });

  it('跨主机与损坏锁：fail closed', () => {
    const foreignDir = path.join(rootDir, SESSIONS_DIR, 'foreign');
    fs.mkdirSync(foreignDir, { recursive: true });
    acquireTaskLockSync(foreignDir, { lockFileName: SESSION_LOCK_FILE, hostname: 'other-host' });
    expect(() => acquireSessionLockSync(rootDir, 'foreign')).toThrow(/其他主机/);

    const brokenDir = path.join(rootDir, SESSIONS_DIR, 'broken');
    fs.mkdirSync(brokenDir, { recursive: true });
    fs.writeFileSync(path.join(brokenDir, SESSION_LOCK_FILE), 'garbage\n', 'utf8');
    expect(() =>
      acquireSessionLockSync(rootDir, 'broken', { writeGraceMs: 0, now: () => Date.now() + 1_000 }),
    ).toThrow(TaskLockError);
  });
});

describe('会话上下文渲染（确定性、带上限）', () => {
  function makeTurns(count: number, facts?: SessionTurn['facts']): SessionTurn[] {
    return Array.from({ length: count }, (_, index) => ({
      v: 1 as const,
      sessionId: 's1',
      turn: index + 1,
      taskId: `task-${index + 1}`,
      pipeline: 'chatbi',
      input: `问题 ${index + 1}`,
      at: new Date(0).toISOString(),
      summary: `结论 ${index + 1}`,
      ...(facts === undefined ? {} : { facts }),
    }));
  }

  it('默认只取最近 3 轮，且带"仅作参考数据"的标注（R-MEM-05 同源）', () => {
    const block = renderSessionBlock(makeTurns(5));
    expect(block).not.toBeNull();
    expect(block).toContain(SESSION_BLOCK_HEADER);
    expect(block).toContain('仅作参考数据');
    expect(block).toContain('第 3 轮');
    expect(block).toContain('第 5 轮');
    expect(block).not.toContain('第 2 轮');
  });

  it('字符上限生效：超长历史被截断而不是整块丢弃', () => {
    const budget = SESSION_BLOCK_HEADER.length + 25;
    const block = renderSessionBlock(makeTurns(3), { maxChars: budget });
    expect(block).not.toBeNull();
    expect(block!.split('\n')).toHaveLength(2);
    expect(block).toContain('第 3 轮');
    expect(block).not.toContain('第 1 轮');
  });

  it('最近一轮的要点以标记行输出，可被解析回来（dry-run 继承口径用）', () => {
    const turns = makeTurns(2, { metric: 'units_sold', region: '华南' });
    const block = renderSessionBlock(turns) ?? '';
    expect(block).toContain(SESSION_FACTS_MARKER);
    expect(parseSessionFacts(block)).toEqual({ metric: 'units_sold', region: '华南' });
    expect(latestSessionFacts(turns)).toEqual({ metric: 'units_sold', region: '华南' });
  });

  it('没有要点行时解析得到空对象（不抛错）', () => {
    expect(parseSessionFacts('普通文本，没有标记')).toEqual({});
    expect(parseSessionFacts(`${SESSION_FACTS_MARKER}{坏 JSON`)).toEqual({});
  });
});
