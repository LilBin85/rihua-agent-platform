import fs from 'node:fs';
import path from 'node:path';
import type { z } from 'zod';
import {
  EVENTS_FILE,
  GLOBAL_BUDGET,
  LEDGER_FILE,
  REQUESTS_FILE,
  SESSIONS_DIR,
  STATE_FILE,
  TRACE_FILE,
  type Budget,
} from './constants.js';
import { projectTaskAccounting } from './ledger.js';
import type {
  LedgerLine,
  PlatformEvent,
  RequestJournalEntry,
  TaskState,
  TraceEntry,
} from './types.js';
import {
  EventSchema,
  LedgerLineSchema,
  RequestJournalEntrySchema,
  TaskStateSchema,
  TraceEntrySchema,
} from './types.js';

/**
 * 任务产物只读读模型（M5-1/M5-5）：面板与测试共用，纯读、无业务词、无写操作。
 *
 * 为什么放 core：观测对象（state/events/ledger）本身就是 core 的落盘契约，
 * 面板按 R-LAY-09 只能 import core；读模型留在这里，面板服务只是 HTTP 外壳。
 */

export interface TaskSummary {
  taskId: string;
  pipeline: string | null;
  /** 任务输入描述（命题 / 问题）；老任务无该字段时为 null。 */
  input: string | null;
  state: string;
  round: number | null;
  degraded: boolean;
  startedAt: string;
  updatedAt: string;
  gaps: string[];
  /** M5.5-3：所属会话与轮次（单轮任务为 null），面板据此把追问串成一条。 */
  sessionId: string | null;
  turn: number | null;
}

export interface NodeUsage {
  node: string;
  tokens: number;
  costCNY: number;
  toolCalls: number;
  llmCalls: number;
  /** 输入/输出 token 拆分（旧账本行缺字段按 0 计）。 */
  inputTokens: number;
  outputTokens: number;
  /** 命中的上下文缓存 tokens。 */
  cacheRead: number;
  /**
   * 缓存命中率 = cacheRead / (inputTokens + cacheRead)；分母为 0（无数据/演示）时为 null，不冒充 0%。
   * 口径依据：pi-ai 的 Usage.input 已扣除 cacheRead（openai-completions: input = prompt - cacheRead - cacheWrite），
   * 故分母取 inputTokens + cacheRead，等价于 prompt tokens。
   */
  cacheHitRate: number | null;
  /** 该节点预算上限；旧任务没有 budget.json 形态的预算表时为 null。 */
  limit: Budget | null;
  /** M7-1 分栏：预算水位核算占用 tokens（含在途预扣与已派发失败保守占用；旧无预扣失败行计 0）。 */
  budgetTokens: number;
  /** M7-1 分栏：缺失可靠实际用量时的保守估算成本累加。 */
  estimatedCostCNY: number;
  /** M7-1 分栏：按保守预算估算结算或在途派发中的调用次数。 */
  usageEstimatedCalls: number;
  /** M7-1 分栏：是否发生过实际耗用 token 超过预扣 budgetTokens。 */
  overrun: boolean;
}

/** 缓存命中率：无数据返回 null，调用方据此显示「无数据」，禁止把 0 当结论（R-ERR-03）。 */
export function hitRateOf(inputTokens: number, cacheRead: number): number | null {
  const promptTokens = inputTokens + cacheRead;
  return promptTokens > 0 ? cacheRead / promptTokens : null;
}

export interface ArtifactRef {
  path: string;
  exists: boolean;
  sizeBytes: number;
}

export interface NodeView {
  node: string;
  round: number;
  status: string;
  outputPath: string;
  usage: { tokens: number; toolCalls: number; costCNY: number; wallclockMs: number };
  verdict?: string;
}

export interface NodeSessionMeta {
  node: string;
  fileName: string;
  round: number | null;
  runId: string | null;
  piSessionId: string | null;
  version: number | null;
  entryCount: number;
  messageCount: number;
  compactionCount: number;
  malformedLines: number;
  sizeBytes: number;
  startedAt: string | null;
  updatedAt: string;
}

