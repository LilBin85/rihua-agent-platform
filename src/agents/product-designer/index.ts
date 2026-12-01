import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { CustomSkillInjection } from '../../contracts/agent-settings.js';
import type { Blackboard } from '../../core/blackboard.js';
import type {
  SubagentExecutionContext,
  SubagentSessionOutcome,
  SubagentSessionResources,
  SubagentSpec,
} from '../../core/harness/subagent-runner.js';
import { BudgetExceededError, type AttemptReservation } from '../../core/ledger.js';
import {
  CITATION_COVERAGE_THRESHOLD,
  FEATURES_FILE,
  FINAL_REPORT_FILE,
  INSIGHTS_FILE,
  PRD_CHECKLIST_TOTAL,
  PRD_FILE,
  PRODUCT_DESIGNER_AGENT_ID,
  PRODUCT_DESIGNER_BASE_SYSTEM_PROMPT,
  PRODUCT_DESIGNER_DESCRIPTION,
  PRODUCT_DESIGNER_MAX_OUTPUT_TOKENS,
  PRODUCT_DESIGNER_MAX_REWORK_ROUNDS,
  PRODUCT_DESIGNER_MAX_SUBMISSIONS,
  PRODUCT_DESIGNER_MAX_TURNS,
  PROTOTYPE_BRIEF_FILE,
  SUBMIT_REPORT_TOOL_NAME,
  UNVERIFIED_DATA_TAG,
  UPSTREAM_DATA_ANALYST_AGENT_ID,
  UPSTREAM_DATA_QUERIES_FILE,
  UPSTREAM_REVIEWS_FILE,
  UPSTREAM_REVIEW_SCOUT_AGENT_ID,
  UPSTREAM_SOURCE_ID_PREVIEW_LIMIT,
} from './constants.js';
import {
  buildDeliverablesTable,
  renderDataFactsMarkdown,
  renderFinalReportMarkdown,
  renderInsightsMarkdown,
  renderPrdMarkdown,
  renderPrototypeBriefMarkdown,
} from './render.js';
import { buildProductDesignerSystemPrompt } from './skills.js';
import {
  SubmitResearchReportInputSchema,
  UpstreamDataQueriesSchema,
  UpstreamReviewRowSchema,
  type Insights,
  type Prd,
  type ReportValidationResult,
  type SubmitResearchReportInput,
  type UpstreamDataQueries,
} from './types.js';
import { validateResearchReport } from './validator.js';

/**
 * 洞察与 PRD 撰写子 Agent（product-designer）：
 * - 显式注入 4 份内置 SKILL.md + 绑定 `'product-designer'` 的自定义 Skill；
 * - 仅注册 `submit_research_report` 一个工具（Depth=1，绝不持有委托工具）；
 * - 每次提交均由代码执行引用覆盖率、PRD 12 项与《广告法》扫描；
 * - 前 2 次未通过返还结构化 `issues[]` 驱动同会话自修；通过或第 3 次达上限后一次性落盘 5 份产物。
 */

export interface ProductDesignerSpecOptions {
  readonly customSkills?: readonly CustomSkillInjection[];
}

