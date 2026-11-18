import fs from 'node:fs';
import path from 'node:path';
import { createDryRunProvider, createZhipuProvider, loadZhipuConfig, ProviderNotConfiguredError } from '../src/pipelines/rihua/models.js';
import { runResearch } from '../src/pipelines/rihua/state-machine.js';
import type { NodeDefinition } from '../src/pipelines/rihua/state-machine.js';
import type { TaskState } from '../src/pipelines/rihua/types.js';
import { LedgerLineSchema, ResearchPlanSchema } from '../src/pipelines/rihua/types.js';
import { PLAN_FILE } from '../src/pipelines/rihua/constants.js';
import { createAnalystNode } from '../src/pipelines/rihua/nodes/analyst.js';
import { createCriticNode } from '../src/pipelines/rihua/nodes/critic.js';
import { createDesignerNode } from '../src/pipelines/rihua/nodes/designer.js';
import { createPlanNode } from '../src/pipelines/rihua/nodes/plan.js';
import { createScoutNode, type ScoutToolset } from '../src/pipelines/rihua/nodes/scout.js';
import { listReviews as queryReviews } from '../src/mcp/rihua-data/data-source.js';
import { MemoryStore } from '../src/pipelines/rihua/memory/store.js';
import { createMemoryWriter } from '../src/pipelines/rihua/memory/writer.js';
import { EVAL_CONFIG } from './runners/harness.js';
import { summarizeLedger } from './score.js';

/**
 * 记忆专项：冷/热对比（架构 §10 附页协议，不改 golden 集）。
 * 协议：同品类两个 held-out 命题；冷启动用空 store，其 DONE 写入的记忆供
 * 预热跑命题 2 时召回。指标：召回命中（priorFindings 条数）、token/成本差（ledger）、
 * 洞察质量人工评分（评分表留空）；记忆污染数由人工对照 audit.jsonl 判定。
 * 用法：pnpm eval:memory [--dry-run]
 */

const HELD_OUT_TOPICS = [
  '洗衣凝珠旅行便携装的使用场景与产品机会',
  '洗衣凝珠母婴细分市场的产品机会',
] as const;

/**
 * 运行戳：每次跑批用全新 pipeline 名与任务 id（冷启动=空 store 由构造保证）。
 * 不用 fs.rmSync 清旧目录——Node 24 在 Windows 上对部分目录 rmSync 触发 fail-fast（0xC0000409，实测）。
 */
const RUN_STAMP = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
const MEMORY_PIPELINE = `rihua-eval-mem-${EVAL_CONFIG.seed}-${RUN_STAMP}`;
const TASKS_ROOT = path.resolve(process.cwd(), 'tasks');
const RESULTS_DIR = path.resolve(process.cwd(), 'evals', 'results');

function toolset(): ScoutToolset {
  return { listReviews: queryReviews };
}

function memTaskId(topic: string): string {
  const slug = topic.replace(/[^\p{Script=Han}\w]+/gu, '-').slice(0, 24);
  return `mem-${slug}-${EVAL_CONFIG.seed}-${RUN_STAMP}`;
}

function runMemTier(provider: ReturnType<typeof createDryRunProvider> | ReturnType<typeof createZhipuProvider>, topic: string): Promise<TaskState> {
  const store = new MemoryStore(TASKS_ROOT, MEMORY_PIPELINE);
  const nodes: NodeDefinition[] = [
    createPlanNode({ provider, memoryStore: store }),
    createScoutNode({ provider, toolset: toolset() }),
    createAnalystNode({ provider }),
    createDesignerNode({ provider }),
    createCriticNode({ provider }),
  ];
  return runResearch({
    rootDir: path.join(TASKS_ROOT, 'evals'),
    taskId: memTaskId(topic),
    topic,
    nodes,
    memoryWriter: createMemoryWriter({ provider, store }),
  });
}

interface MemRow {
  run: string;
  topic: string;
  state: string;
  priorFindings: number;
  tokens: number;
  costCNY: number;
  llmCalls: number;
}

