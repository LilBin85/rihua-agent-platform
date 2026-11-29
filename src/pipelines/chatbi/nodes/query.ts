import { randomUUID } from 'node:crypto';
import { DefaultResourceLoader, SessionManager, createAgentSession } from '@earendil-works/pi-coding-agent';
import { createCompactionDisabledExtension } from '../../../core/harness/compaction.js';
import { createHarnessSettingsManager } from '../../../core/harness/structured-turn.js';
import { wrapAgentStreamWithBudget } from '../../../core/harness/request-budget.js';
import {
  attachSessionTraceRecorder,
  type PolicyBlockedInput,
} from '../../../core/harness/trace-recorder.js';
import type { Clock } from '../../../core/blackboard.js';
import type { Ledger } from '../../../core/ledger.js';
import type { LlmProvider } from '../../../core/types.js';
import { CHATBI_MAX_QUERY_ROUNDS, QUERY_AGENT_SYSTEM_PROMPT } from '../constants.js';
import { CHATBI_TOOL_NAMES, createQueryTools } from '../query-tools.js';
import type { ChatbiToolset, QueryToolResult, Understanding } from '../types.js';

export { CHATBI_TOOL_NAMES };

export interface QueryAgentOptions {
  provider: LlmProvider;
  toolset: ChatbiToolset;
  ledger: Ledger;
  clock: Clock;
  cwd: string;
  question: string;
  understanding: Understanding;
  correction?: { round: number; issues: { code: string; suggestion: string }[] };
}

export interface QueryAgentResult {
  result?: QueryToolResult;
  denied?: { code: string; message: string };
  gaps: string[];
  toolTrace: string[];
  rawSqlRejected: number;
}

export async function runQueryAgent(options: QueryAgentOptions): Promise<QueryAgentResult> {
  const { provider, toolset, ledger, clock, cwd } = options;
  const runId = randomUUID();
  const round = (options.correction?.round ?? 0) + 1;
  const deadlineMs = clock.now() + ledger.limitOf('query').wallclockMs;
  const binding = await provider.createHarnessRuntime?.({ node: 'query' });
  if (binding === undefined) throw new Error('provider 未提供 Query harness runtime');
  const policyHook: { record?: (input: PolicyBlockedInput) => void } = {};
  const calls = createQueryTools(toolset, ledger, runId, deadlineMs, (input) => {
    policyHook.record?.(input);
  });
  const settingsManager = createHarnessSettingsManager();
  const resourceLoader = new DefaultResourceLoader({
    cwd, agentDir: cwd, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    systemPromptOverride: () => QUERY_AGENT_SYSTEM_PROMPT,
    appendSystemPromptOverride: () => [],
    extensionFactories: [createCompactionDisabledExtension(), calls.policy, (pi) => {
      pi.on('before_agent_start', () => ({ systemPrompt: QUERY_AGENT_SYSTEM_PROMPT }));
    }],
  });
  await resourceLoader.reload();
  const { sessionDir, sessionFile } = ledger.blackboard.sessionFileFor('query', round, runId);
  const { session } = await createAgentSession({
    cwd, modelRuntime: binding.modelRuntime, ...binding.getModelForTier('strong'),
    tools: [...CHATBI_TOOL_NAMES], customTools: calls.tools,
    resourceLoader, settingsManager, sessionManager: SessionManager.open(sessionFile, sessionDir, cwd),
  });
  let turns = 0;
  const trace = attachSessionTraceRecorder(session, {
    blackboard: ledger.blackboard,
    clock,
    node: 'query',
    runId,
    round,
    getRequestId: () => `${runId}-turn-${turns + 1}`,
  });
  policyHook.record = trace.recordPolicyBlocked;
  try {
    session.agent.toolExecution = 'sequential';
    const finishTurn = session.agent.finishTurn;
    session.agent.finishTurn = async (turn, signal) => {
      const decision = await finishTurn?.(turn, signal);
      turns++;
      if (calls.stop()) return { action: 'end' };
      if (turn.toolResults.length === 0) {
        calls.outcome.gaps.push('查询 agent 未调用 query_metric 即结束');
        return { action: 'end' };
      }
      if (turns >= CHATBI_MAX_QUERY_ROUNDS) {
        calls.outcome.gaps.push(`查询 agent 达到 ${CHATBI_MAX_QUERY_ROUNDS} 轮上限仍未取到结果`);
        return { action: 'end' };
      }
      return decision ?? undefined;
    };
    session.agent.streamFunction = wrapAgentStreamWithBudget(session.agent.streamFunction, {
      ledger, clock, node: 'query', runId, round, deadlineMs,
      getRequestId: () => `${runId}-turn-${turns + 1}`,
      onBudgetRejected: (error) => calls.outcome.gaps.push(`模型预算耗尽（${error.dimension}）`),
    });
    await session.bindExtensions({});
    await session.prompt([
      `用户问题：${options.question}`,
      `已解析请求（必须优先使用）：${JSON.stringify(options.understanding)}`,
      ...(options.correction === undefined ? [] : [
        `自纠错第 ${options.correction.round} 轮：按以下问题修正查询后重查：`,
        ...options.correction.issues.map((issue) => `- [${issue.code}] ${issue.suggestion}`),
      ]),
      '请调用语义层工具取数；拿到结果后停止。',
    ].join('\n'), { expandPromptTemplates: false });
    calls.throwFatal();
    if (session.agent.state.errorMessage) {
      calls.outcome.gaps.push(
        `查询模型请求失败或已取消（${session.agent.state.errorMessage}）`,
      );
    }
    const { result, denied, ...rest } = calls.outcome;
    return { ...rest, ...(result === undefined ? {} : { result }), ...(denied === undefined ? {} : { denied }) };
  } finally {
    trace.unsubscribe();
    session.dispose();
    await calls.releasePending();
  }
}
