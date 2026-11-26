import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Clock } from '../src/core/blackboard.js';
import { createDeterministicHarnessRuntime } from '../src/core/harness/model-runtime.js';
import { completionStream } from '../src/core/llm-provider.js';
import type { LlmProvider } from '../src/core/types.js';
import { candidateMetrics, ruleArbitrate } from '../src/pipelines/chatbi/arbitrate.js';
import { runChatbi } from '../src/pipelines/chatbi/state-machine.js';
import type { ChatbiToolset, MetricCatalogItem, QueryToolResult } from '../src/pipelines/chatbi/types.js';

/** M5-3：口径候选由代码算，模型只在候选内裁决；结论带审计记录。 */

const CATALOG: MetricCatalogItem[] = [
  {
    name: 'gmv',
    label: '成交总额',
    description: '成交金额合计',
    aliases: ['成交额', '销售额', '卖了多少钱', '卖了多少'],
    unit: 'CNY',
    dimensions: ['category', 'region'],
    time: { column: 'date_key', granularities: ['month'], default: 'month' },
  },
  {
    name: 'units_sold',
    label: '销量',
    description: '售出件数',
    aliases: ['销量', '件数', '卖了多少'],
    unit: 'count',
    dimensions: ['category', 'region'],
    time: { column: 'date_key', granularities: ['month'], default: 'month' },
  },
  {
    name: 'avg_order_value',
    label: '客单价',
    description: '每单平均金额',
    aliases: ['客单价', '平均每单'],
    unit: 'CNY',
    dimensions: ['category', 'region'],
    time: { column: 'date_key', granularities: ['month'], default: 'month' },
  },
];

const QUERY_RESULT: QueryToolResult = {
  rows: [{ category: '洗衣凝珠', value: 12345.67 }],
  rowCount: 1,
  evidence: {
    queryId: 'arb123456789',
    role: 'cn_analyst',
    metric: {
      name: 'gmv',
      label: '成交总额',
      description: '成交金额合计',
      expression: 'SUM(f.revenue)',
      unit: 'CNY',
    },
    dimensions: ['category'],
    timeRange: { start: '2025-01-01', end: '2025-12-31' },
    filters: [],
  },
  sql: 'SELECT 1',
};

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

interface ScriptConfig {
  understanding: Record<string, unknown>;
  /** 口径裁决节点的输出；'invalid' 用来模拟模型三次都给出非法结论。 */
  arbitration: Record<string, unknown> | 'invalid';
  queryArgs: Record<string, unknown>;
}

function scriptedProvider(config: ScriptConfig): LlmProvider {
  const chat: LlmProvider['chat'] = async ({ node }) => {
    if (node === 'understand') {
      return completion([{ type: 'text', text: JSON.stringify(config.understanding) }], 'stop');
    }
    if (node === 'arbitrate') {
      const text =
        config.arbitration === 'invalid'
          ? '这不是 JSON'
          : JSON.stringify(config.arbitration);
      return completion([{ type: 'text', text }], 'stop');
    }
    throw new Error(`Unexpected chat node: ${node}`);
  };
  return {
    name: 'scripted',
    chat,
    createHarnessRuntime(context) {
      return createDeterministicHarnessRuntime({
        zeroCostModels: true,
        responder: async ({ callIndex, model, prompt }) => {
          // 非 query 节点（如 understand / arbitrate）委托自身 chat，并同步模型元数据
          if (context?.node !== undefined && context.node !== 'query') {
            const { message } = await chat({ tier: 'strong', ...prompt, node: context.node });
            return completionStream({ ...message, model: model.id, provider: model.provider, api: model.api });
          }
          if (callIndex !== 1) return '已取到结果。';
          return completionStream(completion(
            [{ type: 'toolCall', id: 'call-1', name: 'query_metric', arguments: config.queryArgs as never }],
            'toolUse',
          ).message);
        },
      });
    },
  };
}

function toolset(): ChatbiToolset {
  return {
    searchMetrics: () => ({ metrics: CATALOG }),
    describeMetric: () => ({ metric: CATALOG[0] }),
    queryMetric: async (input) => {
      const requested = (input as { metric?: string }).metric ?? 'gmv';
      const item = CATALOG.find((metric) => metric.name === requested) ?? CATALOG[0];
      return {
        ...QUERY_RESULT,
        evidence: {
          ...QUERY_RESULT.evidence,
          metric: {
            name: item?.name ?? 'gmv',
            label: item?.label ?? '成交总额',
            description: item?.description ?? '成交金额合计',
            expression: 'SUM(f.revenue)',
            unit: item?.unit ?? 'CNY',
          },
        },
      };
    },
  };
}

const CLOCK: Clock = { now: () => Date.parse('2026-01-01T00:00:00Z'), sleep: async () => {} };

const UNDERSTANDING = {
  intent: 'answer',
  metric: 'gmv',
  dimensions: ['category'],
  timeRange: { start: '2025-01-01', end: '2025-12-31' },
  filters: [],
  confidence: 0.9,
  reason: '命中成交金额语义',
};

