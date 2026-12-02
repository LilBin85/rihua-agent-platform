import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Message } from '@earendil-works/pi-ai';
import type {
  ExtensionFactory,
  SessionBeforeCompactEvent,
  SessionEntry,
} from '@earendil-works/pi-coding-agent';
import type { Clock } from '../blackboard.js';
import { GLOBAL_BUDGET, MIN_OUTPUT_TOKENS, type Budget } from '../constants.js';
import { estimateMessageTokens, estimateTokens } from '../context-budget.js';
import type { Ledger } from '../ledger.js';
import type { NodeName } from '../types.js';
import { HARNESS_CONTEXT_WINDOW } from './model-runtime.js';

/**
 * Pi 原生 Compaction 治理底座（M7-10 / R-MEM-07 §17.1）：
 * - 零业务逻辑（R-LAY-01），仅使用 Pi SDK 公开导出（R-ENV-06）；
 * - 将节点集中常量换算为 Pi `reserveTokens` / `keepRecentTokens`，避免直接沿用 SDK 1M 默认阈值；
 * - 通过 `session_before_compact` 执行工具配对完整、当前输入/简短轮次保护与预算前置准入；
 * - 通过 `context` 事件在每次请求前把确定性任务锚点重挂载到 `compactionSummary`，不依赖模型摘要记忆。
 */

export type CompactionPreparation = SessionBeforeCompactEvent['preparation'];

export interface HarnessCompactionPolicy {
  readonly triggerTokens: number;
  readonly keepRecentTokens: number;
}

export interface HarnessCompactionSettings {
  readonly enabled: boolean;
  readonly reserveTokens?: number;
  readonly keepRecentTokens?: number;
}

export type CompactionCancelReason =
  | 'tool_pairing'
  | 'latest_user_input'
  | 'budget_exhausted';

export interface CompactionCancelInfo {
  readonly reason: CompactionCancelReason;
  readonly detail: string;
  readonly dimension?: keyof Budget;
}

export interface CompactionBudgetCheckResult {
  readonly ok: boolean;
  readonly dimension?: keyof Budget;
  readonly reason?: string;
}

export interface CompactionGuardOptions {
  readonly ledger: Ledger;
  readonly node: NodeName;
  readonly clock: Clock;
  readonly deadlineMs?: number;
  readonly minOutputTokens?: number;
  readonly preserveLatestUserInput?: boolean;
  readonly buildAnchorBlock?: () => string | undefined;
  readonly onCancelled?: (info: CompactionCancelInfo) => void;
}

const COMPACTION_ANCHOR_HEADER = '[确定性上下文锚点]';
const COMPACTION_ANCHOR_FOOTER = '[/确定性上下文锚点]';
const ANCHOR_BLOCK_PATTERN = /^\[确定性上下文锚点\][\s\S]*?\[\/确定性上下文锚点\]\s*/;

/**
 * 将直观的触发上下文阈值换算为 Pi `SettingsManager` 所需的 `reserveTokens`。
 * Pi 判定公式：`contextTokens > contextWindow - reserveTokens`（即 `triggerTokens = contextWindow - reserveTokens`）。
 */
export function resolveCompactionSettings(
  policy: HarnessCompactionPolicy,
  contextWindow = HARNESS_CONTEXT_WINDOW,
): {
  readonly enabled: true;
  readonly reserveTokens: number;
  readonly keepRecentTokens: number;
} {
  if (!Number.isFinite(policy.triggerTokens) || policy.triggerTokens <= 0) {
    throw new Error(`非法的 compaction triggerTokens：${policy.triggerTokens}`);
  }
  if (!Number.isFinite(policy.keepRecentTokens) || policy.keepRecentTokens < 0) {
    throw new Error(`非法的 compaction keepRecentTokens：${policy.keepRecentTokens}`);
  }
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) {
    throw new Error(`非法的 compaction contextWindow：${contextWindow}`);
  }
  return {
    enabled: true,
    reserveTokens: Math.max(0, Math.floor(contextWindow - policy.triggerTokens)),
    keepRecentTokens: Math.floor(policy.keepRecentTokens),
  };
}

