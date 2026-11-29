import type { z } from 'zod';
import path from 'node:path';
import { type Clock, Blackboard, systemClock } from '../../core/blackboard.js';
import { withTaskRunLock, type TaskLockOptions } from '../../core/harness/task-lock.js';
import { evaluateBudget, resolveBudgets } from '../../core/budget-guard.js';
import { ClarificationSchema } from '../../core/clarify.js';
import {
  FIRST_ROUND,
  GLOBAL_BUDGET,
  MAX_REWORK_ROUNDS,
  MAX_STATE_TRANSITIONS,
  NODE_BUDGETS,
  PLAN_FILE,
  RIHUA_LAYOUT,
  nodeOutputFile,
  type Budget,
} from './constants.js';
import { Ledger } from '../../core/ledger.js';
import { finalizeTask } from './nodes/finalize.js';
import type { MemoryWriter } from './memory/writer.js';
import { MEMORY_RESULT_FILE } from './constants.js';
import {
  BudgetSchema,
  CriticOutputSchema,
  ResearchPlanSchema,
  RiHuaNodeNameSchema,
  isClarification,
  type Guards,
  type NodeName,
  type NodeOutput,
  type ReviewIssue,
  type StateName,
  type TaskState,
} from './types.js';

/** 节点拿到的全部依赖都由外部注入（R-NOD-04：节点内不碰 env / fetch / fs）。 */
export interface NodeContext {
  taskId: string;
  topic: string;
  /** 当前设计/评审轮次（返工一次 +1），幂等键 task_id+node+round 的 round 就是它。 */
  round: number;
  blackboard: Blackboard;
  ledger: Ledger;
  clock: Clock;
  /**
   * 当前磁盘态：返工轮次、累积缺口、上一轮结构化 issues 都在这里（M2-6）。
   * 状态机注入；直接单测节点时可省略（round=1 用不到）。
   */
  state?: TaskState;
  /**
   * M5.5-3：本会话上文（装配层渲染的确定性文本块，仅作参考数据）。
   * 缺省 = 独立单轮任务；Plan/Analyst 在 prompt 里带上它，支持"基于上一轮结论再深入"。
   */
  sessionContext?: string;
}

/**
 * 一个节点 = 名字 + data 契约 + 执行体（架构 §4.2 三类节点统一成这个形状）。
 * dataSchema 是守卫 3 的判据：状态机用它校验节点产出的 data。
 */
export interface NodeDefinition {
  name: NodeName;
  dataSchema: z.ZodType<unknown>;
  run(ctx: NodeContext): Promise<NodeOutput<unknown>>;
}

/** 状态 → 下一步。M2-6 起从线性数组改成状态驱动表（REWORK 回跳 + FINALIZING 收尾）。 */
interface Step {
  node: NodeName;
  from: StateName;
  enter: StateName;
  /** null = 节点跑完停在 enter（Critic 停在 REVIEWING，由决策决定去向）。 */
  next: StateName | null;
}

const STEP_BY_STATE: Partial<Record<StateName, Step>> = {
  // state = 该节点执行期间的状态（架构 §4.1）；INIT 是唯一需要先转移到 enter 的前驱
  INIT: { node: 'plan', from: 'INIT', enter: 'PLANNING', next: 'COLLECTING' },
  PLANNING: { node: 'plan', from: 'INIT', enter: 'PLANNING', next: 'COLLECTING' },
  COLLECTING: { node: 'scout', from: 'PLANNING', enter: 'COLLECTING', next: 'ANALYZING' },
  ANALYZING: { node: 'analyst', from: 'COLLECTING', enter: 'ANALYZING', next: 'DESIGNING' },
  DESIGNING: { node: 'designer', from: 'ANALYZING', enter: 'DESIGNING', next: 'REVIEWING' },
  REVIEWING: { node: 'critic', from: 'DESIGNING', enter: 'REVIEWING', next: null },
  REWORK: { node: 'designer', from: 'REWORK', enter: 'DESIGNING', next: 'REVIEWING' },
};

/** 终态：续跑时无事可做，直接返回（架构 §8.2）。 */
const TERMINAL_STATES: ReadonlySet<StateName> = new Set<StateName>([
  'CLARIFYING',
  'DONE',
  'FAILED',
  'CANCELLED',
]);

const allPass = (): Guards => ({ status: true, budget: true, schema: true, wallclock: true });

