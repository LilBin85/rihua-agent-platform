import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Clock } from '../src/core/blackboard.js';
import { createDeterministicHarnessRuntime } from '../src/core/harness/model-runtime.js';
import { createChatbiDryRunProvider } from '../src/pipelines/chatbi/dry-run.js';
import { runChatbi } from '../src/pipelines/chatbi/state-machine.js';
import type { ChatbiToolset, MetricCatalogItem, QueryToolResult } from '../src/pipelines/chatbi/types.js';
import type { LlmProvider } from '../src/core/types.js';

const CATALOG: MetricCatalogItem[] = [{
  name: 'negative_review_rate', label: '差评率', description: '差评占比', unit: 'ratio', dimensions: [],
  time: { column: 'date_key', granularities: ['year'], default: 'year' },
}];
const CLOCK: Clock = { now: () => Date.parse('2026-01-01T00:00:00Z'), sleep: async () => {} };
let rootDir: string;

beforeEach(() => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbi-query-integration-'));
});

afterEach(() => {
  fs.rmSync(rootDir, { recursive: true, force: true });
});

function queryResult(value: number): QueryToolResult {
  return {
    rows: [{ value }], rowCount: 1,
    evidence: {
      queryId: `query-${value}`, role: 'analyst',
      metric: { name: 'negative_review_rate', label: '差评率', description: '差评占比', expression: 'SUM(negative_count) / SUM(review_count)', unit: 'ratio' },
      dimensions: [], timeRange: { start: '2025-01-01', end: '2025-12-31' }, filters: [],
    },
    sql: 'SELECT negative_count / review_count',
  };
}

describe('ChatBI Pi Query 状态机集成', () => {
  it('CLI/eval 注入的 Pi runner 覆盖首次查询与 self-correct 重查并维持 ledger/产物契约', async () => {
    const base = createChatbiDryRunProvider(CATALOG);

    const prompts: string[] = [];
    const provider: LlmProvider = {
      ...base,
      createHarnessRuntime: (context) => {
        // 非 query 节点（如 understand）透传给 base 的确定性运行时
        if (context?.node !== undefined && context.node !== 'query') {
          return base.createHarnessRuntime!(context);
        }
        return createDeterministicHarnessRuntime({ zeroCostModels: true, responder: async ({ model, context: transcript }) => {
          prompts.push(JSON.stringify(transcript.messages));
          const stream = createAssistantMessageEventStream();
          const call = {
            type: 'toolCall' as const,
            id: `query-${prompts.length}`,
            name: 'query_metric',
            arguments: { metric: 'negative_review_rate', timeRange: { start: '2025-01-01', end: '2025-12-31' } },
          };
          const message = {
            role: 'assistant' as const, content: [call], api: model.api, provider: model.provider, model: model.id,
            usage: { input: 12, output: 4, cacheRead: 2, cacheWrite: 0, totalTokens: 16, cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 } },
            stopReason: 'toolUse' as const, timestamp: CLOCK.now(),
          };
          stream.push({ type: 'start', partial: { ...message, content: [] } });
          stream.push({ type: 'toolcall_start', contentIndex: 0, partial: { ...message, content: [] } });
          stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: call, partial: message });
          stream.push({ type: 'done', reason: 'toolUse', message });
          return stream;
        },
        });
      },
    };
    let queryCount = 0;
    const toolset: ChatbiToolset = {
      searchMetrics: () => ({ metrics: CATALOG }),
      describeMetric: () => CATALOG[0],
      queryMetric: async () => queryResult(++queryCount === 1 ? 3.2 : 0.32),
    };

    const result = await runChatbi({
      rootDir,
      taskId: 'task-pi-query-integration',
      question: '2025年差评率是多少',
      provider,
      toolset,
      catalog: CATALOG,
      clock: CLOCK,
    });

    expect(result.state).toBe('DONE');
    expect(result.status).toBe('ok');
    expect(result.rows?.[0]?.value).toBe(0.32);
    expect(queryCount).toBe(2);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('自纠错第 1 轮');

    const artifacts = path.join(rootDir, 'task-pi-query-integration');
    expect(fs.existsSync(path.join(artifacts, 'answer', 'result.json'))).toBe(true);
    const validation = JSON.parse(fs.readFileSync(path.join(artifacts, 'query', 'validation.json'), 'utf8')) as { attempt: number };
    expect(validation.attempt).toBe(2);
    const ledger = fs.readFileSync(path.join(artifacts, 'ledger.jsonl'), 'utf8').trim().split('\n')
      .map((line) => JSON.parse(line) as { type: string; name: string; tokens?: number; costCNY?: number; cacheRead?: number; latencyMs?: number });
    expect(ledger.filter((line) => line.type === 'llm')).toHaveLength(3);
    expect(ledger.filter((line) => line.type === 'tool')).toHaveLength(2);
    const queryCalls = ledger.filter((line) => line.name === 'query.complete');
    expect(queryCalls).toHaveLength(2);
    for (const call of queryCalls) {
      expect(call).toEqual(expect.objectContaining({
        tokens: 16, costCNY: expect.any(Number), cacheRead: 2, inputTokens: 12, outputTokens: 4, latencyMs: expect.any(Number),
      }));
    }
    expect(fs.existsSync(path.join(artifacts, 'events.jsonl'))).toBe(true);
  });

  it('Pi tool adapter rejects raw SQL fields before calling the semantic toolset', async () => {
    const base = createChatbiDryRunProvider(CATALOG);

    let queryCount = 0;
    const provider: LlmProvider = {
      ...base,
      createHarnessRuntime: (context) => {
        // 非 query 节点（如 understand）透传给 base 的确定性运行时
        if (context?.node !== undefined && context.node !== 'query') {
          return base.createHarnessRuntime!(context);
        }
        return createDeterministicHarnessRuntime({ zeroCostModels: true, responder: async ({ model }) => {
          const stream = createAssistantMessageEventStream();
          const call = {
            type: 'toolCall' as const, id: 'raw-sql', name: 'query_metric',
            arguments: { metric: 'negative_review_rate', sql: 'SELECT 1', timeRange: { start: '2025-01-01', end: '2025-12-31' } },
          };
          const message = {
            role: 'assistant' as const, content: [call], api: model.api, provider: model.provider, model: model.id,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: 'toolUse' as const, timestamp: CLOCK.now(),
          };
          stream.push({ type: 'start', partial: { ...message, content: [] } });
          stream.push({ type: 'toolcall_start', contentIndex: 0, partial: { ...message, content: [] } });
          stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: call, partial: message });
          stream.push({ type: 'done', reason: 'toolUse', message });
          return stream;
        },
        });
      },
    };
    const output = await runChatbi({
      rootDir, taskId: 'task-pi-raw-sql', question: '2025年差评率是多少', provider,
      toolset: {
        searchMetrics: () => ({ metrics: CATALOG }),
        describeMetric: () => CATALOG[0],
        queryMetric: async () => { queryCount += 1; return queryResult(0.2); },
      },
      catalog: CATALOG, clock: CLOCK,
    });
    expect(output.state).toBe('FAILED');
    expect(output.gaps?.join(' ')).toContain('裸 SQL');
    expect(queryCount).toBe(0);
    const ledger = fs.readFileSync(path.join(rootDir, 'task-pi-raw-sql', 'ledger.jsonl'), 'utf8');
    expect(ledger.trim().split('\n').map((line) => JSON.parse(line)).filter((line) => line.type === 'tool')).toEqual([]);
  });
});
