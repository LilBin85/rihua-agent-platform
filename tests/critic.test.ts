import { NODE_BUDGETS, RIHUA_LAYOUT } from '../src/pipelines/rihua/constants.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Blackboard, type Clock } from '../src/core/blackboard.js';
import {
  DESIGN_FEATURES_FILE,
  INSIGHTS_FILE,
  PLAN_FILE,
  REVIEWS_FILE,
  nodeOutputFile,
} from '../src/pipelines/rihua/constants.js';
import { Ledger } from '../src/core/ledger.js';
import { computeVerdict, createCriticNode } from '../src/pipelines/rihua/nodes/critic.js';
import {
  CitationCoverageSchema,
  CriticReviewSchema,
  type CitationCoverage,
  type CriticReview,
  type Feature,
  type Review,
} from '../src/pipelines/rihua/types.js';
import { fakeClock } from './helpers/clock.js';
import { createScriptedProvider } from './helpers/fake-llm-provider.js';

const TOPIC = '洗衣凝珠在年轻家庭市场的产品机会';

const INSIGHTS_MARKDOWN = [
  `# 洞察报告：${TOPIC}`,
  '',
  '- **I-1** 外膜速溶是主要机会 —— 引用：jd-2',
  '- **I-2** 包装受潮归因 —— 引用：jd-3',
].join('\n');

const REVIEWS: Review[] = [
  { sourceId: 'jd-2', platform: 'jd', category: '洗衣凝珠', rating: 2, text: '外膜没化' },
  { sourceId: 'jd-3', platform: 'jd', category: '洗衣凝珠', rating: 1, text: '快洗不化' },
];

const PRD_MARKDOWN = [
  '# 洗衣凝珠冷水速溶方案',
  '',
  '## 四、需求清单',
  '',
  '### F-1 冷水速溶外膜（P0）',
  '- 来源洞察：I-1',
  '',
  '### F-2 防潮密封包装（P1）',
  '- 来源洞察：I-9',
  '',
].join('\n');

function feature(id: string, insightIds: string[]): Feature {
  return {
    id,
    name: `需求${id}`,
    description: '测试需求描述',
    priority: 'P1',
    userStory: '作为用户，我希望测试，以便验收',
    acceptanceCriteria: ['Given 条件，When 操作，Then 结果'],
    insightIds,
  };
}

function reviewJson(score: number, issues: CriticReview['issues'] = []): string {
  return JSON.stringify({ score, summary: '测试评审总结', issues });
}

function coverageOf(ratio: number, unverified = false): CitationCoverage {
  return {
    totalClaims: 2,
    coveredClaims: ratio === 1 ? 2 : ratio === 0.5 ? 1 : 0,
    ratio,
    unverified: unverified
      ? [{ location: 'features.json#F-2', statement: '需求F-2：测试需求描述' }]
      : [],
  };
}

describe('Critic：verdict 三条件由代码判定（架构 §4.3，R-NOD-07）', () => {
  const passReview: CriticReview = { score: 4.2, summary: 'ok', issues: [] };

  it('评分达标 + 覆盖率达标 + 无 P0 → pass', () => {
    expect(computeVerdict(passReview, coverageOf(1))).toBe('pass');
  });

  it('评分 < 3.5 → rework', () => {
    expect(computeVerdict({ ...passReview, score: 3.4, issues: [{ severity: 'P1', location: 'x', suggestion: 'y' }] }, coverageOf(1))).toBe('rework');
  });

  it('覆盖率 < 80% → rework（即使评分很高）', () => {
    expect(computeVerdict(passReview, coverageOf(0.5, true))).toBe('rework');
  });

  it('存在 P0 → rework（即使评分与覆盖率都达标）', () => {
    expect(
      computeVerdict(
        { ...passReview, issues: [{ severity: 'P0', location: 'prd.md#四', suggestion: '补验收标准' }] },
        coverageOf(1),
      ),
    ).toBe('rework');
  });

  it('模型评审未产出（score=null）→ rework，不用假分数冒充', () => {
    expect(computeVerdict({ score: null, summary: '失败', issues: [] }, coverageOf(1))).toBe('rework');
  });
});

