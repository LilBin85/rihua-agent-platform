import type { Blackboard, Clock } from '../../../core/blackboard.js';
import { computeCitationCoverage, parseInsightCitations } from '../citations.js';
import {
  DESIGN_FEATURES_FILE,
  DESIGN_PROTOTYPE_FILE,
  FINAL_REPORT_FILE,
  INSIGHTS_FILE,
  MARKET_FILE,
  PLAN_FILE,
  REVIEWS_FILE,
  nodeOutputFile,
} from '../constants.js';
import { MarketSnapshotSchema, renderMarketMarkdown } from '../market.js';
import { FeaturesFileSchema, ReviewSchema, type Feature } from '../types.js';

/**
 * FINALIZING：唯一合并者（架构 §4.2 / §8.2）。
 *
 * 刻意做成**代码节点**：不调模型、不动账本、只读各节点产物并汇编 final-report.md。
 * 报告必须带：状态头、可溯源引用、缺口清单、免责声明（R-DAT-04）。
 * 时间由注入的 clock 提供，不直接读 Date.now()（R-NOD-03）。
 */

export interface FinalizeInput {
  taskId: string;
  topic: string;
  round: number;
  degraded: boolean;
  gaps: readonly string[];
  blackboard: Blackboard;
  clock: Clock;
}

interface Deliverable {
  label: string;
  relativePath: string;
  exists: boolean;
}

function listDeliverables(blackboard: Blackboard, round: number): Deliverable[] {
  const entries: { label: string; node: Parameters<Blackboard['pathFor']>[0]; file: string }[] = [
    { label: '研究计划', node: 'plan', file: PLAN_FILE },
    { label: '原始评论', node: 'scout', file: REVIEWS_FILE },
    { label: '聚类结果', node: 'analyst', file: 'clusters.json' },
    { label: '洞察报告', node: 'analyst', file: INSIGHTS_FILE },
    { label: '数据中台事实', node: 'analyst', file: MARKET_FILE },
    { label: `PRD（r${round}）`, node: 'designer', file: nodeOutputFile('designer', round) },
    { label: '需求清单', node: 'designer', file: DESIGN_FEATURES_FILE },
    { label: '原型说明', node: 'designer', file: DESIGN_PROTOTYPE_FILE },
    { label: `评审报告（r${round}）`, node: 'critic', file: nodeOutputFile('critic', round) },
  ];

  return entries.map((entry) => ({
    label: entry.label,
    relativePath: blackboard.relativePathFor(entry.node, entry.file),
    exists: blackboard.readFile(entry.node, entry.file) !== null,
  }));
}

/**
 * features.json 的读取：缺失 / 非法 JSON / schema 不合规一律降级为 0 条需求 + 原因（R-ERR-04）。
 * 与 Critic 同口径（节点之间不互相 import，故此处保留一份等价实现）。
 */
function loadFeaturesFile(blackboard: Blackboard): {
  features: Feature[];
  issue: string | null;
} {
  const file = `design/${DESIGN_FEATURES_FILE}`;
  const text = blackboard.readFile('designer', DESIGN_FEATURES_FILE);
  if (text === null) return { features: [], issue: `${file} 缺失` };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { features: [], issue: `${file} 不是合法 JSON（${reason}）` };
  }
  const parsed = FeaturesFileSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    return { features: [], issue: `${file} 校验失败（${detail}）` };
  }
  return { features: parsed.data.features, issue: null };
}