const SUBMIT_REPORT_PARAMETERS = Type.Object(
  {
    summary: Type.String({ minLength: 1, description: '全局洞察摘要（3-5 句话）' }),
    insights: Type.Array(
      Type.Object(
        {
          id: Type.String({ minLength: 1 }),
          kind: Type.Union([
            Type.Literal('opportunity'),
            Type.Literal('negative_attribution'),
            Type.Literal('priority'),
          ]),
          statement: Type.String({ minLength: 1 }),
          sourceIds: Type.Array(Type.String({ minLength: 1 })),
          priority: Type.Optional(
            Type.Union([Type.Literal('P0'), Type.Literal('P1'), Type.Literal('P2')]),
          ),
        },
        { additionalProperties: false },
      ),
      { description: '基于上游评论提炼的洞察列表' },
    ),
    prd: Type.Object(
      {
        title: Type.String({ minLength: 1 }),
        background: Type.String(),
        goals: Type.Array(Type.String()),
        nonGoals: Type.Array(Type.String()),
        features: Type.Array(
          Type.Object(
            {
              id: Type.String({ minLength: 1 }),
              name: Type.String({ minLength: 1 }),
              description: Type.String({ minLength: 1 }),
              priority: Type.Union([
                Type.Literal('P0'),
                Type.Literal('P1'),
                Type.Literal('P2'),
              ]),
              userStory: Type.String({ minLength: 1 }),
              acceptanceCriteria: Type.Array(Type.String({ minLength: 1 })),
              insightIds: Type.Array(Type.String({ minLength: 1 })),
            },
            { additionalProperties: false },
          ),
        ),
        risks: Type.Array(Type.String()),
        metrics: Type.Array(Type.String()),
        prototypeBrief: Type.Array(Type.String()),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
);

function safeReadBlackboardFile(
  blackboard: Blackboard,
  node: string,
  file: string,
): string | null {
  try {
    return blackboard.readFile(node, file);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('未在流水线布局中声明写区')) {
      return null;
    }
    throw error;
  }
}

function safeRelativePath(blackboard: Blackboard, node: string, file: string): string | null {
  try {
    return blackboard.relativePathFor(node, file);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('未在流水线布局中声明写区')) {
      return null;
    }
    throw error;
  }
}

function loadUpstreamReviews(
  blackboard: Blackboard,
  gaps: string[],
): { readonly sourceIds: ReadonlySet<string>; readonly reviewCount: number } {
  const raw = safeReadBlackboardFile(
    blackboard,
    UPSTREAM_REVIEW_SCOUT_AGENT_ID,
    UPSTREAM_REVIEWS_FILE,
  );
  if (raw === null) {
    return { sourceIds: new Set<string>(), reviewCount: 0 };
  }

  const sourceIds = new Set<string>();
  let reviewCount = 0;
  let invalidCount = 0;

  for (const line of raw.split('\n')) {
    if (line.trim().length === 0) continue;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(line);
    } catch {
      invalidCount += 1;
      continue;
    }
    const row = UpstreamReviewRowSchema.safeParse(parsedJson);
    if (!row.success) {
      invalidCount += 1;
      continue;
    }
    reviewCount += 1;
    sourceIds.add(row.data.sourceId);
  }

  if (invalidCount > 0) {
    gaps.push(`raw/${UPSTREAM_REVIEWS_FILE} 有 ${invalidCount} 行损坏或不符合契约，已跳过`);
  }
  if (reviewCount === 0) {
    gaps.push(`raw/${UPSTREAM_REVIEWS_FILE} 不含任何有效评论数据`);
  }

  return { sourceIds, reviewCount };
}

function loadUpstreamDataQueries(
  blackboard: Blackboard,
  gaps: string[],
): UpstreamDataQueries | null {
  const raw = safeReadBlackboardFile(
    blackboard,
    UPSTREAM_DATA_ANALYST_AGENT_ID,
    UPSTREAM_DATA_QUERIES_FILE,
  );
  if (raw === null) return null;

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    gaps.push(`data/${UPSTREAM_DATA_QUERIES_FILE} JSON 解析失败（${reason}），已忽略数据中台事实`);
    return null;
  }

  const parsed = UpstreamDataQueriesSchema.safeParse(parsedJson);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    gaps.push(`data/${UPSTREAM_DATA_QUERIES_FILE} 校验失败（${detail}），已忽略数据中台事实`);
    return null;
  }

  if (parsed.data.denied !== undefined) {
    gaps.push(
      `数据中台查询被拒绝（${parsed.data.denied.code}）：${parsed.data.denied.message}`,
    );
  }
  return parsed.data;
}

function appendUpstreamSystemContext(
  baseSystemPrompt: string,
  validReviewSourceIds: ReadonlySet<string>,
  queries: UpstreamDataQueries | null,
): string {
  const extras: string[] = [];

  if (validReviewSourceIds.size > 0) {
    const preview = [...validReviewSourceIds].slice(0, UPSTREAM_SOURCE_ID_PREVIEW_LIMIT);
    const more =
      validReviewSourceIds.size > UPSTREAM_SOURCE_ID_PREVIEW_LIMIT
        ? `（另有 ${validReviewSourceIds.size - UPSTREAM_SOURCE_ID_PREVIEW_LIMIT} 条）`
        : '';
    extras.push(
      `可用上游评论 sourceId 共 ${validReviewSourceIds.size} 条：${preview.join('、')}${more}`,
    );
  } else {
    extras.push(
      '注意：当前未读到上游评论 sourceId（无评论数据），洞察可标注为假设并在风险中注明未经评论数据验证。',
    );
  }

  const factsMd = renderDataFactsMarkdown(queries);
  if (factsMd.length > 0) {
    extras.push(
      factsMd,
      '数据引用要求：上述 queryId 与数值由语义层产出，只能原样引用，不得改算或编造。',
    );
  }

  return [baseSystemPrompt, '', '## 上游已核验上下文（只读）', '', ...extras].join('\n');
}

