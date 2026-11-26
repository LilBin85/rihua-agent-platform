import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  EVENTS_FILE,
  LEDGER_FILE,
  REQUESTS_FILE,
  STATE_FILE,
  TRACE_FILE,
} from '../core/constants.js';
import {
  ArtifactPathError,
  listTasks,
  readArtifact,
  readTaskSessions,
  readTaskSnapshot,
  type TaskSummary,
} from '../core/inspect.js';
import {
  SessionBusyError,
  acquireSessionLockSync,
  hasSessionStore,
  isValidSessionId,
  listSessionIds,
  readSessionTurns,
  sessionDirectoryOf,
} from '../core/session.js';
import { TaskLockError, type TaskLockHandle } from '../core/harness/task-lock.js';
import { DEFAULT_SETTINGS_FILE, readJsonDocument, writeJsonDocument } from '../core/agent-settings.js';
import { z } from 'zod';
import {
  assertRemovablePath,
  deleteConversationStore,
  deleteTask,
  deleteTaskTranscripts,
  dispatchTask,
  readDataOverview,
  readMetricUsage,
  readSemanticDoc,
  readWarehouseStats,
  taskTranscriptsDirOf,
  type DispatchMode,
} from './workbench.js';

/**
 * 观测面板服务（M5-5 / M5 整改）：只读接口 + SSE + 工作台（发起任务、数据中台）。
 *
 * - 观测数据全部来自 core/inspect.ts（任务产物只读）；
 * - 发起任务 = spawn 既有 CLI 子进程（进程解耦，R-LAY-09：不 import pipelines）；
 * - 数据中台 = workbench.ts 只读语义层 YAML 与 DuckDB 统计（不 import mcp/*）。
 *
 * 为什么观测是"文件尾随"而不是事件总线：唯一事实源已经是 tasks/<id>/{state,events,ledger}
 * （裁决 #10）；面板进程与任务进程可以完全分离，不需要在新进程里重放编排。
 */

/** 固定端口：本地单用户演示，不做配置开关（R-SIM-02）；占用时启动期明确报错。 */
export const PANEL_PORT = 4321;

/** 前端构建产物目录（vite.config.ts 的 outDir）。 */
export const PANEL_DIST_DIR = path.resolve(import.meta.dirname, 'dist');

const DEFAULT_POLL_INTERVAL_MS = 1_000;

/** 已发起但任务目录迟迟不出现（CLI 起不来）时，SSE 最多等这么久再明确报错并断开。 */
const TASK_APPEAR_TIMEOUT_MS = 30_000;
const BUILTIN_SKILL_NAMES = ['rihua-category-knowledge', 'review-analysis-method', 'prd-writing-standard', 'ad-law-compliance'];
const CUSTOM_SKILL_NODES = ['plan', 'scout', 'analyst', 'designer', 'critic'] as const;
const safeName = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const mcpServerSchema = z.discriminatedUnion('type', [
  z.object({
    name: safeName,
    type: z.literal('stdio'),
    command: z.string().min(1).max(512),
    args: z.array(z.string().max(2048)).max(32).optional(),
    cwd: z.string().min(1).max(1024).optional(),
    env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(2048)).optional(),
    enabled: z.boolean().default(true),
    description: z.string().max(500).optional(),
  }),
  z.object({
    name: safeName,
    type: z.literal('http'),
    url: z.string().url().refine((value) => /^https?:\/\//i.test(value)),
    headers: z.record(z.string().min(1).max(128), z.string().min(1).max(2048)).optional(),
    enabled: z.boolean().default(true),
    description: z.string().max(500).optional(),
  }),
]);
const customSkillSchema = z.object({
  id: safeName,
  name: z.string().min(1).max(120),
  content: z.string().trim().min(1).max(64 * 1024),
  nodes: z.array(z.enum(CUSTOM_SKILL_NODES)).min(1).max(CUSTOM_SKILL_NODES.length),
});
const settingsSchema = z.object({ mcpServers: z.array(mcpServerSchema).max(32), skills: z.array(customSkillSchema).max(64) }).superRefine((settings, context) => {
  const mcpNames = new Set<string>();
  for (const server of settings.mcpServers) {
    const credentials = server.type === 'stdio' ? Object.entries(server.env ?? {}) : Object.entries(server.headers ?? {});
    for (const [key, value] of credentials) {
      const validReference = server.type === 'http' && /^authorization$/i.test(key)
        ? /^(?:Bearer )?\$\{[A-Za-z_][A-Za-z0-9_]*\}$/i.test(value)
        : /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(value);
      if (!validReference) context.addIssue({ code: 'custom', message: `MCP 环境变量/请求头 ${key} 必须使用环境变量引用` });
    }
    if (server.type === 'http') {
      const target = new URL(server.url);
      if (target.username || target.password) context.addIssue({ code: 'custom', message: 'MCP URL 不得嵌入用户名或密码' });
      for (const [key, value] of target.searchParams) {
        if (!/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(value)) {
          context.addIssue({ code: 'custom', message: `MCP URL query 参数 ${key} 必须使用环境变量引用` });
        }
      }
    }
  }
  for (const server of settings.mcpServers) {
    if (mcpNames.has(server.name)) context.addIssue({ code: 'custom', message: `重复的 MCP 名称：${server.name}` });
    mcpNames.add(server.name);
  }
  const skillIds = new Set<string>();
  for (const skill of settings.skills) {
    if (skillIds.has(skill.id)) context.addIssue({ code: 'custom', message: `重复的 Skill 标识：${skill.id}` });
    if (BUILTIN_SKILL_NAMES.includes(skill.id as (typeof BUILTIN_SKILL_NAMES)[number]) || BUILTIN_SKILL_NAMES.includes(skill.name as (typeof BUILTIN_SKILL_NAMES)[number])) {
      context.addIssue({ code: 'custom', message: `不能覆盖内置 Skill：${skill.id}` });
    }
    skillIds.add(skill.id);
  }
});
type PanelAgentSettings = z.infer<typeof settingsSchema>;

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

