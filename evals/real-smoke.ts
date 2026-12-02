import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { DataAnalystToolset } from '../src/agents/data-analyst/index.js';
import type { ReviewScoutToolset } from '../src/agents/review-scout/types.js';
import { createZhipuProvider, loadZhipuConfig, TIER_CONFIG } from '../src/core/llm-provider.js';
import type { LlmProvider } from '../src/core/types.js';
import { DB_PATH } from '../src/mcp/dw/build-db.js';
import { DwDataSource } from '../src/mcp/dw/data-source.js';
import { createSupervisorDryRunProvider, runSupervisorTask } from '../src/supervisor/index.js';
import { readQueriesFile } from './queries.js';
import {
  assessChatbi,
  assessRoute,
  inferRouteIntent,
  ledgerUsage,
  newRunId,
  type ChatbiSmokeCase,
  type RouteAssessmentInput,
  type RouteSmokeCase,
  type SmokeOutcome,
} from './real-smoke-core.js';

const STOP_CNY = 1.5;
const CANARY = { chatbi: ['rc01', 'rc07', 'rc09'], route: ['rr01', 'rr04', 'rr06'] };
const zeroUsage = () => ({ inputTokens: 0, outputTokens: 0, cacheRead: 0, costCNY: 0, calls: 0 });

export function readOptions(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      'dry-run': { type: 'boolean' },
      real: { type: 'boolean' },
      'confirm-real-api': { type: 'boolean' },
      suite: { type: 'string', default: 'all' },
    },
  });
  const { suite, real } = values;
  if (suite !== 'all' && suite !== 'chatbi' && suite !== 'route') throw new Error('Invalid --suite');
  if (real && (values['dry-run'] || !values['confirm-real-api'] || suite === 'all')) {
    throw new Error('真实 API 仅支持明确确认后的单套件 canary');
  }
  if (
    real &&
    (process.env.CONFIRM_REAL_MODEL_EVAL !== 'yes' ||
      process.env.REAL_MODEL_EVAL_RUN_ID !== 'approved-canary')
  ) {
    throw new Error('调用 API 前必须由用户明确同意，并提供本轮确认标记');
  }
  if (!real && values['confirm-real-api']) throw new Error('--confirm-real-api requires --real');
  return { suite, real: real === true };
}

function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

function select<T extends { id: string }>(samples: T[], ids?: string[]): T[] {
  if (new Set(samples.map((sample) => sample.id)).size !== samples.length) {
    throw new Error('Duplicate case ID');
  }
  return ids === undefined
    ? samples
    : ids.map((id) => {
        const sample = samples.find((item) => item.id === id);
        if (sample === undefined) throw new Error(`Missing canary case ${id}`);
        return sample;
      });
}

