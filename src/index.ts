/**
 * 唯一应用入口（架构 / 蓝图 §2）。
 *
 * M1-B 装配假 Plan + 假 Scout；M1-D 起 Scout 换成真 agent loop（智谱 provider）。
 * 手工跑法：`pnpm dev --topic "洗衣凝珠在年轻家庭市场的产品机会"`。
 * M4 起在此注册 chatbi。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listReviews as queryReviews } from './mcp/rihua-data/data-source.js';
import { MemoryStore } from './pipelines/rihua/memory/store.js';
import { createMemoryWriter } from './pipelines/rihua/memory/writer.js';
import {
  createDryRunProvider,
  createZhipuProvider,
  loadZhipuConfig,
  ProviderNotConfiguredError,
} from './pipelines/rihua/models.js';
import { createAnalystNode } from './pipelines/rihua/nodes/analyst.js';
import { createCriticNode } from './pipelines/rihua/nodes/critic.js';
import { createDesignerNode } from './pipelines/rihua/nodes/designer.js';
import { createPlanNode } from './pipelines/rihua/nodes/plan.js';
import { createScoutNode, type ScoutToolset } from './pipelines/rihua/nodes/scout.js';
import { runResearch, type NodeDefinition } from './pipelines/rihua/state-machine.js';
import type { TaskState } from './pipelines/rihua/types.js';

/** 运行期产物统一落在仓库根的 tasks/（R-LAY-05）；长期记忆也在其下 _memory/（裁决 #17）。 */
const TASKS_ROOT = path.resolve(process.cwd(), 'tasks');

const USAGE =
  '用法：pnpm dev --topic "<调研命题>" [--task-id <id>] [--dry-run]\n' +
  '  --dry-run  用确定性 provider 跑通链路，不调用真实模型、零成本';

function readFlag(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index === -1) return undefined;
  return argv[index + 1];
}

/** 任务 id = 命题 slug + 命题哈希前 8 位（纪律第 14 章裁决 #13）。 */
function deriveTaskId(topic: string): string {
  const slug = topic.replace(/[^\p{Script=Han}\w]+/gu, '-').replace(/^-|-$/g, '').slice(0, 40);
  const digest = createHash('sha1').update(topic).digest('hex').slice(0, 8);
  return slug.length > 0 ? `${slug}-${digest}` : `task-${digest}`;
}

/** 装配层：mcp-rihua-data 的查询结果与 Scout 工具集结构一致，直接透传（节点不依赖 mcp）。 */
function createDatasetToolset(): ScoutToolset {
  return { listReviews: queryReviews };
}

/** 本地 .env 只在存在时加载；键值由 Node 读进 process.env，不经过仓库（R-ENV-03）。 */
function loadLocalEnv(): void {
  const envPath = path.resolve(process.cwd(), '.env');
  if (fs.existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }
}

export async function bootstrap(argv: readonly string[]): Promise<TaskState | null> {
  const topic = readFlag(argv, '--topic');
  // 空命题在 CLI 层直接拒绝：不再让下游 Zod 校验兜底后留下空任务目录
  if (topic === undefined || topic.trim().length === 0) return null;

  // --dry-run：用确定性 provider 跑通链路，不联网、零成本（门禁演示与自检用）
  const dryRun = argv.includes('--dry-run');
  if (!dryRun) loadLocalEnv();
  const provider = dryRun ? createDryRunProvider() : createZhipuProvider(loadZhipuConfig(process.env));

  // M2.5：Plan 召回与 DONE 后写入共用同一个 store（tasks/_memory/rihua/，运行期目录，缺省为空）
  const memoryStore = new MemoryStore(TASKS_ROOT, 'rihua');
  const nodes: NodeDefinition[] = [
    createPlanNode({ provider, memoryStore }),
    createScoutNode({ provider, toolset: createDatasetToolset() }),
    createAnalystNode({ provider }),
    createDesignerNode({ provider }),
    createCriticNode({ provider }),
  ];

  return runResearch({
    rootDir: TASKS_ROOT,
    taskId: readFlag(argv, '--task-id') ?? deriveTaskId(topic),
    topic,
    nodes,
    memoryWriter: createMemoryWriter({ provider, store: memoryStore }),
  });
}

/** 作为脚本直接执行时才跑（被测试 import 时保持无副作用）。 */
function isDirectRun(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && path.resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectRun()) {
  try {
    const state = await bootstrap(process.argv.slice(2));
    if (state === null) {
      process.stderr.write(`${USAGE}\n`);
    } else {
      process.stdout.write(`taskId=${state.taskId} state=${state.state}\n`);
    }
  } catch (error) {
    if (error instanceof ProviderNotConfiguredError) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    } else {
      throw error;
    }
  }
}

export { runResearch, createPlanNode, createScoutNode, deriveTaskId };
