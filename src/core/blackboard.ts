import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  EVENTS_FILE,
  LEDGER_FILE,
  REQUESTS_FILE,
  SESSIONS_DIR,
  STATE_FILE,
  TRACE_FILE,
  type Budget,
} from './constants.js';
import type { PipelineLayout } from './pipeline.js';
import {
  type LedgerLine,
  LedgerLineSchema,
  type NodeName,
  type PlatformEvent,
  type RequestJournalEntry,
  RequestJournalEntrySchema,
  type TaskState,
  TaskStateSchema,
  type TraceEntry,
  TraceEntrySchema,
  EventSchema,
} from './types.js';

/** 时间由一个入口注入，测试可替换（R-SIM-02：测试证明需要的注入点）。 */
export interface Clock {
  now(): number;
  /** 可注入的等待（M2-8）：测试用假时钟推进，生产用真 setTimeout，重试退避可断言。 */
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * blackboard：任务目录的落盘语义（纪律 §14 裁决 #1，自写）。
 * 职责边界：目录布局、单写者、幂等键、续跑、事件日志、账本文件的物理位置。
 * 不含任何业务判断。
 */
export class Blackboard {
  readonly taskId: string;
  readonly taskDir: string;
  private readonly clock: Clock;
  private readonly layout: PipelineLayout;

  private constructor(taskId: string, taskDir: string, clock: Clock, layout: PipelineLayout) {
    this.taskId = taskId;
    this.taskDir = taskDir;
    this.clock = clock;
    this.layout = layout;
  }

  /** 打开（或创建）任务目录，子目录按注入的流水线布局一次建齐（架构 §8.1）。 */
  static open(
    rootDir: string,
    taskId: string,
    layout: PipelineLayout,
    clock: Clock = systemClock,
  ): Blackboard {
    const taskDir = path.join(rootDir, taskId);
    fs.mkdirSync(taskDir, { recursive: true });
    for (const sub of layout.taskSubdirs) {
      fs.mkdirSync(path.join(taskDir, sub), { recursive: true });
    }
    return new Blackboard(taskId, taskDir, clock, layout);
  }

  /**
   * 单写者的唯一落点：返回该节点自己目录下的文件路径。
   * 节点拿不到别的节点目录的路径，写冲突不可能发生（架构 §8.2）。
   */
  pathFor(node: NodeName, file: string): string {
    const dir = this.layout.nodeWriteDir[node];
    if (dir === undefined) throw new Error(`节点未在流水线布局中声明写区：${node}`);
    return dir === '.' ? path.join(this.taskDir, file) : path.join(this.taskDir, dir, file);
  }

  /**
   * 同目录临时文件 + `rename` 原子替换（M7-11）：读者只会看到旧的完整版本或新的完整版本，
   * 崩溃/中断不可能留下半截业务产物。只承诺「无半截文件」，不承诺 fsync 级持久性
   * （与 state.json、M7-5 会话文件同口径）。
   */
  private writeFileAtomic(absolutePath: string, content: string): void {
    const temporary = `${absolutePath}.tmp-${process.pid}-${randomUUID()}`;
    fs.writeFileSync(temporary, content, 'utf8');
    try {
      fs.renameSync(temporary, absolutePath);
    } catch (error) {
      try {
        fs.unlinkSync(temporary);
      } catch {
        // 忽略临时文件清理异常，保留原始重命名错误
      }
      throw error;
    }
  }

  writeFile(node: NodeName, file: string, content: string): void {
    this.writeFileAtomic(this.pathFor(node, file), content);
  }

  /** checkpoint 里记录的路径形态：相对任务目录、正斜杠，跨平台一致。 */
  relativePathFor(node: NodeName, file: string): string {
    return path.relative(this.taskDir, this.pathFor(node, file)).replace(/\\/g, '/');
  }

  writeJson(node: NodeName, file: string, value: unknown): void {
    this.writeFile(node, file, `${JSON.stringify(value, null, 2)}\n`);
  }

  /** JSONL：一行一条，覆盖写（节点每轮产出一份完整批次）。 */
  writeJsonl(node: NodeName, file: string, rows: readonly unknown[]): void {
    const body = rows.map((row) => JSON.stringify(row)).join('\n');
    this.writeFile(node, file, rows.length > 0 ? `${body}\n` : '');
  }

  /**
   * 读取任意节点的产出。写是单写者，读不设限（编排层与下游节点都要读上游产物）。
   */
  readFile(node: NodeName, file: string): string | null {
    const target = this.pathFor(node, file);
    if (!fs.existsSync(target)) return null;
    return fs.readFileSync(target, 'utf8');
  }

  readJsonOf(node: NodeName, file: string): unknown {
    const raw = this.readFile(node, file);
    return raw === null ? null : (JSON.parse(raw) as unknown);
  }

  readJsonl<T>(node: NodeName, file: string): T[] {
    const raw = this.readFile(node, file);
    if (raw === null) return [];
    return raw
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as T);
  }

  private appendLine(absolutePath: string, line: unknown): void {
    fs.appendFileSync(absolutePath, `${JSON.stringify(line)}\n`, 'utf8');
  }

  private readLines(absolutePath: string): string[] {
    if (!fs.existsSync(absolutePath)) return [];
    return fs
      .readFileSync(absolutePath, 'utf8')
      .split('\n')
      .filter((line) => line.trim().length > 0);
  }

  get ledgerPath(): string {
    return path.join(this.taskDir, LEDGER_FILE);
  }

