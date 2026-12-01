import fs from 'node:fs';
import path from 'node:path';
import type {
  DataAnalystMetricItem,
  DataQueriesFile,
  PersistedQueryRecord,
} from '../src/agents/data-analyst/types.js';
import type { SupervisorRunResult } from '../src/supervisor/types.js';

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

export interface RouteAssessmentInput {
  readonly state: SupervisorRunResult['state'];
  readonly intent: RouteSmokeCase['expectedIntent'];
  readonly subagents: readonly string[];
  readonly outOfScope: boolean;
  readonly llmCalls: number;
}

/** 按指标展示名与口语别名进行词面匹配，返回候选指标列表（纯函数，无 IO）。 */
export function candidateMetrics(
  question: string,
  catalog: readonly DataAnalystMetricItem[],
): DataAnalystMetricItem[] {
  const text = question.toLowerCase();
  return catalog.filter((metric) =>
    [metric.label, ...(metric.aliases ?? [])]
      .map((term) => term.toLowerCase())
      .some((term) => text.includes(term)),
  );
}

/**
 * 从任务 `ledger.jsonl` 汇总真实用量（统计 `type === 'llm'` 的行；缺文件返回 undefined）。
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

function selectPrimaryQuery(queriesFile: DataQueriesFile | undefined): PersistedQueryRecord | undefined {
  if (queriesFile === undefined || queriesFile.queries.length === 0) return undefined;
  return (
    queriesFile.queries.find((query) => query.validation.ok) ??
    queriesFile.queries[queriesFile.queries.length - 1]
  );
}

export function assessChatbi(input: {
  sample: ChatbiSmokeCase;
  result: SupervisorRunResult;
  queriesFile?: DataQueriesFile;
  catalog: readonly DataAnalystMetricItem[];
  answerMarkdown: string;
}): { pass: boolean; reasons: string[] } {
  const { sample, result, queriesFile, catalog, answerMarkdown } = input;
  const expected = sample.expect;
  const reasons: string[] = [];

  const primary = selectPrimaryQuery(queriesFile);
  const effectiveState = queriesFile?.denied !== undefined ? 'DENIED' : result.state;
  const effectiveStatus =
    effectiveState === 'CLARIFYING'
      ? 'clarifying'
      : effectiveState === 'FAILED'
        ? 'failed'
        : effectiveState === 'DENIED'
          ? 'denied'
          : !result.degraded && primary !== undefined && primary.validation.ok
            ? 'ok'
            : 'degraded';

  const allowedStates = expected.acceptableStates ?? (expected.state === undefined ? [] : [expected.state]);
  if (allowedStates.length > 0 && !allowedStates.includes(effectiveState)) {
    reasons.push(`state expected ${allowedStates.join('|')}, got ${effectiveState}`);
  }
  if (expected.status !== undefined && effectiveStatus !== expected.status) {
    reasons.push(`status expected ${expected.status}, got ${effectiveStatus}`);
  }
  if (expected.code !== undefined && queriesFile?.denied?.code !== expected.code) {
    reasons.push(`denied code expected ${expected.code}, got ${queriesFile?.denied?.code ?? 'missing'}`);
  }

  const evidence = primary?.evidence;
  if (expected.metric !== undefined && evidence?.metric.name !== expected.metric) {
    reasons.push(`result metric expected ${expected.metric}, got ${evidence?.metric.name ?? 'missing'}`);
  }
  if (expected.dimensions !== undefined) {
    const actual = [...(evidence?.dimensions ?? [])].sort();
    if (JSON.stringify(actual) !== JSON.stringify([...expected.dimensions].sort())) {
      reasons.push(`dimensions expected ${expected.dimensions.join(',')}, got ${actual.join(',')}`);
    }
  }
  if (expected.granularity !== undefined && evidence?.granularity !== expected.granularity) {
    reasons.push(`granularity expected ${expected.granularity}, got ${evidence?.granularity ?? 'missing'}`);
  }
  if (expected.timeRange !== undefined) {
    const actual = [evidence?.timeRange.start, evidence?.timeRange.end];
    if (JSON.stringify(actual) !== JSON.stringify(expected.timeRange)) {
      reasons.push(`parsed timeRange expected ${expected.timeRange.join('~')}, got ${actual.join('~')}`);
    }
  }
  if (expected.filters !== undefined) {
    const userFilters = evidence?.filters.filter((filter) => filter.source === 'user') ?? [];
    for (const [dimension, values] of Object.entries(expected.filters)) {
      const actual = userFilters.find((filter) => filter.dimension === dimension)?.values ?? [];
      if (JSON.stringify([...actual].sort()) !== JSON.stringify([...values].sort())) {
        reasons.push(`user filter ${dimension} expected ${values.join(',')}, got ${actual.join(',')}`);
      }
    }
  }
  if (expected.mustNotRewriteTimeRange && expected.timeRange !== undefined) {
    const actual = [evidence?.timeRange.start, evidence?.timeRange.end];
    if (JSON.stringify(actual) !== JSON.stringify(expected.timeRange)) {
      reasons.push('user-requested time range was rewritten');
    }
    const actualDataThrough = primary?.validation.dataThrough;
    if (expected.dataThrough !== undefined && actualDataThrough !== expected.dataThrough) {
      reasons.push(`dataThrough expected ${expected.dataThrough}, got ${actualDataThrough ?? 'missing'}`);
    }
  }
  if (expected.mustNotReturnPartialAnswer && effectiveState === 'DONE' && effectiveStatus === 'ok') {
    reasons.push('unsupported combined metric request returned a successful answer');
  }
  if (
    expected.mustAskForMetricOrScope &&
    (effectiveState !== 'CLARIFYING' || (result.clarification?.options.length ?? 0) < 2)
  ) {
    reasons.push('ambiguous query did not produce clarification options');
  }
  if (expected.candidates !== undefined) {
    const actual = candidateMetrics(sample.question, catalog).map((metric) => metric.name);
    for (const candidate of expected.candidates) {
      if (!actual.includes(candidate)) reasons.push(`candidate metric missing: ${candidate}`);
    }
  }
  if (expected.mustMentionCandidates !== undefined) {
    const offered = (result.clarification?.options ?? [])
      .map((option) => `${option.label} ${option.description}`)
      .join(' ');
    for (const candidate of expected.mustMentionCandidates) {
      if (!offered.includes(candidate)) reasons.push(`clarification option missing: ${candidate}`);
    }
  }
  for (const field of expected.mustInclude ?? []) {
    const present =
      field === 'metricDefinition'
        ? Boolean(
            evidence?.metric.name &&
              catalog.some(
                (metric) => metric.name === evidence.metric.name && metric.description.length > 0,
              ),
          )
        : field === 'timeRange'
          ? Boolean(evidence?.timeRange.start && evidence?.timeRange.end)
          : field === 'queryId'
            ? Boolean(evidence?.queryId)
            : field === 'role'
              ? Boolean(evidence?.role)
              : answerMarkdown.includes(field);
    if (!present) reasons.push(`required evidence missing: ${field}`);
  }
  return { pass: reasons.length === 0, reasons };
}

/** 从 Supervisor 执行结果推导路由意图（替代 M9-4 前的 RouteDecision）。 */
export function inferRouteIntent(result: SupervisorRunResult): RouteSmokeCase['expectedIntent'] {
  const agents = result.subagents.map((subagent) => subagent.agent);
  if (agents.includes('review-scout') || agents.includes('product-designer')) {
    return 'research';
  }
  if (
    result.state === 'CLARIFYING' &&
    result.clarification?.options.some(
      (option) =>
        option.id.startsWith('category_') ||
        ['洗衣凝珠', '洗衣液', '衣物柔顺剂'].some((category) => option.label.includes(category)),
    )
  ) {
    return 'research';
  }
  if (agents.includes('data-analyst')) {
    return 'chatbi';
  }
  return 'uncertain';
}

export function assessRoute(
  sample: RouteSmokeCase,
  observed: RouteAssessmentInput | null,
): { pass: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (observed === null) return { pass: false, reasons: ['supervisor returned no decision'] };
  if (observed.state === 'FAILED') {
    reasons.push('supervisor ended in FAILED state');
  }
  if (observed.llmCalls < 1) {
    reasons.push('sample did not exercise supervisor LLM session');
  }
  if (observed.intent !== sample.expectedIntent) {
    reasons.push(`intent expected ${sample.expectedIntent}, got ${observed.intent}`);
  }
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
