import fs from 'node:fs';
import path from 'node:path';
import { loadSkillsFromDir, stripFrontmatter } from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import type { NodeName } from './types.js';

/**
 * skill 加载与显式注入（架构 §7，M7-7a / ADR 0011）。
 *
 * 三条设计约束（M2 起未变）：
 *   1. skill 由编排层显式注入，不做自动发现 / 语义路由（架构 §7 明确要求）；
 *   2. skill = 判断依据，输出格式 = 各节点的 Zod 契约（llm-node 由 schema 生成），两者不许混；
 *   3. 注入关系是显式配置表；节点没被配置时**抛错**而不是裸跑——静默裸跑会让"专业判断"不可解释。
 *
 * 载体：正文放在标准 `skills/<name>/SKILL.md`（YAML frontmatter 的 `name`、`description`），
 * 由 Pi 公开的 `loadSkillsFromDir()` 解析与校验。结构化节点没有 `read`/`bash` 工具，
 * Pi 不会把 skills 段拼进 system prompt（见 pi-coding-agent `core/system-prompt.js`），
 * 所以仍由代码注入正文，而不是交给模型按需读取。
 */

/** 内置 skill 名单是契约（R-TYP-06）：目录集合必须与它完全一致，多一个少一个都报错。 */
export const SKILL_NAMES = [
  'rihua-category-knowledge',
  'review-analysis-method',
  'prd-writing-standard',
  'ad-law-compliance',
] as const;
export type SkillName = (typeof SKILL_NAMES)[number];

const SKILLS_DIR = path.join(import.meta.dirname, 'skills');

export const CUSTOM_SKILL_NODE_NAMES = ['plan', 'scout', 'analyst', 'designer', 'critic'] as const;
export const CustomSkillInjectionItemSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  name: z.string().min(1).max(120),
  content: z.string().trim().min(1).max(64 * 1024),
  nodes: z.array(z.enum(CUSTOM_SKILL_NODE_NAMES)).min(1),
});
export const CustomSkillInjectionSchema = z.array(CustomSkillInjectionItemSchema).max(64);
export type CustomSkillInjection = z.infer<typeof CustomSkillInjectionItemSchema>;

export class SkillInjectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SkillInjectionError';
  }
}

function isSkillName(name: string): name is SkillName {
  return (SKILL_NAMES as readonly string[]).includes(name);
}

/**
 * 读取并校验 skill 目录，返回 name → 正文。
 *
 * 任何配置漂移都显式失败（R-ERR-03），不静默跳过：加载器诊断非空、目录名不在 SKILL_NAMES、
 * 名单里的 skill 缺失、正文为空。`dir` 仅供测试注入（R-SIM-02 允许的测试注入点）。
 */
export function loadSkillCatalog(dir: string = SKILLS_DIR): Record<SkillName, string> {
  const { skills, diagnostics } = loadSkillsFromDir({ dir, source: 'rihua-builtin' });
  if (diagnostics.length > 0) {
    const detail = diagnostics
      .map((item) => `${item.type}: ${item.message}${item.path === undefined ? '' : `（${item.path}）`}`)
      .join('；');
    throw new SkillInjectionError(`skill 目录存在配置问题：${detail}`);
  }

  const filePaths = new Map<string, string>();
  for (const skill of skills) {
    if (!isSkillName(skill.name)) {
      throw new SkillInjectionError(`未在 SKILL_NAMES 注册的 skill：${skill.name}`);
    }
    if (filePaths.has(skill.name)) {
      throw new SkillInjectionError(`重复的 skill：${skill.name}`);
    }
    filePaths.set(skill.name, skill.filePath);
  }

  const texts = {} as Record<SkillName, string>;
  for (const name of SKILL_NAMES) {
    const filePath = filePaths.get(name);
    if (filePath === undefined) {
      throw new SkillInjectionError(`缺少 skill：${name}（应位于 ${path.join(dir, name, 'SKILL.md')}）`);
    }
    const body = stripFrontmatter(fs.readFileSync(filePath, 'utf8'));
    if (body.trim().length === 0) {
      throw new SkillInjectionError(`skill 内容为空：${name}`);
    }
    texts[name] = body;
  }
  return texts;
}

export const SKILL_TEXTS: Record<SkillName, string> = loadSkillCatalog();

/**
 * 显式注入配置表：哪个节点拿哪几份 skill（唯一来源，改这里即改注入关系）。
 * plan 不注入：架构 §7 只给 Scout/Analyst 配品类知识，Plan 的职责是拆解而非领域判断。
 */
export const NODE_SKILL_INJECTION: Record<NodeName, readonly SkillName[]> = {
  plan: [],
  scout: ['rihua-category-knowledge'],
  analyst: ['rihua-category-knowledge', 'review-analysis-method'],
  designer: ['prd-writing-standard', 'ad-law-compliance'],
  critic: ['ad-law-compliance'],
  // 代码节点不调模型，不需要判断依据
  finalize: [],
  // M2.5 记忆写入：只做提炼，不注入领域 skill
  memory: [],
};

/**
 * 解析某节点要注入的 skill 列表。
 * - 表中没有该节点 → 视为编排层漏配，抛错（禁止静默裸跑）；
 * - 表中有但 skill 名未注册 → 抛错（配置漂移必须早暴露）。
 */
export function resolveSkills(
  node: NodeName,
  table: Partial<Record<NodeName, readonly string[]>> = NODE_SKILL_INJECTION,
): SkillName[] {
  const configured = table[node];
  if (configured === undefined) {
    throw new SkillInjectionError(
      `节点 ${node} 未在 NODE_SKILL_INJECTION 中配置 skill：拒绝裸跑（架构 §7 要求显式注入）`,
    );
  }

  return configured.map((name) => {
    if (!isSkillName(name)) {
      throw new SkillInjectionError(`节点 ${node} 引用了未注册的 skill：${name}`);
    }
    return name;
  });
}

/**
 * 把该节点的 skill 正文拼到 system prompt 末尾（判断依据）。
 * 没有配置 skill 的节点（plan）原样返回，不额外加标题。
 * 输出格式与 M2 起逐字一致：换了正文载体，不换 prompt 文本。
 */
export function applySkills(
  node: NodeName,
  basePrompt: string,
  table: Partial<Record<NodeName, readonly string[]>> = NODE_SKILL_INJECTION,
  customSkills: readonly CustomSkillInjection[] = [],
): string {
  const names = resolveSkills(node, table);
  const injectedCustom = CustomSkillInjectionSchema.parse(customSkills)
    .filter((skill) => (CUSTOM_SKILL_NODE_NAMES as readonly string[]).includes(node) && skill.nodes.includes(node as (typeof CUSTOM_SKILL_NODE_NAMES)[number]));
  if (names.length === 0 && injectedCustom.length === 0) return basePrompt;

  return [
    basePrompt,
    '',
    '## 判断依据（由编排层显式注入的 skill；只作判断标准，不是输出格式要求）',
    '',
    ...names.map((name) => `### ${name}\n\n${SKILL_TEXTS[name]}`),
    ...injectedCustom.map((skill) => `### ${skill.name}（自定义 Skill）\n\n${skill.content}`),
  ].join('\n');
}
