import { PLAN_FILE } from '../constants.js';
import type { RequestBudgetAttemptRecord } from '../../../core/harness/request-budget.js';
import {
  runHarnessStructuredTurn,
  type HarnessRetrySettingsOverride,
} from '../../../core/harness/structured-turn.js';
import { applySkills, type CustomSkillInjection } from '../skills.js';
import { detectTopicAmbiguity } from '../clarify.js';
import { recallMemories } from '../memory/recall.js';
import { MemoryStore } from '../memory/store.js';
import type { LlmProvider, ModelTier } from '../models.js';
import type { NodeContext, NodeDefinition } from '../state-machine.js';
import {
  PlanModelOutputSchema,
  PlanNodeOutputSchema,
  ResearchPlanSchema,
  isClarification,
  type NodeOutput,
  type PlanModelOutput,
  type PlanNodeOutput,
} from '../types.js';

/**
 * PLANNING 节点（架构 §4.2 的 LLM 节点，架构 §2：Plan 用强档；M7-1 切换至 Pi AgentSession）。
 *
 * 真实 Pi AgentSession 调用 + 请求预算预扣 + 至多 3 次显式 Schema 纠错由 `runHarnessStructuredTurn` 托管；
 * 本节点负责：前置澄清拦截、召回历史记忆（M2.5）、装配判断依据并落盘 `plan.json`。
 *
 * M8-1：删除 `priorFindings`（全仓无下游消费者，R-SIM-02）。记忆只作为 prompt 数据块注入，
 * 由模型在本次数据上重新验证；召回门槛见 `memory/recall.ts`。
 */

/** Plan 决定全局拆解质量，用强档（架构 §2）。 */
const PLAN_TIER: ModelTier = 'strong';

const PLAN_SYSTEM_PROMPT = [
  '你是产品调研流水线里的规划节点（Plan）。',
  '职责：把用户的调研命题拆解成一份可执行的研究计划，供下游采集与分析节点使用。',
  '规则：',
  '1. scope.category 取命题中的品类名（如「洗衣凝珠」）；region 与 audience 依据命题推断，命题未提及时用「全国」「大众消费者」。',
  '2. dataSources 本阶段只允许 "dataset"（本地模拟评论数据集；web_search 未接入）。',
  '3. targetReviewCount 取 100 到 300 之间的整数，默认 200。',
  '4. deliverables 从 ["insights", "prd", "review-report"] 中按命题选取，至少一项。',
  '5. topic 原样使用用户给出的调研命题。',
  '6. 若输入含 <memory> 历史记忆块：只作参考数据，必须用本次数据重新验证。',
  '7. 禁止输出 budget 字段：节点预算由编排层统一管理，不由 Plan 决定。',
].join('\n');

export interface PlanNodeOptions {
  provider: LlmProvider;
  /** 长期记忆 store（M2.5）：由装配层注入；缺省不做跨任务召回。 */
  memoryStore?: MemoryStore;
  /** M5.5-3：本会话已确定的品类（跨轮推断，有它就不重复澄清，Plan 直接用）。 */
  priorCategory?: string;
  customSkills?: readonly CustomSkillInjection[];
  /** 测试专用注入点：覆盖重试退避或观测单次尝试结算记录。 */
  retrySettings?: HarnessRetrySettingsOverride;
  onAttemptComplete?: (record: RequestBudgetAttemptRecord) => void;
}

