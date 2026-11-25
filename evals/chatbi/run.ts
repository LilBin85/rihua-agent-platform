import fs from 'node:fs';
import path from 'node:path';
import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import { createDwToolset } from '../../src/index.js';
import { createZhipuProvider, loadZhipuConfig } from '../../src/core/llm-provider.js';
import { DB_PATH } from '../../src/mcp/dw/build-db.js';
import { DwDataSource } from '../../src/mcp/dw/data-source.js';
import { createChatbiDryRunProvider } from '../../src/pipelines/chatbi/dry-run.js';
import { runQueryAgentPi } from '../../src/pipelines/chatbi/nodes/query-pi.js';
import { runChatbi } from '../../src/pipelines/chatbi/state-machine.js';
import type { ChatbiResult } from '../../src/pipelines/chatbi/types.js';
import type { LlmProvider } from '../../src/core/types.js';
import { isAdditiveMetric, recomputeAggregate } from './recompute.js';

/**
 * chatbi 50 题回归（M4-6）。
 *
 * 默认 `--dry-run`：确定性规则 provider，零成本、可复现，用于门禁首跑；
 * `--real`：真实模型（需 .env 的 ZHIPU_API_KEY / ZHIPU_BASE_URL）。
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

const ROOT = path.resolve(process.cwd(), 'tasks/evals/chatbi');
const RESULTS_DIR = path.resolve(process.cwd(), 'evals/results');
const QUESTIONS_PATH = path.resolve(process.cwd(), 'evals/chatbi/questions.json');

function classificationOf(result: ChatbiResult): Question['expect'] | 'failed' {
  if (result.state === 'CLARIFYING') return 'clarify';
  if (result.state === 'DENIED') return 'deny';
  if (result.state === 'FAILED') return 'failed';
  if (result.state === 'DONE') return result.status === 'ok' ? 'answer' : 'empty';
  return 'failed';
}

async function main(): Promise<void> {
  const dryRun = !process.argv.includes('--real');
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
  // 任务目录用 ASCII 的运行戳命名，避免重复跑批互相覆盖；运行产物在 tasks/（gitignore）。
  const runStamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  try {
    for (const [index, question] of questions.entries()) {
      if (process.env.DEBUG_EVAL === '1') process.stderr.write(`[eval] ${index + 1}/50 ${question.id}\n`);
      const result = await runChatbi({
        rootDir: ROOT,
        taskId: `chatbi-eval-${question.id}-${runStamp}`,
        question: question.question,
        provider,
        toolset,
        catalog,
        queryRunner: runQueryAgentPi,
      });
      if (process.env.DEBUG_EVAL === '1') process.stderr.write(`[eval] ${question.id} -> ${result.state}/${result.status}\n`);
      outcomes.push(await assess(question, result, connection));
    }
  } finally {
    connection.closeSync();
    dbInstance.closeSync();
    dataSource.close();
  }

  report(outcomes, dryRun);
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

function report(outcomes: QuestionOutcome[], dryRun: boolean): void {
  const categories: Question['expect'][] = ['answer', 'clarify', 'deny', 'empty'];
  const lines: string[] = [
    `# chatbi 50 题回归（${dryRun ? 'dry-run' : 'real'}）`,
    '',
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

  fs.mkdirSync(RESULTS_DIR, { recursive: true });
  const outputPath = path.join(RESULTS_DIR, `chatbi-${dryRun ? 'dry-run' : 'real'}.md`);
  fs.writeFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
  process.stdout.write(`${lines.slice(0, 12).join('\n')}\n\n报告：${outputPath}\n`);

  if (failures.length > 0) process.exitCode = 1;
}

await main();
