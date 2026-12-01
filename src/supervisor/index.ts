import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import {
  DefaultResourceLoader,
  SessionManager,
  createAgentSession,
} from '@earendil-works/pi-coding-agent';
import {
  DATA_ANALYST_AGENT_ID,
  DATA_QUERIES_FILE,
  DataQueriesFileSchema,
  type DataAnalystToolset,
} from '../agents/data-analyst/index.js';
import {
  FINAL_REPORT_FILE,
  PRODUCT_DESIGNER_AGENT_ID,
  PRODUCT_DESIGNER_OUTPUT_FILES,
} from '../agents/product-designer/constants.js';
import {
  CLUSTERS_FILE,
  REVIEWS_FILE,
  REVIEW_SCOUT_AGENT_ID,
  ReviewSchema,
} from '../agents/review-scout/index.js';
import {
  CustomSkillInjectionSchema,
  type CustomSkillInjection,
} from '../contracts/agent-settings.js';
import { Blackboard, systemClock, type Clock } from '../core/blackboard.js';
import { evaluateBudget } from '../core/budget-guard.js';
import { renderClarificationMarkdown } from '../core/clarify.js';
import {
  FIRST_ROUND,
  GLOBAL_BUDGET,
  LLM_RETRY_DELAYS_MS,
} from '../core/constants.js';
import { createCompactionDisabledExtension } from '../core/harness/compaction.js';
import { resolveHarnessRuntimeBinding } from '../core/harness/model-runtime.js';
import { wrapAgentStreamWithBudget } from '../core/harness/request-budget.js';
import {
  createHarnessSettingsManager,
  type HarnessRetrySettingsOverride,
} from '../core/harness/structured-turn.js';
import { withTaskRunLock } from '../core/harness/task-lock.js';
import {
  attachSessionTraceRecorder,
  type PolicyBlockedInput,
} from '../core/harness/trace-recorder.js';
import { Ledger } from '../core/ledger.js';
import {
  beginSessionTurn,
  commitSessionTurn,
  isValidSessionId,
  readSessionTurns,
  releaseSessionScope,
  renderSessionBlock,
  resolveSessionScopeSync,
  type ResolvedSessionScope,
} from '../core/session.js';
import { deriveTaskId } from '../core/task-id.js';
import type {
  Guards,
  NodeCheckpointSchema,
  NodeName,
  NodeOutput,
  NodeStatus,
  TaskState,
} from '../core/types.js';
import { DwDataSource } from '../mcp/dw/data-source.js';
import {
  MEMORY_RESULT_FILE,
  MemoryStore,
  MemoryWriteResultSchema,
  createMemoryWriter,
  detectCategory,
  recallMemories,
  type MemoryArtifactInput,
  type MemoryWriteResult,
} from '../memory/index.js';
import type { z } from 'zod';
import {
  SUPERVISOR_CLARIFICATION_MD_FILE,
  SUPERVISOR_CLARIFICATION_TITLE,
  SUPERVISOR_FAILED_DELIVERY_TITLE,
  SUPERVISOR_FALLBACK_DELIVERY_TITLE,
  SUPERVISOR_FINAL_RESPONSE_FILE,
  SUPERVISOR_LAYOUT,
  SUPERVISOR_MAX_OUTPUT_TOKENS,
  SUPERVISOR_MAX_TURNS,
  SUPERVISOR_MEMORY_NODE_ID,
  SUPERVISOR_NODE_BUDGETS,
  SUPERVISOR_NODE_ID,
  SUPERVISOR_PIPELINE_ID,
  SUPERVISOR_RESULT_FILE,
  SUPERVISOR_RESULT_VERSION,
  SUPERVISOR_SYSTEM_PROMPT,
  SUPERVISOR_TOOL_NAMES,
} from './constants.js';
import { createSupervisorDryRunProvider } from './dry-run.js';
import {
  formatSupervisorUserPrompt,
  inferPriorCategory,
  summarizeSupervisorTurn,
} from './session.js';
import {
  adaptDwDataSourceToToolset,
  createDefaultReviewScoutToolset,
  createSupervisorTools,
  createUnavailableDataAnalystToolset,
} from './tools.js';
import {
  SupervisorResultFileSchema,
  type SupervisorResultFile,
  type SupervisorRunOptions,
  type SupervisorRunResult,
  type SupervisorSubagentSummary,
  type SupervisorTerminalState,
} from './types.js';

export * from './constants.js';
export * from './types.js';
export * from './tools.js';
export * from './session.js';
export { createSupervisorDryRunProvider } from './dry-run.js';

type NodeCheckpoint = z.infer<typeof NodeCheckpointSchema>;

function allPassGuards(): Guards {
  return { status: true, budget: true, schema: true, wallclock: true };
}

function pushUniqueGap(target: string[], gap: string): void {
  const trimmed = gap.trim();
  if (trimmed.length > 0 && !target.includes(trimmed)) {
    target.push(trimmed);
  }
}

function mergeUniqueGaps(...lists: readonly (readonly string[])[]): string[] {
  const merged: string[] = [];
  for (const list of lists) {
    for (const item of list) pushUniqueGap(merged, item);
  }
  return merged;
}

