import { z } from 'zod';
import type { Blackboard, Clock } from '../../../core/blackboard.js';
import type { Ledger } from '../../../core/ledger.js';
import { runLlmNode } from '../../../core/llm-node.js';
import type { LlmProvider, NodeOutput } from '../../../core/types.js';
import { ARBITRATE_SYSTEM_PROMPT, ARBITRATION_FILE, CHATBI_ARBITRATION_MIN_CONFIDENCE } from '../constants.js';
import {
  ArbitrationSchema,
  type ArbitrationCandidate,
  type ArbitrationRecord,
  type MetricCatalogItem,
} from '../types.js';

/**
 * 口径裁决节点（M5-3，单次 LLM + Zod 校验，R-NOD-01）：
 * 输入是代码算好的候选集，输出只允许是某个候选 + 置信度 + 理由；
 * 结论连同候选、时间、档位一起落 `arbitration/arbitration.json`，作为裁决建议与审计记录。
 */

export interface ArbitrateDeps {
  provider: LlmProvider;
  ledger: Ledger;
  clock: Clock;
  blackboard: Blackboard;
}

function candidateOf(metric: MetricCatalogItem): ArbitrationCandidate {
  return {
    name: metric.name,
    label: metric.label,
    description: metric.description,
    unit: metric.unit,
    aliases: metric.aliases ?? [],
  };
}

function promptOf(question: string, candidates: readonly ArbitrationCandidate[]): string {
  return [
    `用户问题：${question}`,
    '候选口径：',
    ...candidates.map(
      (candidate) =>
        `- ${candidate.name}（${candidate.label}，${candidate.unit}）：${candidate.description}；别名=${candidate.aliases.join('/') || '无'}`,
    ),
  ].join('\n');
}

export async function runArbitration(
  deps: ArbitrateDeps,
  question: string,
  candidates: readonly MetricCatalogItem[],
): Promise<NodeOutput<ArbitrationRecord>> {
  const candidateNames = candidates.map((candidate) => candidate.name) as [string, ...string[]];
  const schema = ArbitrationSchema.extend({ metric: z.enum(candidateNames) });

  const output = await runLlmNode({
    node: 'arbitrate',
    provider: deps.provider,
    ledger: deps.ledger,
    clock: deps.clock,
    tier: 'strong',
    system: ARBITRATE_SYSTEM_PROMPT,
    prompt: promptOf(question, candidates.map(candidateOf)),
    schema,
  });

  const arbitration = output.data;
  if (arbitration === undefined) {
    // 模型三轮都没给出合法裁决：不臆断，交给上层按"需澄清"处理（缺口原样带上）
    return {
      node: output.node,
      status: output.status,
      usage: output.usage,
      gaps: [...(output.gaps ?? []), '口径裁决未产出合法结论：按需澄清处理'],
    };
  }

  const decision = arbitration.confidence >= CHATBI_ARBITRATION_MIN_CONFIDENCE ? 'proceed' : 'clarify';
  const record: ArbitrationRecord = {
    ...arbitration,
    question,
    decidedAt: new Date(deps.clock.now()).toISOString(),
    tier: 'strong',
    candidates: candidates.map(candidateOf),
    alternatives: candidates
      .map((candidate) => candidate.name)
      .filter((name) => name !== arbitration.metric),
    decision,
  };
  deps.blackboard.writeJson('arbitrate', ARBITRATION_FILE, record);
  return { ...output, data: record };
}
