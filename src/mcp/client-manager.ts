import { resolve } from 'node:path';
import { z } from 'zod';
import {
  StdioTransport,
  StreamableHttpTransport,
  mcpNamespace,
  type McpTransport,
} from '@earendil-works/pi-mcp';
import {
  createMcpExtension,
  type ExtensionFactory,
  type McpServerConfig,
  type McpServerEntry,
  type ToolResultEvent,
  type ToolResultEventResult,
} from '@earendil-works/pi-coding-agent';

/**
 * MCP 接入（M7-7b）：配置/凭证边界仍由本模块守，连接与工具注册交给 Pi 的 `createMcpExtension`。
 *
 * - 曝光策略固定 `codemode`（ADR 0011 §3）：MCP 工具**不声明给模型**，只能从 codemode 脚本调用，
 *   每次调用仍走 `tool_call` / `tool_result` 管线并带 `parentToolCallId`，只读阻断与预算结算照常生效。
 * - 只读门槛由 Scout 的 `tool_call` 策略执行（阻断要写 gaps/账本/trace，sink 在流水线侧，见 ADR 0012）。
 * - 本模块只做：配置校验、`${VAR}` 引用解析、stdio 环境白名单、结果脱敏与错误文案隐藏、日志落点。
 */

const NameSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const McpServerSettingSchema = z.discriminatedUnion('type', [
  z.object({
    name: NameSchema,
    type: z.literal('stdio'),
    command: z.string().min(1).max(512),
    args: z.array(z.string().max(2048)).max(32).optional(),
    env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(2048)).optional(),
    cwd: z.string().min(1).max(1024).optional(),
    enabled: z.boolean().default(true),
    description: z.string().max(500).optional(),
  }),
  z.object({
    name: NameSchema,
    type: z.literal('http'),
    url: z.string().url().refine((value) => /^https?:\/\//i.test(value), 'MCP URL 必须使用 HTTP 或 HTTPS'),
    headers: z.record(z.string().min(1).max(128), z.string().min(1).max(2048)).optional(),
    enabled: z.boolean().default(true),
    description: z.string().max(500).optional(),
  }),
]).superRefine((server, context) => {
  const entries = server.type === 'stdio' ? Object.entries(server.env ?? {}) : Object.entries(server.headers ?? {});
  for (const [key, value] of entries) {
    const validReference = server.type === 'http' && /^authorization$/i.test(key)
      ? /^(?:Bearer )?\$\{[A-Za-z_][A-Za-z0-9_]*\}$/i.test(value)
      : /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(value);
    if (!validReference) context.addIssue({ code: 'custom', message: `MCP 环境变量/请求头 ${key} 必须使用环境变量引用` });
  }
  if (server.type === 'http') {
    const url = new URL(server.url);
    if (url.username || url.password) context.addIssue({ code: 'custom', message: 'MCP URL 不得嵌入用户名或密码' });
    for (const [key, value] of url.searchParams) {
      if (!ENV_REFERENCE.test(value)) context.addIssue({ code: 'custom', message: `MCP URL query 参数 ${key} 必须使用环境变量引用` });
    }
  }
});
export type McpServerSetting = z.infer<typeof McpServerSettingSchema>;

/** 单请求超时（秒）：沿用旧实现的 10s（ADR 0011 矩阵 #8）。 */
export const MCP_REQUEST_TIMEOUT_SECONDS = 10;
/** 上游 `isError` 的固定文案：上游正文可能带凭证或内部细节，一律不透传（ADR 0008 §4）。 */
export const MCP_UPSTREAM_ERROR_TEXT = 'MCP 工具调用失败（上游错误内容已隐藏）';
/** Pi 仅在服务声明 resources 时才注册这三个只读工具；旧实现没有它们，此处显式列入允许名单。 */
export const MCP_RESOURCE_TOOL_NAMES = ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'] as const;
const MCP_TOOL_PREFIX = 'mcp__';
const MCP_SOURCE = 'agent-settings:mcpServers';

export function resolveMcpReferences(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
    const resolved = env[name];
    if (resolved === undefined) throw new Error(`缺少 MCP 环境变量：${name}`);
    return resolved;
  });
}

const ENV_REFERENCE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
const SYSTEM_ENV_KEYS = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
  'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'SYSTEMDRIVE',
]);

/**
 * 已解析的凭证值（含整段拼接结果，如 `Bearer <token>`），按长度降序保证先替换更长片段。
 * 只读 `process.env`，不缓存：同一进程内用户改环境变量后仍然生效。
 */
