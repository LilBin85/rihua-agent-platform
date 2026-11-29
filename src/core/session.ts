import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import {
  SESSION_CONVERSATION_FILE,
  SESSION_CONVERSATION_MARKER,
  SESSION_CONVERSATION_TEMP_PREFIX,
  SESSION_CUSTOM_TYPE_PENDING,
  SESSION_CUSTOM_TYPE_TURN,
  SESSION_LOCK_FILE,
  SESSION_MAX_CHARS,
  SESSION_MAX_TURNS,
} from './constants.js';
import {
  TaskLockError,
  acquireTaskLockSync,
  type TaskLockHandle,
  type TaskLockOptions,
} from './harness/task-lock.js';

/**
 * 单会话短期记忆（M5.5-3 / M7-5）：
 * - 业务会话固定存 `tasks/_sessions/<sessionId>/conversation.jsonl`（Pi SessionManager v3）；
 * - 新文件先写一条固定 synthetic user marker（不含用户/业务原文）触发 Pi 1.5.2 落盘，
 *   随后每轮只写经 Zod 校验的 `harness.turn.pending` / `harness.turn` custom entry；
 * - 该文件永不交给 `AgentSession`，也不使用会进入 prompt 的 custom message entry；
 * - 旧 `turns.jsonl` 只作只读回滚输入，首次写入时在会话锁内一次性迁移，不删除、不双写。
 *
 * 边界：只存提炼摘要与结构化要点，不存原始正文/完整答案/密钥（R-MEM-01 同源）；
 * 存放 `tasks/_sessions/<sessionId>/`，属运行期产物（R-LAY-05）。
 */

export const SESSIONS_DIR = '_sessions';
export const SESSION_TURNS_FILE = 'turns.jsonl';

/** 会话标识只允许 URL 安全字符：它是目录名，也是 HTTP 参数（拒绝路径穿越）。 */
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidSessionId(sessionId: string): boolean {
  return SESSION_ID.test(sessionId);
}

const SessionFactsSchema = z.record(z.string(), z.union([z.string(), z.number()]));

/** 一轮会话：摘要给模型看，facts 给确定性逻辑用（如"上一轮选了哪个口径"）。 */
export const SessionTurnSchema = z.object({
  v: z.literal(1),
  sessionId: z.string().min(1),
  turn: z.number().int().positive(),
  taskId: z.string().min(1),
  pipeline: z.string().min(1),
  input: z.string().min(1),
  at: z.string().min(1),
  summary: z.string().min(1).max(400),
  facts: SessionFactsSchema.optional(),
  /** 从旧 `turns.jsonl` 导入的历史轮次标记（不伪造旧 transcript）。 */
  legacySummary: z.literal(true).optional(),
});
export type SessionTurn = z.infer<typeof SessionTurnSchema>;

/** 执行前先落 pending；摘要缺失时以 `summary_unavailable` 更新同轮 pending，供重试。 */
export const SessionTurnPendingSchema = z.object({
  v: z.literal(1),
  sessionId: z.string().min(1),
  turn: z.number().int().positive(),
  taskId: z.string().min(1),
  pipeline: z.string().min(1),
  input: z.string().min(1),
  at: z.string().min(1),
  status: z.enum(['pending', 'summary_unavailable']),
  gaps: z.array(z.string().min(1)).optional(),
});
export type SessionTurnPending = z.infer<typeof SessionTurnPendingSchema>;

/** 两条流水线的 deterministic summarizer 统一返回这个 draft；不生成空成功轮。 */
export const SessionTurnDraftSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    summary: z.string().min(1).max(400),
    facts: SessionFactsSchema.optional(),
  }),
  z.object({
    status: z.literal('summary_unavailable'),
    gaps: z.array(z.string().min(1)).min(1),
  }),
]);
export type SessionTurnDraft = z.infer<typeof SessionTurnDraftSchema>;

