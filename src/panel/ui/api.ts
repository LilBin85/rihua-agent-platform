import type { NodeSessionMeta } from '../../core/inspect';
import type { AgentSettingsFile, CustomSkillInjection, McpServerSetting } from '../../contracts/agent-settings';
import type { DataOverview, MetricUsage, SemanticDoc, WarehouseStats } from '../../contracts/data-platform';

/** 面板前端的 HTTP 契约：只经 HTTP/SSE 取数，不直接触碰文件系统（R-LAY-09）。 */

export async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) {
    const text = await response.text();
    throw new Error(text.trim() || `请求失败（${response.status}）：${url}`);
  }
  return (await response.json()) as T;
}

export async function fetchArtifact(taskId: string, artifactPath: string): Promise<string> {
  const url = `/api/tasks/${encodeURIComponent(taskId)}/artifact?path=${encodeURIComponent(artifactPath)}`;
  const response = await fetch(url);
  const text = await response.text();
  if (!response.ok) throw new Error(text.trim());
  return text;
}

export interface TaskSessionsResponse {
  taskId: string;
  sessions: NodeSessionMeta[];
}

/** M7-6：获取任务内节点 Pi Session 的安全元数据（只含统计摘要，不含原始对话或工具正文）。 */
export function fetchTaskSessions(taskId: string): Promise<TaskSessionsResponse> {
  return fetchJson(`/api/tasks/${encodeURIComponent(taskId)}/sessions`);
}

/**
 * 按顺序尝试多个候选路径，返回第一个存在的产物；全都不存在返回 null。
 *
 * 为什么需要它：不同流水线的产物位置不同——rihua 通过 checkpoint 记录产出路径，
 * 而 chatbi 是线性流程、不写 checkpoint（没有节点循环），答案固定在 `answer/result.json`。
 * 面板必须同时兼容两种，否则"从 checkpoint 找答案"会让 chatbi 的答案永远找不到。
 */
export async function fetchFirstArtifact(
  taskId: string,
  paths: readonly string[],
): Promise<string | null> {
  for (const candidate of paths) {
    try {
      return await fetchArtifact(taskId, candidate);
    } catch {
      // 该候选不存在，试下一个
    }
  }
  return null;
}

/**
 * 发起任务（后端 spawn CLI 子进程），返回 taskId 供立刻跟踪。
 * `sessionId` 存在时，CLI 会带上同一会话最近几轮上文（M5.5-3 追问）。
 */
export async function dispatchTask(
  mode: 'chatbi' | 'rihua' | 'auto',
  input: string,
  dryRun: boolean,
  sessionId?: string,
): Promise<string> {
  const body = await fetchJson<{ taskId: string }>('/api/dispatch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode, input, dryRun, ...(sessionId === undefined ? {} : { sessionId }) }),
  });
  return body.taskId;
}

/** 删除整段对话；由后端按会话归属选择任务，不信任客户端提交任务列表。 */
export async function deleteSession(conversationId: string): Promise<void> {
  const response = await fetch(`/api/conversations/${encodeURIComponent(conversationId)}`, { method: 'DELETE' });
  if (!response.ok) {
    const body = (await response.json()) as { error?: string };
    throw new Error(body.error ?? `删除失败（${response.status}）`);
  }
}

export type ManagedSkillNode = CustomSkillInjection['nodes'][number];
/** 以下三个视图模型直接派生自设置契约（ADR 0013），前端不再维护第二套形状。 */
export type ManagedMcpServer = McpServerSetting;
export type ManagedSkill = CustomSkillInjection;
export type AgentSettings = AgentSettingsFile;

export function fetchAgentSettings(): Promise<AgentSettings> {
  return fetchJson('/api/agent-settings');
}

export function addManagedMcp(server: ManagedMcpServer): Promise<AgentSettings> {
  return fetchJson('/api/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(server) });
}

export function deleteManagedMcp(name: string): Promise<AgentSettings> {
  return fetchJson(`/api/mcp/${encodeURIComponent(name)}`, { method: 'DELETE' });
}

export function addManagedSkill(skill: ManagedSkill): Promise<AgentSettings> {
  return fetchJson('/api/skills', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(skill) });
}

export function deleteManagedSkill(id: string): Promise<AgentSettings> {
  return fetchJson(`/api/skills/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** 数据中台的读模型形状由 `contracts/data-platform.ts` 定义（唯一真源），这里只做再导出。 */
export type {
  DataOverview,
  MetricUsage,
  OverviewMetricRef,
  OverviewSeries,
  SemanticDoc,
  TableStat,
  WarehouseStats,
} from '../../contracts/data-platform';

export interface DataPlatform {
  semantic: SemanticDoc;
  warehouse: WarehouseStats;
  usage: MetricUsage;
  overview: DataOverview;
}

export async function fetchDataPlatform(): Promise<DataPlatform> {
  return fetchJson('/api/data-platform');
}
