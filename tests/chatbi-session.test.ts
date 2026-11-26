import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Blackboard } from '../src/core/blackboard.js';
import {
  SESSION_BLOCK_HEADER,
  SESSION_FACTS_MARKER,
} from '../src/core/session.js';
import { CHATBI_LAYOUT, RESULT_FILE } from '../src/pipelines/chatbi/constants.js';
import { createChatbiDryRunProvider, dryRunUnderstanding } from '../src/pipelines/chatbi/dry-run.js';
import { summarizeChatbiTurn } from '../src/pipelines/chatbi/session.js';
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

describe('chatbi 会话摘要（M7-5：只接受校验过的 answer/result.json）', () => {
  let rootDir: string;

  const RESULT = {
    taskId: 'task-1',
    question: '2025年洗衣凝珠各品类销量是多少',
    state: 'DONE',
    status: 'ok',
    metric: 'units_sold',
    rows: [{ category: '洗衣凝珠', value: 760_567 }],
    evidence: {
      metric: { label: '销量' },
      dimensions: ['category'],
      granularity: 'month',
      timeRange: { start: '2025-01-01', end: '2025-12-31' },
      filters: [{ dimension: 'category', values: ['洗衣凝珠'], source: 'user' }],
    },
  };

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-chatbi-session-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('合法 result.json → ok，摘要与 facts 来自落盘结果', () => {
    const board = Blackboard.open(rootDir, 'task-1', CHATBI_LAYOUT);
    board.writeJson('answer', RESULT_FILE, RESULT);

    const draft = summarizeChatbiTurn(board);
    expect(draft.status).toBe('ok');
    if (draft.status !== 'ok') return;
    expect(draft.summary).toContain('销量');
    expect(draft.summary).toContain('760,567');
    expect(draft.facts).toMatchObject({
      metric: 'units_sold',
      dimensions: 'category',
      granularity: 'month',
      timeRange: '2025-01-01~2025-12-31',
      filters: 'category=洗衣凝珠',
    });
  });

  it('缺少 result.json → summary_unavailable（不生成空成功轮）', () => {
    const board = Blackboard.open(rootDir, 'task-1', CHATBI_LAYOUT);
    const draft = summarizeChatbiTurn(board);
    expect(draft.status).toBe('summary_unavailable');
    if (draft.status !== 'summary_unavailable') return;
    expect(draft.gaps.join('；')).toContain(RESULT_FILE);
  });

  it('result.json 不符合 ChatbiResultSchema → summary_unavailable', () => {
    const board = Blackboard.open(rootDir, 'task-1', CHATBI_LAYOUT);
    // 缺 question / status：合法 JSON 但不合契约
    board.writeJson('answer', RESULT_FILE, { taskId: 'task-1', state: 'DONE' });

    const draft = summarizeChatbiTurn(board);
    expect(draft.status).toBe('summary_unavailable');
    if (draft.status !== 'summary_unavailable') return;
    expect(draft.gaps.join('；')).toContain('不符合 ChatbiResultSchema');
  });

  it('result.json 不是合法 JSON → summary_unavailable（不抛出）', () => {
    const board = Blackboard.open(rootDir, 'task-1', CHATBI_LAYOUT);
    board.writeFile('answer', RESULT_FILE, '{"broken":\n');

    const draft = summarizeChatbiTurn(board);
    expect(draft.status).toBe('summary_unavailable');
    if (draft.status !== 'summary_unavailable') return;
    expect(draft.gaps.join('；')).toContain('不是合法 JSON');
  });
});