export interface RunResearchOptions {
  rootDir: string;
  taskId: string;
  topic: string;
  /** 注入节点实现：测试用桩，生产用真节点（同一接口）。 */
  nodes: readonly NodeDefinition[];
  clock?: Clock;
  /**
   * M2.5 记忆写入（架构 §8.2）：不进 STEPS，只在任务 DONE 后由编排层跑一次；
   * `checkpoints.memory` 存在即跳过（幂等），DONE 但缺失时补写一次；
   * 失败不改变任务终态（R-MEM-06）。
   */
  memoryWriter?: MemoryWriter;
  /** M5.5-3：本会话上文（装配层渲染；缺省 = 独立单轮任务）。 */
  sessionContext?: string;
  /** M5.5-3：所属会话与轮次（落进 state，面板据此把追问串起来）。 */
  sessionId?: string;
  turn?: number;
  /** M7-11：执行级互斥锁参数（测试用短超时注入；生产缺省 5s）。 */
  lockOptions?: TaskLockOptions;
}

interface StepResult {
  ok: boolean;
  guards: Guards;
  reason?: string;
  /** 本次实际执行的节点产出（复用时为 undefined，缺口不重复累积）。 */
  output?: NodeOutput<unknown>;
}

/** 把节点产出的缺口与降级标记并入 state，供 final-report 使用（M2-6）。 */
function mergeOutcome(current: TaskState, output: NodeOutput<unknown> | undefined): Partial<TaskState> {
  if (output === undefined) return {};
  const gaps = [...(current.gaps ?? []), ...(output.gaps ?? [])];
  const degraded = (current.degraded ?? false) || output.status === 'degraded';
  return {
    ...(gaps.length > 0 ? { gaps } : {}),
    ...(degraded ? { degraded } : {}),
  };
}

function cloneDefaultBudgets(): Record<NodeName, Budget> {
  return structuredClone(NODE_BUDGETS);
}

/**
 * 校验持久化在 state.json 中的节点预算表：
 * 必须覆盖 rihua 全部节点，每个维度为非负整数且不得超出 GLOBAL_BUDGET 硬上限（R-BUD-06）。
 */
function validatePersistedBudgets(
  budgets: TaskState['budgets'],
  requirePresent: boolean,
): Record<NodeName, Budget> | undefined {
  if (budgets === undefined) {
    if (requirePresent) {
      throw new Error('预算状态损坏：budgetPolicyVersion=2 但 state.json 缺失 budgets');
    }
    return undefined;
  }

  const validated: Record<NodeName, Budget> = {};
  for (const nodeName of RiHuaNodeNameSchema.options) {
    if (!Object.hasOwn(budgets, nodeName)) {
      throw new Error(`预算状态损坏：state.budgets 缺少节点 ${nodeName}`);
    }
    const parsed = BudgetSchema.safeParse(budgets[nodeName]);
    if (!parsed.success) {
      throw new Error(`预算状态损坏：节点 ${nodeName} 预算结构非法（${parsed.error.message}）`);
    }
    const item = parsed.data;
    if (
      item.tokens > GLOBAL_BUDGET.tokens ||
      item.toolCalls > GLOBAL_BUDGET.toolCalls ||
      item.llmCalls > GLOBAL_BUDGET.llmCalls ||
      item.wallclockMs > GLOBAL_BUDGET.wallclockMs
    ) {
      throw new Error(`预算状态损坏：节点 ${nodeName} 预算超出 GLOBAL_BUDGET 硬上限`);
    }
    validated[nodeName] = { ...item };
  }
  return validated;
}

/**
 * M7-1 §8.4 预算策略决议与旧任务迁移（S1–S8）：
 * - 新任务初始化为 budgetPolicyVersion=2 + NODE_BUDGETS；
 * - v2 续跑只认已持久化且校验合法的 state.budgets，忽略 plan.json 或外部覆盖；
 * - 无版本旧任务按历史真实语义迁移并升级为 v2，缺文件或损坏一律显式报错。
 */
