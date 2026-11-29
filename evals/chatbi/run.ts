import fs from 'node:fs';
import path from 'node:path';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import { createDwToolset } from '../../src/index.js';
import { createZhipuProvider, loadZhipuConfig } from '../../src/core/llm-provider.js';
import { DB_PATH } from '../../src/mcp/dw/build-db.js';
import { DwDataSource } from '../../src/mcp/dw/data-source.js';
import { createChatbiDryRunProvider } from '../../src/pipelines/chatbi/dry-run.js';
import { runChatbi } from '../../src/pipelines/chatbi/state-machine.js';
import type { ChatbiResult } from '../../src/pipelines/chatbi/types.js';
import type { LlmProvider } from '../../src/core/types.js';
import { isAdditiveMetric, recomputeAggregate } from './recompute.js';
import { assertEvalTargetsAvailable, resolveEvalIsolation } from '../isolation.js';
import { isTransientFailureText, runEvalAttempts } from '../runners/retry.js';

/**
 * chatbi 50 题回归（M4-6）。
 *
 * 默认 `--dry-run`：确定性规则 provider，零成本、可复现，用于门禁首跑；
 * `--real`：真实模型（需 .env 的 ZHIPU_API_KEY / ZHIPU_BASE_URL）。
 * 须设置 EVAL_RUN_ID 或 --run-id <id> 隔离运行目录与报告输出。
 * 数值题用独立手写 SQL 复算（不复用编译器），R-TST-05。
 */

interface Question {
  id: string;
  question: string;
  expect: 'answer' | 'clarify' | 'deny' | 'empty';
  metric?: string;
}

interface QuestionOutcome {
  question: Question;
  result: ChatbiResult;
  pass: boolean;
  reasons: string[];
}

const QUESTIONS_PATH = path.resolve(process.cwd(), 'evals/chatbi/questions.json');

function classificationOf(result: ChatbiResult): Question['expect'] | 'failed' {
  if (result.state === 'CLARIFYING') return 'clarify';
  if (result.state === 'DENIED') return 'deny';
  if (result.state === 'FAILED') return 'failed';
  if (result.state === 'DONE') return result.status === 'ok' ? 'answer' : 'empty';
  return 'failed';
}

async function main(): Promise<void> {
  const isolation = resolveEvalIsolation({ defaultDryRun: true });
  const dryRun = isolation.mode === 'dry-run';
  const rootDir = path.join(isolation.tasksRoot, 'chatbi');
  const outputPath = path.join(isolation.resultsDir, `chatbi-${isolation.mode}.md`);

  assertEvalTargetsAvailable(isolation, {
    taskDirs: [rootDir],
    reportFiles: [outputPath],
  });

  if (!fs.existsSync(DB_PATH)) {
    process.stderr.write(`缺少 ${DB_PATH}：请先运行 pnpm dw:build\n`);
    process.exitCode = 1;
    return;
  }

  const questions = JSON.parse(fs.readFileSync(QUESTIONS_PATH, 'utf8')) as Question[];
  if (questions.length !== 50) throw new Error(`题集应为 50 题，实际 ${questions.length}`);

  const dataSource = await DwDataSource.create();
  const catalog = dataSource.searchMetrics().metrics;
  const toolset = createDwToolset(dataSource);
  const provider = dryRun
    ? createChatbiDryRunProvider(catalog)
    : createRealProvider();
  const dbInstance = await DuckDBInstance.create(DB_PATH, { access_mode: 'READ_ONLY' });
  const connection = await dbInstance.connect();

  const outcomes: QuestionOutcome[] = [];
  const retryNotes: string[] = [];
  try {
    fs.mkdirSync(rootDir, { recursive: true });
    for (const [index, question] of questions.entries()) {
      if (process.env.DEBUG_EVAL === '1') process.stderr.write(`[eval] ${index + 1}/50 ${question.id}\n`);
      const taskId = `chatbi-eval-${question.id}`;
      const { value: result } = await runEvalAttempts(
        `chatbi ${question.id}`,
        (attempt) =>
          runChatbi({
            rootDir,
            taskId: attempt === 1 ? taskId : `${taskId}-r${attempt}`,
            question: question.question,
            provider,
            toolset,
            catalog,
          }),
        (outcome) => outcome.state === 'FAILED' && isTransientFailureText((outcome.gaps ?? []).join(' ')),
        {
          attempts: dryRun ? 1 : 2,
          onRetry: (info) =>
            retryNotes.push(`${info.label}第 ${info.attempt} 次尝试失败（${info.reason}），开始重试`),
        },
      );
      if (process.env.DEBUG_EVAL === '1') process.stderr.write(`[eval] ${question.id} -> ${result.state}/${result.status}\n`);
      outcomes.push(await assess(question, result, connection));
    }
  } finally {
    connection.closeSync();
    dbInstance.closeSync();
    dataSource.close();
  }

  report(outcomes, dryRun, outputPath, isolation.runId, retryNotes);
}

