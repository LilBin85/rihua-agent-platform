import type { NodeDefinition } from '../../src/pipelines/rihua/state-machine.js';
import { AnalystOutputSchema, CriticOutputSchema, PrdSchema } from '../../src/pipelines/rihua/types.js';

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

/** 只占位不产出的 Designer 桩：状态机 / 上游节点用例只关心自己那一站。 */
export function createStubDesignerNode(): NodeDefinition {
  return {
    name: 'designer',
    dataSchema: PrdSchema,
    run: async (ctx) => {
      const startedMs = ctx.clock.now();
      return {
        node: 'designer',
        status: 'ok',
        data: {
          title: '桩数据',
          background: '桩数据：Designer 未参与本用例',
          goals: ['桩目标'],
          nonGoals: ['桩非目标'],
          features: [],
          risks: ['桩风险'],
          metrics: ['桩指标'],
          prototypeBrief: ['桩原型'],
        },
        usage: ctx.ledger.usageOf('designer', ctx.clock.now() - startedMs),
      };
    },
  };
}
/** 只占位不产出的 Critic 桩：上游用例只关心自己那一站。 */
export function createStubCriticNode(): NodeDefinition {
  return {
    name: 'critic',
    dataSchema: CriticOutputSchema,
    run: async (ctx) => {
      const startedMs = ctx.clock.now();
      return {
        node: 'critic',
        status: 'ok',
        data: {
          review: { score: 4.5, summary: '桩数据：Critic 未参与本用例', issues: [] },
          coverage: { totalClaims: 0, coveredClaims: 0, ratio: 0, unverified: [] },
          verdict: 'pass' as const,
        },
        usage: ctx.ledger.usageOf('critic', ctx.clock.now() - startedMs),
      };
    },
  };
}