describe('口径候选与规则裁决（纯代码）', () => {
  it('多口径词命中 ≥2 个候选；单口径词只命中 1 个', () => {
    expect(candidateMetrics('2025年洗衣凝珠卖了多少', CATALOG).map((item) => item.name)).toEqual([
      'gmv',
      'units_sold',
    ]);
    expect(candidateMetrics('2025年客单价是多少', CATALOG).map((item) => item.name)).toEqual([
      'avg_order_value',
    ]);
    expect(candidateMetrics('2025年天气怎么样', CATALOG)).toEqual([]);
  });

  it('规则裁决：独有说法高置信胜出，共用说法建议澄清', () => {
    const proceed = ruleArbitrate(
      '2025年卖了多少钱',
      candidateMetrics('2025年卖了多少钱', CATALOG),
    );
    expect(proceed.metric).toBe('gmv');
    expect(proceed.confidence).toBeGreaterThanOrEqual(0.7);

    const clarify = ruleArbitrate(
      '2025年卖了多少',
      candidateMetrics('2025年卖了多少', CATALOG),
    );
    expect(clarify.confidence).toBeLessThan(0.7);
  });
});

describe('chatbi 口径裁决（M5-3）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbi-arb-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  async function run(question: string, config: ScriptConfig) {
    const taskId = 'task-arb';
    const result = await runChatbi({
      rootDir,
      taskId,
      question,
      provider: scriptedProvider(config),
      toolset: toolset(),
      catalog: CATALOG,
      clock: CLOCK,
    });
    return { result, taskDir: path.join(rootDir, taskId) };
  }

  it('高置信：按裁决口径查询，答案带裁决段，审计记录落盘并发出事件', async () => {
    const { result, taskDir } = await run('2025年洗衣凝珠卖了多少钱', {
      understanding: UNDERSTANDING,
      arbitration: { metric: 'units_sold', confidence: 0.88, reasoning: '问题问件数' },
      queryArgs: { metric: 'units_sold', timeRange: { start: '2025-01-01', end: '2025-12-31' } },
    });

    expect(result.state).toBe('DONE');
    expect(result.metric).toBe('units_sold');
    expect(result.arbitration?.decision).toBe('proceed');
    expect(result.arbitration?.alternatives).toEqual(['gmv']);

    const answer = fs.readFileSync(path.join(taskDir, 'answer/answer.md'), 'utf8');
    expect(answer).toContain('口径与裁决');
    expect(answer).toContain('units_sold');

    const audit = JSON.parse(
      fs.readFileSync(path.join(taskDir, 'arbitration/arbitration.json'), 'utf8'),
    ) as { decision: string; candidates: unknown[] };
    expect(audit.decision).toBe('proceed');
    expect(audit.candidates).toHaveLength(2);

    const events = fs
      .readFileSync(path.join(taskDir, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { name: string });
    expect(events.some((event) => event.name === 'caliber.arbitrated')).toBe(true);
  });

  it('低置信：建议澄清，选项即候选口径，不进入查询', async () => {
    const { result, taskDir } = await run('2025年洗衣凝珠卖了多少', {
      understanding: UNDERSTANDING,
      arbitration: { metric: 'gmv', confidence: 0.4, reasoning: '金额与件数无法区分' },
      queryArgs: {},
    });

    expect(result.state).toBe('CLARIFYING');
    expect(result.clarification?.options.map((option) => option.id)).toEqual(['gmv', 'units_sold']);
    expect(result.arbitration?.decision).toBe('clarify');
    expect(fs.existsSync(path.join(taskDir, 'query'))).toBe(true);
    expect(fs.existsSync(path.join(taskDir, 'answer/result.json'))).toBe(true);
  });

  it('裁决节点三次都给非法结论：不臆断，转澄清且缺口可见（R-ERR-03）', async () => {
    const { result } = await run('2025年洗衣凝珠卖了多少', {
      understanding: UNDERSTANDING,
      arbitration: 'invalid',
      queryArgs: {},
    });

    expect(result.state).toBe('CLARIFYING');
    expect(result.clarification?.reason).toContain('口径裁决未产出');
    expect(result.arbitration).toBeUndefined();
  });

  it('单候选不触发裁决节点（账本无 arbitrate 行）', async () => {
    const { result, taskDir } = await run('2025年客单价是多少', {
      understanding: { ...UNDERSTANDING, metric: 'avg_order_value' },
      arbitration: { metric: 'gmv', confidence: 0.9, reasoning: '不应被调用' },
      queryArgs: { metric: 'avg_order_value', timeRange: { start: '2025-01-01', end: '2025-12-31' } },
    });

    expect(result.state).toBe('DONE');
    expect(result.arbitration).toBeUndefined();
    const ledger = fs
      .readFileSync(path.join(taskDir, 'ledger.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { node: string });
    expect(ledger.some((line) => line.node === 'arbitrate')).toBe(false);
  });
});
