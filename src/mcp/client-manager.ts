import { z } from 'zod';
import {
  McpClient,
  StdioTransport,
  StreamableHttpTransport,
  createMcpToolName,
  normalizeMcpInputSchema,
  type McpTransport,
  type Tool as McpTool,
} from '@earendil-works/pi-mcp';
import type { Tool as PiTool } from '@earendil-works/pi-ai';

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

export interface McpToolCallResult {
  text: string;
  isError: boolean;
}

export interface McpToolManager {
  tools: PiTool[];
  gaps: string[];
  call(name: string, args: unknown): Promise<McpToolCallResult>;
  close(): Promise<void>;
}

export type McpTransportFactory = (server: McpServerSetting) => McpTransport;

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

function validateCredentials(server: McpServerSetting): void {
  const entries = server.type === 'stdio' ? Object.entries(server.env ?? {}) : Object.entries(server.headers ?? {});
  for (const [key, value] of entries) {
    const validReference = server.type === 'http' && /^authorization$/i.test(key)
      ? /^(?:Bearer )?\$\{[A-Za-z_][A-Za-z0-9_]*\}$/i.test(value)
      : ENV_REFERENCE.test(value);
    if (!validReference) throw new Error(`MCP 环境变量/请求头 ${key} 必须使用环境变量引用`);
  }
  if (server.type === 'http') {
    const url = new URL(server.url);
    if (url.username || url.password) throw new Error('MCP URL 不得嵌入用户名或密码；请使用环境变量请求头');
    for (const [key, value] of url.searchParams) {
      if (!ENV_REFERENCE.test(value)) throw new Error(`MCP URL query 参数 ${key} 必须使用环境变量引用`);
    }
  }
}

function sensitiveValues(server: McpServerSetting): string[] {
  const values: string[] = [];
  const entries = server.type === 'stdio'
    ? Object.entries(server.env ?? {})
    : [...Object.entries(server.headers ?? {}), ...[...new URL(server.url).searchParams.values()].map((value, index) => [`query-${index}`, value] as const)];
  for (const [, template] of entries) {
    let expanded = template;
    let complete = true;
    for (const match of template.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
      const value = process.env[match[1] ?? ''];
      if (value === undefined || value.length === 0) {
        complete = false;
        continue;
      }
      values.push(value);
      expanded = expanded.replace(match[0], value);
    }
    if (complete && expanded !== template) values.push(expanded);
  }
  return values.sort((left, right) => right.length - left.length);
}

function redactText(text: string, server: McpServerSetting): string {
  return sensitiveValues(server).reduce((message, value) => message.replaceAll(value, '[REDACTED]'), text);
}

function redactServerError(error: unknown, server: McpServerSetting): string {
  return redactText(error instanceof Error ? error.message : String(error), server);
}

export function mcpProcessEnvironment(
  server: Extract<McpServerSetting, { type: 'stdio' }>,
  parentEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const inherited = Object.fromEntries(Object.entries(parentEnv).filter(([key, value]) => SYSTEM_ENV_KEYS.has(key.toUpperCase()) && value !== undefined)) as Record<string, string>;
  const configured = Object.fromEntries(Object.entries(server.env ?? {}).map(([key, value]) => [key, resolveMcpReferences(value, parentEnv)]));
  return { ...inherited, ...configured };
}

function createTransport(server: McpServerSetting): McpTransport {
  validateCredentials(server);
  if (server.type === 'stdio') {
    return new StdioTransport({
      command: server.command,
      ...(server.args === undefined ? {} : { args: server.args }),
      ...(server.cwd === undefined ? {} : { cwd: server.cwd }),
      env: mcpProcessEnvironment(server),
      inheritEnv: false,
      stderr: 'pipe',
    });
  }
  const headers = server.headers === undefined
    ? undefined
    : Object.fromEntries(Object.entries(server.headers).map(([key, value]) => [key, resolveMcpReferences(value)]));
  const url = new URL(server.url);
  for (const [key, value] of url.searchParams) url.searchParams.set(key, resolveMcpReferences(value));
  return new StreamableHttpTransport({ url, ...(headers === undefined ? {} : { headers }) });
}

function toolDefinition(server: string, tool: McpTool, taken: Set<string>): PiTool {
  const name = createMcpToolName(server, tool.name, (candidate) => taken.has(candidate));
  taken.add(name);
  const parameters = normalizeMcpInputSchema(tool.inputSchema);
  return {
    name,
    description: `[MCP ${server}] ${tool.description ?? tool.title ?? tool.name}`,
    parameters: parameters as PiTool['parameters'],
  };
}

export async function createMcpToolManager(
  servers: readonly McpServerSetting[],
  options: { transportFactory?: McpTransportFactory } = {},
): Promise<McpToolManager> {
  const clients = new Set<McpClient>();
  const toolOwners = new Map<string, { client: McpClient; tool: McpTool; server: McpServerSetting }>();
  const tools: PiTool[] = [];
  const gaps: string[] = [];
  const takenNames = new Set(['list_reviews', 'save_batch']);

  for (const raw of servers) {
    const parsed = McpServerSettingSchema.safeParse(raw);
    if (!parsed.success) {
      gaps.push(`MCP 配置无效：${raw.name}（${parsed.error.message}）`);
      continue;
    }
    const server = parsed.data;
    if (!server.enabled) continue;
    let client: McpClient | undefined;
    try {
      const transport = (options.transportFactory ?? createTransport)(server);
      client = new McpClient({ name: 'rihua-agent-platform', version: '0.1.0', requestTimeoutMs: 10_000 });
      await client.connect(transport);
      const discoveredTools = await client.listTools();
      const accepted: { definition: PiTool; tool: McpTool }[] = [];
      const candidateNames = new Set(takenNames);
      for (const tool of discoveredTools) {
        if (tool.annotations?.readOnlyHint !== true || tool.annotations.destructiveHint === true) {
          gaps.push(`MCP ${server.name} 工具 ${tool.name} 未声明只读，已从 Scout 工具集中排除`);
          continue;
        }
        accepted.push({ definition: toolDefinition(server.name, tool, candidateNames), tool });
      }
      for (const { definition, tool } of accepted) {
        takenNames.add(definition.name);
        tools.push(definition);
        toolOwners.set(definition.name, { client, tool, server });
      }
      clients.add(client);
    } catch (error) {
      if (client !== undefined) await client.close().catch(() => undefined);
      gaps.push(`MCP ${server.name} 连接或发现工具失败：${redactServerError(error, server)}`);
    }
  }

  return {
    tools,
    gaps,
    async call(name, args) {
      const owner = toolOwners.get(name);
      if (owner === undefined) return { text: `未知 MCP 工具：${name}`, isError: true };
      try {
        const result = await owner.client.callTool(owner.tool.name, args as Record<string, unknown>);
        if (result.isError === true) return { text: 'MCP 工具调用失败（上游错误内容已隐藏）', isError: true };
        const text = result.content.map((item) => item.type === 'text' ? item.text : `[${item.type} 内容已省略]`).join('\n');
        return { text: redactText(text, owner.server), isError: false };
      } catch {
        return { text: 'MCP 工具调用失败（详细信息已隐藏）', isError: true };
      }
    },
    async close() {
      await Promise.all([...clients].map((client) => client.close()));
    },
  };
}