function createDegradedFallbackReport(topic: string): SubmitResearchReportInput {
  return {
    summary: '模型未能在会话内提交合法调研报告，本版产物降级为仅记录数据缺口与待验证事项。',
    insights: [],
    prd: {
      title: `${topic}：产品方案（降级兜底版）`,
      background:
        '未拿到合规的结构化 PRD 提交，本版仅记录已有上下文缺口与合规约束，不生成无数据支撑的需求。',
      goals: ['补齐调研洞察并通过 12 项与《广告法》校验后重做本方案'],
      nonGoals: ['本期不定义未经数据验证的功能需求与卖点宣称'],
      features: [],
      risks: [
        `缺少有效提交与数据支撑：任何结论均属 ${UNVERIFIED_DATA_TAG}`,
        '合规风险：任何功效类或卖点宣称上线前须经《广告法》合规审核',
      ],
      metrics: ['待调研方案补齐后定义'],
      prototypeBrief: ['降级兜底状态，暂不产出原型要点'],
    },
  };
}

function formatReworkFeedback(
  submissionCount: number,
  validation: ReportValidationResult,
): string {
  return JSON.stringify({
    status: 'rework_required',
    submission: submissionCount,
    remainingReworkRounds: PRODUCT_DESIGNER_MAX_REWORK_ROUNDS - (submissionCount - 1),
    coverage: {
      coveredClaims: validation.coverage.coveredClaims,
      totalClaims: validation.coverage.totalClaims,
      ratio: Number(validation.coverage.ratio.toFixed(4)),
      threshold: CITATION_COVERAGE_THRESHOLD,
      unverified: validation.coverage.unverified,
    },
    checklist: {
      passedCount: validation.checklist.passedCount,
      totalCount: validation.checklist.totalCount,
      failedItems: validation.checklist.items
        .filter((item) => !item.pass)
        .map((item) => ({ id: item.id, description: item.description, note: item.note })),
    },
    issues: validation.issues,
    instruction: `请逐条修复以上结构化 issues 后，再次调用 ${SUBMIT_REPORT_TOOL_NAME} 提交完整报告。`,
  });
}

function pushUniqueGaps(target: string[], additions: readonly string[]): void {
  const seen = new Set(target);
  for (const gap of additions) {
    if (gap.trim().length > 0 && !seen.has(gap)) {
      seen.add(gap);
      target.push(gap);
    }
  }
}

