import type { NodeDefinition } from '../../src/pipelines/rihua/state-machine.js';
import { AnalystOutputSchema } from '../../src/pipelines/rihua/types.js';

/**
 * 只占位不产出的 Analyst 桩：状态机 / Scout / Plan 的用例只关心自己那一站，
 * 不加载真实聚类与模型调用（真实 Analyst 用例在 analyst.test.ts）。
 */
export function createStubAnalystNode(): NodeDefinition {
  return {
    name: 'analyst',
    dataSchema: AnalystOutputSchema,
    run: async (ctx) => {
      const startedMs = ctx.clock.now();
      return {
        node: 'analyst',
        status: 'ok',
        data: { clusters: [], insights: { summary: '桩数据：Analyst 未参与本用例', insights: [] } },
        usage: ctx.ledger.usageOf('analyst', ctx.clock.now() - startedMs),
      };
    },
  };
}
