import {
  MEMORY_WRITER_INPUT_TOKENS,
  MEMORY_WRITER_MAX_CANDIDATES,
  MEMORY_RESULT_FILE,
  REVIEWS_FILE,
  nodeOutputFile,
} from '../constants.js';
import { estimateTokens } from '../../../core/context-budget.js';
import { runLlmNode } from '../../../core/llm-node.js';
import { memoryIdOf, type MemoryStore } from './store.js';
import { validateCandidates } from './validate.js';
import type { Clock } from '../../../core/blackboard.js';
import type { Ledger } from '../../../core/ledger.js';
import type { LlmProvider, ModelTier } from '../models.js';
import {
  MemoryCandidateListSchema,
  MemoryWriteResultSchema,
  type MemoryEntry,
  type MemoryWriteResult,
  type NodeOutput,
  ResearchPlanSchema,
} from '../types.js';
import type { Blackboard } from '../../../core/blackboard.js';

/**
 * MemoryWriter（M2.5-3 / 架构 §8.3 写入路径）：任务 DONE 后由编排层调用（R-MEM-02）。
 *
 * LLM 只产出候选（cheap 档一次调用，走 runLlmNode 的校验重试与 memory 预算档）；
 * 来源白名单 / 路径穿越 / PII / sourceIds 存在性 / 置信度全部由代码校验（R-MEM-01，裁决 #18）；
 * 合并与时态失效归 store；结果落 memory/result.json + audit，失败不改任务终态（R-MEM-06）。
 *
 * 本函数按契约不抛异常：所有失败都转成 status=failed + reason + audit。
 */

const WRITER_TIER: ModelTier = 'cheap';

const WRITER_SYSTEM_PROMPT = [
  '你是产品调研流水线的记忆写入器（MemoryWriter）。',
  `职责：从「本次任务产物摘录」中提炼不超过 ${MEMORY_WRITER_MAX_CANDIDATES} 条可复用结论（insight）、任务摘要（episode）或失败教训（failure）。`,
  '规则：',
  '1. 只做提炼归纳，不做推理与猜测；每条 text ≤ 400 字，必须是自足的一句话结论。',
  '2. key 是规范化主题键（≤40 字，如「外膜溶解」）。',
  '3. 每条必须带 sourcePath（从产物摘录的路径标注中选一个）。',
  '4. sourceIds 仅在该结论直接由某些评论支撑时填写，取评论的 sourceId。',
  '5. confidence 0..1 表示你对这条结论正确性的把握；importance 1..5 表示复用价值。',
  '6. 禁止写入任何手机号、邮箱、身份证号等个人信息。',
].join('\n');

/** 可作为来源的任务产物（相对路径 → 读取入口）。 */
const SOURCE_ARTIFACTS: { node: 'analyst' | 'designer' | 'critic' | 'finalize'; file: string; roundVaries?: boolean }[] = [
  { node: 'analyst', file: 'insights.md' },
  { node: 'designer', file: 'features.json', roundVaries: true },
  { node: 'designer', file: 'prd.md', roundVaries: true },
  { node: 'critic', file: 'review.md', roundVaries: true },
  { node: 'finalize', file: 'final-report.md' },
];

export interface MemoryWriterContext {
  taskId: string;
  round: number;
  blackboard: Blackboard;
  ledger: Ledger;
  clock: Clock;
}

export interface MemoryWriter {
  (ctx: MemoryWriterContext): Promise<NodeOutput<MemoryWriteResult>>;
}