function sensitiveValues(server: McpServerSetting, env: NodeJS.ProcessEnv = process.env): string[] {
  const values: string[] = [];
  const templates = server.type === 'stdio'
    ? Object.values(server.env ?? {})
    : [...Object.values(server.headers ?? {}), ...new URL(server.url).searchParams.values()];
  for (const template of templates) {
    let expanded = template;
    let complete = true;
    for (const match of template.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
      const value = env[match[1] ?? ''];
      if (value === undefined || value.length === 0) {
        complete = false;
        continue;
      }
      values.push(value);
      expanded = expanded.replace(match[0], value);
    }
    if (complete && expanded !== template) values.push(expanded);
  }
  return [...new Set(values)].sort((left, right) => right.length - left.length);
}

/** 对已解析凭证值脱敏；无命中时原样返回。 */
export function redactMcpText(text: string, server: McpServerSetting, env: NodeJS.ProcessEnv = process.env): string {
  return sensitiveValues(server, env).reduce((message, value) => message.replaceAll(value, '[REDACTED]'), text);
}

export function mcpProcessEnvironment(
  server: Extract<McpServerSetting, { type: 'stdio' }>,
  parentEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const inherited = Object.fromEntries(Object.entries(parentEnv).filter(([key, value]) => SYSTEM_ENV_KEYS.has(key.toUpperCase()) && value !== undefined)) as Record<string, string>;
  const configured = Object.fromEntries(Object.entries(server.env ?? {}).map(([key, value]) => [key, resolveMcpReferences(value, parentEnv)]));
  return { ...inherited, ...configured };
}

type RihuaMcpConfig = McpServerConfig & { exposure: 'codemode'; timeout: number };

/** 把面板配置映射成 Pi 的 `mcpServers` 条目：固定 codemode 曝光、10s 超时、不再落盘（scope=extension）。 */
export function toMcpServerEntry(server: McpServerSetting): McpServerEntry {
  const config: RihuaMcpConfig = server.type === 'stdio'
    ? {
        type: 'stdio',
        command: server.command,
        ...(server.args === undefined ? {} : { args: [...server.args] }),
        ...(server.cwd === undefined ? {} : { cwd: server.cwd }),
        ...(server.env === undefined ? {} : { env: { ...server.env } }),
        enabled: server.enabled,
        ...(server.description === undefined ? {} : { description: server.description }),
        exposure: 'codemode',
        timeout: MCP_REQUEST_TIMEOUT_SECONDS,
      }
    : {
        type: 'http',
        url: server.url,
        ...(server.headers === undefined ? {} : { headers: { ...server.headers } }),
        enabled: server.enabled,
        ...(server.description === undefined ? {} : { description: server.description }),
        exposure: 'codemode',
        timeout: MCP_REQUEST_TIMEOUT_SECONDS,
      };
  return { name: server.name, config, source: MCP_SOURCE, scope: 'extension' };
}