export interface PanelServerOptions {
  /** 任务根目录，默认仓库根 tasks/。 */
  rootDir?: string;
  /** 前端产物目录，默认 src/panel/dist。 */
  distDir?: string;
  port?: number;
  pollIntervalMs?: number;
  settingsFile?: string;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(`${JSON.stringify(body)}\n`);
}

function sendText(res: http.ServerResponse, status: number, text: string): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
  res.end(text);
}

function isSameLocalOrigin(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return false;
  try {
    const parsed = new URL(origin);
    const host = req.headers.host?.toLowerCase();
    return parsed.protocol === 'http:' && parsed.origin.toLowerCase() === `http://${host}` &&
      ['127.0.0.1', 'localhost', '::1'].includes(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** 读取 JSON 请求体（发起任务用）；大小与解析失败都显式报错（R-ERR-03）。 */
function readBody(req: http.IncomingMessage, maxBytes = 64 * 1024): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw.length === 0 ? {} : (JSON.parse(raw) as unknown));
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    req.on('error', reject);
  });
}

/** 快照其余字段不变时不必推帧：用状态/事件/账本/请求/轨迹五个文件的 mtime+size 作为变更令牌。 */
function changeToken(taskDir: string): string {
  return [STATE_FILE, EVENTS_FILE, LEDGER_FILE, REQUESTS_FILE, TRACE_FILE]
    .map((file) => {
      const target = path.join(taskDir, file);
      if (!fs.existsSync(target)) return `${file}:none`;
      const stat = fs.statSync(target);
      return `${file}:${stat.mtimeMs}:${stat.size}`;
    })
    .join('|');
}

function streamTask(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  rootDir: string,
  taskId: string,
  pollIntervalMs: number,
): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  // 立刻发一个注释帧（SSE 规范里的 heartbeat）：任务目录可能还没出现，
  // 若一直不写任何字节，客户端连"连接已建立"都感知不到（fetch 会卡在等响应）。
  res.write(': connected\n\n');

  const taskDir = path.join(rootDir, taskId);
  let lastToken = '';
  let waitingSince = Date.now();
  const push = (): void => {
    const snapshot = readTaskSnapshot(rootDir, taskId);
    if (snapshot === null) {
      // 任务目录还没出现（子进程正在启动）。等超过上限就发一条提示帧后断开，
      // 免得前端永远停在"正在启动…"，也免得连接无限挂着。
      if (Date.now() - waitingSince > TASK_APPEAR_TIMEOUT_MS) {
        res.write(`event: timeout\ndata: ${JSON.stringify({ error: `任务目录未出现：${taskId}` })}\n\n`);
        res.end();
      }
      return;
    }
    waitingSince = Date.now();
    const token = changeToken(taskDir);
    if (token === lastToken) return;
    lastToken = token;
    res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
  };

  push();
  const timer = setInterval(push, pollIntervalMs);
  // stop 会被 req/res 两个 close 事件各触发一次，必须幂等：
  // 重复 res.end() 会抛 ERR_STREAM_WRITE_AFTER_END，连接也清不干净。
  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    res.end();
  };
  req.on('close', stop);
  res.on('close', stop);
}

