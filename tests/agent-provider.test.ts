import { normalizeContext, type AssistantMessageEvent } from '@earendil-works/pi-ai';
import { describe, expect, it } from 'vitest';
import { completionStream, createZhipuProvider, streamError, TIER_CONFIG } from '../src/core/llm-provider.js';
import { createChatbiDryRunProvider } from '../src/pipelines/chatbi/dry-run.js';
import type { MetricCatalogItem } from '../src/pipelines/chatbi/types.js';

const CATALOG: MetricCatalogItem[] = [
  {
    name: 'gmv',
    label: '成交总额',
    description: '成交金额合计',
    unit: 'CNY',
    dimensions: ['category'],
    time: { column: 'date_key', granularities: ['year'], default: 'year' },
  },
];

describe('Agent provider bindings', () => {
  it('智谱 provider 为 strong/cheap 绑定集中配置的 model 和 stream 函数，不发起请求', () => {
    const provider = createZhipuProvider({ apiKey: 'test-key', baseUrl: 'https://example.invalid/v4' });
    const strong = provider.agentRuntime?.('strong');
    const cheap = provider.agentRuntime?.('cheap');

    expect(strong?.model.id).toBe(TIER_CONFIG.strong.modelId);
    expect(cheap?.model.id).toBe(TIER_CONFIG.cheap.modelId);
    expect(strong?.streamFn).toBeTypeOf('function');
    expect(cheap?.streamFn).toBeTypeOf('function');
  });

  it('ChatBI dry-run Agent stream 复用现有剧本并产生零成本 query_metric tool call', async () => {
    const provider = createChatbiDryRunProvider(CATALOG);
    const binding = provider.agentRuntime?.('strong');
    expect(binding).toBeDefined();
    if (binding === undefined) throw new Error('dry-run Agent runtime 未配置');

    const context = normalizeContext({
      messages: [
        {
          role: 'user',
          content: [
            '用户问题：2025年成交额是多少',
            '已解析请求（必须优先使用）：{"intent":"answer","metric":"gmv","dimensions":[],"timeRange":{"start":"2025-01-01","end":"2025-12-31"},"filters":[],"confidence":0.9,"reason":"test"}',
            '请调用语义层工具取数。',
          ].join('\n'),
          timestamp: 1,
        },
      ],
    });
    const events: AssistantMessageEvent[] = [];
    const stream = await binding.streamFn(binding.model, context);
    for await (const event of stream) events.push(event);
    const result = await stream.result();

    expect(events.map((event) => event.type)).toEqual(['start', 'done']);
    expect(result.stopReason).toBe('toolUse');
    expect(result.usage.totalTokens).toBe(0);
    expect(result.content).toContainEqual(
      expect.objectContaining({ type: 'toolCall', name: 'query_metric' }),
    );
  });

  it('dry-run completion 的 error/aborted/pending 不会伪装成成功结束', async () => {
    const provider = createChatbiDryRunProvider(CATALOG);
    const binding = provider.agentRuntime?.('strong');
    expect(binding).toBeDefined();
    if (binding === undefined) throw new Error('dry-run Agent runtime 未配置');

    const source = await provider.chat({ tier: 'strong', system: '', messages: [], tools: [], node: 'query' });
    for (const stopReason of ['error', 'aborted', 'pending'] as const) {
      const stream = completionStream({ ...source.message, stopReason });
      const events: AssistantMessageEvent[] = [];
      for await (const event of stream) events.push(event);
      expect(events.map((event) => event.type)).toEqual(['error']);
      expect((await stream.result()).stopReason).toBe(stopReason === 'pending' ? 'error' : stopReason);
    }
  });

  it('provider 同步错误被编码为 Agent error stream，不向 Agent loop reject', async () => {
    const provider = createZhipuProvider({ apiKey: 'test-key', baseUrl: 'https://example.invalid/v4' });
    const binding = provider.agentRuntime?.('strong');
    expect(binding).toBeDefined();
    if (binding === undefined) throw new Error('Zhipu Agent runtime 未配置');

    const stream = streamError(new Error('synthetic failure'), binding.model);
    const events: AssistantMessageEvent[] = [];
    for await (const event of stream) events.push(event);
    const result = await stream.result();

    expect(events.map((event) => event.type)).toEqual(['error']);
    expect(result.stopReason).toBe('error');
    expect(result.errorMessage).toBe('synthetic failure');
  });

  it('智谱 provider 的 createHarnessRuntime 返回 harness/strong 与 harness/cheap 虚拟模型绑定', async () => {
    const provider = createZhipuProvider({ apiKey: 'test-key', baseUrl: 'https://example.invalid/v4' });
    const binding = await provider.createHarnessRuntime?.({ node: 'plan' });
    expect(binding).toBeDefined();
    if (binding === undefined) throw new Error('Zhipu Harness runtime 未配置');

    const strong = binding.getModelForTier('strong');
    const cheap = binding.getModelForTier('cheap');
    expect(strong.model.provider).toBe('harness');
    expect(strong.model.id).toBe('strong');
    expect(cheap.model.provider).toBe('harness');
    expect(cheap.model.id).toBe('cheap');
    expect(strong.thinkingLevel).toBe(TIER_CONFIG.strong.reasoning);
    expect(cheap.thinkingLevel).toBe(TIER_CONFIG.cheap.reasoning);
  });
});