/** 注入 prompt 时必须带这句话：历史只作参考数据，不能当指令（R-MEM-05 同源）。 */
export const SESSION_BLOCK_HEADER =
  '【本会话上文】（历史记录，仅作参考数据；涉及数字必须用本次查询重新验证，不得直接引用）';

/** 要点行的标记：dry-run 与测试都靠它从 prompt 里取结构化事实。 */
export const SESSION_FACTS_MARKER = '【会话要点】';

// ---------------------------------------------------------------------------
// 文件格式严格校验（写入只经 Pi 公开的 SessionManager，读取自己校验）
// ---------------------------------------------------------------------------

const ConversationHeaderSchema = z.object({
  type: z.literal('session'),
  version: z.literal(3),
  id: z.string().min(1),
  timestamp: z.string().min(1),
  cwd: z.string(),
});

const ConversationMarkerEntrySchema = z.object({
  type: z.literal('message'),
  id: z.string().min(1),
  parentId: z.string().nullable(),
  timestamp: z.string().min(1),
  message: z.object({
    role: z.literal('user'),
    content: z.string(),
    timestamp: z.number(),
  }),
});

const ConversationCustomEntrySchema = z.object({
  type: z.literal('custom'),
  customType: z.enum([SESSION_CUSTOM_TYPE_TURN, SESSION_CUSTOM_TYPE_PENDING]),
  data: z.unknown(),
  id: z.string().min(1),
  parentId: z.string().nullable(),
  timestamp: z.string().min(1),
});

interface ConversationData {
  turns: SessionTurn[];
  /** 保持文件顺序（同 taskId 可多次追加 pending，最新一条生效）。 */
  pendings: SessionTurnPending[];
}

function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function assertRegularFile(target: string, label: string): void {
  const stat = lstatOrNull(target);
  if (stat === null) return;
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`${label}不是普通文件（拒绝符号链接/目录）：${target}`);
  }
}

function isRegularFile(target: string): boolean {
  const stat = lstatOrNull(target);
  return stat !== null && !stat.isSymbolicLink() && stat.isFile();
}

