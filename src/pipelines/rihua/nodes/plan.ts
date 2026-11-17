import { PLAN_FILE } from '../constants.js';
import type { NodeDefinition, NodeContext } from '../state-machine.js';
import { ResearchPlanSchema, type NodeOutput, type ResearchPlan } from '../types.js';

/**
 * PLANNING 节点（架构 §4.2 的 LLM 节点）。
 *
 * M1-B 是占位实现：不接真 LLM，按命题生成确定性的 plan（用于验证
 * 「命题 → plan.json」这一段链路与幂等/续跑）。真实 LLM 调用与 Zod 纠错重试在 M2 接入。
 */

/** 占位档位：架构 §4.2 示例值 200；M2 由 Plan 节点按命题给出。 */
const DEMO_TARGET_REVIEW_COUNT = 200;

const DEMO_SCOPE = {
  category: '洗衣凝珠',
  region: '全国',
  audience: '年轻家庭',
} as const;

const DEMO_DELIVERABLES = ['insights', 'prd', 'review-report'] as const;

function buildPlan(topic: string): ResearchPlan {
  return {
    topic,
    scope: { ...DEMO_SCOPE },
    // M1 只用本地数据集（任务包禁止项：本阶段不接 web_search）
    dataSources: ['dataset'],
    targetReviewCount: DEMO_TARGET_REVIEW_COUNT,
    deliverables: [...DEMO_DELIVERABLES],
  };
}

export function createPlanNode(): NodeDefinition {
  return {
    name: 'plan',
    dataSchema: ResearchPlanSchema,
    run(ctx: NodeContext): Promise<NodeOutput<ResearchPlan>> {
      const startedMs = ctx.clock.now();
      const plan = buildPlan(ctx.topic);
      ctx.blackboard.writeJson('plan', PLAN_FILE, plan);

      return Promise.resolve({
        node: 'plan',
        status: 'ok',
        data: plan,
        usage: ctx.ledger.usageOf('plan', ctx.clock.now() - startedMs),
        gaps: ['PLANNING 为 M1-B 占位实现：scope 为固定示例值，真实解析与 LLM 调用在 M2 接入'],
      });
    },
  };
}
