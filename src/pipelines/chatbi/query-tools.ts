import { defineTool, type ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { PolicyBlockedInput } from '../../core/harness/trace-recorder.js';
import { BudgetExceededError, type AttemptReservation, type Ledger } from '../../core/ledger.js';
import { ChatbiToolError, type ChatbiToolset, type QueryToolResult } from './types.js';

const search = Type.Object({ keyword: Type.Optional(Type.String()) }, { additionalProperties: false });
const describe = Type.Object({ name: Type.String({ minLength: 1 }) }, { additionalProperties: false });
const query = Type.Object({
  metric: Type.String(),
  dimensions: Type.Optional(Type.Array(Type.String())),
  granularity: Type.Optional(Type.Union([Type.Literal('day'), Type.Literal('month'), Type.Literal('quarter'), Type.Literal('year')])),
  timeRange: Type.Object({ start: Type.String({ format: 'date' }), end: Type.String({ format: 'date' }) }, { additionalProperties: false }),
  filters: Type.Optional(Type.Array(Type.Object({ dimension: Type.String(), values: Type.Array(Type.String()) }, { additionalProperties: false }))),
  comparison: Type.Optional(Type.Union([Type.Literal('mom'), Type.Literal('yoy')])),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
}, { additionalProperties: false });

export const CHATBI_TOOL_NAMES = ['search_metrics', 'describe_metric', 'query_metric'] as const;

function containsSql(value: unknown): boolean {
  return value !== null && typeof value === 'object' && Object.entries(value).some(
    ([key, child]) => ['sql', 'rawSql', 'query'].includes(key) || containsSql(child),
  );
}

/**
 * 把准入失败转成模型能读懂的工具错误文本（Pi 的 block.reason 会原样回给模型）。
 * invalid_query 不设置 denied，模型可在 6 轮内按提示改正维度后重查。
 */
function blockReasonOf(error: unknown): string {
  if (error instanceof ChatbiToolError) {
    return error.code === 'governance_scope' || error.code === 'metric_forbidden'
      ? `越权请求已拒绝：${error.message}`
      : `语义校验拒绝：${error.message}`;
  }
  if (error instanceof BudgetExceededError) return `工具额度已耗尽（${error.dimension}）。`;
  return '工具准入失败。';
}

export function createQueryTools(
  toolset: ChatbiToolset,
  ledger: Ledger,
  runId: string,
  deadlineMs: number,
  onPolicyBlocked?: (input: PolicyBlockedInput) => void,
) {
  const outcome = {
    result: undefined as QueryToolResult | undefined,
    denied: undefined as { code: string; message: string } | undefined,
    gaps: [] as string[], toolTrace: [] as string[], rawSqlRejected: 0,
  };
  let budgetBlocked = false;
  let fatal: { error: unknown } | undefined;
  const admitted = new Map<string, { reservation: AttemptReservation; run: () => unknown }>();
  const audited = new Set<string>();
  const rawSqlCalls = new Set<string>();
  const stop = () => outcome.result !== undefined || outcome.denied !== undefined || budgetBlocked || fatal !== undefined;
  const recordError = (error: unknown, name: string) => {
    if (error instanceof ChatbiToolError) {
      if (error.code === 'governance_scope' || error.code === 'metric_forbidden') outcome.denied = { code: error.code, message: error.message };
      outcome.gaps.push(`工具 ${name} 被拒绝或执行失败（${error.code}）：${error.message}`);
    } else if (error instanceof BudgetExceededError) {
      budgetBlocked = true;
      outcome.gaps.push(`工具额度已耗尽（${error.dimension}）`);
    } else {
      fatal = { error };
    }
  };
  const execute = (name: string) => async (id: string) => {
    try {
      const entry = admitted.get(id);
      if (entry === undefined) throw new Error('Tool execution without admission');
      await ledger.markAttemptDispatching(entry.reservation);
      admitted.delete(id);
      outcome.toolTrace.push(name);
      let value: unknown;
      let text: string;
      try {
        value = await entry.run();
        text = JSON.stringify(value) ?? 'null';
      } catch (error) {
        await ledger.settleAttempt(entry.reservation, { status: 'failed', name });
        recordError(error, name);
        return { content: [{ type: 'text' as const, text: '语义工具执行失败。' }], details: {}, isError: true };
      }
      await ledger.settleAttempt(entry.reservation, { status: 'ok', name });
      if (name === 'query_metric') outcome.result = value as QueryToolResult;
      return { content: [{ type: 'text' as const, text }], details: {} };
    } catch (error) {
      fatal = { error };
      throw error;
    }
  };
  const tools = [
    defineTool({ name: 'search_metrics', label: 'search_metrics', description: '搜索当前角色可用的认证指标（含每个指标的维度取值域）。', parameters: search, annotations: { readOnlyHint: true }, execute: execute('search_metrics') }),
    defineTool({ name: 'describe_metric', label: 'describe_metric', description: '查看认证指标口径、维度取值域和示例请求。', parameters: describe, annotations: { readOnlyHint: true }, execute: execute('describe_metric') }),
    defineTool({ name: 'query_metric', label: 'query_metric', description: '以结构化参数查询指标，不接受裸 SQL；filters 的取值必须属于对应维度的取值域。', parameters: query, annotations: { readOnlyHint: true }, execute: execute('query_metric') }),
  ];
  const policy: ExtensionFactory = (pi) => {
    pi.on('tool_execution_start', (event) => {
      if (!containsSql(event.args)) return;
      audited.add(event.toolCallId);
      rawSqlCalls.add(event.toolCallId);
      outcome.rawSqlRejected++;
      outcome.gaps.push('拒绝裸 SQL 工具调用');
      onPolicyBlocked?.({
        target: 'tool',
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        ...(event.parentToolCallId !== undefined ? { parentToolCallId: event.parentToolCallId } : {}),
        code: 'raw_sql_rejected',
        reason: '拒绝裸 SQL 工具调用',
      });
    });
    pi.on('tool_execution_end', (event) => {
      if (event.isError && event.durationMs === undefined && !audited.has(event.toolCallId)) {
        outcome.gaps.push('工具未执行：参数无效或工具不在白名单');
      }
      audited.delete(event.toolCallId);
      rawSqlCalls.delete(event.toolCallId);
    });
    pi.on('tool_call', async ({ toolName, toolCallId, parentToolCallId, input }) => {
      audited.add(toolCallId);
      if (rawSqlCalls.has(toolCallId)) {
        return { block: true, reason: '查询已停止或参数被策略拒绝。' };
      }
      if (containsSql(input)) {
        onPolicyBlocked?.({
          target: 'tool',
          toolName,
          toolCallId,
          ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
          code: 'raw_sql_rejected',
          reason: '拒绝裸 SQL 工具调用',
        });
        return { block: true, reason: '查询已停止或参数被策略拒绝。' };
      }
      if (stop()) {
        onPolicyBlocked?.({
          target: 'tool',
          toolName,
          toolCallId,
          ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
          code: 'batch_stopped',
          reason: '前序调用已结束本轮查询，跳过后续工具',
        });
        return { block: true, reason: '查询已停止或参数被策略拒绝。' };
      }
      try {
        let run: () => unknown;
        if (toolName === 'query_metric') {
          run = toolset.prepareQueryMetric?.(input) ?? (() => toolset.queryMetric(input));
        } else if (toolName === 'describe_metric' && typeof input.name === 'string') {
          const args = { name: input.name };
          run = toolset.prepareDescribeMetric?.(args) ?? (() => toolset.describeMetric(args));
        } else if (toolName === 'search_metrics') {
          const args = typeof input.keyword === 'string' ? { keyword: input.keyword } : {};
          run = () => toolset.searchMetrics(args);
        } else {
          onPolicyBlocked?.({
            target: 'tool',
            toolName,
            toolCallId,
            ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
            code: 'tool_not_allowed',
            reason: '工具不在白名单',
          });
          return { block: true, reason: '工具不在白名单。' };
        }
        const reservation = await ledger.reserveToolAttempt({ node: 'query', runId, toolCallId, name: toolName, deadlineMs });
        admitted.set(toolCallId, { reservation, run });
        return undefined;
      } catch (error) {
        recordError(error, toolName);
        if (error instanceof ChatbiToolError) {
          onPolicyBlocked?.({
            target: 'tool',
            toolName,
            toolCallId,
            ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
            code: error.code,
            reason: `语义治理或参数校验拒绝（${error.code}）`,
          });
        } else if (error instanceof BudgetExceededError) {
          onPolicyBlocked?.({
            target: 'tool',
            toolName,
            toolCallId,
            ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
            code: 'tool_budget_exhausted',
            reason: `工具额度已耗尽（${error.dimension}）`,
          });
        }
        return { block: true, reason: blockReasonOf(error) };
      }
    });
  };
  return {
    tools, policy, outcome, stop,
    throwFatal() { if (fatal !== undefined) throw fatal.error; },
    async releasePending() {
      for (const { reservation } of admitted.values()) await ledger.releaseAttempt(reservation, 'tool did not dispatch');
    },
  };
}