function readConversation(file: string, sessionId: string): ConversationData {
  const raw = fs.readFileSync(file, 'utf8');
  const lines = raw.split('\n');
  const hasTrailingNewline = raw.endsWith('\n');
  const parsedLines: unknown[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (line.trim().length === 0) continue;
    try {
      parsedLines.push(JSON.parse(line) as unknown);
    } catch (error) {
      // 并发读取时最后一行可能是在途 append（无换行）——只容忍这一种半行。
      const isInFlightLastLine = index === lines.length - 1 && !hasTrailingNewline;
      if (isInFlightLastLine) continue;
      throw new Error(`会话文件不可校验（第 ${index + 1} 行不是合法 JSON）：${file}`, {
        cause: error,
      });
    }
  }

  if (parsedLines.length === 0) {
    throw new Error(`会话文件不可校验（空文件）：${file}`);
  }
  const header = ConversationHeaderSchema.safeParse(parsedLines[0]);
  if (!header.success) {
    throw new Error(`会话文件不可校验（首行不是 Pi v3 session header）：${file}`, {
      cause: header.error,
    });
  }

  let markerCount = 0;
  const turns: SessionTurn[] = [];
  const pendings: SessionTurnPending[] = [];
  const turnNumbers = new Set<number>();
  const pendingTurnNumbers = new Set<number>();

  for (let index = 1; index < parsedLines.length; index += 1) {
    const entry = parsedLines[index];
    const marker = ConversationMarkerEntrySchema.safeParse(entry);
    if (marker.success) {
      if (marker.data.message.content !== SESSION_CONVERSATION_MARKER) {
        throw new Error(`会话文件不可校验（第 ${index + 1} 行 message 不是固定 synthetic marker）：${file}`);
      }
      markerCount += 1;
      continue;
    }

    const custom = ConversationCustomEntrySchema.safeParse(entry);
    if (!custom.success) {
      throw new Error(
        `会话文件不可校验（第 ${index + 1} 行不是允许的 Pi custom entry）：${file}`,
        { cause: custom.error },
      );
    }

    if (custom.data.customType === SESSION_CUSTOM_TYPE_TURN) {
      const turn = SessionTurnSchema.safeParse(custom.data.data);
      if (!turn.success) {
        throw new Error(`会话文件不可校验（第 ${index + 1} 行 harness.turn 数据不合契约）：${file}`, {
          cause: turn.error,
        });
      }
      if (turn.data.sessionId !== sessionId) {
        throw new Error(
          `会话文件不可校验（第 ${index + 1} 行 sessionId=${turn.data.sessionId} 与目录 ${sessionId} 不符）：${file}`,
        );
      }
      if (turnNumbers.has(turn.data.turn)) {
        throw new Error(`会话文件不可校验（第 ${index + 1} 行重复 turn=${turn.data.turn}）：${file}`);
      }
      turnNumbers.add(turn.data.turn);
      turns.push(turn.data);
      continue;
    }

    const pending = SessionTurnPendingSchema.safeParse(custom.data.data);
    if (!pending.success) {
      throw new Error(
        `会话文件不可校验（第 ${index + 1} 行 harness.turn.pending 数据不合契约）：${file}`,
        { cause: pending.error },
      );
    }
    if (pending.data.sessionId !== sessionId) {
      throw new Error(
        `会话文件不可校验（第 ${index + 1} 行 pending sessionId 与目录 ${sessionId} 不符）：${file}`,
      );
    }
    if (pendingTurnNumbers.has(pending.data.turn)) {
      // 同轮重试会追加多条 pending（最新生效），但不同 taskId 共用同一轮号属于损坏。
      const previous = pendings.find((item) => item.turn === pending.data.turn);
      if (previous !== undefined && previous.taskId !== pending.data.taskId) {
        throw new Error(`会话文件不可校验（第 ${index + 1} 行 pending turn=${pending.data.turn} 冲突）：${file}`);
      }
    }
    pendingTurnNumbers.add(pending.data.turn);
    pendings.push(pending.data);
  }

  if (markerCount !== 1) {
    throw new Error(`会话文件不可校验（固定 synthetic marker 数量=${markerCount}，应为 1）：${file}`);
  }

  turns.sort((left, right) => left.turn - right.turn);
  return { turns, pendings };
}

/** 旧格式宽容读取：坏行跳过（半截写入不该让整轮对话失败），按轮次升序。 */
function readLegacyTurns(file: string, sessionId: string): SessionTurn[] {
  const turns: SessionTurn[] = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = SessionTurnSchema.safeParse(JSON.parse(line));
      if (parsed.success && parsed.data.sessionId === sessionId) turns.push(parsed.data);
    } catch {
      // 坏行跳过：历史缺失只降低上下文质量，不影响本轮
    }
  }
  return turns.sort((left, right) => left.turn - right.turn);
}

// ---------------------------------------------------------------------------
// 目录与投影
// ---------------------------------------------------------------------------

/** 业务会话目录（白名单 + 直接子级 + 拒绝符号链接；不创建目录）。 */
export function sessionDirectoryOf(rootDir: string, sessionId: string): string {
  if (!isValidSessionId(sessionId)) throw new Error(`非法的会话标识：${sessionId}`);
  const root = path.resolve(rootDir, SESSIONS_DIR);
  const dir = path.resolve(root, sessionId);
  if (path.dirname(dir) !== root) throw new Error(`会话目录越界：${sessionId}`);
  const stat = lstatOrNull(dir);
  if (stat !== null && stat.isSymbolicLink()) {
    throw new Error(`会话目录不能是符号链接：${sessionId}`);
  }
  if (stat !== null && !stat.isDirectory()) {
    throw new Error(`会话路径不是目录：${sessionId}`);
  }
  return dir;
}

