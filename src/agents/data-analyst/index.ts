import { defineTool, type ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type {
  SubagentExecutionContext,
  SubagentSessionOutcome,
  SubagentSessionResources,
  SubagentSpec,
} from '../../core/harness/subagent-runner.js';
import { BudgetExceededError, type AttemptReservation } from '../../core/ledger.js';
import {
  DATA_ANALYST_AGENT_ID,
  DATA_ANALYST_DENIAL_CODES,
  DATA_ANALYST_DESCRIPTION,
  DATA_ANALYST_MAX_SELF_CORRECT_ROUNDS,
  DATA_ANALYST_MAX_TURNS,
  DATA_ANALYST_RAW_SQL_KEYS,
  DATA_ANALYST_SYSTEM_PROMPT,
  DATA_ANALYST_TOOL_NAMES,
  DATA_QUERIES_FILE,
} from './constants.js';
import {
  DataAnalystQueryResultSchema,
  DataAnalystToolError,
  DataAnalystToolErrorCodeSchema,
  DataQueriesFileSchema,
  type DataAnalystQueryResult,
  type DataAnalystSpecOptions,
  type DataQueriesFile,
  type DeniedQueryInfo,
  type PersistedQueryRecord,
} from './types.js';
import { renderQueriesFactMarkdown, validateQueryResult } from './validate.js';

/**
 * 数据问数子 Agent（`data-analyst`，M9-2）：
 * - 基于 M9-1 `SubagentSpec` 接入受控 Pi `AgentSession`；
 * - 仅注册 `search_metrics` / `describe_metric` / `query_metric` 三个只读工具，绝不注册委托工具；
 * - 双重裸 SQL 拦截、全部工具走共享 `Ledger` 预扣/派发/结算、`cleanup()` 释放未派发预扣；
 * - `query_metric` 成功后立即代码校验并落盘 `data/queries.json`，可纠正项在同会话自纠错（≤3 轮）；
 * - 越权（`governance_scope` / `metric_forbidden`）立即置 `denied` 并在 `shouldStop()` 止步。
 */

const SEARCH_METRICS_PARAMS = Type.Object(
  { keyword: Type.Optional(Type.String()) },
  { additionalProperties: false },
);

const DESCRIBE_METRIC_PARAMS = Type.Object(
  { name: Type.String({ minLength: 1 }) },
  { additionalProperties: false },
);

const QUERY_METRIC_PARAMS = Type.Object(
  {
    metric: Type.String({ minLength: 1 }),
    dimensions: Type.Optional(Type.Array(Type.String())),
    granularity: Type.Optional(
      Type.Union([
        Type.Literal('day'),
        Type.Literal('month'),
        Type.Literal('quarter'),
        Type.Literal('year'),
      ]),
    ),
    timeRange: Type.Object(
      {
        start: Type.String({ format: 'date' }),
        end: Type.String({ format: 'date' }),
      },
      { additionalProperties: false },
    ),
    filters: Type.Optional(
      Type.Array(
        Type.Object(
          {
            dimension: Type.String({ minLength: 1 }),
            values: Type.Array(Type.String()),
          },
          { additionalProperties: false },
        ),
      ),
    ),
    comparison: Type.Optional(Type.Union([Type.Literal('mom'), Type.Literal('yoy')])),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
  },
  { additionalProperties: false },
);

const RAW_SQL_KEY_SET = new Set(DATA_ANALYST_RAW_SQL_KEYS.map((key) => key.toLowerCase()));
const DENIAL_CODE_SET = new Set<string>(DATA_ANALYST_DENIAL_CODES);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function containsRawSqlKey(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(containsRawSqlKey);
  return Object.entries(value).some(
    ([key, child]) => RAW_SQL_KEY_SET.has(key.toLowerCase()) || containsRawSqlKey(child),
  );
}

function asToolError(error: unknown): { readonly code: string; readonly message: string } | null {
  if (error instanceof DataAnalystToolError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof Error && 'code' in error) {
    const parsed = DataAnalystToolErrorCodeSchema.safeParse(error.code);
    if (parsed.success) {
      return { code: parsed.data, message: error.message };
    }
  }
  return null;
}

function blockReasonOf(error: unknown): string {
  const toolError = asToolError(error);
  if (toolError !== null) {
    return DENIAL_CODE_SET.has(toolError.code)
      ? `越权请求已拒绝：${toolError.message}`
      : `语义校验拒绝：${toolError.message}`;
  }
  if (error instanceof BudgetExceededError) {
    return `工具额度已耗尽（${error.dimension}）。`;
  }
  return '工具准入失败。';
}

function buildDataAnalystResources(
  ctx: SubagentExecutionContext,
  options: DataAnalystSpecOptions,
): SubagentSessionResources {
  const { toolset } = options;
  const queries: PersistedQueryRecord[] = [];
  let denied: DeniedQueryInfo | undefined;
  const runtimeGaps: string[] = [];
  const pendingRecoverableErrors: string[] = [];
  let selfCorrectionRounds = 0;
  let rawSqlRejected = 0;
  let lastIssueSignature = '';
  const pendingCorrectionIndexByMetric = new Map<string, number>();
  let selfCorrectionStopped = false;
  let budgetBlocked = false;
  let fatalError: unknown;

  const admitted = new Map<
    string,
    { readonly reservation: AttemptReservation; readonly run: () => unknown }
  >();
  const audited = new Set<string>();
  const rawSqlCalls = new Set<string>();

  const shouldStop = (): boolean =>
    denied !== undefined ||
    selfCorrectionStopped ||
    budgetBlocked ||
    fatalError !== undefined;

  const buildQueriesFile = (extraGaps: readonly string[] = []): DataQueriesFile => {
    const mergedGaps: string[] = [];
    const seen = new Set<string>();
    const pushUnique = (gap: string): void => {
      const normalized = gap.trim();
      if (normalized.length > 0 && !seen.has(normalized)) {
        seen.add(normalized);
        mergedGaps.push(normalized);
      }
    };
    for (const gap of runtimeGaps) pushUnique(gap);
    for (const gap of pendingRecoverableErrors) pushUnique(gap);
    for (const record of queries) {
      if (!record.validation.ok) {
        for (const gap of record.validation.gaps) pushUnique(gap);
      }
    }
    for (const gap of extraGaps) pushUnique(gap);

    return DataQueriesFileSchema.parse({
      v: 1,
      queries,
      ...(denied !== undefined ? { denied } : {}),
      gaps: mergedGaps,
      selfCorrectionRounds,
      rawSqlRejected,
    });
  };

  const persistQueriesFile = (extraGaps: readonly string[] = []): DataQueriesFile => {
    const file = buildQueriesFile(extraGaps);
    ctx.blackboard.writeJson(DATA_ANALYST_AGENT_ID, DATA_QUERIES_FILE, file);
    return file;
  };

  const recordToolFailure = (error: unknown, toolName: string): void => {
    const toolError = asToolError(error);
    if (toolError !== null) {
      const line = `工具 ${toolName} 被拒绝或执行失败（${toolError.code}）：${toolError.message}`;
      if (DENIAL_CODE_SET.has(toolError.code)) {
        denied = { code: toolError.code, message: toolError.message };
        runtimeGaps.push(line);
      } else {
        pendingRecoverableErrors.push(line);
      }
      return;
    }
    if (error instanceof BudgetExceededError) {
      budgetBlocked = true;
      runtimeGaps.push(`工具额度已耗尽（${error.dimension}）`);
      return;
    }
    fatalError = error;
    const message = error instanceof Error ? error.message : String(error);
    runtimeGaps.push(`工具 ${toolName} 执行异常：${message}`);
  };

  const handleQuerySuccess = (queryResult: DataAnalystQueryResult): Record<string, unknown> => {
    pendingRecoverableErrors.length = 0;
    const validation = validateQueryResult(queryResult);
    const record: PersistedQueryRecord = { ...queryResult, validation };
    const metricName = queryResult.evidence.metric.name;
    const existingIndex = pendingCorrectionIndexByMetric.get(metricName);

    if (existingIndex !== undefined && existingIndex < queries.length) {
      queries[existingIndex] = record;
    } else {
      queries.push(record);
    }

    if (validation.ok) {
      pendingCorrectionIndexByMetric.delete(metricName);
      lastIssueSignature = '';
      persistQueriesFile();
      return { ...queryResult, validation };
    }

    const correctable = validation.issues.filter((issue) => issue.correctable);
    if (correctable.length === 0) {
      pendingCorrectionIndexByMetric.delete(metricName);
      lastIssueSignature = '';
      persistQueriesFile();
      return {
        ...queryResult,
        validation,
        note: '结果存在不可纠正缺口（空结果、全 NULL 或超出数据截止日），请勿以 0 冒充或改查历史区间。',
      };
    }

    const signature = validation.issues
      .map((issue) => issue.code)
      .sort()
      .join('|');
    const canSelfCorrect =
      selfCorrectionRounds < DATA_ANALYST_MAX_SELF_CORRECT_ROUNDS &&
      signature !== lastIssueSignature;

    if (canSelfCorrect) {
      selfCorrectionRounds += 1;
      lastIssueSignature = signature;
      const storedIndex =
        existingIndex !== undefined && existingIndex < queries.length
          ? existingIndex
          : queries.length - 1;
      pendingCorrectionIndexByMetric.set(metricName, storedIndex);
      persistQueriesFile();
      return {
        ...queryResult,
        validation,
        selfCorrectionRound: selfCorrectionRounds,
        maxSelfCorrectionRounds: DATA_ANALYST_MAX_SELF_CORRECT_ROUNDS,
        issues: correctable,
        note: `结果校验未通过（第 ${selfCorrectionRounds}/${DATA_ANALYST_MAX_SELF_CORRECT_ROUNDS} 轮自纠错）：请依据 issues[] 修正参数后重新调用 query_metric。`,
      };
    }

    pendingCorrectionIndexByMetric.delete(metricName);
    const stopReason =
      signature === lastIssueSignature
        ? `同类校验问题重复出现（${signature}），停止自纠错并降级保留当前结果`
        : `已达自纠错上限（${DATA_ANALYST_MAX_SELF_CORRECT_ROUNDS} 轮），停止重查并降级保留当前结果`;
    runtimeGaps.push(stopReason);
    selfCorrectionStopped = true;
    persistQueriesFile();
    return {
      ...queryResult,
      validation,
      selfCorrectionStopped: true,
      note: stopReason,
    };
  };

  const executeTool = (name: (typeof DATA_ANALYST_TOOL_NAMES)[number]) => async (id: string) => {
    const entry = admitted.get(id);
    if (entry === undefined) {
      throw new Error(`工具 ${name} 未经过准入预扣即尝试执行`);
    }

    try {
      await ctx.ledger.markAttemptDispatching(entry.reservation);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      fatalError = error;
      runtimeGaps.push(`工具 ${name} 派发标记失败：${message}`);
      throw error;
    }
    admitted.delete(id);

    let rawValue: unknown;
    try {
      rawValue = await entry.run();
      if (name === 'query_metric') {
        const parsedResult = DataAnalystQueryResultSchema.parse(rawValue);
        await ctx.ledger.settleAttempt(entry.reservation, { status: 'ok', name });
        const toolPayload = handleQuerySuccess(parsedResult);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(toolPayload) }],
          details: {},
        };
      }
      if (name === 'describe_metric') {
        pendingRecoverableErrors.length = 0;
      }
      const serialized = JSON.stringify(rawValue) ?? 'null';
      await ctx.ledger.settleAttempt(entry.reservation, { status: 'ok', name });
      return {
        content: [{ type: 'text' as const, text: serialized }],
        details: {},
      };
    } catch (error) {
      await ctx.ledger.settleAttempt(entry.reservation, { status: 'failed', name });
      recordToolFailure(error, name);
      return {
        content: [{ type: 'text' as const, text: blockReasonOf(error) }],
        details: {},
        isError: true,
      };
    }
  };

  const tools = [
    defineTool({
      name: 'search_metrics',
      label: 'search_metrics',
      description: '搜索当前角色可用的已认证指标与维度取值域。',
      parameters: SEARCH_METRICS_PARAMS,
      annotations: { readOnlyHint: true },
      execute: executeTool('search_metrics'),
    }),
    defineTool({
      name: 'describe_metric',
      label: 'describe_metric',
      description: '查看单个指标口径定义、聚合表达式、维度取值域与示例请求。',
      parameters: DESCRIBE_METRIC_PARAMS,
      annotations: { readOnlyHint: true },
      execute: executeTool('describe_metric'),
    }),
    defineTool({
      name: 'query_metric',
      label: 'query_metric',
      description: '按结构化参数查询认证指标（禁止裸 SQL；支持按需要依次查询多个指标）。',
      parameters: QUERY_METRIC_PARAMS,
      annotations: { readOnlyHint: true },
      execute: executeTool('query_metric'),
    }),
  ];

  const policyExtension: ExtensionFactory = (pi) => {
    const emitToolBlocked = (
      toolName: string,
      toolCallId: string,
      parentToolCallId: string | undefined,
      code: string,
      reason: string,
    ): void => {
      ctx.recordPolicyBlocked({
        target: 'tool',
        toolName,
        toolCallId,
        ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
        code,
        reason,
      });
    };

    const rejectRawSql = (
      toolName: string,
      toolCallId: string,
      parentToolCallId: string | undefined,
    ): void => {
      if (!rawSqlCalls.has(toolCallId)) {
        rawSqlCalls.add(toolCallId);
        rawSqlRejected += 1;
        runtimeGaps.push('拒绝裸 SQL 工具调用');
      }
      emitToolBlocked(toolName, toolCallId, parentToolCallId, 'raw_sql_rejected', '拒绝裸 SQL 工具调用');
    };

    // 第一道裸 SQL 拦截：先于 TypeBox 参数校验触发，确保携带 sql/rawSql/query 的非法调用必落审计。
    pi.on('tool_execution_start', (event) => {
      if (!containsRawSqlKey(event.args)) return;
      audited.add(event.toolCallId);
      rejectRawSql(event.toolName, event.toolCallId, event.parentToolCallId);
    });

    pi.on('tool_execution_end', (event) => {
      if (event.isError && event.durationMs === undefined && !audited.has(event.toolCallId)) {
        runtimeGaps.push('工具未执行：参数无效或工具不在白名单');
      }
      audited.delete(event.toolCallId);
      rawSqlCalls.delete(event.toolCallId);
    });

    // 第二道裸 SQL 拦截 + 工具白名单准入 + 共享 Ledger 预扣
    pi.on('tool_call', async ({ toolName, toolCallId, parentToolCallId, input }) => {
      audited.add(toolCallId);
      if (rawSqlCalls.has(toolCallId) || containsRawSqlKey(input)) {
        rejectRawSql(toolName, toolCallId, parentToolCallId);
        return { block: true, reason: '拒绝裸 SQL 工具调用。' };
      }

      if (shouldStop()) {
        emitToolBlocked(
          toolName,
          toolCallId,
          parentToolCallId,
          'batch_stopped',
          '前序调用已结束本轮查询，跳过后续工具',
        );
        return { block: true, reason: '查询已停止或被策略拒绝。' };
      }

      try {
        let run: () => unknown;
        if (toolName === 'query_metric') {
          run = toolset.prepareQueryMetric?.(input) ?? (() => toolset.queryMetric(input));
        } else if (
          toolName === 'describe_metric' &&
          isPlainRecord(input) &&
          typeof input.name === 'string'
        ) {
          const args = { name: input.name };
          run = toolset.prepareDescribeMetric?.(args) ?? (() => toolset.describeMetric(args));
        } else if (toolName === 'search_metrics') {
          const keyword =
            isPlainRecord(input) && typeof input.keyword === 'string' ? input.keyword : undefined;
          const args = keyword !== undefined ? { keyword } : {};
          run = () => toolset.searchMetrics(args);
        } else {
          emitToolBlocked(toolName, toolCallId, parentToolCallId, 'tool_not_allowed', '工具不在白名单');
          return { block: true, reason: '工具不在白名单。' };
        }

        const reservation = await ctx.ledger.reserveToolAttempt({
          node: DATA_ANALYST_AGENT_ID,
          runId: ctx.runId,
          toolCallId,
          name: toolName,
          deadlineMs: ctx.deadlineMs,
        });
        admitted.set(toolCallId, { reservation, run });
        return undefined;
      } catch (error) {
        recordToolFailure(error, toolName);
        const toolError = asToolError(error);
        if (toolError !== null) {
          emitToolBlocked(
            toolName,
            toolCallId,
            parentToolCallId,
            toolError.code,
            `语义治理或参数校验拒绝（${toolError.code}）`,
          );
        } else if (error instanceof BudgetExceededError) {
          emitToolBlocked(
            toolName,
            toolCallId,
            parentToolCallId,
            'tool_budget_exhausted',
            `工具额度已耗尽（${error.dimension}）`,
          );
        }
        return { block: true, reason: blockReasonOf(error) };
      }
    });
  };

  return {
    systemPrompt: DATA_ANALYST_SYSTEM_PROMPT,
    tools,
    toolNames: [...DATA_ANALYST_TOOL_NAMES],
    extensions: [policyExtension],
    shouldStop,
    formatOutput(outcome: SubagentSessionOutcome): string {
      const extraGaps = [...outcome.gaps];
      if (
        outcome.budgetExhausted &&
        !extraGaps.some((gap) => gap.includes('预算') || gap.includes('budget'))
      ) {
        extraGaps.push('数据问数子代理预算已耗尽，提前收尾');
      }
      if (
        queries.length === 0 &&
        denied === undefined &&
        runtimeGaps.length === 0 &&
        pendingRecoverableErrors.length === 0 &&
        extraGaps.length === 0
      ) {
        extraGaps.push('数据问数子代理未调用 query_metric，未取到可用认证指标');
      }

      const file = persistQueriesFile(extraGaps);
      const factMarkdown = renderQueriesFactMarkdown(file);
      const modelText = outcome.finalText.trim();
      if (modelText.length > 0 && denied === undefined) {
        return `${factMarkdown}\n\n## 问数解读\n\n${modelText}`;
      }
      return factMarkdown;
    },
    async cleanup(): Promise<void> {
      for (const [id, { reservation }] of admitted.entries()) {
        admitted.delete(id);
        try {
          await ctx.ledger.releaseAttempt(reservation, 'tool did not dispatch');
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          runtimeGaps.push(`释放未派发工具预扣失败：${message}`);
        }
      }
    },
  };
}

/** 构造 M9 `data-analyst` 专职子 Agent 规格（供 `supervisor` 注册与独立单测调用）。 */
export function createDataAnalystSubagentSpec(options: DataAnalystSpecOptions): SubagentSpec {
  return {
    id: DATA_ANALYST_AGENT_ID,
    description: DATA_ANALYST_DESCRIPTION,
    tier: 'strong',
    maxTurns: DATA_ANALYST_MAX_TURNS,
    buildResources: (ctx) => buildDataAnalystResources(ctx, options),
  };
}

export * from './constants.js';
export * from './types.js';
export * from './validate.js';