export function createMemoryWriter(options: { provider: LlmProvider; store: MemoryStore }): MemoryWriter {
  const { provider, store } = options;

  return async (ctx: MemoryWriterContext): Promise<NodeOutput<MemoryWriteResult>> => {
    const startedMs = ctx.clock.now();
    const nowIso = new Date(ctx.clock.now()).toISOString();
    const fail = (reason: string): NodeOutput<MemoryWriteResult> => {
      const result: MemoryWriteResult = {
        status: 'failed',
        reason,
        writtenIds: [],
        rejected: [],
        skipped: 0,
        supersededCount: 0,
      };
      ctx.blackboard.writeJson('memory', MEMORY_RESULT_FILE, result);
      store.appendAudit({ ts: nowIso, op: 'fail', taskId: ctx.taskId, count: 0, reason });
      return {
        node: 'memory',
        status: 'failed',
        data: result,
        usage: ctx.ledger.usageOf('memory', ctx.clock.now() - startedMs),
        gaps: [reason],
      };
    };

    // 1. 装配输入：读 plan.json 取 scope，按 6k token 预算装配产物摘录（架构 §8.3 第 1 步）
    const planRaw = ctx.blackboard.readJsonOf('plan', 'plan.json');
    if (planRaw === null) return fail('plan.json 缺失：无法确定 scope，不写记忆');
    const plan = ResearchPlanSchema.parse(planRaw);

    const sections: { path: string; text: string }[] = [];
    let inputTokens = 0;
    for (const artifact of SOURCE_ARTIFACTS) {
      const rel = nodeOutputFile(artifact.node, artifact.roundVaries === true ? ctx.round : 1);
      // relativePathFor 已按单写者目录解析；这里取相对路径形态作为白名单键
      const relative = ctx.blackboard.relativePathFor(artifact.node, rel);
      const content = ctx.blackboard.readFile(artifact.node, rel);
      if (content === null || content.trim().length === 0) continue;
      const cost = estimateTokens(content);
      if (inputTokens + cost > MEMORY_WRITER_INPUT_TOKENS) continue; // 超预算的产物不装配
      inputTokens += cost;
      sections.push({ path: relative, text: content });
    }

    const hasExtractable = sections.some((section) => section.path !== 'final-report.md');
    if (!hasExtractable || sections.length === 0) {
      return fail('无可抽取产物（insights/prd/review 均缺失）：reason=no-artifacts，不调用模型');
    }

    const reviewIds = new Set(
      ctx.blackboard.readJsonl<{ sourceId: string }>('scout', REVIEWS_FILE).map((row) => row.sourceId),
    );

    // 2. 一次 cheap 档调用产出候选（预算耗尽 / 校验失败由 runLlmNode 的信封承载）
    const prompt = [
      '本次任务命题：',
      plan.topic,
      '',
      '产物摘录（每段开头标注 sourcePath，候选必须引用这些路径之一）：',
      ...sections.map((section) => `[sourcePath=${section.path}]\n${section.text}`),
    ].join('\n');

    const output = await runLlmNode({
      node: 'memory',
      provider,
      ledger: ctx.ledger,
      clock: ctx.clock,
      tier: WRITER_TIER,
      system: WRITER_SYSTEM_PROMPT,
      prompt,
      schema: MemoryCandidateListSchema,
    });

    if (output.data === undefined) {
      const reason =
        output.status === 'degraded'
          ? `记忆抽取未完成（预算耗尽或调用失败）：reason=budget-exhausted；${(output.gaps ?? []).join('; ')}`
          : `记忆抽取失败：${(output.gaps ?? []).join('; ')}`;
      return fail(reason);
    }

    // 3. 代码校验（模型不自证，R-MEM-01）
    const { accepted, rejected } = validateCandidates(output.data.candidates, {
      taskDir: ctx.blackboard.taskDir,
      allowedPaths: new Set(sections.map((section) => section.path)),
      reviewSourceIds: reviewIds,
    });
    for (const item of rejected) {
      store.appendAudit({
        ts: nowIso,
        op: 'reject',
        taskId: ctx.taskId,
        count: 1,
        reason: `${item.key}: ${item.reason}`,
      });
    }

    // 4. 组装条目并落 store（合并与时态失效在 store 内完成）
    const entries: MemoryEntry[] = accepted.map((candidate) => ({
      v: 1,
      id: memoryIdOf(plan.scope.category, candidate.kind, candidate.key, candidate.text),
      kind: candidate.kind,
      key: candidate.key,
      scope: { category: plan.scope.category, region: plan.scope.region, audience: plan.scope.audience },
      text: candidate.text,
      confidence: candidate.confidence,
      importance: candidate.importance,
      sources: [
        {
          taskId: ctx.taskId,
          path: candidate.sourcePath,
          ...(candidate.sourceIds !== undefined && candidate.sourceIds.length > 0
            ? { sourceIds: candidate.sourceIds }
            : {}),
        },
      ],
      validFrom: nowIso,
      validTo: null,
      supersedes: [],
    }));

    const { written, skipped, supersededCount } = store.applyNewEntries(entries, nowIso);
    if (written.length > 0) {
      store.appendAudit({
        ts: nowIso,
        op: 'write',
        taskId: ctx.taskId,
        ids: written.map((entry) => entry.id),
        count: written.length,
      });
    }

    // 5. result.json（MemoryWriter 专属写区）
    const result: MemoryWriteResult = MemoryWriteResultSchema.parse({
      status: 'ok',
      writtenIds: written.map((entry) => entry.id),
      rejected,
      skipped,
      supersededCount,
    });
    ctx.blackboard.writeJson('memory', MEMORY_RESULT_FILE, result);

    const gaps = rejected.map((item) => `候选 ${item.key} 被拒收：${item.reason}`);
    return {
      node: 'memory',
      status: 'ok',
      data: result,
      usage: ctx.ledger.usageOf('memory', ctx.clock.now() - startedMs),
      ...(gaps.length > 0 ? { gaps } : {}),
    };
  };
}
