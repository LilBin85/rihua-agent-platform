import type { NodeSessionMeta } from '../../core/inspect';
import type { CustomSkillInjection } from '../../contracts/agent-settings';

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

export interface ManagedMcpServer {
  name: string;
  type: 'stdio' | 'http';
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabled: boolean;
  description?: string;
}

export interface ManagedSkill {
  id: string;
  name: string;
  content: string;
  nodes: ManagedSkillNode[];
}

export interface AgentSettings {
  mcpServers: ManagedMcpServer[];
  skills: ManagedSkill[];
}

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

export interface SemanticDoc {
  synthetic: boolean;
  source: string;
  metrics: {
    name: string;
    label: string;
    description: string;
    expression: string;
    columns: string[];
    unit: string;
    aliases: string[];
    dimensions: string[];
    certified: boolean;
    table: string;
    time: { column: string; granularities: string[]; default: string };
  }[];
  dimensions: {
    name: string;
    label: string;
    table: string;
    identifier: string;
    join: { factKey: string; dimKey: string };
    timeKey: boolean;
  }[];
  roles: { name: string; label: string; metrics: string[]; scope: { dimension: string; values: string[] }[] }[];
}

export interface TableStat {
  table: string;
  rows: number;
  columns: { name: string; type: string }[];
  sample: Record<string, unknown>[];
  nullRate?: { column: string; ratio: number };
}

export interface WarehouseStats {
  available: boolean;
  note?: string;
  tables: TableStat[];
  dateRange?: { min: string; max: string };
}

export interface MetricUsage {
  totalAnswers: number;
  byMetric: { name: string; count: number }[];
}

/** 展示层聚合（第七轮）：图上数字的统计范围必须与实际口径一致（scopeNote 随图展示）。 */
export interface OverviewMetricRef {
  metric: string;
  label: string;
  unit: string;
}

export interface OverviewSeries {
  label: string;
  values: number[];
}

export interface DataOverview {
  available: boolean;
  note?: string;
  scopeNote: string;
  range: { start: string; end: string };
  radar: { dimensions: OverviewMetricRef[]; series: OverviewSeries[] };
  trend: { metric: string; label: string; unit: string; periods: string[]; series: OverviewSeries[] };
}

export interface DataPlatform {
  semantic: SemanticDoc;
  warehouse: WarehouseStats;
  usage: MetricUsage;
  overview: DataOverview;
}

export async function fetchDataPlatform(): Promise<DataPlatform> {
  return fetchJson('/api/data-platform');
}
