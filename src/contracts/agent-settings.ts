import { z } from 'zod';

/**
 * `.panel-data/agent-settings.json` 的跨进程文件契约（ADR 0013）。
 *
 * 本文件是该文件**字段形状的唯一来源**：面板进程（`src/panel/server.ts`）、CLI 运行时
 * （`src/index.ts`）、MCP 接入（`src/mcp/client-manager.ts`）与 skill 注入
 * （`src/pipelines/rihua/skills.ts`）全部从这里 import，避免"面板存得下、运行时拒"的漂移。
 *
 * 为什么不放 `core/`：core 零业务词（R-LAY-01），而本契约必须含本平台的业务枚举
 * （自定义 skill 的节点名、4 个内置 skill 名单）——它们是业务事实，不是两条流水线的通用底座。
 * 为什么不放 `pipelines/`：面板与 MCP 都要 import 它，而面板不得 import `pipelines/`
 * （R-LAY-09）。依赖方向：panel / mcp / pipelines / index -> contracts；本文件只依赖 zod。
 * 边界：`src/panel/ui/api.ts` 的视图模型是表单结构，不是校验契约，不并入本层。
 */

/** 配置文件里的名字标识（MCP 服务名、自定义 skill id）：只作键，不参与路径拼装。 */
export const NameSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/** 环境变量引用：只允许整段 `${VAR}`。 */
const ENV_REFERENCE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

/** 单条 MCP 服务配置：stdio / http 两型 + 凭证引用与 URL 安全规则。 */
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

/** 自定义 skill 可注入的节点集合（业务事实，覆盖 rihua 节点与 M9 supervisor / 子 Agent）。 */
export const CUSTOM_SKILL_NODE_NAMES = [
  'plan',
  'scout',
  'analyst',
  'designer',
  'critic',
  'supervisor',
  'data-analyst',
  'review-scout',
  'product-designer',
] as const;

/** 单条自定义 skill：id 是键，nodes 至少一个。 */
export const CustomSkillInjectionItemSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  name: z.string().min(1).max(120),
  content: z.string().trim().min(1).max(64 * 1024),
  nodes: z.array(z.enum(CUSTOM_SKILL_NODE_NAMES)).min(1),
});
export const CustomSkillInjectionSchema = z.array(CustomSkillInjectionItemSchema).max(64);
export type CustomSkillInjection = z.infer<typeof CustomSkillInjectionItemSchema>;

/** 内置 skill 名单是契约（R-TYP-06）：`skills/` 目录集合必须与它完全一致。 */
export const BUILTIN_SKILL_NAMES = [
  'rihua-category-knowledge',
  'review-analysis-method',
  'prd-writing-standard',
  'ad-law-compliance',
] as const;

/**
 * 完整文件契约：面板保存与 CLI 读取共用同一份校验。
 * 跨字段规则：MCP 名唯一、自定义 skill id 唯一、自定义 skill 不得覆盖内置 skill（id 或 name 命中都算）。
 */
export const AgentSettingsFileSchema = z.object({
  mcpServers: z.array(McpServerSettingSchema).max(32),
  skills: CustomSkillInjectionSchema,
}).superRefine((settings, context) => {
  const mcpNames = new Set<string>();
  for (const server of settings.mcpServers) {
    if (mcpNames.has(server.name)) context.addIssue({ code: 'custom', message: `重复的 MCP 名称：${server.name}` });
    mcpNames.add(server.name);
  }
  const skillIds = new Set<string>();
  const builtins = new Set<string>(BUILTIN_SKILL_NAMES);
  for (const skill of settings.skills) {
    if (skillIds.has(skill.id)) context.addIssue({ code: 'custom', message: `重复的 Skill 标识：${skill.id}` });
    if (builtins.has(skill.id) || builtins.has(skill.name)) context.addIssue({ code: 'custom', message: `不能覆盖内置 Skill：${skill.id}` });
    skillIds.add(skill.id);
  }
});
export type AgentSettingsFile = z.infer<typeof AgentSettingsFileSchema>;