function buildDesignerResources(
  ctx: SubagentExecutionContext,
  options: ProductDesignerSpecOptions,
): SubagentSessionResources {
  const startupGaps: string[] = [];
  const { sourceIds: validReviewSourceIds, reviewCount } = loadUpstreamReviews(
    ctx.blackboard,
    startupGaps,
  );
  const queries = loadUpstreamDataQueries(ctx.blackboard, startupGaps);

  const skillPrompt = buildProductDesignerSystemPrompt(
    PRODUCT_DESIGNER_BASE_SYSTEM_PROMPT,
    options.customSkills ?? [],
  );
  const systemPrompt = appendUpstreamSystemContext(
    skillPrompt,
    validReviewSourceIds,
    queries,
  );

  const topic = ctx.task.split('\n')[0]?.trim() || ctx.task.trim() || ctx.blackboard.taskId;
  const contextText = [ctx.task, ctx.context ?? ''].filter((part) => part.length > 0).join('\n');

  const admitted = new Map<string, AttemptReservation>();
  const auditedCallIds = new Set<string>();
  const runtimeGaps: string[] = [...startupGaps];

  let toolAttempt = 0;
  let fatalError: unknown;
  let finalized = false;
  let persisted = false;
  let submissionCount = 0;
  let latestSubmission: SubmitResearchReportInput | undefined;
  let latestValidation: ReportValidationResult | undefined;

  const persistDeliverables = (
    submission: SubmitResearchReportInput,
    validation: ReportValidationResult,
    extraGaps: readonly string[] = [],
  ): { readonly degraded: boolean; readonly reportMarkdown: string } => {
    pushUniqueGaps(runtimeGaps, validation.gaps);
    pushUniqueGaps(runtimeGaps, extraGaps);

    const degraded =
      !validation.passed ||
      !validation.hasReviewData ||
      runtimeGaps.length > 0;
    const status: 'ok' | 'degraded' = degraded ? 'degraded' : 'ok';

    const insights: Insights = {
      summary: submission.summary,
      insights: submission.insights,
    };
    const prd: Prd = submission.prd;
    const effectiveSubmissions = Math.max(1, submissionCount);

    const insightsMd = renderInsightsMarkdown({
      topic,
      insights,
      status,
      reviewCount,
      queries,
      gaps: runtimeGaps,
    });
    const prdMd = renderPrdMarkdown({
      prd,
      status,
      submissionCount: effectiveSubmissions,
      validation,
      gaps: runtimeGaps,
    });
    const prototypeMd = renderPrototypeBriefMarkdown(prd, validation, effectiveSubmissions);

    const deliverables = buildDeliverablesTable(
      (node, file) => safeRelativePath(ctx.blackboard, node, file),
      PRODUCT_DESIGNER_AGENT_ID,
      reviewCount > 0 ? UPSTREAM_REVIEW_SCOUT_AGENT_ID : null,
      queries !== null ? UPSTREAM_DATA_ANALYST_AGENT_ID : null,
    );

    const finalReportMd = renderFinalReportMarkdown({
      taskId: ctx.blackboard.taskId,
      topic,
      degraded,
      submissionCount: effectiveSubmissions,
      generatedAtMs: ctx.clock.now(),
      reviewCount,
      insights,
      prd,
      validation,
      queries,
      deliverables,
      gaps: runtimeGaps,
    });

    ctx.blackboard.writeFile(PRODUCT_DESIGNER_AGENT_ID, INSIGHTS_FILE, insightsMd);
    ctx.blackboard.writeFile(PRODUCT_DESIGNER_AGENT_ID, PRD_FILE, prdMd);
    ctx.blackboard.writeJson(PRODUCT_DESIGNER_AGENT_ID, FEATURES_FILE, {
      features: prd.features,
    });
    ctx.blackboard.writeFile(PRODUCT_DESIGNER_AGENT_ID, PROTOTYPE_BRIEF_FILE, prototypeMd);
    ctx.blackboard.writeFile(PRODUCT_DESIGNER_AGENT_ID, FINAL_REPORT_FILE, finalReportMd);

    persisted = true;
    return { degraded, reportMarkdown: finalReportMd };
  };

  const settleTool = async (
    reservation: AttemptReservation,
    status: 'ok' | 'failed',
  ): Promise<void> => {
    try {
      await ctx.ledger.settleAttempt(reservation, {
        status,
        name: SUBMIT_REPORT_TOOL_NAME,
        latencyMs: Math.max(0, ctx.clock.now() - reservation.reservedAtMs),
      });
    } catch (error) {
      fatalError ??= error;
      throw error;
    }
  };

  const submitTool = defineTool({
    name: SUBMIT_REPORT_TOOL_NAME,
    label: SUBMIT_REPORT_TOOL_NAME,
    description:
      '提交完整的洞察报告与 PRD 结构化产物并运行校验（引用覆盖率、PRD 12 项、广告法合规）；前 2 次未通过将返回结构化 issues[] 驱动自修。',
    parameters: SUBMIT_REPORT_PARAMETERS,
    execute: async (toolCallId, rawArgs, signal) => {
      const reservation = admitted.get(toolCallId);
      if (reservation === undefined) {
        return {
          content: [{ type: 'text' as const, text: '工具调用未通过准入。' }],
          details: {},
          isError: true,
        };
      }
      admitted.delete(toolCallId);

      if (signal?.aborted) {
        await ctx.ledger.releaseAttempt(reservation, 'tool aborted before dispatch');
        return {
          content: [{ type: 'text' as const, text: '工具调用已取消，未执行。' }],
          details: {},
          isError: true,
        };
      }

      try {
        await ctx.ledger.markAttemptDispatching(reservation);
      } catch (error) {
        fatalError ??= error;
        await ctx.ledger.releaseAttempt(reservation, 'tool dispatch transition failed');
        throw error;
      }

      const parsed = SubmitResearchReportInputSchema.safeParse(rawArgs);
      if (!parsed.success) {
        await settleTool(reservation, 'failed');
        const detail = parsed.error.issues
          .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
          .join('；');
        return {
          content: [
            {
              type: 'text' as const,
              text: `提交参数不合法（${detail}），请修正后重新调用 ${SUBMIT_REPORT_TOOL_NAME}。`,
            },
          ],
          details: {},
          isError: true,
        };
      }

      submissionCount += 1;
      const validation = validateResearchReport({
        insights: parsed.data.insights,
        prd: parsed.data.prd,
        validReviewSourceIds,
        contextText,
      });
      latestSubmission = parsed.data;
      latestValidation = validation;

      await settleTool(reservation, 'ok');

      if (validation.passed) {
        finalized = true;
        persistDeliverables(parsed.data, validation);
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({
                status: 'accepted',
                submission: submissionCount,
                checklist: `${validation.checklist.passedCount}/${PRD_CHECKLIST_TOTAL}`,
                coverageRatio: Number(validation.coverage.ratio.toFixed(4)),
                advisoryIssues: validation.issues,
              }),
            },
          ],
          details: {},
        };
      }

      if (submissionCount < PRODUCT_DESIGNER_MAX_SUBMISSIONS) {
        return {
          content: [
            {
              type: 'text' as const,
              text: formatReworkFeedback(submissionCount, validation),
            },
          ],
          details: {},
        };
      }

      finalized = true;
      persistDeliverables(parsed.data, validation, [
        `连续 ${PRODUCT_DESIGNER_MAX_REWORK_ROUNDS} 轮自修仍未通过全部校验，已按降级状态落盘并附评审意见`,
      ]);
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              status: 'degraded_finalized',
              submission: submissionCount,
              checklist: `${validation.checklist.passedCount}/${PRD_CHECKLIST_TOTAL}`,
              coverageRatio: Number(validation.coverage.ratio.toFixed(4)),
              issues: validation.issues,
              message: '已达到最大自修轮次上限，已按降级状态落盘 5 份产物并附评审意见。',
            }),
          },
        ],
        details: {},
      };
    },
  });

  const policy: ExtensionFactory = (pi) => {
    pi.on('tool_call', async ({ toolName, toolCallId, parentToolCallId }) => {
      auditedCallIds.add(toolCallId);
      const parent = parentToolCallId !== undefined ? { parentToolCallId } : {};

      if (toolName !== SUBMIT_REPORT_TOOL_NAME) {
        runtimeGaps.push(`拦截白名单外工具调用：${toolName}`);
        ctx.recordPolicyBlocked({
          target: 'tool',
          toolName,
          toolCallId,
          ...parent,
          code: 'tool_not_allowed',
          reason: `仅允许调用 ${SUBMIT_REPORT_TOOL_NAME}`,
        });
        return {
          block: true,
          reason: `工具 ${toolName} 不在白名单中，仅允许调用 ${SUBMIT_REPORT_TOOL_NAME}。`,
        };
      }

      if (finalized || fatalError !== undefined) {
        ctx.recordPolicyBlocked({
          target: 'tool',
          toolName,
          toolCallId,
          ...parent,
          code: 'already_finalized',
          reason: '调研报告已定稿落盘，跳过后续工具调用',
        });
        return {
          block: true,
          reason: '调研报告已定稿落盘，请勿继续调用工具。',
        };
      }

      try {
        const reservation = await ctx.ledger.reserveToolAttempt({
          node: PRODUCT_DESIGNER_AGENT_ID,
          runId: ctx.runId,
          toolCallId: `${toolCallId}-${++toolAttempt}`,
          name: toolName,
          deadlineMs: ctx.deadlineMs,
        });
        admitted.set(toolCallId, reservation);
        return undefined;
      } catch (error) {
        if (error instanceof BudgetExceededError) {
          runtimeGaps.push(`工具额度已耗尽（${error.dimension}）`);
          ctx.recordPolicyBlocked({
            target: 'tool',
            toolName,
            toolCallId,
            ...parent,
            code: 'tool_budget_exhausted',
            reason: `工具额度已耗尽（${error.dimension}）`,
          });
          return { block: true, reason: `工具额度已耗尽（${error.dimension}）。` };
        }
        fatalError ??= error;
        ctx.recordPolicyBlocked({
          target: 'tool',
          toolName,
          toolCallId,
          ...parent,
          code: 'tool_admission_failed',
          reason: '工具准入失败',
        });
        return { block: true, reason: '工具准入失败。' };
      }
    });

    pi.on('tool_execution_end', (event) => {
      if (event.isError && event.durationMs === undefined && !auditedCallIds.has(event.toolCallId)) {
        runtimeGaps.push(`工具 ${event.toolName} 未执行：参数未通过契约校验或工具未注册`);
      }
      auditedCallIds.delete(event.toolCallId);
    });
  };

  return {
    systemPrompt,
    tools: [submitTool],
    toolNames: [SUBMIT_REPORT_TOOL_NAME],
    extensions: [policy],
    shouldStop: () => finalized || fatalError !== undefined,
    formatOutput: (outcome: SubagentSessionOutcome): string => {
      if (fatalError !== undefined) {
        throw fatalError instanceof Error ? fatalError : new Error(String(fatalError));
      }

      const outcomeGaps: string[] = [...outcome.gaps];
      if (outcome.errorMessage !== undefined && outcomeGaps.length === 0) {
        outcomeGaps.push(`子代理执行异常：${outcome.errorMessage}`);
      }

      if (!persisted) {
        if (latestSubmission !== undefined && latestValidation !== undefined) {
          outcomeGaps.push('自修未完成前会话已结束，已基于最近一次提交按降级状态落盘');
          persistDeliverables(latestSubmission, latestValidation, outcomeGaps);
        } else {
          outcomeGaps.push(
            outcome.budgetExhausted
              ? `预算耗尽前未调用 ${SUBMIT_REPORT_TOOL_NAME}，已触发降级兜底落盘`
              : `模型未调用 ${SUBMIT_REPORT_TOOL_NAME} 提交报告，已触发降级兜底落盘`,
          );
          const fallback = createDegradedFallbackReport(topic);
          const fallbackValidation = validateResearchReport({
            insights: fallback.insights,
            prd: fallback.prd,
            validReviewSourceIds,
            contextText,
          });
          latestSubmission = fallback;
          latestValidation = fallbackValidation;
          persistDeliverables(fallback, fallbackValidation, outcomeGaps);
        }
      } else {
        pushUniqueGaps(runtimeGaps, outcomeGaps);
        if (outcomeGaps.length > 0 && latestSubmission !== undefined && latestValidation !== undefined) {
          persistDeliverables(latestSubmission, latestValidation);
        }
      }

      const validation = latestValidation!;
      const isDegraded =
        !validation.passed ||
        !validation.hasReviewData ||
        runtimeGaps.length > 0 ||
        outcome.budgetExhausted ||
        outcome.errorMessage !== undefined;

      const lines: string[] = [
        `[product-designer status=${isDegraded ? 'degraded' : 'ok'}] 提交次数=${submissionCount}，PRD 12 项=${validation.checklist.passedCount}/${validation.checklist.totalCount}，引用覆盖率=${(validation.coverage.ratio * 100).toFixed(1)}%（${validation.coverage.coveredClaims}/${validation.coverage.totalClaims}）`,
        `已落盘产物：design/${INSIGHTS_FILE}、design/${PRD_FILE}、design/${FEATURES_FILE}、design/${PROTOTYPE_BRIEF_FILE}、design/${FINAL_REPORT_FILE}`,
      ];

      if (!validation.hasReviewData || validation.coverage.ratio < CITATION_COVERAGE_THRESHOLD || !validation.passed) {
        lines.push(`${UNVERIFIED_DATA_TAG} 存在未通过数据溯源或降级项，详情见 design/${FINAL_REPORT_FILE}`);
      }

      const factsMd = renderDataFactsMarkdown(queries);
      if (factsMd.length > 0) {
        lines.push('', factsMd.trimEnd());
      }

      if (runtimeGaps.length > 0) {
        lines.push('', '缺口清单：', ...runtimeGaps.map((gap) => `- ${gap}`));
      }

      return lines.join('\n');
    },
    cleanup: async () => {
      for (const [id, reservation] of admitted) {
        await ctx.ledger.releaseAttempt(reservation, `tool ${id} did not dispatch`);
      }
      admitted.clear();
    },
  };
}

/**
 * 构造 `product-designer` 子 Agent 规格，供 `supervisor` 进程内委托使用。
 */
export function createProductDesignerSubagentSpec(
  options: ProductDesignerSpecOptions = {},
): SubagentSpec {
  return {
    id: PRODUCT_DESIGNER_AGENT_ID,
    description: PRODUCT_DESIGNER_DESCRIPTION,
    tier: 'strong',
    maxTurns: PRODUCT_DESIGNER_MAX_TURNS,
    maxOutputTokens: PRODUCT_DESIGNER_MAX_OUTPUT_TOKENS,
    buildResources: (ctx) => buildDesignerResources(ctx, options),
  };
}
