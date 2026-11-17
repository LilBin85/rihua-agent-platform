import type { z } from 'zod';
import { type Clock, Blackboard, systemClock } from './blackboard.js';
import { FIRST_ROUND, GLOBAL_BUDGET, nodeOutputFile } from './constants.js';
import { Ledger } from './ledger.js';
import type { Guards, NodeName, NodeOutput, StateName, TaskState } from './types.js';

/** 节点拿到的全部依赖都由外部注入（R-NOD-04：节点内不碰 env / fetch / fs）。 */
export interface NodeContext {
  taskId: string;
  topic: string;
  round: number;
  blackboard: Blackboard;
  ledger: Ledger;
  clock: Clock;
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

/** 一个编排步骤：从 from 进入 enter 状态跑节点，成功后去 next（null = M1 终点）。 */
interface Step {
  node: NodeName;
  from: StateName;
  enter: StateName;
  next: StateName | null;
}

/** M1 走 plan/scout 两站；M2 逐包接上 ANALYZING / DESIGNING（架构 §4.1）。 */
const STEPS: readonly Step[] = [
  { node: 'plan', from: 'INIT', enter: 'PLANNING', next: 'COLLECTING' },
  { node: 'scout', from: 'PLANNING', enter: 'COLLECTING', next: 'ANALYZING' },
  { node: 'analyst', from: 'COLLECTING', enter: 'ANALYZING', next: 'DESIGNING' },
  { node: 'designer', from: 'ANALYZING', enter: 'DESIGNING', next: 'REVIEWING' },
  { node: 'critic', from: 'DESIGNING', enter: 'REVIEWING', next: null },
];

/** 终态：续跑时无事可做，直接返回（架构 §8.2）。 */
const TERMINAL_STATES: ReadonlySet<StateName> = new Set<StateName>([
  'DONE',
  'FAILED',
  'CANCELLED',
]);

const allPass = (): Guards => ({ status: true, budget: true, schema: true, wallclock: true });

export interface RunResearchOptions {
  rootDir: string;
  taskId: string;
  topic: string;
  /** 注入节点实现：M1-B 用假节点，M1-D 换成真 Scout（同一接口）。 */
  nodes: readonly NodeDefinition[];
  clock?: Clock;
}

interface StepResult {
  ok: boolean;
  guards: Guards;
  reason?: string;
}

/**
 * 编排器：确定性控制流归这里，节点只负责自己那一步（第一性原理 #1）。
 * 四条守卫按架构 §4.4 顺序生效：status / budget / schema / wallclock。
 */
export async function runResearch(options: RunResearchOptions): Promise<TaskState> {
  const clock = options.clock ?? systemClock;
  const blackboard = Blackboard.open(options.rootDir, options.taskId, clock);
  const ledger = new Ledger(blackboard, clock);

  let state = blackboard.loadState() ?? blackboard.initState(options.taskId);
  if (TERMINAL_STATES.has(state.state)) return state;

  const startedMs = Date.parse(state.startedAt);
  const deadlineMs = startedMs + GLOBAL_BUDGET.wallclockMs;

  /** R-OBS-01：每次转移写一条事件，含 from/to/guards/node/round/ts。 */
  const transition = (to: StateName, guards: Guards, step: Step, reason?: string): void => {
    // 以磁盘为准重新读取：节点执行期间可能刚写过 checkpoint（第一性原理 #3）
    const current = blackboard.loadState();
    if (current === null) {
      throw new Error(`state.json 缺失：${options.taskId}`);
    }
    const from = current.state;
    const nowIso = new Date(clock.now()).toISOString();
    state = { ...current, state: to, updatedAt: nowIso };
    blackboard.saveState(state);
    blackboard.appendEvent({
      v: 1,
      ts: nowIso,
      name: 'state.transition',
      taskId: options.taskId,
      node: step.node,
      round: FIRST_ROUND,
      from,
      to,
      guards,
      ...(reason === undefined ? {} : { reason }),
    });
  };

  for (const step of STEPS) {
    const definition = options.nodes.find((candidate) => candidate.name === step.node);
    if (definition === undefined) {
      throw new Error(`节点未装配：${step.node}`);
    }

    // 续跑时状态可能已在本步之后，只有处在直接前驱才补这一次转移
    if (state.state === step.from) {
      transition(step.enter, allPass(), step);
    }

    const result = await executeStep(
      step,
      definition,
      {
        taskId: options.taskId,
        topic: options.topic,
        round: FIRST_ROUND,
        blackboard,
        ledger,
        clock,
      },
      deadlineMs,
    );

    if (!result.ok) {
      transition('FAILED', result.guards, step, result.reason);
      return state;
    }

    if (step.next !== null && state.state === step.enter) {
      transition(step.next, result.guards, step);
    }
  }

  // 末节点（next === null）不触发转移，其 checkpoint 只在磁盘上；
  // 以磁盘态返回，避免调用方拿到缺最后一条 checkpoint 的旧快照（第一性原理 #3）。
  return blackboard.loadState() ?? state;
}

/**
 * 执行一步：幂等复用 → 预检守卫 → 跑节点 → 校验产出 → 落 checkpoint。
 * 幂等键 task_id + node + round 命中时直接复用，不重跑（架构 §8.2）。
 */
async function executeStep(
  step: Step,
  definition: NodeDefinition,
  ctx: NodeContext,
  deadlineMs: number,
): Promise<StepResult> {
  const { blackboard, clock, ledger } = ctx;
  // 磁盘态是事实：一次读取同时服务幂等判断与 checkpoint 回写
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

  // 守卫 2：预算（预扣检查在 Ledger 内做，这里只看是否还有余量）
  const budgetOk = !ledger.isExhausted(definition.name);
  // 守卫 4：全局 wallclock（架构 §9.1 第 4 道闸）
  const wallclockOk = clock.now() <= deadlineMs;

  if (!budgetOk) {
    return {
      ok: false,
      guards: { status: false, budget: false, schema: false, wallclock: wallclockOk },
      reason: '节点预算超限（降级阶梯属 M2，本阶段直接 FAILED）',
    };
  }
  if (!wallclockOk) {
    return {
      ok: false,
      guards: { status: false, budget: budgetOk, schema: false, wallclock: false },
      reason: '全局 wallclock 超限（FINALIZING 兜底属 M2，本阶段直接 FAILED）',
    };
  }

  let output: NodeOutput<unknown>;
  try {
    output = await definition.run({
      taskId: ctx.taskId,
      topic: ctx.topic,
      round: ctx.round,
      blackboard,
      ledger,
      clock,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      guards: { status: false, budget: budgetOk, schema: false, wallclock: wallclockOk },
      reason: `节点执行抛错：${message}`,
    };
  }

  // 守卫 1：节点状态（failed 走 §9.3；degraded 视为可继续）
  if (output.status === 'failed') {
    return {
      ok: false,
      guards: { status: false, budget: budgetOk, schema: false, wallclock: wallclockOk },
      reason: `节点返回 failed：${output.gaps?.join('; ') ?? '无缺口说明'}`,
    };
  }

  // 守卫 3：产出必须通过该节点的 Zod 契约
  const parsed = definition.dataSchema.safeParse(output.data);
  if (!parsed.success) {
    return {
      ok: false,
      guards: { status: true, budget: budgetOk, schema: false, wallclock: wallclockOk },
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
      },
    },
  });

  return {
    ok: true,
    guards: { status: true, budget: budgetOk, schema: true, wallclock: wallclockOk },
  };
}

