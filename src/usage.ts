/**
 * 对话级用量统计（只读）：按 taskId / sessionId / 全局聚合账本，打印中文表格。
 *
 * 数据来源唯一：`tasks/<taskId>/ledger.jsonl`（R-BUD-01，一次调用一行）。
 * 会话由 `tasks/_sessions/<sessionId>/conversation.jsonl` 把多轮 taskId 串起来
 * （M7-5；旧 `turns.jsonl` 只作只读回退）。未结算轮次（pending / summary_unavailable）
 * 以一行可见脚注标出数量与状态（R-ERR-03：不静默）。
 *
 * 缓存命中率口径（写死在这里，输出脚注同步说明）：
 *   cacheHitRate = cacheRead / (inputTokens + cacheRead)
 * 依据：pi-ai 的 `Usage.input` 已扣除 cacheRead/cacheWrite
 * （openai-completions 里 `input = prompt_tokens - cacheRead - cacheWrite`），
 * 所以 `inputTokens + cacheRead` 就等于 prompt tokens，是命中率的正确分母。
 * 量纲自检：`tokens`（= usage.totalTokens）= inputTokens + outputTokens + cacheRead + cacheWrite，
 * 因此当 cacheRead=cacheWrite=0 时 `inputTokens + outputTokens == tokens`。
 *
 * 无数据规则（R-ERR-03）：输入 token 缺失/全为 0 时分母为 0 → 命中率显示「无数据」，
 * 绝不写 0%；整任务 tokens 全为 0（演示 provider 不耗 token）→ 显示「演示模式无用量」。
 *
 * 用法：
 *   pnpm usage --task <taskId>
 *   pnpm usage --session <sessionId>
 *   pnpm usage                # 全局总量 + Top N 最贵任务
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { z } from 'zod';
import { LEDGER_FILE, REQUESTS_FILE } from './core/constants.js';
import { hitRateOf, listTasks } from './core/inspect.js';
import { projectTaskAccounting } from './core/ledger.js';
import { readSessionPendings, readSessionTurns, type SessionTurnPending } from './core/session.js';
import {
  LedgerLineSchema,
  RequestJournalEntrySchema,
  type LedgerLine,
  type RequestJournalEntry,
} from './core/types.js';

/** 全局视图默认展示的最贵任务数（R-SIM-02：不做配置开关）。 */
export const TOP_N = 5;

export interface UsageStats {
  /** 参与聚合的任务 id（会话为去重后的多个，单任务为 1 个）。 */
  taskIds: string[];
  llmCalls: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  costCNY: number;
  cacheRead: number;
  /** 缓存命中率；分母为 0 时为 null（「无数据」）。 */
  cacheHitRate: number | null;
  totalLatencyMs: number;
  avgLatencyMs: number;
  /** 账本坏行数（半截写入不静默）。 */
  skippedLines: number;
  /** M7-1 分栏：预算水位占用 tokens（含在途预扣与已派发失败保守占用；旧无预扣失败行计 0）。 */
  budgetTokens: number;
  /** M7-1 分栏：缺失可靠实际用量时的保守估算成本累加。 */
  estimatedCostCNY: number;
  /** M7-1 分栏：以保守预算估算结算或在途派发中的调用次数。 */
  usageEstimatedCalls: number;
  /** M7-1 分栏：是否发生过实际耗用 token 超过预扣 budgetTokens。 */
  overrun: boolean;
}

/** 一条账本行的成本（供全局 Top N 排序用）。 */
export interface TaskCost {
  taskId: string;
  costCNY: number;
  totalTokens: number;
}

const emptyStats = (): UsageStats => ({
  taskIds: [],
  llmCalls: 0,
  toolCalls: 0,
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  costCNY: 0,
  cacheRead: 0,
  cacheHitRate: null,
  totalLatencyMs: 0,
  avgLatencyMs: 0,
  skippedLines: 0,
  budgetTokens: 0,
  estimatedCostCNY: 0,
  usageEstimatedCalls: 0,
  overrun: false,
});

