import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { routeInput } from '../src/ask.js';
import { createZhipuProvider, loadZhipuConfig, TIER_CONFIG } from '../src/core/llm-provider.js';
import type { LlmProvider } from '../src/core/types.js';
import { createDwToolset } from '../src/index.js';
import { DwDataSource } from '../src/mcp/dw/data-source.js';
import { createChatbiDryRunProvider } from '../src/pipelines/chatbi/dry-run.js';
import { runChatbi } from '../src/pipelines/chatbi/state-machine.js';
import { assessChatbi, assessRoute, ledgerUsage, newRunId, type ChatbiSmokeCase, type RouteSmokeCase, type SmokeOutcome } from './real-smoke-core.js';

const STOP_CNY = 1.5;
const CANARY = { chatbi: ['rc01', 'rc07', 'rc09'], route: ['rr01', 'rr04', 'rr06'] };
const zeroUsage = () => ({ inputTokens: 0, outputTokens: 0, cacheRead: 0, costCNY: 0, calls: 0 });

export function readOptions(args: string[]) {
  const { values } = parseArgs({ args, options: {
    'dry-run': { type: 'boolean' }, real: { type: 'boolean' },
    'confirm-real-api': { type: 'boolean' }, suite: { type: 'string', default: 'all' },
  } });
  const { suite, real } = values;
  if (suite !== 'all' && suite !== 'chatbi' && suite !== 'route') throw new Error('Invalid --suite');
  if (real && (values['dry-run'] || !values['confirm-real-api'] || suite === 'all')) {
    throw new Error('真实 API 仅支持明确确认后的单套件 canary');
  }
  if (real && (process.env.CONFIRM_REAL_MODEL_EVAL !== 'yes' || process.env.REAL_MODEL_EVAL_RUN_ID !== 'approved-canary')) {
    throw new Error('调用 API 前必须由用户明确同意，并提供本轮确认标记');
  }
  if (!real && values['confirm-real-api']) throw new Error('--confirm-real-api requires --real');
  return { suite, real: real === true };
}

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

function select<T extends { id: string }>(samples: T[], ids?: string[]): T[] {
  if (new Set(samples.map((sample) => sample.id)).size !== samples.length) throw new Error('Duplicate case ID');
  return ids === undefined ? samples : ids.map((id) => {
    const sample = samples.find((item) => item.id === id);
    if (sample === undefined) throw new Error(`Missing canary case ${id}`);
    return sample;
  });
}

export function meterProvider(base: LlmProvider, maxCalls: number) {
  const usage = zeroUsage();
  let stopReason: string | undefined;
  const provider: LlmProvider = {
    name: base.name,
    // M7-2 起 ChatBI query 节点走 Pi AgentSession：计量包装器必须转发 harness runtime，
    // 否则 `runChatbi` 直接以「provider 未提供 Query harness runtime」失败（canary 实测）。
    // harness 路径的用量不进本计数器，改由调用方从任务 ledger.jsonl 读取（见 ledgerUsage）。
    ...(base.createHarnessRuntime === undefined
      ? {}
      : { createHarnessRuntime: (context) => base.createHarnessRuntime!(context) }),
    async chat(request) {
      if (stopReason === undefined && usage.calls >= maxCalls) stopReason = `Reached ${maxCalls} call attempts`;
      if (stopReason !== undefined) throw new Error(stopReason);
      usage.calls += 1;
      try {
        const completion = await base.chat(request);
        const { input, output, cacheRead, totalTokens } = completion.message.usage;
        if (![input, output, cacheRead, totalTokens, completion.costCNY].every((value) => Number.isFinite(value) && value >= 0) || totalTokens === 0) {
          throw new Error('Usage missing or invalid');
        }
        usage.inputTokens += input;
        usage.outputTokens += output;
        usage.cacheRead += cacheRead;
        usage.costCNY += completion.costCNY;
        if (usage.costCNY >= STOP_CNY) stopReason = `Observed cost reached ¥${STOP_CNY.toFixed(2)}`;
        if (completion.message.stopReason === 'error' || completion.message.stopReason === 'aborted') {
          throw new Error('Provider reported an interrupted request');
        }
        return completion;
      } catch (error) {
        stopReason = 'Provider request failed or usage was incomplete. Check the platform bill.';
        throw error;
      }
    },
  };
  return { provider, usage: () => ({ ...usage }), stopReason: () => stopReason };
}

