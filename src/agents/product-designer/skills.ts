import fs from 'node:fs';
import path from 'node:path';
import { loadSkillsFromDir, stripFrontmatter } from '@earendil-works/pi-coding-agent';
import {
  BUILTIN_SKILL_NAMES,
  CustomSkillInjectionSchema,
  type CustomSkillInjection,
} from '../../contracts/agent-settings.js';
import { PRODUCT_DESIGNER_AGENT_ID } from './constants.js';

/**
 * product-designer 内置与自定义 Skill 加载及显式注入（R-ENV-06）：
 * - 使用 Pi 公开 API `loadSkillsFromDir` 与 `stripFrontmatter` 读取与校验 4 份内置 Skill；
 * - 校验目录与 `BUILTIN_SKILL_NAMES` 完全一致，任何缺失/冗余/空正文均显式抛错（R-ERR-03）；
 * - 自定义 Skill 经 `CustomSkillInjectionSchema` 校验后仅注入匹配 `'product-designer'` 的条目。
 */

export const PRODUCT_DESIGNER_SKILL_NAMES = BUILTIN_SKILL_NAMES;
export type ProductDesignerSkillName = (typeof PRODUCT_DESIGNER_SKILL_NAMES)[number];

const SKILLS_DIR = path.join(import.meta.dirname, 'skills');

export class ProductDesignerSkillError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProductDesignerSkillError';
  }
}

function isBuiltinSkillName(name: string): name is ProductDesignerSkillName {
  return (PRODUCT_DESIGNER_SKILL_NAMES as readonly string[]).includes(name);
}

/**
 * 从指定目录读取并严格校验 4 份内置 Skill，返回 `name -> 正文`。
 * `dir` 仅用于单测注入异常目录场景（R-SIM-02）。
 */
export function loadProductDesignerSkills(
  dir: string = SKILLS_DIR,
): Record<ProductDesignerSkillName, string> {
  const { skills, diagnostics } = loadSkillsFromDir({
    dir,
    source: 'product-designer-builtin',
  });
  if (diagnostics.length > 0) {
    const detail = diagnostics
      .map(
        (item) =>
          `${item.type}: ${item.message}${item.path === undefined ? '' : `（${item.path}）`}`,
      )
      .join('；');
    throw new ProductDesignerSkillError(`skill 目录存在配置问题：${detail}`);
  }

  const filePaths = new Map<string, string>();
  for (const skill of skills) {
    if (!isBuiltinSkillName(skill.name)) {
      throw new ProductDesignerSkillError(`未在 BUILTIN_SKILL_NAMES 注册的 skill：${skill.name}`);
    }
    if (filePaths.has(skill.name)) {
      throw new ProductDesignerSkillError(`重复的 skill：${skill.name}`);
    }
    filePaths.set(skill.name, skill.filePath);
  }

  const texts = {} as Record<ProductDesignerSkillName, string>;
  for (const name of PRODUCT_DESIGNER_SKILL_NAMES) {
    const filePath = filePaths.get(name);
    if (filePath === undefined) {
      throw new ProductDesignerSkillError(
        `缺少 skill：${name}（应位于 ${path.join(dir, name, 'SKILL.md')}）`,
      );
    }
    const body = stripFrontmatter(fs.readFileSync(filePath, 'utf8'));
    if (body.trim().length === 0) {
      throw new ProductDesignerSkillError(`skill 内容为空：${name}`);
    }
    texts[name] = body;
  }
  return texts;
}

export const PRODUCT_DESIGNER_SKILL_TEXTS: Record<ProductDesignerSkillName, string> =
  loadProductDesignerSkills();

/**
 * 显式构建 `product-designer` 系统提示词：
 * 注入全部 4 份内置 Skill 正文，并追加 `customSkills` 中绑定 `'product-designer'` 的条目。
 */
export function buildProductDesignerSystemPrompt(
  basePrompt: string,
  customSkills: readonly CustomSkillInjection[] = [],
): string {
  const injectedCustom = CustomSkillInjectionSchema.parse(customSkills).filter((skill) =>
    skill.nodes.includes(PRODUCT_DESIGNER_AGENT_ID),
  );

  return [
    basePrompt,
    '',
    '## 判断依据（由编排层显式注入的 skill；只作判断标准，不是输出格式要求）',
    '',
    ...PRODUCT_DESIGNER_SKILL_NAMES.map(
      (name) => `### ${name}\n\n${PRODUCT_DESIGNER_SKILL_TEXTS[name]}`,
    ),
    ...injectedCustom.map(
      (skill) => `### ${skill.name}（自定义 Skill）\n\n${skill.content}`,
    ),
  ].join('\n');
}
