import { type Clock, Blackboard, systemClock } from '../../core/blackboard.js';
import { Ledger } from '../../core/ledger.js';
import type { LlmProvider, NodeOutput, PlatformEvent, StateName } from '../../core/types.js';
import {
  CHATBI_LAYOUT,
  CHATBI_MIN_CONFIDENCE,
  CHATBI_NODE_BUDGETS,
  VALIDATION_FILE,
} from './constants.js';
import {
  buildAnswer,
  buildClarification,
  buildDenied,
  readUnderstanding,
  validateQueryResult,
  writeAnswer,
} from './nodes/answer.js';
import { runQueryAgent } from './nodes/query.js';
import { runUnderstand } from './nodes/understand.js';
import {
  ChatbiResultSchema,
  type ChatbiResult,
  type ChatbiStateName,
  type ChatbiToolset,
  type MetricCatalogItem,
  type Understanding,
} from './types.js';

/**
 * chatbi 状态机（M4-5）：
 *
 *   ASKED → UNDERSTANDING → METRIC_MATCHING ─┬─ QUERYING → VALIDATING → ANSWERING → DONE
 *                                            ├─ CLARIFYING（置信度低/歧义）
 *                                            └─ DENIED（角色范围越权，编译期拒绝）
 *   任意步骤失败 → FAILED（仍产出带缺口的 result.json，R-ERR-04）
 *
 * M4 不做 SELF_CORRECT 与口径裁决（M5）；校验不过只降级标注，不额外调模型。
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
}

const allPass = { status: true, budget: true, schema: true, wallclock: true };

function failedResult(taskId: string, question: string, gaps: string[]): ChatbiResult {
  return ChatbiResultSchema.parse({
    taskId,
    question,
    state: 'FAILED',
    status: 'failed',
    gaps,
  });
}

export async function runChatbi(options: ChatbiRunOptions): Promise<ChatbiResult> {
  const clock = options.clock ?? systemClock;
  const blackboard = Blackboard.open(options.rootDir, options.taskId, CHATBI_LAYOUT, clock);
  const ledger = new Ledger(blackboard, clock, CHATBI_NODE_BUDGETS);
  const state = blackboard.loadState() ?? blackboard.initState(options.taskId);

  /** R-OBS-01：每次状态转移必发事件（from/to/guards/node/ts）。 */
  const transition = (to: ChatbiStateName, from: string, reason: string): void => {
    const nowIso = new Date(clock.now()).toISOString();
    const current = blackboard.loadState() ?? state;
    blackboard.saveState({ ...current, state: to, updatedAt: nowIso });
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
    const raw = blackboard.readJsonOf('answer', 'result.json');
    const parsed = ChatbiResultSchema.safeParse(raw);
    if (parsed.success) return parsed.data;
  }

  try {
    // ① UNDERSTANDING：单次 LLM（R-NOD-01），输出结构化请求
    transition('UNDERSTANDING', 'ASKED', '开始解析问题');
    const understandingOutput: NodeOutput<Understanding> = await runUnderstand(
      { provider: options.provider, ledger, clock, blackboard },
      options.question,
      options.catalog,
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

    // ② METRIC_MATCHING：代码校验指标是否存在、置信度是否够（歧义则出选项）
    transition('METRIC_MATCHING', 'UNDERSTANDING', '匹配认证指标');
    const metric = options.catalog.find((item) => item.name === understanding.metric);
    const lowConfidence =
      understanding.intent === 'clarify' || understanding.confidence < CHATBI_MIN_CONFIDENCE;
    if (lowConfidence || metric === undefined) {
      const answer = buildClarification(options.question, understanding, options.catalog);
      const result = writeAnswer(blackboard, answer, options.taskId);
      transition('CLARIFYING', 'METRIC_MATCHING', '置信度不足或指标无法唯一确定，出选项澄清');
      return result;
    }

    // ③ QUERYING：小型 agent loop，只经语义层工具；越权由编译期拒绝并转 DENIED
    transition('QUERYING', 'METRIC_MATCHING', `按指标 ${metric.name} 查询`);
    const query = await runQueryAgent({
      provider: options.provider,
      toolset: options.toolset,
      ledger,
      clock,
      question: options.question,
      understanding,
    });
    if (query.denied !== undefined) {
      const result = writeAnswer(blackboard, buildDenied(options.question, query.denied), options.taskId);
      transition('DENIED', 'QUERYING', `编译期治理拒绝：${query.denied.message}`);
      return result;
    }
    if (query.result === undefined) {
      const result = failedResult(options.taskId, options.question, [
        ...query.gaps,
        '未取到可用查询结果，无法作答',
      ]);
      blackboard.writeJson('answer', 'result.json', result);
      transition('FAILED', 'QUERYING', '查询 agent 未返回结果');
      return result;
    }

    // ④ VALIDATING：行数/空值/量纲由代码判定（R-NOD-07 同源）
    transition('VALIDATING', 'QUERYING', '校验查询结果合理性');
    const validation = validateQueryResult(query.result, understanding);
    blackboard.writeJson('query', VALIDATION_FILE, { ...validation, rowCount: query.result.rowCount });

    // ⑤ ANSWERING：代码拼装答案（数字 + 口径 + 证据链），不额外调模型
    transition('ANSWERING', 'VALIDATING', '生成带证据链的答案');
    finishAnswer(buildAnswer(options.question, understanding, query.result, validation));
    transition('DONE', 'ANSWERING', validation.ok ? '作答完成' : '作答完成（降级：校验提示见答案）');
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