function serveStatic(res: http.ServerResponse, distDir: string, pathname: string): void {
  const indexFile = path.join(distDir, 'index.html');
  if (!fs.existsSync(indexFile)) {
    sendText(res, 404, '前端未构建：请先运行 pnpm panel:build，再访问 http://127.0.0.1:4321\n');
    return;
  }
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const target = path.resolve(distDir, relative);
  const inside = target.startsWith(distDir + path.sep);
  if (!inside || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
    // 带扩展名的静态资源缺失就明确 404（构建产物过期时不要回退成 HTML 让浏览器报解析错）；
    // 无扩展名路径交给单页路由。
    if (path.extname(relative) !== '') {
      sendText(res, 404, `静态资源不存在：${pathname}（重新运行 pnpm panel:build）\n`);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(fs.readFileSync(indexFile));
    return;
  }
  res.writeHead(200, { 'content-type': CONTENT_TYPES[path.extname(target)] ?? 'application/octet-stream' });
  res.end(fs.readFileSync(target));
}

/** 对话可删除的前提：其中每个任务都已终态（M7-5，沿用既有口径）。 */
const TERMINAL_TASK_STATES: ReadonlySet<string> = new Set([
  'DONE',
  'FAILED',
  'CLARIFYING',
  'DENIED',
  'CANCELLED',
]);

/**
 * 任务的对话分组 ID（M7-5）：只有业务会话存储仍存在的任务才归到该会话；
 * store 被删除后任务回退为稳定的单任务 legacy 会话（产物保留，不回写历史状态）。
 */
function conversationIdOf(task: TaskSummary, sessionIds: ReadonlySet<string>): string {
  return task.sessionId !== null && sessionIds.has(task.sessionId)
    ? task.sessionId
    : `legacy-${createHash('sha256').update(task.taskId).digest('hex').slice(0, 40)}`;
}

export function createPanelServer(options: PanelServerOptions = {}): http.Server {
  const rootDir = options.rootDir ?? path.resolve(process.cwd(), 'tasks');
  const distDir = options.distDir ?? PANEL_DIST_DIR;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const settingsFile = options.settingsFile ?? DEFAULT_SETTINGS_FILE;
  const taskRoute = /^\/api\/tasks\/([^/]+)(\/(?:stream|artifact|sessions))?\/?$/;

  return http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = decodeURIComponent(url.pathname);
    if (req.method !== 'GET' && (pathname === '/api/mcp' || pathname === '/api/skills' || /^\/api\/(?:mcp|skills)\//.test(pathname)) && !isSameLocalOrigin(req)) {
      sendJson(res, 403, { error: '拒绝跨站管理请求' });
      return;
    }

    const readSettings = (): PanelAgentSettings => {
      const raw = readJsonDocument(settingsFile);
      if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).length === 0) {
        return { mcpServers: [], skills: [] };
      }
      return settingsSchema.parse(raw);
    };
    const saveSettings = (settings: PanelAgentSettings): void => writeJsonDocument(settingsFile, settingsSchema.parse(settings));

    if (pathname === '/api/agent-settings' && req.method === 'GET') {
      try {
        sendJson(res, 200, readSettings());
      } catch (error) {
        sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }

    if ((pathname === '/api/mcp' || pathname === '/api/skills') && req.method === 'POST') {
      const maxBytes = pathname === '/api/skills' ? 96 * 1024 : 64 * 1024;
      void readBody(req, maxBytes)
        .then((body) => {
          const settings = readSettings();
          if (pathname === '/api/mcp') {
            const server = mcpServerSchema.parse(body);
            settingsSchema.parse({ mcpServers: [server], skills: [] });
            if (settings.mcpServers.some((item) => item.name === server.name)) throw new Error(`MCP 已存在：${server.name}`);
            settings.mcpServers.push(server);
          } else {
            const skill = customSkillSchema.parse(body);
            if (BUILTIN_SKILL_NAMES.includes(skill.id as (typeof BUILTIN_SKILL_NAMES)[number]) || BUILTIN_SKILL_NAMES.includes(skill.name as (typeof BUILTIN_SKILL_NAMES)[number])) {
              throw new Error(`不能覆盖内置 Skill：${skill.id}`);
            }
            if (settings.skills.some((item) => item.id === skill.id)) throw new Error(`Skill 已存在：${skill.id}`);
            settings.skills.push(skill);
          }
          saveSettings(settings);
          sendJson(res, 201, settings);
        })
        .catch((error: unknown) => {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
        });
      return;
    }

    const managementRoute = /^\/api\/(mcp|skills)\/([^/]+)\/?$/.exec(pathname);
    if (req.method === 'DELETE' && managementRoute !== null) {
      const [, kind, id] = managementRoute;
      try {
        const settings = readSettings();
        if (kind === 'mcp') {
          const next = settings.mcpServers.filter((item) => item.name !== id);
          if (next.length === settings.mcpServers.length) throw new Error(`MCP 不存在：${id}`);
          settings.mcpServers = next;
        } else {
          if (BUILTIN_SKILL_NAMES.includes(id as (typeof BUILTIN_SKILL_NAMES)[number])) throw new Error(`不能删除内置 Skill：${id}`);
          const next = settings.skills.filter((item) => item.id !== id);
          if (next.length === settings.skills.length) throw new Error(`Skill 不存在：${id}`);
          settings.skills = next;
        }
        saveSettings(settings);
        sendJson(res, 200, settings);
      } catch (error) {
        sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
      }
      return;
    }

    if (pathname === '/api/tasks') {
      const sessionIds = new Set(listSessionIds(rootDir));
      const tasks = listTasks(rootDir).map((task) => ({
        ...task,
        // 旧任务没有会话字段；给它稳定的分组 ID，不回写历史状态。
        conversationId: conversationIdOf(task, sessionIds),
      }));
      sendJson(res, 200, { tasks });
      return;
    }

    // 工作台：发起任务（M5 整改 + M5.5-2 统一入口）。子进程跑 CLI，响应只回 taskId，进度走既有 SSE。
    if (pathname === '/api/dispatch' && req.method === 'POST') {
      void readBody(req)
        .then((body) => {
          const rawMode = (body as { mode?: string }).mode;
          const mode: DispatchMode = rawMode === 'rihua' || rawMode === 'chatbi' ? rawMode : 'auto';
          const input = String((body as { input?: unknown }).input ?? '').trim();
          if (input.length === 0) {
            sendJson(res, 400, { error: '输入为空' });
            return;
          }
          if (input.length > 500) {
            sendJson(res, 400, { error: '输入过长（≤500 字）' });
            return;
          }
          const dryRun = (body as { dryRun?: unknown }).dryRun === true;
          // M5.5-3：会话 id（可选）。只做格式校验，具体隔离由 CLI 侧同一规则保证。
          const rawSession = (body as { sessionId?: unknown }).sessionId;
          const sessionId = typeof rawSession === 'string' && isValidSessionId(rawSession) ? rawSession : undefined;
          // M7-5：同一会话单写者。spawn 前先探一次会话锁（失败即 409，不 spawn）；
          // 锁只覆盖这次准入判断，真正的跨进程互斥由 CLI 侧会话锁保证。
          if (sessionId !== undefined) {
            try {
              acquireSessionLockSync(rootDir, sessionId).lock.release();
            } catch (error) {
              if (error instanceof SessionBusyError || error instanceof TaskLockError) {
                sendJson(res, 409, { error: error.message });
                return;
              }
              throw error;
            }
          }
          const handle = dispatchTask({ mode, input, dryRun, ...(sessionId === undefined ? {} : { sessionId }) });
          sendJson(res, 200, { ...handle, mode, dryRun, ...(sessionId === undefined ? {} : { sessionId }) });
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          sendJson(res, 500, { error: message });
        });
      return;
    }

        // 工作台：数据中台（语义层指标字典含血缘 + 数仓表结构/质量/样例 + 指标使用热度 + 图表聚合）。
    // 两次只读打开串行执行：两者各有 30s 缓存，串行最坏多一次连接开销，但不必推理
    // "同一 .duckdb 文件被两个只读连接同时打开"的边界（未实测过该场景，不去赌）。
    if (pathname === '/api/data-platform') {
      void (async () => {
        const warehouse = await readWarehouseStats();
        const overview = await readDataOverview();
        return { warehouse, overview };
      })()
        .then(({ warehouse, overview }) =>
          sendJson(res, 200, {
            semantic: readSemanticDoc(),
            warehouse,
            usage: readMetricUsage(rootDir),
            overview,
          }),
        )
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          sendJson(res, 500, { error: message });
        });
      return;
    }

    // 工作台：删除整段对话（M7-5）。只清理业务会话存储与该对话已终态任务的 transcript，
    // 任务目录与业务产物保留；store 不存在时按 legacy 单任务伪会话处理（无锁）。
    const conversationRoute = /^\/api\/conversations\/([A-Za-z0-9_-]{1,64})\/?$/.exec(pathname);
    if (req.method === 'DELETE' && conversationRoute?.[1] !== undefined) {
      const conversationId = conversationRoute[1];
      let lock: TaskLockHandle | null = null;
      try {
        const storeExists = hasSessionStore(rootDir, conversationId);
        if (storeExists) {
          try {
            lock = acquireSessionLockSync(rootDir, conversationId).lock;
          } catch (error) {
            if (error instanceof SessionBusyError || error instanceof TaskLockError) {
              sendJson(res, 409, { error: error.message });
              return;
            }
            throw error;
          }
        }

        // 必须先算 tasks 再删 store（store 一删，任务就回退为 legacy 分组）。
        const sessionIds = new Set(listSessionIds(rootDir));
        const tasks = listTasks(rootDir).filter((task) => conversationIdOf(task, sessionIds) === conversationId);
        if (!storeExists && tasks.length === 0) {
          sendJson(res, 404, { error: '对话不存在' });
          return;
        }
        if (tasks.some((task) => !TERMINAL_TASK_STATES.has(task.state))) {
          sendJson(res, 409, { error: '对话中还有未结束的任务，暂不能删除' });
          return;
        }

        // 预检（只读）：会话文件必须可校验、全部待删目标不得含符号链接或越界；
        // 任一不通过就 500 且不删任何东西，绝不删一半。
        if (storeExists) {
          readSessionTurns(rootDir, conversationId);
          assertRemovablePath(rootDir, sessionDirectoryOf(rootDir, conversationId));
        }
        for (const task of tasks) {
          assertRemovablePath(rootDir, taskTranscriptsDirOf(rootDir, task.taskId));
        }

        for (const task of tasks) deleteTaskTranscripts(rootDir, task.taskId);
        if (storeExists) deleteConversationStore(rootDir, conversationId);
        sendJson(res, 200, { deleted: conversationId });
      } catch (error) {
        sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      } finally {
        lock?.release();
      }
      return;
    }

    // 工作台：删除任务（lstat/readdir/unlink/rmdir 手写递归，见 workbench.removePathWithin）。
    const deleteRoute = /^\/api\/tasks\/([^/]+)\/?$/.exec(pathname);
    if (deleteRoute !== null && req.method === 'DELETE') {
      try {
        deleteTask(rootDir, deleteRoute[1] ?? '');
        sendJson(res, 200, { deleted: deleteRoute[1] });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        sendJson(res, 400, { error: message });
      }
      return;
    }

    const match = taskRoute.exec(pathname);
    if (match !== null) {
      const taskId = match[1] ?? '';
      const action = match[2];
      if (action === '/stream') {
        // 任务可能"已发起但目录还没建好"（CLI 子进程启动需 1–2 秒）。
        // 这种情况不能回 404——前端 EventSource 收到错误会永久断开，
        // 表现就是"等了半天，然后所有结果一次性砸出来"。挂起连接，等目录出现再推首帧。
        streamTask(req, res, rootDir, taskId, pollIntervalMs);
        return;
      }
      if (action === '/artifact') {
        try {
          const artifact = readArtifact(rootDir, taskId, url.searchParams.get('path') ?? '');
          sendText(res, 200, artifact.content);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          sendJson(res, error instanceof ArtifactPathError ? 400 : 500, { error: message });
        }
        return;
      }
      if (action === '/sessions') {
        const sessions = readTaskSessions(rootDir, taskId);
        if (sessions === null) {
          sendJson(res, 404, { error: `任务不存在：${taskId}` });
          return;
        }
        sendJson(res, 200, { taskId, sessions });
        return;
      }
      const snapshot = readTaskSnapshot(rootDir, taskId);
      if (snapshot === null) {
        sendJson(res, 404, { error: `任务不存在：${taskId}` });
        return;
      }
      sendJson(res, 200, snapshot);
      return;
    }

    if (pathname.startsWith('/api/')) {
      sendJson(res, 404, { error: `未知接口：${pathname}` });
      return;
    }
    serveStatic(res, distDir, pathname);
  });
}

export function startPanelServer(options: PanelServerOptions = {}): Promise<http.Server> {
  const server = createPanelServer(options);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? PANEL_PORT, '127.0.0.1', () => resolve(server));
  });
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && path.resolve(entry) === import.meta.filename;
}

if (isDirectRun()) {
  try {
    const server = await startPanelServer();
    process.stdout.write(`panel: http://127.0.0.1:${PANEL_PORT}（任务根目录 ${path.resolve(process.cwd(), 'tasks')}）\n`);
    process.stdout.write('未构建前端时先运行 pnpm panel:build。Ctrl+C 退出。\n');
    server.on('close', () => process.exit(0));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`面板启动失败：${message}\n`);
    if (message.includes('EADDRINUSE')) process.stderr.write(`端口 ${PANEL_PORT} 被占用，请先停掉占用进程。\n`);
    process.exitCode = 1;
  }
}
