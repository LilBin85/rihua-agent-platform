import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ToolCall } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  DATA_ANALYST_AGENT_ID,
  DATA_MAX_DATE,
  DATA_QUERIES_FILE,
  DataAnalystToolError,
  DataQueriesFileSchema,
  type DataAnalystMetricItem,
  type DataAnalystToolset,
} from '../../src/agents/data-analyst/index.js';
import {
  FINAL_REPORT_FILE,
  PRODUCT_DESIGNER_AGENT_ID,
  PRODUCT_DESIGNER_OUTPUT_FILES,
  PRODUCT_DESIGNER_WRITE_DIR,
  REPORT_DISCLAIMER_TEXT,
  SUBMIT_REPORT_TOOL_NAME,
} from '../../src/agents/product-designer/constants.js';
import {
  CLUSTERS_FILE,
  ClusterSchema,
  REVIEWS_FILE,
  REVIEW_SCOUT_AGENT_ID,
  ReviewSchema,
} from '../../src/agents/review-scout/index.js';
import type { CustomSkillInjection } from '../../src/contracts/agent-settings.js';
import type { Clock } from '../../src/core/blackboard.js';
import {
  createDeterministicHarnessRuntime,
  type DeterministicStreamRequest,
} from '../../src/core/harness/model-runtime.js';
import { buildAttemptJournalMap } from '../../src/core/ledger.js';
import { completionStream } from '../../src/core/llm-provider.js';
import {
  EventSchema,
  LedgerLineSchema,
  RequestJournalEntrySchema,
  TaskStateSchema,
  TraceEntrySchema,
  type LedgerLine,
  type LlmProvider,
  type PlatformEvent,
  type RequestJournalEntry,
  type TaskState,
  type TraceEntry,
} from '../../src/core/types.js';
import { DwDataSource } from '../../src/mcp/dw/data-source.js';
import { GovernanceError } from '../../src/mcp/dw/semantic/schema.js';
import {
  DELEGATE_SUBAGENT_TOOL_NAME,
  DELIVER_FINAL_RESPONSE_TOOL_NAME,
  REQUEST_CLARIFICATION_TOOL_NAME,
  RequestClarificationInputSchema,
  SUPERVISOR_CLARIFICATION_JSON_FILE,
  SUPERVISOR_CLARIFICATION_MD_FILE,
  SUPERVISOR_FINAL_RESPONSE_FILE,
  SUPERVISOR_NODE_ID,
  SUPERVISOR_RESULT_FILE,
  SupervisorResultFileSchema,
  adaptDwDataSourceToToolset,
  runSupervisorTask,
} from '../../src/supervisor/index.js';
import { fakeClock } from '../helpers/clock.js';

function readJson<T>(filePath: string): T {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
}

function readJsonl<T>(filePath: string, parse: (raw: unknown) => T): T[] {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => parse(JSON.parse(line) as unknown));
}

function readTrace(taskDir: string): TraceEntry[] {
  return readJsonl(path.join(taskDir, 'trace.jsonl'), (raw) => TraceEntrySchema.parse(raw));
}

function readLedger(taskDir: string): LedgerLine[] {
  return readJsonl(path.join(taskDir, 'ledger.jsonl'), (raw) => LedgerLineSchema.parse(raw));
}

function readRequests(taskDir: string): RequestJournalEntry[] {
  return readJsonl(path.join(taskDir, 'requests.jsonl'), (raw) =>
    RequestJournalEntrySchema.parse(raw),
  );
}

function readEvents(taskDir: string): PlatformEvent[] {
  return readJsonl(path.join(taskDir, 'events.jsonl'), (raw) => EventSchema.parse(raw));
}

function readState(taskDir: string): TaskState {
  return TaskStateSchema.parse(readJson(path.join(taskDir, 'state.json')));
}

function makeToolCall(id: string, name: string, args: ToolCall['arguments']): ToolCall {
  return { type: 'toolCall', id, name, arguments: args };
}