function findActiveBranchStart(branchEntries: readonly SessionEntry[]): number {
  for (let index = branchEntries.length - 1; index >= 0; index -= 1) {
    if (branchEntries[index]?.type === 'compaction') {
      return index + 1;
    }
  }
  return 0;
}

/** 活跃分支起点与保留起点（两处「首个保留条目是否落在活跃分支之前」判据共用）。 */
function resolveCompactionBounds(
  preparation: CompactionPreparation,
  branchEntries: readonly SessionEntry[],
): { readonly activeStart: number; readonly firstKeptIndex: number } {
  const activeStart = findActiveBranchStart(branchEntries);
  const firstKeptIndex = branchEntries.findIndex(
    (entry) => entry.id === preparation.firstKeptEntryId,
  );
  return { activeStart, firstKeptIndex };
}

function extractTextFromUserMessage(message: AgentMessage): string {
  if (message.role !== 'user') return '';
  if (typeof message.content === 'string') return message.content.trim();
  if (!Array.isArray(message.content)) return '';
  return message.content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n')
    .trim();
}

/**
 * 校验活跃上下文内的 `toolCall` / `toolResult` 配对是否在压缩边界被拆散或处于未完成状态。
 */
export function findToolPairingViolation(
  preparation: CompactionPreparation,
  branchEntries: readonly SessionEntry[],
): string | undefined {
  const { activeStart, firstKeptIndex } = resolveCompactionBounds(preparation, branchEntries);
  if (firstKeptIndex < activeStart) {
    return '未找到有效的 compaction 保留起点，取消压缩以防上下文损坏';
  }

  const callIndexById = new Map<string, number>();
  const matchedCallIds = new Set<string>();

  for (let index = activeStart; index < branchEntries.length; index += 1) {
    const entry = branchEntries[index];
    if (entry === undefined || entry.type !== 'message') continue;
    const msg = entry.message;

    if (msg.role === 'assistant' && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block.type === 'toolCall') {
          callIndexById.set(block.id, index);
        }
      }
      continue;
    }

    if (msg.role === 'toolResult') {
      const pairedCallIndex = callIndexById.get(msg.toolCallId);
      if (pairedCallIndex === undefined) {
        return `发现孤立 toolResult（${msg.toolCallId}），取消压缩以保护配对完整性`;
      }
      const callKept = pairedCallIndex >= firstKeptIndex;
      const resultKept = index >= firstKeptIndex;
      if (callKept !== resultKept) {
        return `压缩切点拆散了 toolCall 与 toolResult 配对（${msg.toolCallId}）`;
      }
      matchedCallIds.add(msg.toolCallId);
    }
  }

  for (const callId of callIndexById.keys()) {
    if (!matchedCallIds.has(callId)) {
      return `存在未完成的 toolCall（${callId}），禁止在等待工具结果期间压缩`;
    }
  }
  return undefined;
}

/**
 * 判断当前最新一条 `user` 消息是否落入 compaction 待摘要丢弃区。
 */
export function isLatestUserInputInDiscardZone(
  preparation: CompactionPreparation,
  branchEntries: readonly SessionEntry[],
): boolean {
  const { activeStart, firstKeptIndex } = resolveCompactionBounds(preparation, branchEntries);
  if (firstKeptIndex < activeStart) return true;

  for (let index = branchEntries.length - 1; index >= activeStart; index -= 1) {
    const entry = branchEntries[index];
    if (entry !== undefined && entry.type === 'message' && entry.message.role === 'user') {
      return index < firstKeptIndex;
    }
  }
  return false;
}

function findLatestUserInputInfo(branchEntries: readonly SessionEntry[]): {
  readonly userCount: number;
  readonly latestUserIndex: number;
  readonly latestUserText: string;
} {
  const activeStart = findActiveBranchStart(branchEntries);
  let userCount = 0;
  let latestUserIndex = -1;
  let latestUserText = '';

  for (let index = activeStart; index < branchEntries.length; index += 1) {
    const entry = branchEntries[index];
    if (entry !== undefined && entry.type === 'message' && entry.message.role === 'user') {
      userCount += 1;
      latestUserIndex = index;
      latestUserText = extractTextFromUserMessage(entry.message);
    }
  }
  return { userCount, latestUserIndex, latestUserText };
}