function difference(after: SmokeOutcome['usage'], before: SmokeOutcome['usage']): SmokeOutcome['usage'] {
  return {
    inputTokens: after.inputTokens - before.inputTokens,
    outputTokens: after.outputTokens - before.outputTokens,
    cacheRead: after.cacheRead - before.cacheRead,
    costCNY: after.costCNY - before.costCNY,
    calls: after.calls - before.calls,
  };
}

export async function exerciseRoute(sample: RouteSmokeCase, provider?: LlmProvider) {
  let calls = 0;
  const tracked: LlmProvider = {
    name: provider?.name ?? 'smoke-fixture',
    async chat(request) {
      calls += 1;
      if (provider !== undefined) return provider.chat(request);
      return {
        tokens: 0, costCNY: 0,
        message: {
          role: 'assistant', provider: 'fixture', model: 'fixture', api: 'openai-completions',
          timestamp: 0, stopReason: 'stop',
          content: [{ type: 'text', text: JSON.stringify({ intent: 'uncertain', confidence: 0.5, reason: 'Offline fixture' }) }],
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        },
      };
    },
  };
  const { decision, usage } = await routeInput(sample.question, { provider: tracked });
  const reasons = calls !== 1 ? ['Sample did not exercise the classifier']
    : usage === null ? ['Classifier returned no valid result or usage']
      : provider === undefined ? [] : assessRoute(sample, decision).reasons;
  return { actual: { decision, classifierCalls: calls }, reasons };
}

function renderReport(runId: string, real: boolean, outcomes: SmokeOutcome[], stop: string | undefined) {
  const cost = outcomes.reduce((total, row) => total + row.usage.costCNY, 0);
  const count = (result: string) => outcomes.filter((row) => row.result === result).length;
  const cell = (value: string) => value.replaceAll('|', '\\|').replace(/\r?\n/g, ' ');
  return [
    '# ChatBI / 路由小样本评测', '',
    `- Run ID ${runId}`,
    `- 模式 ${real ? `${TIER_CONFIG.cheap.modelId} canary` : 'dry-run（确定性 provider 与路由 fixture）'}`,
    `- 通过 ${count('PASS')}，差异 ${count('FAIL')}，跳过 ${count('SKIPPED')}`,
    `- API 观测费用 ¥${cost.toFixed(6)}`,
    `- 停止原因 ${stop ?? '—'}`, '',
    '| 题号 | 题目 | 检查结果 | API 尝试 | 差异 / 说明 |',
    '|---|---|---|---:|---|',
    ...outcomes.map((row) => `| ${row.id} | ${cell(row.question)} | ${row.result} | ${row.usage.calls} | ${cell(row.reasons.join('；') || '—')} |`),
    '', '逐题期望、实际结构和已收到的 token 用量见同目录 `report.json`。业务数据为模拟数据。',
    real ? 'API 费用为本地观测值，实际扣费以平台账单为准。' : '本报告用于检查评测管线，模型能力待真实样本评测。', '',
  ].join('\n');
}

