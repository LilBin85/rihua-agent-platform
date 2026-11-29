import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Blackboard, Clock } from './blackboard.js';
import type { BudgetUsage } from './budget-guard.js';
import { GLOBAL_BUDGET, MIN_OUTPUT_TOKENS, type Budget } from './constants.js';
import {
  detectProcessLiveness,
  withTaskLock,
  withTaskLockSync,
  type ProcessLiveness,
  type TaskLockOptions,
} from './harness/task-lock.js';
import type {
  LedgerLine,
  NodeName,
  RequestJournalEntry,
  Usage,
} from './types.js';

/** 预算耗尽。上层据此决定降级或终止（M2 接降级阶梯，M1 直接 FAILED）。 */
export class BudgetExceededError extends Error {
  constructor(
    readonly node: NodeName,
    readonly dimension: keyof Budget,
    readonly limit: number,
  ) {
    super(`budget exceeded: node=${node} dimension=${dimension} limit=${limit}`);
    this.name = 'BudgetExceededError';
  }
}

/** 请求预扣日志状态流转违例（如尝试将已进入 dispatching 的请求转为 released）。 */
export class RequestJournalTransitionError extends Error {
  constructor(
    readonly attemptId: string,
    message: string,
  ) {
    super(message);
    this.name = 'RequestJournalTransitionError';
  }
}

export type CallType = 'llm' | 'tool';

export interface ReservationInput {
  node: NodeName;
  type: CallType;
  name: string;
  tokens: number;
  costCNY: number;
  /**
   * 真实调用开始时刻（毫秒）。调用方在**发起调用前**预扣时传入，
   * 这样 commit 记的 latencyMs 才是这次调用的真实耗时；
   * 缺省则退化为预扣时刻。
   */
  startedMs?: number;
}

/** 预扣凭据：reserve 返回，commit 或 rollback 必须二选一（R-BUD-03）。 */
export interface Reservation extends ReservationInput {
  startedMs: number;
}

export interface NodeAccounting {
  node: NodeName;
  /** 已知实际耗用 token（未知用量的失败行保持 0，不混入保守估算值）。 */
  tokens: number;
  /** 已知实际人民币成本（与估算成本分栏）。 */
  costCNY: number;
  inputTokens: number;
  outputTokens: number;
  cacheRead: number;
  /** 已落账或已进入 dispatching 的工具调用次数。 */
  toolCalls: number;
  /** 已落账或已进入 dispatching 的模型调用次数。 */
  llmCalls: number;
  totalLatencyMs: number;
  /** 预算水位核算使用的 token 占用量（含在途预扣与已派发失败保守占用；旧无预扣失败行计 0）。 */
  budgetTokens: number;
  /** 预算水位核算使用的工具调用数（旧无预扣失败行计 0）。 */
  budgetToolCalls: number;
  /** 预算水位核算使用的模型调用数（含在途预扣与新格式失败占用；旧无预扣失败行计 0）。 */
  budgetLlmCalls: number;
  /** 缺失可靠实际用量时的保守估算成本累加。 */
  estimatedCostCNY: number;
  /** 以保守预算估算结算或仍在途派发中的调用次数。 */
  usageEstimatedCalls: number;
  /** 是否发生过实际耗用 token 超过预扣 budgetTokens。 */
  overrun: boolean;
  /** 在途未落盘账本的预扣 token。 */
  inFlightBudgetTokens: number;
  /** 在途未落盘账本的模型调用数。 */
  inFlightLlmCalls: number;
}

export type GlobalAccounting = Omit<NodeAccounting, 'node'>;

export interface TaskAccountingProjection {
  readonly perNode: ReadonlyMap<NodeName, NodeAccounting>;
  readonly global: GlobalAccounting;
}

export interface RequestRecoverySummary {
  readonly releasedAttemptIds: string[];
  readonly recoveredFailedAttemptIds: string[];
  readonly completedSettledAttemptIds: string[];
}

export interface ReserveAttemptInput {
  taskId?: string;
  node: NodeName;
  runId: string;
  requestId: string;
  attemptId: string;
  modelId: string;
  estimatedInputTokens: number;
  requestedMaxOutputTokens?: number;
  modelMaxOutputTokens: number;
  minOutputTokens?: number;
  estimateCostCNY?: (inputTokens: number, maxOutputTokens: number) => number;
  estimatedCostCNY?: number;
  deadlineMs?: number;
}

interface AttemptIdentity {
  readonly taskId: string;
  readonly node: NodeName;
  readonly runId: string;
  readonly requestId: string;
  readonly attemptId: string;
  readonly reservedAtMs: number;
}

export interface ModelAttemptReservation extends AttemptIdentity {
  readonly kind?: 'llm';
  readonly modelId: string;
  readonly estimatedInputTokens: number;
  readonly maxOutputTokens: number;
  readonly budgetTokens: number;
  readonly estimatedCostCNY: number;
}

export type AttemptReservation = ModelAttemptReservation | (AttemptIdentity & { readonly kind: 'tool' });

export interface AttemptActualUsage {
  tokens: number;
  costCNY: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheRead?: number;
}

export interface AttemptSettlementInput {
  status: 'ok' | 'failed';
  name?: string;
  actualUsage?: AttemptActualUsage;
  tokens?: number;
  costCNY?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheRead?: number;
  usageEstimated?: boolean;
  latencyMs?: number;
  /** 测试专用注入点：在短锁 3a 写入账本释放锁后、短锁 3b 写入 settled 标记前触发模拟中断。 */
  afterLedgerAppend?: () => void | Promise<void>;
}

