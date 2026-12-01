import { defineTool, type ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import {
  DATA_ANALYST_AGENT_ID,
  DATA_QUERIES_FILE,
  DataQueriesFileSchema,
  createDataAnalystSubagentSpec,
  renderQueriesFactMarkdown,
  type DataAnalystToolset,
  type DataQueriesFile,
} from '../agents/data-analyst/index.js';
import {
  FINAL_REPORT_FILE,
  PRODUCT_DESIGNER_AGENT_ID,
  PRODUCT_DESIGNER_OUTPUT_FILES,
  REPORT_DISCLAIMER_TEXT,
} from '../agents/product-designer/constants.js';
import { createProductDesignerSubagentSpec } from '../agents/product-designer/index.js';
import {
  CLUSTERS_FILE,
  REVIEWS_FILE,
  REVIEW_SCOUT_AGENT_ID,
  createReviewScoutSubagentSpec,
  type ReviewScoutMcpBinding,
  type ReviewScoutToolset,
} from '../agents/review-scout/index.js';
import type { CustomSkillInjection } from '../contracts/agent-settings.js';
import type { Blackboard, Clock } from '../core/blackboard.js';
import { renderClarificationMarkdown } from '../core/clarify.js';
import {
  createDelegateSubagentTool,
  type SubagentRunResult,
  type SubagentSpec,
  type SubagentTool,
} from '../core/harness/subagent-runner.js';
import type { PolicyBlockedInput } from '../core/harness/trace-recorder.js';
import { BudgetExceededError, type AttemptReservation, type Ledger } from '../core/ledger.js';
import type { LlmProvider, NodeName } from '../core/types.js';
import type { DwDataSource } from '../mcp/dw/data-source.js';
import { listReviews } from '../mcp/rihua-data/data-source.js';
import {
  DELIVER_FINAL_RESPONSE_TOOL_NAME,
  DELEGATE_SUBAGENT_TOOL_NAME,
  REQUEST_CLARIFICATION_TOOL_NAME,
  SUPERVISOR_CLARIFICATION_JSON_FILE,
  SUPERVISOR_CLARIFICATION_MD_FILE,
  SUPERVISOR_CLARIFICATION_TITLE,
  SUPERVISOR_FINAL_RESPONSE_FILE,
  SUPERVISOR_NODE_ID,
  SUPERVISOR_TOOL_NAMES,
} from './constants.js';
import {
  DeliverFinalResponseInputSchema,
  RequestClarificationInputSchema,
  type DeliverFinalResponseInput,
  type RequestClarificationInput,
  type SupervisorSubagentSummary,
} from './types.js';

/**
 * Supervisor 主控工具集、数据源适配与工具拦截策略（M9-3）：
 * - `adaptDwDataSourceToToolset` 无损透传语义层 `GovernanceError`（含 `.code`）；
 * - `delegate_subagent` 复用 M9-1 `createDelegateSubagentTool` 并严禁二次预扣 ledger；
 * - `request_clarification` / `deliver_final_response` 走共享 Ledger 预扣/派发/结算与 cleanup；
 * - 交付时核验 `data/queries.json` 与 `design/final-report.md`，由代码确定性渲染数字与免责声明。
 */

const SUPERVISOR_TOOL_SET = new Set<string>(SUPERVISOR_TOOL_NAMES);

const CLARIFICATION_PARAMETERS = Type.Object(
  {
    question: Type.String({ minLength: 1, description: '向用户提出的明确澄清问题' }),
    options: Type.Array(
      Type.Object(
        {
          id: Type.String({ minLength: 1 }),
          label: Type.String({ minLength: 1 }),
          description: Type.String({ minLength: 1 }),
        },
        { additionalProperties: false },
      ),
      { minItems: 2, maxItems: 4, description: '2–4 个供用户确认的候选项' },
    ),
    reason: Type.String({ minLength: 1, description: '触发澄清的原因说明' }),
  },
  { additionalProperties: false },
);

const DELIVER_FINAL_RESPONSE_PARAMETERS = Type.Object(
  {
    title: Type.String({ minLength: 1, description: '最终答复标题' }),
    answer: Type.String({ minLength: 1, description: '面向用户的完整回答正文' }),
    category: Type.Optional(Type.String({ minLength: 1, description: '识别或沿用的日化品类' })),
    highlights: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), { description: '核心要点列表' }),
    ),
    gaps: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), { description: '数据缺口、权限拒绝或降级提示' }),
    ),
    outOfScope: Type.Optional(
      Type.Boolean({ description: '是否为超出日化问数与调研能力范围的礼貌引导' }),
    ),
  },
  { additionalProperties: false },
);