function createRealProvider(): LlmProvider {
  const envPath = path.resolve(process.cwd(), '.env');
  if (fs.existsSync(envPath)) process.loadEnvFile(envPath);
  return createZhipuProvider(loadZhipuConfig(process.env));
}

async function assess(
  question: Question,
  result: ChatbiResult,
  connection: DuckDBConnection,
): Promise<QuestionOutcome> {
  const reasons: string[] = [];
  const actual = classificationOf(result);
  if (actual !== question.expect) {
    reasons.push(`分类不符：期望 ${question.expect}，实际 ${actual}（state=${result.state}, status=${result.status}）`);
  }
  if (question.metric !== undefined && result.metric !== question.metric) {
    reasons.push(`指标不符：期望 ${question.metric}，实际 ${result.metric ?? '无'}`);
  }
  if (actual === 'answer' && result.metric !== undefined && isAdditiveMetric(result.metric)) {
    const evidence = result.evidence as unknown as Parameters<typeof recomputeAggregate>[1]['evidence'];
    const recomputed = await recomputeAggregate(connection, {
      rows: result.rows ?? [],
      rowCount: result.rows?.length ?? 0,
      evidence,
    });
    const answered = (result.rows ?? []).reduce((sum, row) => sum + Number(row.value ?? 0), 0);
    if (recomputed !== null && Math.abs(recomputed - answered) > 0.01) {
      reasons.push(`数字不符：答案合计 ${answered}，独立复算 ${recomputed}`);
    }
  }
  return { question, result, pass: reasons.length === 0, reasons };
}

function report(
  outcomes: QuestionOutcome[],
  dryRun: boolean,
  outputPath: string,
  runId: string,
  retryNotes: readonly string[],
): void {
  const categories: Question['expect'][] = ['answer', 'clarify', 'deny', 'empty'];
  const lines: string[] = [
    `# chatbi 50 题回归（${dryRun ? 'dry-run' : 'real'}，runId=${runId}）`,
    '',
    `- 运行标识：${runId}`,
    `- 运行时间：${new Date().toISOString()}`,
    `- 模式：${dryRun ? 'dry-run（确定性规则 provider，零成本）' : 'real（真实模型）'}`,
    `- 题集：evals/chatbi/questions.json（50 题）`,
    '',
    '## 分类通过率',
    '',
    '| 分类 | 题数 | 通过 | 通过率 |',
    '|---|---|---|---|',
  ];
  for (const category of categories) {
    const subset = outcomes.filter((outcome) => outcome.question.expect === category);
    const passed = subset.filter((outcome) => outcome.pass).length;
    lines.push(`| ${category} | ${subset.length} | ${passed} | ${((passed / subset.length) * 100).toFixed(0)}% |`);
  }
  const totalPassed = outcomes.filter((outcome) => outcome.pass).length;
  lines.push(`| 合计 | ${outcomes.length} | ${totalPassed} | ${((totalPassed / outcomes.length) * 100).toFixed(0)}% |`);

  if (retryNotes.length > 0) {
    lines.push('', '## 重试记录', '', ...retryNotes.map((note) => `- ${note}`));
  }

  const failures = outcomes.filter((outcome) => !outcome.pass);
  if (failures.length > 0) {
    lines.push('', '## 失败明细', '', '| 题号 | 问题 | 期望 | 实际 | 原因 |', '|---|---|---|---|---|');
    for (const failure of failures) {
      lines.push(
        `| ${failure.question.id} | ${failure.question.question} | ${failure.question.expect} | ${failure.result.state}/${failure.result.status} | ${failure.reasons.join('；')} |`,
      );
    }
  }
  lines.push('', '## 逐题结果', '', '| 题号 | 期望 | 实际 | 指标 | 结果 |', '|---|---|---|---|---|');
  for (const outcome of outcomes) {
    lines.push(
      `| ${outcome.question.id} | ${outcome.question.expect} | ${outcome.result.state}/${outcome.result.status} | ${outcome.result.metric ?? '—'} | ${outcome.pass ? 'PASS' : 'FAIL'} |`,
    );
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
  process.stdout.write(`${lines.slice(0, 12).join('\n')}\n\n报告：${outputPath}\n`);

  if (failures.length > 0) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  if (error instanceof Error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  } else {
    throw error;
  }
}