/** 读一份 JSONL：坏行跳过并计数（与 core/inspect 同一容错口径）。 */
function readJsonlSafely<T>(file: string, schema: z.ZodType<T>): { rows: T[]; skipped: number } {
  if (!fs.existsSync(file)) return { rows: [], skipped: 0 };
  const rows: T[] = [];
  let skipped = 0;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (line.trim().length === 0) continue;
    try {
      const parsed = schema.safeParse(JSON.parse(line));
      if (parsed.success && parsed.data !== undefined) rows.push(parsed.data);
      else skipped += 1;
    } catch {
      skipped += 1;
    }
  }
  return { rows, skipped };
}

/** 纯聚合：复用 core/ledger 的单一投影函数把账本与可选请求预扣日志折成 UsageStats（无 IO，便于单测）。 */
export function aggregateLines(
  lines: readonly LedgerLine[],
  skippedLines = 0,
  journalEntries: readonly RequestJournalEntry[] = [],
): UsageStats {
  const stats = emptyStats();
  stats.skippedLines = skippedLines;

  let projection;
  try {
    projection = projectTaskAccounting(lines, journalEntries);
  } catch {
    projection = projectTaskAccounting(lines, []);
    stats.skippedLines += 1;
  }

  const g = projection.global;
  stats.llmCalls = g.llmCalls;
  stats.toolCalls = g.toolCalls;
  stats.inputTokens = g.inputTokens;
  stats.outputTokens = g.outputTokens;
  stats.totalTokens = g.tokens;
  stats.costCNY = g.costCNY;
  stats.cacheRead = g.cacheRead;
  stats.totalLatencyMs = g.totalLatencyMs;
  stats.budgetTokens = g.budgetTokens;
  stats.estimatedCostCNY = g.estimatedCostCNY;
  stats.usageEstimatedCalls = g.usageEstimatedCalls;
  stats.overrun = g.overrun;

  const calls = stats.llmCalls + stats.toolCalls;
  stats.avgLatencyMs = calls > 0 ? Math.round(stats.totalLatencyMs / calls) : 0;
  stats.cacheHitRate = hitRateOf(stats.inputTokens, stats.cacheRead);
  return stats;
}

/** 单次问答：一个 taskId 的账本与请求日志统一投影聚合。任务目录不存在时返回 null。 */
export function taskUsage(rootDir: string, taskId: string): UsageStats | null {
  const taskDir = path.join(rootDir, taskId);
  if (!fs.existsSync(taskDir) || !fs.statSync(taskDir).isDirectory()) return null;
  const ledger = readJsonlSafely(path.join(taskDir, LEDGER_FILE), LedgerLineSchema);
  const requests = readJsonlSafely(path.join(taskDir, REQUESTS_FILE), RequestJournalEntrySchema);
  const stats = aggregateLines(ledger.rows, ledger.skipped + requests.skipped, requests.rows);
  stats.taskIds = [taskId];
  return stats;
}

/** 把多份统计合并成一份（会话/全局累加用）。 */
function mergeInto(target: UsageStats, source: UsageStats): void {
  target.llmCalls += source.llmCalls;
  target.toolCalls += source.toolCalls;
  target.inputTokens += source.inputTokens;
  target.outputTokens += source.outputTokens;
  target.totalTokens += source.totalTokens;
  target.costCNY += source.costCNY;
  target.cacheRead += source.cacheRead;
  target.totalLatencyMs += source.totalLatencyMs;
  target.skippedLines += source.skippedLines;
  target.budgetTokens += source.budgetTokens;
  target.estimatedCostCNY += source.estimatedCostCNY;
  target.usageEstimatedCalls += source.usageEstimatedCalls;
  target.overrun = target.overrun || source.overrun;
}

/** 重算派生字段（合并后必须调用一次）。 */
function finalize(stats: UsageStats): UsageStats {
  const calls = stats.llmCalls + stats.toolCalls;
  stats.avgLatencyMs = calls > 0 ? Math.round(stats.totalLatencyMs / calls) : 0;
  stats.cacheHitRate = hitRateOf(stats.inputTokens, stats.cacheRead);
  return stats;
}

