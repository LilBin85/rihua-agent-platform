import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ToolCall } from '@earendil-works/pi-ai';
import { parseFrontmatter, stripFrontmatter } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BUILTIN_SKILL_NAMES,
  type CustomSkillInjection,
} from '../../src/contracts/agent-settings.js';
import { Blackboard, type Clock } from '../../src/core/blackboard.js';
import { SUBAGENT_TOOL_NAME, type Budget } from '../../src/core/constants.js';
import {
  createDeterministicHarnessRuntime,
  type DeterministicStreamRequest,
} from '../../src/core/harness/model-runtime.js';
import {
  createDelegateExecutor,
  runSubagent,
} from '../../src/core/harness/subagent-runner.js';
import { Ledger } from '../../src/core/ledger.js';
import { completionStream } from '../../src/core/llm-provider.js';
import type { PipelineLayout } from '../../src/core/pipeline.js';
import type { LlmProvider } from '../../src/core/types.js';
import {
  FINAL_REPORT_FILE,
  FEATURES_FILE,
  INSIGHTS_FILE,
  PRD_FILE,
  PRODUCT_DESIGNER_AGENT_ID,
  PRODUCT_DESIGNER_BUDGET,
  PRODUCT_DESIGNER_MAX_TURNS,
  PROTOTYPE_BRIEF_FILE,
  REPORT_DISCLAIMER_TEXT,
  SUBMIT_REPORT_TOOL_NAME,
  UNVERIFIED_DATA_TAG,
} from '../../src/agents/product-designer/constants.js';
import { createProductDesignerSubagentSpec } from '../../src/agents/product-designer/index.js';
import { renderDataFactsMarkdown } from '../../src/agents/product-designer/render.js';
import {
  PRODUCT_DESIGNER_SKILL_TEXTS,
  ProductDesignerSkillError,
  buildProductDesignerSystemPrompt,
  loadProductDesignerSkills,
} from '../../src/agents/product-designer/skills.js';
import type {
  Feature,
  Insight,
  Prd,
  SubmitResearchReportInput,
  UpstreamDataQueries,
} from '../../src/agents/product-designer/types.js';
import {
  checkPrd12Rules,
  computeReportCitationCoverage,
  scanAdLawCompliance,
  validateResearchReport,
} from '../../src/agents/product-designer/validator.js';

const FULL_M9_LAYOUT: PipelineLayout = {
  initialState: 'INIT',
  terminalStates: ['DONE', 'FAILED'],
  taskSubdirs: ['raw', 'data', 'design', 'sessions'],
  nodeWriteDir: {
    supervisor: '.',
    'review-scout': 'raw',
    'data-analyst': 'data',
    'product-designer': 'design',
  },
};

const ISOLATED_LAYOUT: PipelineLayout = {
  initialState: 'INIT',
  terminalStates: ['DONE', 'FAILED'],
  taskSubdirs: ['design', 'sessions'],
  nodeWriteDir: {
    supervisor: '.',
    'product-designer': 'design',
  },
};

const SUPERVISOR_BUDGET: Budget = {
  tokens: 500_000,
  toolCalls: 20,
  llmCalls: 12,
  wallclockMs: 600_000,
};

function createTestClock(start = 1_700_000_000_000): Clock {
  let nowMs = start;
  return {
    now: () => {
      nowMs += 100;
      return nowMs;
    },
    sleep: async () => undefined,
  };
}

function makeToolCall(id: string, name: string, args: ToolCall['arguments']): ToolCall {
  return { type: 'toolCall', id, name, arguments: args };
}

function createScriptedProvider(
  responder: (
    req: DeterministicStreamRequest & { readonly node?: string },
  ) => ReturnType<Parameters<typeof createDeterministicHarnessRuntime>[0]['responder']>,
): LlmProvider {
  return {
    name: 'scripted-product-designer-test',
    chat: async () => {
      throw new Error('unexpected legacy chat call');
    },
    createHarnessRuntime: (context) =>
      createDeterministicHarnessRuntime({
        zeroCostModels: true,
        responder: (req) =>
          responder({ ...req, ...(context?.node !== undefined ? { node: context.node } : {}) }),
      }),
  };
}

