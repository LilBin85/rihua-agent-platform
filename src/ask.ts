import { Blackboard, systemClock, type Clock } from './core/blackboard.js';
import type { PipelineLayout } from './core/pipeline.js';
import {
  ROUTE_DECISION_FILE,
  ROUTE_LAYOUT,
  RouteRefusalSchema,
  buildRouteClarification,
  classifyByKeywords,
  classifyByLlm,
  type RouteAccountingContext,
  type RouteDecision,
  type RouteIntent,
  type RouteLexicon,
  type RouteRefusal,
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
  outOfScope: [
    '你好',
    '您好',
    '早上好',
    '下午好',
    '晚上好',
    '嗨',
    '你是谁',
    '你能做什么',
    '介绍一下你自己',
    '讲个笑话',
    '聊聊天',
    '天气',
    '写代码',
    '写一段代码',
    '写个脚本',
    '帮我写程序',
    '翻译成',
    '菜谱',
    '旅游攻略',
    '股票',
    '彩票',
    '算命',
  ],
};

export interface RouteOutcome {
  decision: RouteDecision;
  /** 只有走过 LLM 分类档位才有用量；调用方据此补记账本行（R-BUD-01）。 */
  usage: RouteUsage | null;
  /** 已由 RequestBudget 包装器写入账本时为 true，recordRoute 据此避免重复补记。 */
  settledInLedger?: boolean;
}

/** 会话追问沿用的置信度：低于关键词但高于阈值（这不是猜，是"同一会话同一任务"的连续性）。 */
const SESSION_HINT_CONFIDENCE = 0.8;

/** 沿用上一轮的结论（演示模式，或真实模式下模型不可用时的安全回退）。 */
function inheritedDecision(intent: RouteIntent, reason: string): RouteDecision {
  return {
    intent,
    confidence: SESSION_HINT_CONFIDENCE,
    method: 'keyword',
    reason: `${reason}（上一轮属于${intent === 'chatbi' ? '查数据' : '调研'}）`,
    matched: [],
  };
}

const CAUSAL_WORDS = ['为什么', '什么原因', '原因是什么', '原因分析', '归因'] as const;
const CAUSAL_METRICS = ['差评率', '销量', '成交额', '销售额', '营收', '平均评分', '评论数', '客单价', '订单量'] as const;

function classifyCausalQuestion(text: string): RouteDecision | null {
  const cause = CAUSAL_WORDS.find((word) => text.includes(word));
  const metric = CAUSAL_METRICS.find((word) => text.includes(word));
  if (cause === undefined || metric === undefined) return null;
  return {
    intent: 'research',
    confidence: 0.95,
    method: 'keyword',
    reason: `命中归因提问（${cause}）与指标（${metric}）：需要解释原因，按调研处理`,
    matched: [cause, metric],
  };
}

/**
 * 路由主入口（四级递进，成本递增）：
 *   ① 归因提问且带指标名 → 调研（零成本，"为什么华东差评率最高"不是再查一次）；
 *   ② 关键词唯一命中 → 直接分发（零成本）；
 *   ③ 真实模式：把本轮输入与最近几轮上文一起交给 cheap 模型判断——
 *      "那华北呢"会沿用查数，"为什么最高"会改判调研；
 *   ④ 演示模式不调用模型：有上一轮就沿用，否则转澄清，不瞎猜。
 * 真实模式下模型不可用（报错/输出不合法）时回退到上一轮意图，避免把追问丢成澄清。
 */
