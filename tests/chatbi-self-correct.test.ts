import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Clock } from '../src/core/blackboard.js';
import type { LlmProvider, ScoutChatRequest } from '../src/core/types.js';
import { runChatbi } from '../src/pipelines/chatbi/state-machine.js';
import type { ChatbiToolset, MetricCatalogItem, QueryToolResult } from '../src/pipelines/chatbi/types.js';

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
  return {
    name: 'scripted',
    async chat({ node, messages }: ScoutChatRequest) {
      if (node === 'understand') {
        return completion([{ type: 'text', text: JSON.stringify(understanding) }], 'stop');
      }
      const assistantTurns = messages.filter((message) => message.role === 'assistant').length;
      if (assistantTurns === 0) {
        return completion(
          [
            {
              type: 'toolCall',
              id: 'call-1',
              name: 'query_metric',
              arguments: { metric: METRIC.name, timeRange: { start: '2025-01-01', end: '2025-12-31' } },
            },
          ],
          'toolUse',
        );
      }
      return completion([{ type: 'text', text: '已取到结果。' }], 'stop');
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
): Promise<{ result: Awaited<ReturnType<typeof runChatbi>>; taskDir: string }> {
  const output = await runChatbi({
    rootDir,
    taskId,
    question: '2025年洗衣凝珠销量是多少',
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
  it('未来时间窗：第 1 轮纠正后通过，答案声明修正过程', async () => {
    const { result: output, taskDir } = await run(
      'task-future',
      sequencedToolset([result([{ value: null }]), result([{ value: 760_567 }])]),
      { ...UNDERSTANDING, timeRange: { start: '2026-01-01', end: '2026-12-31' } },
    );

    expect(output.state).toBe('DONE');
    expect(output.status).toBe('ok');
    expect(output.selfCorrection?.rounds).toBe(1);
    expect(output.selfCorrection?.issues[0]?.code).toBe('empty_result');
    expect(selfCorrectEvents(taskDir)).toBe(1);

    const answer = fs.readFileSync(path.join(taskDir, 'answer/answer.md'), 'utf8');
    expect(answer).toContain('自纠错记录');
    expect(answer).toContain('2025-01-01 ~ 2025-12-31');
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