type ReservedJournalEntry = Extract<RequestJournalEntry, { state: 'reserved' }>;

interface AttemptJournalRecord {
  reserved: ReservedJournalEntry;
  hasDispatching: boolean;
  settledStatus?: 'ok' | 'failed';
  releasedReason?: string;
}

const emptyGlobalAccounting = (): GlobalAccounting => ({
  tokens: 0,
  costCNY: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheRead: 0,
  toolCalls: 0,
  llmCalls: 0,
  totalLatencyMs: 0,
  budgetTokens: 0,
  budgetToolCalls: 0,
  budgetLlmCalls: 0,
  estimatedCostCNY: 0,
  usageEstimatedCalls: 0,
  overrun: false,
  inFlightBudgetTokens: 0,
  inFlightLlmCalls: 0,
});

const emptyNodeAccounting = (node: NodeName): NodeAccounting => ({
  node,
  ...emptyGlobalAccounting(),
});

const COUNTED_DIMENSIONS = ['tokens', 'toolCalls', 'llmCalls'] as const;

/**
 * 解析并严格校验 requests.jsonl 的四态转换约束：
 * 每个 attemptId 只允许 `reserved -> dispatching -> settled` 或 `reserved -> released`。
 * 任何试图将 `dispatching` 转为 `released` 或缺少前置状态的序列均抛 `RequestJournalTransitionError`。
 */
export function buildAttemptJournalMap(
  entries: readonly RequestJournalEntry[],
): Map<string, AttemptJournalRecord> {
  const records = new Map<string, AttemptJournalRecord>();

  for (const entry of entries) {
    const current = records.get(entry.attemptId);
    if (entry.state === 'reserved') {
      if (current !== undefined) {
        throw new RequestJournalTransitionError(
          entry.attemptId,
          `重复的预扣记录（attemptId=${entry.attemptId}）`,
        );
      }
      records.set(entry.attemptId, { reserved: entry, hasDispatching: false });
      continue;
    }

    if (current === undefined) {
      throw new RequestJournalTransitionError(
        entry.attemptId,
        `请求状态日志缺少前置 reserved 记录（attemptId=${entry.attemptId}, state=${entry.state}）`,
      );
    }

    if (entry.state === 'dispatching') {
      if (current.releasedReason !== undefined) {
        throw new RequestJournalTransitionError(
          entry.attemptId,
          `已释放的请求不得再转入 dispatching（attemptId=${entry.attemptId}）`,
        );
      }
      if (current.settledStatus !== undefined) {
        throw new RequestJournalTransitionError(
          entry.attemptId,
          `已结算的请求不得再转入 dispatching（attemptId=${entry.attemptId}）`,
        );
      }
      if (current.hasDispatching) {
        throw new RequestJournalTransitionError(
          entry.attemptId,
          `重复的 dispatching 标记（attemptId=${entry.attemptId}）`,
        );
      }
      current.hasDispatching = true;
      continue;
    }

    if (entry.state === 'released') {
      if (current.hasDispatching) {
        throw new RequestJournalTransitionError(
          entry.attemptId,
          `禁止将已进入 dispatching 的请求转为 released（attemptId=${entry.attemptId}）`,
        );
      }
      if (current.settledStatus !== undefined) {
        throw new RequestJournalTransitionError(
          entry.attemptId,
          `已结算的请求不得转为 released（attemptId=${entry.attemptId}）`,
        );
      }
      if (current.releasedReason === undefined) {
        current.releasedReason = entry.reason;
      }
      continue;
    }

    // entry.state === 'settled'
    if (current.releasedReason !== undefined) {
      throw new RequestJournalTransitionError(
        entry.attemptId,
        `已释放的请求不得转为 settled（attemptId=${entry.attemptId}）`,
      );
    }
    if (!current.hasDispatching) {
      throw new RequestJournalTransitionError(
        entry.attemptId,
        `未经过 dispatching 的请求不得直接转为 settled（attemptId=${entry.attemptId}）`,
      );
    }
    if (current.settledStatus !== undefined && current.settledStatus !== entry.ledgerStatus) {
      throw new RequestJournalTransitionError(
        entry.attemptId,
        `settled 状态冲突（attemptId=${entry.attemptId}）`,
      );
    }
    current.settledStatus = entry.ledgerStatus;
  }

  return records;
}

/**
 * 在途预扣能否安全回收（M7-12）：只有「同机 + 进程确证已退出」才算崩溃残留。
 *
 * 跨机、进程存活、owner 字段缺失（M7-12 之前的历史记录）一律不回收——
 * 少算一笔额度会在界面上看得见，误杀在途调用则会让原调用 settle 抛错、任务直接失败。
 */
function isRecoverableReservation(
  reserved: ReservedJournalEntry,
  hostname: string,
  isProcessAlive: (pid: number) => ProcessLiveness,
): boolean {
  const { ownerPid, ownerHostname } = reserved;
  if (ownerPid === undefined || ownerHostname === undefined) return false;
  if (ownerHostname !== hostname) return false;
  return isProcessAlive(ownerPid) === 'dead';
}

/**
 * 写侧幂等崩溃恢复（M7-1 §8.3.4）：
 * - 崩溃点 A（仅 reserved，无 dispatching 且无账本行）：补写 `released` 释放预扣；
 * - 崩溃点 B（已 dispatching，无同 attemptId 账本行）：按保守预扣补写 `status='failed', usageEstimated=true` 账本行后再补 `settled`；
 * - 崩溃点 C（账本已有同 attemptId 行但缺 `settled`）：仅补写 `settled`，绝不双写账本。
 */