/** 单段对话：把会话各 turn 的 taskId 去重后跨 turn 累加。 */
export function sessionUsage(rootDir: string, sessionId: string): UsageStats {
  const stats = emptyStats();
  const seen = new Set<string>();
  for (const turn of readSessionTurns(rootDir, sessionId)) {
    if (seen.has(turn.taskId)) continue; // 同一 taskId 可能重复出现在多轮（复跑/续跑）
    seen.add(turn.taskId);
    const perTask = taskUsage(rootDir, turn.taskId);
    if (perTask === null) continue; // 任务产物被删/未落盘：跳过但保留其余轮次
    mergeInto(stats, perTask);
    stats.taskIds.push(turn.taskId);
  }
  return finalize(stats);
}

/**
 * 未结算轮次脚注（M7-5）：`pending` / `summary_unavailable` 是可重试的可见状态。
 * 没有未结算轮次时返回空串（不输出空提示）。
 */
export function renderSessionPendings(pendings: readonly SessionTurnPending[]): string {
  if (pendings.length === 0) return '';
  const statuses = pendings.map((pending) => pending.status);
  const first = statuses[0]!;
  const detail = statuses.every((status) => status === first)
    ? first
    : [...new Set(statuses)]
        .map((status) => `${status} ${statuses.filter((item) => item === status).length}`)
        .join(' / ');
  return `待补摘要：${pendings.length} 轮（${detail}）`;
}

/** 全局：所有有 state.json 的任务之和，以及按成本排序的 Top N。 */
export function globalUsage(rootDir: string): { stats: UsageStats; topTasks: TaskCost[] } {
  const stats = emptyStats();
  const costs: TaskCost[] = [];
  for (const task of listTasks(rootDir)) {
    const perTask = taskUsage(rootDir, task.taskId);
    if (perTask === null) continue;
    mergeInto(stats, perTask);
    stats.taskIds.push(task.taskId);
    costs.push({ taskId: task.taskId, costCNY: perTask.costCNY, totalTokens: perTask.totalTokens });
  }
  costs.sort((left, right) => right.costCNY - left.costCNY);
  return { stats: finalize(stats), topTasks: costs.slice(0, TOP_N) };
}

// ---------- 输出 ----------

/** 中日韩字符占两列宽度：对齐表格要按显示宽度算，不能用 String.length。 */
function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    width += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(char)
      ? 2
      : 1;
  }
  return width;
}

function padCell(text: string, width: number): string {
  return text + ' '.repeat(Math.max(0, width - displayWidth(text)));
}

/** 两列表格（指标 / 数值）。 */
function twoColumnTable(rows: readonly [string, string][]): string {
  const keyWidth = Math.max(...rows.map(([key]) => displayWidth(key)));
  const valueWidth = Math.max(...rows.map(([, value]) => displayWidth(value)));
  const sep = `+-${'-'.repeat(keyWidth)}-+-${'-'.repeat(valueWidth)}-+`;
  const out = [sep];
  for (const [key, value] of rows) {
    out.push(`| ${padCell(key, keyWidth)} | ${padCell(value, valueWidth)} |`);
  }
  out.push(sep);
  return out.join('\n');
}

function formatInt(value: number): string {
  return value.toLocaleString('zh-CN');
}

function formatCny(value: number): string {
  return `¥${value.toFixed(4)}`;
}