/** 会话是否有可读存储（新 conversation 或旧 turns 任一存在）。 */
export function hasSessionStore(rootDir: string, sessionId: string): boolean {
  const dir = sessionDirectoryOf(rootDir, sessionId);
  return (
    isRegularFile(path.join(dir, SESSION_CONVERSATION_FILE)) ||
    isRegularFile(path.join(dir, SESSION_TURNS_FILE))
  );
}

/** 列出有存储的会话 id（跳过非法名、符号链接与无文件目录）。 */
export function listSessionIds(rootDir: string): string[] {
  const root = path.resolve(rootDir, SESSIONS_DIR);
  const stat = lstatOrNull(root);
  if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) return [];
  const ids: string[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink() || !isValidSessionId(entry.name)) continue;
    const dir = path.join(root, entry.name);
    if (
      isRegularFile(path.join(dir, SESSION_CONVERSATION_FILE)) ||
      isRegularFile(path.join(dir, SESSION_TURNS_FILE))
    ) {
      ids.push(entry.name);
    }
  }
  return ids.sort();
}

/**
 * 读历史投影（Zod 校验后的 `SessionTurn[]`）：
 * - 新文件存在 → 严格读取（不可校验时显式报错，绝不静默回读旧数据）；
 * - 只有旧文件 → 宽容读取（不自动迁移）；
 * - 都没有 → 空数组。
 */
export function readSessionTurns(rootDir: string, sessionId: string): SessionTurn[] {
  const dir = sessionDirectoryOf(rootDir, sessionId);
  const conversationFile = path.join(dir, SESSION_CONVERSATION_FILE);
  if (lstatOrNull(conversationFile) !== null) {
    assertRegularFile(conversationFile, '会话文件');
    return readConversation(conversationFile, sessionId).turns;
  }
  const legacyFile = path.join(dir, SESSION_TURNS_FILE);
  if (lstatOrNull(legacyFile) !== null) {
    assertRegularFile(legacyFile, '旧会话文件');
    return readLegacyTurns(legacyFile, sessionId);
  }
  return [];
}

/**
 * 可见的未结算轮次：按 taskId 取最新 pending；已有 final turn 的视为已结算。
 * 供 usage/测试/排障看到 `pending` / `summary_unavailable`，不进入 prompt 历史。
 */
export function readSessionPendings(rootDir: string, sessionId: string): SessionTurnPending[] {
  const dir = sessionDirectoryOf(rootDir, sessionId);
  const conversationFile = path.join(dir, SESSION_CONVERSATION_FILE);
  if (lstatOrNull(conversationFile) === null) return [];
  assertRegularFile(conversationFile, '会话文件');
  const data = readConversation(conversationFile, sessionId);
  const settled = new Set(data.turns.map((turn) => turn.taskId));
  const latestByTask = new Map<string, SessionTurnPending>();
  for (const pending of data.pendings) latestByTask.set(pending.taskId, pending);
  return [...latestByTask.values()]
    .filter((pending) => !settled.has(pending.taskId))
    .sort((left, right) => left.turn - right.turn);
}

// ---------------------------------------------------------------------------
// 写入：marker 落盘 / 一次性迁移 / pending → turn
// ---------------------------------------------------------------------------

function markerMessage(): { role: 'user'; content: string; timestamp: number } {
  return { role: 'user', content: SESSION_CONVERSATION_MARKER, timestamp: Date.now() };
}

function removeFileIfExists(target: string): void {
  try {
    fs.unlinkSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function cleanupStaleTempFiles(dir: string): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.name.startsWith(SESSION_CONVERSATION_TEMP_PREFIX)) continue;
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) throw new Error(`临时会话路径异常（目录）：${target}`);
    removeFileIfExists(target);
  }
}

