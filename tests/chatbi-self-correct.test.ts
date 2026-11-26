import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Clock } from '../src/core/blackboard.js';
import { createDeterministicHarnessRuntime } from '../src/core/harness/model-runtime.js';
import { completionStream } from '../src/core/llm-provider.js';
import type { LlmProvider } from '../src/core/types.js';
import { runChatbi } from '../src/pipelines/chatbi/state-machine.js';
import { ChatbiToolError, type ChatbiToolset, type MetricCatalogItem, type QueryToolResult } from '../src/pipelines/chatbi/types.js';

/** M5-4：校验由代码判定，可纠正项最多重查 3 轮，不可纠正/同类重复直接降级作答。 */

const METRIC: MetricCatalogItem = {
  name: 'units_sold',
  label: '销量',
  description: '售出件数',
  aliases: ['销量'],
  unit: 'count',
  dimensions: ['category'],
  time: { column: 'date_key', granularities: ['month'], default: 'month' },
};

function metricEvidence(unit: string) {
  return {
    queryId: 'self12345678',
    role: 'cn_analyst',
    metric: { name: METRIC.name, label: METRIC.label, description: METRIC.description, expression: 'SUM(f.units)', unit },
    dimensions: [],
    timeRange: { start: '2025-01-01', end: '2025-12-31' },
    filters: [],
  };
}

function result(rows: Record<string, unknown>[], unit = 'count'): QueryToolResult {
  return { rows, rowCount: rows.length, evidence: metricEvidence(unit), sql: 'SELECT 1' };
}

function completion(content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason']) {
  return {
    message: {
      role: 'assistant' as const,
      content,
      api: 'openai-completions' as const,
      provider: 'fake',
      model: 'fake',
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason,
      timestamp: 0,
    },
    tokens: 0,
    costCNY: 0,
  };
}

/** 按调用顺序返回预置查询结果（最后一次结果重复使用）。 */
function sequencedToolset(results: QueryToolResult[]): ChatbiToolset {
  let index = 0;
  return {
    searchMetrics: () => ({ metrics: [METRIC] }),
    describeMetric: () => ({ metric: METRIC }),
    queryMetric: async () => results[Math.min(index++, results.length - 1)] ?? result([]),
  };
}

function provider(understanding: Record<string, unknown>): LlmProvider {
  const chat: LlmProvider['chat'] = async ({ node }) => {
    if (node !== 'understand') throw new Error(`Unexpected chat node: ${node}`);
    return completion([{ type: 'text', text: JSON.stringify(understanding) }], 'stop');
  };
  return {
    name: 'scripted',
    chat,
    createHarnessRuntime(context) {
      return createDeterministicHarnessRuntime({
        zeroCostModels: true,
        responder: async ({ callIndex, model, prompt }) => {
          // 非 query 节点（如 understand）委托自身 chat，并同步模型元数据
          if (context?.node !== undefined && context.node !== 'query') {
            const { message } = await chat({ tier: 'strong', ...prompt, node: context.node });
            return completionStream({ ...message, model: model.id, provider: model.provider, api: model.api });
          }
          if (callIndex !== 1) return '已取到结果。';
          return completionStream(completion(
            [{
              type: 'toolCall',
              id: 'call-1',
              name: 'query_metric',
              arguments: { metric: METRIC.name, timeRange: { start: '2025-01-01', end: '2025-12-31' } },
            }],
            'toolUse',
          ).message);
        },
      });
    },
  };
}

const CLOCK: Clock = { now: () => Date.parse('2026-01-01T00:00:00Z'), sleep: async () => {} };

const UNDERSTANDING = {
  intent: 'answer',
  metric: 'units_sold',
  dimensions: [],
  timeRange: { start: '2025-01-01', end: '2025-12-31' },
  filters: [],
  confidence: 0.9,
  reason: '问销量',
};

let rootDir: string;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbi-sc-'));
});

afterEach(() => {
  fs.rmSync(rootDir, { recursive: true, force: true });
});

async function run(
  taskId: string,
  toolset: ChatbiToolset,
  understanding: Record<string, unknown> = UNDERSTANDING,
  question = '2025年洗衣凝珠销量是多少',
): Promise<{ result: Awaited<ReturnType<typeof runChatbi>>; taskDir: string }> {
  const output = await runChatbi({
    rootDir,
    taskId,
    question,
    provider: provider(understanding),
    toolset,
    catalog: [METRIC],
    clock: CLOCK,
  });
  return { result: output, taskDir: path.join(rootDir, taskId) };
}

