import { z } from 'zod';
import type { Blackboard, Clock } from '../core/blackboard.js';
import { truncateContext } from '../core/budget-guard.js';
import { FIRST_ROUND } from '../core/constants.js';
import { TOKEN_INFLATION, estimateTokens } from '../core/context-budget.js';
import type { Ledger } from '../core/ledger.js';
import { runLlmNode } from '../core/llm-node.js';
import type { LlmProvider, ModelTier, NodeOutput } from '../core/types.js';
import {
  MEMORY_RESULT_FILE,
  MEMORY_WRITER_INPUT_TOKENS,
  MEMORY_WRITER_MAX_CANDIDATES,
  MEMORY_WRITER_SECTION_RESERVE_TOKENS,
} from './constants.js';
import { listConsolidationCandidates } from './recall.js';
import { memoryIdOf, type MemoryStore } from './store.js';
import {
  MemoryCandidateListSchema,
  MemoryScopeSchema,
  MemoryWriteResultSchema,
  type MemoryEntry,
  type MemoryScope,
  type MemoryWriteResult,
} from './types.js';
import { findPii, validateCandidates, type CandidateFields } from './validate.js';

/**
 * MemoryWriter（M2.5-3 / 架构 §8.3 写入路径 / M8-2 写时合并 / M9-2 共享化）：
 * 任务 DONE 后由编排层（旧状态机或 M9 supervisor）调用（R-MEM-02）。
 *
 * M8-2 起不再是「盲写」：先把同品类已有记忆交给模型，由它对每条候选给出
 * `add / update / delete` 决策；来源白名单 / 路径穿越 / PII / sourceIds 存在性 / 置信度
 * 全部由代码校验（R-MEM-01，裁决 #18）；合并与时态失效归 store；
 * 结果落 memory/result.json + audit，失败不改任务终态（R-MEM-06）。
 *
 * 本函数按契约不抛异常：所有失败都转成 status=failed + reason + audit。
 */

const WRITER_TIER: ModelTier = 'cheap';

const PLAN_ARTIFACT_FILE = 'plan.json';
const REVIEWS_ARTIFACT_FILE = 'reviews.jsonl';
const FINAL_REPORT_ARTIFACT_FILE = 'final-report.md';

/** 本地窄 schema：只解析旧 plan.json 所需的 topic 与 scope，避免耦合 pipelines/rihua/types.ts。 */
const PlanScopeAndTopicSchema = z.object({
  topic: z.string().min(1),
  scope: MemoryScopeSchema,
});

const WRITER_SYSTEM_PROMPT = [
  '你是产品调研流水线的记忆写入器（MemoryWriter）。',
  `职责：从「本次任务产物摘录」中提炼不超过 ${MEMORY_WRITER_MAX_CANDIDATES} 条可复用结论（insight）、任务摘要（episode）或失败教训（failure），并决定每条与已有记忆的关系。`,
  '规则：',
  '1. 只做提炼归纳，不做推理与猜测；每条 text ≤ 400 字，必须是自足的一句话结论。',
  '2. key 是规范化主题键（≤40 字，如「外膜溶解」）；同一主题只输出一条候选。',
  '3. 每条候选必须带 op：',
  '   - add：新的可复用结论；',
  '   - update：已有记忆被本次数据修正/补全（必须带 memoryId 与新证据 sourcePath）；',
  '   - delete：已有记忆被本次数据推翻（必须带 memoryId 与 reason；不得因为「本次没提到」就删）。',
  '4. memoryId 只能取自「已有记忆」列表，不得编造。',
  '5. 每条 add/update 必须带 sourcePath（从产物摘录的路径标注中选一个）。',
  '6. sourceIds 仅在该结论直接由某些评论支撑时填写，取评论的 sourceId。',
  '7. confidence 0..1 表示你对这条结论正确性的把握；importance 1..5 表示复用价值。',
  '8. 禁止写入任何手机号、邮箱、身份证号等个人信息。',
].join('\n');

/** 可作为来源的旧流水线任务产物（相对路径 → 读取入口）。 */
const SOURCE_ARTIFACTS: { node: 'analyst' | 'designer' | 'critic' | 'finalize'; file: string; roundVaries?: boolean }[] = [
  { node: 'analyst', file: 'insights.md' },
  // features.json 每轮覆盖写、不带轮次后缀：按自身文件名取，不能拼成 prd-r{n}.md
  { node: 'designer', file: 'features.json' },
  { node: 'designer', file: 'prd.md', roundVaries: true },
  { node: 'critic', file: 'review.md', roundVaries: true },
  { node: 'finalize', file: FINAL_REPORT_ARTIFACT_FILE },
];