function formatMs(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}s` : `${value}ms`;
}

/**
 * 命中率展示：演示模式（tokens 全 0）→ 「演示模式无用量」；
 * 有 token 但分母为 0 → 「无数据」；否则百分比。
 */
function formatHitRate(stats: UsageStats): string {
  if (stats.totalTokens === 0) return '演示模式无用量';
  if (stats.cacheHitRate === null) return '无数据（输入 token 与 cacheRead 均为 0）';
  return `${(stats.cacheHitRate * 100).toFixed(2)}%（cacheRead ${formatInt(stats.cacheRead)} / 提示 ${formatInt(stats.inputTokens + stats.cacheRead)}）`;
}

const HIT_RATE_FOOTNOTE =
  '脚注：缓存命中率 = cacheRead / (inputTokens + cacheRead)，分母即 prompt tokens；' +
  '输入 token 缺失或全为 0 时显示「无数据」，不写 0%。';

export function renderStats(title: string, stats: UsageStats): string {
  const rows: [string, string][] = [
    ['LLM 调用数', formatInt(stats.llmCalls)],
    ['tool 调用数', formatInt(stats.toolCalls)],
    ['输入 tokens', formatInt(stats.inputTokens)],
    ['输出 tokens', formatInt(stats.outputTokens)],
    ['合计 tokens', formatInt(stats.totalTokens)],
    ['预算占用 tokens', formatInt(stats.budgetTokens)],
    ['成本', formatCny(stats.costCNY)],
    ['估算成本（未确认）', formatCny(stats.estimatedCostCNY)],
    ['估算调用数', formatInt(stats.usageEstimatedCalls)],
    ['平均延迟 / 总延迟', `${formatMs(stats.avgLatencyMs)} / ${formatMs(stats.totalLatencyMs)}`],
    ['cacheRead', formatInt(stats.cacheRead)],
    ['缓存命中率', formatHitRate(stats)],
  ];
  if (stats.overrun) rows.push(['预算超额（overrun）', '是']);
  if (stats.skippedLines > 0) rows.push(['账本坏行（已跳过）', formatInt(stats.skippedLines)]);
  return [title, twoColumnTable(rows)].join('\n');
}

function renderTopTasks(topTasks: readonly TaskCost[]): string {
  if (topTasks.length === 0) return 'Top 成本任务：无';
  const header: [string, string, string] = ['任务', '合计 tokens', '成本'];
  const body = topTasks.map((task): [string, string, string] => [
    task.taskId,
    formatInt(task.totalTokens),
    formatCny(task.costCNY),
  ]);
  const columns = [header, ...body];
  const widths = [0, 1, 2].map((index) => Math.max(...columns.map((row) => displayWidth(row[index] ?? ''))));
  const line = (row: readonly string[]): string =>
    `| ${row.map((cell, index) => padCell(cell, widths[index] ?? 0)).join(' | ')} |`;
  const sep = `+-${widths.map((width) => '-'.repeat(width)).join('-+-')}-+`;
  return ['Top 成本任务', sep, line(header), sep, ...body.map(line), sep].join('\n');
}

// ---------- CLI ----------

function readArg(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index === -1 ? undefined : argv[index + 1];
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && path.resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectRun()) {
  const rootDir = path.resolve(process.cwd(), 'tasks');
  const argv = process.argv.slice(2);
  const taskId = readArg(argv, '--task');
  const sessionId = readArg(argv, '--session');

  if (taskId !== undefined && sessionId !== undefined) {
    process.stderr.write('--task 与 --session 不能同时使用\n');
    process.exitCode = 1;
  } else if (taskId !== undefined) {
    const stats = taskUsage(rootDir, taskId);
    if (stats === null) {
      process.stderr.write(`任务不存在：${taskId}\n`);
      process.exitCode = 1;
    } else {
      process.stdout.write(`${renderStats(`单次问答：${taskId}`, stats)}\n\n${HIT_RATE_FOOTNOTE}\n`);
    }
  } else if (sessionId !== undefined) {
    try {
      const stats = sessionUsage(rootDir, sessionId);
      const pendings = readSessionPendings(rootDir, sessionId);
      const title =
        stats.taskIds.length === 0
          ? `单段对话：${sessionId}（无记录）`
          : `单段对话：${sessionId}（${stats.taskIds.length} 轮任务）`;
      const blocks = [renderStats(title, stats), HIT_RATE_FOOTNOTE];
      const pendingLine = renderSessionPendings(pendings);
      if (pendingLine.length > 0) blocks.push(pendingLine);
      process.stdout.write(`${blocks.join('\n\n')}\n`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`读取会话用量失败（${sessionId}）：${message}\n`);
      process.exitCode = 1;
    }
  } else {
    const { stats, topTasks } = globalUsage(rootDir);
    process.stdout.write(
      `${renderStats(`全局（${stats.taskIds.length} 个任务）`, stats)}\n\n` +
        `${renderTopTasks(topTasks)}\n\n${HIT_RATE_FOOTNOTE}\n`,
    );
  }
}
