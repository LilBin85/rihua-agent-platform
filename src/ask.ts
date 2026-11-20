import { Blackboard, systemClock, type Clock } from './core/blackboard.js';
import type { PipelineLayout } from './core/pipeline.js';
import {
  ROUTE_DECISION_FILE,
  ROUTE_LAYOUT,
  buildRouteClarification,
  classifyByKeywords,
  classifyByLlm,
  type RouteDecision,
  type RouteIntent,
  type RouteLexicon,
  type RouteUsage,
} from './core/routing.js';
import type { Clarification } from './core/clarify.js';
import type { LlmProvider } from './core/types.js';

/**
 * 统一入口的应用层（M5.5-2）：业务词表 + 路由编排 + 路由事实落盘。
 *
 * 分层：`core/routing.ts` 只有算法与契约；这里放"哪些词算研究、哪些词算查数"，
 * 因为那是业务判断，不属于 core（R-LAY-01）。本模块只 import core，不 import 任何流水线，
 * 因此 index.ts 可以安全地引用它而不产生环。
 */

/** 统一入口的业务词表（唯一一处；新增说法改这里即可）。 */
export const ROUTE_LEXICON: RouteLexicon = {
  research: [
    '调研',
    '机会点',
    '机会',
    '痛点',
    '竞品',
    '改进方向',
    '产品方案',
    '需求分析',
    '洞察',
    '市场',
  ],
  chatbi: [
    '多少',
    '销量',
    '成交额',
    '销售额',
    '营收',
    '差评率',
    '平均评分',
    '评论数',
    '客单价',
    '订单量',
    '环比',
    '同比',
    '趋势',
    '占比',
    '排名',
    '各区域',
    '各品类',
    '各渠道',
  ],
};

export interface RouteOutcome {
  decision: RouteDecision;
  /** 只有走过 LLM 分类档位才有用量；调用方据此补记账本行（R-BUD-01）。 */
  usage: RouteUsage | null;
}

/** 会话追问沿用的置信度：低于关键词但高于阈值（这不是猜，是"同一会话同一任务"的连续性）。 */
const SESSION_HINT_CONFIDENCE = 0.8;

/**
 * 路由主入口：关键词唯一命中即分发；否则单次 cheap 模型分类；再不确定就转澄清。
 * 演示模式（无 provider）不调用模型，直接给"不确定"，保证零成本可复现。
 *
 * `sessionHint`（M5.5-3）：同一会话里"那华南呢"这类追问没有任何关键词，
 * 沿用上一轮所属流水线比重新猜更符合用户预期，也省一次模型调用。
 */
export async function routeInput(
  text: string,
  options: { provider?: LlmProvider; clock?: Clock; sessionHint?: RouteIntent } = {},
): Promise<RouteOutcome> {
  const keyword = classifyByKeywords(text, ROUTE_LEXICON);
  if (keyword !== null) return { decision: keyword, usage: null };

  if (options.sessionHint !== undefined && options.sessionHint !== 'uncertain') {
    return {
      decision: {
        intent: options.sessionHint,
        confidence: SESSION_HINT_CONFIDENCE,
        method: 'keyword',
        reason: `本会话上一轮属于${options.sessionHint === 'chatbi' ? '查数据' : '调研'}，这句话没有新的意图关键词，按追问沿用`,
        matched: [],
      },
      usage: null,
    };
  }

  if (options.provider === undefined) {
    return {
      decision: {
        intent: 'uncertain',
        confidence: 0,
        method: 'keyword',
        reason: '关键词无法唯一判定，且当前为演示模式（不调用模型）',
        matched: [],
      },
      usage: null,
    };
  }

  const classified = await classifyByLlm(
    { provider: options.provider, clock: options.clock },
    text,
  );
  if (classified === null) {
    return {
      decision: {
        intent: 'uncertain',
        confidence: 0,
        method: 'llm',
        reason: '意图分类调用失败或输出不合法，按不确定处理',
        matched: [],
      },
      usage: null,
    };
  }
  return { decision: classified.decision, usage: classified.usage };
}

