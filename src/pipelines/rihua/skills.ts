import { z } from 'zod';
import type { NodeName } from './types.js';
import { AD_LAW_COMPLIANCE } from './skills/ad-law-compliance.js';
import { PRD_WRITING_STANDARD } from './skills/prd-writing-standard.js';
import { REVIEW_ANALYSIS_METHOD } from './skills/review-analysis-method.js';
import { RIHUA_CATEGORY_KNOWLEDGE } from './skills/rihua-category-knowledge.js';

/**
 * skill 加载与显式注入（架构 §7）。
 *
 * 三条设计约束：
 *   1. skill 由编排层显式注入，不做自动发现 / 语义路由（架构 §7 明确要求）；
 *   2. skill = 判断依据，输出格式 = 各节点的 Zod 契约（llm-node 由 schema 生成），两者不许混；
 *   3. 注入关系是显式配置表；节点没被配置时**抛错**而不是裸跑——静默裸跑会让"专业判断"不可解释。
 */

const SKILLS = [
  RIHUA_CATEGORY_KNOWLEDGE,
  REVIEW_ANALYSIS_METHOD,
  PRD_WRITING_STANDARD,
  AD_LAW_COMPLIANCE,
] as const;

export type SkillName = (typeof SKILLS)[number]['name'];
export const CUSTOM_SKILL_NODE_NAMES = ['plan', 'scout', 'analyst', 'designer', 'critic'] as const;
export const CustomSkillInjectionItemSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  name: z.string().min(1).max(120),
  content: z.string().trim().min(1).max(64 * 1024),
  nodes: z.array(z.enum(CUSTOM_SKILL_NODE_NAMES)).min(1),
});
export const CustomSkillInjectionSchema = z.array(CustomSkillInjectionItemSchema).max(64);
export type CustomSkillInjection = z.infer<typeof CustomSkillInjectionItemSchema>;

export const SKILL_NAMES: readonly SkillName[] = SKILLS.map((skill) => skill.name);

export const SKILL_TEXTS: Record<SkillName, string> = {
  [RIHUA_CATEGORY_KNOWLEDGE.name]: RIHUA_CATEGORY_KNOWLEDGE.text,
  [REVIEW_ANALYSIS_METHOD.name]: REVIEW_ANALYSIS_METHOD.text,
  [PRD_WRITING_STANDARD.name]: PRD_WRITING_STANDARD.text,
  [AD_LAW_COMPLIANCE.name]: AD_LAW_COMPLIANCE.text,
};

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
 * 解析某节点要注入的 skill 列表。
 * - 表中没有该节点 → 视为编排层漏配，抛错（禁止静默裸跑）；
 * - 表中有但 skill 名未注册 / 内容为空 → 抛错（配置漂移必须早暴露）。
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
    if (SKILL_TEXTS[name].trim().length === 0) {
      throw new SkillInjectionError(`节点 ${node} 引用的 skill 内容为空：${name}`);
    }
    return name;
  });
}

/**
 * 把该节点的 skill 正文拼到 system prompt 末尾（判断依据）。
 * 没有配置 skill 的节点（plan）原样返回，不额外加标题。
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