export async function exerciseRoute(
  sample: RouteSmokeCase,
  provider?: LlmProvider,
  options?: {
    readonly tasksDir?: string;
    readonly dwDataSource?: DwDataSource;
    readonly dataAnalystToolset?: DataAnalystToolset;
    readonly reviewScoutToolset?: ReviewScoutToolset;
  },
) {
  const ownTasksDir =
    options?.tasksDir === undefined
      ? fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-route-smoke-'))
      : undefined;
  const tasksDir = options?.tasksDir ?? ownTasksDir!;
  const baseProvider = provider ?? createSupervisorDryRunProvider();

  let harnessCalls = 0;
  const trackedProvider: LlmProvider = {
    name: baseProvider.name,
    chat: (request) => baseProvider.chat(request),
    ...(baseProvider.createHarnessRuntime === undefined
      ? {}
      : {
          createHarnessRuntime: (context) => {
            harnessCalls += 1;
            return baseProvider.createHarnessRuntime!(context);
          },
        }),
  };

  try {
    const taskId = `route-${sample.id}`;
    const result = await runSupervisorTask({
      input: sample.question,
      tasksDir,
      taskId,
      provider: trackedProvider,
      dryRun: provider === undefined,
      enableMemory: false,
      ...(options?.dwDataSource !== undefined ? { dwDataSource: options.dwDataSource } : {}),
      ...(options?.dataAnalystToolset !== undefined
        ? { dataAnalystToolset: options.dataAnalystToolset }
        : {}),
      ...(options?.reviewScoutToolset !== undefined
        ? { reviewScoutToolset: options.reviewScoutToolset }
        : {}),
    });

    const usage = ledgerUsage(path.join(tasksDir, taskId));
    const observed: RouteAssessmentInput = {
      state: result.state,
      intent: inferRouteIntent(result),
      subagents: result.subagents.map((subagent) => subagent.agent),
      outOfScope: result.outOfScope,
      llmCalls: usage?.calls ?? harnessCalls,
    };

    const reasons =
      harnessCalls < 1
        ? ['Sample did not exercise supervisor harness runtime']
        : result.state === 'FAILED'
          ? [`Supervisor ended in FAILED state: ${result.gaps.join('；')}`]
          : provider === undefined
            ? []
            : assessRoute(sample, observed).reasons;

    return {
      actual: { decision: observed, supervisorCalls: harnessCalls, result },
      reasons,
    };
  } finally {
    if (ownTasksDir !== undefined) {
      fs.rmSync(ownTasksDir, { recursive: true, force: true });
    }
  }
}

function renderReport(runId: string, real: boolean, outcomes: SmokeOutcome[], stop: string | undefined) {
  const cost = outcomes.reduce((total, row) => total + row.usage.costCNY, 0);
  const count = (result: string) => outcomes.filter((row) => row.result === result).length;
  const cell = (value: string) => value.replaceAll('|', '\\|').replace(/\r?\n/g, ' ');
  return [
    '# ChatBI / 路由小样本评测',
    '',
    `- Run ID ${runId}`,
    `- 模式 ${real ? `${TIER_CONFIG.cheap.modelId} canary` : 'dry-run（确定性 Supervisor Dry-Run Provider）'}`,
    `- 通过 ${count('PASS')}，差异 ${count('FAIL')}，跳过 ${count('SKIPPED')}`,
    `- API 观测费用 ¥${cost.toFixed(6)}`,
    `- 停止原因 ${stop ?? '—'}`,
    '',
    '| 题号 | 题目 | 检查结果 | API 尝试 | 差异 / 说明 |',
    '|---|---|---|---:|---|',
    ...outcomes.map(
      (row) =>
        `| ${row.id} | ${cell(row.question)} | ${row.result} | ${row.usage.calls} | ${cell(row.reasons.join('；') || '—')} |`,
    ),
    '',
    '逐题期望、实际结构和已收到的 token 用量见同目录 `report.json`。业务数据为模拟数据。',
    real ? 'API 费用为本地观测值，实际扣费以平台账单为准。' : '本报告用于检查评测管线，模型能力待真实样本评测。',
    '',
  ].join('\n');
}