function readRow(run: string, topic: string): MemRow {
  const taskDir = path.join(TASKS_ROOT, 'evals', memTaskId(topic));
  const state = JSON.parse(fs.readFileSync(path.join(taskDir, 'state.json'), 'utf8')) as TaskState;
  const parsedPlan = ResearchPlanSchema.safeParse(JSON.parse(fs.readFileSync(path.join(taskDir, PLAN_FILE), 'utf8')));
  const priors = parsedPlan.success ? parsedPlan.data.priorFindings ?? [] : [];
  const ledger = fs
    .readFileSync(path.join(taskDir, 'ledger.jsonl'), 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => LedgerLineSchema.parse(JSON.parse(l)));
  const summary = summarizeLedger(ledger);
  return {
    run,
    topic,
    state: state.state,
    priorFindings: priors.length,
    tokens: summary.tokens,
    costCNY: summary.costCNY,
    llmCalls: summary.llmCalls,
  };
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  if (!dryRun) {
    const envPath = path.join(process.cwd(), '.env');
    if (fs.existsSync(envPath)) process.loadEnvFile(envPath);
  }
  const provider = dryRun ? createDryRunProvider() : createZhipuProvider(loadZhipuConfig(process.env));

  // 冷/热目录由 RUN_STAMP 构造性隔离，不做删除（见 RUN_STAMP 注释）
  fs.mkdirSync(path.join(TASKS_ROOT, 'evals'), { recursive: true });
  fs.mkdirSync(RESULTS_DIR, { recursive: true });

  await runMemTier(provider, HELD_OUT_TOPICS[0]);
  const warmState = await runMemTier(provider, HELD_OUT_TOPICS[1]);

  const rows = [readRow('冷启动', HELD_OUT_TOPICS[0]), readRow('预热', HELD_OUT_TOPICS[1])];
  const auditPath = path.join(TASKS_ROOT, '_memory', MEMORY_PIPELINE, 'audit.jsonl');
  const auditLines = fs.existsSync(auditPath)
    ? fs.readFileSync(auditPath, 'utf8').split('\n').filter((l) => l.trim().length > 0)
    : [];

  const report = [
    `# 记忆专项：冷/热对比（${dryRun ? 'dry-run' : 'real'}，seed=${EVAL_CONFIG.seed}）`,
    '',
    `held-out 命题（同品类：${EVAL_CONFIG.category}，均不在 golden/主命题内）：`,
    `1. 冷启动：${HELD_OUT_TOPICS[0]}（空 store）`,
    `2. 预热：${HELD_OUT_TOPICS[1]}（store 已含冷启动 DONE 写入的记忆）`,
    '',
    '| 轮 | 终态 | priorFindings（召回命中） | tokens | ¥ | LLM 调用 |',
    '|---|---|---|---|---|---|',
    ...rows.map(
      (r) => `| ${r.run} | ${r.state} | ${r.priorFindings} | ${r.tokens} | ${r.costCNY.toFixed(4)} | ${r.llmCalls} |`,
    ),
    '',
    `- 记忆审计行数：${auditLines.length}（audit.jsonl 路径见上）`,
    '- 口径：dry-run 下 Plan 为确定性输出，不回填 priorFindings；召回链路以 audit.jsonl 与真实跑批为准',
    '- token/成本差：由上表 ledger 数字直接相减，不复述、不手填（R-TST-05）',
    '- 洞察质量（人工 1–5 分）：冷启动 ____ ｜ 预热 ____',
    '- 记忆污染数（人工对照 audit.jsonl 与本次数据判定）：____',
    '',
  ].join('\n');

  const reportPath = path.join(RESULTS_DIR, `memory-cold-hot-${dryRun ? 'dry-run' : 'real'}.md`);
  fs.writeFileSync(reportPath, report, 'utf8');
  process.stdout.write(report);
  process.stdout.write(`\n[eval] 预热跑终态 ${warmState.state}；已写入 ${reportPath}\n`);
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