export function recoverRequestJournal(
  blackboard: Blackboard,
  clock: Clock,
  { hostname = os.hostname(), isProcessAlive = detectProcessLiveness }: TaskLockOptions = {},
): RequestRecoverySummary {
  const releasedAttemptIds: string[] = [];
  const recoveredFailedAttemptIds: string[] = [];
  const completedSettledAttemptIds: string[] = [];

  if (!fs.existsSync(blackboard.requestsPath)) {
    return { releasedAttemptIds, recoveredFailedAttemptIds, completedSettledAttemptIds };
  }

  const journalEntries = blackboard.readRequestJournalEntries();
  if (journalEntries.length === 0) {
    return { releasedAttemptIds, recoveredFailedAttemptIds, completedSettledAttemptIds };
  }

  const records = buildAttemptJournalMap(journalEntries);
  const ledgerLines = blackboard.readLedgerLines();
  const ledgerByAttemptId = new Map<string, LedgerLine>();
  for (const line of ledgerLines) {
    if (line.attemptId !== undefined) {
      ledgerByAttemptId.set(line.attemptId, line);
    }
  }

  for (const [attemptId, record] of records.entries()) {
    const existingLine = ledgerByAttemptId.get(attemptId);
    const { reserved } = record;
    if (
      record.releasedReason === undefined &&
      record.settledStatus === undefined &&
      !isRecoverableReservation(reserved, hostname, isProcessAlive)
    ) {
      continue;
    }
    const base = {
      v: 1 as const,
      ts: new Date(clock.now()).toISOString(),
      taskId: reserved.taskId,
      node: reserved.node,
      runId: reserved.runId,
      requestId: reserved.requestId,
      attemptId: reserved.attemptId,
    };

    // 已派发工具仅确认占用额度，不估算模型用量。
    const failedLine: LedgerLine = {
      ts: base.ts,
      node: reserved.node,
      type: reserved.kind === 'tool' ? 'tool' : 'llm',
      name: reserved.kind === 'tool' ? reserved.name : `${reserved.node}.recovered`,
      tokens: 0,
      costCNY: 0,
      latencyMs: 0,
      status: 'failed',
      attemptId,
      ...(reserved.kind === 'tool' ? { toolDispatch: 'unknown' } : {
        budgetTokens: reserved.budgetTokens,
        usageEstimated: true,
        estimatedCostCNY: reserved.estimatedCostCNY,
      }),
    };

    if (record.releasedReason !== undefined) {
      if (existingLine !== undefined) {
        throw new RequestJournalTransitionError(
          attemptId,
          `状态不一致：attemptId=${attemptId} 已标记 released 但账本中存在结算行`,
        );
      }
      continue;
    }

    if (record.settledStatus !== undefined) {
      if (existingLine === undefined) {
        // 极端中断兜底：已有 settled 但缺失账本行时按保守预扣补齐一条
        blackboard.appendLedgerLine(failedLine);
        recoveredFailedAttemptIds.push(attemptId);
      }
      continue;
    }

    // 崩溃点 C：账本行已写入，仅缺 settled 标记 -> 只补写 settled，绝不重复写账本
    if (existingLine !== undefined) {
      if (!record.hasDispatching) {
        blackboard.appendRequestJournal({ ...base, state: 'dispatching' });
      }
      blackboard.appendRequestJournal({
        ...base,
        state: 'settled',
        ledgerStatus: existingLine.status,
      });
      completedSettledAttemptIds.push(attemptId);
      continue;
    }

    // 崩溃点 A：仅 reserved 未进入 dispatching -> 安全释放预扣
    if (!record.hasDispatching) {
      blackboard.appendRequestJournal({
        ...base,
        state: 'released',
        reason: 'recovered: interrupted before dispatching',
      });
      releasedAttemptIds.push(attemptId);
      continue;
    }

    // 崩溃点 B：已进入 dispatching 但无账本行 -> 无法证明远端未执行，按保守预扣结算后置 settled
    blackboard.appendLedgerLine(failedLine);
    blackboard.appendRequestJournal({
      ...base,
      state: 'settled',
      ledgerStatus: 'failed',
    });
    recoveredFailedAttemptIds.push(attemptId);
  }

  return { releasedAttemptIds, recoveredFailedAttemptIds, completedSettledAttemptIds };
}

/**
 * 单一纯函数账本与在途预扣投影（M7-1 §8.3.4）：
 * 供 `Ledger`（准入核算）、`core/inspect.ts`（快照观测）、`src/usage.ts`（用量统计）共用，无任何磁盘写操作。
 *
 * - 实际用量分栏（tokens / costCNY / inputTokens / outputTokens / cacheRead）仅累加已知真实值；
 * - 历史无 `budgetTokens` 账本行：`status='ok'` 计入预算占用，`status='failed'` 预算占用计 0（兼容旧回滚断言）；
 * - 新格式带 `budgetTokens` 账本行：`status='ok'` 且非估算按真实 `tokens` 计入（超预扣置 `overrun=true`），
 *   `status='failed'` 或 `usageEstimated=true` 按 `Math.max(tokens, budgetTokens)` 计入预算占用并累加 `estimatedCostCNY`；
 * - 未落盘账本且未释放的在途 journal：按 `attemptId` 去重计入在途预算占用，防双计与并发超卖。
 */
