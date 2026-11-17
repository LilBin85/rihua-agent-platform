import { PLAN_FILE } from '../constants.js';
import { runLlmNode } from '../llm-node.js';
import { applySkills } from '../skills.js';
import type { LlmProvider, ModelTier } from '../models.js';
import type { NodeContext, NodeDefinition } from '../state-machine.js';
import { ResearchPlanSchema, type NodeOutput, type ResearchPlan } from '../types.js';

/**
 * PLANNING 节点（架构 §4.2 的 LLM 节点，架构 §2：Plan 用强档）。
 *
 * 真实模型调用 + Zod 校验重试全部交给 llm-node（架构 §9.3）；
 * 本节点只负责：给 system prompt（判断依据）、给命题、把通过的 plan 落盘。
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
].join('\n');

export interface PlanNodeOptions {
  provider: LlmProvider;
}

export function createPlanNode(options: PlanNodeOptions): NodeDefinition {
  // plan 当前在注入表里是空列表（架构 §7 只给 Scout/Analyst 配品类知识），这里仍走统一入口
  const system = applySkills('plan', PLAN_SYSTEM_PROMPT);

  return {
    name: 'plan',
    dataSchema: ResearchPlanSchema,
    async run(ctx: NodeContext): Promise<NodeOutput<ResearchPlan>> {
      const output = await runLlmNode({
        node: 'plan',
        provider: options.provider,
        ledger: ctx.ledger,
        clock: ctx.clock,
        tier: PLAN_TIER,
        system,
        prompt: `调研命题：${ctx.topic}`,
        schema: ResearchPlanSchema,
      });

      // 失败时不落盘：避免下游把一份半成品 plan.json 当成有效输入（第一性原理 #3）
      if (output.status !== 'failed' && output.data !== undefined) {
        ctx.blackboard.writeJson('plan', PLAN_FILE, output.data);
      }

      return output;
    },
  };
}
