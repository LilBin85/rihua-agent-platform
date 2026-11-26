import { z } from 'zod';
import type { Blackboard, Clock } from './blackboard.js';
import {
  runHarnessStructuredTurn,
  type HarnessRetrySettingsOverride,
} from './harness/structured-turn.js';
import type { Ledger } from './ledger.js';
import type { LlmProvider, ModelTier, NodeName, NodeOutput } from './types.js';

/**
 * 通用 LLM 节点骨架（架构 §4.2 / §9.2 / §9.3）：
 * 统一委托 `runHarnessStructuredTurn` 在真实 Pi AgentSession + VirtualModel + 请求级预扣下执行，
 * 并在网络瞬态重试耗尽或预算耗尽时返回 `degraded` 信封 + 缺口声明（R-ERR-04 / R-BUD-05）；
 * 连续 3 次 Schema 校验失败仍返回 `failed`（R-ERR-03）。
 *
 * 本模块不碰 process.env / fetch / fs（R-NOD-04）：provider、账本、时钟全部注入。
 */

export interface LlmNodeRunOptions<T> {
  node: NodeName;
  provider: LlmProvider;
  ledger: Ledger;
  clock: Clock;
  /** 首选档位；第 3 次尝试会换到 strong（架构 §9.3「仍失败换强模型」）。 */
  tier: ModelTier;
  /** 角色与判断依据。 */
  system: string;
  /** 本次任务的具体输入。 */
  prompt: string;
  /** 唯一真源（R-TYP-02）：输出 JSON 用它校验，同时由它生成给模型的字段约束。 */
  schema: z.ZodType<T>;
  /** 可收缩的输入条目数（降级阶梯第 3 步用；无范围概念时省略）。 */
  scopeSize?: number;
  /** 可选黑板实例；缺省从 `ledger.blackboard` 获取。 */
  blackboard?: Blackboard;
  /** 可选轮次编号；缺省由执行器默认首轮。 */
  round?: number;
  /** 可选重试参数覆盖。 */
  retrySettings?: HarnessRetrySettingsOverride;
}

export async function runLlmNode<T>(options: LlmNodeRunOptions<T>): Promise<NodeOutput<T>> {
  return await runHarnessStructuredTurn<T>({
    ...options,
    blackboard: options.blackboard ?? options.ledger.blackboard,
    onCallOrBudgetFailure: 'degraded',
  });
}
