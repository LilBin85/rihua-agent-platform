import { NODE_BUDGETS, RIHUA_LAYOUT } from '../src/pipelines/rihua/constants.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Blackboard, type Clock } from '../src/core/blackboard.js';
import {
  DESIGN_FEATURES_FILE,
  DESIGN_PROTOTYPE_FILE,
  INSIGHTS_FILE,
  PLAN_FILE,
  nodeOutputFile,
} from '../src/pipelines/rihua/constants.js';
import { Ledger } from '../src/core/ledger.js';
import { createDesignerNode } from '../src/pipelines/rihua/nodes/designer.js';
import {
  FeaturesFileSchema,
  PrdSchema,
  type Prd,
} from '../src/pipelines/rihua/types.js';
import { fakeClock } from './helpers/clock.js';
import { createScriptedProvider } from './helpers/fake-llm-provider.js';

const TOPIC = '洗衣凝珠在年轻家庭市场的产品机会';

const INSIGHTS_MARKDOWN = [
  `# 洞察报告：${TOPIC}`,
  '',
  '## 机会点',
  '',
  '- **I-1** 外膜速溶是主要机会 —— 引用：jd-2',
  '',
  '## 差评归因',
  '',
  '- **I-2** 溶解不足指向配方与快洗场景 —— 引用：jd-3',
  '',
  '## 需求优先级',
  '',
  '- **I-3**（P0）优先解决溶解性 —— 引用：jd-2',
  '',
].join('\n');

function prdJson(): string {
  const prd: Prd = {
    title: '洗衣凝珠冷水速溶方案',
    background: '洞察显示外膜溶解是最大痛点。',
    goals: ['提升冷水与快洗场景的溶解率'],
    nonGoals: ['不做香型创新'],
    features: [
      {
        id: 'F-1',
        name: '冷水速溶外膜',
        description: '改进外膜配方，缩短冷水溶解时间。',
        priority: 'P0',
        userStory: '作为年轻家庭用户，我希望冷水也能快速溶解，以便不用等热水。',
        acceptanceCriteria: ['Given 15℃ 水温，When 标准程序洗涤，Then 外膜残留率低于 1%'],
        insightIds: ['I-1', 'I-2'],
      },
      {
        id: 'F-2',
        name: '防潮密封包装',
        description: '改进密封结构，减少运输受潮粘连。',
        priority: 'P1',
        userStory: '作为囤货用户，我希望包装防潮，以便长期存放不粘连。',
        acceptanceCriteria: ['Given 30 天开合使用，When 存放于潮湿环境，Then 无粘连'],
        insightIds: ['I-2'],
      },
    ],
    risks: ['配方改进需测试支撑', '功效表述需合规审核'],
    metrics: ['差评率下降 30%'],
    prototypeBrief: ['商详页突出速溶卖点'],
  };
  return JSON.stringify(prd);
}

describe('Designer：三件产物与 features↔prd 一致性（架构 §5.2/§8.1）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-designer-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function createEnv(): { clock: Clock; blackboard: Blackboard; ledger: Ledger } {
    const clock = fakeClock();
    const blackboard = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, clock);
    blackboard.initState('task-1');
    blackboard.writeJson('plan', PLAN_FILE, {
      topic: TOPIC,
      scope: { category: '洗衣凝珠', region: '全国', audience: '年轻家庭' },
      dataSources: ['dataset'],
      targetReviewCount: 200,
      deliverables: ['insights', 'prd'],
    });
    blackboard.writeFile('analyst', INSIGHTS_FILE, INSIGHTS_MARKDOWN);
    return { clock, blackboard, ledger: new Ledger(blackboard, clock, NODE_BUDGETS) };
  }

  it('产出 prd.md / features.json / prototype-brief.md，且 features 全部被 prd.md 引用', async () => {
    const env = createEnv();
    const before = env.blackboard.readFile('analyst', INSIGHTS_FILE);
    const output = await createDesignerNode({
      provider: createScriptedProvider(() => prdJson()),
    }).run({
      taskId: 'task-1',
      topic: TOPIC,
      round: 1,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    expect(output.status).toBe('ok');
    expect(PrdSchema.safeParse(output.data).success).toBe(true);

    // 三件产物齐备
    expect(env.blackboard.readFile('designer', 'prd.md')).not.toBeNull();
    expect(env.blackboard.readFile('designer', DESIGN_FEATURES_FILE)).not.toBeNull();
    expect(env.blackboard.readFile('designer', DESIGN_PROTOTYPE_FILE)).not.toBeNull();

    // features.json 过 Zod，且每条需求都能在 prd.md 里被引用到（不许互不相干）
    const featuresFile = FeaturesFileSchema.parse(
      env.blackboard.readJsonOf('designer', DESIGN_FEATURES_FILE),
    );
    expect(featuresFile.features).toHaveLength(2);
    const markdown = env.blackboard.readFile('designer', 'prd.md') ?? '';
    for (const feature of featuresFile.features) {
      expect(markdown).toContain(feature.id);
      expect(markdown).toContain(feature.name);
    }
    // 追溯关系保留在 features.json（M2-5 覆盖率消费）
    expect(featuresFile.features[0]?.insightIds).toEqual(['I-1', 'I-2']);

    // 单写者：Designer 不碰 analysis/
    expect(env.blackboard.readFile('analyst', INSIGHTS_FILE)).toBe(before);
  });

  it('第 2 轮按架构 §8.1 落 prd-r2.md，而不是覆盖 prd.md', async () => {
    const env = createEnv();
    const node = createDesignerNode({ provider: createScriptedProvider(() => prdJson()) });

    await node.run({
      taskId: 'task-1',
      topic: TOPIC,
      round: 1,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });
    await node.run({
      taskId: 'task-1',
      topic: TOPIC,
      round: 2,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    expect(nodeOutputFile('designer', 1)).toBe('prd.md');
    expect(nodeOutputFile('designer', 2)).toBe('prd-r2.md');
    expect(env.blackboard.readFile('designer', 'prd-r2.md')).not.toBeNull();
    // 第 1 轮产物仍在（返工不改写历史）
    expect(env.blackboard.readFile('designer', 'prd.md')).not.toBeNull();
  });

  it('模型三次输出非法：降级为数据缺口版 PRD，三件产物仍然可用（R-ERR-04）', async () => {
    const env = createEnv();
    const provider = createScriptedProvider(() => JSON.stringify({ title: '缺字段' }));
    const output = await createDesignerNode({ provider }).run({
      taskId: 'task-1',
      topic: TOPIC,
      round: 1,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    expect(output.status).toBe('degraded');
    expect(provider.calls).toBe(3);
    expect(output.gaps?.some((gap) => gap.includes('PRD'))).toBe(true);

    const markdown = env.blackboard.readFile('designer', 'prd.md') ?? '';
    expect(markdown).toContain('缺口清单');
    const featuresFile = FeaturesFileSchema.parse(
      env.blackboard.readJsonOf('designer', DESIGN_FEATURES_FILE),
    );
    expect(featuresFile.features).toEqual([]);
    expect(env.blackboard.readFile('designer', DESIGN_PROTOTYPE_FILE)).not.toBeNull();
  });
});
