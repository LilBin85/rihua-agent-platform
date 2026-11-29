import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { Feature, LedgerLine, Review } from '../../src/pipelines/rihua/types.js';
import { LedgerLineSchema, ReviewSchema } from '../../src/pipelines/rihua/types.js';
import type { ParsedInsight } from '../score.js';

/** 评测固定配置（R-TST-06：命题 / 数据集 / 种子在 evals/config.json 固化）。 */
export const EVAL_CONFIG = z
  .object({
    topic: z.string().min(1),
    category: z.string().min(1),
    seed: z.number().int(),
    targetReviewCount: z.number().int().positive(),
  })
  .parse(JSON.parse(fs.readFileSync(new URL('../config.json', import.meta.url), 'utf8')));

export const GOLDEN = JSON.parse(
  fs.readFileSync(new URL('../golden/golden-insights.json', import.meta.url), 'utf8'),
);
export const CHECKLIST = JSON.parse(
  fs.readFileSync(new URL('../golden/prd-checklist.json', import.meta.url), 'utf8'),
);

/** 评测档位：A 单 agent / C 混合（B 纯 workflow 档按验收人要求移除，见 docs/M3-eval-report.md）。 */
export type TierName = 'A' | 'C';

/** 各档的任务 id：同一命题加档位后缀，互不覆盖。 */
export function evalTaskId(tier: TierName, attempt = 1): string {
  const base = `eval-${tier}-${EVAL_CONFIG.seed}`;
  return attempt <= 1 ? base : `${base}-r${attempt}`;
}

/** 评测单元最多尝试次数（compare/chatbi 入口默认 2；这里只用于目录探测上限）。 */
const MAX_EVAL_ATTEMPTS = 9;

/** 已存在的最高 attempt 任务目录；`--score-only` 也能读到重试后的产物。 */
export function resolveTierTaskId(tier: TierName, tasksRoot: string): string {
  for (let attempt = MAX_EVAL_ATTEMPTS; attempt >= 2; attempt -= 1) {
    const taskId = evalTaskId(tier, attempt);
    if (fs.existsSync(path.join(tasksRoot, taskId))) return taskId;
  }
  return evalTaskId(tier);
}

function taskIdCandidates(tier: TierName): string[] {
  return Array.from({ length: MAX_EVAL_ATTEMPTS }, (_, index) => evalTaskId(tier, index + 1));
}

function readTaskLedger(taskDir: string): LedgerLine[] {
  const file = path.join(taskDir, 'ledger.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => LedgerLineSchema.parse(JSON.parse(line)));
}

/**
 * 解析 insights.md 的洞察行：`- **<id>**（P0） statement —— 引用：a、b`（analyst 渲染格式）。
 * id 由模型自由生成（实测有 I-1 / INS-04 / ins-2 / opp-01-family-usability 等形态），
 * 故加粗内容不作字符集限制，只要求非空。
 */
const INSIGHT_LINE = /^-\s+\*\*([^*]+)\*\*\s*(?:（[^）]*）)?\s*(.*?)\s*—— 引用：(.+)$/;

export function parseInsightsMarkdown(markdown: string): ParsedInsight[] {
  const insights: ParsedInsight[] = [];
  for (const line of markdown.split('\n')) {
    const match = INSIGHT_LINE.exec(line.trim());
    if (match === null) continue;
    const id = match[1];
    const statement = match[2];
    const sourcesRaw = match[3];
    if (id === undefined || statement === undefined || sourcesRaw === undefined) continue;
    insights.push({
      id,
      statement,
      sourceIds: sourcesRaw.split('、').map((s) => s.trim()).filter((s) => s.length > 0),
    });
  }
  return insights;
}

export interface TierArtifact {
  tier: TierName;
  taskId: string;
  stateName: string;
  insights: ParsedInsight[];
  prdMd: string | null;
  features: Feature[] | null;
  ledger: LedgerLine[];
  reviews: Review[];
  wallclockMs: number;
}

/** 统一从任务目录读产物（各档同一读法，产物即契约）。 */
export function readTierArtifact(tier: TierName, tasksRoot: string): TierArtifact {
  const taskId = resolveTierTaskId(tier, tasksRoot);
  const taskDir = path.join(tasksRoot, taskId);
  const read = (rel: string): string | null =>
    fs.existsSync(path.join(taskDir, rel)) ? fs.readFileSync(path.join(taskDir, rel), 'utf8') : null;

  const stateRaw = read('state.json');
  const state = stateRaw === null ? null : (JSON.parse(stateRaw) as { state?: string; startedAt?: string; updatedAt?: string });
  const wallclockMs =
    state?.startedAt !== undefined && state?.updatedAt !== undefined
      ? new Date(state.updatedAt).getTime() - new Date(state.startedAt).getTime()
      : 0;

  // 重试成本可追溯：base 与所有 -rN 目录的账本合并；产物只取最后一次尝试。
  const ledger = taskIdCandidates(tier)
    .map((candidate) => path.join(tasksRoot, candidate))
    .filter((dir) => fs.existsSync(dir))
    .flatMap((dir) => readTaskLedger(dir));

  const reviews = read('raw/reviews.jsonl') === null
    ? []
    : (read('raw/reviews.jsonl') as string)
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => ReviewSchema.parse(JSON.parse(line)));

  const prdMd = read('design/prd.md');
  const featuresRaw = read('design/features.json');
  const features =
    featuresRaw === null ? null : (JSON.parse(featuresRaw) as { features: Feature[] }).features;

  return {
    tier,
    taskId,
    stateName: state?.state ?? 'MISSING',
    insights: read('analysis/insights.md') === null ? [] : parseInsightsMarkdown(read('analysis/insights.md') as string),
    prdMd,
    features,
    ledger,
    reviews,
    wallclockMs,
  };
}
