import { NODE_BUDGETS, RIHUA_LAYOUT } from '../src/pipelines/rihua/constants.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseFrontmatter, stripFrontmatter } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Blackboard, type Clock } from '../src/core/blackboard.js';
import { PLAN_FILE, REVIEWS_FILE } from '../src/pipelines/rihua/constants.js';
import { Ledger } from '../src/core/ledger.js';
import { createAnalystNode } from '../src/pipelines/rihua/nodes/analyst.js';
import { createPlanNode } from '../src/pipelines/rihua/nodes/plan.js';
import { createScoutNode, type ScoutToolset } from '../src/pipelines/rihua/nodes/scout.js';
import {
  applySkills,
  loadSkillCatalog,
  NODE_SKILL_INJECTION,
  resolveSkills,
  SKILL_NAMES,
  SKILL_TEXTS,
  SkillInjectionError,
  type CustomSkillInjection,
} from '../src/pipelines/rihua/skills.js';
import { RiHuaNodeNameSchema, type Review } from '../src/pipelines/rihua/types.js';
import { fakeClock } from './helpers/clock.js';
import { createScriptedProvider } from './helpers/fake-llm-provider.js';

const TOPIC = '洗衣凝珠在年轻家庭市场的产品机会';

const DATASET: Review[] = [
  { sourceId: 'jd-1', platform: 'jd', category: '洗衣凝珠', rating: 5, text: '留香持久' },
  { sourceId: 'jd-2', platform: 'jd', category: '洗衣凝珠', rating: 2, text: '外膜没有完全溶解' },
  { sourceId: 'tm-1', platform: 'tmall', category: '洗衣凝珠', rating: 1, text: '快洗模式外膜不化' },
];

function insightsText(): string {
  return JSON.stringify({
    summary: '测试摘要',
    insights: [{ id: 'I-1', kind: 'opportunity', statement: '测试洞察', sourceIds: ['jd-2'] }],
  });
}

describe('skills：显式注入关系表（架构 §7）', () => {
  it('四份 skill 都已注册并被注入表覆盖，且文本非空', () => {
    expect(SKILL_NAMES).toHaveLength(4);
    expect(new Set(SKILL_NAMES).size).toBe(4);

    const injected = new Set(Object.values(NODE_SKILL_INJECTION).flat());
    for (const name of SKILL_NAMES) {
      expect(injected.has(name)).toBe(true);
      expect(SKILL_TEXTS[name].trim().length).toBeGreaterThan(200);
    }
    // 注入表覆盖全部节点（缺项会在 resolveSkills 里抛错）
    for (const node of RiHuaNodeNameSchema.options) {
      expect(NODE_SKILL_INJECTION[node]).toBeDefined();
    }
  });

  it('按节点注入，不把全部 skill 塞进每个节点', () => {
    expect(resolveSkills('scout')).toEqual(['rihua-category-knowledge']);
    expect(resolveSkills('analyst')).toEqual(['rihua-category-knowledge', 'review-analysis-method']);
    expect(resolveSkills('plan')).toEqual([]);
    // 注入文本只包含本节点该拿的 skill
    const prompt = applySkills('analyst', '基础提示词');
    expect(prompt).toContain('review-analysis-method');
    expect(prompt).not.toContain('ad-law-compliance');
  });

  it('自定义 Skill 只注入明确选择的模型节点', () => {
    const custom: CustomSkillInjection[] = [{ id: 'custom-check', name: 'Evidence check', content: 'Check every claim against a source.', nodes: ['analyst'] }];
    const analystPrompt = applySkills('analyst', 'base', undefined, custom);
    const designerPrompt = applySkills('designer', 'base', undefined, custom);
    expect(analystPrompt).toContain('Evidence check');
    expect(analystPrompt).toContain('Check every claim against a source.');
    expect(designerPrompt).not.toContain('custom-check');
  });

  it('skill 只作判断依据，不承担输出格式（format 由 Zod 契约生成）', () => {
    for (const name of SKILL_NAMES) {
      const text = SKILL_TEXTS[name];
      expect(text).not.toMatch(/JSON/i);
      expect(text).not.toContain('```');
      expect(text).not.toMatch(/输出格式/);
    }
  });
});

describe('skills：未配置注入时必须报错，不许静默裸跑（架构 §7）', () => {
  it('节点不在注入表里 → SkillInjectionError 且指明节点名', () => {
    expect(() => resolveSkills('scout', {})).toThrow(SkillInjectionError);
    expect(() => resolveSkills('scout', {})).toThrow(/节点 scout/);
  });

  it('注入了未注册的 skill 名 → 明确报错', () => {
    expect(() => applySkills('analyst', '基础提示词', { analyst: ['not-a-skill'] })).toThrow(
      /未注册的 skill：not-a-skill/,
    );
  });
});