export function projectTaskAccounting(
  ledgerLines: readonly LedgerLine[],
  journalEntries: readonly RequestJournalEntry[] = [],
): TaskAccountingProjection {
  const perNode = new Map<NodeName, NodeAccounting>();
  const global = emptyGlobalAccounting();
  const settledAttemptIds = new Set<string>();

  const ensureNode = (node: NodeName): NodeAccounting => {
    const existing = perNode.get(node);
    if (existing !== undefined) return existing;
    const created = emptyNodeAccounting(node);
    perNode.set(node, created);
    return created;
  };

  const records = journalEntries.length > 0 ? buildAttemptJournalMap(journalEntries) : new Map<string, AttemptJournalRecord>();

  for (const line of ledgerLines) {
    if (line.attemptId !== undefined) {
      settledAttemptIds.add(line.attemptId);
    }
    const target = ensureNode(line.node);
    const inputTokens = line.inputTokens ?? 0;
    const outputTokens = line.outputTokens ?? 0;
    const cacheRead = line.cacheRead ?? 0;
    const isTool = line.type === 'tool';

    // 1. 已知实际分栏（Actuals）
    target.tokens += line.tokens;
    target.costCNY += line.costCNY;
    target.inputTokens += inputTokens;
    target.outputTokens += outputTokens;
    target.cacheRead += cacheRead;
    target.totalLatencyMs += line.latencyMs;
    if (isTool) target.toolCalls += 1;
    else target.llmCalls += 1;

    global.tokens += line.tokens;
    global.costCNY += line.costCNY;
    global.inputTokens += inputTokens;
    global.outputTokens += outputTokens;
    global.cacheRead += cacheRead;
    global.totalLatencyMs += line.latencyMs;
    if (isTool) global.toolCalls += 1;
    else global.llmCalls += 1;

    // 2. 预算占用与估算分栏（Budget & Estimates）
    if (isTool && line.toolDispatch !== undefined) {
      target.budgetToolCalls += 1;
      global.budgetToolCalls += 1;
      continue;
    }
    if (line.budgetTokens === undefined) {
      // 历史无 budgetTokens 行：仅 status === 'ok' 计预算占用，failed 计 0
      if (line.status === 'ok') {
        target.budgetTokens += line.tokens;
        global.budgetTokens += line.tokens;
        if (isTool) {
          target.budgetToolCalls += 1;
          global.budgetToolCalls += 1;
        } else {
          target.budgetLlmCalls += 1;
          global.budgetLlmCalls += 1;
        }
      }
      continue;
    }

    // M7-1 新格式行（已进入 dispatching）
    if (isTool) {
      target.budgetToolCalls += 1;
      global.budgetToolCalls += 1;
    } else {
      target.budgetLlmCalls += 1;
      global.budgetLlmCalls += 1;
    }

    const isEstimated = line.usageEstimated === true;
    const isOverrun = line.overrun === true || line.tokens > line.budgetTokens;
    if (isOverrun) {
      target.overrun = true;
      global.overrun = true;
    }

    if (line.status === 'ok' && !isEstimated) {
      target.budgetTokens += line.tokens;
      global.budgetTokens += line.tokens;
    } else {
      const occupiedTokens = Math.max(line.tokens, line.budgetTokens);
      target.budgetTokens += occupiedTokens;
      global.budgetTokens += occupiedTokens;
      const estCost = line.estimatedCostCNY ?? 0;
      target.estimatedCostCNY += estCost;
      global.estimatedCostCNY += estCost;
      if (isEstimated) {
        target.usageEstimatedCalls += 1;
        global.usageEstimatedCalls += 1;
      }
    }
  }

  // 3. 在途未落账请求（尚未出现在 ledgerLines 中且未 released）
  for (const [attemptId, record] of records.entries()) {
    if (settledAttemptIds.has(attemptId)) continue;
    if (record.releasedReason !== undefined) continue;

    const { reserved } = record;
    const target = ensureNode(reserved.node);
    if (reserved.kind === 'tool') {
      target.budgetToolCalls += 1;
      global.budgetToolCalls += 1;
      if (record.hasDispatching) {
        target.toolCalls += 1;
        global.toolCalls += 1;
      }
      continue;
    }

    target.budgetTokens += reserved.budgetTokens;
    target.budgetLlmCalls += 1;
    target.inFlightBudgetTokens += reserved.budgetTokens;
    target.inFlightLlmCalls += 1;

    global.budgetTokens += reserved.budgetTokens;
    global.budgetLlmCalls += 1;
    global.inFlightBudgetTokens += reserved.budgetTokens;
    global.inFlightLlmCalls += 1;

    if (record.hasDispatching) {
      // 已进入 dispatching 但尚无结算账本行：计入已派发调用数与未确认估算成本
      target.llmCalls += 1;
      target.estimatedCostCNY += reserved.estimatedCostCNY;
      target.usageEstimatedCalls += 1;

      global.llmCalls += 1;
      global.estimatedCostCNY += reserved.estimatedCostCNY;
      global.usageEstimatedCalls += 1;
    }
  }

  return { perNode, global };
}

/**
 * 成本账本 + 预扣式预算核算（R-BUD-01/03，M7-1 扩展支持跨进程短锁与 requests.jsonl 恢复）。
 * 账本与请求日志是唯一事实来源：预算占用统一由 `projectTaskAccounting` 派生。
 */
export class Ledger {
  private budgetsRef: Readonly<Record<NodeName, Budget>>;
  private projection: TaskAccountingProjection;

  constructor(
    readonly blackboard: Blackboard,
    private readonly clock: Clock,
    budgets: Readonly<Record<NodeName, Budget>>,
    private readonly lockOptions: TaskLockOptions = {},
  ) {
    this.budgetsRef = budgets;
    if (fs.existsSync(blackboard.requestsPath)) {
      withTaskLockSync(
        blackboard.taskDir,
        () => recoverRequestJournal(blackboard, clock, this.lockOptions),
        this.lockOptions,
      );
    }
    this.projection = this.readDiskProjection();
  }

