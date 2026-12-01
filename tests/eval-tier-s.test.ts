import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  evalTaskId,
  parseInsightsMarkdown,
  readTierArtifact,
  tierRow,
} from '../evals/runners/harness.js';
import { runTierS, TIER_S_MEMORY_PIPELINE } from '../evals/runners/tier-s.js';
import {
  checkFeatureRules,
  checkPrdSections,
  coverageOfInsights,
} from '../evals/score.js';
import { MEMORY_AUDIT_FILE, MEMORY_DIR, MEMORY_ENTRIES_FILE } from '../src/memory/constants.js';
import { createSupervisorDryRunProvider } from '../src/supervisor/dry-run.js';

/**
 * M9-4：S 档（Supervisor-Subagent）评测执行器与产物评分门禁（零网络、零成本）。
 */
describe('S 档（tier-s）Supervisor 评测与打分链路（M9-4）', () => {
  let rootDir: string;
  let tasksRoot: string;
  let memoryStoreRoot: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm9-4-tier-s-'));
    tasksRoot = path.join(rootDir, 'tasks');
    memoryStoreRoot = path.join(rootDir, 'mem');
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('dry-run 下产出完整产物、写入隔离记忆，且 checklist 12/12、引用覆盖率 100%', async () => {
    const provider = createSupervisorDryRunProvider();
    const result = await runTierS(provider, true, { tasksRoot, memoryStoreRoot });

    expect(result.state).toBe('DONE');
    expect(result.degraded).toBe(false);
    expect(result.gaps.every((gap) => gap.includes('超单段配额已截断'))).toBe(true);
    expect(result.memoryResult?.status).toBe('ok');
    expect(result.memoryResult?.data?.added).toBeGreaterThanOrEqual(1);

    const taskDir = path.join(tasksRoot, evalTaskId('S'));
    for (const rel of [
      'design/insights.md',
      'design/prd.md',
      'design/features.json',
      'design/final-report.md',
      'raw/reviews.jsonl',
      'state.json',
      'ledger.jsonl',
    ]) {
      expect(fs.existsSync(path.join(taskDir, rel)), rel).toBe(true);
    }

    const memDir = path.join(memoryStoreRoot, MEMORY_DIR, TIER_S_MEMORY_PIPELINE);
    expect(fs.existsSync(path.join(memDir, MEMORY_ENTRIES_FILE))).toBe(true);
    expect(fs.existsSync(path.join(memDir, MEMORY_AUDIT_FILE))).toBe(true);

    const artifact = readTierArtifact('S', tasksRoot);
    expect(artifact.stateName).toBe('DONE');
    expect(artifact.insights.length).toBeGreaterThanOrEqual(3);
    expect(artifact.reviews.length).toBeGreaterThan(0);
    expect(artifact.prdMd).not.toBeNull();
    expect(artifact.features).not.toBeNull();
    expect(artifact.ledger.length).toBeGreaterThan(0);

    const validSourceIds = new Set(artifact.reviews.map((review) => review.sourceId));
    const coverage = coverageOfInsights(artifact.insights, validSourceIds);
    expect(coverage.total).toBe(artifact.insights.length);
    expect(coverage.covered).toBe(artifact.insights.length);
    expect(coverage.ratio).toBe(1);

    const prdChecks = checkPrdSections(artifact.prdMd!);
    expect(prdChecks).toHaveLength(8);
    expect(prdChecks.every((item) => item.pass)).toBe(true);

    const featureChecks = checkFeatureRules(artifact.features!);
    expect(featureChecks).toHaveLength(4);
    expect(featureChecks.every((item) => item.pass)).toBe(true);

    const row = tierRow(artifact);
    expect(row.tier).toBe('S');
    expect(row.state).toBe('DONE');
    expect(row.coverage).toBe(1);
    expect(row.checklist).toBe('12/12');
    expect(row.gaps).toBe(0);
    expect(row.llmCalls).toBeGreaterThan(0);
    expect(row.toolCalls).toBeGreaterThan(0);
  });

  it('parseInsightsMarkdown 过滤「（无引用）」占位字符串，避免计入伪 sourceId', () => {
    const parsed = parseInsightsMarkdown(
      [
        '## 机会点',
        '',
        '- **I-1**（P0） 真实引用的洞察 —— 引用：r-1、r-2',
        '- **I-2**（P1） 缺少引用的洞察 —— 引用：（无引用）',
      ].join('\n'),
    );
    expect(parsed).toEqual([
      { id: 'I-1', statement: '真实引用的洞察', sourceIds: ['r-1', 'r-2'] },
      { id: 'I-2', statement: '缺少引用的洞察', sourceIds: [] },
    ]);
  });
});
