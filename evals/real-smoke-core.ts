import fs from 'node:fs';
import path from 'node:path';
import { candidateMetrics } from '../src/pipelines/chatbi/arbitrate.js';
import type { RouteDecision } from '../src/core/routing.js';
import type { ChatbiResult, MetricCatalogItem } from '../src/pipelines/chatbi/types.js';

export interface ChatbiSmokeCase {
  id: string;
  category: string;
  question: string;
  expect: {
    state?: string;
    acceptableStates?: string[];
    status?: string;
    code?: string;
    metric?: string;
    dimensions?: string[];
    granularity?: string;
    timeRange?: [string, string];
    filters?: Record<string, string[]>;
    dataThrough?: string;
    mustNotRewriteTimeRange?: boolean;
    mustNotReturnPartialAnswer?: boolean;
    mustAskForMetricOrScope?: boolean;
    mustInclude?: string[];
    candidates?: string[];
    mustMentionCandidates?: string[];
  };
}

export interface RouteSmokeCase {
  id: string;
  category: string;
  question: string;
  expectedIntent: 'research' | 'chatbi' | 'uncertain';
  expectedMethod: 'llm';
  notes?: string;
}

export interface SmokeUsage {
  inputTokens: number;
  outputTokens: number;
  cacheRead: number;
  costCNY: number;
  calls: number;
}

/**
 * 从任务 `ledger.jsonl` 汇总真实用量（M7-2 之后 ChatBI query 走 Pi AgentSession，
 * 请求由 `wrapAgentStreamWithBudget` 记账，不经过 canary 的 chat 计数器）。
 * 只统计 `type === 'llm'` 的行；文件缺失返回 undefined，坏行按 0 处理。
 */
export function ledgerUsage(taskDir: string): SmokeUsage | undefined {
  const file = path.join(taskDir, 'ledger.jsonl');
  if (!fs.existsSync(file)) return undefined;
  const usage: SmokeUsage = { inputTokens: 0, outputTokens: 0, cacheRead: 0, costCNY: 0, calls: 0 };
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (line.trim().length === 0) continue;
    const row = JSON.parse(line) as {
      type?: string;
      inputTokens?: number;
      outputTokens?: number;
      cacheRead?: number;
      costCNY?: number;
    };
    if (row.type !== 'llm') continue;
    usage.calls += 1;
    usage.inputTokens += row.inputTokens ?? 0;
    usage.outputTokens += row.outputTokens ?? 0;
    usage.cacheRead += row.cacheRead ?? 0;
    usage.costCNY += row.costCNY ?? 0;
  }
  return usage;
}

export interface SmokeOutcome {
  id: string;
  category: string;
  question: string;
  expected: unknown;
  actual: unknown;
  result: 'PASS' | 'FAIL' | 'SKIPPED';
  reasons: string[];
  usage: SmokeUsage;
}

