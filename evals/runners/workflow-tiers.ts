import path from 'node:path';
import { runResearch, type NodeContext, type NodeDefinition } from '../../src/pipelines/rihua/state-machine.js';
import type { NodeOutput, TaskState } from '../../src/pipelines/rihua/types.js';
import { createAnalystNode } from '../../src/pipelines/rihua/nodes/analyst.js';
import { createCriticNode } from '../../src/pipelines/rihua/nodes/critic.js';
import { createDesignerNode } from '../../src/pipelines/rihua/nodes/designer.js';
import { createPlanNode } from '../../src/pipelines/rihua/nodes/plan.js';
import { createScoutNode, type ScoutToolset } from '../../src/pipelines/rihua/nodes/scout.js';
import { listReviews as queryReviews } from '../../src/mcp/rihua-data/data-source.js';
import { MemoryStore } from '../../src/pipelines/rihua/memory/store.js';
import { PLAN_FILE, REVIEWS_FILE } from '../../src/pipelines/rihua/constants.js';
import { ResearchPlanSchema, ReviewSchema, type Review } from '../../src/pipelines/rihua/types.js';
import type { LlmProvider } from '../../src/core/types.js';
import { EVAL_CONFIG, EVALS_TASKS_ROOT, evalTaskId } from './harness.js';

function createDatasetToolset(): ScoutToolset {
  return { listReviews: queryReviews };
}

interface WorkflowTierOptions {
  provider: LlmProvider;
  /** B 档注入固定脚本采集节点，C 档注入真 Scout agent loop（其余节点完全一致）。 */
  scoutNode: NodeDefinition;
}

/** B/C 共用装配：plan → scout → analyst → designer → critic。 */
async function runWorkflowTier(options: WorkflowTierOptions, tier: 'B' | 'C'): Promise<TaskState> {
  const memoryStore = new MemoryStore(path.resolve(process.cwd(), 'tasks'), `rihua-eval-${tier.toLowerCase()}`);
  return runResearch({
    rootDir: EVALS_TASKS_ROOT,
    taskId: evalTaskId(tier),
    topic: EVAL_CONFIG.topic,
    nodes: [
      createPlanNode({ provider: options.provider, memoryStore }),
      options.scoutNode,
      createAnalystNode({ provider: options.provider }),
      createDesignerNode({ provider: options.provider }),
      createCriticNode({ provider: options.provider }),
    ],
  });
}

/** C 档（本作品）：workflow 骨架 + Scout agent loop。 */
export async function runTierC(provider: LlmProvider): Promise<TaskState> {
  return runWorkflowTier(
    { provider, scoutNode: createScoutNode({ provider, toolset: createDatasetToolset() }) },
    'C',
  );
}

/**
 * B 档的固定脚本采集节点：无 agent loop、无模型调用，
 * 按 plan 的品类与目标条数顺序分页拉满数据集（架构 §10 的「纯 workflow」对照档）。
 */
export function createScriptedScoutNode(): NodeDefinition {
  const PAGE_SIZE = 50;
  return {
    name: 'scout',
    dataSchema: ReviewSchema.array(),
    async run(ctx: NodeContext): Promise<NodeOutput<Review[]>> {
      const startedMs = ctx.clock.now();
      const plan = ResearchPlanSchema.parse(ctx.blackboard.readJsonOf('plan', PLAN_FILE));
      const toolset = createDatasetToolset();

      const seen = new Set<string>();
      const reviews: Review[] = [];
      for (let offset = 0; offset < 1_000; offset += PAGE_SIZE) {
        const page = toolset.listReviews({ category: plan.scope.category, limit: PAGE_SIZE, offset });
        for (const item of page.items) {
          const parsed = ReviewSchema.safeParse(item);
          if (!parsed.success || seen.has(parsed.data.sourceId)) continue;
          seen.add(parsed.data.sourceId);
          reviews.push(parsed.data);
        }
        if (reviews.length >= plan.targetReviewCount || offset + page.items.length >= page.total) break;
      }
      ctx.blackboard.writeJsonl('scout', REVIEWS_FILE, reviews);

      const gaps = reviews.length === 0 ? ['固定脚本未采集到评论'] : [];
      return {
        node: 'scout',
        status: reviews.length === 0 ? 'degraded' : 'ok',
        usage: { tokens: 0, toolCalls: 0, costCNY: 0, wallclockMs: ctx.clock.now() - startedMs },
        data: reviews,
        ...(gaps.length > 0 ? { gaps } : {}),
      };
    },
  };
}

/** B 档：纯 workflow，采集由固定脚本完成，全程零模型采集调用。 */
export async function runTierB(provider: LlmProvider): Promise<TaskState> {
  return runWorkflowTier({ provider, scoutNode: createScriptedScoutNode() }, 'B');
}
