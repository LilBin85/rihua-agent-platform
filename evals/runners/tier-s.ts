import type { LlmProvider } from '../../src/core/types.js';
import { MemoryStore } from '../../src/memory/index.js';
import { runSupervisorTask, type SupervisorRunResult } from '../../src/supervisor/index.js';
import { EVAL_CONFIG, evalTaskId } from './harness.js';

/** S 档长期记忆存储子目录名（与旧版 rihua-eval-c 隔离）。 */
export const TIER_S_MEMORY_PIPELINE = 'supervisor-eval-s';

export interface TierSOptions {
  readonly tasksRoot: string;
  readonly memoryStoreRoot: string;
  /** 评测入口重试时使用的任务目录标识；缺省 evalTaskId('S')。 */
  readonly taskId?: string;
}

/** S 档（M9 Supervisor-Subagent）：主控编排调度专职子 Agent 完成评论采集、分析与 PRD 交付。 */
export async function runTierS(
  provider: LlmProvider,
  dryRun: boolean,
  options: TierSOptions,
): Promise<SupervisorRunResult> {
  const memoryStore = new MemoryStore(options.memoryStoreRoot, TIER_S_MEMORY_PIPELINE);
  return await runSupervisorTask({
    input: EVAL_CONFIG.topic,
    tasksDir: options.tasksRoot,
    taskId: options.taskId ?? evalTaskId('S'),
    provider,
    dryRun,
    reviewTargetCount: EVAL_CONFIG.targetReviewCount,
    enableMemory: true,
    memoryStore,
  });
}
