import type { Blackboard } from '../../core/blackboard.js';
import type { SessionTurn, SessionTurnDraft } from '../../core/session.js';
import { RIHUA_CATEGORIES } from './clarify.js';
import { INSIGHTS_FILE, PLAN_FILE } from './constants.js';
import { ResearchPlanSchema } from './types.js';

/**
 * rihua 的会话轮次摘要（M5.5-3 / M7-5）：把本轮调研压缩成"品类 + 前两条洞察"。
 *
 * 为什么要摘要而不是引用整份报告：下一轮的 prompt 预算有限，
 * 且报告正文动辄数千字，塞进下一轮只会把关键信息挤出去（确定性取舍，R-MEM-07 同源）。
 *
 * M7-5：DONE 轮必须由校验过的产物支撑（plan.json + insights.md），
 * 缺产物只落 `summary_unavailable`（可见、可重试），不生成空成功轮。
 */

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
): SessionTurnDraft {
  const planText = blackboard.readFile('plan', PLAN_FILE);
  let planJson: unknown = null;
  let planMalformed = false;
  if (planText !== null) {
    try {
      planJson = JSON.parse(planText) as unknown;
    } catch {
      planMalformed = true;
    }
  }
  const plan = ResearchPlanSchema.safeParse(planJson);
  const category = plan.success ? plan.data.scope.category : '';
  const insights = blackboard.readFile('analyst', INSIGHTS_FILE);
  const statements = insights === null ? [] : firstInsights(insights, 2);

  // DONE 必须能引用校验过的产物；缺什么就记进 gaps，绝不写空成功轮
  if (state.state === 'DONE') {
    const gaps: string[] = [];
    if (!plan.success) {
      gaps.push(
        planText === null
          ? `缺少 ${PLAN_FILE}`
          : planMalformed
            ? `${PLAN_FILE} 不是合法 JSON`
            : `${PLAN_FILE} 不符合 ResearchPlanSchema`,
      );
    }
    if (insights === null) gaps.push(`缺少 ${INSIGHTS_FILE}`);
    else if (statements.length === 0) gaps.push(`${INSIGHTS_FILE} 中没有可解析的洞察行`);
    if (gaps.length > 0) return { status: 'summary_unavailable', gaps };
  }

  const facts: Record<string, string | number> = {};
  if (category.length > 0) facts.category = category;
  if (state.state !== 'DONE') facts.status = state.state;

  // 澄清/失败轮没有洞察可摘，只记品类与状态（下一轮仍能据此避免重复澄清）
  const summary =
    statements.length > 0
      ? `调研「${category}」：${statements.join('；')}`
      : `调研「${category}」未完成（${state.state}）`;

  return { status: 'ok', summary: summary.slice(0, 400), facts };
}

function knownCategory(value: unknown): string | undefined {
  return typeof value === 'string' ? RIHUA_CATEGORIES.find((category) => category === value) : undefined;
}

/** 查数轮的 facts.filters 形如 `category=洗衣凝珠;region=华东`（多值用 / 分隔）。 */
function categoryFromFilters(filters: unknown): string | undefined {
  if (typeof filters !== 'string') return undefined;
  for (const pair of filters.split(';')) {
    const [dimension, values] = pair.split('=');
    if (dimension !== 'category' || values === undefined) continue;
    for (const candidate of values.split('/')) {
      const found = knownCategory(candidate);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/**
 * 跨轮、跨流水线推断"已经被确定的品类"（M5.5-3 追问的补强）：
 * 调研追问常常不再重复说品类（"为什么最高"），但会话里往往已经定过——
 * 之前只看最近一轮，因此"调研提到品类 → 中途问了个数 → 再追问原因"会重复澄清。
 * 从最近一轮往回找，三种来源按可靠性排序：
 *   ① 调研轮的 facts.category；
 *   ② 查数轮的品类过滤条件（facts.filters 里的 `category=…`）；
 *   ③ 该轮用户原话里明确提到的品类名。
 * 都找不到返回 undefined —— 交给澄清，不猜（R-ERR-03）。
 */
export function inferPriorCategory(turns: readonly SessionTurn[]): string | undefined {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (turn === undefined) continue;
    const fromFact = knownCategory(turn.facts?.category);
    if (fromFact !== undefined) return fromFact;
    const fromFilter = categoryFromFilters(turn.facts?.filters);
    if (fromFilter !== undefined) return fromFilter;
    const fromInput = RIHUA_CATEGORIES.find((category) => turn.input.includes(category));
    if (fromInput !== undefined) return fromInput;
  }
  return undefined;
}