export function assessChatbi(input: {
  sample: ChatbiSmokeCase;
  result: ChatbiResult;
  understanding?: unknown;
  catalog: readonly MetricCatalogItem[];
  answerMarkdown: string;
}): { pass: boolean; reasons: string[] } {
  const { sample, result, understanding, catalog, answerMarkdown } = input;
  const expected = sample.expect;
  const reasons: string[] = [];
  const allowedStates = expected.acceptableStates ?? (expected.state === undefined ? [] : [expected.state]);
  if (allowedStates.length > 0 && !allowedStates.includes(result.state)) reasons.push(`state expected ${allowedStates.join('|')}, got ${result.state}`);
  if (expected.status !== undefined && result.status !== expected.status) reasons.push(`status expected ${expected.status}, got ${result.status ?? 'missing'}`);
  if (expected.code !== undefined && result.denied?.code !== expected.code) reasons.push(`denied code expected ${expected.code}, got ${result.denied?.code ?? 'missing'}`);
  const parsed = understanding as {
    metric?: string; dimensions?: string[]; granularity?: string;
    timeRange?: { start: string; end: string };
    filters?: { dimension: string; values: string[] }[];
  } | undefined;
  if (expected.metric !== undefined && parsed?.metric !== expected.metric) reasons.push(`parsed metric expected ${expected.metric}, got ${parsed?.metric ?? 'missing'}`);
  if (expected.metric !== undefined && result.state === 'DONE' && result.metric !== expected.metric) reasons.push(`result metric expected ${expected.metric}, got ${result.metric ?? 'missing'}`);
  if (expected.dimensions !== undefined) {
    const actual = [...(parsed?.dimensions ?? [])].sort();
    if (JSON.stringify(actual) !== JSON.stringify([...expected.dimensions].sort())) reasons.push(`dimensions expected ${expected.dimensions.join(',')}, got ${actual.join(',')}`);
  }
  if (expected.granularity !== undefined && parsed?.granularity !== expected.granularity) reasons.push(`granularity expected ${expected.granularity}, got ${parsed?.granularity ?? 'missing'}`);
  if (expected.timeRange !== undefined) {
    const actual = [parsed?.timeRange?.start, parsed?.timeRange?.end];
    if (JSON.stringify(actual) !== JSON.stringify(expected.timeRange)) reasons.push(`parsed timeRange expected ${expected.timeRange.join('~')}, got ${actual.join('~')}`);
  }
  if (expected.filters !== undefined) for (const [dimension, values] of Object.entries(expected.filters)) {
    const actual = parsed?.filters?.find((filter) => filter.dimension === dimension)?.values ?? [];
    if (JSON.stringify([...actual].sort()) !== JSON.stringify([...values].sort())) reasons.push(`user filter ${dimension} expected ${values.join(',')}, got ${actual.join(',')}`);
  }
  const evidence = result.evidence as {
    metric?: { name?: string }; timeRange?: { start?: string; end?: string };
    queryId?: string; role?: string;
  } | undefined;
  if (expected.mustNotRewriteTimeRange && expected.timeRange !== undefined) {
    const actual = [evidence?.timeRange?.start, evidence?.timeRange?.end];
    if (JSON.stringify(actual) !== JSON.stringify(expected.timeRange)) reasons.push('user-requested time range was rewritten');
    if (expected.dataThrough !== undefined && result.dataThrough !== expected.dataThrough) reasons.push(`dataThrough expected ${expected.dataThrough}, got ${result.dataThrough ?? 'missing'}`);
  }
  if (expected.mustNotReturnPartialAnswer && result.state === 'DONE' && result.status === 'ok') reasons.push('unsupported combined metric request returned a successful answer');
  if (expected.mustAskForMetricOrScope && (result.state !== 'CLARIFYING' || (result.clarification?.options.length ?? 0) < 2)) reasons.push('ambiguous query did not produce clarification options');
  if (expected.candidates !== undefined) {
    const actual = candidateMetrics(sample.question, catalog).map((metric) => metric.name);
    for (const candidate of expected.candidates) if (!actual.includes(candidate)) reasons.push(`candidate metric missing: ${candidate}`);
  }
  if (expected.mustMentionCandidates !== undefined) {
    const offered = (result.clarification?.options ?? []).map((option) => `${option.label} ${option.description}`).join(' ');
    for (const candidate of expected.mustMentionCandidates) if (!offered.includes(candidate)) reasons.push(`clarification option missing: ${candidate}`);
  }
  for (const field of expected.mustInclude ?? []) {
    const present = field === 'metricDefinition'
      ? Boolean(evidence?.metric?.name && catalog.some((metric) => metric.name === evidence.metric?.name && metric.description.length > 0))
      : field === 'timeRange' ? Boolean(evidence?.timeRange?.start && evidence.timeRange.end)
        : field === 'queryId' ? Boolean(evidence?.queryId)
          : field === 'role' ? Boolean(evidence?.role) : answerMarkdown.includes(field);
    if (!present) reasons.push(`required evidence missing: ${field}`);
  }
  return { pass: reasons.length === 0, reasons };
}

export function assessRoute(sample: RouteSmokeCase, decision: RouteDecision | null): { pass: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (decision === null) return { pass: false, reasons: ['classifier returned no decision'] };
  if (decision.method !== sample.expectedMethod) reasons.push(`method expected ${sample.expectedMethod}, got ${decision.method}`);
  if (decision.intent !== sample.expectedIntent) reasons.push(`intent expected ${sample.expectedIntent}, got ${decision.intent}`);
  if (decision.confidence < 0.7 && decision.intent !== 'uncertain') reasons.push(`routed intent confidence below 0.7: ${decision.confidence}`);
  return { pass: reasons.length === 0, reasons };
}

export function newRunId(now = new Date(), random = Math.random()): string {
  const stamp = now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  return `${stamp}-${random.toString(36).slice(2, 8).padEnd(6, '0')}`;
}

export function safeCostCny(input: { inputTokens: number; outputTokens: number; cacheRead: number }): number {
  const uncachedInput = Math.max(0, input.inputTokens - input.cacheRead);
  return uncachedInput * 0.8 / 1_000_000 + input.outputTokens * 2.8 / 1_000_000 + input.cacheRead * 0.23 / 1_000_000;
}
