import { runResearch } from '../../src/pipelines/rihua/state-machine.js';
import { createAnalystNode } from '../../src/pipelines/rihua/nodes/analyst.js';
import { createCriticNode } from '../../src/pipelines/rihua/nodes/critic.js';
import { createDesignerNode } from '../../src/pipelines/rihua/nodes/designer.js';
import { createPlanNode } from '../../src/pipelines/rihua/nodes/plan.js';
import { createScoutNode, type ScoutToolset } from '../../src/pipelines/rihua/nodes/scout.js';
import { listReviews as queryReviews } from '../../src/mcp/rihua-data/data-source.js';
import { MemoryStore } from '../../src/pipelines/rihua/memory/store.js';
import type { TaskState } from '../../src/pipelines/rihua/types.js';
import type { LlmProvider } from '../../src/core/types.js';
import { EVAL_CONFIG, evalTaskId } from './harness.js';

function createDatasetToolset(): ScoutToolset {
  return { listReviews: queryReviews };
}

export interface TierCOptions {
  tasksRoot: string;
  memoryStoreRoot: string;
  /** 评测入口重试时使用的任务目录标识；缺省 evalTaskId('C')。 */
  taskId?: string;
}

/** C 档（本作品）：workflow 骨架 plan → scout → analyst → designer → critic，采集环节为 Scout agent loop。 */
export async function runTierC(provider: LlmProvider, options: TierCOptions): Promise<TaskState> {
  const memoryStore = new MemoryStore(options.memoryStoreRoot, 'rihua-eval-c');
  return runResearch({
    rootDir: options.tasksRoot,
    taskId: options.taskId ?? evalTaskId('C'),
    topic: EVAL_CONFIG.topic,
    nodes: [
      createPlanNode({ provider, memoryStore }),
      createScoutNode({ provider, toolset: createDatasetToolset() }),
      createAnalystNode({ provider }),
      createDesignerNode({ provider }),
      createCriticNode({ provider }),
    ],
  });
}