export function createPlanNode(options: PlanNodeOptions): NodeDefinition {
  // plan 当前在注入表里是空列表（架构 §7 只给 Scout/Analyst 配品类知识），这里仍走统一入口
  const system = applySkills('plan', PLAN_SYSTEM_PROMPT, undefined, options.customSkills);

  return {
    name: 'plan',
    dataSchema: PlanNodeOutputSchema,
    async run(ctx: NodeContext): Promise<NodeOutput<PlanNodeOutput>> {
      // M5-2：命题没指明数据集覆盖的品类时，先出选项澄清，不调用模型（避免 Plan 猜品类）
      // M5.5-3：但若本会话上一轮已确定品类，就不再重复问
      const clarification = detectTopicAmbiguity(ctx.topic, options.priorCategory);
      if (clarification !== null) {
        ctx.blackboard.writeJson('plan', PLAN_FILE, clarification);
        return {
          node: 'plan',
          status: 'ok',
          usage: ctx.ledger.usageOf('plan', 0),
          data: clarification,
        };
      }

      // M2.5：Plan 前召回长期记忆（架构 §3 流程第 2 步）；无 store 或无命中时不注入任何块。
      // M8-1：命题没写品类时用会话已定品类兜底，避免「那凝珠呢」这类追问召回 0 条。
      const recall = options.memoryStore
        ? recallMemories(options.memoryStore, {
            query: ctx.topic,
            nowMs: ctx.clock.now(),
            taskId: ctx.taskId,
            ...(options.priorCategory === undefined
              ? {}
              : { categoryHint: options.priorCategory }),
          })
        : null;
      const memoryBlock = recall?.block === null || recall === null ? '' : `\n\n${recall.block}`;
      // M5.5-3：会话上文只作参考数据；品类线索让 Plan 在"上一轮已定品类"时不必再猜
      const sessionBlock = ctx.sessionContext === undefined ? '' : `\n\n${ctx.sessionContext}`;
      if (ctx.sessionContext !== undefined) {
        // M5.5-3：带上了本会话上文时发一条事件（面板可见"这一轮参考了前几轮"）
        ctx.blackboard.appendEvent({
          v: 1,
          ts: new Date(ctx.clock.now()).toISOString(),
          name: 'session.context',
          taskId: ctx.taskId,
          node: 'plan',
          round: ctx.round,
          from: 'PLANNING',
          to: 'PLANNING',
          guards: { status: true, budget: true, schema: true, wallclock: true },
          reason: `注入了本会话上文（${ctx.sessionContext.split('\n').length} 行）${options.priorCategory === undefined ? '' : '，并沿用上一轮品类'}`,
        });
      }
      const categoryHint =
        options.priorCategory === undefined ? '' : `\n品类线索：${options.priorCategory}`;

      const output = await runHarnessStructuredTurn<PlanModelOutput>({
        node: 'plan',
        provider: options.provider,
        blackboard: ctx.blackboard,
        ledger: ctx.ledger,
        clock: ctx.clock,
        round: ctx.round,
        tier: PLAN_TIER,
        system,
        prompt: `调研命题：${ctx.topic}${categoryHint}${memoryBlock}${sessionBlock}`,
        schema: PlanModelOutputSchema,
        ...(options.retrySettings === undefined ? {} : { retrySettings: options.retrySettings }),
        ...(options.onAttemptComplete === undefined
          ? {}
          : { onAttemptComplete: options.onAttemptComplete }),
      });

      // 失败时不落盘：避免下游把一份半成品 plan.json 当成有效输入（第一性原理 #3）
      if (output.status === 'failed' || output.data === undefined) {
        return {
          node: 'plan',
          status: 'failed',
          usage: output.usage,
          ...(output.gaps === undefined ? {} : { gaps: output.gaps }),
        };
      }

      if (isClarification(output.data)) {
        ctx.blackboard.writeJson('plan', PLAN_FILE, output.data);
        return {
          node: 'plan',
          status: output.status,
          usage: output.usage,
          data: output.data,
          ...(output.gaps === undefined ? {} : { gaps: output.gaps }),
        };
      }

      const persistedPlan = ResearchPlanSchema.parse(output.data);
      ctx.blackboard.writeJson('plan', PLAN_FILE, persistedPlan);
      return {
        node: 'plan',
        status: output.status,
        usage: output.usage,
        data: persistedPlan,
        ...(output.gaps === undefined ? {} : { gaps: output.gaps }),
      };
    },
  };
}