function resolveTaskBudgetPolicy(
  blackboard: Blackboard,
  options: RunResearchOptions,
): { state: TaskState; budgets: Record<NodeName, Budget> } {
  let loaded: TaskState | null;
  try {
    loaded = blackboard.loadState();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`预算状态加载或校验失败（state.json 损坏）：${message}`, { cause: error });
  }

  // S1：新建任务 -> 锁死 NODE_BUDGETS + budgetPolicyVersion=2
  if (loaded === null) {
    const initialized = blackboard.initState(options.taskId, {
      pipeline: 'rihua',
      input: options.topic,
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      ...(options.turn === undefined ? {} : { turn: options.turn }),
    });
    const budgets = cloneDefaultBudgets();
    const withRound: TaskState = { ...initialized, round: FIRST_ROUND };
    blackboard.saveState(withRound);
    const saved = blackboard.saveBudgetPolicy(budgets, 2);
    return { state: saved, budgets };
  }

  let state = loaded;

  // S2 / S3：v2 续跑 -> 严格校验并只信任 state.json.budgets
  if (state.budgetPolicyVersion === 2) {
    const budgets = validatePersistedBudgets(state.budgets, true)!;
    if (state.round === undefined) {
      state = { ...state, round: FIRST_ROUND };
      blackboard.saveState(state);
    }
    return { state, budgets };
  }

  // S4：旧任务若已有 state.budgets 快照，其结构本身不得损坏
  validatePersistedBudgets(state.budgets, false);

  const rawPlan = blackboard.readFile('plan', PLAN_FILE);
  if (rawPlan === null) {
    // S5：正常初始未产出 Plan（INIT 或 PLANNING 且无 plan checkpoint） -> 采用 NODE_BUDGETS
    const isInitialPrePlan =
      (state.state === 'INIT' || state.state === 'PLANNING') &&
      state.checkpoints.plan === undefined;
    if (!isInitialPrePlan) {
      throw new Error(
        `预算策略迁移失败：旧任务（state=${state.state}）已离开初始态或已标记 plan checkpoint，但缺失 ${PLAN_FILE}`,
      );
    }
    const budgets = cloneDefaultBudgets();
    if (state.round === undefined) {
      state = { ...state, round: FIRST_ROUND };
      blackboard.saveState(state);
    }
    state = blackboard.saveBudgetPolicy(budgets, 2);
    return { state, budgets };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawPlan) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`预算策略迁移失败：旧任务 ${PLAN_FILE} JSON 损坏（${message}）`, { cause: error });
  }

  // S7：旧任务处于澄清态且 plan.json 为合法 Clarification
  if (
    (state.state === 'CLARIFYING' || state.state === 'PLANNING') &&
    ClarificationSchema.safeParse(parsedJson).success
  ) {
    const budgets = cloneDefaultBudgets();
    if (state.round === undefined) {
      state = { ...state, round: FIRST_ROUND };
      blackboard.saveState(state);
    }
    state = blackboard.saveBudgetPolicy(budgets, 2);
    return { state, budgets };
  }

  // S6 / S8：校验持久化 ResearchPlanSchema，以 resolveBudgets(plan.budget, NODE_BUDGETS) 迁移并钳制
  const planParsed = ResearchPlanSchema.safeParse(parsedJson);
  if (!planParsed.success) {
    throw new Error(
      `预算策略迁移失败：旧任务 ${PLAN_FILE} 不符合契约（${planParsed.error.message}）`,
    );
  }
  const effectiveBudgets = resolveBudgets(planParsed.data.budget, NODE_BUDGETS);
  if (state.round === undefined) {
    state = { ...state, round: FIRST_ROUND };
    blackboard.saveState(state);
  }
  state = blackboard.saveBudgetPolicy(effectiveBudgets, 2);
  return { state, budgets: effectiveBudgets };
}

/**
 * 编排器入口（M7-11）：整段任务执行持 `.run.lock`，同 taskId 第二个进程 5s 内 fail-fast，
 * 避免两个进程同时往同一任务目录写状态/账本/产物。
 */
export async function runResearch(options: RunResearchOptions): Promise<TaskState> {
  return await withTaskRunLock(
    path.join(options.rootDir, options.taskId),
    () => runResearchExclusive(options),
    options.lockOptions ?? {},
  );
}

/**
 * 编排器：确定性控制流归这里，节点只负责自己那一步（第一性原理 #1）。
 * 四条守卫按架构 §4.4：status / budget / schema / wallclock。
 * M2-6：wallclock 超限不再 FAILED，而是跳过剩余节点转 FINALIZING（架构 §9.1 闸 4）。
 */