function findLatestAssistantMessage(messages: readonly AgentMessage[]): AssistantMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === 'assistant') return message;
  }
  return undefined;
}

function assistantTextOf(message: AssistantMessage | undefined): string {
  if (message === undefined) return '';
  return message.content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('')
    .trim();
}

function buildSupervisorSystemPrompt(supervisorSkills: readonly CustomSkillInjection[]): string {
  if (supervisorSkills.length === 0) return SUPERVISOR_SYSTEM_PROMPT;
  return [
    SUPERVISOR_SYSTEM_PROMPT,
    '',
    '## 自定义扩展规则（由编排层显式注入）',
    '',
    ...supervisorSkills.map((skill) => `### ${skill.name}\n\n${skill.content}`),
  ].join('\n');
}

function combineStatus(current: NodeStatus, incoming: NodeStatus): NodeStatus {
  if (current === 'failed' || incoming === 'failed') return 'failed';
  if (current === 'degraded' || incoming === 'degraded') return 'degraded';
  return 'ok';
}

function subagentOutputPath(blackboard: Blackboard, agent: NodeName): string {
  if (agent === DATA_ANALYST_AGENT_ID) {
    return blackboard.relativePathFor(DATA_ANALYST_AGENT_ID, DATA_QUERIES_FILE);
  }
  if (agent === REVIEW_SCOUT_AGENT_ID) {
    const hasClusters = blackboard.readFile(REVIEW_SCOUT_AGENT_ID, CLUSTERS_FILE) !== null;
    return blackboard.relativePathFor(
      REVIEW_SCOUT_AGENT_ID,
      hasClusters ? CLUSTERS_FILE : REVIEWS_FILE,
    );
  }
  return blackboard.relativePathFor(PRODUCT_DESIGNER_AGENT_ID, FINAL_REPORT_FILE);
}

function readCategoryFromQueriesFile(blackboard: Blackboard, gaps: string[]): string | undefined {
  const raw = blackboard.readFile(DATA_ANALYST_AGENT_ID, DATA_QUERIES_FILE);
  if (raw === null) return undefined;
  try {
    const parsed = DataQueriesFileSchema.safeParse(JSON.parse(raw) as unknown);
    if (!parsed.success) return undefined;
    for (let index = parsed.data.queries.length - 1; index >= 0; index -= 1) {
      const query = parsed.data.queries[index];
      if (query === undefined) continue;
      const categoryFilter = query.evidence.filters.find(
        (filter) => filter.source === 'user' && filter.dimension === 'category',
      );
      const firstValue = categoryFilter?.values[0];
      if (firstValue !== undefined) {
        return detectCategory(firstValue) ?? firstValue;
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    pushUniqueGap(gaps, `读取 data/${DATA_QUERIES_FILE} 推导品类失败（${message}）`);
  }
  return undefined;
}

function resolveFinalCategory(
  explicitCategory: string | undefined,
  blackboard: Blackboard,
  input: string,
  priorCategory: string | undefined,
  gaps: string[],
): string | undefined {
  if (explicitCategory !== undefined && explicitCategory.trim().length > 0) {
    return detectCategory(explicitCategory) ?? explicitCategory.trim();
  }
  const fromQueries = readCategoryFromQueriesFile(blackboard, gaps);
  if (fromQueries !== undefined) return fromQueries;
  const fromInput = detectCategory(input);
  if (fromInput !== null) return fromInput;
  return priorCategory;
}

function collectMemoryArtifacts(blackboard: Blackboard): MemoryArtifactInput[] {
  const candidates: readonly { readonly node: NodeName; readonly file: string }[] = [
    { node: PRODUCT_DESIGNER_AGENT_ID, file: PRODUCT_DESIGNER_OUTPUT_FILES[0] },
    { node: PRODUCT_DESIGNER_AGENT_ID, file: PRODUCT_DESIGNER_OUTPUT_FILES[1] },
    { node: PRODUCT_DESIGNER_AGENT_ID, file: PRODUCT_DESIGNER_OUTPUT_FILES[2] },
    { node: PRODUCT_DESIGNER_AGENT_ID, file: FINAL_REPORT_FILE },
    { node: DATA_ANALYST_AGENT_ID, file: DATA_QUERIES_FILE },
    { node: SUPERVISOR_NODE_ID, file: SUPERVISOR_FINAL_RESPONSE_FILE },
  ];

  const artifacts: MemoryArtifactInput[] = [];
  for (const item of candidates) {
    const content = blackboard.readFile(item.node, item.file);
    if (content !== null && content.trim().length > 0) {
      artifacts.push({
        path: blackboard.relativePathFor(item.node, item.file),
        content,
      });
    }
  }
  return artifacts;
}

function collectReviewSourceIds(blackboard: Blackboard, gaps: string[]): ReadonlySet<string> {
  const raw = blackboard.readFile(REVIEW_SCOUT_AGENT_ID, REVIEWS_FILE);
  if (raw === null) return new Set<string>();

  const ids = new Set<string>();
  let invalidRows = 0;
  for (const line of raw.split('\n')) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = ReviewSchema.safeParse(JSON.parse(line) as unknown);
      if (parsed.success) {
        ids.add(parsed.data.sourceId);
      } else {
        invalidRows += 1;
      }
    } catch {
      invalidRows += 1;
    }
  }
  if (invalidRows > 0) {
    pushUniqueGap(gaps, `提取 raw/${REVIEWS_FILE} sourceIds 时跳过 ${invalidRows} 行不合法记录`);
  }
  return ids;
}

