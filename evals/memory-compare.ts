import fs from 'node:fs';
import path from 'node:path';
import { createDryRunProvider, createZhipuProvider, loadZhipuConfig, ProviderNotConfiguredError } from '../src/pipelines/rihua/models.js';
import { runResearch } from '../src/pipelines/rihua/state-machine.js';
import type { NodeDefinition } from '../src/pipelines/rihua/state-machine.js';
import type { TaskState } from '../src/pipelines/rihua/types.js';
import { LedgerLineSchema } from '../src/pipelines/rihua/types.js';
import { createAnalystNode } from '../src/pipelines/rihua/nodes/analyst.js';
import { createCriticNode } from '../src/pipelines/rihua/nodes/critic.js';
import { createDesignerNode } from '../src/pipelines/rihua/nodes/designer.js';
import { createPlanNode } from '../src/pipelines/rihua/nodes/plan.js';
import { createScoutNode, type ScoutToolset } from '../src/pipelines/rihua/nodes/scout.js';
import { listReviews as queryReviews } from '../src/mcp/rihua-data/data-source.js';
import { MemoryStore } from '../src/pipelines/rihua/memory/store.js';
import { createMemoryWriter } from '../src/pipelines/rihua/memory/writer.js';
import { EVAL_CONFIG } from './runners/harness.js';
import { assertEvalTargetsAvailable, resolveEvalIsolation, type EvalIsolationPaths } from './isolation.js';
import { summarizeLedger } from './score.js';

/**
 * 记忆专项：冷/热对比（架构 §10 附页协议，不改 golden 集）。
 * 协议：同品类两个 held-out 命题；冷启动用空 store，其 DONE 写入的记忆供
 * 预热跑命题 2 时召回。指标：召回条数（audit.jsonl 的 op=recall）、token/成本差（ledger）、
 * 洞察质量人工评分（评分表留空）；记忆污染数由人工对照 audit.jsonl 判定。
 * 用法：EVAL_RUN_ID=<id> pnpm eval:memory <--dry-run|--real> [--run-id <id>]
 */

const HELD_OUT_TOPICS = [
  '洗衣凝珠旅行便携装的使用场景与产品机会',
  '洗衣凝珠母婴细分市场的产品机会',
] as const;

const MEMORY_PIPELINE = 'rihua-eval-mem';

function toolset(): ScoutToolset {
  return { listReviews: queryReviews };
}

function memTaskId(topic: string): string {
  const slug = topic.replace(/[^\p{Script=Han}\w]+/gu, '-').slice(0, 24);
  return `mem-${slug}-${EVAL_CONFIG.seed}`;
}

