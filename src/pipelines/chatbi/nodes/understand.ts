import type { Blackboard, Clock } from '../../../core/blackboard.js';
import type { Ledger } from '../../../core/ledger.js';
import { runLlmNode } from '../../../core/llm-node.js';
import type { LlmProvider, NodeOutput } from '../../../core/types.js';
import { DATA_MAX_DATE, UNDERSTANDING_FILE } from '../constants.js';
import { UnderstandingSchema, type MetricCatalogItem, type Understanding } from '../types.js';

/** UNDERSTANDING：单次 LLM 调用 + Zod 校验（R-NOD-01），只做指标/维度/时间/过滤的选择。 */

export interface UnderstandDeps {
  provider: LlmProvider;
  ledger: Ledger;
  clock: Clock;
  blackboard: Blackboard;
}

function catalogText(catalog: readonly MetricCatalogItem[]): string {
  return catalog
    .map(
      (metric) =>
        `- ${metric.name}（${metric.label}）：${metric.description}；维度=${metric.dimensions.join('/')}；时间粒度=${metric.time.granularities.join('/')}`,
    )
    .join('\n');
}

export async function runUnderstand(
  deps: UnderstandDeps,
  question: string,
  catalog: readonly MetricCatalogItem[],
): Promise<NodeOutput<Understanding>> {
  const system = [
    '你是智能问数流水线的理解节点。',
    '把用户问题解析成结构化请求：只选择指标字典里已认证的指标与维度，不要发明指标，也不要写 SQL。',
    `数据截止日：${DATA_MAX_DATE}；相对时间（如「最近三个月」）以该日期为锚点。`,
    '可用指标：',
    catalogText(catalog),
    '规则：',
    '1. metric 必须取上面列表中的 name；无法确定指标或问题有歧义时，intent=clarify 且 confidence < 0.7。',
    '2. dimensions 只能取该指标支持的维度；需要按时间看趋势时设置 granularity（如 month）。',
    '3. timeRange 用 YYYY-MM-DD；用户没给时间就用 2025 全年。',
    '4. filters 只用于问题里明确提到的取值（如某个品类/区域），不确定就不要加。',
    '5. 用户要求「环比/同比」时设置 comparison=mom/yoy，且不要带 dimensions。',
  ].join('\n');

  const output = await runLlmNode({
    node: 'understand',
    provider: deps.provider,
    ledger: deps.ledger,
    clock: deps.clock,
    tier: 'strong',
    system,
    prompt: `用户问题：${question}`,
    schema: UnderstandingSchema,
  });

  if (output.data !== undefined) {
    deps.blackboard.writeJson('understand', UNDERSTANDING_FILE, output.data);
  }
  return output;
}