export async function routeInput(
  text: string,
  options: {
    provider?: LlmProvider;
    clock?: Clock;
    sessionHint?: RouteIntent;
    /** 最近几轮的渲染块（core/session.ts 的 renderSessionBlock 结果）。 */
    sessionContext?: string;
    accounting?: RouteAccountingContext;
  } = {},
): Promise<RouteOutcome> {
  const causal = classifyCausalQuestion(text);
  if (causal !== null) return { decision: causal, usage: null };

  const keyword = classifyByKeywords(text, ROUTE_LEXICON);
  if (keyword !== null) return { decision: keyword, usage: null };

  const hint =
    options.sessionHint === undefined ||
    options.sessionHint === 'uncertain' ||
    options.sessionHint === 'out_of_scope'
      ? undefined
      : options.sessionHint;

  if (options.provider !== undefined) {
    const classified = await classifyByLlm(
      {
        provider: options.provider,
        ...(options.clock === undefined ? {} : { clock: options.clock }),
        ...(options.sessionContext === undefined ? {} : { sessionContext: options.sessionContext }),
        ...(options.accounting === undefined ? {} : { accounting: options.accounting }),
      },
      text,
    );
    if (classified !== null) {
      return {
        decision: classified.decision,
        usage: classified.usage,
        ...(classified.settledInLedger === true ? { settledInLedger: true } : {}),
      };
    }
    if (hint !== undefined) {
      return { decision: inheritedDecision(hint, '模型分类调用失败，按本会话上一轮沿用'), usage: null };
    }
    return {
      decision: {
        intent: 'uncertain',
        confidence: 0,
        method: 'llm',
        reason: '意图分类调用失败或输出不合法，且没有可沿用的上一轮，按不确定处理',
        matched: [],
      },
      usage: null,
    };
  }

  if (hint !== undefined) {
    return { decision: inheritedDecision(hint, '演示模式不调用模型，按本会话上一轮沿用'), usage: null };
  }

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

/** 路由澄清 / 范围引导任务的落盘形态（面板读它渲染可点选项或引导示例）。 */
export interface RouteFile {
  taskId: string;
  input: string;
  route: RouteDecision;
  clarification?: Clarification;
  refusal?: RouteRefusal;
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
  /** 若请求预算包装器已完成路由分类落账，则不再重复写账本行。 */
  settledInLedger?: boolean;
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
  const alreadySettled =
    options.settledInLedger === true ||
    blackboard.readLedgerLines().some((line) => line.node === 'route' && line.attemptId !== undefined);
  if (options.usage !== null && !alreadySettled) {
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
  sessionId?: string;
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
  const state = blackboard.initState(options.taskId, {
    pipeline: 'route',
    input: options.input,
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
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
  blackboard.saveState({ ...state, state: 'CLARIFYING', route: options.decision });
  return clarification;
}

/** 构造日化垂类能力边界的礼貌拒答与示例引导（业务文案留应用层，不污染 core/）。 */
export function buildRouteRefusal(reason: string): RouteRefusal {
  return RouteRefusalSchema.parse({
    title: '该问题暂不在当前工作台的服务范围内',
    message:
      '我目前专注于日化业务的数据问答与产品调研分析，暂不处理日常闲聊或跨领域通用问题。你可以直接点击下方示例开始体验：',
    reason,
    suggestions: [
      { label: '查品类销量', prompt: '2025年各品类销量是多少', kind: 'chatbi' },
      { label: '查凝珠成交额', prompt: '2025年洗衣凝珠卖了多少钱', kind: 'chatbi' },
      { label: '看成交额趋势', prompt: '2025年成交额环比趋势', kind: 'chatbi' },
      { label: '做产品机会调研', prompt: '洗衣凝珠在年轻家庭市场的产品机会', kind: 'research' },
    ],
  });
}

/**
 * 超出垂类范围时的拒答引导任务：落盘 DONE 终态与引导示例，不跑下游业务流水线。
 */
export function writeRouteRefusal(options: ClarifyRouteOptions): RouteRefusal {
  const clock = options.clock ?? systemClock;
  const refusal = buildRouteRefusal(options.decision.reason);
  const blackboard = Blackboard.open(options.rootDir, options.taskId, ROUTE_LAYOUT, clock);
  const state = blackboard.initState(options.taskId, {
    pipeline: 'route',
    input: options.input,
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
  });
  blackboard.writeJson('route', ROUTE_DECISION_FILE, {
    taskId: options.taskId,
    input: options.input,
    route: options.decision,
    refusal,
  } satisfies RouteFile);
  blackboard.appendEvent({
    v: 1,
    ts: new Date(clock.now()).toISOString(),
    name: 'route.decided',
    taskId: options.taskId,
    node: 'route',
    from: 'INPUT',
    to: 'DONE',
    guards: { status: true, budget: true, schema: true, wallclock: true },
    reason: options.decision.reason,
  });
  blackboard.saveState({ ...state, state: 'DONE', route: options.decision });
  return refusal;
}
