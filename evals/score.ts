import { z } from 'zod';
import type { Feature } from '../src/agents/product-designer/types.js';
import type { LedgerLine } from '../src/core/types.js';

/**
 * 评测打分纯函数（无 IO、无时间依赖，R-NOD-03 口径）。
 * 数字口径：全部从 ledger 行 / 文本复算而来（R-TST-05），golden 评分只由人工填。
 */

export const GoldenItemSchema = z.object({
  id: z.string().min(1),
  theme: z.string().min(1),
  statement: z.string().min(1),
  keywords: z.array(z.string().min(1)),
});
export const GoldenFileSchema = z.object({
  version: z.literal(1),
  topic: z.string().min(1),
  items: z.array(GoldenItemSchema),
});
export type GoldenItem = z.infer<typeof GoldenItemSchema>;

export const ChecklistFileSchema = z.object({
  version: z.literal(1),
  sections: z.array(z.object({ id: z.string(), section: z.string(), description: z.string() })),
  featureRules: z.array(z.object({ id: z.string(), rule: z.enum(['count', 'p0Max2', 'acceptance', 'traceable']), description: z.string() })),
});
export type ChecklistItem = z.infer<typeof ChecklistFileSchema>['sections'][number];

export interface CheckResult {
  id: string;
  pass: boolean;
  note?: string;
}

/** 产出洞察（由 insights.md 解析而来，见 evals/runners/harness.ts）。 */
export interface ParsedInsight {
  id: string;
  statement: string;
  sourceIds: string[];
}

/** 抽出 markdown 标题行（## 级），供章节存在性判定。 */
function headings(markdown: string): string[] {
  return markdown
    .split('\n')
    .filter((line) => /^#{1,3}\s+/.test(line))
    .map((line) => line.replace(/^#{1,3}\s+/, '').trim());
}

function hasHeadingWith(hds: readonly string[], keyword: string, exclude?: string): boolean {
  return hds.some((h) => h.includes(keyword) && (exclude === undefined || !h.includes(exclude)));
}

/**
 * prd.md 章节 checklist（8 项）。标题判定用关键词而非固定编号，
 * 与 Designer 的「## 一、背景」等渲染格式解耦。
 */
export function checkPrdSections(prdMd: string): CheckResult[] {
  const hds = headings(prdMd);
  const bodyOf = (keyword: string): string => {
    const lines = prdMd.split('\n');
    const index = lines.findIndex((l) => /^#{1,3}\s+/.test(l) && l.includes(keyword));
    if (index === -1) return '';
    const next = lines.findIndex((l, i) => i > index && /^#{1,3}\s+/.test(l));
    return lines.slice(index + 1, next === -1 ? lines.length : next).join('\n');
  };
  const risksBody = bodyOf('风险');
  return [
    { id: 'C-01', pass: hasHeadingWith(hds, '背景') },
    { id: 'C-02', pass: hasHeadingWith(hds, '目标', '非目标') && bodyOf('目标').trim().length > 0 },
    { id: 'C-03', pass: hasHeadingWith(hds, '非目标') && bodyOf('非目标').trim().length > 0 },
    { id: 'C-04', pass: hasHeadingWith(hds, '需求') },
    { id: 'C-05', pass: hasHeadingWith(hds, '风险') },
    { id: 'C-06', pass: hasHeadingWith(hds, '指标') },
    { id: 'C-07', pass: hasHeadingWith(hds, '原型') },
    {
      id: 'C-08',
      pass: ['合规', '广告法', '安全'].some((word) => risksBody.includes(word)),
      note: '风险章节需含合规类风险',
    },
  ];
}

/** features.json 规则 checklist（4 项，C-09..C-12）。 */
export function checkFeatureRules(features: readonly Feature[]): CheckResult[] {
  const p0Count = features.filter((f) => f.priority === 'P0').length;
  const untraceable = features.filter((f) => f.insightIds.length === 0).map((f) => f.id);
  const noAcceptance = features.filter((f) => f.acceptanceCriteria.length === 0).map((f) => f.id);
  return [
    { id: 'C-09', pass: features.length >= 3 && features.length <= 6, note: `实际 ${features.length} 条` },
    { id: 'C-10', pass: p0Count <= 2, note: `P0 ${p0Count} 条` },
    { id: 'C-11', pass: noAcceptance.length === 0, note: noAcceptance.length > 0 ? `缺验收标准：${noAcceptance.join(',')}` : undefined },
    { id: 'C-12', pass: untraceable.length === 0, note: untraceable.length > 0 ? `无来源洞察：${untraceable.join(',')}` : undefined },
  ];
}

/** 引用覆盖率（代码算，R-NOD-07 口径）：有 ≥1 个可溯源 sourceId 的洞察占比。 */
export function coverageOfInsights(
  insights: readonly ParsedInsight[],
  validSourceIds: ReadonlySet<string>,
): { covered: number; total: number; ratio: number } {
  const total = insights.length;
  const covered = insights.filter((i) => i.sourceIds.some((sid) => validSourceIds.has(sid))).length;
  return { covered, total, ratio: total === 0 ? 0 : covered / total };
}

/**
 * golden 粗配：关键词包含匹配，只作为人工评分对照表里的「参考命中」列，
 * 不是评分本身（golden 评分 = 人工 1–5 分）。
 */
export function matchGolden(
  golden: readonly GoldenItem[],
  insights: readonly ParsedInsight[],
): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const item of golden) {
    const hits = insights
      .filter((insight) => item.keywords.some((kw) => insight.statement.includes(kw)))
      .map((insight) => insight.id);
    result.set(item.id, hits);
  }
  return result;
}

/** ledger 汇总（成本 / 效率指标的唯一来源，R-TST-05）。 */
export interface LedgerSummary {
  llmCalls: number;
  toolCalls: number;
  tokens: number;
  costCNY: number;
}
export function summarizeLedger(lines: readonly LedgerLine[]): LedgerSummary {
  const summary: LedgerSummary = { llmCalls: 0, toolCalls: 0, tokens: 0, costCNY: 0 };
  for (const line of lines) {
    if (line.type === 'llm') summary.llmCalls += 1;
    else summary.toolCalls += 1;
    summary.tokens += line.tokens;
    summary.costCNY += line.costCNY;
  }
  return summary;
}
