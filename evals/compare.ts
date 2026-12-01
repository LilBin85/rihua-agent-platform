import fs from 'node:fs';
import path from 'node:path';
import { createZhipuProvider, loadZhipuConfig, ProviderNotConfiguredError } from '../src/core/llm-provider.js';
import type { TaskState } from '../src/core/types.js';
import { createSupervisorDryRunProvider } from '../src/supervisor/dry-run.js';
import type { SupervisorRunResult } from '../src/supervisor/types.js';
import { runTierA } from './runners/tier-a.js';
import { runTierS, TIER_S_MEMORY_PIPELINE } from './runners/tier-s.js';
import {
  EVAL_CONFIG,
  evalTaskId,
  readTierArtifact,
  tierRow,
  type TierArtifact,
  type TierRow,
} from './runners/harness.js';
import { assertEvalTargetsAvailable, resolveEvalIsolation } from './isolation.js';
import { isTransientFailureText, runEvalAttempts } from './runners/retry.js';
import {
  matchGolden,
  type GoldenItem,
} from './score.js';

/**
 * 两档评测入口（M9-4 起升级为 A 单 agent 基线 vs S Supervisor-Subagent）。
 * 固定命题 + 固定数据集 + 固定种子（evals/config.json，R-TST-06）。
 * 用法：EVAL_RUN_ID=<id> pnpm eval:compare <--dry-run|--real> [--run-id <id>] [--score-only]
 */

function loadLocalEnv(): void {
  const envPath = path.resolve(process.cwd(), '.env');
  if (fs.existsSync(envPath)) process.loadEnvFile(envPath);
}

