import fs from 'node:fs';
import path from 'node:path';
import { createDryRunProvider, createZhipuProvider, loadZhipuConfig, ProviderNotConfiguredError } from '../src/pipelines/rihua/models.js';
import { runTierA } from './runners/tier-a.js';
import { runTierB, runTierC } from './runners/workflow-tiers.js';
import { EVAL_CONFIG, readTierArtifact, type TierArtifact } from './runners/harness.js';
import {
  checkFeatureRules,
  checkPrdSections,
  coverageOfInsights,
  matchGolden,
  summarizeLedger,
  type GoldenItem,
} from './score.js';

/**
 * 三档评测入口（架构 §10）：A 单 agent / B 纯 workflow / C 混合。
 * 固定命题 + 固定数据集 + 固定种子（evals/config.json，R-TST-06）。
 * 用法：pnpm eval:compare [--dry-run]
 */

const EVAL_ROOT = path.resolve(process.cwd(), 'evals', 'results');

function loadLocalEnv(): void {
  const envPath = path.resolve(process.cwd(), '.env');
  if (fs.existsSync(envPath)) process.loadEnvFile(envPath);
}

function goldenFile(): { topic: string; items: GoldenItem[] } {
  return JSON.parse(fs.readFileSync(new URL('./golden/golden-insights.json', import.meta.url), 'utf8'));
}

interface TierRow {
  tier: string;
  state: string;
  insights: number;
  coverage: number;
  checklist: string;
  tokens: number;
  costCNY: number;
  llmCalls: number;
  toolCalls: number;
  wallclockMs: number;
  gaps: number;
}

function tierRow(artifact: TierArtifact): TierRow {
  const validSourceIds = new Set(artifact.reviews.map((r) => r.sourceId));
  const coverage = coverageOfInsights(artifact.insights, validSourceIds);
  const checklist = [
    ...(artifact.prdMd === null ? [] : checkPrdSections(artifact.prdMd)),
    ...(artifact.features === null ? [] : checkFeatureRules(artifact.features)),
  ];
  const passed = checklist.filter((c) => c.pass).length;
  const ledger = summarizeLedger(artifact.ledger);
  const failedChecks = checklist.filter((c) => !c.pass).map((c) => c.id);
  return {
    tier: artifact.tier,
    state: artifact.stateName,
    insights: artifact.insights.length,
    coverage: coverage.total === 0 ? 0 : coverage.ratio,
    checklist: `${passed}/${checklist.length}${failedChecks.length > 0 ? `（未过：${failedChecks.join(',')}）` : ''}`,
    tokens: ledger.tokens,
    costCNY: ledger.costCNY,
    llmCalls: ledger.llmCalls,
    toolCalls: ledger.toolCalls,
    wallclockMs: artifact.wallclockMs,
    gaps: (artifact.prdMd === null ? 1 : 0) + (artifact.insights.length === 0 ? 1 : 0),
  };
}

function renderTable(rows: readonly TierRow[]): string {
  const header = '| 档 | 终态 | 洞察 | 引用覆盖率 | checklist | tokens | ¥ | LLM 调用 | tool 调用 | wallclock(ms) | 缺口 |';
  const divider = '|---|---|---|---|---|---|---|---|---|---|---|';
  const body = rows.map((r) =>
    `| ${r.tier} | ${r.state} | ${r.insights} | ${(r.coverage * 100).toFixed(1)}% | ${r.checklist} | ${r.tokens} | ${r.costCNY.toFixed(4)} | ${r.llmCalls} | ${r.toolCalls} | ${r.wallclockMs} | ${r.gaps} |`,
  );
  return [header, divider, ...body].join('\n');
}

function renderGoldenSheet(
  golden: { topic: string; items: GoldenItem[] },
  artifacts: readonly TierArtifact[],
): string {
  const lines = [
    '# Golden 洞察人工评分表（人工只评一轮，1–5 分）',
    '',
    `命题：${golden.topic}`,
    '',
    '「参考命中」= 关键词粗配（代码算，仅供定位），不是评分依据；评分看 golden 洞察是否被产出洞察覆盖及其质量。',
    '',
  ];
  for (const item of golden.items) {
    lines.push(`### ${item.id} ${item.theme}`, '', item.statement, '');
    for (const artifact of artifacts) {
      const hits = matchGolden([item], artifact.insights).get(item.id) ?? [];
      lines.push(`- ${artifact.tier} 档参考命中：${hits.length > 0 ? hits.join('、') : '（无）'} ｜ 人工评分：____`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  const scoreOnly = process.argv.includes('--score-only');
  if (!dryRun) loadLocalEnv();
  const provider = dryRun
    ? createDryRunProvider()
    : createZhipuProvider(loadZhipuConfig(process.env));

  fs.mkdirSync(EVAL_ROOT, { recursive: true });
  const suffix = dryRun ? 'dry-run' : 'real';

  process.stdout.write(`[eval] 三档评测开始（seed=${EVAL_CONFIG.seed}，${suffix}${scoreOnly ? '，仅重新打分' : ''}）\n`);
  if (!scoreOnly) {
    // 三档互不依赖（独立任务目录与记忆 pipeline），并行跑压 wallclock
    const [stateB, stateC] = await Promise.all([runTierB(provider), runTierC(provider)]);
    await runTierA(provider, dryRun);
    process.stdout.write(`[eval] B=${stateB.state} C=${stateC.state}\n`);
  }

  const artifacts = [readTierArtifact('A', path.resolve(process.cwd(), 'tasks', 'evals')), readTierArtifact('B', path.resolve(process.cwd(), 'tasks', 'evals')), readTierArtifact('C', path.resolve(process.cwd(), 'tasks', 'evals'))];
  const rows = artifacts.map(tierRow);

  const report = [
    `# 三档评测汇总（${suffix}，seed=${EVAL_CONFIG.seed}）`,
    '',
    `命题：${EVAL_CONFIG.topic}`,
    '',
    renderTable(rows),
    '',
    '> 洞察质量（golden 1–5 分）为人工评分，见 golden 评分表；表中其余数字全部来自各档任务目录的 ledger.jsonl / 复算脚本（R-TST-05）。',
    '',
  ].join('\n');
  const reportPath = path.join(EVAL_ROOT, `compare-${suffix}.md`);
  fs.writeFileSync(reportPath, report, 'utf8');

  const sheetPath = path.join(EVAL_ROOT, `golden-scoring-sheet-${suffix}.md`);
  fs.writeFileSync(sheetPath, renderGoldenSheet(goldenFile(), artifacts), 'utf8');

  process.stdout.write(report);
  process.stdout.write(`\n[eval] 汇总已写入 ${reportPath}\n[eval] golden 评分表已写入 ${sheetPath}\n`);
}

try {
  await main();
} catch (error) {
  if (error instanceof ProviderNotConfiguredError) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  } else {
    throw error;
  }
}