async function runResearchExclusive(options: RunResearchOptions): Promise<TaskState> {
  const clock = options.clock ?? systemClock;
  const blackboard = Blackboard.open(options.rootDir, options.taskId, RIHUA_LAYOUT, clock);
  const resolvedPolicy = resolveTaskBudgetPolicy(blackboard, options);
  const ledger = new Ledger(blackboard, clock, resolvedPolicy.budgets);
  const nodesByName = new Map(options.nodes.map((node) => [node.name, node]));

  let state = resolvedPolicy.state;
  if (TERMINAL_STATES.has(state.state)) return await finalizeMemoryIfNeeded(state);

  const deadlineMs = Date.parse(state.startedAt) + GLOBAL_BUDGET.wallclockMs;

  /**
   * M2.5：DONE 后的记忆写入（幂等：checkpoints.memory 已存在即跳过）。
   * 覆盖「FINALIZING 与记忆写入之间崩溃」的重入窗口：两个终态返回口都经过这里。
   */
  async function finalizeMemoryIfNeeded(done: TaskState): Promise<TaskState> {
    if (done.state !== 'DONE' || options.memoryWriter === undefined) return done;
    if (done.checkpoints.memory !== undefined) return done;
    const output = await options.memoryWriter({
      taskId: options.taskId,
      round: done.round ?? FIRST_ROUND,
      blackboard,
      ledger,
      clock,
    });
    const nowIso = new Date(clock.now()).toISOString();
    blackboard.saveState({
      ...done,
      updatedAt: nowIso,
      checkpoints: {
        ...done.checkpoints,
        memory: {
          node: 'memory',
          round: done.round ?? FIRST_ROUND,
          status: output.status,
          outputPath: blackboard.relativePathFor('memory', MEMORY_RESULT_FILE),
          usage: output.usage,
          updatedAt: nowIso,
        },
      },
    });
    blackboard.appendEvent({
      v: 1,
      ts: nowIso,
      name: 'state.transition',
      taskId: options.taskId,
      node: 'memory',
      round: done.round ?? FIRST_ROUND,
      from: 'DONE',
      to: 'DONE',
      guards: allPass(),
      reason: `长期记忆写入 ${output.status}（新增 ${output.data?.added ?? 0} / 更新 ${output.data?.updated ?? 0} / 删除 ${output.data?.deleted ?? 0} 条）`,
    });
    return blackboard.loadState() ?? done;
  }

  /** R-OBS-01：每次转移写一条事件，含 from/to/guards/node/round/ts；状态与事件同一次落盘。 */
  const transition = (
    to: StateName,
    guards: Guards,
    node: NodeName | undefined,
    round: number,
    reason?: string,
    patch: Partial<TaskState> = {},
  ): TaskState => {
    const current = blackboard.loadState();
    if (current === null) throw new Error(`state.json 缺失：${options.taskId}`);
    const from = current.state;
    const nowIso = new Date(clock.now()).toISOString();
    const nextState: TaskState = {
      ...current,
      ...patch,
      state: to,
      round: patch.round ?? current.round ?? FIRST_ROUND,
      updatedAt: nowIso,
    };
    blackboard.saveState(nextState);
    blackboard.appendEvent({
      v: 1,
      ts: nowIso,
      name: 'state.transition',
      taskId: options.taskId,
      ...(node === undefined ? {} : { node }),
      round,
      from,
      to,
      guards,
      ...(reason === undefined ? {} : { reason }),
    });
    state = nextState;
    return nextState;
  };

  for (let transitionCount = 0; transitionCount < MAX_STATE_TRANSITIONS; transitionCount += 1) {
    const current = blackboard.loadState();
    if (current === null) throw new Error(`state.json 缺失：${options.taskId}`);
    state = current;
    if (TERMINAL_STATES.has(state.state)) return await finalizeMemoryIfNeeded(state);

    const round = state.round ?? FIRST_ROUND;

    // 闸 4：全局 wallclock 到点 → 跳过剩余节点，FINALIZING 兜底（M2-6 起不再 FAILED）
    if (state.state !== 'FINALIZING' && clock.now() > deadlineMs) {
      transition(
        'FINALIZING',
        { ...allPass(), wallclock: false },
        undefined,
        round,
        '全局 wallclock 超限：跳过剩余节点，转 FINALIZING 兜底',
        {
          degraded: true,
          gaps: [...(state.gaps ?? []), '全局 wallclock 超限：剩余节点被跳过，本报告为降级产物'],
        },
      );
      continue;
    }

    // REVIEWING 既是 Critic 的执行态，也是「评审完成待决策」态：
    // 只有当本轮的 Critic checkpoint 已落盘时才进入决策，否则先跑 Critic。
    if (state.state === 'REVIEWING' && state.checkpoints.critic?.round === round) {
      // 架构 §4.3：三个返工条件（评分 / 覆盖率 / P0）已在 Critic 节点由代码判定并写入 checkpoint
      const checkpoint = state.checkpoints.critic;
      const verdict = checkpoint?.round === round ? checkpoint.verdict : undefined;
      if (verdict === 'pass') {
        transition('FINALIZING', allPass(), 'critic', round, '评审通过，进入 FINALIZING');
      } else if (verdict === 'rework' && round - FIRST_ROUND < MAX_REWORK_ROUNDS) {
        transition('REWORK', allPass(), 'critic', round, '评审未通过：按结构化 issues 返工', {
          round: round + 1,
          issues: checkpoint?.issues ?? [],
        });
      } else {
        const reason =
          verdict === 'rework'
            ? `连续 ${MAX_REWORK_ROUNDS} 轮返工仍未通过评审，降级收尾`
            : '评审结论缺失：按降级收尾处理';
        transition('FINALIZING', allPass(), 'critic', round, reason, {
          degraded: true,
          gaps: [...(state.gaps ?? []), reason],
        });
      }
      continue;
    }

    if (state.state === 'FINALIZING') {
      finalizeTask({
        taskId: options.taskId,
        topic: options.topic,
        round,
        degraded: state.degraded ?? false,
        gaps: state.gaps ?? [],
        blackboard,
        clock,
      });
      transition('DONE', allPass(), undefined, round, 'FINALIZING 汇编完成');
      continue;
    }

    const step = STEP_BY_STATE[state.state];
    if (step === undefined) {
      throw new Error(`状态 ${state.state} 没有可执行的下一步：节点未装配或状态被外部改写`);
    }
    const definition = nodesByName.get(step.node);
    if (definition === undefined) {
      throw new Error(`节点未装配：${step.node}`);
    }

    // 守卫 2：预算水位（80% 预警 / 100% 触发降级阶梯，R-BUD-05；不再直接 FAILED）
    const budgetStatus = evaluateBudget(ledger.usedOf(step.node), ledger.limitOf(step.node));
    if (budgetStatus.level === 'exceeded') {
      const gap = `节点 ${step.node} 预算耗尽（${(budgetStatus.ratio * 100).toFixed(0)}%）：降级阶梯第 4 步立即收尾，跳过剩余节点`;
      blackboard.appendEvent({
        v: 1,
        ts: new Date(clock.now()).toISOString(),
        name: 'budget.warning',
        taskId: options.taskId,
        node: step.node,
        round,
        from: state.state,
        to: state.state,
        guards: { ...allPass(), budget: false },
        reason: gap,
      });
      transition('FINALIZING', { ...allPass(), budget: false }, step.node, round, gap, {
        degraded: true,
        gaps: [...(state.gaps ?? []), gap],
      });
      continue;
    }
    if (budgetStatus.level === 'warning') {
      const gap = `节点 ${step.node} 预算已用 ${(budgetStatus.ratio * 100).toFixed(0)}%（≥80% 预警）：触发降级阶梯`;
      blackboard.appendEvent({
        v: 1,
        ts: new Date(clock.now()).toISOString(),
        name: 'budget.warning',
        taskId: options.taskId,
        node: step.node,
        round,
        from: state.state,
        to: state.state,
        guards: allPass(),
        reason: gap,
      });
      const gaps = state.gaps ?? [];
      if (!gaps.includes(gap)) {
        blackboard.saveState({ ...(blackboard.loadState() ?? state), gaps: [...gaps, gap] });
      }
    }

    // 进入状态：从别的状态过来时先补一条转移事件（R-OBS-01）；已在该状态（续跑）则不重复发
    if (state.state !== step.enter) {
      transition(step.enter, allPass(), step.node, round);
    }

    const result = await executeStep(step, definition, {
      taskId: options.taskId,
      topic: options.topic,
      round,
      blackboard,
      ledger,
      clock,
      state,
      ...(options.sessionContext === undefined ? {} : { sessionContext: options.sessionContext }),
    });

    if (!result.ok) {
      transition('FAILED', result.guards, step.node, round, result.reason);
      return state;
    }

    // M5-2：Plan 判定命题不足以定位品类 → 出选项澄清并终止（不进入采集）
    const planClarification = step.node === 'plan' ? result.output?.data : undefined;
    if (isClarification(planClarification)) {
      transition(
        'CLARIFYING',
        result.guards,
        'plan',
        round,
        `命题不足以定位品类，产出澄清选项：${planClarification.question}`,
      );
      return state;
    }

    const patch = mergeOutcome(state, result.output);
    const nextState = step.next;
    if (nextState !== null) {
      transition(nextState, result.guards, step.node, round, undefined, patch);
    } else if (Object.keys(patch).length > 0) {
      blackboard.saveState({ ...(blackboard.loadState() ?? state), ...patch });
    }
  }

  throw new Error(`状态机转移次数超过上限 ${MAX_STATE_TRANSITIONS}：疑似死循环`);
}