export interface TaskSnapshot {
  taskId: string;
  pipeline: string | null;
  input: string | null;
  state: string;
  round: number | null;
  degraded: boolean;
  startedAt: string;
  updatedAt: string;
  gaps: string[];
  events: PlatformEvent[];
  /** events/ledger 中无法解析的行数（写入中途读取、历史格式漂移都靠它可见，不静默）。 */
  skippedLines: number;
  /** M7-6：Pi 运行时轨迹（allowlist 受控元数据；老任务无 trace.jsonl 时为空数组）。 */
  trace: TraceEntry[];
  /** M7-6：trace.jsonl 中无法解析的行数，与 events/ledger 坏行计数独立统计。 */
  traceSkippedLines: number;
  globalBudget: Budget;
  usage: NodeUsage[];
  globalUsage: {
    tokens: number;
    costCNY: number;
    toolCalls: number;
    llmCalls: number;
    inputTokens: number;
    outputTokens: number;
    cacheRead: number;
    cacheHitRate: number | null;
    budgetTokens: number;
    estimatedCostCNY: number;
    usageEstimatedCalls: number;
    overrun: boolean;
  };
  nodes: NodeView[];
  artifacts: ArtifactRef[];
}

/** 产物预览上限：再大就不是"观测"，而是把面板当文件下载器（超出明确报错）。 */
export const INSPECT_MAX_ARTIFACT_BYTES = 512 * 1024;

/** 任务根下的保留目录：不是任务，不参与列表与统计（M5.5-3 加入 `_sessions`）。 */
export const RESERVED_DIRS: ReadonlySet<string> = new Set(['_memory', '_sessions']);

export class ArtifactPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArtifactPathError';
  }
}

function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** 读取 JSONL：坏行跳过并计数，绝不因为一行半截数据让整页 500。 */
function readJsonLines<T>(file: string, schema: z.ZodType<T>): { rows: T[]; skipped: number } {
  if (!fs.existsSync(file)) return { rows: [], skipped: 0 };
  const rows: T[] = [];
  let skipped = 0;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = schema.safeParse(JSON.parse(line));
      if (parsed.success && parsed.data !== undefined) rows.push(parsed.data);
      else skipped += 1;
    } catch {
      skipped += 1;
    }
  }
  return { rows, skipped };
}

