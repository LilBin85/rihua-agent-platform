import type { Blackboard, Clock } from './blackboard.js';
import { GLOBAL_BUDGET, type Budget } from './constants.js';
import type { BudgetUsage } from './budget-guard.js';
import type { LedgerLine, NodeName, Usage } from './types.js';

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

interface Counters {
  tokens: number;
  costCNY: number;
  toolCalls: number;
  llmCalls: number;
}

const emptyCounters = (): Counters => ({ tokens: 0, costCNY: 0, toolCalls: 0, llmCalls: 0 });

const COUNTED_DIMENSIONS = ['tokens', 'toolCalls', 'llmCalls'] as const;

/**
 * 成本账本 + 预扣式预算核算（R-BUD-01/03）。
 * 账本是唯一事实来源：计数器在构造时由既有 ledger.jsonl 派生，不另建状态文件。
 */
export class Ledger {
  private budgetsRef: Readonly<Record<NodeName, Budget>>;
  private readonly perNode = new Map<NodeName, Counters>();
  private readonly global: Counters = emptyCounters();

  constructor(
    private readonly blackboard: Blackboard,
    private readonly clock: Clock,
    /** 节点预算由各流水线注入（M4-1：core 不再持有 rihua 的预算表）。 */
    budgets: Readonly<Record<NodeName, Budget>>,
  ) {
    this.budgetsRef = budgets;

    for (const line of blackboard.readLedgerLines()) {
      if (line.status !== 'ok') continue;
      this.account(line.node, line.type, line.tokens, line.costCNY);
    }
  }

  private account(node: NodeName, type: CallType, tokens: number, costCNY: number): void {
    const counters = this.perNode.get(node) ?? emptyCounters();
    counters.tokens += tokens;
    counters.costCNY += costCNY;
    if (type === 'tool') counters.toolCalls += 1;
    else counters.llmCalls += 1;
    this.perNode.set(node, counters);

    this.global.tokens += tokens;
    this.global.costCNY += costCNY;
    if (type === 'tool') this.global.toolCalls += 1;
    else this.global.llmCalls += 1;
  }

  private countersOf(node: NodeName): Counters {
    return this.perNode.get(node) ?? emptyCounters();
  }

  /** plan.json 中途产出后可刷新节点预算（R-BUD-06：已由 resolveBudgets 钳制）。 */
  updateBudgets(budgets: Readonly<Record<NodeName, Budget>>): void {
    this.budgetsRef = budgets;
  }

  /** 该节点的预算上限（plan.json 覆盖后的结果）。 */
  limitOf(node: NodeName): Budget {
    const budget = this.budgetsRef[node];
    if (budget === undefined) throw new Error(`节点预算未配置：${node}`);
    return budget;
  }

  /** 该节点已用量（供预算水位与降级阶梯判定；R-BUD-05）。 */
  usedOf(node: NodeName): BudgetUsage {
    const used = this.countersOf(node);
    return { tokens: used.tokens, toolCalls: used.toolCalls, llmCalls: used.llmCalls };
  }

  private limitExhausted(used: BudgetUsage, limit: Budget): boolean {
    // 0 额度维度视为不参与（代码节点无调用），不制造 0>=0 的假超限
    return COUNTED_DIMENSIONS.some(
      (dimension) => limit[dimension] > 0 && used[dimension] >= limit[dimension],
    );
  }

  /** 守卫 2 用：该节点任一维度已触顶，就不该再开新调用。 */
  isExhausted(node: NodeName): boolean {
    const used = this.usedOf(node);
    const globalUsage: BudgetUsage = {
      tokens: this.global.tokens,
      toolCalls: this.global.toolCalls,
      llmCalls: this.global.llmCalls,
    };
    return this.limitExhausted(used, this.limitOf(node)) || this.limitExhausted(globalUsage, GLOBAL_BUDGET);
  }

  /**
   * 预扣：先检查后执行。不通过即抛错，调用方不得继续发起真实调用。
   */
  reserve(input: ReservationInput): Reservation {
    const used = this.countersOf(input.node);
    const limit = this.limitOf(input.node);

    if (used.tokens + input.tokens > limit.tokens) {
      throw new BudgetExceededError(input.node, 'tokens', limit.tokens);
    }
    if (this.global.tokens + input.tokens > GLOBAL_BUDGET.tokens) {
      throw new BudgetExceededError(input.node, 'tokens', GLOBAL_BUDGET.tokens);
    }

    const isTool = input.type === 'tool';
    const nodeCalls = isTool ? used.toolCalls : used.llmCalls;
    const nodeLimit = isTool ? limit.toolCalls : limit.llmCalls;
    if (nodeCalls + 1 > nodeLimit) {
      throw new BudgetExceededError(input.node, isTool ? 'toolCalls' : 'llmCalls', nodeLimit);
    }

    const globalCalls = isTool ? this.global.toolCalls : this.global.llmCalls;
    const globalLimit = isTool ? GLOBAL_BUDGET.toolCalls : GLOBAL_BUDGET.llmCalls;
    if (globalCalls + 1 > globalLimit) {
      throw new BudgetExceededError(input.node, isTool ? 'toolCalls' : 'llmCalls', globalLimit);
    }

    const reservation: Reservation = { ...input, startedMs: input.startedMs ?? this.clock.now() };
    return reservation;
  }

  /**
   * 提交：落一行 status=ok，并计入预算。
   * `actual` 用于「调用前无法预知真实用量」的场景（LLM 的 tokens/cost 只有事后才知道）：
   * 预扣时先占调用次数，提交时再按真实值入账。
   */
  commit(
    reservation: Reservation,
    actual?: { tokens: number; costCNY: number; cacheRead?: number; inputTokens?: number; outputTokens?: number },
  ): void {
    const settled: Reservation =
      actual === undefined
        ? reservation
        : { ...reservation, tokens: actual.tokens, costCNY: actual.costCNY };
    this.account(settled.node, settled.type, settled.tokens, settled.costCNY);
    this.blackboard.appendLedgerLine({
      ...this.buildLine(settled, 'ok'),
      // 可选字段缺省不写：旧调用方（tool 调用）不产生这些键，保持账本行形态不变
      ...(actual?.cacheRead !== undefined ? { cacheRead: actual.cacheRead } : {}),
      ...(actual?.inputTokens !== undefined ? { inputTokens: actual.inputTokens } : {}),
      ...(actual?.outputTokens !== undefined ? { outputTokens: actual.outputTokens } : {}),
    });
  }

  /** 回滚：释放预扣（不计入预算），仍落一行 status=failed 作为审计事实。 */
  rollback(reservation: Reservation): void {
    this.blackboard.appendLedgerLine({
      ...this.buildLine(reservation, 'failed'),
      tokens: 0,
      costCNY: 0,
    });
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

  /** 节点信封里的 usage 由账本派生，不另记一份（R-BUD-02）。 */
  usageOf(node: NodeName, wallclockMs: number): Usage {
    const used = this.countersOf(node);
    return {
      tokens: used.tokens,
      toolCalls: used.toolCalls,
      costCNY: used.costCNY,
      wallclockMs,
    };
  }
}