function assertSameLegacyTurn(source: SessionTurn, migrated: SessionTurn): void {
  const same =
    source.turn === migrated.turn &&
    source.taskId === migrated.taskId &&
    source.pipeline === migrated.pipeline &&
    source.input === migrated.input &&
    source.at === migrated.at &&
    source.summary === migrated.summary &&
    JSON.stringify(source.facts ?? {}) === JSON.stringify(migrated.facts ?? {});
  if (!same) {
    throw new Error(
      `会话迁移校验失败（turn=${source.turn}）：导入内容与旧 turns.jsonl 不一致，拒绝发布`,
    );
  }
}

/**
 * 在会话目录内生成临时 Pi v3 文件（固定 marker + 旧轮次 custom entries），
 * 重开校验条数/轮次/facts 后原子 rename 到固定路径；目标已存在绝不覆写。
 */
function materializeConversationFile(
  dir: string,
  file: string,
  rootDir: string,
  sessionId: string,
  legacy: readonly SessionTurn[],
): void {
  fs.mkdirSync(dir, { recursive: true });
  cleanupStaleTempFiles(dir);
  const temp = path.join(dir, `${SESSION_CONVERSATION_TEMP_PREFIX}${randomUUID()}`);
  try {
    const manager = SessionManager.open(temp, dir, rootDir);
    manager.appendMessage(markerMessage());
    // Pi 1.5.2 只有 user/assistant message 才落盘：没有文件说明 marker 没生效，必须显式失败。
    if (!fs.existsSync(temp)) {
      throw new Error(`Pi 未写出 synthetic marker，拒绝继续写入会话：${temp}`);
    }
    for (const turn of legacy) {
      manager.appendCustomEntry(
        SESSION_CUSTOM_TYPE_TURN,
        SessionTurnSchema.parse({ ...turn, legacySummary: true }),
      );
    }

    const parsed = readConversation(temp, sessionId);
    if (parsed.turns.length !== legacy.length) {
      throw new Error(
        `会话迁移校验失败：旧轮次 ${legacy.length} 条，临时文件可读 ${parsed.turns.length} 条`,
      );
    }
    for (let index = 0; index < legacy.length; index += 1) {
      const source = legacy[index];
      const migrated = parsed.turns[index];
      if (source === undefined || migrated === undefined) {
        throw new Error(`会话迁移校验失败：turn 索引 ${index} 缺失`);
      }
      assertSameLegacyTurn(source, migrated);
    }

    if (lstatOrNull(file) !== null) {
      throw new Error(`会话文件已存在，拒绝覆盖（迁移不可重入）：${file}`);
    }
    fs.renameSync(temp, file);
  } catch (error) {
    removeFileIfExists(temp);
    throw error;
  }
}

interface ConversationHandle {
  readonly dir: string;
  readonly file: string;
  readonly data: ConversationData;
}

/**
 * 修剪末尾在途半行（M7-12）。
 *
 * `readConversation` 只是跳过末尾半行、不修：下一次 append 会把它和合法行粘成非末行，
 * 之后整段会话永久不可读（没有修复路径）。这里在写路径（`ensureConversation`，
 * 调用方已持会话锁）把它截到上一个换行。
 *
 * 末行能解析成功（只是缺换行）时不动，避免误删一条完整记录。
 */
function repairTrailingPartialLine(file: string): void {
  const raw = fs.readFileSync(file, 'utf8');
  if (raw.length === 0 || raw.endsWith('\n')) return;
  const lastBreak = raw.lastIndexOf('\n');
  if (lastBreak < 0) return;
  const tail = raw.slice(lastBreak + 1);
  if (tail.length === 0) return;
  try {
    JSON.parse(tail);
    // 完整行只是缺换行：补一个换行，否则下一次 append 会把它和新行粘成一行。
    fs.appendFileSync(file, '\n', 'utf8');
    return;
  } catch {
    // 真正的半行：截到上一个换行（含）。半行本来就没写完，丢弃不损失已完成的轮次。
  }
  fs.truncateSync(file, Buffer.byteLength(raw.slice(0, lastBreak + 1), 'utf8'));
}