function readState(taskDir: string): TaskState | null {
  const file = path.join(taskDir, STATE_FILE);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = TaskStateSchema.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function summarize(task: TaskState): TaskSummary {
  return {
    taskId: task.taskId,
    pipeline: task.pipeline ?? null,
    input: task.input ?? null,
    state: task.state,
    round: task.round ?? null,
    degraded: task.degraded ?? false,
    startedAt: task.startedAt,
    updatedAt: task.updatedAt,
    gaps: task.gaps ?? [],
    sessionId: task.sessionId ?? null,
    turn: task.turn ?? null,
  };
}

/** 任务列表：只列有可解析 state.json 的目录（保留目录 `_memory` / `_sessions` 自然跳过）。 */
export function listTasks(rootDir: string): TaskSummary[] {
  if (!isDirectory(rootDir)) return [];
  const tasks: TaskSummary[] = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || RESERVED_DIRS.has(entry.name)) continue;
    const task = readState(path.join(rootDir, entry.name));
    if (task !== null) tasks.push(summarize(task));
  }
  return tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function aggregateUsage(
  ledger: readonly LedgerLine[],
  journal: readonly RequestJournalEntry[],
  budgets: Record<string, Budget> | undefined,
): {
  usage: NodeUsage[];
  globalUsage: TaskSnapshot['globalUsage'];
  journalMalformed: number;
} {
  let projection;
  let journalMalformed = 0;
  try {
    projection = projectTaskAccounting(ledger, journal);
  } catch {
    projection = projectTaskAccounting(ledger, []);
    journalMalformed = 1;
  }

  const perNode = new Map<string, NodeUsage>();
  const blankNode = (node: string, limit: Budget | null): NodeUsage => ({
    node,
    tokens: 0,
    costCNY: 0,
    toolCalls: 0,
    llmCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheRead: 0,
    cacheHitRate: null,
    limit,
    budgetTokens: 0,
    estimatedCostCNY: 0,
    usageEstimatedCalls: 0,
    overrun: false,
  });

  for (const [node, acc] of projection.perNode.entries()) {
    perNode.set(node, {
      node,
      tokens: acc.tokens,
      costCNY: acc.costCNY,
      toolCalls: acc.toolCalls,
      llmCalls: acc.llmCalls,
      inputTokens: acc.inputTokens,
      outputTokens: acc.outputTokens,
      cacheRead: acc.cacheRead,
      cacheHitRate: hitRateOf(acc.inputTokens, acc.cacheRead),
      limit: budgets?.[node] ?? null,
      budgetTokens: acc.budgetTokens,
      estimatedCostCNY: acc.estimatedCostCNY,
      usageEstimatedCalls: acc.usageEstimatedCalls,
      overrun: acc.overrun,
    });
  }

  for (const [node, limit] of Object.entries(budgets ?? {})) {
    if (!perNode.has(node)) perNode.set(node, blankNode(node, limit));
  }

  const g = projection.global;
  const globalUsage: TaskSnapshot['globalUsage'] = {
    tokens: g.tokens,
    costCNY: g.costCNY,
    toolCalls: g.toolCalls,
    llmCalls: g.llmCalls,
    inputTokens: g.inputTokens,
    outputTokens: g.outputTokens,
    cacheRead: g.cacheRead,
    cacheHitRate: hitRateOf(g.inputTokens, g.cacheRead),
    budgetTokens: g.budgetTokens,
    estimatedCostCNY: g.estimatedCostCNY,
    usageEstimatedCalls: g.usageEstimatedCalls,
    overrun: g.overrun,
  };

  return { usage: [...perNode.values()], globalUsage, journalMalformed };
}

function artifactRefs(taskDir: string, task: TaskState): ArtifactRef[] {
  return Object.values(task.checkpoints).map((checkpoint) => {
    const target = path.join(taskDir, checkpoint.outputPath);
    const exists = fs.existsSync(target);
    return {
      path: checkpoint.outputPath,
      exists,
      sizeBytes: exists ? fs.statSync(target).size : 0,
    };
  });
}

/** 任务快照：面板一次拿到渲染所需的全部只读事实（事件、账本聚合、checkpoint、产物）。 */
export function readTaskSnapshot(rootDir: string, taskId: string): TaskSnapshot | null {
  const taskDir = resolveTaskDirectory(rootDir, taskId);
  if (taskDir === null) return null;
  const task = readState(taskDir);
  if (task === null) return null;

  const events = readJsonLines<PlatformEvent>(path.join(taskDir, EVENTS_FILE), EventSchema);
  const ledger = readJsonLines<LedgerLine>(path.join(taskDir, LEDGER_FILE), LedgerLineSchema);
  const requests = readJsonLines<RequestJournalEntry>(
    path.join(taskDir, REQUESTS_FILE),
    RequestJournalEntrySchema,
  );
  const trace = readJsonLines<TraceEntry>(path.join(taskDir, TRACE_FILE), TraceEntrySchema);
  const budgets = task.budgets;
  const { usage, globalUsage, journalMalformed } = aggregateUsage(
    ledger.rows,
    requests.rows,
    budgets,
  );

  return {
    ...summarize(task),
    events: events.rows,
    skippedLines: events.skipped + ledger.skipped + requests.skipped + journalMalformed,
    trace: trace.rows,
    traceSkippedLines: trace.skipped,
    globalBudget: GLOBAL_BUDGET,
    usage,
    globalUsage,
    nodes: Object.values(task.checkpoints).map((checkpoint) => ({
      node: checkpoint.node,
      round: checkpoint.round,
      status: checkpoint.status,
      outputPath: checkpoint.outputPath,
      usage: checkpoint.usage,
      ...(checkpoint.verdict === undefined ? {} : { verdict: checkpoint.verdict }),
    })),
    artifacts: artifactRefs(taskDir, task),
  };
}