/**
 * 执行一步：幂等复用 → 预检守卫 → 跑节点 → 校验产出 → 落 checkpoint。
 * 幂等键 task_id + node + round 命中时直接复用，不重跑（架构 §8.2）。
 */
async function executeStep(
  step: Step,
  definition: NodeDefinition,
  ctx: NodeContext,
): Promise<StepResult> {
  const { blackboard, clock } = ctx;
  const current = blackboard.loadState();
  if (current === null) {
    throw new Error(`state.json 缺失：${ctx.taskId}`);
  }
  const checkpoint = current.checkpoints[definition.name];

  if (
    checkpoint !== undefined &&
    checkpoint.round === ctx.round &&
    (checkpoint.status === 'ok' || checkpoint.status === 'degraded')
  ) {
    blackboard.appendEvent({
      v: 1,
      ts: new Date(clock.now()).toISOString(),
      name: 'node.reused',
      taskId: ctx.taskId,
      node: definition.name,
      round: ctx.round,
      from: step.enter,
      to: step.enter,
      guards: allPass(),
      reason: `复用已有产出 ${checkpoint.outputPath}`,
    });
    return { ok: true, guards: allPass() };
  }


  let output: NodeOutput<unknown>;
  try {
    output = await definition.run({ ...ctx, state: current });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      guards: { status: false, budget: true, schema: false, wallclock: true },
      reason: `节点执行抛错：${message}`,
    };
  }

  // 守卫 1：节点状态（failed 走 §9.3；degraded 视为可继续）
  if (output.status === 'failed') {
    return {
      ok: false,
      guards: { status: false, budget: true, schema: false, wallclock: true },
      reason: `节点返回 failed：${output.gaps?.join('; ') ?? '无缺口说明'}`,
    };
  }

  // 守卫 3：产出必须通过该节点的 Zod 契约
  const parsed = definition.dataSchema.safeParse(output.data);
  if (!parsed.success) {
    return {
      ok: false,
      guards: { status: true, budget: true, schema: false, wallclock: true },
      reason: `输出未通过 schema 校验：${parsed.error.message}`,
    };
  }

  const nowIso = new Date(clock.now()).toISOString();
  blackboard.saveState({
    ...current,
    updatedAt: nowIso,
    checkpoints: {
      ...current.checkpoints,
      [definition.name]: {
        node: definition.name,
        round: ctx.round,
        status: output.status,
        outputPath: blackboard.relativePathFor(
          definition.name,
          nodeOutputFile(definition.name, ctx.round),
        ),
        usage: output.usage,
        updatedAt: nowIso,
        // M2-6：Critic 的结论与结构化 issues 随 checkpoint 落盘，返工决策与续跑都靠它
        ...criticFields(output.data),
      },
    },
  });

  return {
    ok: true,
    guards: { status: true, budget: true, schema: true, wallclock: true },
    output,
  };
}

/** 从 Critic 产出里取 verdict / issues（其它节点返回空对象）。 */
function criticFields(data: unknown): { verdict?: 'pass' | 'rework'; issues?: ReviewIssue[] } {
  const parsed = CriticOutputSchema.safeParse(data);
  if (!parsed.success) return {};
  return { verdict: parsed.data.verdict, issues: parsed.data.review.issues };
}