/** 将只读 `DwDataSource` 适配为 `data-analyst` 工具集，无损透传 `GovernanceError`。 */
export function adaptDwDataSourceToToolset(dw: DwDataSource): DataAnalystToolset {
  return {
    searchMetrics: (input) => dw.searchMetrics(input.keyword),
    describeMetric: (input) => dw.describeMetric(input.name),
    prepareDescribeMetric: (input) => dw.prepareDescribeMetric(input.name),
    queryMetric: (input) => dw.queryMetric(input),
    prepareQueryMetric: (input) => dw.prepareQueryMetric(input),
  };
}

/** 构造直连本地只读评论数据集的 `ReviewScoutToolset`。 */
export function createDefaultReviewScoutToolset(): ReviewScoutToolset {
  return {
    listReviews: (input) => listReviews(input),
  };
}

/** 当数仓连接初始化失败时注入的受控兜底工具集（使 `data-analyst` 明确失败并留存 gap）。 */
export function createUnavailableDataAnalystToolset(reason: string): DataAnalystToolset {
  const fail = (): never => {
    throw new Error(`数仓数据源不可用：${reason}`);
  };
  return {
    searchMetrics: () => fail(),
    describeMetric: () => fail(),
    prepareDescribeMetric: () => fail,
    queryMetric: async () => fail(),
    prepareQueryMetric: () => async () => fail(),
  };
}

export interface CreateSupervisorToolsOptions {
  readonly runId: string;
  readonly round: number;
  readonly deadlineMs: number;
  readonly cwd: string;
  readonly provider: LlmProvider;
  readonly blackboard: Blackboard;
  readonly ledger: Ledger;
  readonly clock: Clock;
  readonly dataAnalystToolset: DataAnalystToolset;
  readonly reviewScoutToolset: ReviewScoutToolset;
  readonly reviewScoutMcp?: ReviewScoutMcpBinding;
  readonly reviewTargetCount?: number;
  readonly productDesignerSkills?: readonly CustomSkillInjection[];
  readonly recordPolicyBlocked: (input: PolicyBlockedInput) => void;
  readonly signal?: AbortSignal;
}

export interface SupervisorDeliveryOutcome {
  readonly title: string;
  readonly answer: string;
  readonly category?: string;
  readonly outOfScope: boolean;
  readonly degraded: boolean;
  readonly gaps: readonly string[];
  readonly relativePath: string;
}

export interface SupervisorToolsBundle {
  readonly tools: readonly SubagentTool[];
  readonly policyExtension: ExtensionFactory;
  readonly shouldStop: () => boolean;
  readonly getClarification: () => RequestClarificationInput | undefined;
  readonly getDelivery: () => SupervisorDeliveryOutcome | undefined;
  readonly getSubagents: () => readonly SupervisorSubagentSummary[];
  readonly getSubagentWallclockMs: (agent: NodeName) => number;
  readonly getRuntimeGaps: () => readonly string[];
  readonly getFatalError: () => unknown;
  readonly finalizeFallback: (input: {
    readonly title: string;
    readonly answer: string;
    readonly extraGaps?: readonly string[];
    readonly forceDegraded?: boolean;
  }) => SupervisorDeliveryOutcome;
  readonly cleanup: () => Promise<void>;
}

function pushUniqueGap(target: string[], gap: string): void {
  const trimmed = gap.trim();
  if (trimmed.length > 0 && !target.includes(trimmed)) {
    target.push(trimmed);
  }
}