  get eventsPath(): string {
    return path.join(this.taskDir, EVENTS_FILE);
  }

  get tracePath(): string {
    return path.join(this.taskDir, TRACE_FILE);
  }

  get requestsPath(): string {
    return path.join(this.taskDir, REQUESTS_FILE);
  }

  appendLedgerLine(line: LedgerLine): void {
    this.appendLine(this.ledgerPath, LedgerLineSchema.parse(line));
  }

  readLedgerLines(): LedgerLine[] {
    return this.readLines(this.ledgerPath).map((line) => LedgerLineSchema.parse(JSON.parse(line)));
  }

  /** M7-1：追加一条请求预扣/派发/结算/释放状态记录。 */
  appendRequestJournal(entry: RequestJournalEntry): void {
    this.appendLine(this.requestsPath, RequestJournalEntrySchema.parse(entry));
  }

  /** M7-1：读取当前任务的全部请求状态日志行。 */
  readRequestJournalEntries(): RequestJournalEntry[] {
    return this.readLines(this.requestsPath).map((line) =>
      RequestJournalEntrySchema.parse(JSON.parse(line)),
    );
  }

  /** M7-1：返回并准备任务内节点级会话记录路径（`tasks/<id>/sessions/<node>/r<round>-<runId>.jsonl`）。 */
  sessionFileFor(
    node: NodeName,
    round: number,
    runId: string,
  ): { sessionDir: string; sessionFile: string } {
    if (node.length === 0 || /[/\\]/.test(node) || node.includes('..')) {
      throw new Error(`非法的节点名称：${node}`);
    }
    if (!Number.isInteger(round) || round <= 0) {
      throw new Error(`非法的轮次编号：${round}`);
    }
    if (runId.length === 0 || /[/\\]/.test(runId) || runId.includes('..')) {
      throw new Error(`非法的运行标识：${runId}`);
    }
    const sessionDir = path.join(this.taskDir, SESSIONS_DIR, node);
    fs.mkdirSync(sessionDir, { recursive: true });
    const sessionFile = path.join(sessionDir, `r${round}-${runId}.jsonl`);
    return { sessionDir, sessionFile };
  }

  /** R-OBS-01：每次状态转移必发事件；schema 带 v 版本号（R-OBS-02）。 */
  appendEvent(event: PlatformEvent): void {
    this.appendLine(this.eventsPath, EventSchema.parse(event));
  }

  readEvents(): PlatformEvent[] {
    return this.readLines(this.eventsPath).map((line) => EventSchema.parse(JSON.parse(line)));
  }

  /** M7-6：追加一条受控运行时轨迹记录至 trace.jsonl（与 events.jsonl / ledger.jsonl 物理分离）。 */
  appendTrace(entry: TraceEntry): void {
    this.appendLine(this.tracePath, TraceEntrySchema.parse(entry));
  }

  /** M7-6：读取当前任务的全部运行时轨迹记录；文件不存在时返回空数组且不创建空文件。 */
  readTraceEntries(): TraceEntry[] {
    return this.readLines(this.tracePath).map((line) => TraceEntrySchema.parse(JSON.parse(line)));
  }

  /** 续跑入口：没有 state.json 时返回 null，由编排层初始化（架构 §8.2）。 */
  loadState(): TaskState | null {
    const target = path.join(this.taskDir, STATE_FILE);
    if (!fs.existsSync(target)) return null;
    return TaskStateSchema.parse(JSON.parse(fs.readFileSync(target, 'utf8')));
  }

  initState(
    taskId: string,
    meta: { pipeline?: string; input?: string; sessionId?: string; turn?: number } = {},
  ): TaskState {
    const nowIso = new Date(this.clock.now()).toISOString();
    const state: TaskState = {
      taskId,
      state: this.layout.initialState,
      startedAt: nowIso,
      updatedAt: nowIso,
      checkpoints: {},
      ...(meta.pipeline === undefined ? {} : { pipeline: meta.pipeline }),
      ...(meta.input === undefined ? {} : { input: meta.input }),
      ...(meta.sessionId === undefined ? {} : { sessionId: meta.sessionId }),
      ...(meta.turn === undefined ? {} : { turn: meta.turn }),
    };
    this.saveState(state);
    return state;
  }

  /**
   * 落本任务生效的节点预算表（M5-1）：面板要显示「预算余量」，就必须能从任务目录
   * 读到与账本同源的上限。幂等覆盖，不改其它字段；已有 state 才可写。
   */
  saveBudgets(budgets: Readonly<Record<NodeName, Budget>>): void {
    const current = this.loadState();
    if (current === null) throw new Error('state.json 缺失：预算表必须在 initState 之后落盘');
    this.saveState({ ...current, budgets, updatedAt: new Date(this.clock.now()).toISOString() });
  }

  /** M7-1：原子持久化有效预算表与策略版本号（v2）。 */
  saveBudgetPolicy(budgets: Readonly<Record<NodeName, Budget>>, version: 2 = 2): TaskState {
    const current = this.loadState();
    if (current === null) throw new Error('state.json 缺失：预算策略必须在 initState 之后落盘');
    const next: TaskState = {
      ...current,
      budgets,
      budgetPolicyVersion: version,
      updatedAt: new Date(this.clock.now()).toISOString(),
    };
    this.saveState(next);
    return next;
  }

  saveState(state: TaskState): void {
    const target = path.join(this.taskDir, STATE_FILE);
    this.writeFileAtomic(target, `${JSON.stringify(TaskStateSchema.parse(state), null, 2)}\n`);
  }
}


