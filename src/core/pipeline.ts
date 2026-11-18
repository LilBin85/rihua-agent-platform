import type { Budget } from './constants.js';
import type { NodeName, StateName } from './types.js';

/**
 * 一条流水线的编排布局（M4-1：由 chatbi 这个第二用例逼出来的 core 接口修正，R-LAY-07）。
 *
 * M3 之前 core 的 blackboard 通过 `NODE_WRITE_DIR` / `TASK_SUBDIRS` 直接认识 rihua 的
 * 任务目录与节点名；chatbi 的目录与节点不同，因此把「布局」改为装配期注入：
 * core 只负责按映射落盘，不再持有任何一条流水线的业务目录。
 */
export interface PipelineLayout {
  /** 建任务时一次建齐的子目录（架构 §8.1 的六区由各流水线自己定义）。 */
  taskSubdirs: readonly string[];
  /** 节点 → 自己的写区，'.' 表示任务根目录（单写者约束的落点）。 */
  nodeWriteDir: Readonly<Record<NodeName, string>>;
  /** 任务初始状态（INIT / ASKED ...）。 */
  initialState: StateName;
  /** 终态：续跑时无事可做直接返回。 */
  terminalStates: readonly StateName[];
}

/** 节点预算表：节点名是本流水线的编排词汇，因此由流水线注入而不是 core 内置。 */
export type NodeBudgets = Readonly<Record<NodeName, Budget>>;