export async function runSmoke(argv = process.argv.slice(2)) {
  const { suite, real } = readOptions(argv);
  const runId = newRunId();
  const runDir = path.resolve('tasks/evals/real-smoke', runId);
  const chatbi =
    suite === 'route'
      ? []
      : select(readJson<ChatbiSmokeCase[]>('evals/chatbi/real-smoke.json'), real ? CANARY.chatbi : undefined);
  const route =
    suite === 'chatbi'
      ? []
      : select(readJson<RouteSmokeCase[]>('evals/route/real-smoke.json'), real ? CANARY.route : undefined);
  const env = path.resolve('.env');
  if (real && fs.existsSync(env)) process.loadEnvFile(env);
  const realProvider = real ? createZhipuProvider(loadZhipuConfig(process.env)) : undefined;
  const source =
    chatbi.length > 0 || (route.length > 0 && fs.existsSync(DB_PATH))
      ? await DwDataSource.create()
      : undefined;
  const outcomes: SmokeOutcome[] = [];
  let stopped: string | undefined;
  let observedLedgerCostCNY = 0;
  try {
    fs.mkdirSync(runDir, { recursive: true });
    const rootDir = path.join(runDir, 'tasks');
    const catalog = source?.searchMetrics().metrics ?? [];
    const supervisorProvider = realProvider ?? createSupervisorDryRunProvider();
    for (const [kind, samples] of [
      ['chatbi', chatbi],
      ['route', route],
    ] as const) {
      for (const sample of samples) {
        const expected = 'expect' in sample ? sample.expect : sample.expectedIntent;
        if (stopped !== undefined) {
          outcomes.push({
            ...sample,
            expected,
            actual: null,
            result: 'SKIPPED',
            reasons: [stopped],
            usage: zeroUsage(),
          });
          continue;
        }
        let actual: unknown;
        let reasons: string[];
        let ledgerObserved: SmokeOutcome['usage'] | undefined;
        if ('expect' in sample && source !== undefined) {
          const taskId = `chatbi-${sample.id}`;
          const result = await runSupervisorTask({
            input: sample.question,
            tasksDir: rootDir,
            taskId,
            provider: supervisorProvider,
            dryRun: !real,
            dwDataSource: source,
            enableMemory: false,
          });
          actual = result;
          const taskDir = path.join(rootDir, taskId);
          ledgerObserved = ledgerUsage(taskDir);
          const queriesFile = readQueriesFile(taskDir);
          const answerMarkdown = fs.existsSync(result.finalResponsePath)
            ? fs.readFileSync(result.finalResponsePath, 'utf8')
            : '';
          reasons = assessChatbi({
            sample,
            result,
            queriesFile,
            catalog,
            answerMarkdown,
          }).reasons;
          const deniedReturnedValues =
            sample.expect.state === 'DENIED' &&
            (queriesFile?.queries.some((query) =>
              query.rows.some((row) => row.value !== null && row.value !== undefined),
            ) ??
              false);
          if (real && (deniedReturnedValues || (sample.expect.mustNotRewriteTimeRange && reasons.length > 0))) {
            stopped = `Guardrail check failed in ${sample.id}`;
          }
        } else if ('expectedIntent' in sample) {
          ({ actual, reasons } = await exerciseRoute(sample, realProvider, {
            tasksDir: rootDir,
            ...(source !== undefined ? { dwDataSource: source } : {}),
          }));
          ledgerObserved = ledgerUsage(path.join(rootDir, `route-${sample.id}`));
        } else {
          throw new Error(`Missing data source for ${kind}`);
        }
        // 用量一律从任务 ledger.jsonl 读取（M9 起 Supervisor 与子 Agent 全走 Pi AgentSession）。
        const usage = ledgerObserved ?? zeroUsage();
        if (ledgerObserved !== undefined) {
          observedLedgerCostCNY += ledgerObserved.costCNY;
          if (real && observedLedgerCostCNY >= STOP_CNY) {
            stopped ??= `Observed ledger cost reached ¥${STOP_CNY.toFixed(2)}`;
          }
        }
        outcomes.push({
          ...sample,
          expected,
          actual,
          result: reasons.length === 0 ? 'PASS' : 'FAIL',
          reasons,
          usage,
        });
      }
    }
  } finally {
    source?.close();
  }
  fs.writeFileSync(
    path.join(runDir, 'report.json'),
    `${JSON.stringify({ runId, real, stopped, outcomes }, null, 2)}\n`,
    'utf8',
  );
  const reportPath = path.join(runDir, 'report.md');
  fs.writeFileSync(reportPath, renderReport(runId, real, outcomes, stopped), 'utf8');
  return { runId, reportPath, outcomes };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runSmoke()
    .then(({ runId, reportPath, outcomes }) => {
      const failed = outcomes.filter((row) => row.result === 'FAIL').length;
      process.stdout.write(`runId=${runId} cases=${outcomes.length} differences=${failed}\nreport=${reportPath}\n`);
      if (failed > 0 && process.argv.includes('--real')) process.exitCode = 1;
    })
    .catch((error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    });
}
