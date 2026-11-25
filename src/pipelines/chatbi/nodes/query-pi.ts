import { Agent } from '@earendil-works/pi-agent-core';
import type { Clock } from '../../../core/blackboard.js';
import type { Ledger } from '../../../core/ledger.js';
import type { LlmProvider } from '../../../core/types.js';
import { CHATBI_MAX_QUERY_ROUNDS, QUERY_AGENT_SYSTEM_PROMPT } from '../constants.js';
import { createQueryTools } from '../query-tools.js';
import type { ChatbiToolset, QueryToolResult, Understanding } from '../types.js';

export interface PiQueryAgentOptions {
  provider: LlmProvider;
  toolset: ChatbiToolset;
  ledger: Ledger;
  clock: Clock;
  question: string;
  understanding: Understanding;
  correction?: { round: number; issues: { code: string; suggestion: string }[] };
}

export interface PiQueryAgentResult {
  result?: QueryToolResult;
  denied?: { code: string; message: string };
  gaps: string[];
  toolTrace: string[];
  rawSqlRejected: number;
}

export async function runQueryAgentPi(options: PiQueryAgentOptions): Promise<PiQueryAgentResult> {
  const binding = options.provider.agentRuntime?.('strong');
  if (binding === undefined) throw new Error('provider 未提供 Pi Agent runtime');

  const calls = createQueryTools(options.toolset, options.ledger);
  let round = 0;
  let stopReason: 'limit' | 'result' | 'denied' | undefined;
  let pendingReservation: ReturnType<Ledger['reserve']> | undefined;
  const agent = new Agent({
    initialState: { model: binding.model, systemPrompt: QUERY_AGENT_SYSTEM_PROMPT, tools: calls.tools },
    streamFn: binding.streamFn,
    toolExecution: 'sequential',
    prepareRequest: () => {
      const nextRound = round + 1;
      pendingReservation = options.ledger.reserve({
        node: 'query',
        type: 'llm',
        name: `query.turn.${nextRound}`,
        tokens: 0,
        costCNY: 0,
        startedMs: options.clock.now(),
      });
      round = nextRound;
    },
    finishTurn: ({ message }) => {
      const assistant = message;
      if (calls.getDenied() !== undefined) {
        stopReason = 'denied';
        return { action: 'end' };
      }
      if (calls.getResult() !== undefined) {
        stopReason = 'result';
        return { action: 'end' };
      }
      if (round >= CHATBI_MAX_QUERY_ROUNDS) {
        stopReason = 'limit';
        return { action: 'end' };
      }
      if (assistant.role === 'assistant' && !assistant.content.some((block) => block.type === 'toolCall')) {
        const text = assistant.content.flatMap((block) => block.type === 'text' ? [block.text] : []).join('\n').trim();
        calls.getGaps().push(`查询 agent 未调用 query_metric 即结束${text.length > 0 ? `：${text}` : ''}`);
        return { action: 'end' };
      }
      return { action: 'continue' };
    },
  });

  agent.subscribe((event) => {
    if (event.type === 'message_end' && event.message.role === 'assistant' && pendingReservation !== undefined) {
      const message = event.message;
      if (message.stopReason === 'error' || message.stopReason === 'aborted') {
        options.ledger.rollback(pendingReservation);
        calls.getGaps().push(`查询 agent 调用失败：${message.errorMessage ?? message.stopReason}`);
        pendingReservation = undefined;
        return;
      }
      const usage = message.usage;
      options.ledger.commit(pendingReservation, {
        tokens: usage.totalTokens,
        costCNY: usage.cost.total,
        cacheRead: usage.cacheRead,
        inputTokens: usage.input,
        outputTokens: usage.output,
      });
      pendingReservation = undefined;
    }
    if (event.type === 'tool_execution_start') calls.trace.push(event.toolName);
  });

  try {
    await agent.prompt([
      `用户问题：${options.question}`,
      `已解析请求（必须优先使用）：${JSON.stringify(options.understanding)}`,
      ...(options.correction === undefined ? [] : [
        `自纠错第 ${options.correction.round} 轮：上一轮代码校验未通过，必须按以下问题修正查询后重查：`,
        ...options.correction.issues.map((issue) => `- [${issue.code}] ${issue.suggestion}`),
      ]),
      '请调用语义层工具取数；拿到非空结果后停止。',
    ].join('\n'));
  } catch (error) {
    if (pendingReservation !== undefined) {
      options.ledger.rollback(pendingReservation);
      pendingReservation = undefined;
    }
    throw error;
  }

  if (stopReason === 'limit' && calls.getResult() === undefined && calls.getDenied() === undefined) {
    calls.getGaps().push(`查询 agent 达到 ${CHATBI_MAX_QUERY_ROUNDS} 轮上限仍未取到结果`);
  }

  return {
    ...(calls.getResult() === undefined ? {} : { result: calls.getResult() }),
    ...(calls.getDenied() === undefined ? {} : { denied: calls.getDenied() }),
    gaps: calls.getGaps(),
    toolTrace: calls.trace,
    rawSqlRejected: calls.getRawSqlRejected(),
  };
}