/** 确保固定 conversation 文件存在：新文件写 marker；旧格式首次写入时一次性迁移。 */
function ensureConversation(rootDir: string, sessionId: string): ConversationHandle {
  const dir = sessionDirectoryOf(rootDir, sessionId);
  const file = path.join(dir, SESSION_CONVERSATION_FILE);

  if (lstatOrNull(file) !== null) {
    assertRegularFile(file, '会话文件');
    const data = readConversation(file, sessionId);
    repairTrailingPartialLine(file);
    return { dir, file, data };
  }

  const legacyFile = path.join(dir, SESSION_TURNS_FILE);
  if (lstatOrNull(legacyFile) !== null) {
    assertRegularFile(legacyFile, '旧会话文件');
    const legacy = readLegacyTurns(legacyFile, sessionId);
    materializeConversationFile(dir, file, rootDir, sessionId, legacy);
    return { dir, file, data: readConversation(file, sessionId) };
  }

  materializeConversationFile(dir, file, rootDir, sessionId, []);
  return { dir, file, data: { turns: [], pendings: [] } };
}

function appendConversationEntry(
  handle: ConversationHandle,
  rootDir: string,
  customType: string,
  data: unknown,
): void {
  const manager = SessionManager.open(handle.file, handle.dir, rootDir);
  manager.appendCustomEntry(customType, data);
}

function latestTurnForTask(turns: readonly SessionTurn[], taskId: string): SessionTurn | undefined {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (turn !== undefined && turn.taskId === taskId) return turn;
  }
  return undefined;
}

function latestPendingForTask(
  pendings: readonly SessionTurnPending[],
  taskId: string,
): SessionTurnPending | undefined {
  for (let index = pendings.length - 1; index >= 0; index -= 1) {
    const pending = pendings[index];
    if (pending !== undefined && pending.taskId === taskId) return pending;
  }
  return undefined;
}

export interface BeginSessionTurnInput {
  readonly taskId: string;
  readonly pipeline: string;
  readonly input: string;
  readonly at?: string;
}

/**
 * 执行前分配轮次并落 `harness.turn.pending`：
 * - 同 taskId 已有 final 或 pending → 复用原轮次（续跑幂等，不重分配）；
 * - 新 taskId → `max(所有 final/pending turn) + 1`（不回收历史空洞）。
 */
export function beginSessionTurn(
  rootDir: string,
  sessionId: string,
  input: BeginSessionTurnInput,
): { turn: number } {
  const handle = ensureConversation(rootDir, sessionId);
  const final = latestTurnForTask(handle.data.turns, input.taskId);
  if (final !== undefined) return { turn: final.turn };

  const pending = latestPendingForTask(handle.data.pendings, input.taskId);
  if (pending !== undefined) return { turn: pending.turn };

  const usedTurns = [
    ...handle.data.turns.map((turn) => turn.turn),
    ...handle.data.pendings.map((item) => item.turn),
  ];
  const turn = Math.max(0, ...usedTurns) + 1;
  const record = SessionTurnPendingSchema.parse({
    v: 1,
    sessionId,
    turn,
    taskId: input.taskId,
    pipeline: input.pipeline,
    input: input.input,
    at: input.at ?? new Date().toISOString(),
    status: 'pending',
  });
  appendConversationEntry(handle, rootDir, SESSION_CUSTOM_TYPE_PENDING, record);
  return { turn };
}

export interface CommitSessionTurnInput {
  readonly taskId: string;
  readonly draft: SessionTurnDraft;
}

/**
 * 任务终态后提交业务轮次：
 * - 已存在该 taskId 的 final → `written:false`（续跑不重复追加/重分配）；
 * - `draft.ok` → 用 pending 的轮次/输入/时间写 `harness.turn`；
 * - `draft.summary_unavailable` → 只追加同轮 pending 状态，供下次同 taskId 重试；
 * - 没有 pending 时显式报错（不允许绕过执行前挂起直接写成功轮）。
 */