function estimateSummarizationInputTokens(preparation: CompactionPreparation): number {
  let total = 0;
  const all = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
  for (const message of all) {
    if (
      message.role === 'user' ||
      message.role === 'assistant' ||
      message.role === 'toolResult'
    ) {
      total += estimateMessageTokens(message as Message);
    } else if ('summary' in message && typeof message.summary === 'string') {
      total += estimateTokens(message.summary);
    } else {
      total += estimateTokens(JSON.stringify(message));
    }
  }
  if (preparation.previousSummary !== undefined) {
    total += estimateTokens(preparation.previousSummary);
  }
  return Math.max(1, total);
}

/**
 * 摘要模型请求前置预算准入检查：不足时必须在 `session_before_compact` 拦截，绝不发请求或伪造账本行。
 */
export function checkCompactionBudgetReady(options: {
  readonly ledger: Ledger;
  readonly node: NodeName;
  readonly clock: Clock;
  readonly deadlineMs?: number;
  readonly preparation: CompactionPreparation;
  readonly minOutputTokens?: number;
}): CompactionBudgetCheckResult {
  const { ledger, node, clock, deadlineMs, preparation } = options;

  if (deadlineMs !== undefined && clock.now() > deadlineMs) {
    return { ok: false, dimension: 'wallclockMs', reason: '已超出运行截止时间，跳过 compaction' };
  }
  if (ledger.hasNodeOverrun(node)) {
    return { ok: false, dimension: 'tokens', reason: '节点已发生预算超支（overrun），禁止摘要请求' };
  }

  const projection = ledger.accountingProjection();
  const nodeLimit = ledger.limitOf(node);
  const nodeUsed = projection.perNode.get(node);
  const nodeUsedCalls = nodeUsed?.budgetLlmCalls ?? 0;
  const nodeUsedTokens = nodeUsed?.budgetTokens ?? 0;

  if (nodeLimit.llmCalls > 0 && nodeUsedCalls + 1 > nodeLimit.llmCalls) {
    return { ok: false, dimension: 'llmCalls', reason: '节点 LLM 调用次数已达上限，无法发起摘要' };
  }
  if (GLOBAL_BUDGET.llmCalls > 0 && projection.global.budgetLlmCalls + 1 > GLOBAL_BUDGET.llmCalls) {
    return { ok: false, dimension: 'llmCalls', reason: '全局 LLM 调用次数已达上限，无法发起摘要' };
  }

  const minOutput = options.minOutputTokens ?? MIN_OUTPUT_TOKENS;
  const estimatedInput = estimateSummarizationInputTokens(preparation);
  const nodeRemainingTokens = nodeLimit.tokens - nodeUsedTokens;
  const globalRemainingTokens = GLOBAL_BUDGET.tokens - projection.global.budgetTokens;
  if (Math.min(nodeRemainingTokens, globalRemainingTokens) < estimatedInput + minOutput) {
    return { ok: false, dimension: 'tokens', reason: '剩余 token 预算不足以覆盖本次 compaction 摘要' };
  }

  return { ok: true };
}

/**
 * 幂等将确定性锚点块写入 `compactionSummary` 头部（先移除旧锚点块，再写入最新状态）。
 */
export function injectAnchorIntoSummary(summary: string, anchor: string): string {
  const stripped = summary.replace(ANCHOR_BLOCK_PATTERN, '').trim();
  const trimmedAnchor = anchor.trim();
  if (trimmedAnchor.length === 0) return stripped;
  return `${COMPACTION_ANCHOR_HEADER}\n${trimmedAnchor}\n${COMPACTION_ANCHOR_FOOTER}\n\n${stripped}`;
}

/**
 * 未通过门禁或未启用原生 compaction 的 profile 统一双关扩展：
 * 在 `SettingsManager` 关自动压缩之外，再拦截手动 `/compact` 与一切压缩路径（R-MEM-07 §17.1 #1）。
 */