function readTerminalResultFile(blackboard: Blackboard, taskId: string, stateName: string): SupervisorResultFile {
  const raw = blackboard.readFile(SUPERVISOR_NODE_ID, SUPERVISOR_RESULT_FILE);
  if (raw === null) {
    throw new Error(
      `终态任务 ${taskId}（state=${stateName}）缺失 ${SUPERVISOR_RESULT_FILE}，拒绝重复执行`,
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(raw) as unknown;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `终态任务 ${taskId}（state=${stateName}）的 ${SUPERVISOR_RESULT_FILE} 不是合法 JSON：${message}`,
      { cause: error },
    );
  }
  const parsed = SupervisorResultFileSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(
      `终态任务 ${taskId}（state=${stateName}）的 ${SUPERVISOR_RESULT_FILE} 不符合契约：${parsed.error.message}`,
    );
  }
  return parsed.data;
}

function finalMarkdownFileForState(
  state: SupervisorTerminalState,
): typeof SUPERVISOR_CLARIFICATION_MD_FILE | typeof SUPERVISOR_FINAL_RESPONSE_FILE {
  return state === 'CLARIFYING'
    ? SUPERVISOR_CLARIFICATION_MD_FILE
    : SUPERVISOR_FINAL_RESPONSE_FILE;
}

function persistMemoryResultFallback(blackboard: Blackboard, reason: string): MemoryWriteResult {
  const fallback = MemoryWriteResultSchema.parse({
    status: 'failed',
    reason,
    writtenIds: [],
    added: 0,
    updated: 0,
    deleted: 0,
    rejected: [],
    skipped: 0,
    supersededCount: 0,
    gaps: [reason],
  });
  blackboard.writeJson(SUPERVISOR_MEMORY_NODE_ID, MEMORY_RESULT_FILE, fallback);
  return fallback;
}

function persistExtraGapsOnDisk(
  blackboard: Blackboard,
  resultFile: SupervisorResultFile,
  gaps: readonly string[],
  clock: Clock,
): SupervisorResultFile {
  const updatedResult: SupervisorResultFile = SupervisorResultFileSchema.parse({
    ...resultFile,
    gaps: [...gaps],
  });
  blackboard.writeJson(SUPERVISOR_NODE_ID, SUPERVISOR_RESULT_FILE, updatedResult);
  const currentState = blackboard.loadState();
  if (currentState !== null) {
    blackboard.saveState({
      ...currentState,
      updatedAt: new Date(clock.now()).toISOString(),
      ...(gaps.length > 0 ? { gaps: [...gaps] } : {}),
    });
  }
  return updatedResult;
}

/**
 * M9 Supervisor 主控编排统一入口：
 * 在单个进程内以受控 Pi `AgentSession` 调度 `data-analyst`、`review-scout`、`product-designer`，
 * 共享 `Blackboard`、`Ledger`、`Trace`、短期会话继承与长期记忆读写闭环。
 */
