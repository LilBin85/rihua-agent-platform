import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PRODUCT_DESIGNER_SKILL_NAMES } from '../src/agents/product-designer/skills.js';
import {
  AgentSettingsFileSchema,
  BUILTIN_SKILL_NAMES,
  CUSTOM_SKILL_NODE_NAMES,
  CustomSkillInjectionSchema,
  McpServerSettingSchema,
} from '../src/contracts/agent-settings.js';
import { McpServerSettingSchema as runtimeMcpSchema } from '../src/mcp/client-manager.js';

/** `.panel-data/agent-settings.json` 只有一个契约（src/contracts/agent-settings.ts）。 */

const stdioServer = { name: 'fixture', type: 'stdio', command: 'unused', enabled: true };
const httpServer = { name: 'docs', type: 'http', url: 'https://example.test/mcp', enabled: true };
const validSkill = { id: 'custom-check', name: 'Evidence check', content: 'Check every claim.', nodes: ['product-designer'] };

function readSource(relative: string): string {
  return fs.readFileSync(new URL(`../src/${relative}`, import.meta.url), 'utf8');
}

describe('MCP 配置契约：原有安全规则逐条保留', () => {
  it('仍然拒绝明文凭证、URL userinfo 与未引用 query', () => {
    expect(McpServerSettingSchema.safeParse({ ...stdioServer, env: { PASSWORD: 'plain' } }).success).toBe(false);
    expect(McpServerSettingSchema.safeParse({ ...httpServer, headers: { 'X-Client-Credential': 'plain' } }).success).toBe(false);
    expect(McpServerSettingSchema.safeParse({ ...httpServer, url: 'https://user:pass@example.test/mcp' }).success).toBe(false);
    expect(McpServerSettingSchema.safeParse({ ...httpServer, url: 'https://example.test/mcp?api_token=plain' }).success).toBe(false);
  });

  it('仍然接受 ${VAR} 引用（含 Bearer）与合法 stdio 条目', () => {
    const http = McpServerSettingSchema.safeParse({
      ...httpServer,
      url: 'https://example.test/mcp?api_token=${TOKEN}',
      headers: { Authorization: 'Bearer ${TOKEN}' },
    });
    expect(http.success).toBe(true);
    const stdio = McpServerSettingSchema.safeParse(stdioServer);
    expect(stdio.success).toBe(true);
    if (stdio.success) expect(stdio.data.enabled).toBe(true);
  });
});

describe('设置文件契约：跨字段规则', () => {
  it('接受空文件与合法条目', () => {
    expect(AgentSettingsFileSchema.safeParse({ mcpServers: [], skills: [] }).success).toBe(true);
    expect(AgentSettingsFileSchema.safeParse({ mcpServers: [stdioServer], skills: [validSkill] }).success).toBe(true);
  });

  it('拒绝 MCP 重名、skill id 重名与覆盖内置 skill（id / name 各一例）', () => {
    expect(AgentSettingsFileSchema.safeParse({ mcpServers: [stdioServer, { ...stdioServer }], skills: [] }).success).toBe(false);
    expect(AgentSettingsFileSchema.safeParse({ mcpServers: [], skills: [validSkill, { ...validSkill }] }).success).toBe(false);
    expect(AgentSettingsFileSchema.safeParse({ mcpServers: [], skills: [{ ...validSkill, id: 'ad-law-compliance' }] }).success).toBe(false);
    expect(AgentSettingsFileSchema.safeParse({ mcpServers: [], skills: [{ ...validSkill, name: 'ad-law-compliance' }] }).success).toBe(false);
  });

  it('M9 新增节点名（supervisor / data-analyst / review-scout / product-designer）合法且未知节点仍拒绝', () => {
    expect([...CUSTOM_SKILL_NODE_NAMES]).toEqual([
      'plan',
      'scout',
      'analyst',
      'designer',
      'critic',
      'supervisor',
      'data-analyst',
      'review-scout',
      'product-designer',
    ]);
    for (const node of ['supervisor', 'data-analyst', 'review-scout', 'product-designer']) {
      const parsed = CustomSkillInjectionSchema.safeParse([
        { id: `skill-${node}`, name: `Skill for ${node}`, content: '注入规则正文', nodes: [node] },
      ]);
      expect(parsed.success, `node=${node}`).toBe(true);
    }
    const invalid = CustomSkillInjectionSchema.safeParse([
      { id: 'skill-bad', name: 'Bad Node', content: '正文', nodes: ['unknown-node'] },
    ]);
    expect(invalid.success).toBe(false);
  });
});

describe('单一来源：消费方直接引用或 re-export 同一契约对象', () => {
  it('PRODUCT_DESIGNER_SKILL_NAMES 与 BUILTIN_SKILL_NAMES 是同一数组引用且内容固定', () => {
    expect(PRODUCT_DESIGNER_SKILL_NAMES).toBe(BUILTIN_SKILL_NAMES);
    expect([...PRODUCT_DESIGNER_SKILL_NAMES]).toEqual([
      'rihua-category-knowledge',
      'review-analysis-method',
      'prd-writing-standard',
      'ad-law-compliance',
    ]);
  });

  it('client-manager / product-designer / supervisor 全部同源于 contracts/agent-settings.ts', () => {
    expect(runtimeMcpSchema).toBe(McpServerSettingSchema);

    const designerSkillsSource = readSource('agents/product-designer/skills.ts');
    expect(designerSkillsSource).toContain("from '../../contracts/agent-settings.js'");
    expect(designerSkillsSource).toContain('BUILTIN_SKILL_NAMES');
    expect(designerSkillsSource).toContain('CustomSkillInjectionSchema');
    expect(designerSkillsSource).not.toMatch(/CustomSkillInjectionSchema\s*=/);

    const supervisorSource = readSource('supervisor/index.ts');
    expect(supervisorSource).toContain("from '../contracts/agent-settings.js'");
    expect(supervisorSource).toContain('CustomSkillInjectionSchema');
    expect(supervisorSource).not.toMatch(/CustomSkillInjectionSchema\s*=/);
  });
});

describe('面板与运行时同源（结构性断言）', () => {
  it('panel/server.ts 直接使用契约，不再自带第二套 schema 与内置名单', () => {
    const source = readSource('panel/server.ts');
    expect(source).toContain("from '../contracts/agent-settings.js'");
    expect(source).toContain('AgentSettingsFileSchema');
    expect(source).not.toContain('discriminatedUnion');
    expect(source).not.toContain('safeName');
    expect(source).not.toMatch(/BUILTIN_SKILL_NAMES\s*=\s*\[/);
  });

  it('panel/workbench.ts 运行时用同一份 AgentSettingsFileSchema 解析设置文件', () => {
    const source = readSource('panel/workbench.ts');
    expect(source).toContain("from '../contracts/agent-settings.js'");
    expect(source).toContain('AgentSettingsFileSchema.parse(raw)');
    expect(source).not.toContain('RuntimeSettingsSchema');
  });
});
