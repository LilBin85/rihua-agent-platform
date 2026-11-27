import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertEvalTargetsAvailable,
  EVAL_RUN_ID_ENV,
  isValidEvalRunId,
  resolveEvalIsolation,
} from '../evals/isolation.js';
import { MemoryStore } from '../src/pipelines/rihua/memory/store.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-eval-isolation-'));
  tempDirs.push(dir);
  return dir;
}

function sha256Of(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('evals/isolation', () => {
  it('缺失 EVAL_RUN_ID 与 --run-id 时无论 dry-run 还是 real 均抛错且零建目录', () => {
    const cwd = makeTempDir();
    expect(() =>
      resolveEvalIsolation({ argv: ['--dry-run'], env: {}, cwd, defaultDryRun: false }),
    ).toThrow(/缺少运行标识/);
    expect(() =>
      resolveEvalIsolation({ argv: ['--real'], env: {}, cwd, defaultDryRun: true }),
    ).toThrow(/缺少运行标识/);
    expect(fs.existsSync(path.join(cwd, 'tasks'))).toBe(false);
    expect(fs.existsSync(path.join(cwd, 'evals'))).toBe(false);
  });

  it('非法 EVAL_RUN_ID 与双源冲突均被拒绝', () => {
    const cwd = makeTempDir();
    for (const bad of ['', '../escape', 'a/b', 'a\\b', '..', 'has space', 'a'.repeat(65)]) {
      expect(isValidEvalRunId(bad)).toBe(false);
      expect(() =>
        resolveEvalIsolation({
          argv: ['--dry-run'],
          env: { [EVAL_RUN_ID_ENV]: bad },
          cwd,
          defaultDryRun: false,
        }),
      ).toThrow();
    }

    expect(() =>
      resolveEvalIsolation({
        argv: ['--dry-run', '--run-id', 'cli-1'],
        env: { [EVAL_RUN_ID_ENV]: 'env-2' },
        cwd,
        defaultDryRun: false,
      }),
    ).toThrow(/不一致/);

    expect(() =>
      resolveEvalIsolation({
        argv: ['--dry-run', '--run-id'],
        env: {},
        cwd,
        defaultDryRun: false,
      }),
    ).toThrow(/--run-id/);
  });

  it('模式参数守卫：defaultDryRun=false 禁无参跑真实模型，且 --dry-run 与 --real 互斥', () => {
    const cwd = makeTempDir();
    expect(() =>
      resolveEvalIsolation({
        argv: [],
        env: { [EVAL_RUN_ID_ENV]: 'run-1' },
        cwd,
        defaultDryRun: false,
      }),
    ).toThrow(/--dry-run 或 --real/);

    expect(() =>
      resolveEvalIsolation({
        argv: ['--dry-run', '--real'],
        env: { [EVAL_RUN_ID_ENV]: 'run-1' },
        cwd,
        defaultDryRun: true,
      }),
    ).toThrow(/冲突/);

    const defaultDry = resolveEvalIsolation({
      argv: [],
      env: { [EVAL_RUN_ID_ENV]: 'run-1' },
      cwd,
      defaultDryRun: true,
    });
    expect(defaultDry.mode).toBe('dry-run');
  });

  it('dry-run 与 real 映射到各自隔离的 tasks/memory/results 目录', () => {
    const cwd = makeTempDir();
    const dry = resolveEvalIsolation({
      argv: ['--dry-run'],
      env: { [EVAL_RUN_ID_ENV]: 'm7-8-abc' },
      cwd,
      defaultDryRun: false,
    });
    expect(dry.tasksRoot).toBe(path.join(cwd, 'tasks', 'evals-dryrun', 'm7-8-abc'));
    expect(dry.memoryStoreRoot).toBe(dry.tasksRoot);
    expect(dry.resultsDir).toBe(path.join(cwd, 'evals', 'results', 'dry-run', 'm7-8-abc'));

    const real = resolveEvalIsolation({
      argv: ['--real', '--run-id', 'm7-8-real'],
      env: {},
      cwd,
      defaultDryRun: true,
    });
    expect(real.tasksRoot).toBe(path.join(cwd, 'tasks', 'evals', 'real', 'm7-8-real'));
    expect(real.memoryStoreRoot).toBe(real.tasksRoot);
    expect(real.resultsDir).toBe(path.join(cwd, 'evals', 'results', 'real', 'm7-8-real'));
  });

  it('MemoryStore 落盘在隔离 tasksRoot/_memory 下，不触碰全局 tasks/_memory', () => {
    const cwd = makeTempDir();
    const dry = resolveEvalIsolation({
      argv: ['--dry-run'],
      env: { [EVAL_RUN_ID_ENV]: 'mem-iso-1' },
      cwd,
      defaultDryRun: false,
    });

    const store = new MemoryStore(dry.memoryStoreRoot, 'rihua-eval-mem');
    store.appendAudit({
      ts: '2026-11-27T00:00:00.000Z',
      op: 'recall',
      taskId: 'eval-mem-test',
      count: 0,
      reason: 'dry-run test',
    });

    expect(fs.existsSync(path.join(dry.tasksRoot, '_memory', 'rihua-eval-mem', 'audit.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(cwd, 'tasks', '_memory'))).toBe(false);
  });

  it('同一 EVAL_RUN_ID 下三套件可顺序共存，但同套件重复运行被阻断', () => {
    const cwd = makeTempDir();
    const paths = resolveEvalIsolation({
      argv: ['--dry-run'],
      env: { [EVAL_RUN_ID_ENV]: 'shared-id-1' },
      cwd,
      defaultDryRun: false,
    });

    const compareTask = path.join(paths.tasksRoot, 'eval-A-20261118');
    const compareReport = path.join(paths.resultsDir, 'compare-dry-run.md');
    assertEvalTargetsAvailable(paths, { taskDirs: [compareTask], reportFiles: [compareReport] });
    fs.mkdirSync(compareTask, { recursive: true });
    fs.mkdirSync(paths.resultsDir, { recursive: true });
    fs.writeFileSync(compareReport, '# compare', 'utf8');

    const memTask = path.join(paths.tasksRoot, 'mem-topic-20261118');
    const memReport = path.join(paths.resultsDir, 'memory-cold-hot-dry-run.md');
    assertEvalTargetsAvailable(paths, { taskDirs: [memTask], reportFiles: [memReport] });
    fs.mkdirSync(memTask, { recursive: true });
    fs.writeFileSync(memReport, '# mem', 'utf8');

    const chatbiRoot = path.join(paths.tasksRoot, 'chatbi');
    const chatbiReport = path.join(paths.resultsDir, 'chatbi-dry-run.md');
    assertEvalTargetsAvailable(paths, { taskDirs: [chatbiRoot], reportFiles: [chatbiReport] });
    fs.mkdirSync(chatbiRoot, { recursive: true });
    fs.writeFileSync(chatbiReport, '# chatbi', 'utf8');

    // 同套件重复运行阻断
    expect(() =>
      assertEvalTargetsAvailable(paths, { taskDirs: [compareTask], reportFiles: [compareReport] }),
    ).toThrow(/已存在/);

    // --score-only 允许已有任务目录，但依然禁止覆盖已有报告文件
    expect(() =>
      assertEvalTargetsAvailable(
        paths,
        { taskDirs: [compareTask], reportFiles: [compareReport] },
        { allowExistingTasks: true },
      ),
    ).toThrow(/报告已存在/);
  });

  it('严禁写入 evals/results 顶层，且 golden 与历史已签字结果 SHA-256 保持不变', () => {
    const cwd = makeTempDir();
    const paths = resolveEvalIsolation({
      argv: ['--dry-run'],
      env: { [EVAL_RUN_ID_ENV]: 'guard-1' },
      cwd,
      defaultDryRun: false,
    });

    expect(() =>
      assertEvalTargetsAvailable(paths, {
        reportFiles: [path.join(cwd, 'evals', 'results', 'compare-dry-run.md')],
      }),
    ).toThrow(/禁止覆盖历史已签字评测结果目录/);

    const repoRoot = process.cwd();
    const expectedChecksums: Record<string, string> = {
      'evals/golden/golden-insights.json': 'd681050864b2e17db72908b7f3b2e96adbc4983029dcb06e0426780925a8f44d',
      'evals/golden/prd-checklist.json': 'fd6a151f8fefcd74faa3d3fdd46c5f71d7a9262d7b13343c6a6ad567b455dc9d',
      'evals/chatbi/questions.json': '81a7a4f9c26c060c841dbcc523c82005ec1251eb583c153d86fb0d6fe1efef2f',
      'evals/chatbi/real-smoke.json': 'afcc3743ac3bf1acb8481a26100b457a14d3423b6364214e7af7edb46db0e384',
      'evals/route/real-smoke.json': '0120508fb5a502c94a3513cc4589ccc6e7a976ce56943f923b4489036bd02620',
      'evals/results/chatbi-dry-run.md': 'd2bfa9cea699db63c256fc072dd6101f5fc6c403b1ab7642993e73c61575928e',
      'evals/results/compare-dry-run.md': 'f65c8477c18f62fe56b2ce9badd8108d694d413307117af5132a5886f9cb9db9',
      'evals/results/compare-glm53-low.md': 'cd3135e1e121f9547753c3339a7a465706cce1c8e2556aeafa7df490bfb5b68b',
      'evals/results/compare-real-log.txt': '46ae8103da2dd3b76ceaa5d8236b74272572d78a8cc3b6c0a1a0ce7e287e8de5',
      'evals/results/compare-real.md': '0caed217226a19a038134c638692f4f6e66652b2f732ba1cb37c019edac0ef96',
      'evals/results/golden-scoring-sheet-dry-run.md': '2e55f49cecba12872035c97a50fca3e5be34839485ed47572da2aec52dba389b',
      'evals/results/golden-scoring-sheet-glm53-low.md': 'b70bcbf516a67150586113c808d1a3447f80af01622672858e9fd86940af1d28',
      'evals/results/golden-scoring-sheet-real.md': '61a17f8c52ed9f2e42b3825bea3c498a3a4829739f40e73806b44e4900d59338',
      'evals/results/insights-side-by-side-dry-run.md': 'e0fa5dc20068118ead72a4cccb5015b4a89c4a3db58d5aa0e209df215af649c2',
      'evals/results/insights-side-by-side-real.md': 'b7f354da173e897c4f188582beccb30ded5686184507183c89aed55201ffb754',
      'evals/results/ledger-glm53-low.txt': '697d72eda053b00c3fc6107f8163797d0b2463038c28ce892479fedc81094ba1',
      'evals/results/memory-cold-hot-dry-run.md': '4ad38d53d7abe93b9e8ad10a3d8854cbe83424a4f37c1101ed0a250f5b59df0f',
      'evals/results/memory-cold-hot-real.md': '772bbea425cffa92cd4703a56b26b54b9057c34ad32a23d6c7721dbd9b2a6193',
      'evals/results/memory-real-log.txt': 'fd90717c0bc2556147c1e5785efd948a0fedbe1ae81fe1e7f1a858ca49125610',
    };

    for (const [relPath, expected] of Object.entries(expectedChecksums)) {
      expect(sha256Of(path.join(repoRoot, relPath))).toBe(expected);
    }
  });
});