/** 带轮次产物文件名逻辑（内联兼容旧 rihua 布局，不依赖 pipelines/rihua/constants.ts）。 */
function artifactFileForRound(
  artifact: { readonly node: 'analyst' | 'designer' | 'critic' | 'finalize'; readonly file: string; readonly roundVaries?: boolean },
  round: number,
): string {
  if (artifact.roundVaries !== true) return artifact.file;
  if (artifact.node === 'designer') return round > FIRST_ROUND ? `prd-r${round}.md` : artifact.file;
  if (artifact.node === 'critic') return `review-r${round}.md`;
  return artifact.file;
}

function isUndeclaredWriteDirError(error: unknown): boolean {
  return error instanceof Error && error.message.includes('未在流水线布局中声明写区');
}

function readOptionalBlackboardFile(blackboard: Blackboard, node: string, file: string): string | null {
  try {
    return blackboard.readFile(node, file);
  } catch (error) {
    if (isUndeclaredWriteDirError(error)) return null;
    throw error;
  }
}

function readOptionalBlackboardJson(blackboard: Blackboard, node: string, file: string): unknown {
  try {
    return blackboard.readJsonOf(node, file);
  } catch (error) {
    if (isUndeclaredWriteDirError(error)) return null;
    throw error;
  }
}

function readBlackboardReviewSourceIds(blackboard: Blackboard): ReadonlySet<string> {
  try {
    return new Set(
      blackboard
        .readJsonl<{ sourceId: string }>('scout', REVIEWS_ARTIFACT_FILE)
        .map((row) => row.sourceId),
    );
  } catch (error) {
    // M9 新布局未声明旧 scout 写区时不抛错，退化为空集
    if (isUndeclaredWriteDirError(error)) return new Set();
    throw error;
  }
}

export interface MemoryArtifactInput {
  readonly path: string;
  readonly content: string;
}

export interface MemoryWriterContext {
  taskId: string;
  round: number;
  blackboard: Blackboard;
  ledger: Ledger;
  clock: Clock;
  /** M9-3 supervisor 可选直传：与 topic 同时传入时无需读取 plan.json。 */
  scope?: MemoryScope;
  /** M9-3 supervisor 可选直传：与 scope 同时传入时无需读取 plan.json。 */
  topic?: string;
  /** M9-3 supervisor 可选直传：直接按均分 token 预算装配的产物片段。 */
  artifacts?: readonly MemoryArtifactInput[];
  /** M9-3 supervisor 可选直传：用于校验 sourceIds 真实性。 */
  reviewSourceIds?: ReadonlySet<string>;
}

export interface MemoryWriter {
  (ctx: MemoryWriterContext): Promise<NodeOutput<MemoryWriteResult>>;
}

type AcceptedOp =
  | { op: 'add'; entry: MemoryEntry }
  | { op: 'update'; targetId: string; entry: MemoryEntry }
  | { op: 'delete'; targetId: string; reason: string };

interface CandidateEntryFields extends CandidateFields {
  kind: MemoryEntry['kind'];
  importance: number;
}

