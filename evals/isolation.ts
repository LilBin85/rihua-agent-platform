import fs from 'node:fs';
import path from 'node:path';

/**
 * 评测运行隔离与防覆盖守卫（M7-8）。
 * 服务 eval:compare / eval:memory / eval:chatbi，避免 dry-run 覆盖历史签字结果或污染全局 _memory。
 */

export const EVAL_RUN_ID_ENV = 'EVAL_RUN_ID';

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type EvalMode = 'dry-run' | 'real';

export interface EvalIsolationPaths {
  mode: EvalMode;
  runId: string;
  cwd: string;
  tasksRoot: string;
  memoryStoreRoot: string;
  resultsDir: string;
}

export interface ResolveEvalIsolationOptions {
  argv?: readonly string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  defaultDryRun: boolean;
}

export interface EvalTargets {
  taskDirs?: readonly string[];
  reportFiles: readonly string[];
}

export function isValidEvalRunId(runId: string): boolean {
  return RUN_ID_PATTERN.test(runId) && !runId.includes('..');
}

function parseMode(argv: readonly string[], defaultDryRun: boolean): EvalMode {
  const hasDryRun = argv.includes('--dry-run');
  const hasReal = argv.includes('--real');
  if (hasDryRun && hasReal) {
    throw new Error('参数冲突：不能同时指定 --dry-run 与 --real。');
  }
  if (hasDryRun) return 'dry-run';
  if (hasReal) return 'real';
  if (defaultDryRun) return 'dry-run';
  throw new Error('必须显式指定 --dry-run 或 --real（防止无参误调用真实模型）。');
}

function parseCliRunId(argv: readonly string[]): string | undefined {
  let cliRunId: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg !== '--run-id') continue;
    const value = argv[i + 1];
    if (value === undefined || value.length === 0 || value.startsWith('--')) {
      throw new Error('参数错误：--run-id 后必须紧跟非空标识。');
    }
    if (cliRunId !== undefined && cliRunId !== value) {
      throw new Error(`参数冲突：多次传入了不同的 --run-id（${cliRunId} vs ${value}）。`);
    }
    cliRunId = value;
  }
  return cliRunId;
}

export function resolveEvalIsolation(options: ResolveEvalIsolationOptions): EvalIsolationPaths {
  const argv = options.argv ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const cwd = path.resolve(options.cwd ?? process.cwd());

  const mode = parseMode(argv, options.defaultDryRun);
  const cliRunId = parseCliRunId(argv);
  const envRunId = env[EVAL_RUN_ID_ENV];
  if (cliRunId !== undefined && envRunId !== undefined && envRunId.length > 0 && cliRunId !== envRunId) {
    throw new Error(`参数冲突：--run-id（${cliRunId}）与 ${EVAL_RUN_ID_ENV}（${envRunId}）不一致。`);
  }

  const runId = cliRunId ?? envRunId;
  if (runId === undefined || runId.length === 0) {
    throw new Error(`缺少运行标识：请设置环境变量 ${EVAL_RUN_ID_ENV} 或传入 --run-id <id>。`);
  }
  if (!isValidEvalRunId(runId)) {
    throw new Error(`非法的评测运行标识「${runId}」：仅允许字母/数字开头，含 [A-Za-z0-9._-]（≤64 字符）且不得包含 ..。`);
  }

  const tasksRoot =
    mode === 'dry-run'
      ? path.resolve(cwd, 'tasks', 'evals-dryrun', runId)
      : path.resolve(cwd, 'tasks', 'evals', 'real', runId);
  const resultsDir = path.resolve(cwd, 'evals', 'results', mode, runId);

  return {
    mode,
    runId,
    cwd,
    tasksRoot,
    memoryStoreRoot: tasksRoot,
    resultsDir,
  };
}

export function assertEvalTargetsAvailable(
  paths: EvalIsolationPaths,
  targets: EvalTargets,
  options?: { allowExistingTasks?: boolean },
): void {
  const topLevelResults = path.resolve(paths.cwd, 'evals', 'results');
  for (const reportFile of targets.reportFiles) {
    const resolved = path.resolve(reportFile);
    const parent = path.dirname(resolved);
    if (parent === topLevelResults) {
      throw new Error(`禁止覆盖历史已签字评测结果目录：${resolved}`);
    }
    const rel = path.relative(paths.resultsDir, resolved);
    if (rel.length === 0 || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`报告路径越出本次隔离目录（${paths.resultsDir}）：${resolved}`);
    }
    if (fs.existsSync(resolved)) {
      throw new Error(`目标评测报告已存在，拒绝覆盖（请更换 ${EVAL_RUN_ID_ENV}）：${resolved}`);
    }
  }

  if (!options?.allowExistingTasks) {
    for (const taskDir of targets.taskDirs ?? []) {
      const resolved = path.resolve(taskDir);
      if (fs.existsSync(resolved)) {
        throw new Error(`目标评测任务目录已存在，拒绝复写/命中幂等假跑（请更换 ${EVAL_RUN_ID_ENV}）：${resolved}`);
      }
    }
  }
}