  private readDiskProjection(): TaskAccountingProjection {
    const ledgerLines = this.blackboard.readLedgerLines();
    const journalEntries = fs.existsSync(this.blackboard.requestsPath)
      ? this.blackboard.readRequestJournalEntries()
      : [];
    return projectTaskAccounting(ledgerLines, journalEntries);
  }

  private refreshProjection(): TaskAccountingProjection {
    this.projection = this.readDiskProjection();
    return this.projection;
  }

  private nodeAccountingOf(node: NodeName): NodeAccounting {
    return this.projection.perNode.get(node) ?? emptyNodeAccounting(node);
  }

  private resolveTaskId(explicitTaskId?: string): string {
    if (explicitTaskId !== undefined && explicitTaskId.length > 0) return explicitTaskId;
    return this.blackboard.loadState()?.taskId ?? path.basename(this.blackboard.taskDir);
  }

  /**
   * 当前 Ledger 的 owner 身份（M7-12）：与任务锁同一口径，允许注入 pid/hostname——
   * 测试用「已死 pid」模拟崩溃进程，生产用真实进程身份。
   */
  private ownerIdentity(): { ownerPid: number; ownerHostname: string } {
    return {
      ownerPid: this.lockOptions.pid ?? process.pid,
      ownerHostname: this.lockOptions.hostname ?? os.hostname(),
    };
  }

  /** 获取最新只读投影快照。 */
  accountingProjection(): TaskAccountingProjection {
    return this.refreshProjection();
  }

  /** 该节点是否发生过实际 token 超出预扣 budgetTokens（M7-1：触发后阻断该节点后续新调用）。 */
  hasNodeOverrun(node: NodeName): boolean {
    return this.nodeAccountingOf(node).overrun;
  }

  /** 中途可刷新节点预算上限（R-BUD-06：已由 resolveBudgets 钳制）。 */
  updateBudgets(budgets: Readonly<Record<NodeName, Budget>>): void {
    this.budgetsRef = budgets;
  }

  /** 该节点的预算上限。 */
  limitOf(node: NodeName): Budget {
    const budget = this.budgetsRef[node];
    if (budget === undefined) throw new Error(`节点预算未配置：${node}`);
    return budget;
  }

  /** 该节点已占用的预算水位（含已结算与在途预扣；供预算水位与降级阶梯判定，R-BUD-05）。 */
  usedOf(node: NodeName): BudgetUsage {
    const used = this.nodeAccountingOf(node);
    return {
      tokens: used.budgetTokens,
      toolCalls: used.budgetToolCalls,
      llmCalls: used.budgetLlmCalls,
    };
  }

  private limitExhausted(used: BudgetUsage, limit: Budget): boolean {
    // 0 额度维度视为不参与（代码节点无调用），不制造 0>=0 的假超限
    return COUNTED_DIMENSIONS.some(
      (dimension) => limit[dimension] > 0 && used[dimension] >= limit[dimension],
    );
  }

  /** 守卫 2 用：该节点已发生超额（overrun）或任一维度已触顶，就不该再开新调用。 */
  isExhausted(node: NodeName): boolean {
    if (this.hasNodeOverrun(node)) return true;
    const used = this.usedOf(node);
    const globalUsage: BudgetUsage = {
      tokens: this.projection.global.budgetTokens,
      toolCalls: this.projection.global.budgetToolCalls,
      llmCalls: this.projection.global.budgetLlmCalls,
    };
    return (
      this.limitExhausted(used, this.limitOf(node)) ||
      this.limitExhausted(globalUsage, GLOBAL_BUDGET)
    );
  }

