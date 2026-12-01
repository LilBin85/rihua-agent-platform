import { createHash } from 'node:crypto';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AgentSession, AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import { systemClock, type Blackboard, type Clock } from '../blackboard.js';
import type { NodeName, TraceBase } from '../types.js';

/**
 * Pi AgentSession 运行时轨迹录制器（M7-6）：
 * - 纯函数式实现，零业务逻辑（R-LAY-01），仅依赖公开根包导出（R-ENV-06）；
 * - 严格 allowlist：绝不记录 prompt/消息正文、思考内容、工具原始参数或结果、压缩摘要正文、密钥或 PII；
 * - 负责将 AgentSessionEvent 映射为版本化 TraceEntry 并写入 Blackboard.appendTrace()。
 */

const MAX_ARG_KEYS = 32;
const MAX_ARG_KEY_LENGTH = 64;
const MAX_TRACE_REASON_LENGTH = 160;

const SENSITIVE_PATTERNS: readonly RegExp[] = [
  /https?:\/\/\S+/gi,
  /\bBearer\s+\S+/gi,
  /\bsk-[A-Za-z0-9_-]+/g,
  /(?<!\d)1[3-9]\d{9}(?!\d)/g,
  /[\w.+-]+@[\w-]+\.[\w.-]+/g,
  /(?<!\d)\d{17}[\dXx](?!\d)/g,
];

export interface ToolArgsSummary {
  readonly argKeys: string[];
  readonly argsBytes: number;
  readonly argsSha256: string;
}

export interface MessageTraceSummary {
  readonly role: 'user' | 'assistant' | 'toolResult' | 'custom';
  readonly byteLength: number;
  readonly toolCallCount?: number;
  readonly hasThinking?: boolean;
  readonly modelId?: string;
  readonly stopReason?: string;
  readonly isError?: boolean;
}

export interface PolicyBlockedInput {
  readonly target: 'tool' | 'llm';
  readonly toolName?: string;
  readonly toolCallId?: string;
  readonly parentToolCallId?: string;
  readonly code: string;
  readonly reason: string;
}

export interface DeterministicCompactionInput {
  readonly reason?: 'manual' | 'threshold' | 'overflow';
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
  readonly compactedCount?: number;
}

export interface SessionTraceRecorderOptions {
  readonly blackboard: Blackboard;
  readonly clock?: Clock;
  readonly taskId?: string;
  readonly node: NodeName;
  readonly runId: string;
  readonly round?: number;
  readonly parentRunId?: string;
  readonly parentToolCallId?: string;
  readonly getRequestId?: () => string | undefined;
}