function buildEntry(
  fields: CandidateEntryFields,
  scope: MemoryEntry['scope'],
  taskId: string,
  nowIso: string,
): MemoryEntry {
  return {
    v: 1,
    id: memoryIdOf(scope.category, fields.kind, fields.key, fields.text),
    kind: fields.kind,
    key: fields.key,
    scope,
    text: fields.text,
    confidence: fields.confidence,
    importance: fields.importance,
    sources: [
      {
        taskId,
        path: fields.sourcePath,
        ...(fields.sourceIds !== undefined && fields.sourceIds.length > 0
          ? { sourceIds: fields.sourceIds }
          : {}),
      },
    ],
    validFrom: nowIso,
    validTo: null,
    supersedes: [],
  };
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
        added: 0,
        updated: 0,
        deleted: 0,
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

    // 1. 解析 scope 与 topic：M9 直传优先，缺省回退读 plan.json（兼容旧流水线）
    let scope = ctx.scope;
    let topic = ctx.topic;
    if (scope === undefined || topic === undefined) {
      const planRaw = readOptionalBlackboardJson(ctx.blackboard, 'plan', PLAN_ARTIFACT_FILE);
      if (planRaw === null) return fail('plan.json 缺失：无法确定 scope，不写记忆');
      const plan = PlanScopeAndTopicSchema.parse(planRaw);
      scope = scope ?? plan.scope;
      topic = topic ?? plan.topic;
    }

    // 2. 读取或接收产物，再按「每段均分 token 预算」装配（M8-3）：
    //    旧实现先到先得，insights 一大就把 review / final-report 静默丢掉。
    const present: { relative: string; content: string }[] =
      ctx.artifacts !== undefined
        ? ctx.artifacts
            .filter((item) => item.path.trim().length > 0 && item.content.trim().length > 0)
            .map((item) => ({ relative: item.path, content: item.content }))
        : SOURCE_ARTIFACTS.map((artifact) => {
            // 只有确实带轮次后缀的产物（prd/review）按轮次拼名，其余一律用 artifact 自身的文件名
            const rel = artifactFileForRound(artifact, ctx.round);
            const content = readOptionalBlackboardFile(ctx.blackboard, artifact.node, rel);
            return {
              relative: content === null ? '' : ctx.blackboard.relativePathFor(artifact.node, rel),
              content,
            };
          }).filter(
            (item): item is { relative: string; content: string } =>
              item.content !== null && item.content.trim().length > 0,
          );
    if (present.length === 0) {
      return fail('无可抽取产物（insights/prd/review 均缺失）：reason=no-artifacts，不调用模型');
    }

    const perSectionTokens = Math.max(
      1,
      Math.floor(MEMORY_WRITER_INPUT_TOKENS / present.length) - MEMORY_WRITER_SECTION_RESERVE_TOKENS,
    );
    const maxChars = Math.max(1, Math.floor(perSectionTokens / TOKEN_INFLATION));
    const sections: { path: string; text: string }[] = [];
    const sectionGaps: string[] = [];
    let inputTokens = 0;
    for (const { relative, content } of present) {
      const clipped = truncateContext(content, maxChars);
      if (clipped !== content) {
        sectionGaps.push(`产物 ${relative} 超单段配额已截断（${content.length} → ${maxChars} 字）`);
      }
      const cost = estimateTokens(clipped);
      if (inputTokens + cost > MEMORY_WRITER_INPUT_TOKENS) {
        sectionGaps.push(`产物 ${relative} 未装配（总预算 ${MEMORY_WRITER_INPUT_TOKENS} token 已满）`);
        continue;
      }
      inputTokens += cost;
      sections.push({ path: relative, text: clipped });
    }

    const hasExtractable =
      ctx.artifacts !== undefined
        ? sections.length > 0
        : sections.some((section) => section.path !== FINAL_REPORT_ARTIFACT_FILE);
    if (!hasExtractable) {
      return fail('无可抽取产物（insights/prd/review 均缺失）：reason=no-artifacts，不调用模型');
    }

    const reviewIds = ctx.reviewSourceIds ?? readBlackboardReviewSourceIds(ctx.blackboard);

    // 3. 写时合并（M8-2）：把同品类已有记忆交给模型做 add/update/delete 决策
    const existing = listConsolidationCandidates(store, { category: scope.category });
    const existingBlock =
      existing.length === 0
        ? []
        : [
            '已有记忆（同品类有效条目；如需修正/废弃，必须从下列 memoryId 中选择，不得编造）：',
            ...existing.map(
              (entry) =>
                `[memoryId=${entry.id}] key=${entry.key} importance=${entry.importance} text=${entry.text}`,
            ),
            '',
          ];

    // 4. 一次 cheap 档调用产出候选（预算耗尽 / 校验失败由 runLlmNode 的信封承载）
    const prompt = [
      '本次任务命题：',
      topic,
      '',
      ...existingBlock,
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

    // 5. 代码校验（模型不自证，R-MEM-01）：op 必填项 + 字段级校验全部在代码里
    const existingById = new Map(existing.map((entry) => [entry.id, entry]));
    const validationContext = {
      taskDir: ctx.blackboard.taskDir,
      allowedPaths: new Set(sections.map((section) => section.path)),
      reviewSourceIds: reviewIds,
    };
    const usedTargets = new Set<string>();
    const ops: AcceptedOp[] = [];
    const rejected: { key: string; reason: string }[] = [];

    for (const candidate of output.data.candidates) {
      const label = candidate.memoryId ?? candidate.key ?? '(未命名候选)';
      const reject = (reason: string): void => {
        rejected.push({ key: label, reason });
      };

      if (candidate.op === 'delete') {
        const reason = candidate.reason?.trim() ?? '';
        if (candidate.memoryId === undefined) {
          reject('delete 缺少 memoryId');
          continue;
        }
        if (!existingById.has(candidate.memoryId)) {
          reject(`memoryId 不在本轮已有记忆列表：${candidate.memoryId}`);
          continue;
        }
        if (usedTargets.has(candidate.memoryId)) {
          reject(`同一 memoryId 重复操作：${candidate.memoryId}`);
          continue;
        }
        if (reason.length === 0) {
          reject('delete 缺少 reason');
          continue;
        }
        const pii = findPii(reason);
        if (pii !== null) {
          reject(`delete reason 命中 PII（${pii}）`);
          continue;
        }
        usedTargets.add(candidate.memoryId);
        ops.push({ op: 'delete', targetId: candidate.memoryId, reason });
        continue;
      }

      const { kind, key, text, confidence, importance, sourcePath } = candidate;
      if (
        kind === undefined ||
        key === undefined ||
        text === undefined ||
        confidence === undefined ||
        importance === undefined ||
        sourcePath === undefined
      ) {
        reject(`${candidate.op} 缺少必填字段（kind/key/text/confidence/importance/sourcePath）`);
        continue;
      }

      if (candidate.op === 'update') {
        if (candidate.memoryId === undefined) {
          reject('update 缺少 memoryId');
          continue;
        }
        if (!existingById.has(candidate.memoryId)) {
          reject(`memoryId 不在本轮已有记忆列表：${candidate.memoryId}`);
          continue;
        }
        if (usedTargets.has(candidate.memoryId)) {
          reject(`同一 memoryId 重复操作：${candidate.memoryId}`);
          continue;
        }
      } else if (candidate.memoryId !== undefined) {
        reject('add 不允许携带 memoryId');
        continue;
      }

      const fields: CandidateEntryFields = {
        kind,
        key,
        text,
        confidence,
        importance,
        sourcePath,
        ...(candidate.sourceIds === undefined ? {} : { sourceIds: candidate.sourceIds }),
      };
      const validated = validateCandidates([fields], validationContext);
      if (validated.accepted.length === 0) {
        rejected.push(...validated.rejected);
        continue;
      }

      const entry = buildEntry(fields, scope, ctx.taskId, nowIso);
      if (candidate.op === 'update') {
        usedTargets.add(candidate.memoryId!);
        ops.push({ op: 'update', targetId: candidate.memoryId!, entry });
      } else {
        ops.push({ op: 'add', entry });
      }
    }

    for (const item of rejected) {
      store.appendAudit({
        ts: nowIso,
        op: 'reject',
        taskId: ctx.taskId,
        count: 1,
        reason: `${item.key}: ${item.reason}`,
      });
    }

    // 6. 合并与时态失效（store 内一次原子写）
    const outcome = store.applyConsolidation(
      {
        adds: ops.flatMap((op) => (op.op === 'add' ? [op.entry] : [])),
        updates: ops.flatMap((op) => (op.op === 'update' ? [{ targetId: op.targetId, entry: op.entry }] : [])),
        deletes: ops.flatMap((op) => (op.op === 'delete' ? [{ targetId: op.targetId }] : [])),
      },
      nowIso,
    );

    if (outcome.added.length > 0) {
      store.appendAudit({
        ts: nowIso,
        op: 'write',
        taskId: ctx.taskId,
        ids: outcome.added.map((entry) => entry.id),
        count: outcome.added.length,
      });
    }
    if (outcome.updatedIds.length > 0) {
      store.appendAudit({
        ts: nowIso,
        op: 'update',
        taskId: ctx.taskId,
        ids: outcome.updatedIds,
        count: outcome.updatedIds.length,
      });
    }
    if (outcome.deletedIds.length > 0) {
      const reasons = ops
        .flatMap((op) => (op.op === 'delete' ? [`${op.targetId}: ${op.reason}`] : []))
        .join('；');
      store.appendAudit({
        ts: nowIso,
        op: 'delete',
        taskId: ctx.taskId,
        ids: outcome.deletedIds,
        count: outcome.deletedIds.length,
        reason: reasons,
      });
    }

    // 7. result.json（MemoryWriter 专属写区）
    const result: MemoryWriteResult = MemoryWriteResultSchema.parse({
      status: 'ok',
      writtenIds: [...outcome.added.map((entry) => entry.id), ...outcome.updatedIds],
      added: outcome.added.length,
      updated: outcome.updatedIds.length,
      deleted: outcome.deletedIds.length,
      rejected,
      skipped: outcome.skipped,
      supersededCount: outcome.supersededCount,
      ...(sectionGaps.length === 0 ? {} : { gaps: sectionGaps }),
    });
    ctx.blackboard.writeJson('memory', MEMORY_RESULT_FILE, result);

    const gaps = [
      ...sectionGaps,
      ...rejected.map((item) => `候选 ${item.key} 被拒收：${item.reason}`),
    ];
    return {
      node: 'memory',
      status: 'ok',
      data: result,
      usage: ctx.ledger.usageOf('memory', ctx.clock.now() - startedMs),
      ...(gaps.length > 0 ? { gaps } : {}),
    };
  };
}
