import type { Blackboard } from '../../core/blackboard.js';
import { INSIGHTS_FILE, PLAN_FILE } from './constants.js';
import { ResearchPlanSchema } from './types.js';

/**
 * rihua 的会话轮次摘要（M5.5-3）：把本轮调研压缩成"品类 + 前两条洞察"。
 *
 * 为什么要摘要而不是引用整份报告：下一轮的 prompt 预算有限，
 * 且报告正文动辄数千字，塞进下一轮只会把关键信息挤出去（确定性取舍，R-MEM-07 同源）。
 */

export interface RiHuaTurnSummary {
  summary: string;
  facts: Record<string, string | number>;
}

const INSIGHT_LINE = /^-\s+\*\*([^*]+)\*\*\s*(?:（[^）]*）)?\s*(.*?)\s*—— 引用：/;

function firstInsights(markdown: string, limit: number): string[] {
  const statements: string[] = [];
  for (const line of markdown.split('\n')) {
    const match = INSIGHT_LINE.exec(line.trim());
    if (match === null || match[2] === undefined || match[2].trim().length === 0) continue;
    statements.push(match[2].trim());
    if (statements.length >= limit) break;
  }
  return statements;
}

export function summarizeRiHuaTurn(
  blackboard: Blackboard,
  state: { state: string },
): RiHuaTurnSummary {
  const plan = ResearchPlanSchema.safeParse(blackboard.readJsonOf('plan', PLAN_FILE));
  const category = plan.success ? plan.data.scope.category : '';
  const facts: Record<string, string | number> = {};
  if (category.length > 0) facts.category = category;
  if (state.state !== 'DONE') facts.status = state.state;

  // 澄清/失败轮：没有洞察可摘，只记品类与状态（下一轮仍能据此避免重复澄清）
  const insights = blackboard.readFile('analyst', INSIGHTS_FILE);
  const statements = insights === null ? [] : firstInsights(insights, 2);
  const summary =
    statements.length > 0
      ? `调研「${category}」：${statements.join('；')}`
      : state.state === 'DONE'
        ? `调研「${category}」已完成，未提取到洞摘要`
        : `调研「${category}」未完成（${state.state}）`;

  return { summary: summary.slice(0, 400), facts };
}