/**
 * 读取任务目录内的产物。路径必须落在任务目录内（本地单用户也拒绝 `..`：
 * 面板是 HTTP 面，路径参数就是真实的外部输入，R-SIM-01 三问全部成立）。
 *
 * M7-5：任务内节点 transcript（`sessions/**`，原文上下文）不作为产物预览；
 * 与业务会话存储（`_sessions/**`）无关，其它产物读取不受影响。
 */
export function readArtifact(
  rootDir: string,
  taskId: string,
  relativePath: string,
): { content: string; sizeBytes: number } {
  const normalized = path.posix.normalize(relativePath.replace(/\\/g, '/'));
  if (normalized.split('/')[0] === 'sessions') {
    throw new ArtifactPathError(`原始 transcript 不提供预览：${relativePath}`);
  }
  const taskDir = resolveTaskDirectory(rootDir, taskId);
  if (taskDir === null) {
    throw new ArtifactPathError(`任务不存在：${taskId}`);
  }
  const target = path.resolve(taskDir, relativePath);
  if (!target.startsWith(taskDir + path.sep)) {
    throw new ArtifactPathError(`产物路径必须位于任务目录内：${relativePath}`);
  }
  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    throw new ArtifactPathError(`产物不存在：${relativePath}`);
  }
  // 符号链接指向目录外时，字面路径仍在任务目录内：按真实路径再校验一次（与 readTaskSessions 同口径）。
  const realTaskDir = fs.realpathSync(taskDir);
  const realTarget = fs.realpathSync(target);
  if (!realTarget.startsWith(realTaskDir + path.sep)) {
    throw new ArtifactPathError(`产物路径必须位于任务目录内：${relativePath}`);
  }
  const sizeBytes = fs.statSync(target).size;
  if (sizeBytes > INSPECT_MAX_ARTIFACT_BYTES) {
    throw new ArtifactPathError(
      `产物过大（${sizeBytes} 字节 > 上限 ${INSPECT_MAX_ARTIFACT_BYTES}）：${relativePath}`,
    );
  }
  return { content: fs.readFileSync(target, 'utf8'), sizeBytes };
}

const SESSION_FILE_PATTERN = /^r(\d+)-(.+)\.jsonl$/;

