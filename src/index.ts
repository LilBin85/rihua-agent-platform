/**
 * 唯一应用入口（架构 / 蓝图 §2）。
 *
 * M1-B 在 bootstrap 里装配 rihua 流水线（假 Plan + 假 Scout），
 * 手工跑法：`pnpm dev --topic "洗衣凝珠在年轻家庭市场的产品机会"`。
 * M1-D 把假 Scout 换成真 agent loop；M4 起在此注册 chatbi。
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPlanNode } from './pipelines/rihua/nodes/plan.js';
import { createFakeScoutNode } from './pipelines/rihua/nodes/scout.js';
import { runResearch, type NodeDefinition } from './pipelines/rihua/state-machine.js';
import type { TaskState } from './pipelines/rihua/types.js';

/** 运行期产物统一落在仓库根的 tasks/（R-LAY-05）。 */
const TASKS_DIR = 'tasks';

const USAGE = '用法：pnpm dev --topic "<调研命题>" [--task-id <id>]';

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

export async function bootstrap(argv: readonly string[]): Promise<TaskState | null> {
  const topic = readFlag(argv, '--topic');
  if (topic === undefined) return null;

  const nodes: NodeDefinition[] = [createPlanNode(), createFakeScoutNode()];
  return runResearch({
    rootDir: path.resolve(process.cwd(), TASKS_DIR),
    taskId: readFlag(argv, '--task-id') ?? deriveTaskId(topic),
    topic,
    nodes,
  });
}

/** 作为脚本直接执行时才跑（被测试 import 时保持无副作用）。 */
function isDirectRun(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && path.resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectRun()) {
  const state = await bootstrap(process.argv.slice(2));
  if (state === null) {
    process.stderr.write(`${USAGE}\n`);
  } else {
    process.stdout.write(`taskId=${state.taskId} state=${state.state}\n`);
  }
}

export { runResearch, createPlanNode, createFakeScoutNode, deriveTaskId };