function collectExistingArtifacts(blackboard: Blackboard): readonly {
  readonly label: string;
  readonly path: string;
}[] {
  const candidates: readonly { readonly node: NodeName; readonly file: string; readonly label: string }[] = [
    { node: DATA_ANALYST_AGENT_ID, file: DATA_QUERIES_FILE, label: '数据中台查询事实' },
    { node: REVIEW_SCOUT_AGENT_ID, file: REVIEWS_FILE, label: '脱敏原始评论' },
    { node: REVIEW_SCOUT_AGENT_ID, file: CLUSTERS_FILE, label: '评论聚类摘要' },
    { node: PRODUCT_DESIGNER_AGENT_ID, file: PRODUCT_DESIGNER_OUTPUT_FILES[0], label: '产品洞察报告' },
    { node: PRODUCT_DESIGNER_AGENT_ID, file: PRODUCT_DESIGNER_OUTPUT_FILES[1], label: 'PRD 需求文档' },
    { node: PRODUCT_DESIGNER_AGENT_ID, file: PRODUCT_DESIGNER_OUTPUT_FILES[2], label: '结构化需求清单' },
    { node: PRODUCT_DESIGNER_AGENT_ID, file: PRODUCT_DESIGNER_OUTPUT_FILES[3], label: '原型说明' },
    { node: PRODUCT_DESIGNER_AGENT_ID, file: FINAL_REPORT_FILE, label: '调研最终报告' },
  ];

  const found: { readonly label: string; readonly path: string }[] = [];
  for (const item of candidates) {
    const content = blackboard.readFile(item.node, item.file);
    if (content !== null) {
      found.push({
        label: item.label,
        path: blackboard.relativePathFor(item.node, item.file),
      });
    }
  }
  return found;
}

function inspectPersistedDataQueries(
  blackboard: Blackboard,
  gaps: string[],
): {
  readonly queriesFile: DataQueriesFile | null;
  readonly degraded: boolean;
} {
  const raw = blackboard.readFile(DATA_ANALYST_AGENT_ID, DATA_QUERIES_FILE);
  if (raw === null) {
    return { queriesFile: null, degraded: false };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    pushUniqueGap(gaps, `data/${DATA_QUERIES_FILE} JSON 解析失败（${message}）`);
    return { queriesFile: null, degraded: true };
  }

  const parsed = DataQueriesFileSchema.safeParse(parsedJson);
  if (!parsed.success) {
    pushUniqueGap(gaps, `data/${DATA_QUERIES_FILE} 校验失败：${parsed.error.message}`);
    return { queriesFile: null, degraded: true };
  }

  const file = parsed.data;
  let degraded = false;
  if (file.denied !== undefined) {
    degraded = true;
    pushUniqueGap(gaps, `数据中台越权拒绝（${file.denied.code}）：${file.denied.message}`);
  }
  if (file.queries.length === 0 && file.denied === undefined) {
    degraded = true;
    pushUniqueGap(gaps, '数据中台未取到可用查询结果');
  }
  for (const record of file.queries) {
    if (!record.validation.ok) {
      degraded = true;
      for (const gap of record.validation.gaps) {
        pushUniqueGap(gaps, gap);
      }
    }
  }
  if (file.gaps.length > 0) {
    degraded = true;
    for (const gap of file.gaps) {
      pushUniqueGap(gaps, gap);
    }
  }

  return { queriesFile: file, degraded };
}

function wrapSubagentSpecTiming(
  spec: SubagentSpec,
  onStarted: (runId: string) => void,
): SubagentSpec {
  return {
    ...spec,
    buildResources: (ctx) => {
      onStarted(ctx.runId);
      return spec.buildResources(ctx);
    },
  };
}