  /**
   * M7-1 短锁 1：在跨进程任务短锁内读取在途投影、检查额度并原子追加 `reserved` 事件。
   * 锁在 `reserved` 落盘后立即释放，绝不跨底层网络流持有；在途兄弟请求由投影占住额度，重启恢复在 `new Ledger` 构造期执行。
   */
  async reserveAttempt(input: ReserveAttemptInput): Promise<ModelAttemptReservation> {
    return await this.withAttemptAdmission(
      input,
      (used, limit) => {
        const projection = this.projection;
        if (used.overrun) {
          throw new BudgetExceededError(input.node, 'tokens', limit.tokens);
        }
        if (used.budgetLlmCalls + 1 > limit.llmCalls) {
          throw new BudgetExceededError(input.node, 'llmCalls', limit.llmCalls);
        }
        if (projection.global.budgetLlmCalls + 1 > GLOBAL_BUDGET.llmCalls) {
          throw new BudgetExceededError(input.node, 'llmCalls', GLOBAL_BUDGET.llmCalls);
        }

        const estimatedInput = Math.max(0, Math.ceil(input.estimatedInputTokens));
        const nodeRemainingTokens = limit.tokens - used.budgetTokens;
        const globalRemainingTokens = GLOBAL_BUDGET.tokens - projection.global.budgetTokens;
        const availableForOutput =
          Math.min(nodeRemainingTokens, globalRemainingTokens) - estimatedInput;

        const callerMax = input.requestedMaxOutputTokens ?? input.modelMaxOutputTokens;
        const minOut = input.minOutputTokens ?? MIN_OUTPUT_TOKENS;
        const requiredMinOut = Math.max(
          1,
          Math.min(minOut, callerMax, input.modelMaxOutputTokens),
        );

        if (availableForOutput < requiredMinOut) {
          const boundLimit =
            nodeRemainingTokens <= globalRemainingTokens ? limit.tokens : GLOBAL_BUDGET.tokens;
          throw new BudgetExceededError(input.node, 'tokens', boundLimit);
        }

        const maxOutputTokens = Math.floor(
          Math.min(callerMax, input.modelMaxOutputTokens, availableForOutput),
        );
        if (maxOutputTokens <= 0) {
          throw new BudgetExceededError(input.node, 'tokens', limit.tokens);
        }

        const budgetTokens = estimatedInput + maxOutputTokens;
        const estimatedCostCNY =
          input.estimateCostCNY !== undefined
            ? input.estimateCostCNY(estimatedInput, maxOutputTokens)
            : (input.estimatedCostCNY ?? 0);

        const reservedAtMs = this.clock.now();
        const taskId = this.resolveTaskId(input.taskId);
        this.blackboard.appendRequestJournal({
          v: 1,
          ts: new Date(reservedAtMs).toISOString(),
          taskId,
          node: input.node,
          runId: input.runId,
          requestId: input.requestId,
          attemptId: input.attemptId,
          state: 'reserved',
          modelId: input.modelId,
          estimatedInputTokens: estimatedInput,
          maxOutputTokens,
          budgetTokens,
          estimatedCostCNY,
          // M7-12：LLM 预扣也必须带 owner，否则第二个 Ledger 构造时会把在途调用当崩溃残留回收。
          ...this.ownerIdentity(),
        });
        this.refreshProjection();

        return {
          taskId,
          node: input.node,
          runId: input.runId,
          requestId: input.requestId,
          attemptId: input.attemptId,
          modelId: input.modelId,
          estimatedInputTokens: estimatedInput,
          maxOutputTokens,
          budgetTokens,
          estimatedCostCNY,
          reservedAtMs,
        };
      },
    );
  }

  async reserveToolAttempt(input: {
    node: NodeName;
    runId: string;
    toolCallId: string;
    name: string;
    deadlineMs?: number;
  }): Promise<AttemptReservation> {
    const attemptId = `tool:${JSON.stringify([input.runId, input.toolCallId])}`;
    return await this.withAttemptAdmission({ ...input, attemptId }, (used, limit) => {
      if (used.budgetToolCalls + 1 > limit.toolCalls) {
        throw new BudgetExceededError(input.node, 'toolCalls', limit.toolCalls);
      }
      if (this.projection.global.budgetToolCalls + 1 > GLOBAL_BUDGET.toolCalls) {
        throw new BudgetExceededError(input.node, 'toolCalls', GLOBAL_BUDGET.toolCalls);
      }
      const reservedAtMs = this.clock.now();
      const identity = {
        taskId: this.resolveTaskId(),
        node: input.node,
        runId: input.runId,
        requestId: input.toolCallId,
        attemptId,
      };
      this.blackboard.appendRequestJournal({
        ...identity,
        v: 1,
        ts: new Date(reservedAtMs).toISOString(),
        state: 'reserved',
        kind: 'tool',
        name: input.name,
        ...this.ownerIdentity(),
      });
      this.refreshProjection();
      return { ...identity, kind: 'tool', reservedAtMs };
    });
  }

  private async withAttemptAdmission<T>(
    input: { node: NodeName; attemptId: string; deadlineMs?: number },
    reserve: (used: NodeAccounting, limit: Budget) => T,
  ): Promise<T> {
    return await withTaskLock(this.blackboard.taskDir, () => {
      const lines = this.blackboard.readLedgerLines();
      const entries = this.blackboard.readRequestJournalEntries();
      if (entries.some((entry) => entry.attemptId === input.attemptId) ||
          lines.some((line) => line.attemptId === input.attemptId)) {
        throw new RequestJournalTransitionError(
          input.attemptId,
          `禁止重复使用同一 attemptId 发起请求：${input.attemptId}`,
        );
      }
      this.projection = projectTaskAccounting(lines, entries);
      const limit = this.limitOf(input.node);
      if (input.deadlineMs !== undefined && this.clock.now() > input.deadlineMs) {
        throw new BudgetExceededError(input.node, 'wallclockMs', limit.wallclockMs);
      }
      return reserve(this.nodeAccountingOf(input.node), limit);
    }, this.lockOptions);
  }

  /**
   * M7-1 短锁 2b：在调用底层 streamFunction 前持久化 `dispatching` 标记，落盘后立即释放锁。
   */
  async markAttemptDispatching(
    reservation: Pick<
      AttemptReservation,
      'taskId' | 'node' | 'runId' | 'requestId' | 'attemptId'
    >,
  ): Promise<void> {
    await withTaskLock(
      this.blackboard.taskDir,
      () => {
        const entries = this.blackboard.readRequestJournalEntries();
        const records = buildAttemptJournalMap(entries);
        const record = records.get(reservation.attemptId);
        if (record === undefined) {
          throw new RequestJournalTransitionError(
            reservation.attemptId,
            `未找到对应的 reserved 记录（attemptId=${reservation.attemptId}）`,
          );
        }
        if (record.releasedReason !== undefined || record.settledStatus !== undefined) {
          throw new RequestJournalTransitionError(
            reservation.attemptId,
            `终态请求无法标记 dispatching（attemptId=${reservation.attemptId}）`,
          );
        }
        if (record.hasDispatching) {
          throw new RequestJournalTransitionError(
            reservation.attemptId,
            `attemptId=${reservation.attemptId} 已处于 dispatching 状态`,
          );
        }

        this.blackboard.appendRequestJournal({
          v: 1,
          ts: new Date(this.clock.now()).toISOString(),
          taskId: reservation.taskId,
          node: reservation.node,
          runId: reservation.runId,
          requestId: reservation.requestId,
          attemptId: reservation.attemptId,
          state: 'dispatching',
        });
        this.refreshProjection();
      },
      this.lockOptions,
    );
  }

