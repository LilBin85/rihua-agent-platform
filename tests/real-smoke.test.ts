import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { assessChatbi, assessRoute, ledgerUsage, newRunId, safeCostCny, type ChatbiSmokeCase, type RouteSmokeCase } from '../evals/real-smoke-core.js';
import type { MetricCatalogItem } from '../src/pipelines/chatbi/types.js';

const catalog: MetricCatalogItem[] = [
  { name: 'gmv', label: '成交总额', description: '成交额合计', unit: 'CNY', dimensions: ['category'], time: { column: 'date_key', granularities: ['month'], default: 'month' }, aliases: ['卖了多少钱', '卖了多少'] },
  { name: 'units_sold', label: '销量', description: '销售件数', unit: 'count', dimensions: ['category'], time: { column: 'date_key', granularities: ['month'], default: 'month' }, aliases: ['卖了多少'] },
];

describe('real smoke evaluation helpers', () => {
  it('scores user filters separately from injected role-scope evidence', () => {
    const sample: ChatbiSmokeCase = { id: 'rc-test', category: 'answer', question: '2025年各品类成交额是多少', expect: { state: 'DONE', status: 'ok', metric: 'gmv', dimensions: ['category'], timeRange: ['2025-01-01', '2025-12-31'], filters: { category: ['洗衣凝珠'] }, mustInclude: ['queryId', 'role'] } };
    const checked = assessChatbi({ sample, result: { taskId: 't', question: sample.question, state: 'DONE', status: 'ok', metric: 'gmv', evidence: { queryId: 'qid', role: 'cn_analyst', metric: { name: 'gmv' }, timeRange: { start: '2025-01-01', end: '2025-12-31' }, filters: [{ dimension: 'category', values: ['洗衣凝珠', '洗衣液'], source: 'role' }, { dimension: 'category', values: ['洗衣凝珠'], source: 'user' }] } }, understanding: { metric: 'gmv', dimensions: ['category'], timeRange: { start: '2025-01-01', end: '2025-12-31' }, filters: [{ dimension: 'category', values: ['洗衣凝珠'] }] }, catalog, answerMarkdown: '' });
    expect(checked).toEqual({ pass: true, reasons: [] });
  });

  it('requires arbitration to clarify and name both candidate metrics', () => {
    const sample: ChatbiSmokeCase = { id: 'rc-amb', category: 'clarify', question: '2025年洗衣凝珠卖了多少', expect: { state: 'CLARIFYING', candidates: ['gmv', 'units_sold'], mustMentionCandidates: ['成交总额', '销量'] } };
    const result = { taskId: 't', question: sample.question, state: 'CLARIFYING' as const, status: 'clarifying' as const, clarification: { question: '请选择口径', options: [{ id: 'gmv', label: '成交总额', description: '金额' }, { id: 'units_sold', label: '销量', description: '件数' }], reason: 'ambiguous' } };
    expect(assessChatbi({ sample, result, catalog, answerMarkdown: '' })).toEqual({ pass: true, reasons: [] });
  });

  it('rejects rewritten future time range', () => {
    const sample: ChatbiSmokeCase = { id: 'rc-future', category: 'range', question: '2026年销量是多少', expect: { state: 'DONE', status: 'degraded', timeRange: ['2026-01-01', '2026-12-31'], dataThrough: '2025-12-31', mustNotRewriteTimeRange: true } };
    const result = { taskId: 't', question: sample.question, state: 'DONE' as const, status: 'degraded' as const, evidence: { timeRange: { start: '2025-01-01', end: '2025-12-31' } }, dataThrough: '2025-12-31' };
    const checked = assessChatbi({ sample, result, catalog, answerMarkdown: '' });
    expect(checked.pass).toBe(false);
    expect(checked.reasons.join(' ')).toContain('rewritten');
  });

  it('checks route intent and classifier method', () => {
    const sample: RouteSmokeCase = { id: 'rr-test', category: 'simple', question: 'query', expectedIntent: 'chatbi', expectedMethod: 'llm' };
    expect(assessRoute(sample, { intent: 'chatbi', confidence: 0.8, method: 'llm', reason: 'fixture', matched: [] }).pass).toBe(true);
    expect(assessRoute(sample, { intent: 'research', confidence: 0.8, method: 'keyword', reason: 'wrong branch', matched: [] }).pass).toBe(false);
    const unsupported: RouteSmokeCase = { ...sample, expectedIntent: 'uncertain' };
    expect(assessRoute(unsupported, { intent: 'uncertain', confidence: 0.95, method: 'llm', reason: 'out of scope', matched: [] }).pass).toBe(true);
  });

  it('calculates listed GLM prices', () => {
    expect(safeCostCny({ inputTokens: 1_000_000, outputTokens: 1_000_000, cacheRead: 0 })).toBeCloseTo(3.6);
    expect(safeCostCny({ inputTokens: 1_000_000, outputTokens: 0, cacheRead: 1_000_000 })).toBeCloseTo(0.23);
  });

  it('creates isolated ASCII run ids', () => {
    expect(newRunId(new Date('2026-11-21T12:00:00.000Z'), 0.5)).toMatch(/^20261121120000-[a-z0-9]{6}$/);
  });

  it('真实跑批：ledgerUsage 只汇总 llm 行，缺文件返回 undefined', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-ledger-'));
    try {
      expect(ledgerUsage(dir)).toBeUndefined();
      fs.writeFileSync(
        path.join(dir, 'ledger.jsonl'),
        [
          JSON.stringify({ type: 'llm', tokens: 100, inputTokens: 80, outputTokens: 20, cacheRead: 10, costCNY: 0.5 }),
          JSON.stringify({ type: 'tool', name: 'list_reviews' }),
          JSON.stringify({ type: 'llm', tokens: 50, inputTokens: 40, outputTokens: 10, costCNY: 0.25 }),
        ].join('\n'),
        'utf8',
      );
      expect(ledgerUsage(dir)).toEqual({
        inputTokens: 120,
        outputTokens: 30,
        cacheRead: 10,
        costCNY: 0.75,
        calls: 2,
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