/** 构造主控 3 个工具与 `tool_call` 拦截扩展（严格防止 `delegate_subagent` 双重预扣）。 */
export function createSupervisorTools(
  options: CreateSupervisorToolsOptions,
): SupervisorToolsBundle {
  const { blackboard, ledger, clock } = options;

  let finalized = false;
  let clarificationOutcome: RequestClarificationInput | undefined;
  let deliveryOutcome: SupervisorDeliveryOutcome | undefined;
  const subagents: SupervisorSubagentSummary[] = [];
  const subagentStartMsByRunId = new Map<string, number>();
  const subagentDurationMsByAgent = new Map<NodeName, number>();
  const runtimeGaps: string[] = [];
  let fatalError: unknown;

  const admitted = new Map<string, AttemptReservation>();
  const auditedCallIds = new Set<string>();
  let toolAttempt = 0;

  const shouldStop = (): boolean => finalized || fatalError !== undefined;

  const renderAndWriteFinalResponse = (
    input: DeliverFinalResponseInput,
    extraGaps: readonly string[],
    forceDegraded: boolean,
  ): SupervisorDeliveryOutcome => {
    const mergedGaps: string[] = [];
    for (const gap of runtimeGaps) pushUniqueGap(mergedGaps, gap);
    for (const gap of extraGaps) pushUniqueGap(mergedGaps, gap);
    for (const gap of input.gaps ?? []) pushUniqueGap(mergedGaps, gap);
    for (const sub of subagents) {
      for (const gap of sub.gaps) pushUniqueGap(mergedGaps, gap);
    }

    const { queriesFile, degraded: queriesDegraded } = inspectPersistedDataQueries(
      blackboard,
      mergedGaps,
    );
    const designFinalReport = blackboard.readFile(PRODUCT_DESIGNER_AGENT_ID, FINAL_REPORT_FILE);
    const designDegraded =
      designFinalReport !== null && /^>\s*状态：degraded\b/m.test(designFinalReport);
    const subagentDegraded = subagents.some((sub) => sub.status !== 'ok');

    const degraded =
      forceDegraded ||
      queriesDegraded ||
      designDegraded ||
      subagentDegraded ||
      (input.outOfScope !== true && mergedGaps.length > 0);

    const outOfScope = input.outOfScope === true;
    const artifacts = collectExistingArtifacts(blackboard);

    let effectiveAnswer = input.answer.trim();
    if (queriesFile?.denied !== undefined && !effectiveAnswer.includes(queriesFile.denied.code)) {
      effectiveAnswer = `${effectiveAnswer}\n\n> 权限校验说明（${queriesFile.denied.code}）：${queriesFile.denied.message}`;
    } else if (
      queriesFile !== null &&
      queriesFile.queries.some((record) => !record.validation.ok) &&
      !effectiveAnswer.includes('无数据') &&
      !effectiveAnswer.includes('NULL') &&
      !effectiveAnswer.includes('截至')
    ) {
      effectiveAnswer = `${effectiveAnswer}\n\n> 数据校验提醒：本次查询存在空结果或覆盖范围限制，未将缺失数据当作 0 汇报。`;
    }

    const lines: string[] = [
      `# ${input.title}`,
      '',
      `> 状态：${degraded ? 'degraded' : 'ok'} ｜ 任务：${blackboard.taskId}${
        input.category !== undefined ? ` ｜ 品类：${input.category}` : ''
      }${outOfScope ? ' ｜ 能力范围引导' : ''}`,
      '',
      effectiveAnswer,
    ];

    if (input.highlights !== undefined && input.highlights.length > 0) {
      lines.push('', '## 核心要点', '', ...input.highlights.map((item) => `- ${item}`));
    }

    if (queriesFile !== null) {
      lines.push('', renderQueriesFactMarkdown(queriesFile));
    }

    if (artifacts.length > 0) {
      lines.push(
        '',
        '## 产物索引',
        '',
        ...artifacts.map((artifact) => `- ${artifact.label}：\`${artifact.path}\``),
      );
    }

    if (mergedGaps.length > 0) {
      lines.push('', '## 缺口与提醒', '', ...mergedGaps.map((gap) => `- ${gap}`));
    }

    if (designFinalReport !== null) {
      lines.push('', '## 免责声明', '', REPORT_DISCLAIMER_TEXT);
    }

    const markdown = `${lines.join('\n')}\n`;
    blackboard.writeFile(SUPERVISOR_NODE_ID, SUPERVISOR_FINAL_RESPONSE_FILE, markdown);

    const outcome: SupervisorDeliveryOutcome = {
      title: input.title,
      answer: effectiveAnswer,
      ...(input.category !== undefined ? { category: input.category } : {}),
      outOfScope,
      degraded,
      gaps: mergedGaps,
      relativePath: blackboard.relativePathFor(SUPERVISOR_NODE_ID, SUPERVISOR_FINAL_RESPONSE_FILE),
    };
    return outcome;
  };

  const rawSpecs: readonly SubagentSpec[] = [
    createDataAnalystSubagentSpec({ toolset: options.dataAnalystToolset }),
    createReviewScoutSubagentSpec({
      toolset: options.reviewScoutToolset,
      ...(options.reviewScoutMcp !== undefined ? { mcp: options.reviewScoutMcp } : {}),
      ...(options.reviewTargetCount !== undefined
        ? { targetReviewCount: options.reviewTargetCount }
        : {}),
    }),
    createProductDesignerSubagentSpec({
      ...(options.productDesignerSkills !== undefined
        ? { customSkills: options.productDesignerSkills }
        : {}),
    }),
  ];

  const timedSpecs = rawSpecs.map((spec) =>
    wrapSubagentSpecTiming(spec, (subRunId) => {
      subagentStartMsByRunId.set(subRunId, clock.now());
    }),
  );

  const delegateTool = createDelegateSubagentTool({
    specs: timedSpecs,
    parentNode: SUPERVISOR_NODE_ID,
    parentRunId: options.runId,
    parentDepth: 0,
    provider: options.provider,
    blackboard,
    ledger,
    clock,
    cwd: options.cwd,
    round: options.round,
    deadlineMs: options.deadlineMs,
    onPolicyBlocked: options.recordPolicyBlocked,
    onSubagentResult: (result: SubagentRunResult) => {
      const startedAt = subagentStartMsByRunId.get(result.runId);
      subagentStartMsByRunId.delete(result.runId);
      if (startedAt !== undefined) {
        const elapsed = Math.max(0, clock.now() - startedAt);
        const prev = subagentDurationMsByAgent.get(result.agent) ?? 0;
        subagentDurationMsByAgent.set(result.agent, prev + elapsed);
      }
      subagents.push({
        agent: result.agent,
        runId: result.runId,
        status: result.status,
        turns: result.turns,
        truncated: result.truncated,
        gaps: [...result.gaps],
        ...(result.errorMessage !== undefined ? { errorMessage: result.errorMessage } : {}),
      });
    },
  });

  const settleTool = async (
    reservation: AttemptReservation,
    name: string,
    status: 'ok' | 'failed',
  ): Promise<void> => {
    try {
      await ledger.settleAttempt(reservation, {
        status,
        name,
        latencyMs: Math.max(0, clock.now() - reservation.reservedAtMs),
      });
    } catch (error) {
      fatalError ??= error;
      throw error;
    }
  };

  const dispatchAdmittedTool = async (
    toolCallId: string,
    toolName: string,
    signal?: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly reservation: AttemptReservation }
    | {
        readonly ok: false;
        readonly result: {
          content: { type: 'text'; text: string }[];
          details: Record<string, never>;
          isError: true;
        };
      }
  > => {
    const reservation = admitted.get(toolCallId);
    if (reservation === undefined) {
      return {
        ok: false,
        result: {
          content: [{ type: 'text' as const, text: `工具 ${toolName} 未通过准入预扣。` }],
          details: {},
          isError: true,
        },
      };
    }
    admitted.delete(toolCallId);

    if (signal?.aborted) {
      await ledger.releaseAttempt(reservation, 'tool aborted before dispatch');
      return {
        ok: false,
        result: {
          content: [{ type: 'text' as const, text: '工具调用已取消，未执行。' }],
          details: {},
          isError: true,
        },
      };
    }

    try {
      await ledger.markAttemptDispatching(reservation);
    } catch (error) {
      fatalError ??= error;
      await ledger.releaseAttempt(reservation, 'tool dispatch transition failed');
      throw error;
    }

    return { ok: true, reservation };
  };

  const clarificationTool = defineTool({
    name: REQUEST_CLARIFICATION_TOOL_NAME,
    label: REQUEST_CLARIFICATION_TOOL_NAME,
    description:
      '当问题口径不唯一或缺乏品类且无历史线索时，向用户发出 2–4 个结构化候选项以澄清意图（调用后立即结束本轮）。',
    parameters: CLARIFICATION_PARAMETERS,
    execute: async (toolCallId, rawArgs, signal) => {
      const dispatch = await dispatchAdmittedTool(
        toolCallId,
        REQUEST_CLARIFICATION_TOOL_NAME,
        signal,
      );
      if (!dispatch.ok) return dispatch.result;

      const parsed = RequestClarificationInputSchema.safeParse(rawArgs);
      if (!parsed.success) {
        await settleTool(dispatch.reservation, REQUEST_CLARIFICATION_TOOL_NAME, 'failed');
        const detail = parsed.error.issues
          .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
          .join('；');
        return {
          content: [
            {
              type: 'text' as const,
              text: `澄清参数不合法（${detail}）：请提供 question、2–4 个 options 与 reason。`,
            },
          ],
          details: {},
          isError: true,
        };
      }

      try {
        blackboard.writeJson(
          SUPERVISOR_NODE_ID,
          SUPERVISOR_CLARIFICATION_JSON_FILE,
          parsed.data,
        );
        const markdown = `${renderClarificationMarkdown(SUPERVISOR_CLARIFICATION_TITLE, parsed.data)}\n`;
        blackboard.writeFile(SUPERVISOR_NODE_ID, SUPERVISOR_CLARIFICATION_MD_FILE, markdown);
      } catch (error) {
        fatalError ??= error;
        await settleTool(dispatch.reservation, REQUEST_CLARIFICATION_TOOL_NAME, 'failed');
        throw error;
      }

      await settleTool(dispatch.reservation, REQUEST_CLARIFICATION_TOOL_NAME, 'ok');
      clarificationOutcome = parsed.data;
      finalized = true;

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              status: 'clarifying',
              question: parsed.data.question,
              optionCount: parsed.data.options.length,
            }),
          },
        ],
        details: {},
      };
    },
  });

  const deliverTool = defineTool({
    name: DELIVER_FINAL_RESPONSE_TOOL_NAME,
    label: DELIVER_FINAL_RESPONSE_TOOL_NAME,
    description:
      '交付最终答复并生成 final-response.md（自动核验 data/queries.json 与 design/final-report.md，调用后结束本轮）。',
    parameters: DELIVER_FINAL_RESPONSE_PARAMETERS,
    execute: async (toolCallId, rawArgs, signal) => {
      const dispatch = await dispatchAdmittedTool(
        toolCallId,
        DELIVER_FINAL_RESPONSE_TOOL_NAME,
        signal,
      );
      if (!dispatch.ok) return dispatch.result;

      const parsed = DeliverFinalResponseInputSchema.safeParse(rawArgs);
      if (!parsed.success) {
        await settleTool(dispatch.reservation, DELIVER_FINAL_RESPONSE_TOOL_NAME, 'failed');
        const detail = parsed.error.issues
          .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
          .join('；');
        return {
          content: [
            {
              type: 'text' as const,
              text: `交付参数不合法（${detail}）：请修正后重新调用 ${DELIVER_FINAL_RESPONSE_TOOL_NAME}。`,
            },
          ],
          details: {},
          isError: true,
        };
      }

      let outcome: SupervisorDeliveryOutcome;
      try {
        outcome = renderAndWriteFinalResponse(parsed.data, [], false);
      } catch (error) {
        fatalError ??= error;
        await settleTool(dispatch.reservation, DELIVER_FINAL_RESPONSE_TOOL_NAME, 'failed');
        throw error;
      }

      await settleTool(dispatch.reservation, DELIVER_FINAL_RESPONSE_TOOL_NAME, 'ok');
      deliveryOutcome = outcome;
      finalized = true;

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              status: outcome.degraded ? 'degraded' : 'ok',
              finalResponsePath: outcome.relativePath,
              outOfScope: outcome.outOfScope,
              gaps: outcome.gaps,
            }),
          },
        ],
        details: {},
      };
    },
  });

  const policyExtension: ExtensionFactory = (pi) => {
    pi.on('tool_call', async ({ toolName, toolCallId, parentToolCallId }) => {
      auditedCallIds.add(toolCallId);
      const parent = parentToolCallId !== undefined ? { parentToolCallId } : {};

      if (!SUPERVISOR_TOOL_SET.has(toolName)) {
        pushUniqueGap(runtimeGaps, `拦截白名单外工具调用：${toolName}`);
        options.recordPolicyBlocked({
          target: 'tool',
          toolName,
          toolCallId,
          ...parent,
          code: 'tool_not_allowed',
          reason: `工具 ${toolName} 不在主控白名单内`,
        });
        return {
          block: true,
          reason: `工具 ${toolName} 不在主控白名单中，仅可使用：${SUPERVISOR_TOOL_NAMES.join('、')}。`,
        };
      }

      if (shouldStop()) {
        options.recordPolicyBlocked({
          target: 'tool',
          toolName,
          toolCallId,
          ...parent,
          code: 'already_finalized',
          reason: '任务已澄清或交付，跳过后续工具调用',
        });
        return {
          block: true,
          reason: '本轮任务已进入终态，请勿继续调用工具。',
        };
      }

      // 关键：delegate_subagent 内部已自行预扣并结算共享 Ledger，主控拦截层绝不双重预扣。
      if (toolName === DELEGATE_SUBAGENT_TOOL_NAME) {
        return undefined;
      }

      try {
        const reservation = await ledger.reserveToolAttempt({
          node: SUPERVISOR_NODE_ID,
          runId: options.runId,
          toolCallId: `${toolCallId}-${++toolAttempt}`,
          name: toolName,
          deadlineMs: options.deadlineMs,
        });
        admitted.set(toolCallId, reservation);
        return undefined;
      } catch (error) {
        if (error instanceof BudgetExceededError) {
          const reason = `工具额度已耗尽（${error.dimension}）`;
          pushUniqueGap(runtimeGaps, reason);
          options.recordPolicyBlocked({
            target: 'tool',
            toolName,
            toolCallId,
            ...parent,
            code: 'tool_budget_exhausted',
            reason,
          });
          return { block: true, reason: `${reason}。` };
        }
        fatalError ??= error;
        const message = error instanceof Error ? error.message : String(error);
        pushUniqueGap(runtimeGaps, `工具 ${toolName} 准入失败：${message}`);
        options.recordPolicyBlocked({
          target: 'tool',
          toolName,
          toolCallId,
          ...parent,
          code: 'tool_admission_failed',
          reason: `工具准入失败：${message}`,
        });
        return { block: true, reason: '工具准入失败。' };
      }
    });

    pi.on('tool_execution_end', (event) => {
      if (event.isError && event.durationMs === undefined && !auditedCallIds.has(event.toolCallId)) {
        pushUniqueGap(runtimeGaps, `工具 ${event.toolName} 未执行：参数校验失败或工具未注册`);
      }
      auditedCallIds.delete(event.toolCallId);
    });
  };

  return {
    tools: [delegateTool, clarificationTool, deliverTool],
    policyExtension,
    shouldStop,
    getClarification: () => clarificationOutcome,
    getDelivery: () => deliveryOutcome,
    getSubagents: () => [...subagents],
    getSubagentWallclockMs: (agent) => subagentDurationMsByAgent.get(agent) ?? 0,
    getRuntimeGaps: () => [...runtimeGaps],
    getFatalError: () => fatalError,
    finalizeFallback: (input) =>
      renderAndWriteFinalResponse(
        {
          title: input.title,
          answer: input.answer,
          outOfScope: false,
        },
        input.extraGaps ?? [],
        input.forceDegraded ?? true,
      ),
    cleanup: async () => {
      for (const [id, reservation] of admitted.entries()) {
        admitted.delete(id);
        try {
          await ledger.releaseAttempt(reservation, `tool ${id} did not dispatch`);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          pushUniqueGap(runtimeGaps, `释放未派发工具预扣失败（${id}）：${message}`);
        }
      }
    },
  };
}