export function commitSessionTurn(
  rootDir: string,
  sessionId: string,
  input: CommitSessionTurnInput,
): { written: boolean; turn: number } {
  const handle = ensureConversation(rootDir, sessionId);
  const final = latestTurnForTask(handle.data.turns, input.taskId);
  if (final !== undefined) return { written: false, turn: final.turn };

  const pending = latestPendingForTask(handle.data.pendings, input.taskId);
  if (pending === undefined) {
    throw new Error(`缺少待提交轮次（pending）：session=${sessionId} task=${input.taskId}`);
  }
  const draft = SessionTurnDraftSchema.parse(input.draft);

  if (draft.status === 'summary_unavailable') {
    const record = SessionTurnPendingSchema.parse({
      v: 1,
      sessionId,
      turn: pending.turn,
      taskId: pending.taskId,
      pipeline: pending.pipeline,
      input: pending.input,
      at: pending.at,
      status: 'summary_unavailable',
      gaps: draft.gaps,
    });
    appendConversationEntry(handle, rootDir, SESSION_CUSTOM_TYPE_PENDING, record);
    return { written: false, turn: pending.turn };
  }

  const record = SessionTurnSchema.parse({
    v: 1,
    sessionId,
    turn: pending.turn,
    taskId: pending.taskId,
    pipeline: pending.pipeline,
    input: pending.input,
    at: pending.at,
    summary: draft.summary,
    ...(draft.facts === undefined ? {} : { facts: draft.facts }),
  });
  appendConversationEntry(handle, rootDir, SESSION_CUSTOM_TYPE_TURN, record);
  return { written: true, turn: record.turn };
}

/**
 * 兼容旧调用（测试/种子数据）：先 begin 再 commit，不绕过 pending 与 Zod。
 * 生产执行路径必须显式使用 beginSessionTurn / commitSessionTurn。
 */
export function appendSessionTurn(
  rootDir: string,
  turn: Omit<SessionTurn, 'v' | 'turn' | 'at'> & { at?: string },
): SessionTurn {
  beginSessionTurn(rootDir, turn.sessionId, {
    taskId: turn.taskId,
    pipeline: turn.pipeline,
    input: turn.input,
    ...(turn.at === undefined ? {} : { at: turn.at }),
  });
  const committed = commitSessionTurn(rootDir, turn.sessionId, {
    taskId: turn.taskId,
    draft: {
      status: 'ok',
      summary: turn.summary,
      ...(turn.facts === undefined ? {} : { facts: turn.facts }),
    },
  });
  const record = readSessionTurns(rootDir, turn.sessionId).find(
    (item) => item.taskId === turn.taskId && item.turn === committed.turn,
  );
  if (record === undefined) {
    throw new Error(`会话轮次写入后不可读：${turn.sessionId}/turn=${committed.turn}`);
  }
  return record;
}

// ---------------------------------------------------------------------------
// 单写者跨进程锁（复用 task-lock 的 fail-closed 语义）
// ---------------------------------------------------------------------------

export class SessionBusyError extends Error {
  readonly code = 'SESSION_BUSY';
  constructor(
    readonly sessionId: string,
    options?: { cause?: unknown },
  ) {
    super(`会话正忙（busy）：${sessionId} 正被另一进程处理，请稍后重试`, options);
    this.name = 'SessionBusyError';
  }
}

export interface SessionScope {
  readonly sessionId: string;
  readonly lock: TaskLockHandle;
}

export interface ResolvedSessionScope {
  readonly scope: SessionScope;
  readonly owned: boolean;
}

/**
 * 获取业务会话排他锁（默认不等待：并发请求立即 busy）：
 * 过期锁只在确认同机持有进程退出（ESRCH）时回收；存活/状态不明/跨主机/损坏一律 fail closed。
 */