  /**
   * M7-1 短锁 2a：释放尚未进入 `dispatching` 的预扣记录。
   * 一旦已存在 `dispatching` 或账本行，严禁释放并立即抛 `RequestJournalTransitionError`。
   */
  async releaseAttempt(
    reservation: Pick<
      AttemptReservation,
      'taskId' | 'node' | 'runId' | 'requestId' | 'attemptId'
    >,
    reason: string,
  ): Promise<void> {
    await withTaskLock(
      this.blackboard.taskDir,
      () => {
        const entries = fs.existsSync(this.blackboard.requestsPath)
          ? this.blackboard.readRequestJournalEntries()
          : [];
        const records = buildAttemptJournalMap(entries);
        const record = records.get(reservation.attemptId);
        if (record === undefined) {
          throw new RequestJournalTransitionError(
            reservation.attemptId,
            `未找到可释放的 reserved 记录（attemptId=${reservation.attemptId}）`,
          );
        }
        const ledgerLines = this.blackboard.readLedgerLines();
        if (
          record.hasDispatching ||
          record.settledStatus !== undefined ||
          ledgerLines.some((line) => line.attemptId === reservation.attemptId)
        ) {
          throw new RequestJournalTransitionError(
            reservation.attemptId,
            `禁止释放已进入 dispatching 或已结算的请求（attemptId=${reservation.attemptId}）`,
          );
        }
        if (record.releasedReason !== undefined) {
          return;
        }

        this.blackboard.appendRequestJournal({
          v: 1,
          ts: new Date(this.clock.now()).toISOString(),
          taskId: reservation.taskId,
          node: reservation.node,
          runId: reservation.runId,
          requestId: reservation.requestId,
          attemptId: reservation.attemptId,
          state: 'released',
          reason: reason.trim().length > 0 ? reason : 'released before dispatch',
        });
        this.refreshProjection();
      },
      this.lockOptions,
    );
  }

  /**
   * M7-1 短锁 3a + 3b：按 `attemptId` 幂等写入 `ledger.jsonl` 与 `settled` 标记。
   * 两个文件各自用独立短锁保护，不声称跨文件原子事务；重复调用按 `attemptId` 幂等返回同一行。
   */
  async settleAttempt(
    reservation: AttemptReservation,
    outcome: AttemptSettlementInput,
  ): Promise<LedgerLine> {
    // 短锁 3a：检查并幂等追加 ledger.jsonl
    const settledLine = await withTaskLock(
      this.blackboard.taskDir,
      () => {
        const ledgerLines = this.blackboard.readLedgerLines();
        const existing = ledgerLines.find((line) => line.attemptId === reservation.attemptId);
        if (existing !== undefined) {
          return existing;
        }

        const entries = fs.existsSync(this.blackboard.requestsPath)
          ? this.blackboard.readRequestJournalEntries()
          : [];
        const records = buildAttemptJournalMap(entries);
        const record = records.get(reservation.attemptId);
        if (record === undefined || !record.hasDispatching) {
          throw new RequestJournalTransitionError(
            reservation.attemptId,
            `未经过 dispatching 的请求不得写入结算账本（attemptId=${reservation.attemptId}）`,
          );
        }
        if (record.releasedReason !== undefined) {
          throw new RequestJournalTransitionError(
            reservation.attemptId,
            `已释放的请求不得写入结算账本（attemptId=${reservation.attemptId}）`,
          );
        }

        if (record.reserved.kind === 'tool') {
          const nowMs = this.clock.now();
          const line: LedgerLine = {
            ts: new Date(nowMs).toISOString(),
            node: record.reserved.node,
            type: 'tool',
            name: record.reserved.name,
            tokens: 0,
            costCNY: 0,
            latencyMs: Math.max(0, outcome.latencyMs ?? nowMs - reservation.reservedAtMs),
            status: outcome.status,
            attemptId: reservation.attemptId,
            toolDispatch: 'dispatched',
          };
          this.blackboard.appendLedgerLine(line);
          this.refreshProjection();
          return line;
        }

        const { budgetTokens, estimatedCostCNY } = record.reserved;
        const hasActualObject = outcome.actualUsage !== undefined;
        const hasExplicitTokens = outcome.tokens !== undefined;
        const hasReliableUsage =
          outcome.usageEstimated !== undefined
            ? !outcome.usageEstimated
            : outcome.status === 'ok' && (hasActualObject || hasExplicitTokens);
        const usageEstimated = !hasReliableUsage;

        const tokens = outcome.actualUsage?.tokens ?? outcome.tokens ?? 0;
        const costCNY = outcome.actualUsage?.costCNY ?? outcome.costCNY ?? 0;
        const inputTokens = outcome.actualUsage?.inputTokens ?? outcome.inputTokens;
        const outputTokens = outcome.actualUsage?.outputTokens ?? outcome.outputTokens;
        const cacheRead = outcome.actualUsage?.cacheRead ?? outcome.cacheRead;
        const overrun = tokens > budgetTokens;
        const nowMs = this.clock.now();
        const latencyMs = Math.max(0, outcome.latencyMs ?? nowMs - reservation.reservedAtMs);

        const line: LedgerLine = {
          ts: new Date(nowMs).toISOString(),
          node: reservation.node,
          type: 'llm',
          name: outcome.name ?? `${reservation.node}.complete`,
          tokens,
          costCNY,
          latencyMs,
          status: outcome.status,
          attemptId: reservation.attemptId,
          budgetTokens,
          usageEstimated,
          ...(usageEstimated ? { estimatedCostCNY } : {}),
          ...(overrun ? { overrun: true } : {}),
          ...(cacheRead !== undefined ? { cacheRead } : {}),
          ...(inputTokens !== undefined ? { inputTokens } : {}),
          ...(outputTokens !== undefined ? { outputTokens } : {}),
        };
        this.blackboard.appendLedgerLine(line);
        this.refreshProjection();
        return line;
      },
      this.lockOptions,
    );

    if (outcome.afterLedgerAppend !== undefined) {
      await outcome.afterLedgerAppend();
    }

    // 短锁 3b：幂等补齐 requests.jsonl 的 settled 标记
    await withTaskLock(
      this.blackboard.taskDir,
      () => {
        const entries = fs.existsSync(this.blackboard.requestsPath)
          ? this.blackboard.readRequestJournalEntries()
          : [];
        const records = buildAttemptJournalMap(entries);
        const record = records.get(reservation.attemptId);
        if (record !== undefined && record.settledStatus === undefined) {
          this.blackboard.appendRequestJournal({
            v: 1,
            ts: new Date(this.clock.now()).toISOString(),
            taskId: reservation.taskId,
            node: reservation.node,
            runId: reservation.runId,
            requestId: reservation.requestId,
            attemptId: reservation.attemptId,
            state: 'settled',
            ledgerStatus: settledLine.status,
          });
        }
        this.refreshProjection();
      },
      this.lockOptions,
    );

    return settledLine;
  }