export function createCompactionDisabledExtension(): ExtensionFactory {
  return (pi) => {
    pi.on('session_before_compact', () => ({ cancel: true }));
  };
}

/**
 * 已启用 Pi 原生 compaction 的 profile 治理守卫（R-MEM-07 §17.1 #3-#4）：
 * 1. `session_before_compact` 校验配对完整性、最新用户输入/简短轮次保护与预算准入；
 * 2. `context` 每次请求前把业务确定性锚点（及溢出保底后的当前用户输入）重挂载至 `compactionSummary` 头部。
 */
export function createCompactionGuardExtension(options: CompactionGuardOptions): ExtensionFactory {
  let retainedLatestUserInput: string | undefined;

  return (pi) => {
    pi.on('session_before_compact', (event) => {
      const pairingViolation = findToolPairingViolation(event.preparation, event.branchEntries);
      if (pairingViolation !== undefined) {
        options.onCancelled?.({ reason: 'tool_pairing', detail: pairingViolation });
        return { cancel: true };
      }

      if (
        options.preserveLatestUserInput === true &&
        isLatestUserInputInDiscardZone(event.preparation, event.branchEntries)
      ) {
        const userInfo = findLatestUserInputInfo(event.branchEntries);
        const hasAssistantReplyAfterLatestUser = event.branchEntries
          .slice(userInfo.latestUserIndex + 1)
          .some((entry) => entry.type === 'message' && entry.message.role === 'assistant');
        // 简短单轮会话（无更早历史可压）或当前用户刚输入尚未收到助手回复时，直接取消避免静默丢弃当前轮；
        // 多轮对话且当前轮已有完整回复时允许压缩旧历史，并在 context 中把最新用户输入作为确定性锚点保留。
        if (userInfo.userCount <= 1 || !hasAssistantReplyAfterLatestUser) {
          const detail = '最新用户输入或简短会话轮次落入 compaction 丢弃区，已确定性取消压缩';
          options.onCancelled?.({ reason: 'latest_user_input', detail });
          return { cancel: true };
        }
        retainedLatestUserInput =
          userInfo.latestUserText.length > 0 ? userInfo.latestUserText : undefined;
      } else {
        retainedLatestUserInput = undefined;
      }

      const budgetCheck = checkCompactionBudgetReady({
        ledger: options.ledger,
        node: options.node,
        clock: options.clock,
        deadlineMs: options.deadlineMs,
        preparation: event.preparation,
        minOutputTokens: options.minOutputTokens,
      });
      if (!budgetCheck.ok) {
        options.onCancelled?.({
          reason: 'budget_exhausted',
          detail: budgetCheck.reason ?? '预算不足，已跳过 compaction',
          dimension: budgetCheck.dimension,
        });
        return { cancel: true };
      }

      return undefined;
    });

    pi.on('context', (event) => {
      const anchorParts: string[] = [];
      const customAnchor = options.buildAnchorBlock?.()?.trim();
      if (customAnchor !== undefined && customAnchor.length > 0) {
        anchorParts.push(customAnchor);
      }
      if (retainedLatestUserInput !== undefined) {
        anchorParts.push(`当前轮用户输入（确定性保留）：${retainedLatestUserInput}`);
      }
      if (anchorParts.length === 0) return undefined;

      let summaryIndex = -1;
      for (let index = event.messages.length - 1; index >= 0; index -= 1) {
        if (event.messages[index]?.role === 'compactionSummary') {
          summaryIndex = index;
          break;
        }
      }
      if (summaryIndex === -1) return undefined;

      const summaryMessage = event.messages[summaryIndex]!;
      if (summaryMessage.role !== 'compactionSummary') return undefined;

      const nextMessages = [...event.messages];
      nextMessages[summaryIndex] = {
        ...summaryMessage,
        summary: injectAnchorIntoSummary(summaryMessage.summary, anchorParts.join('\n')),
      };
      return { messages: nextMessages };
    });
  };
}
