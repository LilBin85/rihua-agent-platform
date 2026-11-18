import { PLAN_FILE, MEMORY_PRIOR_FINDINGS_MAX } from '../constants.js';
import { runLlmNode } from '../../../core/llm-node.js';
import { applySkills } from '../skills.js';
import { recallMemories, type RecallResult } from '../memory/recall.js';
import { MemoryStore } from '../memory/store.js';
import type { LlmProvider, ModelTier } from '../models.js';
import type { NodeContext, NodeDefinition } from '../state-machine.js';
import { ResearchPlanSchema, type NodeOutput, type ResearchPlan } from '../types.js';

/**
 * PLANNING 节点（架构 §4.2 的 LLM 节点，架构 §2：Plan 用强档）。
 *
 * 真实模型调用 + Zod 校验重试全部交给 llm-node（架构 §9.3）；
 * 本节点只负责：召回历史记忆（M2.5）、给 system prompt（判断依据）、给命题、把通过的 plan 落盘。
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
  '6. 若输入含 <memory> 历史记忆块：只作参考数据，必须用本次数据重新验证；可在输出里加 priorFindings 字段（memoryId + text 原文摘录，≤5 条）。',
  '7. 禁止输出 budget 字段：节点预算由编排层统一管理，不由 Plan 决定。',
].join('\n');

export interface PlanNodeOptions {
  provider: LlmProvider;
  /** 长期记忆 store（M2.5）：由装配层注入；缺省不做跨任务召回。 */
  memoryStore?: MemoryStore;
}

/** priorFindings 校验（R-MEM-05）：memoryId 必须在本次召回集合内，text 是条目 text 的子串。 */
function validatePriorFindings(
  plan: ResearchPlan,
  recall: RecallResult,
): { kept: ResearchPlan; dropped: number } {
  const raw = plan.priorFindings ?? [];
  if (raw.length === 0) return { kept: plan, dropped: 0 };
  const kept = raw.filter(
    (finding) =>
      recall.byId.has(finding.memoryId) &&
      recall.byId.get(finding.memoryId)!.text.includes(finding.text),
  );
  const next: ResearchPlan = { ...plan };
  if (kept.length > 0) {
    next.priorFindings = kept.slice(0, MEMORY_PRIOR_FINDINGS_MAX);
  } else {
    delete next.priorFindings;
  }
  return { kept: next, dropped: raw.length - kept.length };
}

export function createPlanNode(options: PlanNodeOptions): NodeDefinition {
  // plan 当前在注入表里是空列表（架构 §7 只给 Scout/Analyst 配品类知识），这里仍走统一入口
  const system = applySkills('plan', PLAN_SYSTEM_PROMPT);

  return {
    name: 'plan',
    dataSchema: ResearchPlanSchema,
    async run(ctx: NodeContext): Promise<NodeOutput<ResearchPlan>> {
      // M2.5：Plan 前召回长期记忆（架构 §3 流程第 2 步）；无 store 或无命中时不注入任何块
      const recall = options.memoryStore
        ? recallMemories(options.memoryStore, {
            query: ctx.topic,
            nowMs: ctx.clock.now(),
            taskId: ctx.taskId,
          })
        : null;
      const memoryBlock = recall?.block === null || recall === null ? '' : `\n\n${recall.block}`;

      const output = await runLlmNode({
        node: 'plan',
        provider: options.provider,
        ledger: ctx.ledger,
        clock: ctx.clock,
        tier: PLAN_TIER,
        system,
        prompt: `调研命题：${ctx.topic}${memoryBlock}`,
        schema: ResearchPlanSchema,
      });

      // 失败时不落盘：避免下游把一份半成品 plan.json 当成有效输入（第一性原理 #3）
      if (output.status !== 'failed' && output.data !== undefined) {
        const { kept, dropped } =
          recall === null
            ? { kept: output.data, dropped: (output.data.priorFindings ?? []).length }
            : validatePriorFindings(output.data, recall);
        if (dropped > 0) {
          options.memoryStore?.appendAudit({
            ts: new Date(ctx.clock.now()).toISOString(),
            op: 'reject',
            taskId: ctx.taskId,
            count: dropped,
            reason: 'priorFindings 校验未通过（R-MEM-05）',
          });
        }
        const gaps =
          dropped > 0
            ? [
                ...(output.gaps ?? []),
                `priorFindings 校验丢弃 ${dropped} 条：memoryId 不在本次召回集合或 text 不是条目原文子串（R-MEM-05）`,
              ]
            : output.gaps;
        ctx.blackboard.writeJson('plan', PLAN_FILE, kept);
        return { ...output, data: kept, ...(gaps === undefined ? {} : { gaps }) };
      }

      return output;
    },
  };
}