export interface SessionTraceRecorderHandle {
  readonly unsubscribe: () => void;
  readonly recordPolicyBlocked: (input: PolicyBlockedInput) => void;
  readonly recordDeterministicCompaction: (input: DeterministicCompactionInput) => void;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeJsonBytes(value: unknown): { readonly serialized: string; readonly bytes: number } {
  if (value === undefined) return { serialized: '', bytes: 0 };
  if (typeof value === 'string') {
    return { serialized: value, bytes: Buffer.byteLength(value, 'utf8') };
  }
  try {
    const serialized = JSON.stringify(value) ?? '';
    return { serialized, bytes: Buffer.byteLength(serialized, 'utf8') };
  } catch {
    return { serialized: '', bytes: 0 };
  }
}

function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? '';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const parts: string[] = [];
  for (const [key, item] of entries) {
    if (item === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${stableSerialize(item)}`);
  }
  return `{${parts.join(',')}}`;
}

/**
 * 脱敏并截断轨迹原因文本：剥离 URL、Bearer/sk- 密钥与常见 PII（R-ENV-03 / R-OBS-04）。
 */
export function sanitizeTraceReason(text: string): string {
  let cleaned = text.replace(/[\r\n]+/g, ' ').trim();
  for (const pattern of SENSITIVE_PATTERNS) {
    cleaned = cleaned.replace(pattern, '[REDACTED]');
  }
  if (cleaned.length <= MAX_TRACE_REASON_LENGTH) return cleaned;
  return `${cleaned.slice(0, MAX_TRACE_REASON_LENGTH - 1)}…`;
}

/**
 * 对工具参数生成严格 allowlist 摘要：仅保留排序后的顶层键名、字节大小与稳定 SHA-256。
 */
export function summarizeToolArgs(args: unknown): ToolArgsSummary {
  const argKeys = isPlainRecord(args)
    ? Object.keys(args)
        .sort((a, b) => a.localeCompare(b))
        .slice(0, MAX_ARG_KEYS)
        .map((key) => key.slice(0, MAX_ARG_KEY_LENGTH))
    : [];

  let canonical: string;
  try {
    canonical = args === undefined ? '' : stableSerialize(args);
  } catch {
    canonical = '';
  }
  const { bytes: argsBytes } = safeJsonBytes(args);
  const argsSha256 = createHash('sha256').update(canonical, 'utf8').digest('hex');
  return { argKeys, argsBytes, argsSha256 };
}

/**
 * 计算内容数组或字符串内容的 UTF-8 字节大小，绝不提取或返回任何正文。
 */
function measureContentBytes(content: unknown): number {
  if (typeof content === 'string') return Buffer.byteLength(content, 'utf8');
  if (!Array.isArray(content)) return safeJsonBytes(content).bytes;
  let total = 0;
  for (const block of content) {
    if (!isPlainRecord(block)) {
      total += safeJsonBytes(block).bytes;
      continue;
    }
    if (typeof block.text === 'string') {
      total += Buffer.byteLength(block.text, 'utf8');
    } else if (typeof block.thinking === 'string') {
      total += Buffer.byteLength(block.thinking, 'utf8');
    } else if (typeof block.data === 'string') {
      total += Buffer.byteLength(block.data, 'utf8');
    } else {
      total += safeJsonBytes(block).bytes;
    }
  }
  return total;
}

/**
 * 统计工具返回结果的字节大小（仅衡量 content 负载，绝不暴露结果正文）。
 */
export function measureResultBytes(result: unknown): number {
  if (result === undefined || result === null) return 0;
  if (isPlainRecord(result) && 'content' in result) {
    return measureContentBytes(result.content);
  }
  return safeJsonBytes(result).bytes;
}

/**
 * 提取单条非 system 消息的受控摘要（字节大小、块统计与终态标记，绝不含原文或思考文本）。
 */
export function measureMessageSummary(message: AgentMessage): MessageTraceSummary | null {
  const raw: unknown = message;
  if (!isPlainRecord(raw) || typeof raw.role !== 'string') return null;
  if (raw.role === 'system') return null;

  const role: MessageTraceSummary['role'] =
    raw.role === 'user' || raw.role === 'assistant' || raw.role === 'toolResult'
      ? raw.role
      : 'custom';
  const byteLength = measureContentBytes(raw.content);

  if (role === 'assistant') {
    const blocks = Array.isArray(raw.content) ? raw.content : [];
    let toolCallCount = 0;
    let hasThinking = false;
    for (const block of blocks) {
      if (!isPlainRecord(block) || typeof block.type !== 'string') continue;
      if (block.type === 'toolCall') toolCallCount += 1;
      if (block.type === 'thinking') hasThinking = true;
    }
    const modelId = typeof raw.model === 'string' && raw.model.length > 0 ? raw.model : undefined;
    const stopReason =
      typeof raw.stopReason === 'string' && raw.stopReason.length > 0 ? raw.stopReason : undefined;
    const isError = stopReason === 'error' || stopReason === 'aborted';
    return {
      role,
      byteLength,
      ...(toolCallCount > 0 ? { toolCallCount } : {}),
      ...(hasThinking ? { hasThinking: true } : {}),
      ...(modelId !== undefined ? { modelId } : {}),
      ...(stopReason !== undefined ? { stopReason } : {}),
      ...(isError ? { isError: true } : {}),
    };
  }

  if (role === 'toolResult') {
    const isError = raw.isError === true;
    return {
      role,
      byteLength,
      ...(isError ? { isError: true } : {}),
    };
  }

  return { role, byteLength };
}

function inferAgentOutcome(messages: readonly AgentMessage[]): 'ok' | 'error' | 'aborted' {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const raw: unknown = messages[index];
    if (!isPlainRecord(raw) || raw.role !== 'assistant') continue;
    if (raw.stopReason === 'aborted') return 'aborted';
    if (raw.stopReason === 'error') return 'error';
    return 'ok';
  }
  return 'ok';
}

function readAssistantStopReason(message: AgentMessage): string | undefined {
  const raw: unknown = message;
  if (!isPlainRecord(raw) || raw.role !== 'assistant') return undefined;
  return typeof raw.stopReason === 'string' && raw.stopReason.length > 0
    ? raw.stopReason
    : undefined;
}

/**
 * 订阅指定 Pi `AgentSession` 的运行事件并按严格 allowlist 写入 `Blackboard.appendTrace()`。
 */
export function attachSessionTraceRecorder(
  session: Pick<AgentSession, 'subscribe' | 'model' | 'thinkingLevel'>,
  options: SessionTraceRecorderOptions,
): SessionTraceRecorderHandle {
  const clock = options.clock ?? systemClock;
  const taskId = options.taskId ?? options.blackboard.taskId;
  const { blackboard, node, runId, round, parentRunId, parentToolCallId, getRequestId } = options;

  let agentStartedMs: number | undefined;
  let turnIndex = 0;
  let turnStartedMs: number | undefined;
  const parentByCallId = new Map<string, string>();
  const blockedCallIds = new Set<string>();

  const makeBase = (): TraceBase => ({
    schemaVersion: 1,
    ts: new Date(clock.now()).toISOString(),
    taskId,
    node,
    runId,
    ...(round !== undefined ? { round } : {}),
    ...(parentRunId !== undefined && parentRunId.length > 0 ? { parentRunId } : {}),
    ...(parentToolCallId !== undefined && parentToolCallId.length > 0
      ? { parentToolCallId }
      : {}),
  });

  const recordPolicyBlocked = (input: PolicyBlockedInput): void => {
    if (input.toolCallId !== undefined) {
      if (blockedCallIds.has(input.toolCallId)) return;
      blockedCallIds.add(input.toolCallId);
    }
    const resolvedParent =
      input.parentToolCallId ??
      (input.toolCallId !== undefined ? parentByCallId.get(input.toolCallId) : undefined);
    const reason = sanitizeTraceReason(input.reason) || '策略阻断';
    blackboard.appendTrace({
      ...makeBase(),
      kind: 'policy.blocked',
      target: input.target,
      ...(input.toolName !== undefined && input.toolName.length > 0
        ? { toolName: input.toolName }
        : {}),
      ...(input.toolCallId !== undefined && input.toolCallId.length > 0
        ? { toolCallId: input.toolCallId }
        : {}),
      ...(resolvedParent !== undefined && resolvedParent.length > 0
        ? { parentToolCallId: resolvedParent }
        : {}),
      code: input.code,
      reason,
    });
  };

  const recordDeterministicCompaction = (input: DeterministicCompactionInput): void => {
    const reason = input.reason ?? 'threshold';
    blackboard.appendTrace({
      ...makeBase(),
      kind: 'compaction.start',
      source: 'deterministic',
      reason,
    });
    blackboard.appendTrace({
      ...makeBase(),
      kind: 'compaction.end',
      source: 'deterministic',
      reason,
      ...(input.tokensBefore !== undefined
        ? { tokensBefore: Math.max(0, Math.floor(input.tokensBefore)) }
        : {}),
      ...(input.tokensAfter !== undefined
        ? { tokensAfter: Math.max(0, Math.floor(input.tokensAfter)) }
        : {}),
      ...(input.compactedCount !== undefined
        ? { compactedCount: Math.max(0, Math.floor(input.compactedCount)) }
        : {}),
      aborted: false,
      willRetry: false,
      isError: false,
    });
  };

  const handleEvent = (event: AgentSessionEvent): void => {
    switch (event.type) {
      case 'agent_start': {
        agentStartedMs = clock.now();
        const modelId = session.model?.id;
        const thinkingLevel = session.thinkingLevel;
        blackboard.appendTrace({
          ...makeBase(),
          kind: 'agent.start',
          ...(modelId !== undefined && modelId.length > 0 ? { modelId } : {}),
          ...(thinkingLevel !== undefined && thinkingLevel.length > 0 ? { thinkingLevel } : {}),
        });
        return;
      }
      case 'agent_end': {
        const now = clock.now();
        const durationMs = Math.max(0, now - (agentStartedMs ?? now));
        agentStartedMs = undefined;
        blackboard.appendTrace({
          ...makeBase(),
          kind: 'agent.end',
          durationMs,
          willRetry: event.willRetry,
          outcome: inferAgentOutcome(event.messages),
        });
        return;
      }
      case 'turn_start': {
        turnIndex += 1;
        turnStartedMs = clock.now();
        const requestId = getRequestId?.();
        blackboard.appendTrace({
          ...makeBase(),
          kind: 'turn.start',
          turnIndex,
          ...(requestId !== undefined && requestId.length > 0 ? { requestId } : {}),
        });
        return;
      }
      case 'turn_end': {
        const now = clock.now();
        const currentTurn = Math.max(1, turnIndex);
        const durationMs = Math.max(0, now - (turnStartedMs ?? now));
        turnStartedMs = undefined;
        const requestId = getRequestId?.();
        const stopReason = readAssistantStopReason(event.message);
        const isError = stopReason === 'error' || stopReason === 'aborted';
        blackboard.appendTrace({
          ...makeBase(),
          kind: 'turn.end',
          turnIndex: currentTurn,
          ...(requestId !== undefined && requestId.length > 0 ? { requestId } : {}),
          durationMs,
          toolResultCount: event.toolResults.length,
          ...(stopReason !== undefined ? { stopReason } : {}),
          isError,
        });
        return;
      }
      case 'message_end': {
        const summary = measureMessageSummary(event.message);
        if (summary === null) return;
        blackboard.appendTrace({
          ...makeBase(),
          kind: 'message.end',
          ...summary,
        });
        return;
      }
      case 'tool_execution_start': {
        if (event.parentToolCallId !== undefined && event.parentToolCallId.length > 0) {
          parentByCallId.set(event.toolCallId, event.parentToolCallId);
        }
        const argsSummary = summarizeToolArgs(event.args);
        blackboard.appendTrace({
          ...makeBase(),
          kind: 'tool.start',
          toolCallId: event.toolCallId,
          ...(event.parentToolCallId !== undefined && event.parentToolCallId.length > 0
            ? { parentToolCallId: event.parentToolCallId }
            : {}),
          toolName: event.toolName,
          ...argsSummary,
        });
        return;
      }
      case 'tool_execution_end': {
        const resolvedParent = event.parentToolCallId ?? parentByCallId.get(event.toolCallId);
        const executed = event.durationMs !== undefined;
        blackboard.appendTrace({
          ...makeBase(),
          kind: 'tool.end',
          toolCallId: event.toolCallId,
          ...(resolvedParent !== undefined && resolvedParent.length > 0
            ? { parentToolCallId: resolvedParent }
            : {}),
          toolName: event.toolName,
          executed,
          ...(event.durationMs !== undefined
            ? { durationMs: Math.max(0, Math.round(event.durationMs)) }
            : {}),
          isError: event.isError,
          resultBytes: measureResultBytes(event.result),
        });
        if (event.isError && !executed && !blockedCallIds.has(event.toolCallId)) {
          recordPolicyBlocked({
            target: 'tool',
            toolName: event.toolName,
            toolCallId: event.toolCallId,
            ...(resolvedParent !== undefined ? { parentToolCallId: resolvedParent } : {}),
            code: 'schema_or_unknown_tool',
            reason: '工具参数未通过契约校验或工具未注册',
          });
        }
        parentByCallId.delete(event.toolCallId);
        blockedCallIds.delete(event.toolCallId);
        return;
      }
      case 'auto_retry_start': {
        const cleaned = sanitizeTraceReason(event.errorMessage);
        blackboard.appendTrace({
          ...makeBase(),
          kind: 'request.retry',
          source: 'agent',
          attempt: Math.max(1, Math.floor(event.attempt)),
          maxAttempts: Math.max(0, Math.floor(event.maxAttempts)),
          delayMs: Math.max(0, Math.floor(event.delayMs)),
          ...(cleaned.length > 0 ? { reason: cleaned } : {}),
        });
        return;
      }
      case 'summarization_retry_scheduled': {
        const cleaned = sanitizeTraceReason(event.errorMessage);
        blackboard.appendTrace({
          ...makeBase(),
          kind: 'request.retry',
          source: 'summarization',
          attempt: Math.max(1, Math.floor(event.attempt)),
          maxAttempts: Math.max(0, Math.floor(event.maxAttempts)),
          delayMs: Math.max(0, Math.floor(event.delayMs)),
          ...(cleaned.length > 0 ? { reason: cleaned } : {}),
        });
        return;
      }
      case 'compaction_start': {
        blackboard.appendTrace({
          ...makeBase(),
          kind: 'compaction.start',
          source: 'pi_native',
          reason: event.reason,
        });
        return;
      }
      case 'compaction_end': {
        const tokensBefore = event.result?.tokensBefore;
        const tokensAfter = event.result?.estimatedTokensAfter;
        blackboard.appendTrace({
          ...makeBase(),
          kind: 'compaction.end',
          source: 'pi_native',
          reason: event.reason,
          ...(tokensBefore !== undefined
            ? { tokensBefore: Math.max(0, Math.floor(tokensBefore)) }
            : {}),
          ...(tokensAfter !== undefined
            ? { tokensAfter: Math.max(0, Math.floor(tokensAfter)) }
            : {}),
          aborted: event.aborted,
          willRetry: event.willRetry,
          isError: event.errorMessage !== undefined,
        });
        return;
      }
      default:
        // 显式忽略高频流式增量与会话内部噪音事件
        return;
    }
  };

  const unsubscribe = session.subscribe(handleEvent);
  return {
    unsubscribe,
    recordPolicyBlocked,
    recordDeterministicCompaction,
  };
}