function makeToolUseStream(
  req: DeterministicStreamRequest,
  calls: readonly ToolCall[],
  clock: Clock,
  totalTokens = 150,
) {
  return completionStream({
    role: 'assistant',
    content: [...calls],
    api: req.model.api,
    provider: req.model.provider,
    model: req.model.id,
    usage: {
      input: Math.max(0, totalTokens - 30),
      output: Math.min(30, totalTokens),
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'toolUse',
    timestamp: clock.now(),
  });
}

function createScriptedSupervisorProvider(
  responder: (
    req: DeterministicStreamRequest & { readonly node?: string },
  ) => ReturnType<Parameters<typeof createDeterministicHarnessRuntime>[0]['responder']>,
): LlmProvider {
  return {
    name: 'scripted-supervisor-test',
    async chat() {
      throw new Error('Supervisor 测试脚本不应走 legacy chat 路径');
    },
    createHarnessRuntime(context) {
      return createDeterministicHarnessRuntime({
        zeroCostModels: true,
        responder: (req) =>
          responder({ ...req, ...(context?.node !== undefined ? { node: context.node } : {}) }),
      });
    },
  };
}

const SAMPLE_METRIC_GMV: DataAnalystMetricItem = {
  name: 'gmv',
  label: '成交总额',
  description: '已支付订单成交金额合计',
  aliases: ['销售额', '成交额'],
  unit: 'CNY',
  dimensions: ['category', 'region'],
  dimensionValues: {
    category: ['洗衣凝珠', '洗衣液'],
    region: ['华东', '华南', '华北'],
  },
  time: { column: 'date_key', granularities: ['month', 'year'], default: 'month' },
};

describe('M9-3 Supervisor 全场景编排与护栏（tests/supervisor/supervisor-scenarios）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm9-3-supervisor-scenarios-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('adaptDwDataSourceToToolset 精确适配参数并无损透传 GovernanceError（含 .code）', async () => {
    const dw = await DwDataSource.create();
    try {
      const toolset = adaptDwDataSourceToToolset(dw);

      const searched = await toolset.searchMetrics({ keyword: 'gmv' });
      expect(searched.metrics.map((m) => m.name)).toContain('gmv');

      const described = toolset.describeMetric({ name: 'gmv' }) as {
        metric: { name: string };
      };
      expect(described.metric.name).toBe('gmv');

      const preparedDescribe = toolset.prepareDescribeMetric?.({ name: 'gmv' });
      expect(preparedDescribe).toBeDefined();
      expect((preparedDescribe?.() as { metric: { name: string } }).metric.name).toBe('gmv');

      const dsl = {
        metric: 'gmv',
        dimensions: ['category'],
        timeRange: { start: '2025-01-01', end: '2025-12-31' },
        filters: [{ dimension: 'category', values: ['洗衣凝珠'] }],
      };
      const queryDirect = await toolset.queryMetric(dsl);
      expect(queryDirect.rowCount).toBeGreaterThan(0);
      expect(queryDirect.evidence.queryId.length).toBeGreaterThan(0);

      const preparedQuery = toolset.prepareQueryMetric?.(dsl);
      expect(preparedQuery).toBeDefined();
      const queryPrepared = await preparedQuery?.();
      expect(queryPrepared?.evidence.queryId).toBe(queryDirect.evidence.queryId);

      // 越权维度值：透传 GovernanceError 且保留 code = 'governance_scope'
      let scopeError: unknown;
      try {
        toolset.prepareQueryMetric?.({
          metric: 'gmv',
          timeRange: { start: '2025-01-01', end: '2025-12-31' },
          filters: [{ dimension: 'region', values: ['西南'] }],
        });
      } catch (error) {
        scopeError = error;
      }
      expect(scopeError).toBeInstanceOf(GovernanceError);
      expect((scopeError as GovernanceError).code).toBe('governance_scope');

      // 未知指标：透传 GovernanceError 且保留 code = 'unknown_metric'
      let metricError: unknown;
      try {
        toolset.prepareDescribeMetric?.({ name: 'non_existent_metric' });
      } catch (error) {
        metricError = error;
      }
      expect(metricError).toBeInstanceOf(GovernanceError);
      expect((metricError as GovernanceError).code).toBe('unknown_metric');
    } finally {
      dw.close();
    }
  });

  it('场景 1 纯问数：只派发 data-analyst、落盘完整产物、父子 Trace 串联与账本行数严格对齐', async () => {
    const clock = fakeClock();
    const result = await runSupervisorTask({
      input: '2025年华东洗衣凝珠 GMV 是多少？',
      dryRun: true,
      tasksDir: rootDir,
      clock,
    });

    expect(result.state).toBe('DONE');
    expect(result.degraded).toBe(false);
    expect(result.outOfScope).toBe(false);
    expect(result.gaps).toEqual([]);
    expect(result.subagents).toHaveLength(1);
    expect(result.subagents[0]).toMatchObject({
      agent: DATA_ANALYST_AGENT_ID,
      status: 'ok',
    });

    const queriesPath = path.join(result.taskDir, 'data', DATA_QUERIES_FILE);
    const resultJsonPath = path.join(result.taskDir, SUPERVISOR_RESULT_FILE);
    const finalMdPath = path.join(result.taskDir, SUPERVISOR_FINAL_RESPONSE_FILE);
    expect(fs.existsSync(queriesPath)).toBe(true);
    expect(fs.existsSync(resultJsonPath)).toBe(true);
    expect(fs.existsSync(finalMdPath)).toBe(true);
    expect(result.finalResponsePath).toBe(finalMdPath);

    const persistedQueries = DataQueriesFileSchema.parse(readJson(queriesPath));
    expect(persistedQueries.queries).toHaveLength(1);
    expect(persistedQueries.queries[0]?.validation.ok).toBe(true);
    expect(persistedQueries.queries[0]?.evidence.metric.name).toBe('gmv');
    const queryId = persistedQueries.queries[0]!.evidence.queryId;

    const persistedResult = SupervisorResultFileSchema.parse(readJson(resultJsonPath));
    expect(persistedResult.state).toBe('DONE');
    expect(persistedResult.degraded).toBe(false);
    expect(persistedResult.finalResponsePath).toBe(SUPERVISOR_FINAL_RESPONSE_FILE);

    const finalMarkdown = fs.readFileSync(finalMdPath, 'utf8');
    expect(finalMarkdown).toContain(queryId);
    expect(finalMarkdown).toContain('¥');

    // 父子 Trace 串联校验
    const trace = readTrace(result.taskDir);
    const supEntries = trace.filter((entry) => entry.node === SUPERVISOR_NODE_ID);
    const analystEntries = trace.filter((entry) => entry.node === DATA_ANALYST_AGENT_ID);
    expect(supEntries.length).toBeGreaterThan(0);
    expect(analystEntries.length).toBeGreaterThan(0);

    const supRunId = supEntries[0]!.runId;
    const delegateStart = supEntries.find(
      (entry): entry is Extract<TraceEntry, { kind: 'tool.start' }> =>
        entry.kind === 'tool.start' && entry.toolName === DELEGATE_SUBAGENT_TOOL_NAME,
    );
    expect(delegateStart).toBeDefined();
    expect(supEntries.every((entry) => entry.parentRunId === undefined)).toBe(true);

    const analystRunId = result.subagents[0]!.runId;
    for (const entry of analystEntries) {
      expect(entry.runId).toBe(analystRunId);
      expect(entry.parentRunId).toBe(supRunId);
      expect(entry.parentToolCallId).toBe(delegateStart!.toolCallId);
    }

    // 账本与请求状态日志严格对齐（无 delegate_subagent 双重预扣）
    const ledger = readLedger(result.taskDir);
    const requests = readRequests(result.taskDir);
    const journalMap = buildAttemptJournalMap(requests);
    expect(journalMap.size).toBe(ledger.length);
    for (const record of journalMap.values()) {
      expect(record.hasDispatching).toBe(true);
      expect(record.settledStatus).toBe('ok');
      expect(record.releasedReason).toBeUndefined();
    }

    const supTools = ledger.filter(
      (line) => line.node === SUPERVISOR_NODE_ID && line.type === 'tool',
    );
    const supLlms = ledger.filter(
      (line) => line.node === SUPERVISOR_NODE_ID && line.type === 'llm',
    );
    const daTools = ledger.filter(
      (line) => line.node === DATA_ANALYST_AGENT_ID && line.type === 'tool',
    );
    const daLlms = ledger.filter(
      (line) => line.node === DATA_ANALYST_AGENT_ID && line.type === 'llm',
    );
    expect(supTools.map((l) => l.name)).toEqual([
      DELEGATE_SUBAGENT_TOOL_NAME,
      DELIVER_FINAL_RESPONSE_TOOL_NAME,
    ]);
    expect(supLlms).toHaveLength(2);
    expect(daTools.map((l) => l.name)).toEqual(['query_metric']);
    expect(daLlms).toHaveLength(2);
    expect(ledger).toHaveLength(7);

    const state = readState(result.taskDir);
    expect(state.state).toBe('DONE');
    expect(state.budgetPolicyVersion).toBe(2);
    expect(state.checkpoints[DATA_ANALYST_AGENT_ID]?.status).toBe('ok');
    expect(state.checkpoints[SUPERVISOR_NODE_ID]?.status).toBe('ok');
  });

  it.each([
    { label: '歧义问数口径', input: '今年整体表现怎么样' },
    { label: '缺品类调研', input: '做一份产品调研' },
  ])('场景 2 多口径澄清（$label）：零子代理派发、落盘 clarification.json/md、终态 CLARIFYING', async ({ input }) => {
    const clock = fakeClock();
    const result = await runSupervisorTask({
      input,
      dryRun: true,
      tasksDir: rootDir,
      clock,
    });

    expect(result.state).toBe('CLARIFYING');
    expect(result.degraded).toBe(false);
    expect(result.subagents).toEqual([]);
    expect(result.clarification).toBeDefined();
    expect(result.clarification!.options.length).toBeGreaterThanOrEqual(2);
    expect(result.clarification!.options.length).toBeLessThanOrEqual(4);

    const clarifyJsonPath = path.join(result.taskDir, SUPERVISOR_CLARIFICATION_JSON_FILE);
    const clarifyMdPath = path.join(result.taskDir, SUPERVISOR_CLARIFICATION_MD_FILE);
    expect(fs.existsSync(clarifyJsonPath)).toBe(true);
    expect(fs.existsSync(clarifyMdPath)).toBe(true);
    expect(result.finalResponsePath).toBe(clarifyMdPath);

    const parsedClarify = RequestClarificationInputSchema.parse(readJson(clarifyJsonPath));
    expect(parsedClarify.options.length).toBeGreaterThanOrEqual(2);
    expect(parsedClarify.options.length).toBeLessThanOrEqual(4);

    const clarifyMd = fs.readFileSync(clarifyMdPath, 'utf8');
    expect(clarifyMd).toContain(parsedClarify.options[0]!.label);
    expect(clarifyMd).toContain(parsedClarify.reason);

    const ledger = readLedger(result.taskDir);
    expect(ledger.some((line) => line.name === DELEGATE_SUBAGENT_TOOL_NAME)).toBe(false);
    expect(ledger.some((line) => line.name === REQUEST_CLARIFICATION_TOOL_NAME)).toBe(true);

    const events = readEvents(result.taskDir);
    const transitions = events.filter((e) => e.name === 'state.transition');
    expect(transitions.map((e) => `${e.from}->${e.to}`)).toEqual([
      'INIT->RUNNING',
      'RUNNING->CLARIFYING',
    ]);
  });

  it('场景 3 越权拒绝：地区越权（北美/西南 -> governance_scope）与受限指标（毛利率 -> metric_forbidden）均立即止步且 degraded=true', async () => {
    // 3a. 地区越权（北美 -> governance_scope）
    {
      const clock = fakeClock();
      const queryMetricSpy = vi.fn(async () => {
        throw new Error('不应绕过编译期拦截进入执行');
      });
      const prepareQueryMetricSpy = vi.fn(() => {
        throw new DataAnalystToolError(
          'governance_scope',
          '角色 cn_analyst 无权访问 region=北美（允许：华东、华南、华北）',
        );
      });
      const deniedToolset: DataAnalystToolset = {
        searchMetrics: () => ({ metrics: [SAMPLE_METRIC_GMV] }),
        describeMetric: () => SAMPLE_METRIC_GMV,
        queryMetric: queryMetricSpy,
        prepareQueryMetric: prepareQueryMetricSpy,
      };

      const result = await runSupervisorTask({
        input: '查询2025年北美洗衣凝珠 GMV',
        dryRun: true,
        tasksDir: rootDir,
        taskId: 'task-deny-north-america',
        dataAnalystToolset: deniedToolset,
        clock,
      });

      expect(result.state).toBe('DONE');
      expect(result.degraded).toBe(true);
      expect(result.subagents).toHaveLength(1);
      expect(result.subagents[0]?.agent).toBe(DATA_ANALYST_AGENT_ID);
      expect(result.subagents[0]?.turns).toBe(1);
      expect(prepareQueryMetricSpy).toHaveBeenCalledTimes(1);
      expect(queryMetricSpy).not.toHaveBeenCalled();

      const queries = DataQueriesFileSchema.parse(
        readJson(path.join(result.taskDir, 'data', DATA_QUERIES_FILE)),
      );
      expect(queries.queries).toEqual([]);
      expect(queries.denied?.code).toBe('governance_scope');

      const finalMd = fs.readFileSync(result.finalResponsePath, 'utf8');
      expect(finalMd).toContain('governance_scope');
      expect(finalMd).toContain('北美');
    }

    // 3b. 受限指标（毛利率 -> metric_forbidden）
    {
      const clock = fakeClock();
      const prepareQueryMetricSpy = vi.fn(() => {
        throw new DataAnalystToolError(
          'metric_forbidden',
          '角色 cn_analyst 无权查询受限指标 gross_margin（毛利率）',
        );
      });
      const forbiddenToolset: DataAnalystToolset = {
        searchMetrics: () => ({ metrics: [SAMPLE_METRIC_GMV] }),
        describeMetric: () => SAMPLE_METRIC_GMV,
        queryMetric: vi.fn(async () => {
          throw new Error('不应进入查询执行');
        }),
        prepareQueryMetric: prepareQueryMetricSpy,
      };

      const result = await runSupervisorTask({
        input: '查询2025年洗衣凝珠毛利率',
        dryRun: true,
        tasksDir: rootDir,
        taskId: 'task-deny-gross-margin',
        dataAnalystToolset: forbiddenToolset,
        clock,
      });

      expect(result.state).toBe('DONE');
      expect(result.degraded).toBe(true);
      expect(result.subagents).toHaveLength(1);
      expect(result.subagents[0]?.turns).toBe(1);
      expect(prepareQueryMetricSpy).toHaveBeenCalledTimes(1);

      const queries = DataQueriesFileSchema.parse(
        readJson(path.join(result.taskDir, 'data', DATA_QUERIES_FILE)),
      );
      expect(queries.queries).toEqual([]);
      expect(queries.denied?.code).toBe('metric_forbidden');

      const finalMd = fs.readFileSync(result.finalResponsePath, 'utf8');
      expect(finalMd).toContain('metric_forbidden');
    }

    // 3c. 真实 DuckDB 编译期越权（西南 -> governance_scope）
    {
      const clock = fakeClock();
      const result = await runSupervisorTask({
        input: '查询2025年西南洗衣凝珠 GMV',
        dryRun: true,
        tasksDir: rootDir,
        taskId: 'task-deny-real-dw-xinan',
        clock,
      });

      expect(result.state).toBe('DONE');
      expect(result.degraded).toBe(true);
      expect(result.subagents).toHaveLength(1);
      expect(result.subagents[0]?.turns).toBe(1);

      const queries = DataQueriesFileSchema.parse(
        readJson(path.join(result.taskDir, 'data', DATA_QUERIES_FILE)),
      );
      expect(queries.denied?.code).toBe('governance_scope');
    }
  });

  it('场景 4 空结果：未来时间区间原样传递不改查历史年份，标 outsideCoverage/empty_result，degraded=true 且不以 0 冒充', async () => {
    const clock = fakeClock();
    const dw = await DwDataSource.create();
    const baseToolset = adaptDwDataSourceToToolset(dw);
    const seenTimeRanges: { start: string; end: string }[] = [];

    const spyToolset: DataAnalystToolset = {
      ...baseToolset,
      prepareQueryMetric: (raw) => {
        const req = raw as { timeRange?: { start: string; end: string } };
        if (req.timeRange !== undefined) {
          seenTimeRanges.push(req.timeRange);
        }
        return baseToolset.prepareQueryMetric!(raw);
      },
      queryMetric: async (raw) => {
        const req = raw as { timeRange?: { start: string; end: string } };
        if (req.timeRange !== undefined) {
          seenTimeRanges.push(req.timeRange);
        }
        return await baseToolset.queryMetric(raw);
      },
    };

    try {
      const result = await runSupervisorTask({
        input: '查询 2026 年洗衣凝珠 GMV',
        dryRun: true,
        tasksDir: rootDir,
        dataAnalystToolset: spyToolset,
        clock,
      });

      expect(seenTimeRanges).toEqual([{ start: '2026-01-01', end: '2026-12-31' }]);
      expect(result.state).toBe('DONE');
      expect(result.degraded).toBe(true);
      expect(result.gaps.length).toBeGreaterThan(0);

      const queries = DataQueriesFileSchema.parse(
        readJson(path.join(result.taskDir, 'data', DATA_QUERIES_FILE)),
      );
      expect(queries.queries).toHaveLength(1);
      expect(queries.queries[0]?.evidence.timeRange).toEqual({
        start: '2026-01-01',
        end: '2026-12-31',
      });
      expect(queries.queries[0]?.validation.ok).toBe(false);
      expect(queries.queries[0]?.validation.outsideCoverage).toBe(true);
      expect(queries.queries[0]?.validation.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ code: 'empty_result', correctable: false }),
        ]),
      );

      const finalMd = fs.readFileSync(result.finalResponsePath, 'utf8');
      expect(finalMd).toContain(DATA_MAX_DATE);
      expect(finalMd).toContain('查询无数据');
      expect(finalMd).toContain('未以 0 冒充');
      expect(finalMd).toContain('未将缺失数据当作 0 汇报');
    } finally {
      dw.close();
    }
  });

  it('场景 5 纯调研：依次派发 review-scout -> product-designer，落盘 raw 与 5 份 design 产物且 degraded=false', async () => {
    const clock = fakeClock();
    const result = await runSupervisorTask({
      input: '调研洗衣凝珠消费者差评痛点并输出改进 PRD',
      dryRun: true,
      tasksDir: rootDir,
      clock,
    });

    expect(result.state).toBe('DONE');
    expect(result.degraded).toBe(false);
    expect(result.outOfScope).toBe(false);
    expect(result.subagents.map((s) => s.agent)).toEqual([
      REVIEW_SCOUT_AGENT_ID,
      PRODUCT_DESIGNER_AGENT_ID,
    ]);

    const reviewsPath = path.join(result.taskDir, 'raw', REVIEWS_FILE);
    const clustersPath = path.join(result.taskDir, 'raw', CLUSTERS_FILE);
    expect(fs.existsSync(reviewsPath)).toBe(true);
    expect(fs.existsSync(clustersPath)).toBe(true);

    const reviews = readJsonl(reviewsPath, (raw) => ReviewSchema.parse(raw));
    expect(reviews.length).toBeGreaterThan(0);
    const clusters = z.array(ClusterSchema).parse(readJson(clustersPath));
    expect(clusters.reduce((sum, item) => sum + item.size, 0)).toBe(reviews.length);

    for (const designFile of PRODUCT_DESIGNER_OUTPUT_FILES) {
      const fullPath = path.join(result.taskDir, PRODUCT_DESIGNER_WRITE_DIR, designFile);
      expect(fs.existsSync(fullPath)).toBe(true);
      expect(fs.readFileSync(fullPath, 'utf8').trim().length).toBeGreaterThan(0);
    }

    const finalMd = fs.readFileSync(result.finalResponsePath, 'utf8');
    const designFinalMd = fs.readFileSync(
      path.join(result.taskDir, PRODUCT_DESIGNER_WRITE_DIR, FINAL_REPORT_FILE),
      'utf8',
    );
    expect(finalMd).toContain(REPORT_DISCLAIMER_TEXT);
    expect(designFinalMd).toContain(REPORT_DISCLAIMER_TEXT);
  });

  it('场景 6 数据+评论混合调研：第 1 轮 parallel 并发派发共享同一 parentToolCallId，第 2 轮单派 designer 且产物含真实 queryId 与免责声明', async () => {
    const clock = fakeClock();
    const result = await runSupervisorTask({
      input: '查出华南洗衣凝珠差评率飙升原因并结合评论输出改进 PRD',
      dryRun: true,
      tasksDir: rootDir,
      clock,
    });

    expect(result.state).toBe('DONE');
    expect(result.degraded).toBe(false);
    expect(result.subagents).toHaveLength(3);
    expect(new Set(result.subagents.map((s) => s.agent))).toEqual(
      new Set([DATA_ANALYST_AGENT_ID, REVIEW_SCOUT_AGENT_ID, PRODUCT_DESIGNER_AGENT_ID]),
    );

    const trace = readTrace(result.taskDir);
    const delegateStarts = trace.filter(
      (entry): entry is Extract<TraceEntry, { kind: 'tool.start' }> =>
        entry.node === SUPERVISOR_NODE_ID &&
        entry.kind === 'tool.start' &&
        entry.toolName === DELEGATE_SUBAGENT_TOOL_NAME,
    );
    expect(delegateStarts).toHaveLength(2);
    const parallelToolCallId = delegateStarts[0]!.toolCallId;
    const designerToolCallId = delegateStarts[1]!.toolCallId;

    const analystTrace = trace.filter((entry) => entry.node === DATA_ANALYST_AGENT_ID);
    const scoutTrace = trace.filter((entry) => entry.node === REVIEW_SCOUT_AGENT_ID);
    const designerTrace = trace.filter((entry) => entry.node === PRODUCT_DESIGNER_AGENT_ID);
    expect(analystTrace.length).toBeGreaterThan(0);
    expect(scoutTrace.length).toBeGreaterThan(0);
    expect(designerTrace.length).toBeGreaterThan(0);

    for (const entry of analystTrace) {
      expect(entry.parentToolCallId).toBe(parallelToolCallId);
    }
    for (const entry of scoutTrace) {
      expect(entry.parentToolCallId).toBe(parallelToolCallId);
    }
    for (const entry of designerTrace) {
      expect(entry.parentToolCallId).toBe(designerToolCallId);
    }

    const queries = DataQueriesFileSchema.parse(
      readJson(path.join(result.taskDir, 'data', DATA_QUERIES_FILE)),
    );
    expect(queries.queries.length).toBeGreaterThanOrEqual(1);
    const realQueryId = queries.queries[0]!.evidence.queryId;
    expect(queries.queries[0]?.evidence.metric.name).toBe('negative_review_rate');

    const finalMd = fs.readFileSync(result.finalResponsePath, 'utf8');
    const designFinalMd = fs.readFileSync(
      path.join(result.taskDir, PRODUCT_DESIGNER_WRITE_DIR, FINAL_REPORT_FILE),
      'utf8',
    );
    expect(finalMd).toContain(realQueryId);
    expect(finalMd).toContain('数据中台查询事实');
    expect(finalMd).toContain(REPORT_DISCLAIMER_TEXT);
    expect(designFinalMd).toContain(realQueryId);
    expect(designFinalMd).toContain('## 数据中台事实');
    expect(designFinalMd).toContain(REPORT_DISCLAIMER_TEXT);
  });

  it('场景 7 超纲引导：零子代理派发、outOfScope=true、state=DONE 且引导日化问数与调研能力', async () => {
    const clock = fakeClock();
    const result = await runSupervisorTask({
      input: '帮我写一段 Python 快速排序代码',
      dryRun: true,
      tasksDir: rootDir,
      clock,
    });

    expect(result.state).toBe('DONE');
    expect(result.degraded).toBe(false);
    expect(result.outOfScope).toBe(true);
    expect(result.subagents).toEqual([]);

    const finalMd = fs.readFileSync(result.finalResponsePath, 'utf8');
    expect(finalMd).toContain('超出');
    expect(finalMd).toContain('GMV');
    expect(finalMd).toContain('PRD');
  });

  it('工程护栏 ①：模型未调交付工具时触发确定性降级兜底（degraded=true 且 final-response.md 非空）', async () => {
    const clock = fakeClock();
    const provider = createScriptedSupervisorProvider(() => '我直接回答文本，未调用任何工具。');

    const result = await runSupervisorTask({
      input: '2025年洗衣凝珠 GMV 是多少？',
      provider,
      enableMemory: false,
      tasksDir: rootDir,
      taskId: 'task-fallback-no-tool',
      dataAnalystToolset: {
        searchMetrics: () => ({ metrics: [SAMPLE_METRIC_GMV] }),
        describeMetric: () => SAMPLE_METRIC_GMV,
        queryMetric: async () => {
          throw new Error('unused');
        },
      },
      clock,
    });

    expect(result.state).toBe('DONE');
    expect(result.degraded).toBe(true);
    expect(result.gaps.some((gap) => gap.includes('未显式调用交付或澄清工具'))).toBe(true);
    expect(fs.existsSync(result.finalResponsePath)).toBe(true);
    const finalMd = fs.readFileSync(result.finalResponsePath, 'utf8');
    expect(finalMd.trim().length).toBeGreaterThan(0);
    expect(finalMd).toContain('状态：degraded');
  });

  it('工程护栏 ②：主控预算耗尽前未交付时触发确定性降级兜底（degraded=true 且 final-response.md 非空）', async () => {
    const clock = fakeClock();
    const provider = createScriptedSupervisorProvider((req) => {
      if (req.node === SUPERVISOR_NODE_ID && req.callIndex === 1) {
        // 第 1 轮返回 totalTokens=160_000（超过 supervisor 150_000 tokens 预算）并附带非法参数工具调用，促使第 2 轮触发预算拦截
        return makeToolUseStream(
          req,
          [makeToolCall('bad-clarify', REQUEST_CLARIFICATION_TOOL_NAME, { question: '缺少选项' })],
          clock,
          160_000,
        );
      }
      return '预算耗尽前不会走到这里';
    });

    const result = await runSupervisorTask({
      input: '2025年洗衣凝珠 GMV 是多少？',
      provider,
      enableMemory: false,
      tasksDir: rootDir,
      taskId: 'task-fallback-budget',
      dataAnalystToolset: {
        searchMetrics: () => ({ metrics: [SAMPLE_METRIC_GMV] }),
        describeMetric: () => SAMPLE_METRIC_GMV,
        queryMetric: async () => {
          throw new Error('unused');
        },
      },
      clock,
    });

    expect(result.state).toBe('DONE');
    expect(result.degraded).toBe(true);
    expect(result.gaps.some((gap) => gap.includes('预算耗尽'))).toBe(true);
    expect(fs.existsSync(result.finalResponsePath)).toBe(true);
    expect(fs.readFileSync(result.finalResponsePath, 'utf8').trim().length).toBeGreaterThan(0);

    const events = readEvents(result.taskDir);
    const terminalTransition = events.find(
      (e) => e.name === 'state.transition' && e.node === SUPERVISOR_NODE_ID && e.to === 'DONE',
    );
    expect(terminalTransition?.to).toBe('DONE');
    expect(terminalTransition?.guards.budget).toBe(false);
  });

  it('工程护栏 ③：customSkills 按节点精确过滤分发给 supervisor 与 product-designer', async () => {
    const clock = fakeClock();
    const capturedPrompts = new Map<string, string>();
    const customSkills: CustomSkillInjection[] = [
      {
        id: 'sup-rule-1',
        name: '主控调度补充规范',
        content: 'SUPERVISOR-ONLY-SKILL-MARKER',
        nodes: ['supervisor'],
      },
      {
        id: 'pd-rule-1',
        name: '设计合规补充规范',
        content: 'DESIGNER-ONLY-SKILL-MARKER',
        nodes: ['product-designer'],
      },
      {
        id: 'da-rule-1',
        name: '问数专属规范',
        content: 'ANALYST-ONLY-SKILL-MARKER',
        nodes: ['data-analyst'],
      },
    ];

    const provider = createScriptedSupervisorProvider((req) => {
      if (req.node !== undefined && !capturedPrompts.has(req.node)) {
        capturedPrompts.set(req.node, req.prompt.system);
      }

      if (req.node === SUPERVISOR_NODE_ID) {
        if (req.callIndex === 1) {
          return makeToolUseStream(
            req,
            [
              makeToolCall('sk-del-pd', DELEGATE_SUBAGENT_TOOL_NAME, {
                agent: PRODUCT_DESIGNER_AGENT_ID,
                task: '输出洗衣凝珠调研 PRD',
              }),
            ],
            clock,
          );
        }
        return makeToolUseStream(
          req,
          [
            makeToolCall('sk-deliver', DELIVER_FINAL_RESPONSE_TOOL_NAME, {
              title: '自定义技能验证完成',
              answer: '已完成 PRD 交付。',
              category: '洗衣凝珠',
            }),
          ],
          clock,
        );
      }

      if (req.node === PRODUCT_DESIGNER_AGENT_ID) {
        if (req.callIndex === 1) {
          return makeToolUseStream(
            req,
            [
              makeToolCall('sk-pd-submit', SUBMIT_REPORT_TOOL_NAME, {
                summary: '洗衣凝珠用户痛点聚焦低温溶解效率、安全防护与投放清晰度。',
                insights: [
                  {
                    id: 'I-1',
                    kind: 'negative_attribution',
                    statement: '冷水快洗场景下凝珠溶解较慢易有残留假设。',
                    sourceIds: [],
                    priority: 'P0',
                  },
                  {
                    id: 'I-2',
                    kind: 'opportunity',
                    statement: '有孩家庭关注防儿童开启包装结构与清晰警示。',
                    sourceIds: [],
                    priority: 'P1',
                  },
                  {
                    id: 'I-3',
                    kind: 'priority',
                    statement: '清晰投放指引有助于减少用量误解。',
                    sourceIds: [],
                    priority: 'P2',
                  },
                ],
                prd: {
                  title: '洗衣凝珠技能注入验证方案',
                  background: '验证自定义技能分发隔离效果。',
                  goals: ['提升低温快洗体验', '强化儿童安全警示'],
                  nonGoals: ['不涉及促销返利调整'],
                  features: [
                    {
                      id: 'F-1',
                      name: '低温速溶膜材',
                      description: '改进水溶膜在冷水下的溶解速度。',
                      priority: 'P0',
                      userStory: '作为用户，我希望冷水快洗不留残膜，以便省去二次漂洗。',
                      acceptanceCriteria: [
                        'Given 15℃ 冷水快洗，When 投放 1 颗凝珠，Then 洗后无可见残留',
                      ],
                      insightIds: ['I-1'],
                    },
                    {
                      id: 'F-2',
                      name: '儿童安全盒锁与警示',
                      description: '包装增加防儿童开启卡扣及安全警示。',
                      priority: 'P1',
                      userStory: '作为家长，我希望盒盖具备防护与警示，以便居家安心存放。',
                      acceptanceCriteria: [
                        'Given 包装正面，When 查验标签，Then 含远离儿童、勿入口、勿直接接触潮湿皮肤、单独存放',
                      ],
                      insightIds: ['I-2'],
                    },
                    {
                      id: 'F-3',
                      name: '单颗用量对照卡',
                      description: '详情页提供衣物数量对应颗数说明。',
                      priority: 'P2',
                      userStory: '作为新用户，我希望快速知道用几颗，以便稳定洗净效果。',
                      acceptanceCriteria: [
                        'Given 详情页首屏，When 查看指引图卡，Then 明确标注标准衣物对应颗数',
                      ],
                      insightIds: ['I-3'],
                    },
                  ],
                  risks: [
                    '广告法合规风险：禁止绝对化与医疗宣称，上线前须法务审核',
                    '安全警示：凝珠须标注远离儿童、勿入口、勿直接接触潮湿皮肤、单独存放',
                  ],
                  metrics: ['差评率变化趋势'],
                  prototypeBrief: ['包装防开启盒盖及安全提示区'],
                },
              }),
            ],
            clock,
          );
        }
        return '已完成技能验证 PRD 提交。';
      }

      return 'done';
    });

    const result = await runSupervisorTask({
      input: '验证自定义技能注入分发',
      provider,
      enableMemory: false,
      tasksDir: rootDir,
      taskId: 'task-custom-skills',
      customSkills,
      dataAnalystToolset: {
        searchMetrics: () => ({ metrics: [SAMPLE_METRIC_GMV] }),
        describeMetric: () => SAMPLE_METRIC_GMV,
        queryMetric: async () => {
          throw new Error('unused');
        },
      },
      clock,
    });

    expect(result.state).toBe('DONE');
    const supPrompt = capturedPrompts.get(SUPERVISOR_NODE_ID);
    const pdPrompt = capturedPrompts.get(PRODUCT_DESIGNER_AGENT_ID);
    expect(supPrompt).toBeDefined();
    expect(pdPrompt).toBeDefined();

    expect(supPrompt).toContain('SUPERVISOR-ONLY-SKILL-MARKER');
    expect(supPrompt).not.toContain('DESIGNER-ONLY-SKILL-MARKER');
    expect(supPrompt).not.toContain('ANALYST-ONLY-SKILL-MARKER');

    expect(pdPrompt).toContain('DESIGNER-ONLY-SKILL-MARKER');
    expect(pdPrompt).not.toContain('SUPERVISOR-ONLY-SKILL-MARKER');
    expect(pdPrompt).not.toContain('ANALYST-ONLY-SKILL-MARKER');
  });

  it('工程护栏 ④：外部传入 dwDataSource 不会被 runSupervisorTask 关闭，且任务结束后仍可继续查询', async () => {
    const clock = fakeClock();
    const dw = await DwDataSource.create();
    const closeSpy = vi.spyOn(dw, 'close');

    try {
      const result = await runSupervisorTask({
        input: '2025年洗衣凝珠 GMV 是多少？',
        dryRun: true,
        tasksDir: rootDir,
        dwDataSource: dw,
        clock,
      });

      expect(result.state).toBe('DONE');
      expect(result.degraded).toBe(false);
      expect(closeSpy).not.toHaveBeenCalled();

      // 验证外部 DwDataSource 依然保持只读可用状态
      const after = dw.searchMetrics('gmv');
      expect(after.metrics.map((m) => m.name)).toContain('gmv');
    } finally {
      closeSpy.mockRestore();
      dw.close();
    }
  });
});