/** 架构 §3：final-report.md 的正文（纯函数，除注入的 blackboard 外无外部依赖）。 */
export function buildFinalReport(input: FinalizeInput): string {
  const { blackboard, round } = input;

  const { features, issue: featuresIssue } = loadFeaturesFile(blackboard);
  const gaps = featuresIssue === null ? input.gaps : [...input.gaps, `${featuresIssue}：PRD 需求与引用覆盖率按 0 条计算`];
  const insightsMarkdown = blackboard.readFile('analyst', INSIGHTS_FILE) ?? '';
  const insightCitations = parseInsightCitations(insightsMarkdown);

  const reviewRows = blackboard.readJsonl<unknown>('scout', REVIEWS_FILE);
  const reviews = reviewRows.flatMap((row) => {
    const parsed = ReviewSchema.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });
  const reviewSourceIds = new Set(reviews.map((review) => review.sourceId));
  const coverage = computeCitationCoverage({ features, insightsMarkdown, reviewSourceIds });

  const deliverables = listDeliverables(blackboard, round);
  const reviewMarkdown = blackboard.readFile('critic', nodeOutputFile('critic', round));
  // M5.5-1：数据中台事实（快照存在才成段；数字由语义层产出，不是模型自报）
  const marketRaw = blackboard.readJsonOf('analyst', MARKET_FILE);
  const market = marketRaw === null ? null : MarketSnapshotSchema.safeParse(marketRaw);
  const marketFacts = market !== null && market.success ? market.data.facts.length : 0;

  const lines: string[] = [
    `# 最终报告：${input.topic}`,
    '',
    `> 状态：${input.degraded ? 'degraded' : 'ok'} ｜ 任务：${input.taskId} ｜ 设计轮次：r${round} ｜ 生成方式：FINALIZING 代码节点（不调用模型） ｜ 生成时间：${new Date(input.clock.now()).toISOString()}`,
    '',
    '## 一、交付物清单',
    '',
    '| 产物 | 路径 | 状态 |',
    '|---|---|---|',
    ...deliverables.map(
      (item) => `| ${item.label} | \`${item.relativePath}\` | ${item.exists ? '已产出' : '缺失'} |`,
    ),
    '',
    '## 二、结论摘要',
    '',
    `- 原始评论：${reviews.length} 条（模拟数据集，见 data/dataset-manifest.json）`,
    `- 代码聚类 → 洞察：${insightCitations.size} 条洞察进报告`,
    `- PRD 需求：${features.length} 条；已溯源 ${coverage.coveredClaims}/${coverage.totalClaims}，引用覆盖率 ${(coverage.ratio * 100).toFixed(1)}%`,
    ...(market !== null && market.success ? [`- 数据中台事实：${marketFacts} 项认证指标（语义层受控口径）`] : []),
    '',
    '## 三、可溯源引用',
    '',
  ];

  if (insightCitations.size === 0) {
    lines.push('（无可用洞察引用）', '');
  } else {
    lines.push('### 洞察 → 原始评论', '');
    for (const [insightId, sourceIds] of insightCitations) {
      lines.push(`- ${insightId} → ${sourceIds.join('、')}`);
    }
    lines.push('');
  }

  if (features.length > 0) {
    lines.push('### 需求 → 洞察', '');
    for (const feature of features) {
      const sources = feature.insightIds.length === 0 ? '（无引用）' : feature.insightIds.join('、');
      lines.push(`- ${feature.id} ${feature.name}（${feature.priority}）→ ${sources}`);
    }
    lines.push('');
  }

  if (market !== null && market.success) {
    lines.push(renderMarketMarkdown(market.data), '');
  }

  lines.push('## 四、缺口清单', '');
  if (gaps.length === 0) {
    lines.push('（无）', '');
  } else {
    for (const gap of gaps) lines.push(`- ${gap}`);
    lines.push('');
  }

  if (input.degraded) {
    lines.push('## 五、评审意见附录', '');
    if (reviewMarkdown === null) {
      lines.push('（评审报告缺失）', '');
    } else {
      lines.push('> 以下为最后一轮评审原文，供人工复核：', '', reviewMarkdown, '');
    }
  }

  lines.push(
    '## 免责声明',
    '',
    '本报告由 AI 生成，数据为模拟/演示用途，不代表真实市场调研；功效类宣称需经合规审核后使用。',
    '',
  );

  return lines.join('\n');
}

/** 写盘入口（唯一被允许在任务根写最终报告的节点）。 */
export function finalizeTask(input: FinalizeInput): string {
  const markdown = buildFinalReport(input);
  input.blackboard.writeFile('finalize', FINAL_REPORT_FILE, markdown);
  return markdown;
}