describe('Critic 节点：产出 review-r{n}.md 与覆盖率标注', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-critic-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function createEnv(features: readonly Feature[]): {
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
      deliverables: ['prd'],
    });
    blackboard.writeFile('analyst', INSIGHTS_FILE, INSIGHTS_MARKDOWN);
    blackboard.writeJsonl('scout', REVIEWS_FILE, REVIEWS);
    blackboard.writeFile('designer', 'prd.md', PRD_MARKDOWN);
    blackboard.writeJson('designer', DESIGN_FEATURES_FILE, { features });
    return { clock, blackboard, ledger: new Ledger(blackboard, clock, NODE_BUDGETS) };
  }

  function run(
    env: ReturnType<typeof createEnv>,
    provider: ReturnType<typeof createScriptedProvider>,
    round = 1,
  ) {
    return createCriticNode({ provider }).run({
      taskId: 'task-1',
      topic: TOPIC,
      round,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });
  }

  it('全引用 + 高分 + 无 P0：verdict=pass，评审文件含评分与 100% 覆盖率', async () => {
    const env = createEnv([feature('F-1', ['I-1']), feature('F-2', ['I-2'])]);
    const output = await run(env, createScriptedProvider(() => reviewJson(4.2)));

    expect(output.status).toBe('ok');
    const data = output.data as { verdict: string; coverage: CitationCoverage };
    expect(data.verdict).toBe('pass');
    expect(data.coverage.ratio).toBe(1);

    const markdown = env.blackboard.readFile('critic', 'review-r1.md') ?? '';
    expect(markdown).toContain('结论：pass');
    expect(markdown).toContain('100.0%');
    expect(markdown).toContain('rubric 固定项');
    expect(markdown).not.toContain('未经数据验证');
  });

  it('半引用（覆盖率 50%）：verdict=rework，未溯源表述被标「未经数据验证」', async () => {
    const env = createEnv([feature('F-1', ['I-1']), feature('F-2', ['I-9'])]);
    const output = await run(env, createScriptedProvider(() => reviewJson(4.5)));

    const data = output.data as { verdict: string; coverage: CitationCoverage };
    expect(data.coverage.ratio).toBe(0.5);
    expect(data.verdict).toBe('rework'); // 覆盖率低只降级/判返工，不是 FAILED

    const markdown = env.blackboard.readFile('critic', 'review-r1.md') ?? '';
    expect(markdown).toContain('未经数据验证');
    expect(markdown).toContain('features.json#F-2');
    expect(markdown).toContain('50.0%');
  });

  it('P0 问题结构化落进评审文件（severity/location/suggestion 三要素）', async () => {
    const env = createEnv([feature('F-1', ['I-1'])]);
    const output = await run(
      env,
      createScriptedProvider(() =>
        reviewJson(2.8, [
          { severity: 'P0', location: 'prd.md#四、需求清单', suggestion: '为 F-1 补充可测验收标准' },
        ]),
      ),
    );

    const data = output.data as { verdict: string; review: CriticReview };
    expect(data.verdict).toBe('rework');
    expect(CriticReviewSchema.safeParse(data.review).success).toBe(true);
    expect(CitationCoverageSchema.safeParse((output.data as { coverage: unknown }).coverage).success).toBe(true);

    const markdown = env.blackboard.readFile('critic', 'review-r1.md') ?? '';
    expect(markdown).toContain('### P0');
    expect(markdown).toContain('prd.md#四、需求清单');
    expect(markdown).toContain('为 F-1 补充可测验收标准');
  });

  it('第 2 轮评审落到 review-r2.md，不改 design/ 产物（单写者）', async () => {
    const env = createEnv([feature('F-1', ['I-1'])]);
    const prdBefore = env.blackboard.readFile('designer', 'prd.md');
    const provider = createScriptedProvider(() => reviewJson(4.0));

    await run(env, provider, 1);
    await run(env, provider, 2);

    expect(nodeOutputFile('critic', 2)).toBe('review-r2.md');
    expect(env.blackboard.readFile('critic', 'review-r2.md')).not.toBeNull();
    expect(env.blackboard.readFile('designer', 'prd.md')).toBe(prdBefore);
  });

  it('模型三次输出非法：degraded + P0 待重跑，评审文件仍产出（R-ERR-04）', async () => {
    const env = createEnv([feature('F-1', ['I-1'])]);
    const provider = createScriptedProvider(() => JSON.stringify({ score: 9 }));
    const output = await run(env, provider);

    expect(output.status).toBe('degraded');
    expect(provider.calls).toBe(3);
    const data = output.data as { verdict: string; review: CriticReview };
    expect(data.verdict).toBe('rework');
    expect(data.review.score).toBeNull();

    const markdown = env.blackboard.readFile('critic', 'review-r1.md') ?? '';
    expect(markdown).toContain('未产出');
    expect(markdown).toContain('缺口清单');
  });

  it('features.json 校验失败：降级 0 需求 + 写明文件与校验错的 gap，不把任务打成 FAILED', async () => {
    const env = createEnv([feature('F-1', ['I-1'])]);
    env.blackboard.writeFile('designer', DESIGN_FEATURES_FILE, JSON.stringify({ features: 'not-an-array' }));
    const output = await run(env, createScriptedProvider(() => reviewJson(4.2)));

    expect(output.status).toBe('ok');
    const data = output.data as { coverage: CitationCoverage };
    expect(data.coverage.totalClaims).toBe(0);
    expect(output.gaps?.join('；')).toContain('design/features.json 校验失败（features');
    expect(output.gaps?.join('；')).toContain('引用覆盖率按 0 条需求计算');
    const markdown = env.blackboard.readFile('critic', 'review-r1.md') ?? '';
    expect(markdown).toContain('design/features.json 校验失败');
  });

  it('features.json 不是合法 JSON：同样降级 0 需求 + gap（与文件缺失同口径）', async () => {
    const env = createEnv([feature('F-1', ['I-1'])]);
    env.blackboard.writeFile('designer', DESIGN_FEATURES_FILE, '{"features": [');
    const output = await run(env, createScriptedProvider(() => reviewJson(4.2)));

    expect(output.status).toBe('ok');
    expect((output.data as { coverage: CitationCoverage }).coverage.totalClaims).toBe(0);
    expect(output.gaps?.join('；')).toContain('design/features.json 不是合法 JSON');
  });
});
