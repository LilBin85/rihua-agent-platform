import { describe, expect, it } from 'vitest';
import {
  SESSION_BLOCK_HEADER,
  SESSION_FACTS_MARKER,
} from '../src/core/session.js';
import { createChatbiDryRunProvider, dryRunUnderstanding } from '../src/pipelines/chatbi/dry-run.js';
import type { MetricCatalogItem } from '../src/pipelines/chatbi/types.js';

/**
 * 追问继承（M5.5-3）：dry-run 从会话要点里继承上一轮口径。
 * 这是"单个 session 的短期记忆真的用上"的最小证据——零成本、可复现。
 */

const CATALOG: MetricCatalogItem[] = [
  {
    name: 'units_sold',
    label: '销量',
    description: '售出件数',
    unit: 'count',
    dimensions: ['product', 'category', 'region', 'channel'],
    time: { column: 'date_key', granularities: ['day', 'month', 'quarter', 'year'], default: 'month' },
  },
];

const FACTS = { metric: 'units_sold', timeRange: '2025-01-01~2025-12-31' };

describe('dry-run 追问继承（M5.5-3）', () => {
  it('问题没有指标词时继承上轮指标与时间范围', () => {
    const understanding = dryRunUnderstanding('那华南呢', FACTS);
    expect(understanding.intent).toBe('answer');
    expect(understanding.metric).toBe('units_sold');
    expect(understanding.timeRange).toEqual({ start: '2025-01-01', end: '2025-12-31' });
  });

  it('问题里的取值覆盖同维度、其余条件沿用', () => {
    const understanding = dryRunUnderstanding('那华南呢', {
      ...FACTS,
      filters: 'category=洗衣凝珠;region=华东',
    });
    expect(understanding.filters).toEqual([
      { dimension: 'category', values: ['洗衣凝珠'] },
      { dimension: 'region', values: ['华南'] },
    ]);
  });

  it('没有会话要点时保持原行为（clarify，不瞎猜）', () => {
    const understanding = dryRunUnderstanding('那华南呢');
    expect(understanding.intent).toBe('clarify');
  });

  it('要点里的指标不在目录中时不继承（避免拿旧口径硬答）', () => {
    const understanding = dryRunUnderstanding('那华南呢', { metric: 'not_a_metric' });
    expect(understanding.intent).toBe('clarify');
  });

  it('provider 层：prompt 带会话块时，understand 节点返回继承后的结构化请求', async () => {
    const provider = createChatbiDryRunProvider(CATALOG);
    const prompt = [
      SESSION_BLOCK_HEADER,
      '- 第 1 轮「2025年各品类销量是多少」→ 销量：共 2 行结果',
      `${SESSION_FACTS_MARKER}${JSON.stringify(FACTS)}`,
      '',
      '用户问题：那华南呢',
    ].join('\n');
    const completion = await provider.chat({
      tier: 'cheap',
      system: '',
      messages: [{ role: 'user', content: prompt, timestamp: 0 }],
      tools: [],
      node: 'understand',
    });
    const text = completion.message.content
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('');
    const parsed = JSON.parse(text) as { intent: string; metric: string; filters: unknown[] };
    expect(parsed.intent).toBe('answer');
    expect(parsed.metric).toBe('units_sold');
    expect(parsed.filters).toEqual([{ dimension: 'region', values: ['华南'] }]);
  });
});