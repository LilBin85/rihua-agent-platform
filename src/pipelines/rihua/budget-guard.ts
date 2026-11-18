import {
  BUDGET_WARNING_RATIO,
  CONTEXT_MAX_CHARS,
  GLOBAL_BUDGET,
  NODE_BUDGETS,
  SCOPE_MAX_ITEMS,
  type Budget,
} from './constants.js';
import type { ModelTier } from './models.js';
import type { NodeName, PlanBudget } from './types.js';

/**
 * 预算四步降级阶梯（架构 §9.2，R-BUD-04/05）。
 *
 * 80% 预警、100% 触发：
 *   1. 模型降档：strong → cheap（`applyModelDowngrade`）
 *   2. 上下文截断：超长输入只保留任务关键段（`truncateContext`）
 *   3. 范围收缩：只保留最重要的 N 项（`shrinkScope`）
 *   4. 立即收尾：不再发起调用，产出 degraded + gaps（`shouldFinishEarly`）
 *
 * 本模块是纯函数，不做 IO；阈值全部来自 constants（R-TYP-04）。
 */

/** 参与预算水位的三个可累计维度（wallclock 由状态机单独守卫）。 */
export type BudgetDimension = 'tokens' | 'toolCalls' | 'llmCalls';
export type BudgetLevel = 'ok' | 'warning' | 'exceeded';
export type DegradationStep =
  | 'model-downgrade'
  | 'context-truncate'
  | 'scope-reduce'
  | 'immediate-finish';

export interface BudgetUsage {
  tokens: number;
  toolCalls: number;
  llmCalls: number;
}

export interface BudgetStatus {
  /** 各维度使用率的最大值（0 起点，可 >1）。 */
  ratio: number;
  level: BudgetLevel;
  /** 使用率最高的维度；0 额度维度不参与（代码节点）。 */
  dimension: BudgetDimension | null;
}

const COUNTED_DIMENSIONS: readonly BudgetDimension[] = ['tokens', 'toolCalls', 'llmCalls'];

/**
 * 预算水位：按维度取最大使用率。
 * 0 额度维度视为「该维度不参与」（如 finalize 代码节点），不制造 0/0 的假超限。
 */
export function evaluateBudget(usage: BudgetUsage, limit: Budget): BudgetStatus {
  let ratio = 0;
  let dimension: BudgetDimension | null = null;
  for (const dim of COUNTED_DIMENSIONS) {
    const dimensionLimit = limit[dim];
    if (dimensionLimit === 0) continue;
    const value = usage[dim] / dimensionLimit;
    if (value > ratio) {
      ratio = value;
      dimension = dim;
    }
  }
  const level: BudgetLevel =
    ratio >= 1 ? 'exceeded' : ratio >= BUDGET_WARNING_RATIO ? 'warning' : 'ok';
  return { ratio, level, dimension };
}

/** 第 4 步的触发判据：预算真正耗尽（≥100%）时任何新调用都不该发起。 */
export function shouldFinishEarly(status: BudgetStatus): boolean {
  return status.level === 'exceeded';
}

/** 降级阶梯 1：模型降档（strong → cheap；cheap 已是最低档则原地不变）。 */
export function applyModelDowngrade(tier: ModelTier): ModelTier {
  return tier === 'strong' ? 'cheap' : tier;
}

/** 降级阶梯 2：上下文截断，保留头部（任务描述与关键输入），尾部加省略标记。 */
export function truncateContext(text: string, maxChars: number = CONTEXT_MAX_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n\n【降级：上下文已截断，仅保留前 ${maxChars} 字】`;
}

/** 降级阶梯 3：范围收缩，只保留前 maxItems 项（调用方按重要性排好序）。 */
export function shrinkScope<T>(items: readonly T[], maxItems: number = SCOPE_MAX_ITEMS): T[] {
  return items.slice(0, maxItems);
}

/**
 * 把四步阶梯应用到一次 LLM 调用上：
 * - warning：依次尝试第 1/2/3 步（各自有触发条件），返回降级后的调用参数；
 * - exceeded：只走第 4 步（不再发起调用）。
 */
export interface LadderInput {
  status: BudgetStatus;
  tier: ModelTier;
  prompt: string;
  /** 本次输入的可收缩条目数（如聚类数）；undefined 表示该调用没有范围概念。 */
  scopeSize?: number;
}

export interface LadderResult {
  tier: ModelTier;
  prompt: string;
  /** 需要收缩时给调用方的条目上限；null 表示不收缩。 */
  scopeLimit: number | null;
  steps: DegradationStep[];
  finish: boolean;
}

export function applyBudgetLadder(input: LadderInput): LadderResult {
  if (shouldFinishEarly(input.status)) {
    return {
      tier: input.tier,
      prompt: input.prompt,
      scopeLimit: null,
      steps: ['immediate-finish'],
      finish: true,
    };
  }

  if (input.status.level !== 'warning') {
    return {
      tier: input.tier,
      prompt: input.prompt,
      scopeLimit: null,
      steps: [],
      finish: false,
    };
  }

  const steps: DegradationStep[] = [];
  const tier = applyModelDowngrade(input.tier);
  steps.push('model-downgrade');

  const prompt = truncateContext(input.prompt);
  if (prompt !== input.prompt) steps.push('context-truncate');

  let scopeLimit: number | null = null;
  if (input.scopeSize !== undefined && input.scopeSize > SCOPE_MAX_ITEMS) {
    scopeLimit = SCOPE_MAX_ITEMS;
    steps.push('scope-reduce');
  }

  return { tier, prompt, scopeLimit, steps, finish: false };
}

/** 降级步骤的中文说明（写进 gaps，保证降级对下游可见，R-BUD-05）。 */
export function describeDegradation(step: DegradationStep): string {
  switch (step) {
    case 'model-downgrade':
      return '降级阶梯 1：模型降档（strong → cheap）';
    case 'context-truncate':
      return '降级阶梯 2：上下文截断（超长输入只保留任务关键段）';
    case 'scope-reduce':
      return `降级阶梯 3：范围收缩（只保留最重要的 ${SCOPE_MAX_ITEMS} 项）`;
    case 'immediate-finish':
      return '降级阶梯 4：预算耗尽，立即收尾（不再发起新的模型调用）';
  }
}

function clampToGlobal(value: number, globalLimit: number): number {
  return Math.min(value, globalLimit);
}

/**
 * 合并 plan.json 的节点预算覆盖（R-BUD-06）：
 * - 只覆盖节点上限，且每个维度都被全局硬上限钳制；
 * - 全局上限本身永远来自常量，plan.json 无法改动。
 */
export function resolveBudgets(
  planBudget: PlanBudget | undefined,
  defaults: Record<NodeName, Budget> = NODE_BUDGETS,
): Record<NodeName, Budget> {
  const resolved: Record<NodeName, Budget> = { ...defaults };
  if (planBudget === undefined) return resolved;

  for (const [rawNode, override] of Object.entries(planBudget)) {
    const node = rawNode as NodeName;
    const base = resolved[node];
    if (base === undefined || override === undefined) continue;
    resolved[node] = {
      tokens: clampToGlobal(override.tokens ?? base.tokens, GLOBAL_BUDGET.tokens),
      toolCalls: clampToGlobal(override.toolCalls ?? base.toolCalls, GLOBAL_BUDGET.toolCalls),
      llmCalls: clampToGlobal(override.llmCalls ?? base.llmCalls, GLOBAL_BUDGET.llmCalls),
      wallclockMs: clampToGlobal(override.wallclockMs ?? base.wallclockMs, GLOBAL_BUDGET.wallclockMs),
    };
  }
  return resolved;
}
