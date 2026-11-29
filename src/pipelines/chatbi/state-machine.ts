import path from 'node:path';
import { type Clock, Blackboard, systemClock } from '../../core/blackboard.js';
import { withTaskRunLock, type TaskLockOptions } from '../../core/harness/task-lock.js';
import { Ledger } from '../../core/ledger.js';
import type { LlmProvider, NodeOutput, PlatformEvent, StateName, TaskState } from '../../core/types.js';
import {
  CHATBI_LAYOUT,
  CHATBI_MAX_SELF_CORRECT_ROUNDS,
  CHATBI_MIN_CONFIDENCE,
  CHATBI_NODE_BUDGETS,
  DATA_MAX_DATE,
  VALIDATION_FILE,
} from './constants.js';
import { candidateMetrics } from './arbitrate.js';
import { runArbitration } from './nodes/arbitrate.js';
import {
  buildAnswer,
  buildClarification,
  buildDenied,
  readUnderstanding,
  validateQueryResult,
  writeAnswer,
  type ValidationOutcome,
} from './nodes/answer.js';
import { runQueryAgent, type QueryAgentResult } from './nodes/query.js';
import { runUnderstand } from './nodes/understand.js';
import {
  ChatbiResultSchema,
  type ArbitrationRecord,
  type ChatbiResult,
  type ChatbiStateName,
  type ChatbiToolset,
  type MetricCatalogItem,
  type Understanding,
  type ValidationIssue,
} from './types.js';

/**
 * chatbi 状态机（M4-5 / M5-3）：
 *
 *   ASKED → UNDERSTANDING → METRIC_MATCHING ─┬─ QUERYING → VALIDATING → ANSWERING → DONE
 *                                            ├─ CLARIFYING（置信度低 / 多口径词需澄清）
 *                                            └─ DENIED（角色范围越权，编译期拒绝）
 *   任意步骤失败 → FAILED（仍产出带缺口的 result.json，R-ERR-04）
 *
 * M5-3：METRIC_MATCHING 先由代码算口径候选，命中 ≥2 个时单次 LLM 裁决（模型只在候选内选），
 * 结论落 arbitration/arbitration.json 并发 caliber.arbitrated 事件；M5 前不再额外加状态。
 * M4 起不做 SELF_CORRECT（M5 补齐）。
 */

export interface ChatbiRunOptions {
  rootDir: string;
  taskId: string;
  question: string;
  provider: LlmProvider;
  toolset: ChatbiToolset;
  /** 指标目录（装配层从语义层注入，节点不 import mcp）。 */
  catalog: readonly MetricCatalogItem[];
  clock?: Clock;
  /**
   * M5.5-3：本会话上文（装配层用 core/session 渲染的确定性文本块）。
   * 缺省 = 独立单轮任务，行为与 M5 完全一致。
   */
  sessionContext?: string;
  /** M5.5-3：所属会话与轮次（落进 state，面板据此把追问串起来）。 */
  sessionId?: string;
  turn?: number;
  /** M7-11：执行级互斥锁参数（测试用短超时注入；生产缺省 5s）。 */
  lockOptions?: TaskLockOptions;
}

const allPass = { status: true, budget: true, schema: true, wallclock: true };

/** M5-3：口径裁决单独发一条事件（不是状态转移），面板时间线可直接看到裁决理由。 */
function emitCaliberEvent(blackboard: Blackboard, taskId: string, clock: Clock, reason: string): void {
  const event: PlatformEvent = {
    v: 1,
    ts: new Date(clock.now()).toISOString(),
    name: 'caliber.arbitrated',
    taskId,
    node: 'arbitrate',
    from: 'METRIC_MATCHING',
    to: 'METRIC_MATCHING',
    guards: allPass,
    reason,
  };
  blackboard.appendEvent(event);
}

function failedResult(taskId: string, question: string, gaps: string[]): ChatbiResult {
  return ChatbiResultSchema.parse({
    taskId,
    question,
    state: 'FAILED',
    status: 'failed',
    gaps,
  });
}

/**
 * 终态任务的 answer/result.json：缺失 / 非法 JSON / 不合契约一律显式失败（R-ERR-03/04）。
 * 不静默从头重跑：那会重复消耗预算并覆盖既有产物，且状态机不会回到起点。
 */