function createToolUseStream(
  req: DeterministicStreamRequest,
  clock: Clock,
  toolCalls: readonly ToolCall[],
) {
  return completionStream({
    role: 'assistant',
    content: [...toolCalls],
    api: req.model.api,
    provider: req.model.provider,
    model: req.model.id,
    usage: {
      input: 120,
      output: 40,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 160,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'toolUse',
    timestamp: clock.now(),
  });
}

function buildValidInsights(sourceIds: readonly string[] = ['jd-1', 'jd-2', 'tm-1']): Insight[] {
  return [
    {
      id: 'I-1',
      kind: 'negative_attribution',
      statement: '冷水快洗外膜溶解不完全导致衣物残留',
      sourceIds: [sourceIds[0] ?? 'jd-1'],
      priority: 'P0',
    },
    {
      id: 'I-2',
      kind: 'opportunity',
      statement: '有幼儿家庭对防儿童误食安全包装有强需求',
      sourceIds: [sourceIds[1] ?? 'jd-2'],
      priority: 'P0',
    },
    {
      id: 'I-3',
      kind: 'priority',
      statement: '按衣物量明确单颗投放指引可降低用量误解',
      sourceIds: [sourceIds[2] ?? 'tm-1'],
      priority: 'P1',
    },
  ];
}

function buildValidFeature(
  index: number,
  priority: Feature['priority'],
  insightIds: readonly string[],
  overrides: Partial<Feature> = {},
): Feature {
  return {
    id: `F-${index}`,
    name: `冷水速溶与安全优化-${index}`,
    description: '采用低温速溶水溶膜并配套防儿童误食包装警示',
    priority,
    userStory: '作为有幼儿的年轻家庭用户，我希望凝珠冷水速溶且包装安全，以便省心洗衣',
    acceptanceCriteria: [
      `Given 15℃ 快洗模式，When 投放 1 颗凝珠，Then 10 分钟内完全溶解无残留（F-${index}）`,
    ],
    insightIds: [...insightIds],
    ...overrides,
  };
}

function buildValidPrd(overrides: Partial<Prd> = {}): Prd {
  return {
    title: '洗衣凝珠年轻家庭安全速溶方案',
    background: '基于真实评论洞察与数据中台指标，针对冷水残留与儿童安全痛点立项改造。',
    goals: ['降低冷水快洗残留差评', '补齐凝珠包装防儿童开启结构与警示'],
    nonGoals: ['本期不涉及营销投放与渠道返利策略', '不宣称任何医疗、治疗功效'],
    features: [
      buildValidFeature(1, 'P0', ['I-1']),
      buildValidFeature(2, 'P0', ['I-2'], {
        name: '儿童安全包装与警示',
        description: '增加防儿童开启盒锁并在包装及详情页标注远离儿童、勿入口、勿直接接触潮湿皮肤、单独存放',
      }),
      buildValidFeature(3, 'P1', ['I-3'], {
        name: '单颗投放量指引',
        description: '明确 8-10 件衣物对应 1 颗的投放标准',
      }),
    ],
    risks: [
      '广告法合规风险：禁止使用绝对化用语，功效宣称需检测条件支撑',
      '安全警示：凝珠必须标注远离儿童、勿入口、勿用手直接接触潮湿皮肤、单独存放',
    ],
    metrics: ['差评率季度环比下降', '冷水残留类投诉占比下降'],
    prototypeBrief: ['详情页首屏投放指引卡', '包装盒盖防儿童开启卡扣与四项安全警示区'],
    ...overrides,
  };
}

function buildValidReport(
  sourceIds: readonly string[] = ['jd-1', 'jd-2', 'tm-1'],
): SubmitResearchReportInput {
  return {
    summary: '年轻家庭购买洗衣凝珠的核心痛点集中在冷水快洗残留、儿童误食安全担忧及单次投放预期错配。',
    insights: buildValidInsights(sourceIds),
    prd: buildValidPrd(),
  };
}

function seedReviews(blackboard: Blackboard, sourceIds: readonly string[]): void {
  blackboard.writeJsonl(
    'review-scout',
    'reviews.jsonl',
    sourceIds.map((sourceId, index) => ({
      sourceId,
      platform: index % 2 === 0 ? 'jd' : 'tmall',
      category: '洗衣凝珠',
      rating: index < 2 ? 2 : 4,
      text: `评论样本 ${sourceId}`,
    })),
  );
}

function seedDataQueries(blackboard: Blackboard): UpstreamDataQueries {
  const payload: UpstreamDataQueries = {
    v: 1,
    queries: [
      {
        rows: [{ category: '洗衣凝珠', value: 58244280 }],
        rowCount: 1,
        evidence: {
          queryId: 'q-gmv-001',
          role: 'category_manager',
          metric: {
            name: 'gmv',
            label: '成交总额',
            description: '含税成交金额',
            expression: 'SUM(f.gmv)',
            unit: 'CNY',
          },
          dimensions: ['category'],
          timeRange: { start: '2025-01-01', end: '2025-12-31' },
          filters: [{ dimension: 'category', values: ['洗衣凝珠'], source: 'user' }],
        },
        sql: "SELECT d.category, SUM(f.gmv) AS value FROM fact_sales f WHERE d.category = '洗衣凝珠'",
        validation: { ok: true, gaps: [], issues: [] },
      },
      {
        rows: [{ category: '洗衣凝珠', value: 0.1121 }],
        rowCount: 1,
        evidence: {
          queryId: 'q-neg-002',
          role: 'category_manager',
          metric: {
            name: 'negative_review_rate',
            label: '差评率',
            description: '1-2 星评论占比',
            expression: 'SUM(f.neg_cnt) / COUNT(*)',
            unit: 'ratio',
          },
          dimensions: ['category'],
          timeRange: { start: '2025-01-01', end: '2025-12-31' },
          filters: [{ dimension: 'category', values: ['洗衣凝珠'], source: 'user' }],
        },
        validation: { ok: true, gaps: [], issues: [] },
      },
    ],
    gaps: [],
    selfCorrectionRounds: 0,
    rawSqlRejected: 0,
  };
  blackboard.writeJson('data-analyst', 'queries.json', payload);
  return payload;
}

describe('M9-2 product-designer：Skill 加载、校验与子 Agent 闭环', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm9-2-designer-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('① 4 份内置 SKILL.md 完整加载校验 + 自定义 Skill 按节点过滤注入', () => {
    const skillsDir = path.resolve(
      import.meta.dirname,
      '../../src/agents/product-designer/skills',
    );
    for (const name of BUILTIN_SKILL_NAMES) {
      const filePath = path.join(skillsDir, name, 'SKILL.md');
      const raw = fs.readFileSync(filePath, 'utf8');
      const { frontmatter, body } = parseFrontmatter(raw);
      expect(frontmatter.name).toBe(name);
      expect(body.length).toBeGreaterThan(200);
      expect(stripFrontmatter(raw)).toBe(PRODUCT_DESIGNER_SKILL_TEXTS[name]);
    }

    const customSkills: CustomSkillInjection[] = [
      {
        id: 'pd-extra',
        name: '母婴合规补充规则',
        content: '涉及母婴人群必须说明适用月龄限制。',
        nodes: ['product-designer'],
      },
      {
        id: 'analyst-only',
        name: '仅数据问数使用',
        content: '不得注入到 product-designer',
        nodes: ['data-analyst'],
      },
    ];
    const systemPrompt = buildProductDesignerSystemPrompt('基础指令', customSkills);
    for (const name of BUILTIN_SKILL_NAMES) {
      expect(systemPrompt).toContain(`### ${name}`);
      expect(systemPrompt).toContain(PRODUCT_DESIGNER_SKILL_TEXTS[name]);
    }
    expect(systemPrompt).toContain('母婴合规补充规则');
    expect(systemPrompt).toContain('涉及母婴人群必须说明适用月龄限制。');
    expect(systemPrompt).not.toContain('仅数据问数使用');

    // 异常目录校验（R-ERR-03）
    const brokenDir = path.join(rootDir, 'broken-skills');
    fs.cpSync(skillsDir, brokenDir, { recursive: true });
    fs.rmSync(path.join(brokenDir, 'ad-law-compliance'), { recursive: true, force: true });
    expect(() => loadProductDesignerSkills(brokenDir)).toThrow(ProductDesignerSkillError);
    expect(() => loadProductDesignerSkills(brokenDir)).toThrow(/缺少 skill：ad-law-compliance/);
  });

  it('② 纯函数校验器：引用覆盖率、PRD 12 项与《广告法》正反例（排除 risks/nonGoals 误报）', () => {
    const validIds = new Set(['jd-1', 'jd-2', 'tm-1']);

    // 1. 引用覆盖率 < 80% 与虚假 sourceId
    const badCoverage = computeReportCitationCoverage(
      [
        { id: 'I-1', kind: 'opportunity', statement: '真实洞察', sourceIds: ['jd-1'] },
        { id: 'I-2', kind: 'priority', statement: '虚假引用', sourceIds: ['fake-999'] },
      ],
      [
        buildValidFeature(1, 'P0', ['I-1']),
        buildValidFeature(2, 'P1', ['I-2']),
        buildValidFeature(3, 'P2', ['I-missing']),
      ],
      validIds,
    );
    expect(badCoverage.ratio).toBeCloseTo(1 / 3, 4);
    expect(badCoverage.unverified).toHaveLength(2);
    expect(badCoverage.invalidInsightSources).toEqual([
      { insightId: 'I-2', invalidSourceIds: ['fake-999'] },
    ]);
    expect(badCoverage.issues.some((issue) => issue.severity === 'P0')).toBe(true);

    // 2. PRD 12 项检查（对齐 evals/golden/prd-checklist.json）
    const validChecklist = checkPrd12Rules(buildValidPrd());
    expect(validChecklist.passedCount).toBe(12);
    expect(validChecklist.issues).toHaveLength(0);

    const brokenPrd = buildValidPrd({
      nonGoals: [],
      risks: ['普通供应链延迟'], // 缺合规/广告法/安全关键词 -> C-08 失败
      features: [
        buildValidFeature(1, 'P0', ['I-1'], { acceptanceCriteria: [] }),
        buildValidFeature(2, 'P0', ['I-2']),
        buildValidFeature(3, 'P0', []), // P0=3 (>2) 且无 insightIds
      ].slice(0, 3),
    });
    const brokenChecklist = checkPrd12Rules(brokenPrd);
    expect(brokenChecklist.passedCount).toBeLessThan(12);
    const failedIds = brokenChecklist.items.filter((i) => !i.pass).map((i) => i.id);
    expect(failedIds).toEqual(expect.arrayContaining(['C-03', 'C-08', 'C-10', 'C-11', 'C-12']));

    // 3. 《广告法》扫描：排除 risks/nonGoals；卖点命中绝对化/医疗报 P0；凝珠缺儿童警示报 P1
    const cleanPrd = buildValidPrd({
      nonGoals: ['不宣称治疗、医疗或根治效果'],
      risks: ['广告法风险：禁用最佳、第一、100%等绝对化用语；安全：远离儿童、勿入口'],
    });
    expect(scanAdLawCompliance(cleanPrd, '洗衣凝珠')).toHaveLength(0);

    const dirtyPrd = buildValidPrd({
      goals: ['提升快洗溶解度'],
      features: [
        buildValidFeature(1, 'P0', ['I-1'], {
          name: '全网最低最佳凝珠',
          description: '具有消炎治疗皮肤过敏功效',
        }),
        buildValidFeature(2, 'P1', ['I-2'], {
          description: '包装简洁',
        }),
        buildValidFeature(3, 'P2', ['I-3'], {
          description: '明确投放颗数',
        }),
      ],
      risks: ['广告法合规风险'],
      prototypeBrief: ['首页展示'],
    });
    const adIssues = scanAdLawCompliance(dirtyPrd, '洗衣凝珠');
    expect(adIssues.filter((i) => i.severity === 'P0').length).toBeGreaterThanOrEqual(2);
    expect(adIssues.some((i) => i.severity === 'P1' && i.suggestion.includes('儿童安全警示'))).toBe(true);

    // 4. validateResearchReport 汇总校验：有评论通过 vs 无评论仅记缺口不返工
    const fullPass = validateResearchReport({
      insights: buildValidInsights(['jd-1', 'jd-2', 'tm-1']),
      prd: buildValidPrd(),
      validReviewSourceIds: validIds,
      contextText: '洗衣凝珠',
    });
    expect(fullPass.passed).toBe(true);
    expect(fullPass.checklist.passedCount).toBe(12);
    expect(fullPass.coverage.ratio).toBe(1);

    const noReviewsValidation = validateResearchReport({
      insights: buildValidInsights(['jd-1', 'jd-2', 'tm-1']),
      prd: buildValidPrd(),
      validReviewSourceIds: new Set<string>(),
      contextText: '洗衣凝珠',
    });
    expect(noReviewsValidation.hasReviewData).toBe(false);
    expect(noReviewsValidation.passed).toBe(true);
    expect(noReviewsValidation.gaps.length).toBeGreaterThan(0);
  });

  it('③ 校验拦截（覆盖率/12项/广告法）返回结构化 issues[] 驱动第 2 次自修通过 + 事后事实表原样保留', async () => {
    const clock = createTestClock();
    const blackboard = Blackboard.open(rootDir, 'task-rework-pass', FULL_M9_LAYOUT, clock);
    blackboard.initState('task-rework-pass');
    seedReviews(blackboard, ['jd-1', 'jd-2', 'tm-1']);
    seedDataQueries(blackboard);

    const ledger = new Ledger(blackboard, clock, {
      supervisor: SUPERVISOR_BUDGET,
      [PRODUCT_DESIGNER_AGENT_ID]: PRODUCT_DESIGNER_BUDGET,
    });

    const spec = createProductDesignerSubagentSpec({
      customSkills: [
        {
          id: 'custom-tone',
          name: '客观表达规则',
          content: '禁止使用主观修饰词。',
          nodes: ['product-designer'],
        },
      ],
    });
    expect(spec.maxTurns).toBe(PRODUCT_DESIGNER_MAX_TURNS);

    const toolResultsSeenByModel: string[] = [];
    const provider = createScriptedProvider((req) => {
      expect(req.prompt.system).toContain('客观表达规则');
      expect(req.prompt.system).toContain('ad-law-compliance');
      expect(req.prompt.system).toContain('58244280');
      expect(req.prompt.system).toContain('q-gmv-001');

      if (req.callIndex === 1) {
        const badReport = buildValidReport(['jd-1', 'jd-2', 'tm-1']);
        badReport.insights[1] = {
          id: 'I-2',
          kind: 'opportunity',
          statement: '伪造引用洞察',
          sourceIds: ['hallucinated-999'],
        };
        badReport.prd = buildValidPrd({
          nonGoals: [], // C-03 fail
          features: [
            buildValidFeature(1, 'P0', ['I-1'], { name: '全网最低第一速溶膜' }), // 绝对化 P0
            buildValidFeature(2, 'P0', ['I-2']),
          ], // C-09 fail (<3) + coverage < 80%
        });
        return createToolUseStream(req, clock, [
          makeToolCall('tc-1', SUBMIT_REPORT_TOOL_NAME, badReport),
        ]);
      }

      const lastToolMsg = [...req.prompt.messages]
        .reverse()
        .find((msg) => msg.role === 'toolResult');
      if (lastToolMsg !== undefined && 'content' in lastToolMsg) {
        const text = lastToolMsg.content
          .flatMap((part) => (part.type === 'text' ? [part.text] : []))
          .join('');
        toolResultsSeenByModel.push(text);
      }

      return createToolUseStream(req, clock, [
        makeToolCall(
          'tc-2',
          SUBMIT_REPORT_TOOL_NAME,
          buildValidReport(['jd-1', 'jd-2', 'tm-1']),
        ),
      ]);
    });

    const result = await runSubagent(spec, {
      task: '分析洗衣凝珠在年轻家庭市场的产品机会',
      context: '已完成评论采集与 GMV/差评率问数',
      parentRunId: 'sup-run-1',
      parentToolCallId: 'del-1',
      provider,
      blackboard,
      ledger,
      clock,
    });

    expect(result.turns).toBe(2);
    expect(result.status).toBe('ok');
    expect(toolResultsSeenByModel).toHaveLength(1);
    const reworkPayload = JSON.parse(toolResultsSeenByModel[0] ?? '{}') as {
      status: string;
      issues: { severity: string; location: string; suggestion: string }[];
    };
    expect(reworkPayload.status).toBe('rework_required');
    expect(reworkPayload.issues.some((i) => i.severity === 'P0' && i.suggestion.includes('hallucinated-999'))).toBe(true);
    expect(reworkPayload.issues.some((i) => i.severity === 'P0' && i.suggestion.includes('[C-03]'))).toBe(true);
    expect(reworkPayload.issues.some((i) => i.severity === 'P0' && i.suggestion.includes('绝对化用语'))).toBe(true);

    // 5 份产物全部落盘于 design/
    for (const file of [
      INSIGHTS_FILE,
      PRD_FILE,
      FEATURES_FILE,
      PROTOTYPE_BRIEF_FILE,
      FINAL_REPORT_FILE,
    ]) {
      expect(blackboard.readFile(PRODUCT_DESIGNER_AGENT_ID, file), file).not.toBeNull();
    }

    const finalReport = blackboard.readFile(PRODUCT_DESIGNER_AGENT_ID, FINAL_REPORT_FILE) ?? '';
    expect(finalReport).toContain('状态：ok');
    expect(finalReport).toContain('引用覆盖率 100.0%');
    expect(finalReport).toContain('58244280');
    expect(finalReport).toContain('0.1121');
    expect(finalReport).toContain('queryId=q-gmv-001');
    expect(finalReport).toContain('queryId=q-neg-002');
    expect(finalReport).toContain(REPORT_DISCLAIMER_TEXT);
    expect(finalReport).not.toContain(UNVERIFIED_DATA_TAG);

    // 账本记录 2 次 LLM + 2 次 tool
    const lines = blackboard
      .readLedgerLines()
      .filter((line) => line.node === PRODUCT_DESIGNER_AGENT_ID);
    expect(lines.filter((l) => l.type === 'llm')).toHaveLength(2);
    expect(lines.filter((l) => l.type === 'tool' && l.name === SUBMIT_REPORT_TOOL_NAME)).toHaveLength(2);
  });

  it('④ 连续 3 次未过触发降级落盘（含【未经数据验证】+ 评审附录 + 免责声明，不进入第 4 次）', async () => {
    const clock = createTestClock();
    const blackboard = Blackboard.open(rootDir, 'task-degraded-3', FULL_M9_LAYOUT, clock);
    blackboard.initState('task-degraded-3');
    seedReviews(blackboard, ['jd-1', 'jd-2']);

    const ledger = new Ledger(blackboard, clock, {
      supervisor: SUPERVISOR_BUDGET,
      [PRODUCT_DESIGNER_AGENT_ID]: PRODUCT_DESIGNER_BUDGET,
    });

    const provider = createScriptedProvider((req) => {
      const bad = buildValidReport(['jd-1', 'jd-2']);
      bad.insights = [
        { id: 'I-1', kind: 'opportunity', statement: '无效洞察', sourceIds: ['not-exist'] },
      ];
      bad.prd = buildValidPrd({ nonGoals: [] });
      return createToolUseStream(req, clock, [
        makeToolCall(`tc-${req.callIndex}`, SUBMIT_REPORT_TOOL_NAME, bad),
      ]);
    });

    const result = await runSubagent(createProductDesignerSubagentSpec(), {
      task: '分析洗衣凝珠机会',
      parentRunId: 'sup-run-2',
      parentToolCallId: 'del-2',
      provider,
      blackboard,
      ledger,
      clock,
    });

    expect(result.turns).toBe(3); // 1 初稿 + 2 次自修 = 3 次达上限停止
    expect(result.output).toContain('status=degraded');
    expect(result.output).toContain(UNVERIFIED_DATA_TAG);

    const prdMd = blackboard.readFile(PRODUCT_DESIGNER_AGENT_ID, PRD_FILE) ?? '';
    expect(prdMd).toContain('状态：degraded');
    expect(prdMd).toContain(UNVERIFIED_DATA_TAG);

    const finalReport = blackboard.readFile(PRODUCT_DESIGNER_AGENT_ID, FINAL_REPORT_FILE) ?? '';
    expect(finalReport).toContain('状态：degraded');
    expect(finalReport).toContain(UNVERIFIED_DATA_TAG);
    expect(finalReport).toContain('## 五、评审意见附录');
    expect(finalReport).toContain('[P0]');
    expect(finalReport).toContain('连续 2 轮自修仍未通过全部校验');
    expect(finalReport).toContain(REPORT_DISCLAIMER_TEXT);
  });

  it('⑤ 无评论数据（无上游写区或空 reviews.jsonl）降级不死循环，仍校验 PRD 12 项与广告法', async () => {
    const clock = createTestClock();
    // 使用未声明 review-scout / data-analyst 写区的极简布局验证温和兼容
    const blackboard = Blackboard.open(rootDir, 'task-no-reviews', ISOLATED_LAYOUT, clock);
    blackboard.initState('task-no-reviews');

    const ledger = new Ledger(blackboard, clock, {
      supervisor: SUPERVISOR_BUDGET,
      [PRODUCT_DESIGNER_AGENT_ID]: PRODUCT_DESIGNER_BUDGET,
    });

    const provider = createScriptedProvider((req) => {
      if (req.callIndex === 1) {
        // 第 1 次缺 nonGoals（测试无评论数据时仍严格校验 PRD 12 项）
        const missingSection: SubmitResearchReportInput = {
          summary: '无评论数据下的假设性机会分析',
          insights: [
            {
              id: 'I-1',
              kind: 'opportunity',
              statement: '假设冷水速溶是重点优化方向',
              sourceIds: [],
            },
          ],
          prd: buildValidPrd({
            nonGoals: [],
            features: [
              buildValidFeature(1, 'P0', ['I-1']),
              buildValidFeature(2, 'P0', ['I-1']),
              buildValidFeature(3, 'P1', ['I-1']),
            ],
          }),
        };
        return createToolUseStream(req, clock, [
          makeToolCall('tc-nr-1', SUBMIT_REPORT_TOOL_NAME, missingSection),
        ]);
      }

      // 第 2 次补齐 nonGoals，依然无评论 sourceIds（覆盖率=0），不应再因覆盖率打回
      const fixedWithoutReviews: SubmitResearchReportInput = {
        summary: '无评论数据下的假设性机会分析',
        insights: [
          {
            id: 'I-1',
            kind: 'opportunity',
            statement: '假设冷水速溶是重点优化方向',
            sourceIds: [],
          },
        ],
        prd: buildValidPrd({
          features: [
            buildValidFeature(1, 'P0', ['I-1']),
            buildValidFeature(2, 'P0', ['I-1']),
            buildValidFeature(3, 'P1', ['I-1']),
          ],
        }),
      };
      return createToolUseStream(req, clock, [
        makeToolCall('tc-nr-2', SUBMIT_REPORT_TOOL_NAME, fixedWithoutReviews),
      ]);
    });

    const result = await runSubagent(createProductDesignerSubagentSpec(), {
      task: '分析洗衣凝珠新品机会',
      parentRunId: 'sup-run-3',
      parentToolCallId: 'del-3',
      provider,
      blackboard,
      ledger,
      clock,
    });

    expect(result.turns).toBe(2);
    const finalReport = blackboard.readFile(PRODUCT_DESIGNER_AGENT_ID, FINAL_REPORT_FILE) ?? '';
    expect(finalReport).toContain('状态：degraded');
    expect(finalReport).toContain('上游评论数据为空');
    expect(finalReport).toContain(UNVERIFIED_DATA_TAG);
    expect(finalReport).toContain('PRD 12 项检查：12 / 12');
    expect(finalReport).toContain(REPORT_DISCLAIMER_TEXT);
  });

  it('⑥ 模型未调工具兜底降级落盘、损坏 queries.json 容错、阻断白名单外工具与委托工具', async () => {
    const clock = createTestClock();
    const blackboard = Blackboard.open(rootDir, 'task-fallback-and-policy', FULL_M9_LAYOUT, clock);
    blackboard.initState('task-fallback-and-policy');
    // 写入损坏的 queries.json 与空 reviews.jsonl
    blackboard.writeFile('data-analyst', 'queries.json', '{not valid json');
    blackboard.writeFile('review-scout', 'reviews.jsonl', 'corrupt-line\n');

    const ledger = new Ledger(blackboard, clock, {
      supervisor: SUPERVISOR_BUDGET,
      [PRODUCT_DESIGNER_AGENT_ID]: PRODUCT_DESIGNER_BUDGET,
    });

    const spec = createProductDesignerSubagentSpec();
    const provider = createScriptedProvider((req) => {
      if (req.callIndex === 1) {
        // 尝试调用白名单外工具（含禁止递归的 delegate_subagent）
        return createToolUseStream(req, clock, [
          makeToolCall('tc-illegal', SUBAGENT_TOOL_NAME, { agent: 'data-analyst', task: '套娃' }),
        ]);
      }
      // 第 2 轮直接纯文本结束，未提交 submit_research_report
      return '我直接口头总结一下，不调用工具了。';
    });

    const delegate = createDelegateExecutor({
      specs: [spec],
      parentNode: 'supervisor',
      parentRunId: 'sup-run-4',
      provider,
      blackboard,
      ledger,
      clock,
    });

    const delegatedResult = await delegate.execute('del-fallback', {
      agent: PRODUCT_DESIGNER_AGENT_ID,
      task: '输出洗衣凝珠方案',
    });
    expect(delegatedResult.isError).not.toBe(true);
    const text = (delegatedResult.content[0] as { text: string }).text;
    expect(text).toContain('status=degraded');
    expect(text).toContain(UNVERIFIED_DATA_TAG);

    // 5 份兜底产物全部存在，记录 JSON 损坏与未调工具缺口
    for (const file of [
      INSIGHTS_FILE,
      PRD_FILE,
      FEATURES_FILE,
      PROTOTYPE_BRIEF_FILE,
      FINAL_REPORT_FILE,
    ]) {
      expect(blackboard.readFile(PRODUCT_DESIGNER_AGENT_ID, file), file).not.toBeNull();
    }
    const finalReport = blackboard.readFile(PRODUCT_DESIGNER_AGENT_ID, FINAL_REPORT_FILE) ?? '';
    expect(finalReport).toContain('状态：degraded');
    expect(finalReport).toContain('queries.json JSON 解析失败');
    expect(finalReport).toContain('reviews.jsonl 有 1 行损坏');
    expect(finalReport).toContain(`模型未调用 ${SUBMIT_REPORT_TOOL_NAME}`);
    expect(finalReport).toContain(REPORT_DISCLAIMER_TEXT);

    // policy.blocked 记下白名单外工具拦截
    const trace = blackboard.readTraceEntries();
    expect(
      trace.some(
        (entry) =>
          entry.node === PRODUCT_DESIGNER_AGENT_ID &&
          entry.kind === 'policy.blocked' &&
          entry.toolName === SUBAGENT_TOOL_NAME,
      ),
    ).toBe(true);

    // renderDataFactsMarkdown(null) 为空，non-null 保留原始值
    expect(renderDataFactsMarkdown(null)).toBe('');
  });

  it('⑦ 静态扫描：三子 Agent 之间跨 import = 0，且不 import pipelines / mcp（R-LAY-08）', () => {
    const designerDir = path.resolve(import.meta.dirname, '../../src/agents/product-designer');
    const tsFiles = fs
      .readdirSync(designerDir)
      .filter((name) => name.endsWith('.ts'))
      .map((name) => path.join(designerDir, name));

    expect(tsFiles.length).toBeGreaterThanOrEqual(5);
    const forbiddenImport =
      /from\s+['"][^'"]*(?:data-analyst|review-scout|pipelines|\/mcp\/|\/mcp['"])/i;

    for (const file of tsFiles) {
      const content = fs.readFileSync(file, 'utf8');
      expect(content, file).not.toMatch(forbiddenImport);
      expect(content, file).not.toContain('delegate_subagent');
    }

    // 若同级子 Agent 已创建，进一步全局检查三子 Agent 互不 import
    const agentsRoot = path.resolve(import.meta.dirname, '../../src/agents');
    const agentDirs = fs
      .readdirSync(agentsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);

    for (const dirName of agentDirs) {
      const others = agentDirs.filter((other) => other !== dirName);
      const subDir = path.join(agentsRoot, dirName);
      const files = fs
        .readdirSync(subDir, { recursive: true })
        .filter((name): name is string => typeof name === 'string' && name.endsWith('.ts'))
        .map((name) => path.join(subDir, name));
      for (const file of files) {
        const content = fs.readFileSync(file, 'utf8');
        for (const other of others) {
          expect(content, `${file} 不应 import ${other}`).not.toMatch(
            new RegExp(`from\\s+['"][^'"]*${other}['"/]`),
          );
        }
        expect(content, `${file} 不应 import pipelines 或 mcp`).not.toMatch(
          /from\s+['"][^'"]*(?:pipelines|\/mcp\/|\/mcp['"])/,
        );
      }
    }
  });
});