export async function runSupervisorTask(
  options: SupervisorRunOptions,
): Promise<SupervisorRunResult> {
  const input = options.input.trim();
  if (input.length === 0) {
    throw new Error('Supervisor 输入不能为空');
  }

  const clock = options.clock ?? systemClock;
  const cwd = options.cwd ?? process.cwd();
  const tasksDir = options.tasksDir ?? path.resolve(cwd, 'tasks');
  const dryRun = options.dryRun === true;
  const provider =
    options.provider ?? (dryRun ? createSupervisorDryRunProvider() : undefined);
  if (provider === undefined) {
    throw new Error('缺少 provider：生产调用请注入 options.provider（或设置 dryRun: true）');
  }

  const sessionId = options.sessionId;
  if (sessionId !== undefined && !isValidSessionId(sessionId)) {
    throw new Error(`非法的会话标识：${sessionId}`);
  }
  const taskId = options.taskId ?? deriveTaskId(input, sessionId);

  let resolvedSession: ResolvedSessionScope | undefined;
  let sessionBlock: string | null = null;
  let priorCategory: string | undefined;
  let sessionTurnMeta: { readonly turn: number } | undefined;

  if (sessionId !== undefined) {
    resolvedSession = resolveSessionScopeSync(tasksDir, sessionId, options.sessionScope);
    try {
      const turns = readSessionTurns(tasksDir, sessionId);
      sessionBlock = renderSessionBlock(turns);
      priorCategory = inferPriorCategory(turns);
      sessionTurnMeta = beginSessionTurn(tasksDir, sessionId, {
        taskId,
        pipeline: SUPERVISOR_PIPELINE_ID,
        input,
        at: new Date(clock.now()).toISOString(),
      });
    } catch (error) {
      releaseSessionScope(resolvedSession);
      throw error;
    }
  }

  try {
    const taskDir = path.join(tasksDir, taskId);
    return await withTaskRunLock(taskDir, async () => {
      const blackboard = Blackboard.open(tasksDir, taskId, SUPERVISOR_LAYOUT, clock);
      let state = blackboard.loadState();

      if (state !== null && SUPERVISOR_LAYOUT.terminalStates.includes(state.state)) {
        const existingResult = readTerminalResultFile(blackboard, taskId, state.state);
        const sessionTurn =
          sessionId !== undefined
            ? commitSessionTurn(tasksDir, sessionId, {
                taskId,
                draft: summarizeSupervisorTurn(blackboard, existingResult),
              })
            : undefined;
        return {
          taskId,
          taskDir: blackboard.taskDir,
          state: existingResult.state,
          degraded: existingResult.degraded,
          title: existingResult.title,
          answer: existingResult.answer,
          finalResponsePath: blackboard.pathFor(
            SUPERVISOR_NODE_ID,
            finalMarkdownFileForState(existingResult.state),
          ),
          ...(existingResult.clarification !== undefined
            ? { clarification: existingResult.clarification }
            : {}),
          ...(existingResult.category !== undefined ? { category: existingResult.category } : {}),
          outOfScope: existingResult.outOfScope,
          subagents: existingResult.subagents,
          gaps: existingResult.gaps,
          ...(sessionTurn !== undefined ? { sessionTurn } : {}),
        };
      }

      if (state === null) {
        blackboard.initState(taskId, {
          pipeline: SUPERVISOR_PIPELINE_ID,
          input,
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(sessionTurnMeta !== undefined ? { turn: sessionTurnMeta.turn } : {}),
        });
        state = blackboard.saveBudgetPolicy(structuredClone(SUPERVISOR_NODE_BUDGETS), 2);
      } else if (state.budgets === undefined || state.budgetPolicyVersion !== 2) {
        state = blackboard.saveBudgetPolicy(
          state.budgets ?? structuredClone(SUPERVISOR_NODE_BUDGETS),
          2,
        );
      }

      const effectiveBudgets = state.budgets ?? SUPERVISOR_NODE_BUDGETS;
      const ledger = new Ledger(blackboard, clock, effectiveBudgets);

      const transitionState = (
        to: TaskState['state'],
        guards: Guards,
        reason: string,
        patch: Partial<TaskState> = {},
      ): TaskState => {
        const current = blackboard.loadState() ?? state!;
        const nowIso = new Date(clock.now()).toISOString();
        const next: TaskState = {
          ...current,
          ...patch,
          state: to,
          updatedAt: nowIso,
        };
        blackboard.saveState(next);
        blackboard.appendEvent({
          v: 1,
          ts: nowIso,
          name: 'state.transition',
          taskId,
          node: SUPERVISOR_NODE_ID,
          round: FIRST_ROUND,
          from: current.state,
          to,
          guards,
          reason,
        });
        state = next;
        return next;
      };

      if (state.state === 'INIT') {
        transitionState('RUNNING', allPassGuards(), '开始执行 Supervisor 主控调度');
      }

      if (sessionBlock !== null) {
        blackboard.appendEvent({
          v: 1,
          ts: new Date(clock.now()).toISOString(),
          name: 'session.context',
          taskId,
          node: SUPERVISOR_NODE_ID,
          round: FIRST_ROUND,
          from: state.state,
          to: state.state,
          guards: allPassGuards(),
          reason: `注入了本会话上文（${sessionBlock.split('\n').length} 行）`,
        });
      }

      const startupGaps: string[] = [];
      const shouldUseMemory = options.enableMemory ?? !dryRun;
      let memoryStore: MemoryStore | undefined = options.memoryStore;
      let memoryBlock: string | null = null;

      if (shouldUseMemory) {
        try {
          memoryStore ??= new MemoryStore(tasksDir, SUPERVISOR_PIPELINE_ID);
          const recalled = recallMemories(memoryStore, {
            query: input,
            nowMs: clock.now(),
            taskId,
            ...(priorCategory !== undefined ? { categoryHint: priorCategory } : {}),
          });
          memoryBlock = recalled.block;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          pushUniqueGap(startupGaps, `长期记忆召回失败（已跳过）：${message}`);
        }
      }

      const validatedSkills =
        options.customSkills !== undefined && options.customSkills.length > 0
          ? CustomSkillInjectionSchema.parse(options.customSkills)
          : [];
      const supervisorSkills = validatedSkills.filter((skill) =>
        skill.nodes.includes(SUPERVISOR_NODE_ID),
      );
      const productDesignerSkills = validatedSkills.filter((skill) =>
        skill.nodes.includes(PRODUCT_DESIGNER_AGENT_ID),
      );
      const systemPrompt = buildSupervisorSystemPrompt(supervisorSkills);

      let ownedDwDataSource: DwDataSource | undefined;
      let dataAnalystToolset: DataAnalystToolset;
      if (options.dataAnalystToolset !== undefined) {
        dataAnalystToolset = options.dataAnalystToolset;
      } else if (options.dwDataSource !== undefined) {
        dataAnalystToolset = adaptDwDataSourceToToolset(options.dwDataSource);
      } else {
        try {
          ownedDwDataSource = await DwDataSource.create(
            options.dwRole !== undefined ? { role: options.dwRole } : undefined,
          );
          dataAnalystToolset = adaptDwDataSourceToToolset(ownedDwDataSource);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          pushUniqueGap(startupGaps, `数仓数据源初始化失败（${message}），已降级注入不可用兜底工具集`);
          dataAnalystToolset = createUnavailableDataAnalystToolset(message);
        }
      }

      const reviewScoutToolset = options.reviewScoutToolset ?? createDefaultReviewScoutToolset();

      const runId = randomUUID();
      const round = FIRST_ROUND;
      const startedMs = clock.now();
      const supervisorLimit = ledger.limitOf(SUPERVISOR_NODE_ID);
      const deadlineMs = Math.min(
        Date.parse(state.startedAt) + GLOBAL_BUDGET.wallclockMs,
        clock.now() + supervisorLimit.wallclockMs,
      );

      let turns = 0;
      let budgetExhausted = false;
      let lastAssistantText = '';
      let executionErrorMessage: string | undefined;
      let unhandledSessionError: unknown;
      let pendingClockSleepMs = 0;
      let traceUnsubscribe: (() => void) | undefined;
      let retryUnsubscribe: (() => void) | undefined;
      let abortCleanup: (() => void) | undefined;
      let disposeSession: (() => void) | undefined;

      const policyHook: { record?: (item: PolicyBlockedInput) => void } = {};
      const toolsBundle = createSupervisorTools({
        runId,
        round,
        deadlineMs,
        cwd,
        provider,
        blackboard,
        ledger,
        clock,
        dataAnalystToolset,
        reviewScoutToolset,
        ...(options.reviewScoutMcp !== undefined ? { reviewScoutMcp: options.reviewScoutMcp } : {}),
        ...(options.reviewTargetCount !== undefined
          ? { reviewTargetCount: options.reviewTargetCount }
          : {}),
        ...(productDesignerSkills.length > 0 ? { productDesignerSkills } : {}),
        recordPolicyBlocked: (item) => {
          policyHook.record?.(item);
        },
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });

      try {
        const binding = await resolveHarnessRuntimeBinding(provider, {
          node: SUPERVISOR_NODE_ID,
          isBudgetWarning: () =>
            evaluateBudget(ledger.usedOf(SUPERVISOR_NODE_ID), ledger.limitOf(SUPERVISOR_NODE_ID))
              .level === 'warning',
        });

        const delegateBackoffToClock =
          clock !== systemClock && options.retrySettings?.baseDelayMs === undefined;
        const effectiveRetrySettings: HarnessRetrySettingsOverride | undefined =
          delegateBackoffToClock
            ? { ...options.retrySettings, baseDelayMs: 0 }
            : options.retrySettings;
        const settingsManager = createHarnessSettingsManager(effectiveRetrySettings, false);

        const resourceLoader = new DefaultResourceLoader({
          cwd,
          agentDir: cwd,
          settingsManager,
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          systemPromptOverride: () => systemPrompt,
          appendSystemPromptOverride: () => [],
          extensionFactories: [
            createCompactionDisabledExtension(),
            (pi) => {
              pi.on('before_agent_start', () => ({ systemPrompt }));
            },
            toolsBundle.policyExtension,
          ],
        });
        await resourceLoader.reload();

        const { sessionDir, sessionFile } = blackboard.sessionFileFor(
          SUPERVISOR_NODE_ID,
          round,
          runId,
        );
        const initialSelection = binding.getModelForTier('strong');
        const { session } = await createAgentSession({
          cwd,
          modelRuntime: binding.modelRuntime,
          model: initialSelection.model,
          thinkingLevel: initialSelection.thinkingLevel,
          tools: [...SUPERVISOR_TOOL_NAMES],
          customTools: [...toolsBundle.tools],
          resourceLoader,
          settingsManager,
          sessionManager: SessionManager.open(sessionFile, sessionDir, cwd),
        });
        disposeSession = () => session.dispose();

        const trace = attachSessionTraceRecorder(session, {
          blackboard,
          clock,
          node: SUPERVISOR_NODE_ID,
          runId,
          round,
          getRequestId: () => `${runId}-turn-${turns + 1}`,
        });
        traceUnsubscribe = trace.unsubscribe;
        policyHook.record = trace.recordPolicyBlocked;

        retryUnsubscribe = session.subscribe((event) => {
          if (event.type !== 'auto_retry_start') return;
          if (delegateBackoffToClock) {
            const plannedDelayMs =
              LLM_RETRY_DELAYS_MS[event.attempt - 1] ??
              LLM_RETRY_DELAYS_MS[0] * 2 ** Math.max(0, event.attempt - 1);
            pendingClockSleepMs = plannedDelayMs;
            pushUniqueGap(
              startupGaps,
              `主控模型调用失败（${event.errorMessage}）：${plannedDelayMs}ms 后第 ${event.attempt} 次重试`,
            );
            return;
          }
          pushUniqueGap(
            startupGaps,
            `主控模型调用失败（${event.errorMessage}）：${event.delayMs}ms 后第 ${event.attempt} 次重试`,
          );
        });

        if (options.signal !== undefined) {
          if (options.signal.aborted) {
            void session.abort();
          } else {
            const onAbort = () => {
              void session.abort();
            };
            options.signal.addEventListener('abort', onAbort, { once: true });
            abortCleanup = () => options.signal?.removeEventListener('abort', onAbort);
          }
        }

        session.agent.toolExecution = 'sequential';
        session.agent.streamFunction = wrapAgentStreamWithBudget(session.agent.streamFunction, {
          ledger,
          clock,
          node: SUPERVISOR_NODE_ID,
          runId,
          round,
          deadlineMs,
          requestedMaxOutputTokens: SUPERVISOR_MAX_OUTPUT_TOKENS,
          getRequestId: () => `${runId}-turn-${turns + 1}`,
          beforeAttempt: delegateBackoffToClock
            ? async () => {
                if (pendingClockSleepMs > 0) {
                  const delayMs = pendingClockSleepMs;
                  pendingClockSleepMs = 0;
                  await clock.sleep(delayMs);
                }
              }
            : undefined,
          onBudgetRejected: (error) => {
            budgetExhausted = true;
            pushUniqueGap(startupGaps, `主控模型预算耗尽（${error.dimension}）`);
          },
        });

        const previousFinishTurn = session.agent.finishTurn;
        session.agent.finishTurn = async (turn, signal) => {
          const decision = await previousFinishTurn?.(turn, signal);
          turns += 1;
          if (budgetExhausted) return { action: 'end' };
          if (turn.message.stopReason === 'error' || turn.message.stopReason === 'aborted') {
            return { action: 'end' };
          }
          if (toolsBundle.shouldStop()) return { action: 'end' };
          if (turns >= SUPERVISOR_MAX_TURNS) {
            if (turn.toolResults.length > 0) {
              pushUniqueGap(
                startupGaps,
                `主控调度达到 ${SUPERVISOR_MAX_TURNS} 轮上限，已结束会话并进入兜底交付`,
              );
            }
            return { action: 'end' };
          }
          return decision ?? undefined;
        };

        await session.bindExtensions({});
        const userPrompt = formatSupervisorUserPrompt(input, sessionBlock, memoryBlock);
        await session.prompt(userPrompt, { expandPromptTemplates: false });

        const lastAssistant = findLatestAssistantMessage(session.messages);
        lastAssistantText = assistantTextOf(lastAssistant);
        if (session.agent.state.errorMessage) {
          executionErrorMessage = session.agent.state.errorMessage;
        } else if (lastAssistant?.stopReason === 'error' || lastAssistant?.stopReason === 'aborted') {
          executionErrorMessage =
            lastAssistant.errorMessage ?? `主控模型请求失败（${lastAssistant.stopReason}）`;
        }
        if (executionErrorMessage !== undefined && !budgetExhausted) {
          pushUniqueGap(startupGaps, `主控模型执行异常：${executionErrorMessage}`);
        }
      } catch (error) {
        unhandledSessionError = error;
        const message = error instanceof Error ? error.message : String(error);
        pushUniqueGap(startupGaps, `主控编排运行异常：${message}`);
      } finally {
        abortCleanup?.();
        traceUnsubscribe?.();
        retryUnsubscribe?.();
        disposeSession?.();
        await toolsBundle.cleanup();
        if (ownedDwDataSource !== undefined) {
          try {
            ownedDwDataSource.close();
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            pushUniqueGap(startupGaps, `关闭自建数仓连接失败：${message}`);
          }
        }
      }

      const fatalToolError = toolsBundle.getFatalError();
      if (fatalToolError !== undefined) {
        const message =
          fatalToolError instanceof Error ? fatalToolError.message : String(fatalToolError);
        pushUniqueGap(startupGaps, `主控工具内部异常：${message}`);
      }

      const subagents: readonly SupervisorSubagentSummary[] = toolsBundle.getSubagents();
      const runtimeGaps = toolsBundle.getRuntimeGaps();
      const clarification = toolsBundle.getClarification();
      const explicitDelivery = toolsBundle.getDelivery();

      const nowIso = new Date(clock.now()).toISOString();
      const checkpoints: Record<string, NodeCheckpoint> = { ...state.checkpoints };
      for (const summary of subagents) {
        const existing = checkpoints[summary.agent];
        const nextStatus =
          existing === undefined ? summary.status : combineStatus(existing.status, summary.status);
        checkpoints[summary.agent] = {
          node: summary.agent,
          round: FIRST_ROUND,
          status: nextStatus,
          outputPath: subagentOutputPath(blackboard, summary.agent),
          usage: ledger.usageOf(summary.agent, toolsBundle.getSubagentWallclockMs(summary.agent)),
          updatedAt: nowIso,
        };
      }

      let terminalState: SupervisorTerminalState;
      let degraded: boolean;
      let title: string;
      let answer: string;
      let relFinalResponsePath: string;
      let outOfScope = false;
      let mergedGaps: string[];

      if (clarification !== undefined) {
        terminalState = 'CLARIFYING';
        mergedGaps = mergeUniqueGaps(
          startupGaps,
          runtimeGaps,
          ...subagents.map((sub) => sub.gaps),
        );
        degraded = mergedGaps.length > 0 || subagents.some((sub) => sub.status !== 'ok');
        title = SUPERVISOR_CLARIFICATION_TITLE;
        answer = renderClarificationMarkdown(SUPERVISOR_CLARIFICATION_TITLE, clarification);
        relFinalResponsePath = blackboard.relativePathFor(
          SUPERVISOR_NODE_ID,
          SUPERVISOR_CLARIFICATION_MD_FILE,
        );
      } else if (explicitDelivery !== undefined) {
        terminalState = 'DONE';
        mergedGaps = mergeUniqueGaps(startupGaps, explicitDelivery.gaps);
        outOfScope = explicitDelivery.outOfScope;
        degraded =
          explicitDelivery.degraded || (!outOfScope && mergedGaps.length > 0);
        title = explicitDelivery.title;
        answer = explicitDelivery.answer;
        relFinalResponsePath = explicitDelivery.relativePath;
      } else {
        const hasFatalStartupOrToolError =
          (unhandledSessionError !== undefined || fatalToolError !== undefined) &&
          !budgetExhausted &&
          subagents.length === 0 &&
          lastAssistantText.length === 0;
        terminalState = hasFatalStartupOrToolError ? 'FAILED' : 'DONE';
        const fallbackReason = budgetExhausted
          ? '主控预算耗尽前未调用交付工具，已执行确定性降级兜底'
          : hasFatalStartupOrToolError
            ? '主控执行发生未恢复异常，已执行确定性降级兜底'
            : '主控未显式调用交付或澄清工具，已执行确定性降级兜底';
        const fallbackTitle = hasFatalStartupOrToolError
          ? SUPERVISOR_FAILED_DELIVERY_TITLE
          : SUPERVISOR_FALLBACK_DELIVERY_TITLE;
        const fallbackBody =
          lastAssistantText.length > 0
            ? lastAssistantText
            : hasFatalStartupOrToolError
              ? '任务执行过程中遇到异常未能完成交付，请结合缺口清单排查后重试。'
              : '主控会话结束前未显式提交交付结果，以下为已落盘产物与已知缺口的确定性汇总。';

        const fallbackOutcome = toolsBundle.finalizeFallback({
          title: fallbackTitle,
          answer: fallbackBody,
          extraGaps: [...startupGaps, fallbackReason],
          forceDegraded: true,
        });
        degraded = true;
        title = fallbackOutcome.title;
        answer = fallbackOutcome.answer;
        relFinalResponsePath = fallbackOutcome.relativePath;
        mergedGaps = [...fallbackOutcome.gaps];
      }

      const resolvedCategory = outOfScope
        ? undefined
        : resolveFinalCategory(
            explicitDelivery?.category,
            blackboard,
            input,
            priorCategory,
            mergedGaps,
          );

      checkpoints[SUPERVISOR_NODE_ID] = {
        node: SUPERVISOR_NODE_ID,
        round: FIRST_ROUND,
        status: terminalState === 'FAILED' ? 'failed' : degraded ? 'degraded' : 'ok',
        outputPath: relFinalResponsePath,
        usage: ledger.usageOf(SUPERVISOR_NODE_ID, Math.max(0, clock.now() - startedMs)),
        updatedAt: nowIso,
      };

      let resultFile: SupervisorResultFile = SupervisorResultFileSchema.parse({
        v: SUPERVISOR_RESULT_VERSION,
        taskId,
        input,
        state: terminalState,
        degraded,
        title,
        answer,
        finalResponsePath: relFinalResponsePath,
        ...(clarification !== undefined ? { clarification } : {}),
        ...(resolvedCategory !== undefined ? { category: resolvedCategory } : {}),
        outOfScope,
        subagents: [...subagents],
        gaps: mergedGaps,
      });
      blackboard.writeJson(SUPERVISOR_NODE_ID, SUPERVISOR_RESULT_FILE, resultFile);

      const terminalReason =
        terminalState === 'CLARIFYING'
          ? `任务需澄清：${clarification?.question ?? title}`
          : terminalState === 'FAILED'
            ? `任务失败（降级兜底）：${mergedGaps[0] ?? title}`
            : degraded
              ? `任务完成（降级）：${title}`
              : `任务完成：${title}`;

      transitionState(
        terminalState,
        {
          status: terminalState !== 'FAILED',
          budget: !budgetExhausted,
          schema: true,
          wallclock: clock.now() <= deadlineMs,
        },
        terminalReason,
        {
          degraded,
          checkpoints,
          ...(mergedGaps.length > 0 ? { gaps: mergedGaps } : {}),
        },
      );

      let memoryResult: NodeOutput<MemoryWriteResult> | undefined;
      if (
        terminalState === 'DONE' &&
        shouldUseMemory &&
        !outOfScope &&
        resolvedCategory !== undefined
      ) {
        const memStartedMs = clock.now();
        try {
          const effectiveStore =
            memoryStore ?? new MemoryStore(tasksDir, SUPERVISOR_PIPELINE_ID);
          const artifacts = collectMemoryArtifacts(blackboard);
          const reviewSourceIds = collectReviewSourceIds(blackboard, mergedGaps);
          const memoryWriter = createMemoryWriter({ provider, store: effectiveStore });
          memoryResult = await memoryWriter({
            taskId,
            round: FIRST_ROUND,
            blackboard,
            ledger,
            clock,
            scope: { category: resolvedCategory },
            topic: input,
            artifacts,
            reviewSourceIds,
          });
          if (memoryResult.gaps !== undefined) {
            for (const gap of memoryResult.gaps) {
              pushUniqueGap(mergedGaps, gap);
            }
          }
          const memIso = new Date(clock.now()).toISOString();
          const currentState = blackboard.loadState() ?? state!;
          blackboard.saveState({
            ...currentState,
            updatedAt: memIso,
            ...(mergedGaps.length > 0 ? { gaps: mergedGaps } : {}),
            checkpoints: {
              ...currentState.checkpoints,
              [SUPERVISOR_MEMORY_NODE_ID]: {
                node: SUPERVISOR_MEMORY_NODE_ID,
                round: FIRST_ROUND,
                status: memoryResult.status,
                outputPath: blackboard.relativePathFor(
                  SUPERVISOR_MEMORY_NODE_ID,
                  MEMORY_RESULT_FILE,
                ),
                usage: memoryResult.usage,
                updatedAt: memIso,
              },
            },
          });
          blackboard.appendEvent({
            v: 1,
            ts: memIso,
            name: 'state.transition',
            taskId,
            node: SUPERVISOR_MEMORY_NODE_ID,
            round: FIRST_ROUND,
            from: 'DONE',
            to: 'DONE',
            guards: allPassGuards(),
            reason: `长期记忆写入 ${memoryResult.status}（新增 ${memoryResult.data?.added ?? 0} / 更新 ${memoryResult.data?.updated ?? 0} / 删除 ${memoryResult.data?.deleted ?? 0} 条）`,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const failureReason = `长期记忆写入失败（不影响任务 DONE 终态）：${message}`;
          pushUniqueGap(mergedGaps, failureReason);
          const fallbackData = persistMemoryResultFallback(blackboard, failureReason);
          const memUsage = ledger.usageOf(
            SUPERVISOR_MEMORY_NODE_ID,
            Math.max(0, clock.now() - memStartedMs),
          );
          memoryResult = {
            node: SUPERVISOR_MEMORY_NODE_ID,
            status: 'failed',
            data: fallbackData,
            usage: memUsage,
            gaps: [failureReason],
          };
          const memIso = new Date(clock.now()).toISOString();
          const currentState = blackboard.loadState() ?? state!;
          blackboard.saveState({
            ...currentState,
            updatedAt: memIso,
            gaps: mergedGaps,
            checkpoints: {
              ...currentState.checkpoints,
              [SUPERVISOR_MEMORY_NODE_ID]: {
                node: SUPERVISOR_MEMORY_NODE_ID,
                round: FIRST_ROUND,
                status: 'failed',
                outputPath: blackboard.relativePathFor(
                  SUPERVISOR_MEMORY_NODE_ID,
                  MEMORY_RESULT_FILE,
                ),
                usage: memUsage,
                updatedAt: memIso,
              },
            },
          });
          blackboard.appendEvent({
            v: 1,
            ts: memIso,
            name: 'state.transition',
            taskId,
            node: SUPERVISOR_MEMORY_NODE_ID,
            round: FIRST_ROUND,
            from: 'DONE',
            to: 'DONE',
            guards: allPassGuards(),
            reason: failureReason,
          });
        }
        resultFile = persistExtraGapsOnDisk(blackboard, resultFile, mergedGaps, clock);
      }

      let sessionTurn: { readonly written: boolean; readonly turn: number } | undefined;
      if (sessionId !== undefined) {
        try {
          const draft = summarizeSupervisorTurn(blackboard, resultFile);
          sessionTurn = commitSessionTurn(tasksDir, sessionId, { taskId, draft });
          if (draft.status === 'summary_unavailable') {
            for (const gap of draft.gaps) pushUniqueGap(mergedGaps, gap);
            resultFile = persistExtraGapsOnDisk(blackboard, resultFile, mergedGaps, clock);
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          pushUniqueGap(mergedGaps, `会话轮次提交失败（不影响终态）：${message}`);
          resultFile = persistExtraGapsOnDisk(blackboard, resultFile, mergedGaps, clock);
        }
      }

      return {
        taskId,
        taskDir: blackboard.taskDir,
        state: resultFile.state,
        degraded: resultFile.degraded,
        title: resultFile.title,
        answer: resultFile.answer,
        finalResponsePath: blackboard.pathFor(
          SUPERVISOR_NODE_ID,
          finalMarkdownFileForState(resultFile.state),
        ),
        ...(resultFile.clarification !== undefined
          ? { clarification: resultFile.clarification }
          : {}),
        ...(resultFile.category !== undefined ? { category: resultFile.category } : {}),
        outOfScope: resultFile.outOfScope,
        subagents: resultFile.subagents,
        gaps: [...mergedGaps],
        ...(memoryResult !== undefined ? { memoryResult } : {}),
        ...(sessionTurn !== undefined ? { sessionTurn } : {}),
      };
    });
  } finally {
    if (resolvedSession !== undefined) {
      releaseSessionScope(resolvedSession);
    }
  }
}
