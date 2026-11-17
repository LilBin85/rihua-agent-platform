import { z } from 'zod';
import { PLAN_FILE, REVIEWS_FILE } from '../constants.js';
import type { NodeContext, NodeDefinition } from '../state-machine.js';
import {
  ResearchPlanSchema,
  ReviewSchema,
  type NodeOutput,
  type Review,
} from '../types.js';

/**
 * Scout 节点（架构 §5.1 的 Agent 节点）。
 *
 * M1-B 是假 Scout：固定返回 3 条假评论并落 raw/reviews.jsonl，
 * 用来验证「COLLECTING → reviews.jsonl 落库」与幂等/续跑。
 * 真 agent loop 与四道闸在 M1-D 落地（本文件是它唯一允许改动的节点文件）。
 */

/** 3 条确定性假评论：sourceId 供溯源（架构 §3），无 PII。 */
const FAKE_REVIEW_TEMPLATE = [
  { sourceId: 'fake-jd-0001', platform: 'jd', rating: 5, text: '留香持久，一颗够洗一桶。' },
  { sourceId: 'fake-tmall-0002', platform: 'tmall', rating: 2, text: '外膜偶尔不溶解，衣服上会粘到。' },
  { sourceId: 'fake-jd-0003', platform: 'jd', rating: 4, text: '价格比洗衣液贵，活动时囤比较划算。' },
] as const;

function buildReviews(category: string): Review[] {
  return FAKE_REVIEW_TEMPLATE.map((item) => ({ ...item, category }));
}

export function createFakeScoutNode(): NodeDefinition {
  return {
    name: 'scout',
    dataSchema: z.array(ReviewSchema),
    async run(ctx: NodeContext): Promise<NodeOutput<Review[]>> {
      const startedMs = ctx.clock.now();

      // 上游产物从磁盘读（第一性原理 #3：磁盘态是事实），不靠内存传递
      const rawPlan = ctx.blackboard.readJsonOf('plan', PLAN_FILE);
      const plan = ResearchPlanSchema.parse(rawPlan);
      const reviews = buildReviews(plan.scope.category);

      // 落库是一次真实 tool 调用，走预扣 → 提交；失败必须回滚（R-BUD-03）
      const reservation = ctx.ledger.reserve({
        node: 'scout',
        type: 'tool',
        name: 'save_batch',
        tokens: 0,
        costCNY: 0,
      });
      try {
        ctx.blackboard.writeJsonl('scout', REVIEWS_FILE, reviews);
      } catch (error) {
        ctx.ledger.rollback(reservation);
        throw error;
      }
      ctx.ledger.commit(reservation);

      return {
        node: 'scout',
        status: 'ok',
        data: reviews,
        usage: ctx.ledger.usageOf('scout', ctx.clock.now() - startedMs),
        gaps: ['Scout 为 M1-B 占位实现：固定返回 3 条假评论，真 agent loop 与四道闸在 M1-D 接入'],
      };
    },
  };
}