function goldenFile(): { topic: string; items: GoldenItem[] } {
  return JSON.parse(fs.readFileSync(new URL('./golden/golden-insights.json', import.meta.url), 'utf8'));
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

/**
 * 洞察并排对比（人工评分用）：两档产出的洞察原文横向摆开，
 * 只需对每档整体的洞察质量打一个 1-5 分，不必逐条对照。
 */
function renderInsightsSideBySide(
  golden: { topic: string; items: GoldenItem[] },
  artifacts: readonly TierArtifact[],
): string {
  const lines = [
    '# 两档洞察并排对比（人工评分用）',
    '',
    `命题：${golden.topic}`,
    '',
    '## 怎么用（3 分钟）',
    '',
    '1. 先扫一眼下面「参考要点」20 条——这是数据集里真实存在的痛点，理想产出应当覆盖其中多数。',
    '2. 再读「两档产出」两段洞察。',
    '3. 最后给每档整体打一个 1-5 分，填在文末表格里。',
    '',
    '评分参考（不强制）：',
    '- 5 = 覆盖 ≥8 条参考要点，且有 2 条以上有独到价值、能指导决策的结论',
    '- 4 = 覆盖 5-7 条，结论基本可用',
    '- 3 = 覆盖 3-4 条，多数是复述评论原文，缺少归因',
    '- 2 = 覆盖 1-2 条，或明显编造数据之外的结论',
    '- 1 = 空泛、跑题，或把单条极端评论当趋势',
    '',
    '## 参考要点（golden 集，数据集里真实存在的痛点）',
    '',
  ];
  for (const item of golden.items) {
    lines.push(`- **${item.id} ${item.theme}**：${item.statement}`);
  }
  lines.push('', '## 两档产出', '');
  for (const artifact of artifacts) {
    lines.push(`### ${artifact.tier} 档（${artifact.insights.length} 条）`, '');
    if (artifact.insights.length === 0) {
      lines.push('（无洞察产出）', '');
      continue;
    }
    for (const insight of artifact.insights) {
      lines.push(`- **${insight.id}**：${insight.statement}`);
    }
    lines.push('');
  }
  lines.push(
    '## 评分栏',
    '',
    '| 档 | 覆盖了几条参考要点（约数） | 洞察质量 1-5 分 | 一句话理由（可选） |',
    '|---|---|---|---|',
    ...artifacts.map((a) => `| ${a.tier} | ____ | ____ | |`),
    '',
  );
  return lines.join('\n');
}

async function main(): Promise<void> {
  const isolation = resolveEvalIsolation({ defaultDryRun: false });
  const dryRun = isolation.mode === 'dry-run';
  const scoreOnly = process.argv.includes('--score-only');
  const suffix = isolation.mode;

  const reportPath = path.join(isolation.resultsDir, `compare-${suffix}.md`);
  const sheetPath = path.join(isolation.resultsDir, `golden-scoring-sheet-${suffix}.md`);
  const sideBySidePath = path.join(isolation.resultsDir, `insights-side-by-side-${suffix}.md`);

  assertEvalTargetsAvailable(
    isolation,
    {
      taskDirs: [
        path.join(isolation.tasksRoot, evalTaskId('A')),
        path.join(isolation.tasksRoot, evalTaskId('S')),
        path.join(isolation.tasksRoot, evalTaskId('A', 2)),
        path.join(isolation.tasksRoot, evalTaskId('S', 2)),
        path.join(isolation.memoryStoreRoot, '_memory', TIER_S_MEMORY_PIPELINE),
      ],
      reportFiles: [reportPath, sheetPath, sideBySidePath],
    },
    { allowExistingTasks: scoreOnly },
  );

  if (!dryRun) loadLocalEnv();
  const provider = dryRun
    ? createSupervisorDryRunProvider()
    : createZhipuProvider(loadZhipuConfig(process.env));

  fs.mkdirSync(isolation.tasksRoot, { recursive: true });
  fs.mkdirSync(isolation.resultsDir, { recursive: true });

  process.stdout.write(
    `[eval] 评测开始（A 单 agent / S Supervisor-Subagent，runId=${isolation.runId}，seed=${EVAL_CONFIG.seed}，${suffix}${scoreOnly ? '，仅重新打分' : ''}）\n`,
  );
  const retryNotes: string[] = [];
  if (!scoreOnly) {
    // A/S 互不依赖（独立任务目录与记忆 pipeline），并行跑压 wallclock；
    // 每次尝试用新的任务目录（终态任务不可原地重跑），重试只针对瞬态失败。
    const attemptTier = async (tier: 'A' | 'S'): Promise<void> => {
      await runEvalAttempts<TaskState | SupervisorRunResult>(
        `${tier} 档`,
        async (attempt) => {
          const taskId = evalTaskId(tier, attempt);
          return tier === 'A'
            ? await runTierA(provider, dryRun, isolation.tasksRoot, { taskId })
            : await runTierS(provider, dryRun, {
                tasksRoot: isolation.tasksRoot,
                memoryStoreRoot: isolation.memoryStoreRoot,
                taskId,
              });
        },
        (state) => state.state === 'FAILED' && isTransientFailureText((state.gaps ?? []).join(' ')),
        {
          attempts: dryRun ? 1 : 2,
          onRetry: (info) =>
            retryNotes.push(`${info.label}第 ${info.attempt} 次尝试失败（${info.reason}），开始重试`),
        },
      );
    };
    await Promise.all([attemptTier('A'), attemptTier('S')]);
    const sState = readTierArtifact('S', isolation.tasksRoot).stateName;
    process.stdout.write(`[eval] S=${sState}\n`);
  }

  const artifacts = [readTierArtifact('A', isolation.tasksRoot), readTierArtifact('S', isolation.tasksRoot)];
  const rows = artifacts.map(tierRow);

  const report = [
    `# 两档评测汇总（${suffix}，runId=${isolation.runId}，seed=${EVAL_CONFIG.seed}）`,
    '',
    `命题：${EVAL_CONFIG.topic}`,
    '',
    renderTable(rows),
    '',
    ...(retryNotes.length === 0 ? [] : ['## 重试记录', '', ...retryNotes.map((note) => `- ${note}`), '']),
    '> 洞察质量（golden 1–5 分）为人工评分，见 golden 评分表；表中其余数字全部来自各档任务目录的 ledger.jsonl / 复算脚本（R-TST-05）。',
    '',
  ].join('\n');
  fs.writeFileSync(reportPath, report, 'utf8');
  fs.writeFileSync(sheetPath, renderGoldenSheet(goldenFile(), artifacts), 'utf8');
  fs.writeFileSync(sideBySidePath, renderInsightsSideBySide(goldenFile(), artifacts), 'utf8');

  process.stdout.write(report);
  process.stdout.write(
    `\n[eval] 汇总：${reportPath}\n[eval] 洞察并排对比（打分用这个）：${sideBySidePath}\n[eval] golden 逐条评分表：${sheetPath}\n`,
  );
}

try {
  await main();
} catch (error) {
  if (error instanceof ProviderNotConfiguredError) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  } else if (error instanceof Error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  } else {
    throw error;
  }
}