function runMemTier(
  provider: ReturnType<typeof createDryRunProvider> | ReturnType<typeof createZhipuProvider>,
  topic: string,
  isolation: EvalIsolationPaths,
): Promise<TaskState> {
  const store = new MemoryStore(isolation.memoryStoreRoot, MEMORY_PIPELINE);
  const nodes: NodeDefinition[] = [
    createPlanNode({ provider, memoryStore: store }),
    createScoutNode({ provider, toolset: toolset() }),
    createAnalystNode({ provider }),
    createDesignerNode({ provider }),
    createCriticNode({ provider }),
  ];
  return runResearch({
    rootDir: isolation.tasksRoot,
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
  recallCount: number;
  tokens: number;
  costCNY: number;
  llmCalls: number;
}

/** 最近一次 `op=recall` 的命中条数（M8-1 起以 audit 为准，不再依赖 plan.priorFindings）。 */
function readRecallCount(auditPath: string, taskId: string): number {
  if (!fs.existsSync(auditPath)) return 0;
  let count = 0;
  for (const line of fs.readFileSync(auditPath, 'utf8').split('\n')) {
    if (line.trim().length === 0) continue;
    const parsed = JSON.parse(line) as { op?: string; taskId?: string; count?: number };
    if (parsed.op === 'recall' && parsed.taskId === taskId) count = parsed.count ?? 0;
  }
  return count;
}

function readRow(run: string, topic: string, tasksRoot: string, auditPath: string): MemRow {
  const taskDir = path.join(tasksRoot, memTaskId(topic));
  const state = JSON.parse(fs.readFileSync(path.join(taskDir, 'state.json'), 'utf8')) as TaskState;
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
    recallCount: readRecallCount(auditPath, memTaskId(topic)),
    tokens: summary.tokens,
    costCNY: summary.costCNY,
    llmCalls: summary.llmCalls,
  };
}

async function main(): Promise<void> {
  const isolation = resolveEvalIsolation({ defaultDryRun: false });
  const dryRun = isolation.mode === 'dry-run';
  const reportPath = path.join(isolation.resultsDir, `memory-cold-hot-${isolation.mode}.md`);

  assertEvalTargetsAvailable(isolation, {
    taskDirs: [
      path.join(isolation.tasksRoot, memTaskId(HELD_OUT_TOPICS[0])),
      path.join(isolation.tasksRoot, memTaskId(HELD_OUT_TOPICS[1])),
      path.join(isolation.memoryStoreRoot, '_memory', MEMORY_PIPELINE),
    ],
    reportFiles: [reportPath],
  });

  if (!dryRun) {
    const envPath = path.join(process.cwd(), '.env');
    if (fs.existsSync(envPath)) process.loadEnvFile(envPath);
  }
  const provider = dryRun ? createDryRunProvider() : createZhipuProvider(loadZhipuConfig(process.env));

  // 冷/热目录由 isolation.runId 构造性隔离，不做删除
  fs.mkdirSync(isolation.tasksRoot, { recursive: true });
  fs.mkdirSync(isolation.resultsDir, { recursive: true });

  await runMemTier(provider, HELD_OUT_TOPICS[0], isolation);
  const warmState = await runMemTier(provider, HELD_OUT_TOPICS[1], isolation);

  const store = new MemoryStore(isolation.memoryStoreRoot, MEMORY_PIPELINE);
  const auditPath = path.join(store.dir, 'audit.jsonl');
  const rows = [
    readRow('冷启动', HELD_OUT_TOPICS[0], isolation.tasksRoot, auditPath),
    readRow('预热', HELD_OUT_TOPICS[1], isolation.tasksRoot, auditPath),
  ];
  const auditLines = fs.existsSync(auditPath)
    ? fs.readFileSync(auditPath, 'utf8').split('\n').filter((l) => l.trim().length > 0)
    : [];
  const warmResultPath = path.join(
    isolation.tasksRoot,
    memTaskId(HELD_OUT_TOPICS[1]),
    'memory',
    'result.json',
  );
  const warmResult = fs.existsSync(warmResultPath)
    ? (JSON.parse(fs.readFileSync(warmResultPath, 'utf8')) as {
        status?: string;
        added?: number;
        updated?: number;
        deleted?: number;
        rejected?: unknown[];
        gaps?: string[];
      })
    : {};

  const report = [
    `# 记忆专项：冷/热对比（${isolation.mode}，runId=${isolation.runId}，seed=${EVAL_CONFIG.seed}）`,
    '',
    `held-out 命题（同品类：${EVAL_CONFIG.category}，均不在 golden/主命题内）：`,
    `1. 冷启动：${HELD_OUT_TOPICS[0]}（空 store）`,
    `2. 预热：${HELD_OUT_TOPICS[1]}（store 已含冷启动 DONE 写入的记忆）`,
    '',
    '| 轮 | 终态 | 召回条数（audit） | tokens | ¥ | LLM 调用 |',
    '|---|---|---|---|---|---|',
    ...rows.map(
      (r) => `| ${r.run} | ${r.state} | ${r.recallCount} | ${r.tokens} | ${r.costCNY.toFixed(4)} | ${r.llmCalls} |`,
    ),
    '',
    `- 预热写入结果：status=${warmResult.status ?? 'n/a'}，add=${warmResult.added ?? 0} / update=${warmResult.updated ?? 0} / delete=${warmResult.deleted ?? 0} / reject=${(warmResult.rejected ?? []).length}`,
    `- 记忆审计行数：${auditLines.length}（audit.jsonl：${auditPath}）`,
    '- 口径：dry-run 下 Plan 为确定性输出，召回条数以 audit.jsonl 的 op=recall 为准',
    '- token/成本差：由上表 ledger 数字直接相减，不复述、不手填（R-TST-05）',
    '- 洞察质量（人工 1–5 分）：冷启动 ____ ｜ 预热 ____',
    '- 记忆污染数（人工对照 audit.jsonl 与本次数据判定）：____',
    '',
  ].join('\n');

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
  } else if (error instanceof Error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  } else {
    throw error;
  }
}