function selfCorrectEvents(taskDir: string): number {
  return fs
    .readFileSync(path.join(taskDir, 'events.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { to: string })
    .filter((event) => event.to === 'SELF_CORRECT').length;
}

describe('chatbi SELF_CORRECT（M5-4）', () => {
  it('请求未来年份：保留原时间执行查询，不自动改查旧年份', async () => {
    const requested = { start: '2026-01-01', end: '2026-12-31' };
    const requests: unknown[] = [];
    const { result: output, taskDir } = await run(
      'task-future',
      {
        ...sequencedToolset([]),
        async queryMetric(request) {
          requests.push(request);
          const timeRange = (request as { timeRange: typeof requested }).timeRange;
          return {
            ...result([{ value: timeRange.start === requested.start ? null : 760_567 }]),
            evidence: { ...metricEvidence('count'), timeRange },
          };
        },
      },
      { ...UNDERSTANDING, timeRange: requested },
      '2026年洗衣凝珠销量是多少',
    );

    expect(requests).toEqual([expect.objectContaining({ timeRange: requested })]);
    expect(output).toMatchObject({ state: 'DONE', status: 'degraded', requestedTimeRange: requested, dataThrough: '2025-12-31' });
    expect(output.rows).toEqual([{ value: null }]);
    expect(output.selfCorrection).toBeUndefined();
    expect(selfCorrectEvents(taskDir)).toBe(0);
    const answer = fs.readFileSync(path.join(taskDir, 'answer/answer.md'), 'utf8');
    expect(answer).toContain('2026-01-01 ~ 2026-12-31');
    expect(answer).not.toContain('760,567');
  });

  it('请求未来年份且超出角色范围：仍按原过滤条件拒绝', async () => {
    const requested = { start: '2026-01-01', end: '2026-12-31' };
    const filters = [{ dimension: 'region', values: ['西南'] }];
    const { result: output, taskDir } = await run(
      'task-future-denied',
      {
        ...sequencedToolset([]),
        async queryMetric(request) {
          expect(request).toMatchObject({ timeRange: requested, filters });
          throw new ChatbiToolError('governance_scope', '角色无权查询西南');
        },
      },
      { ...UNDERSTANDING, timeRange: requested, filters },
      '2026年西南销量是多少',
    );

    expect(output).toMatchObject({ state: 'DENIED', status: 'denied', denied: { code: 'governance_scope' } });
    expect(output.rows).toBeUndefined();
    expect(selfCorrectEvents(taskDir)).toBe(0);
  });

  it('连续 3 轮仍不过：达上限后降级作答，轮次不越界', async () => {
    const { result: output, taskDir } = await run(
      'task-cap',
      // 每轮问题码都不同（growth_jump → unit_mismatch → growth_jump），避免"同类提前停止"
      sequencedToolset([
        { ...result([{ value: 100, growth: 8 }], 'CNY'), evidence: metricEvidence('CNY') },
        { ...result([{ value: -5, growth: 0.1 }], 'CNY'), evidence: metricEvidence('CNY') },
        { ...result([{ value: 100, growth: -9 }], 'CNY'), evidence: metricEvidence('CNY') },
      ]),
      { ...UNDERSTANDING, metric: 'units_sold', comparison: 'mom' },
    );

    expect(output.state).toBe('DONE');
    expect(output.status).toBe('degraded');
    expect(output.selfCorrection?.rounds).toBe(3);
    expect(selfCorrectEvents(taskDir)).toBe(3);
  });

  it('同类问题重复出现：提前停止，不空转 3 轮', async () => {
    const { result: output, taskDir } = await run(
      'task-repeat',
      sequencedToolset([result([{ value: -1 }], 'count')]),
    );

    expect(output.state).toBe('DONE');
    expect(output.status).toBe('degraded');
    expect(output.selfCorrection?.rounds).toBe(1);
    expect(selfCorrectEvents(taskDir)).toBe(1);
  });

  it('不可纠正的空结果（历史区间无数据）：不重查，直接降级作答', async () => {
    const { result: output, taskDir } = await run(
      'task-past',
      sequencedToolset([result([], 'count')]),
      { ...UNDERSTANDING, timeRange: { start: '2023-01-01', end: '2023-12-31' } },
    );

    expect(output.state).toBe('DONE');
    expect(output.status).toBe('degraded');
    expect(output.selfCorrection).toBeUndefined();
    expect(selfCorrectEvents(taskDir)).toBe(0);
  });
});