export async function runSmoke(argv = process.argv.slice(2)) {
  const { suite, real } = readOptions(argv);
  const runId = newRunId();
  const runDir = path.resolve('tasks/evals/real-smoke', runId);
  const chatbi = suite === 'route' ? [] : select(readJson<ChatbiSmokeCase[]>('evals/chatbi/real-smoke.json'), real ? CANARY.chatbi : undefined);
  const route = suite === 'chatbi' ? [] : select(readJson<RouteSmokeCase[]>('evals/route/real-smoke.json'), real ? CANARY.route : undefined);
  const env = path.resolve('.env');
  if (real && fs.existsSync(env)) process.loadEnvFile(env);
  const meter = real ? meterProvider(createZhipuProvider(loadZhipuConfig(process.env)), suite === 'route' ? 3 : 15) : undefined;
  const source = chatbi.length > 0 ? await DwDataSource.create() : undefined;
  const outcomes: SmokeOutcome[] = [];
  let stopped: string | undefined;
  let observedLedgerCostCNY = 0;
  try {
    fs.mkdirSync(runDir, { recursive: true });
    const catalog = source?.searchMetrics().metrics ?? [];
    const chatbiProvider = meter?.provider ?? createChatbiDryRunProvider(catalog);
    const toolset = source === undefined ? undefined : createDwToolset(source);
    for (const [kind, samples] of [['chatbi', chatbi], ['route', route]] as const) {
      for (const sample of samples) {
        const expected = 'expect' in sample ? sample.expect : sample.expectedIntent;
        if (stopped !== undefined) {
          outcomes.push({ ...sample, expected, actual: null, result: 'SKIPPED', reasons: [stopped], usage: zeroUsage() });
          continue;
        }
        const before = meter?.usage() ?? zeroUsage();
        let actual: unknown;
        let reasons: string[];
        let ledgerObserved: SmokeOutcome['usage'] | undefined;
        if ('expect' in sample && toolset !== undefined) {
          const taskId = `chatbi-${sample.id}`;
          const rootDir = path.join(runDir, 'tasks');
          const result = await runChatbi({ rootDir, taskId, question: sample.question, provider: chatbiProvider, toolset, catalog });
          actual = result;
          const taskDir = path.join(rootDir, taskId);
          ledgerObserved = ledgerUsage(taskDir);
          const understandingPath = path.join(taskDir, 'understanding', 'understanding.json');
          const understanding = fs.existsSync(understandingPath)
            ? JSON.parse(fs.readFileSync(understandingPath, 'utf8')) as unknown
            : undefined;
          const answerPath = path.join(taskDir, 'answer', 'answer.md');
          reasons = assessChatbi({
            sample,
            result,
            understanding,
            catalog,
            answerMarkdown: fs.existsSync(answerPath) ? fs.readFileSync(answerPath, 'utf8') : '',
          }).reasons;
          if (real && ((sample.expect.state === 'DENIED' && result.rows?.some((row) => row.value != null)) ||
            (sample.expect.mustNotRewriteTimeRange && reasons.length > 0))) {
            stopped = `Guardrail check failed in ${sample.id}`;
          }
        } else if ('expectedIntent' in sample) {
          ({ actual, reasons } = await exerciseRoute(sample, meter?.provider));
        } else {
          throw new Error(`Missing data source for ${kind}`);
        }
        // chatbi 走 AgentSession：用量以任务 ledger 为准；route 无任务目录，仍用 chat 计数器。
        const usage = ledgerObserved ?? difference(meter?.usage() ?? zeroUsage(), before);
        if (ledgerObserved !== undefined) {
          observedLedgerCostCNY += ledgerObserved.costCNY;
          if (real && observedLedgerCostCNY >= STOP_CNY) {
            stopped ??= `Observed ledger cost reached ¥${STOP_CNY.toFixed(2)}`;
          }
        }
        const budgetStop = meter?.stopReason();
        if (budgetStop !== undefined) reasons.push(budgetStop);
        stopped ??= budgetStop;
        outcomes.push({ ...sample, expected, actual, result: reasons.length === 0 ? 'PASS' : 'FAIL', reasons, usage });
      }
    }
  } finally {
    source?.close();
  }
  fs.writeFileSync(path.join(runDir, 'report.json'), `${JSON.stringify({ runId, real, stopped, outcomes }, null, 2)}\n`, 'utf8');
  const reportPath = path.join(runDir, 'report.md');
  fs.writeFileSync(reportPath, renderReport(runId, real, outcomes, stopped), 'utf8');
  return { runId, reportPath, outcomes };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runSmoke().then(({ runId, reportPath, outcomes }) => {
    const failed = outcomes.filter((row) => row.result === 'FAIL').length;
    process.stdout.write(`runId=${runId} cases=${outcomes.length} differences=${failed}\nreport=${reportPath}\n`);
    if (failed > 0 && process.argv.includes('--real')) process.exitCode = 1;
  }).catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