/** 路由澄清任务的落盘形态（面板读它渲染可点选项）。 */
export interface RouteFile {
  taskId: string;
  input: string;
  route: RouteDecision;
  clarification?: Clarification;
}

export interface RecordRouteOptions {
  rootDir: string;
  taskId: string;
  input: string;
  /** 被选中的流水线名（写进 state.pipeline，与既有约定一致）。 */
  pipeline: string;
  layout: PipelineLayout;
  decision: RouteDecision;
  /** 路由模型调用的用量；null 表示关键词档位（无调用发生）。 */
  usage: RouteUsage | null;
  clock?: Clock;
  /** M5.5-3：所属会话与轮次（路由建 state 时一并写入，否则下游 initState 被跳过）。 */
  sessionId?: string;
  turn?: number;
}

/**
 * 在任务目录里补记路由事实：state.route + route/decision.json + 一条事件 + 一条账本行。
 *
 * 为什么由应用层补记：路由发生在任务目录建立之前，而账本/事件都必须落在任务里
 * （唯一事实源是 `tasks/<id>/`，裁决 #10）；先写事实再跑流水线，续跑时不再重复写。
 */
export function recordRoute(options: RecordRouteOptions): void {
  const clock = options.clock ?? systemClock;
  const blackboard = Blackboard.open(options.rootDir, options.taskId, options.layout, clock);
  if (blackboard.loadState() !== null) return; // 续跑：路由事实已存在

  const nowIso = new Date(clock.now()).toISOString();
  const state = blackboard.initState(options.taskId, {
    pipeline: options.pipeline,
    input: options.input,
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    ...(options.turn === undefined ? {} : { turn: options.turn }),
  });
  blackboard.saveState({ ...state, route: options.decision });
  blackboard.writeJson('route', ROUTE_DECISION_FILE, {
    taskId: options.taskId,
    input: options.input,
    route: options.decision,
  } satisfies RouteFile);
  blackboard.appendEvent({
    v: 1,
    ts: nowIso,
    name: 'route.decided',
    taskId: options.taskId,
    node: 'route',
    from: 'INPUT',
    to: state.state,
    guards: { status: true, budget: true, schema: true, wallclock: true },
    reason: options.decision.reason,
  });
  if (options.usage !== null) {
    blackboard.appendLedgerLine({
      ts: nowIso,
      node: 'route',
      type: 'llm',
      name: 'route.classify',
      tokens: options.usage.tokens,
      costCNY: options.usage.costCNY,
      latencyMs: options.usage.latencyMs,
      status: 'ok',
    });
  }
}

export interface ClarifyRouteOptions {
  rootDir: string;
  taskId: string;
  input: string;
  decision: RouteDecision;
  clock?: Clock;
}

/**
 * 不确定时的澄清任务：只落一条 CLARIFYING 终态记录 + 两个可点选项，不跑任何流水线。
 * 用户点选后由面板/CLI 带显式模式重新发起（与既有的 chatbi 澄清交互一致）。
 */
export function writeRouteClarification(options: ClarifyRouteOptions): Clarification {
  const clock = options.clock ?? systemClock;
  const clarification = buildRouteClarification(options.input, options.decision.reason);
  const blackboard = Blackboard.open(options.rootDir, options.taskId, ROUTE_LAYOUT, clock);
  const state = blackboard.initState(options.taskId, { pipeline: 'route', input: options.input });
  blackboard.saveState({
    ...state,
    state: 'CLARIFYING',
    route: options.decision,
  });
  blackboard.writeJson('route', ROUTE_DECISION_FILE, {
    taskId: options.taskId,
    input: options.input,
    route: options.decision,
    clarification,
  } satisfies RouteFile);
  blackboard.appendEvent({
    v: 1,
    ts: new Date(clock.now()).toISOString(),
    name: 'route.decided',
    taskId: options.taskId,
    node: 'route',
    from: 'INPUT',
    to: 'CLARIFYING',
    guards: { status: true, budget: true, schema: true, wallclock: true },
    reason: options.decision.reason,
  });
  return clarification;
}