function lstatOrNull(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function summarizeSessionFile(
  node: string,
  fileName: string,
  filePath: string,
  stat: fs.Stats,
): NodeSessionMeta {
  const matched = SESSION_FILE_PATTERN.exec(fileName);
  const round = matched?.[1] !== undefined ? Number(matched[1]) : null;
  const runId = matched?.[2] ?? null;

  let piSessionId: string | null = null;
  let version: number | null = null;
  let startedAt: string | null = null;
  let lastTimestamp: string | null = null;
  let entryCount = 0;
  let messageCount = 0;
  let compactionCount = 0;
  let malformedLines = 0;
  let seenValidLine = false;

  for (const line of fs.readFileSync(filePath, 'utf8').split('\n')) {
    if (line.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      malformedLines += 1;
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      malformedLines += 1;
      continue;
    }
    const record = parsed as Record<string, unknown>;
    const type = typeof record.type === 'string' ? record.type : null;
    if (type === null) {
      malformedLines += 1;
      continue;
    }
    if (!seenValidLine && type === 'session') {
      seenValidLine = true;
      if (typeof record.id === 'string' && record.id.length > 0) piSessionId = record.id;
      if (typeof record.version === 'number' && Number.isInteger(record.version)) {
        version = record.version;
      }
      if (typeof record.timestamp === 'string' && record.timestamp.length > 0) {
        startedAt = record.timestamp;
      }
      continue;
    }
    seenValidLine = true;
    entryCount += 1;
    if (type === 'message') messageCount += 1;
    if (type === 'compaction') compactionCount += 1;
    if (typeof record.timestamp === 'string' && record.timestamp.length > 0) {
      lastTimestamp = record.timestamp;
    }
  }

  return {
    node,
    fileName,
    round,
    runId,
    piSessionId,
    version,
    entryCount,
    messageCount,
    compactionCount,
    malformedLines,
    sizeBytes: stat.size,
    startedAt,
    updatedAt: lastTimestamp ?? startedAt ?? stat.mtime.toISOString(),
  };
}

/**
 * 按 taskId 定位任务目录的唯一守卫（fail-closed）：拒绝空串、保留目录、路径分隔符、`..`
 * 与符号链接，并要求解析结果正好是 rootDir 的下一层。
 *
 * 为什么必须有：面板的 taskId 来自 URL，而路由正则 `[^/]+` 会收下解码后的 `..\`
 * （`/api/tasks/..%5C/artifact` → `path.resolve(rootDir, '..\\')` = 仓库根）。
 */
export function resolveTaskDirectory(rootDir: string, taskId: string): string | null {
  if (
    taskId.length === 0 ||
    RESERVED_DIRS.has(taskId) ||
    /[/\\]/.test(taskId) ||
    taskId.includes('..')
  ) {
    return null;
  }
  const root = path.resolve(rootDir);
  const taskDir = path.resolve(root, taskId);
  if (path.dirname(taskDir) !== root) return null;
  const taskStat = lstatOrNull(taskDir);
  if (taskStat === null || taskStat.isSymbolicLink() || !taskStat.isDirectory()) return null;
  return taskDir;
}

/**
 * M7-6：读取任务内节点会话文件（`tasks/<id>/sessions/<node>/*.jsonl`）的安全元数据。
 *
 * 仅做逐行 JSON 统计，绝不调用 SessionManager.open，绝不返回消息正文、摘要正文或宿主绝对路径；
 * 拒绝越界 taskId 与符号链接（fail-closed）；任务不存在或无有效 state.json 时返回 null。
 */
export function readTaskSessions(rootDir: string, taskId: string): NodeSessionMeta[] | null {
  const taskDir = resolveTaskDirectory(rootDir, taskId);
  if (taskDir === null) return null;
  if (readState(taskDir) === null) return null;

  const sessionsRoot = path.join(taskDir, SESSIONS_DIR);
  const sessionsStat = lstatOrNull(sessionsRoot);
  if (sessionsStat === null || sessionsStat.isSymbolicLink() || !sessionsStat.isDirectory()) {
    return [];
  }

  const results: NodeSessionMeta[] = [];
  for (const nodeEntry of fs.readdirSync(sessionsRoot)) {
    if (nodeEntry.includes('..') || /[/\\]/.test(nodeEntry)) continue;
    const nodeDir = path.join(sessionsRoot, nodeEntry);
    const nodeStat = lstatOrNull(nodeDir);
    if (nodeStat === null || nodeStat.isSymbolicLink() || !nodeStat.isDirectory()) continue;

    for (const fileName of fs.readdirSync(nodeDir)) {
      if (!fileName.endsWith('.jsonl') || fileName.includes('..') || /[/\\]/.test(fileName)) {
        continue;
      }
      const filePath = path.join(nodeDir, fileName);
      const fileStat = lstatOrNull(filePath);
      if (fileStat === null || fileStat.isSymbolicLink() || !fileStat.isFile()) continue;
      results.push(summarizeSessionFile(nodeEntry, fileName, filePath, fileStat));
    }
  }

  return results.sort(
    (left, right) =>
      right.updatedAt.localeCompare(left.updatedAt) ||
      left.node.localeCompare(right.node) ||
      left.fileName.localeCompare(right.fileName),
  );
}