function readTerminalResult(blackboard: Blackboard, taskId: string, stateName: string): ChatbiResult {
  const file = 'answer/result.json';
  const invalid = (reason: string): Error =>
    new Error(
      `终态任务 ${taskId}（state=${stateName}）的 ${file} ${reason}：拒绝静默重跑整条流水线（会重复消耗预算并覆盖既有产物），请人工确认后清理任务目录`,
    );

  const raw = blackboard.readFile('answer', 'result.json');
  if (raw === null) throw invalid('缺失');

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw invalid(`不是合法 JSON（${error instanceof Error ? error.message : String(error)}）`);
  }

  const parsed = ChatbiResultSchema.safeParse(json);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw invalid(`不符合 ChatbiResultSchema（${detail}）`);
  }
  return parsed.data;
}

/** 入口（M7-11）：整段任务执行持 `.run.lock`，同 taskId 第二个进程 fail-fast。 */
export async function runChatbi(options: ChatbiRunOptions): Promise<ChatbiResult> {
  return await withTaskRunLock(
    path.join(options.rootDir, options.taskId),
    () => runChatbiExclusive(options),
    options.lockOptions ?? {},
  );
}

async function runChatbiExclusive(options: ChatbiRunOptions): Promise<ChatbiResult> {
  const clock = options.clock ?? systemClock;
  const blackboard = Blackboard.open(options.rootDir, options.taskId, CHATBI_LAYOUT, clock);
  const ledger = new Ledger(blackboard, clock, CHATBI_NODE_BUDGETS);
  let state =
    blackboard.loadState() ??
    blackboard.initState(options.taskId, {
      pipeline: 'chatbi',
      input: options.question,
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      ...(options.turn === undefined ? {} : { turn: options.turn }),
    });
  // M5-1：预算表随任务落盘一次，面板据此显示"预算余量"
  if (state.budgets === undefined) {
    blackboard.saveBudgets(CHATBI_NODE_BUDGETS);
    state = blackboard.loadState() ?? state;
  }

  /** R-OBS-01：每次状态转移必发事件（from/to/guards/node/ts）。patch 用于随转移落盘轮次等字段。 */
  const transition = (
    to: ChatbiStateName,
    from: string,
    reason: string,
    patch: Partial<TaskState> = {},
  ): void => {
    const nowIso = new Date(clock.now()).toISOString();
    const current = blackboard.loadState() ?? state;
    blackboard.saveState({ ...current, ...patch, state: to, updatedAt: nowIso });
    const event: PlatformEvent = {
      v: 1,
      ts: nowIso,
      name: 'state.transition',
      taskId: options.taskId,
      from: from as StateName,
      to,
      guards: allPass,
      reason,
    };
    blackboard.appendEvent(event);
  };

  const finishAnswer = (answer: ReturnType<typeof buildAnswer>): ChatbiResult => {
    const result = writeAnswer(blackboard, answer, options.taskId);
    return result;
  };

  if (CHATBI_LAYOUT.terminalStates.includes(state.state)) {
    return readTerminalResult(blackboard, options.taskId, state.state);
  }

  try {
    // ① UNDERSTANDING：单次 LLM（R-NOD-01），输出结构化请求
    transition('UNDERSTANDING', state.state, '开始解析问题');
    if (options.sessionContext !== undefined) {
      // M5.5-3：带上会话上文时发一条事件（面板可见"这一轮参考了前几轮"）
      blackboard.appendEvent({
        v: 1,
        ts: new Date(clock.now()).toISOString(),
        name: 'session.context',
        taskId: options.taskId,
        node: 'understand',
        from: 'UNDERSTANDING',
        to: 'UNDERSTANDING',
        guards: allPass,
        reason: `注入了本会话上文（${options.sessionContext.split('\n').length} 行）`,
      });
    }
    const understandingOutput: NodeOutput<Understanding> = await runUnderstand(
      { provider: options.provider, ledger, clock, blackboard },
      options.question,
      options.catalog,
      options.sessionContext,
    );
    const understanding = understandingOutput.data;
    if (understanding === undefined) {
      const result = failedResult(options.taskId, options.question, [
        '理解节点未产出结构化结果：',
        ...(understandingOutput.gaps ?? []),
      ]);
      blackboard.writeJson('answer', 'result.json', result);
      transition('FAILED', 'UNDERSTANDING', '理解节点失败');
      return result;
    }

    // ② METRIC_MATCHING：代码算口径候选；多候选先裁决，再按理解结果匹配（M5-3）
    transition('METRIC_MATCHING', 'UNDERSTANDING', '匹配认证指标');
    const candidates = candidateMetrics(options.question, options.catalog);
    let metric = options.catalog.find((item) => item.name === understanding.metric);
    let effective: Understanding = understanding;
    let arbitration: ArbitrationRecord | undefined;
    let arbitrated = false;

    if (candidates.length >= 2) {
      const output = await runArbitration(
        { provider: options.provider, ledger, clock, blackboard },
        options.question,
        candidates,
      );
      arbitration = output.data;
      const chosen =
        arbitration === undefined
          ? undefined
          : options.catalog.find((item) => item.name === arbitration?.metric);
      if (arbitration !== undefined && arbitration.decision === 'proceed' && chosen !== undefined) {
        emitCaliberEvent(
          blackboard,
          options.taskId,
          clock,
          `口径裁决：选 ${arbitration.metric}（置信度 ${arbitration.confidence.toFixed(2)}）`,
        );
        metric = chosen;
        effective = { ...understanding, metric: chosen.name };
        arbitrated = true;
      } else {
        if (arbitration !== undefined) {
          emitCaliberEvent(
            blackboard,
            options.taskId,
            clock,
            `口径裁决建议澄清（置信度 ${arbitration.confidence.toFixed(2)}）：${arbitration.reasoning}`,
          );
        }
        const answer = buildClarification(
          options.question,
          understanding,
          options.catalog,
          candidates,
          arbitration,
          output.gaps === undefined ? undefined : output.gaps.join('；'),
        );
        const result = writeAnswer(blackboard, answer, options.taskId);
        transition(
          'CLARIFYING',
          'METRIC_MATCHING',
          arbitration === undefined ? '口径裁决未产出结论，出选项澄清' : '口径裁决建议澄清，出选项',
        );
        return result;
      }
    }

    const lowConfidence =
      understanding.intent === 'clarify' || understanding.confidence < CHATBI_MIN_CONFIDENCE;
    if (!arbitrated && (lowConfidence || metric === undefined)) {
      const answer = buildClarification(
        options.question,
        understanding,
        options.catalog,
        candidates,
        arbitration,
      );
      const result = writeAnswer(blackboard, answer, options.taskId);
      transition('CLARIFYING', 'METRIC_MATCHING', '置信度不足或指标无法唯一确定，出选项澄清');
      return result;
    }

    // ③ QUERYING：小型 agent loop，只经语义层工具；越权由编译期拒绝并转 DENIED
    transition(
      'QUERYING',
      'METRIC_MATCHING',
      `按指标 ${metric?.name ?? '?'} 查询${arbitrated ? '（经口径裁决）' : ''}`,
    );

    /** 越权拒绝的统一处置：写 DENIED 答案并返回；非越权返回 null（继续处理结果）。 */
    const denialOf = (outcome: QueryAgentResult): ChatbiResult | null => {
      if (outcome.denied === undefined) return null;
      const answer = writeAnswer(blackboard, buildDenied(options.question, outcome.denied), options.taskId);
      transition('DENIED', 'QUERYING', `编译期治理拒绝：${outcome.denied.message}`);
      return answer;
    };

    // 日期取自理解结果，取数和重查都不能改题；超出数据覆盖时按原意图检查权限。
    const normalizeRequest = (request: unknown) => effective.timeRange.start > DATA_MAX_DATE
      ? {
          metric: effective.metric, dimensions: effective.dimensions,
          granularity: effective.granularity, filters: effective.filters,
          comparison: effective.comparison, timeRange: effective.timeRange,
        }
      : { ...request as Record<string, unknown>, timeRange: effective.timeRange };
    const toolset: ChatbiToolset = {
      ...options.toolset,
      prepareQueryMetric: (request) => {
        const normalized = normalizeRequest(request);
        return options.toolset.prepareQueryMetric?.(normalized) ?? (() => options.toolset.queryMetric(normalized));
      },
    };
    const first = await runQueryAgent({
      cwd: blackboard.taskDir,
      provider: options.provider,
      toolset,
      ledger,
      clock,
      question: options.question,
      understanding: effective,
    });
    const deniedAnswer = denialOf(first);
    if (deniedAnswer !== null) return deniedAnswer;
    if (first.result === undefined) {
      const failed = failedResult(options.taskId, options.question, [
        ...first.gaps,
        '未取到可用查询结果，无法作答',
      ]);
      blackboard.writeJson('answer', 'result.json', failed);
      transition('FAILED', 'QUERYING', '查询 agent 未返回结果');
      return failed;
    }
    let queryResult = first.result;

    // ④ VALIDATING + SELF_CORRECT（M5-4）：问题由代码判定；可纠正项最多重查 3 轮，
    //    同类问题重复出现说明重试无意义，提前停止降级作答（不做无上限重试）。
    transition('VALIDATING', 'QUERYING', '校验查询结果合理性');
    let rounds = 0;
    let lastSignature = '';
    const correctionGaps: string[] = [];
    const correctionIssues: ValidationIssue[] = [];
    let validation = validateQueryResult(queryResult, effective);
    for (;;) {
      blackboard.writeJson('query', VALIDATION_FILE, {
        ...validation,
        rowCount: queryResult.rowCount,
        attempt: rounds + 1,
      });
      const correctable = validation.issues.filter((issue) => issue.correctable);
      const signature = validation.issues
        .map((issue) => issue.code)
        .sort()
        .join('|');
      if (
        validation.ok ||
        correctable.length === 0 ||
        rounds >= CHATBI_MAX_SELF_CORRECT_ROUNDS ||
        signature === lastSignature
      ) {
        break;
      }
      lastSignature = signature;
      rounds += 1;
      correctionIssues.push(...validation.issues);
      transition(
        'SELF_CORRECT',
        'VALIDATING',
        `校验未通过（${signature}），第 ${rounds} 轮自纠错`,
        { round: (state.round ?? 1) + rounds },
      );
      transition('QUERYING', 'SELF_CORRECT', `按校验问题重查（第 ${rounds} 轮）`);
      const retry = await runQueryAgent({
      cwd: blackboard.taskDir,
        provider: options.provider,
        toolset,
        ledger,
        clock,
        question: options.question,
        understanding: effective,
        correction: { round: rounds, issues: correctable },
      });
      const retryDenied = denialOf(retry);
      if (retryDenied !== null) return retryDenied;
      if (retry.result === undefined) {
        // 重查没拿到结果：保留上一轮结果降级作答，不把已有数据丢掉（R-ERR-04）
        correctionGaps.push(`第 ${rounds} 轮自纠错未取到结果：${retry.gaps.join('；') || '无缺口说明'}`);
        break;
      }
      queryResult = retry.result;
      transition('VALIDATING', 'QUERYING', `重新校验（第 ${rounds} 轮自纠错后）`);
      validation = validateQueryResult(queryResult, effective);
    }

    const finalValidation: ValidationOutcome =
      correctionGaps.length === 0
        ? validation
        : { ok: false, issues: validation.issues, gaps: [...validation.gaps, ...correctionGaps] };

    // ⑤ ANSWERING：代码拼装答案（数字 + 口径 + 证据链），不额外调模型
    transition(
      'ANSWERING',
      'VALIDATING',
      finalValidation.ok ? '生成带证据链的答案' : '生成带证据链的答案（降级：校验提示见答案）',
    );
    finishAnswer(
      buildAnswer(
        options.question,
        effective,
        queryResult,
        finalValidation,
        arbitration,
        rounds === 0
          ? undefined
          : { rounds, issues: [...correctionIssues, ...finalValidation.issues.filter((issue) => issue.correctable)] },
      ),
    );
    transition(
      'DONE',
      'ANSWERING',
      finalValidation.ok ? '作答完成' : '作答完成（降级：校验提示见答案）',
    );
    return ChatbiResultSchema.parse(blackboard.readJsonOf('answer', 'result.json'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const result = failedResult(options.taskId, options.question, [`流水线异常：${message}`]);
    blackboard.writeJson('answer', 'result.json', result);
    const current = blackboard.loadState()?.state ?? 'ASKED';
    transition('FAILED', current, `异常终止：${message}`);
    return result;
  }
}

export { readUnderstanding };