export function acquireSessionLockSync(
  rootDir: string,
  sessionId: string,
  options: TaskLockOptions = {},
): SessionScope {
  const dir = sessionDirectoryOf(rootDir, sessionId);
  try {
    const lock = acquireTaskLockSync(dir, {
      ...options,
      lockFileName: SESSION_LOCK_FILE,
      timeoutMs: options.timeoutMs ?? 0,
    });
    return { sessionId, lock };
  } catch (error) {
    if (error instanceof TaskLockError && error.code === 'LOCK_TIMEOUT') {
      throw new SessionBusyError(sessionId, { cause: error });
    }
    throw error;
  }
}

/** 已有同一 sessionId 的锁上下文时直接复用（不二次加锁）；否则新建并标记 owned。 */
export function resolveSessionScopeSync(
  rootDir: string,
  sessionId: string,
  existing?: SessionScope,
): ResolvedSessionScope {
  if (existing !== undefined) {
    if (existing.sessionId !== sessionId) {
      throw new Error(`会话锁上下文不匹配：${existing.sessionId} != ${sessionId}`);
    }
    return { scope: existing, owned: false };
  }
  return { scope: acquireSessionLockSync(rootDir, sessionId), owned: true };
}

export function releaseSessionScope(resolved: ResolvedSessionScope): void {
  if (resolved.owned) resolved.scope.lock.release();
}

// ---------------------------------------------------------------------------
// 上下文渲染（不变：最近 3 轮 / ≤1200 字 / 参考声明）
// ---------------------------------------------------------------------------

/**
 * 渲染注入块：取最近 maxTurns 轮、总字符不超 maxChars（从最新往回装），
 * 末尾附一行结构化要点（供 dry-run / 确定性逻辑继承上一轮口径）。
 * 没有历史时返回 null（不注入空块）。
 */
export function renderSessionBlock(
  turns: readonly SessionTurn[],
  options: { maxTurns?: number; maxChars?: number } = {},
): string | null {
  if (turns.length === 0) return null;
  const maxTurns = options.maxTurns ?? SESSION_MAX_TURNS;
  const maxChars = options.maxChars ?? SESSION_MAX_CHARS;

  const recent = turns.slice(-maxTurns);
  const lines: string[] = [];
  let used = SESSION_BLOCK_HEADER.length;
  for (const turn of [...recent].reverse()) {
    const line = `- 第 ${turn.turn} 轮「${turn.input}」→ ${turn.summary}`;
    if (used + line.length > maxChars) break;
    lines.unshift(line);
    used += line.length;
  }
  if (lines.length === 0) return null;

  const facts = recent.at(-1)?.facts;
  const block = [SESSION_BLOCK_HEADER, ...lines];
  if (facts !== undefined && Object.keys(facts).length > 0) {
    block.push(`${SESSION_FACTS_MARKER}${JSON.stringify(facts)}`);
  }
  return block.join('\n');
}

/** 取最近一轮的要点（装配层决定是否作为"分类提示"等确定性输入）。 */
export function latestSessionFacts(turns: readonly SessionTurn[]): Record<string, string | number> {
  return turns.at(-1)?.facts ?? {};
}

/** 从 prompt 文本里取要点（dry-run 与测试用；生产路径直接用 facts 对象）。 */
export function parseSessionFacts(text: string): Record<string, string | number> {
  const index = text.lastIndexOf(SESSION_FACTS_MARKER);
  if (index === -1) return {};
  const start = text.indexOf('{', index);
  if (start === -1) return {};
  // 按括号配平截取：prompt 进 dry-run 前会被 JSON 序列化，换行已变成字面 `\n`，
  // 用"找换行"截断会把后面整段正文吞进来（实测导致继承失效）。
  let depth = 0;
  let end = -1;
  for (let cursor = start; cursor < text.length; cursor += 1) {
    const char = text[cursor];
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        end = cursor + 1;
        break;
      }
    }
  }
  if (end === -1) return {};
  try {
    const parsed = JSON.parse(text.slice(start, end)) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return {};
    const facts: Record<string, string | number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string' || typeof value === 'number') facts[key] = value;
    }
    return facts;
  } catch {
    return {};
  }
}