describe('skills：注入内容真的进了发给模型的 system prompt', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-skills-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function createEnv(reviews: readonly Review[]): {
    clock: Clock;
    blackboard: Blackboard;
    ledger: Ledger;
  } {
    const clock = fakeClock();
    const blackboard = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, clock);
    blackboard.initState('task-1');
    blackboard.writeJson('plan', PLAN_FILE, {
      topic: TOPIC,
      scope: { category: '洗衣凝珠', region: '全国', audience: '年轻家庭' },
      dataSources: ['dataset'],
      targetReviewCount: 200,
      deliverables: ['insights'],
    });
    blackboard.writeJsonl('scout', REVIEWS_FILE, reviews);
    return { clock, blackboard, ledger: new Ledger(blackboard, clock, NODE_BUDGETS) };
  }

  it('Analyst 的 system prompt 含品类知识与分析方法论，且不含 Designer 的合规 skill', async () => {
    const env = createEnv(DATASET);
    const provider = createScriptedProvider(() => insightsText());

    await createAnalystNode({ provider }).run({
      taskId: 'task-1',
      topic: TOPIC,
      round: 1,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    const system = provider.requests[0]?.system ?? '';
    expect(system).toContain('rihua-category-knowledge');
    expect(system).toContain('review-analysis-method');
    expect(system).toContain('RICE');
    expect(system).not.toContain('ad-law-compliance');
  });

  it('Scout 的 system prompt 含品类知识 skill；Plan 不注入 skill', async () => {
    const env = createEnv(DATASET);
    const toolset: ScoutToolset = {
      listReviews: () => ({ items: [], total: 0 }),
    };
    const scoutProvider = createScriptedProvider(() => '采集完成');
    const scout = createScoutNode({ provider: scoutProvider, toolset });
    await scout.run({
      taskId: 'task-1',
      topic: TOPIC,
      round: 1,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });
    expect(scoutProvider.requests[0]?.system).toContain('rihua-category-knowledge');

    const planProvider = createScriptedProvider(() =>
      JSON.stringify({
        topic: TOPIC,
        scope: { category: '洗衣凝珠', region: '全国', audience: '年轻家庭' },
        dataSources: ['dataset'],
        targetReviewCount: 200,
        deliverables: ['insights'],
      }),
    );
    const plan = createPlanNode({ provider: planProvider });
    await plan.run({
      taskId: 'task-1',
      topic: TOPIC,
      round: 1,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });
    const planSystem = planProvider.requests[0]?.system ?? '';
    expect(planSystem).not.toContain('rihua-category-knowledge');
    expect(planSystem).not.toContain('## 判断依据');
  });
});

describe('skills：SKILL.md 载体与 Pi 加载器（M7-7a / ADR 0011）', () => {
  const SKILLS_DIR = path.join(import.meta.dirname, '..', 'src', 'pipelines', 'rihua', 'skills');
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-skill-md-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function copyCatalog(label: string): string {
    const target = path.join(rootDir, label, 'skills');
    fs.cpSync(SKILLS_DIR, target, { recursive: true });
    return target;
  }

  it('四份 SKILL.md 的 frontmatter 合规，且注入正文与文件正文逐字一致', () => {
    for (const name of SKILL_NAMES) {
      const file = path.join(SKILLS_DIR, name, 'SKILL.md');
      const content = fs.readFileSync(file, 'utf8');
      const { frontmatter, body } = parseFrontmatter(content);
      expect(frontmatter.name).toBe(name);
      expect(typeof frontmatter.description).toBe('string');
      const description = String(frontmatter.description);
      expect(description.trim().length).toBeGreaterThan(0);
      expect(description.length).toBeLessThanOrEqual(1024);
      expect(stripFrontmatter(content)).toBe(SKILL_TEXTS[name]);
      expect(body.length).toBeGreaterThan(200);
    }
  });

  it('目录缺失、正文为空、缺 description、未注册目录一律显式报错（R-ERR-03）', () => {
    const missing = copyCatalog('missing');
    fs.rmSync(path.join(missing, 'ad-law-compliance'), { recursive: true, force: true });
    expect(() => loadSkillCatalog(missing)).toThrow(/缺少 skill：ad-law-compliance/);

    const empty = copyCatalog('empty');
    fs.writeFileSync(
      path.join(empty, 'ad-law-compliance', 'SKILL.md'),
      '---\nname: ad-law-compliance\ndescription: 空正文\n---\n\n   \n',
      'utf8',
    );
    expect(() => loadSkillCatalog(empty)).toThrow(/skill 内容为空：ad-law-compliance/);

    const noDescription = copyCatalog('no-description');
    fs.writeFileSync(
      path.join(noDescription, 'ad-law-compliance', 'SKILL.md'),
      '---\nname: ad-law-compliance\n---\n\n# 只有标题\n',
      'utf8',
    );
    expect(() => loadSkillCatalog(noDescription)).toThrow(/skill 目录存在配置问题/);

    const extra = copyCatalog('extra');
    const extraDir = path.join(extra, 'extra-skill');
    fs.mkdirSync(extraDir, { recursive: true });
    fs.writeFileSync(
      path.join(extraDir, 'SKILL.md'),
      '---\nname: extra-skill\ndescription: 多余的 skill\n---\n\n# 多余\n',
      'utf8',
    );
    expect(() => loadSkillCatalog(extra)).toThrow(/未在 SKILL_NAMES 注册的 skill：extra-skill/);
  });

  it('注入段标题与顺序保持 M2 口径（换载体不换 prompt 文本）', () => {
    const prompt = applySkills('designer', '基础提示词');
    expect(prompt).toContain(
      '## 判断依据（由编排层显式注入的 skill；只作判断标准，不是输出格式要求）',
    );
    expect(prompt.indexOf('### prd-writing-standard')).toBeLessThan(
      prompt.indexOf('### ad-law-compliance'),
    );
    expect(prompt).toContain(SKILL_TEXTS['ad-law-compliance']);
  });
});