  /**
   * Legacy 同步预扣（供尚未迁移的节点与旧回归单测使用）：先检查后执行，不通过即抛错。
   */
  reserve(input: ReservationInput): Reservation {
    const used = this.nodeAccountingOf(input.node);
    const limit = this.limitOf(input.node);

    if (used.overrun || used.budgetTokens + input.tokens > limit.tokens) {
      throw new BudgetExceededError(input.node, 'tokens', limit.tokens);
    }
    if (this.projection.global.budgetTokens + input.tokens > GLOBAL_BUDGET.tokens) {
      throw new BudgetExceededError(input.node, 'tokens', GLOBAL_BUDGET.tokens);
    }

    const isTool = input.type === 'tool';
    const nodeCalls = isTool ? used.budgetToolCalls : used.budgetLlmCalls;
    const nodeLimit = isTool ? limit.toolCalls : limit.llmCalls;
    if (nodeCalls + 1 > nodeLimit) {
      throw new BudgetExceededError(input.node, isTool ? 'toolCalls' : 'llmCalls', nodeLimit);
    }

    const globalCalls = isTool
      ? this.projection.global.budgetToolCalls
      : this.projection.global.budgetLlmCalls;
    const globalLimit = isTool ? GLOBAL_BUDGET.toolCalls : GLOBAL_BUDGET.llmCalls;
    if (globalCalls + 1 > globalLimit) {
      throw new BudgetExceededError(input.node, isTool ? 'toolCalls' : 'llmCalls', globalLimit);
    }

    return { ...input, startedMs: input.startedMs ?? this.clock.now() };
  }

  /**
   * Legacy 同步提交：落一行 status=ok，并刷新账本投影。
   */
  commit(
    reservation: Reservation,
    actual?: {
      tokens: number;
      costCNY: number;
      cacheRead?: number;
      inputTokens?: number;
      outputTokens?: number;
    },
  ): void {
    const settled: Reservation =
      actual === undefined
        ? reservation
        : { ...reservation, tokens: actual.tokens, costCNY: actual.costCNY };
    this.blackboard.appendLedgerLine({
      ...this.buildLine(settled, 'ok'),
      // 可选字段缺省不写：旧调用方（tool 调用）不产生这些键，保持账本行形态不变
      ...(actual?.cacheRead !== undefined ? { cacheRead: actual.cacheRead } : {}),
      ...(actual?.inputTokens !== undefined ? { inputTokens: actual.inputTokens } : {}),
      ...(actual?.outputTokens !== undefined ? { outputTokens: actual.outputTokens } : {}),
    });
    this.refreshProjection();
  }

  /** Legacy 同步回滚：不带 budgetTokens，投影中按旧语义占 0 预算，仍留一行 status=failed 作为审计事实。 */
  rollback(reservation: Reservation): void {
    this.blackboard.appendLedgerLine({
      ...this.buildLine(reservation, 'failed'),
      tokens: 0,
      costCNY: 0,
    });
    this.refreshProjection();
  }

  private buildLine(reservation: Reservation, status: 'ok' | 'failed'): LedgerLine {
    return {
      ts: new Date(this.clock.now()).toISOString(),
      node: reservation.node,
      type: reservation.type,
      name: reservation.name,
      tokens: reservation.tokens,
      costCNY: reservation.costCNY,
      latencyMs: this.clock.now() - reservation.startedMs,
      status,
    };
  }

  /** 节点信封里的 usage 由账本已知实际用量派生，不混入保守估算值（R-BUD-02）。 */
  usageOf(node: NodeName, wallclockMs: number): Usage {
    const used = this.nodeAccountingOf(node);
    return {
      tokens: used.tokens,
      toolCalls: used.budgetToolCalls,
      costCNY: used.costCNY,
      wallclockMs,
    };
  }
}
