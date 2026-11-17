import type { Clock } from '../../src/pipelines/rihua/blackboard.js';

/** 确定性时钟基准：所有需要可复现时间的用例共用它。 */
export const CLOCK_BASE = 1_700_000_000_000;

/** 确定性时钟：每次 now() 前进 10ms，让 latencyMs 与事件 ts 可复现。 */
export function fakeClock(start = CLOCK_BASE): Clock {
  let current = start;
  return {
    now: () => {
      current += 10;
      return current;
    },
  };
}