/** 连接前先确认所有 `${VAR}` 都能解析：失败给出精确缺口，而不是等到连接时报泛化错误。 */
function unresolvableReference(server: McpServerSetting): string | undefined {
  const templates = server.type === 'stdio'
    ? Object.values(server.env ?? {})
    : [...Object.values(server.headers ?? {}), ...new URL(server.url).searchParams.values()];
  for (const template of templates) {
    try {
      resolveMcpReferences(template);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
  return undefined;
}

export type McpTransportOverride = (server: McpServerSetting) => McpTransport;

export interface RihuaMcpExtensionOptions {
  readonly servers: readonly McpServerSetting[];
  /** 服务端 `notifications/message` 日志落点；必须指向受控位置，不得落进仓库或用户配置目录。 */
  readonly logPath: string;
  /** 测试注入点（R-SIM-02）：替代真实 stdio / Streamable HTTP 传输。 */
  readonly transportFactory?: McpTransportOverride;
}

export interface RihuaMcpExtension {
  /** 交给 `DefaultResourceLoader.extensionFactories` 的 Pi 扩展工厂。 */
  readonly extension: ExtensionFactory;
  /** 静态配置缺口（非法配置、缺环境变量、命名空间冲突），进入 Scout 初始 gaps。 */
  readonly gaps: readonly string[];
  /** 各服务的工具命名空间前缀，供流水线在运行后判定"该服务未提供任何可用工具"。 */
  readonly serverNamespaces: readonly { readonly server: string; readonly prefix: string }[];
}

function ownerOfToolName(toolName: string, byNamespace: ReadonlyMap<string, McpServerSetting>): McpServerSetting | undefined {
  for (const [namespace, server] of byNamespace) {
    if (toolName.startsWith(`${namespace}__`)) return server;
  }
  return undefined;
}

/** 脱敏 / 隐藏上游错误；替换 content 时不得回填 structuredContent（否则脚本仍能读到原文）。 */
function redactToolResult(
  event: ToolResultEvent,
  byNamespace: ReadonlyMap<string, McpServerSetting>,
): ToolResultEventResult | undefined {
  if (!event.toolName.startsWith(MCP_TOOL_PREFIX)) return undefined;
  const owner = ownerOfToolName(event.toolName, byNamespace);
  if (owner === undefined) return undefined;
  if (event.isError) return { content: [{ type: 'text', text: MCP_UPSTREAM_ERROR_TEXT }], isError: true };
  if (sensitiveValues(owner).length === 0) return undefined;
  let redacted = false;
  const content = event.content.map((block) => {
    if (block.type !== 'text') return block;
    const text = redactMcpText(block.text, owner);
    if (text === block.text) return block;
    redacted = true;
    return { ...block, text };
  });
  return redacted ? { content } : undefined;
}

/**
 * 构造 rihua 的 MCP 扩展：只把合法且启用的服务交给 Pi，连接/工具注册由 `createMcpExtension` 托管。
 *
 * 不使用 `pi.registerMcpServer`：`loadConfig` 覆盖后不会读 `~/.pi/agent/mcp.json` 或 `.pi/mcp.json`，
 * 避免出现第二配置源；`scope: 'extension'` 使 `/mcp` 的管理动作不落盘。
 */
export function createRihuaMcpExtension(options: RihuaMcpExtensionOptions): RihuaMcpExtension {
  const gaps: string[] = [];
  const entries: McpServerEntry[] = [];
  const byName = new Map<string, McpServerSetting>();
  const byNamespace = new Map<string, McpServerSetting>();

  for (const raw of options.servers) {
    const parsed = McpServerSettingSchema.safeParse(raw);
    if (!parsed.success) {
      gaps.push(`MCP 配置无效：${raw.name}（${parsed.error.message}）`);
      continue;
    }
    const server = parsed.data;
    if (!server.enabled) continue;
    const unresolvable = unresolvableReference(server);
    if (unresolvable !== undefined) {
      gaps.push(`MCP ${server.name} 配置不可用：${unresolvable}`);
      continue;
    }
    const namespace = mcpNamespace(server.name);
    const clash = byNamespace.get(namespace);
    if (clash !== undefined) {
      gaps.push(`MCP ${server.name} 与 ${clash.name} 的命名空间冲突（${namespace}）`);
      continue;
    }
    byName.set(server.name, server);
    byNamespace.set(namespace, server);
    entries.push(toMcpServerEntry(server));
  }

  const transport = (entry: McpServerEntry, cwd: string): McpTransport => {
    const server = byName.get(entry.name);
    if (server === undefined) throw new Error(`未知 MCP 服务：${entry.name}`);
    const injected = options.transportFactory?.(server);
    if (injected !== undefined) return injected;
    if (server.type === 'stdio') {
      // 旧实现同样只用白名单环境 + inheritEnv:false；不得退回全环境继承。
      return new StdioTransport({
        command: server.command,
        ...(server.args === undefined ? {} : { args: server.args }),
        cwd: resolve(cwd, server.cwd ?? '.'),
        env: mcpProcessEnvironment(server),
        inheritEnv: false,
        stderr: 'pipe',
      });
    }
    const url = new URL(server.url);
    for (const [key, value] of url.searchParams) url.searchParams.set(key, resolveMcpReferences(value));
    const headers = server.headers === undefined
      ? undefined
      : Object.fromEntries(Object.entries(server.headers).map(([key, value]) => [key, resolveMcpReferences(value)]));
    // 不传 authProvider：保持旧行为（无 OAuth、不写 mcp-auth.json），401 直接失败。
    return new StreamableHttpTransport({ url, ...(headers === undefined ? {} : { headers }) });
  };

  const extension: ExtensionFactory = (pi) => {
    createMcpExtension({
      loadConfig: () => ({ servers: entries.map((entry) => ({ ...entry })), errors: [], autoEnableCodemode: true }),
      createTransport: transport,
      logPath: options.logPath,
    })(pi);
    pi.on('tool_result', (event) => redactToolResult(event, byNamespace));
  };

  return {
    extension,
    gaps,
    serverNamespaces: [...byName.values()].map((server) => ({ server: server.name, prefix: mcpNamespace(server.name) })),
  };
}
