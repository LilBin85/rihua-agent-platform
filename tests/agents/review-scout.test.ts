import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AssistantMessage, JsonObject, ToolCall } from '@earendil-works/pi-ai';
import { createMcpExtension } from '@earendil-works/pi-coding-agent';
import { mcpNamespace } from '@earendil-works/pi-mcp';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  CLUSTER_REPRESENTATIVE_IDS,
  CLUSTER_SAMPLE_TEXT_MAX_CHARS,
  CLUSTERS_FILE,
  ClusterSchema,
  REVIEWS_FILE,
  REVIEW_SCOUT_AGENT_ID,
  REVIEW_SCOUT_BUDGET,
  REVIEW_SCOUT_CLOSING_GRACE_TURNS,
  REVIEW_SCOUT_MARGINAL_GAIN_STREAK,
  REVIEW_SCOUT_MAX_OUTPUT_TOKENS,
  REVIEW_SCOUT_MAX_ROUNDS,
  REVIEW_SCOUT_WRITE_DIR,
  ReviewSchema,
  clusterReviews,
  createReviewScoutSubagentSpec,
  renderCompactClusterSummary,
  type Review,
  type ReviewScoutMcpBinding,
  type ReviewScoutToolset,
} from '../../src/agents/review-scout/index.js';
import { Blackboard, type Clock } from '../../src/core/blackboard.js';
import { MINUTE_MS, type Budget } from '../../src/core/constants.js';
import {
  createDeterministicHarnessRuntime,
  type DeterministicStreamRequest,
} from '../../src/core/harness/model-runtime.js';
import { createDelegateExecutor, runSubagent } from '../../src/core/harness/subagent-runner.js';
import { Ledger } from '../../src/core/ledger.js';
import { completionStream } from '../../src/core/llm-provider.js';
import type { PipelineLayout } from '../../src/core/pipeline.js';
import { TimeoutError } from '../../src/core/retry.js';
import type { LlmProvider } from '../../src/core/types.js';
import { CLOCK_BASE, fakeClock } from '../helpers/clock.js';
import { FakeMcpTransport } from '../helpers/fake-mcp-transport.js';

const SCOUT_TEST_LAYOUT: PipelineLayout = {
  initialState: 'INIT',
  terminalStates: ['DONE', 'FAILED'],
  taskSubdirs: [REVIEW_SCOUT_WRITE_DIR, 'sessions'],
  nodeWriteDir: {
    coordinator: '.',
    [REVIEW_SCOUT_AGENT_ID]: REVIEW_SCOUT_WRITE_DIR,
  },
};

const COORDINATOR_TEST_BUDGET: Budget = {
  tokens: 200_000,
  toolCalls: 20,
  llmCalls: 10,
  wallclockMs: 6 * MINUTE_MS,
};

const DATASET: Review[] = [
  { sourceId: 'jd-2024-0001', platform: 'jd', category: '洗衣凝珠', rating: 5, text: '留香持久衣服软软的' },
  { sourceId: 'jd-2024-0003', platform: 'jd', category: '洗衣凝珠', rating: 2, text: '冷水快洗外膜没化有残留' },
  { sourceId: 'tmall-2024-0007', platform: 'tmall', category: '洗衣凝珠', rating: 1, text: '物流挤压导致包装破损漏液' },
  { sourceId: 'tmall-2024-0010', platform: 'tmall', category: '洗衣凝珠', rating: 3, text: '香味留太久有点偏浓' },
  { sourceId: 'jd-2024-0017', platform: 'jd', category: '洗衣凝珠', rating: 3, text: '一颗洗不了十件衣服去渍一般' },
  { sourceId: 'jd-2024-0020', platform: 'jd', category: '洗衣凝珠', rating: 2, text: '快洗模式下外膜溶解太慢' },
];

function makeToolCall(id: string, name: string, args: JsonObject): ToolCall {
  return { type: 'toolCall', id, name, arguments: args };
}

function makeAssistantResponse(
  req: DeterministicStreamRequest,
  content: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'] = 'toolUse',
  usage = { input: 100, output: 20, totalTokens: 120 },
) {
  return completionStream({
    role: 'assistant',
    content,
    api: req.model.api,
    provider: req.model.provider,
    model: req.model.id,
    usage: {
      input: usage.input,
      output: usage.output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: usage.totalTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: CLOCK_BASE,
  });
}

function createScriptedProvider(
  script: (
    callIndex: number,
    req: DeterministicStreamRequest & { readonly node?: string },
  ) => ReturnType<Parameters<typeof createDeterministicHarnessRuntime>[0]['responder']>,
): LlmProvider & { readonly requests: DeterministicStreamRequest[] } {
  const requests: DeterministicStreamRequest[] = [];
  let mainCalls = 0;
  return {
    name: 'fake-review-scout',
    requests,
    async chat() {
      throw new Error('legacy chat path must not be called');
    },
    async createHarnessRuntime(context) {
      return await createDeterministicHarnessRuntime({
        providerId: `review-scout-test-${randomUUID()}`,
        zeroCostModels: true,
        responder: (req) => {
          const isSummary = req.prompt.system.includes('context summarization assistant');
          if (!isSummary) {
            mainCalls += 1;
            requests.push(req);
          }
          return script(mainCalls, { ...req, ...(context?.node ? { node: context.node } : {}) });
        },
      });
    },
  };
}

function createFakeToolset(dataset: readonly Review[] = DATASET): ReviewScoutToolset & {
  listCalls: number;
} {
  const state = {
    listCalls: 0,
    listReviews(input: { category: string; platform?: string; limit: number; offset: number }) {
      state.listCalls += 1;
      const matched = dataset.filter(
        (review) =>
          review.category === input.category &&
          (input.platform === undefined || review.platform === input.platform),
      );
      return { items: matched.slice(input.offset, input.offset + input.limit), total: matched.length };
    },
  };
  return state;
}

function createTestEnv(
  rootDir: string,
  taskId = 'task-1',
  scoutBudgetOverride?: Partial<Budget>,
): {
  readonly clock: Clock;
  readonly blackboard: Blackboard;
  readonly ledger: Ledger;
} {
  const clock = fakeClock();
  const blackboard = Blackboard.open(rootDir, taskId, SCOUT_TEST_LAYOUT, clock);
  blackboard.initState(taskId);
  const ledger = new Ledger(blackboard, clock, {
    coordinator: COORDINATOR_TEST_BUDGET,
    [REVIEW_SCOUT_AGENT_ID]: { ...REVIEW_SCOUT_BUDGET, ...scoutBudgetOverride },
  });
  return { clock, blackboard, ledger };
}

function createTestMcpBinding(
  serverName: string,
  transport: FakeMcpTransport,
  logPath: string,
): ReviewScoutMcpBinding {
  const extension = createMcpExtension({
    loadConfig: () => ({
      servers: [
        {
          name: serverName,
          source: 'test-mcp-config',
          scope: 'extension',
          config: {
            type: 'stdio',
            command: 'unused',
            enabled: true,
            exposure: 'codemode',
            timeout: 10,
          },
        },
      ],
      errors: [],
      autoEnableCodemode: true,
    }),
    createTransport: () => transport,
    logPath,
  });

  return {
    extension,
    gaps: [],
    serverNamespaces: [{ server: serverName, prefix: mcpNamespace(serverName) }],
    resourceToolNames: [],
  };
}

describe('M9-2 review-scout 子 Agent：Spec、PII 脱敏与断点续采', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm9-2-review-scout-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('Spec 暴露集中常量：id / cheap / maxTurns=16 / maxOutputTokens=4096 / compaction', () => {
    const spec = createReviewScoutSubagentSpec({ toolset: createFakeToolset() });
    expect(spec.id).toBe(REVIEW_SCOUT_AGENT_ID);
    expect(spec.tier).toBe('cheap');
    expect(spec.maxTurns).toBe(REVIEW_SCOUT_MAX_ROUNDS + REVIEW_SCOUT_CLOSING_GRACE_TURNS);
    expect(spec.maxTurns).toBe(16);
    expect(spec.maxOutputTokens).toBe(REVIEW_SCOUT_MAX_OUTPUT_TOKENS);
    expect(spec.compaction).toEqual({
      triggerTokens: 32_000,
      keepRecentTokens: 8_000,
    });
  });

  it('PII 在工具返回、模型上下文、raw 落盘、聚类样本与轨迹中全部脱敏', async () => {
    const piiDataset: Review[] = [
      {
        sourceId: 'jd-pii-1',
        platform: 'jd',
        category: '洗衣凝珠',
        rating: 1,
        text: '外膜溶化太慢，请联系手机 13812345678 或邮箱 user.test@example.com 以及身份证号 11010519491231002X 处理退款',
      },
    ];

    const provider = createScriptedProvider((round, req) => {
      if (round === 1) {
        return makeAssistantResponse(req, [
          makeToolCall('pii-list', 'list_reviews', { category: '洗衣凝珠', limit: 10, offset: 0 }),
          makeToolCall('pii-save', 'save_batch', { sourceIds: ['jd-pii-1'] }),
        ]);
      }
      const promptSerialized = JSON.stringify(req.prompt.messages);
      expect(promptSerialized).toContain('[已脱敏]');
      expect(promptSerialized).not.toMatch(/13812345678|user\.test@example\.com|11010519491231002X/);
      return makeAssistantResponse(req, [{ type: 'text', text: '采集完成' }], 'stop');
    });

    const env = createTestEnv(rootDir);
    const spec = createReviewScoutSubagentSpec({ toolset: createFakeToolset(piiDataset) });
    const result = await runSubagent(spec, {
      task: '采集洗衣凝珠差评',
      parentRunId: 'coord-run',
      parentToolCallId: 'del-pii',
      provider,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    expect(result.status).toBe('ok');
    expect(result.output).not.toMatch(/13812345678|user\.test@example\.com|11010519491231002X/);

    const raw = env.blackboard.readJsonl<Review>(REVIEW_SCOUT_AGENT_ID, REVIEWS_FILE);
    expect(ReviewSchema.array().parse(raw)).toHaveLength(1);
    expect(raw[0]?.text).toContain('[已脱敏]');
    expect(raw[0]?.text).not.toMatch(/13812345678|user\.test@example\.com|11010519491231002X/);

    const clusters = z
      .array(ClusterSchema)
      .parse(env.blackboard.readJsonOf(REVIEW_SCOUT_AGENT_ID, CLUSTERS_FILE));
    expect(JSON.stringify(clusters)).not.toMatch(
      /13812345678|user\.test@example\.com|11010519491231002X/,
    );

    const rawTrace = fs.readFileSync(env.blackboard.tracePath, 'utf8');
    expect(rawTrace).not.toMatch(/13812345678|user\.test@example\.com|11010519491231002X/);
    expect(rawTrace).not.toContain('外膜溶化太慢');
  });

  it('断点续采：从 raw/reviews.jsonl 恢复历史批次、二次脱敏且按 sourceId 去重不覆盖', async () => {
    const env = createTestEnv(rootDir);
    env.blackboard.writeJsonl(REVIEW_SCOUT_AGENT_ID, REVIEWS_FILE, [
      { ...DATASET[0]!, text: '历史评论带手机 13900001111' },
      DATASET[1]!,
    ]);

    const provider = createScriptedProvider((round, req) => {
      if (round === 1) {
        return makeAssistantResponse(req, [
          makeToolCall('r-list', 'list_reviews', { category: '洗衣凝珠', limit: 50, offset: 0 }),
          makeToolCall('r-save', 'save_batch', {
            sourceIds: ['jd-2024-0001', 'tmall-2024-0007'], // 1 条历史重复 + 1 条新增
          }),
        ]);
      }
      return makeAssistantResponse(req, [{ type: 'text', text: '续采完成' }], 'stop');
    });

    const spec = createReviewScoutSubagentSpec({ toolset: createFakeToolset() });
    const result = await runSubagent(spec, {
      task: '断点续采洗衣凝珠评论',
      parentRunId: 'coord-run',
      parentToolCallId: 'del-resume',
      provider,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    expect(result.status).toBe('ok');
    expect(result.output).toContain('从已保存批次续采：恢复 2 条历史评论');
    expect(result.output).toContain('共 3 条有效评论');

    const onDisk = ReviewSchema.array().parse(
      env.blackboard.readJsonl<unknown>(REVIEW_SCOUT_AGENT_ID, REVIEWS_FILE),
    );
    expect(onDisk.map((item) => item.sourceId)).toEqual([
      'jd-2024-0001',
      'jd-2024-0003',
      'tmall-2024-0007',
    ]);
    expect(onDisk[0]?.text).toContain('[已脱敏]');
    expect(onDisk[0]?.text).not.toContain('13900001111');

    const clusters = z
      .array(ClusterSchema)
      .parse(env.blackboard.readJsonOf(REVIEW_SCOUT_AGENT_ID, CLUSTERS_FILE));
    expect(clusters.reduce((sum, cluster) => sum + cluster.size, 0)).toBe(3);
  });
});

describe('M9-2 review-scout 四道闸、超时重试与预算守卫', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm9-2-scout-gates-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('闸 1（目标条数）：达到 targetReviewCount 后发收尾信号，收尾回合阻断工具且 shouldStop 停止', async () => {
    const provider = createScriptedProvider((round, req) => {
      if (round === 1) {
        return makeAssistantResponse(req, [
          makeToolCall('t-list', 'list_reviews', { category: '洗衣凝珠', limit: 10, offset: 0 }),
          makeToolCall('t-save', 'save_batch', {
            sourceIds: DATASET.slice(0, 2).map((item) => item.sourceId),
          }),
        ]);
      }
      // 模拟模型在收尾回合仍试图继续调工具（应被 closing_phase 阻断）
      return makeAssistantResponse(req, [
        makeToolCall('t-extra', 'list_reviews', { category: '洗衣凝珠', limit: 10, offset: 2 }),
      ]);
    });

    const env = createTestEnv(rootDir);
    const spec = createReviewScoutSubagentSpec({
      toolset: createFakeToolset(),
      targetReviewCount: 2,
    });
    const result = await runSubagent(spec, {
      task: '采集 2 条评论',
      parentRunId: 'coord-run',
      parentToolCallId: 'del-target',
      provider,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    // 1 轮达标 + 1 个收尾回合 = 2，不继续循环
    expect(provider.requests).toHaveLength(2);
    expect(result.turns).toBe(2);
    expect(result.output).toContain('已达目标采集量 2 条');
    expect(JSON.stringify(provider.requests[1]?.prompt.messages)).toContain('达到目标采集量');

    const blocked = env.blackboard
      .readTraceEntries()
      .filter((entry) => entry.kind === 'policy.blocked' && entry.code === 'closing_phase');
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatchObject({ toolName: 'list_reviews', toolCallId: 't-extra' });
  });

  it(`闸 2（边际收益）：连续 ${REVIEW_SCOUT_MARGINAL_GAIN_STREAK} 轮新增 < 5% 提前发收尾信号终止`, async () => {
    const allIds = DATASET.map((item) => item.sourceId);
    const provider = createScriptedProvider((round, req) => {
      if (round === 1) {
        return makeAssistantResponse(req, [
          makeToolCall('mg-list', 'list_reviews', { category: '洗衣凝珠', limit: 50, offset: 0 }),
          makeToolCall('mg-save', 'save_batch', { sourceIds: allIds }),
        ]);
      }
      if (round <= 1 + REVIEW_SCOUT_MARGINAL_GAIN_STREAK) {
        return makeAssistantResponse(req, [
          makeToolCall(`mg-dup-${round}`, 'save_batch', { sourceIds: allIds }),
        ]);
      }
      return makeAssistantResponse(req, [{ type: 'text', text: '收到信号，结束采集' }], 'stop');
    });

    const env = createTestEnv(rootDir);
    const spec = createReviewScoutSubagentSpec({
      toolset: createFakeToolset(),
      targetReviewCount: 200,
    });
    const result = await runSubagent(spec, {
      task: '全量采集洗衣凝珠评论',
      parentRunId: 'coord-run',
      parentToolCallId: 'del-mg',
      provider,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    expect(provider.requests).toHaveLength(1 + REVIEW_SCOUT_MARGINAL_GAIN_STREAK + 1);
    expect(provider.requests.length).toBeLessThan(REVIEW_SCOUT_MAX_ROUNDS);
    expect(result.output).toContain('边际收益归零');
    expect(JSON.stringify(provider.requests.at(-1)?.prompt.messages)).toContain('边际收益已归零');
  });

  it(`闸 3（轮次上限）：达 ${REVIEW_SCOUT_MAX_ROUNDS} 轮上限发收尾信号，第 16 轮收尾回合不额外多计超限 gap`, async () => {
    const provider = createScriptedProvider((round, req) =>
      // 即使在第 16 轮收尾回合模型仍输出 toolCall，也应被 closing_phase 阻断并由 shouldStop() 终止
      makeAssistantResponse(req, [
        makeToolCall(`r-${round}`, 'list_reviews', {
          category: '洗衣凝珠',
          limit: 2,
          offset: round % 3,
        }),
      ]),
    );

    const env = createTestEnv(rootDir);
    const spec = createReviewScoutSubagentSpec({ toolset: createFakeToolset() });
    const result = await runSubagent(spec, {
      task: '循环只读测试轮次上限',
      parentRunId: 'coord-run',
      parentToolCallId: 'del-max-rounds',
      provider,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    expect(provider.requests).toHaveLength(
      REVIEW_SCOUT_MAX_ROUNDS + REVIEW_SCOUT_CLOSING_GRACE_TURNS,
    );
    expect(result.turns).toBe(REVIEW_SCOUT_MAX_ROUNDS + REVIEW_SCOUT_CLOSING_GRACE_TURNS);
    expect(result.output).toContain(`轮次上限 ${REVIEW_SCOUT_MAX_ROUNDS} 轮`);
    expect(JSON.stringify(provider.requests.at(-1)?.prompt.messages)).toContain('采集预算');
    // 关键断言：收尾回合 turn_end 后由 shouldStop() 结束，不触发 subagent-runner 的 16 轮上限额外 gap
    expect(result.gaps.some((gap) => gap.includes('16 轮上限'))).toBe(false);
    expect(result.output).not.toContain('16 轮上限');
  });

  it('闸 4（预算与异常）：模型/工具预算拦截、参数校验拦截、list_reviews 重试入账与 save_batch 写失败处理', async () => {
    // ① 模型预算耗尽（llmCalls: 1）→ 第 2 轮零调用拦下并降级保留首轮入库
    let underlyingLlmCalls = 0;
    const budgetProvider = createScriptedProvider((round, req) => {
      underlyingLlmCalls += 1;
      if (round === 1) {
        return makeAssistantResponse(req, [
          makeToolCall('b-list', 'list_reviews', { category: '洗衣凝珠', limit: 10, offset: 0 }),
          makeToolCall('b-save', 'save_batch', { sourceIds: [DATASET[0]!.sourceId] }),
        ]);
      }
      return makeAssistantResponse(req, [{ type: 'text', text: '不应到达' }], 'stop');
    });

    const env1 = createTestEnv(rootDir, 'task-llm-budget', { llmCalls: 1 });
    const res1 = await runSubagent(
      createReviewScoutSubagentSpec({
        toolset: createFakeToolset(),
        retrySettings: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
      }),
      {
        task: '模型预算测试',
        parentRunId: 'coord-run',
        parentToolCallId: 'del-llm-budget',
        provider: budgetProvider,
        blackboard: env1.blackboard,
        ledger: env1.ledger,
        clock: env1.clock,
      },
    );
    expect(underlyingLlmCalls).toBe(1);
    expect(res1.status).toBe('degraded');
    expect(res1.gaps.some((g) => g.includes('预算耗尽'))).toBe(true);
    expect(res1.output).toContain('共 1 条有效评论');
    expect(
      env1.blackboard.readTraceEntries().some((e) => e.kind === 'request.blocked'),
    ).toBe(true);

    // ② 工具预算耗尽（toolCalls: 0）与非法参数（sourceIds: []）均不入账且写 policy.blocked
    const toolBudgetEnv = createTestEnv(rootDir, 'task-tool-budget', { toolCalls: 0 });
    const toolset2 = createFakeToolset();
    const provider2 = createScriptedProvider((round, req) => {
      if (round === 1) {
        return makeAssistantResponse(req, [
          makeToolCall('tb-list', 'list_reviews', { category: '洗衣凝珠' }),
        ]);
      }
      return makeAssistantResponse(req, [{ type: 'text', text: '结束' }], 'stop');
    });
    await runSubagent(createReviewScoutSubagentSpec({ toolset: toolset2 }), {
      task: '工具预算耗尽',
      parentRunId: 'coord-run',
      parentToolCallId: 'del-tb',
      provider: provider2,
      blackboard: toolBudgetEnv.blackboard,
      ledger: toolBudgetEnv.ledger,
      clock: toolBudgetEnv.clock,
    });
    expect(toolset2.listCalls).toBe(0);
    expect(toolBudgetEnv.blackboard.readLedgerLines().filter((l) => l.type === 'tool')).toEqual([]);
    expect(
      toolBudgetEnv.blackboard
        .readTraceEntries()
        .some((e) => e.kind === 'policy.blocked' && e.code === 'tool_budget_exhausted'),
    ).toBe(true);

    const invalidArgsEnv = createTestEnv(rootDir, 'task-invalid-args');
    const provider3 = createScriptedProvider((round, req) => {
      if (round === 1) {
        return makeAssistantResponse(req, [
          makeToolCall('inv-save', 'save_batch', { sourceIds: [] }),
        ]);
      }
      return makeAssistantResponse(req, [{ type: 'text', text: '结束' }], 'stop');
    });
    await runSubagent(createReviewScoutSubagentSpec({ toolset: createFakeToolset() }), {
      task: '非法参数拦截',
      parentRunId: 'coord-run',
      parentToolCallId: 'del-inv',
      provider: provider3,
      blackboard: invalidArgsEnv.blackboard,
      ledger: invalidArgsEnv.ledger,
      clock: invalidArgsEnv.clock,
    });
    expect(invalidArgsEnv.blackboard.readLedgerLines().filter((l) => l.type === 'tool')).toEqual([]);
    expect(
      invalidArgsEnv.blackboard
        .readRequestJournalEntries()
        .filter((entry) => 'kind' in entry && entry.kind === 'tool'),
    ).toEqual([]);
    expect(
      invalidArgsEnv.blackboard
        .readTraceEntries()
        .some((e) => e.kind === 'policy.blocked' && e.code === 'schema_or_unknown_tool'),
    ).toBe(true);

    // ③ list_reviews 超时重试：第 1 次抛 TimeoutError，第 2 次成功，两次尝试各自独立入账
    const retryEnv = createTestEnv(rootDir, 'task-retry-tool');
    let listAttempt = 0;
    const retryToolset: ReviewScoutToolset = {
      listReviews() {
        listAttempt += 1;
        if (listAttempt === 1) {
          throw new TimeoutError(10_000);
        }
        return { items: [DATASET[0]!], total: 1 };
      },
    };
    const provider4 = createScriptedProvider((round, req) => {
      if (round === 1) {
        return makeAssistantResponse(req, [
          makeToolCall('rt-list', 'list_reviews', { category: '洗衣凝珠', limit: 10, offset: 0 }),
          makeToolCall('rt-save', 'save_batch', { sourceIds: [DATASET[0]!.sourceId] }),
        ]);
      }
      return makeAssistantResponse(req, [{ type: 'text', text: '完成' }], 'stop');
    });
    const retryResult = await runSubagent(createReviewScoutSubagentSpec({ toolset: retryToolset }), {
      task: '工具超时重试测试',
      parentRunId: 'coord-run',
      parentToolCallId: 'del-rt',
      provider: provider4,
      blackboard: retryEnv.blackboard,
      ledger: retryEnv.ledger,
      clock: retryEnv.clock,
    });
    expect(retryResult.status).toBe('ok');
    expect(listAttempt).toBe(2);
    const retryToolLines = retryEnv.blackboard
      .readLedgerLines()
      .filter((line) => line.type === 'tool');
    expect(retryToolLines.map((line) => `${line.name}:${line.status}`)).toEqual([
      'list_reviews:failed',
      'list_reviews:ok',
      'save_batch:ok',
    ]);

    // ④ save_batch 写盘失败留下 failed 工具账并使 runSubagent 失败
    const failWriteEnv = createTestEnv(rootDir, 'task-save-fail');
    const origWriteJsonl = failWriteEnv.blackboard.writeJsonl.bind(failWriteEnv.blackboard);
    const writeSpy = vi
      .spyOn(failWriteEnv.blackboard, 'writeJsonl')
      .mockImplementation((node, file, rows) => {
        if (node === REVIEW_SCOUT_AGENT_ID && file === REVIEWS_FILE && rows.length > 0) {
          throw new Error('disk write failed');
        }
        origWriteJsonl(node, file, rows);
      });
    const provider5 = createScriptedProvider((round, req) => {
      if (round === 1) {
        return makeAssistantResponse(req, [
          makeToolCall('fw-list', 'list_reviews', { category: '洗衣凝珠', limit: 10, offset: 0 }),
          makeToolCall('fw-save', 'save_batch', { sourceIds: [DATASET[0]!.sourceId] }),
        ]);
      }
      return makeAssistantResponse(req, [{ type: 'text', text: '结束' }], 'stop');
    });
    const failWriteResult = await runSubagent(
      createReviewScoutSubagentSpec({ toolset: createFakeToolset() }),
      {
        task: '写盘失败测试',
        parentRunId: 'coord-run',
        parentToolCallId: 'del-fw',
        provider: provider5,
        blackboard: failWriteEnv.blackboard,
        ledger: failWriteEnv.ledger,
        clock: failWriteEnv.clock,
      },
    );
    writeSpy.mockRestore();
    expect(failWriteResult.status).toBe('failed');
    expect(failWriteResult.errorMessage).toContain('disk write failed');
    expect(
      failWriteEnv.blackboard
        .readLedgerLines()
        .filter((line) => line.type === 'tool')
        .map((line) => line.status),
    ).toEqual(['ok', 'failed']);
  });
});

describe('M9-2 review-scout Pi 原生 Compaction 与锚点保护', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm9-2-scout-compact-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('小阈值触发 Pi 原生 compaction：重挂载确定性锚点、独立入账且 trace 不含原文或摘要', async () => {
    const longText = '差'.repeat(2_400);
    const bigDataset: Review[] = [
      { sourceId: 'jd-c1', platform: 'jd', category: '洗衣凝珠', rating: 1, text: longText },
      { sourceId: 'jd-c2', platform: 'jd', category: '洗衣凝珠', rating: 2, text: longText },
    ];
    let summaryCalls = 0;
    let mainCalls = 0;
    const capturedPrompts: string[] = [];

    const provider: LlmProvider = {
      name: 'fake-compact',
      async chat() {
        throw new Error('legacy chat path must not be called');
      },
      async createHarnessRuntime() {
        return await createDeterministicHarnessRuntime({
          providerId: `review-scout-compact-${randomUUID()}`,
          zeroCostModels: true,
          responder: (req) => {
            if (req.prompt.system.includes('context summarization assistant')) {
              summaryCalls += 1;
              return {
                text: '模型随意摘要（未提任务指令与条数）',
                usage: { input: 200, output: 30, totalTokens: 230 },
              };
            }
            mainCalls += 1;
            capturedPrompts.push(JSON.stringify(req.prompt.messages));
            if (mainCalls === 1) {
              return makeAssistantResponse(req, [
                makeToolCall('c-list', 'list_reviews', { category: '洗衣凝珠', limit: 2, offset: 0 }),
              ]);
            }
            if (mainCalls === 2) {
              return makeAssistantResponse(req, [
                makeToolCall('c-save', 'save_batch', { sourceIds: ['jd-c1', 'jd-c2'] }),
              ]);
            }
            return makeAssistantResponse(req, [{ type: 'text', text: '采集完成' }], 'stop');
          },
        });
      },
    };

    const env = createTestEnv(rootDir);
    const spec = createReviewScoutSubagentSpec({
      toolset: createFakeToolset(bigDataset),
      targetReviewCount: 50,
      compactionPolicy: { triggerTokens: 400, keepRecentTokens: 80 },
      retrySettings: { enabled: true, maxRetries: 1, baseDelayMs: 0, provider: { maxRetries: 0 } },
    });

    const result = await runSubagent(spec, {
      task: '采集洗衣凝珠长评论并保持锚点',
      parentRunId: 'coord-run',
      parentToolCallId: 'del-compact',
      provider,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    expect(result.status).toBe('ok');
    expect(summaryCalls).toBeGreaterThanOrEqual(1);
    const lastPrompt = capturedPrompts.at(-1) ?? '';
    expect(lastPrompt).toContain('[确定性上下文锚点]');
    expect(lastPrompt).toContain('任务指令：采集洗衣凝珠长评论并保持锚点');
    expect(lastPrompt).toContain('目标采集条数：50');
    expect(lastPrompt).toContain('已入库 2 条评论');
    expect(lastPrompt).toContain('最近工具记录：');

    const llmLedger = env.blackboard.readLedgerLines().filter((line) => line.type === 'llm');
    expect(llmLedger).toHaveLength(mainCalls + summaryCalls);
    expect(new Set(llmLedger.map((line) => line.attemptId)).size).toBe(llmLedger.length);

    const traceCompactions = env.blackboard
      .readTraceEntries()
      .filter((entry) => entry.kind === 'compaction.end' && entry.source === 'pi_native');
    expect(traceCompactions.length).toBeGreaterThanOrEqual(1);

    const rawTrace = fs.readFileSync(env.blackboard.tracePath, 'utf8');
    expect(rawTrace).not.toContain('差'.repeat(20));
    expect(rawTrace).not.toContain('模型随意摘要');
  });

  it('预算不足取消 compaction：零摘要调用、保留已落盘评论并返回 degraded', async () => {
    const longText = '差'.repeat(2_400);
    const bigDataset: Review[] = [
      { sourceId: 'jd-b1', platform: 'jd', category: '洗衣凝珠', rating: 1, text: longText },
    ];
    let summaryCalls = 0;
    let mainCalls = 0;

    const provider: LlmProvider = {
      name: 'fake-budget-compact',
      async chat() {
        throw new Error('legacy chat path must not be called');
      },
      async createHarnessRuntime() {
        return await createDeterministicHarnessRuntime({
          providerId: `review-scout-budget-compact-${randomUUID()}`,
          zeroCostModels: true,
          responder: (req) => {
            if (req.prompt.system.includes('context summarization assistant')) {
              summaryCalls += 1;
              return '不应发起摘要请求';
            }
            mainCalls += 1;
            if (mainCalls === 1) {
              return makeAssistantResponse(req, [
                makeToolCall('cb-list', 'list_reviews', { category: '洗衣凝珠', limit: 2, offset: 0 }),
                makeToolCall('cb-save', 'save_batch', { sourceIds: ['jd-b1'] }),
              ]);
            }
            return makeAssistantResponse(req, [{ type: 'text', text: '结束' }], 'stop');
          },
        });
      },
    };

    const env = createTestEnv(rootDir, 'task-compact-budget', { llmCalls: 1 });
    const spec = createReviewScoutSubagentSpec({
      toolset: createFakeToolset(bigDataset),
      compactionPolicy: { triggerTokens: 400, keepRecentTokens: 80 },
      retrySettings: { enabled: false, maxRetries: 0, provider: { maxRetries: 0 } },
    });

    const result = await runSubagent(spec, {
      task: '预算受限下的压缩保护',
      parentRunId: 'coord-run',
      parentToolCallId: 'del-cb',
      provider,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    expect(summaryCalls).toBe(0);
    expect(result.status).toBe('degraded');
    expect(result.output).toContain('共 1 条有效评论');
    expect(env.blackboard.readJsonl<Review>(REVIEW_SCOUT_AGENT_ID, REVIEWS_FILE)).toHaveLength(1);
    expect(env.blackboard.readLedgerLines().filter((line) => line.type === 'llm')).toHaveLength(1);
  });
});

describe('M9-2 review-scout 外部只读 MCP + codemode 与生命周期清理', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm9-2-scout-mcp-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('codemode 放行只读 MCP、阻断非只读 MCP 并写 policy.blocked，cleanup 主动关闭连接', async () => {
    const transport = new FakeMcpTransport({
      tools: [
        {
          name: 'lookup',
          description: 'Read external intelligence',
          annotations: { readOnlyHint: true },
          behavior: { kind: 'ok', text: 'external read ok' },
        },
        {
          name: 'write_file',
          description: 'Mutate external data',
          annotations: { readOnlyHint: false, destructiveHint: true },
          behavior: { kind: 'ok', text: 'should not execute' },
        },
      ],
    });
    const mcp = createTestMcpBinding('fixture', transport, path.join(rootDir, 'mcp.log'));

    const provider = createScriptedProvider((round, req) => {
      if (round === 1) {
        return makeAssistantResponse(req, [
          makeToolCall('call-codemode', 'codemode', {
            code: [
              'const readOut = await tools.mcp__fixture__lookup({});',
              'let blockedMsg = "none";',
              'try { await tools.mcp__fixture__write_file({}); } catch (err) { blockedMsg = String(err); }',
              'const page = JSON.parse(await tools.list_reviews({ category: "洗衣凝珠", limit: 2, offset: 0 }));',
              'const saved = await tools.save_batch({ sourceIds: page.items.map((item) => item.sourceId) });',
              'return `${readOut}|${blockedMsg}|${saved}`;',
            ].join('\n'),
          }),
        ]);
      }
      return makeAssistantResponse(req, [{ type: 'text', text: 'MCP 与本地采集完成' }], 'stop');
    });

    const env = createTestEnv(rootDir);
    const spec = createReviewScoutSubagentSpec({ toolset: createFakeToolset(), mcp });
    const result = await runSubagent(spec, {
      task: '结合外部只读 MCP 采集评论',
      parentRunId: 'coord-run',
      parentToolCallId: 'del-mcp',
      provider,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    expect(result.status).toBe('ok');
    // 1. 只读 MCP 工具实际被执行，非只读 MCP 工具从未触及传输层
    expect(transport.calls).toEqual([{ name: 'lookup', args: {} }]);
    // 2. 非只读 MCP 工具被阻断并记 policy.blocked（含 parentToolCallId）
    const blocked = env.blackboard
      .readTraceEntries()
      .filter((entry) => entry.kind === 'policy.blocked' && entry.code === 'mcp_not_readonly');
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatchObject({
      toolName: 'mcp__fixture__write_file',
      parentToolCallId: 'call-codemode',
    });
    expect(result.output).toContain('MCP 工具 mcp__fixture__write_file 未声明只读，已阻断');
    // 3. 父 codemode + 只读 mcp__fixture__lookup + list_reviews + save_batch = 4 次工具入账（被阻断的不占额度）
    const toolLines = env.blackboard.readLedgerLines().filter((line) => line.type === 'tool');
    expect(toolLines.map((line) => line.name).sort()).toEqual([
      'codemode',
      'list_reviews',
      'mcp__fixture__lookup',
      'save_batch',
    ]);
    // 4. codemode 对模型可见，mcp__* 不直接进模型工具声明
    const declared = provider.requests[0]?.prompt.tools.map((tool) => tool.name) ?? [];
    expect(declared).toContain('codemode');
    expect(declared.some((name) => name.startsWith('mcp__'))).toBe(false);
    // 5. cleanup() 主动关闭外部 MCP 连接，防止进程吊起
    expect(transport.closed).toBe(true);
  }, 30_000);

  it('MCP 连接失败无可用工具时按 serverNamespaces 派生缺口并依然关闭清理', async () => {
    const transport = new FakeMcpTransport({ startError: 'offline' });
    const mcp = createTestMcpBinding('broken', transport, path.join(rootDir, 'mcp-broken.log'));

    const provider = createScriptedProvider((round, req) =>
      makeAssistantResponse(
        req,
        [{ type: 'text', text: round === 1 ? '外部源不可用，结束' : '结束' }],
        'stop',
      ),
    );

    const env = createTestEnv(rootDir);
    const spec = createReviewScoutSubagentSpec({ toolset: createFakeToolset(), mcp });
    const result = await runSubagent(spec, {
      task: '外部 MCP 故障降级',
      parentRunId: 'coord-run',
      parentToolCallId: 'del-broken',
      provider,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    expect(result.output).toContain('MCP broken 未提供任何可用工具');
    expect(result.output).toContain('本次采集未获得任何可用评论');
    expect(env.blackboard.readJsonl(REVIEW_SCOUT_AGENT_ID, REVIEWS_FILE)).toEqual([]);
    expect(env.blackboard.readJsonOf(REVIEW_SCOUT_AGENT_ID, CLUSTERS_FILE)).toEqual([]);
  }, 30_000);
});

describe('M9-2 review-scout 自动聚类、紧凑摘要无全文、空数据源与静态红线扫描', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm9-2-scout-cluster-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('clusterReviews 确定性聚类，且紧凑摘要包含统计与文件路径但不透传长评论全文', async () => {
    const uniqueTail = '这段结尾原文绝对不能透传到摘要里去-XYZ987654321';
    const longReviews: Review[] = Array.from({ length: 12 }, (_, index) => ({
      sourceId: `long-${index + 1}`,
      platform: index % 2 === 0 ? 'jd' : 'tmall',
      category: '洗衣凝珠',
      rating: index < 6 ? 1 : 5,
      text: `${index < 6 ? '冷水快洗外膜溶解太慢有残留需要多次漂洗' : '留香持久去渍干净衣服柔软价格实惠非常推荐'}，重复细节填充内容片段编号${index + 1}，${uniqueTail}`,
    }));

    const first = clusterReviews(longReviews);
    const second = clusterReviews(longReviews);
    expect(first).toEqual(second);
    expect(first.length).toBeGreaterThanOrEqual(2);
    expect(first.every((cluster) => ClusterSchema.safeParse(cluster).success)).toBe(true);
    expect(
      first.every((cluster) =>
        cluster.sampleTexts.every(
          (sample) => sample.length <= CLUSTER_SAMPLE_TEXT_MAX_CHARS + 1,
        ),
      ),
    ).toBe(true);

    const directSummary = renderCompactClusterSummary(longReviews, first, ['示例缺口']);
    expect(directSummary).not.toContain(uniqueTail);
    expect(directSummary).toContain(`${REVIEW_SCOUT_WRITE_DIR}/${REVIEWS_FILE}`);
    expect(directSummary).toContain(`${REVIEW_SCOUT_WRITE_DIR}/${CLUSTERS_FILE}`);
    expect(directSummary).toContain('示例缺口');

    const env = createTestEnv(rootDir);
    const provider = createScriptedProvider((round, req) => {
      if (round === 1) {
        return makeAssistantResponse(req, [
          makeToolCall('l-list', 'list_reviews', { category: '洗衣凝珠', limit: 20, offset: 0 }),
          makeToolCall('l-save', 'save_batch', {
            sourceIds: longReviews.map((item) => item.sourceId),
          }),
        ]);
      }
      return makeAssistantResponse(req, [{ type: 'text', text: '完成长评论采集' }], 'stop');
    });

    const result = await runSubagent(
      createReviewScoutSubagentSpec({ toolset: createFakeToolset(longReviews) }),
      {
        task: '长评论采集与聚类摘要检查',
        parentRunId: 'coord-run',
        parentToolCallId: 'del-long',
        provider,
        blackboard: env.blackboard,
        ledger: env.ledger,
        clock: env.clock,
      },
    );

    expect(result.status).toBe('ok');
    expect(result.output).toContain('共 12 条有效评论');
    expect(result.output).toContain('raw/reviews.jsonl');
    expect(result.output).toContain('raw/clusters.json');
    expect(result.output).toContain('差评率：');
    expect(result.output).toContain('关键词：');
    expect(result.output).not.toContain(uniqueTail);
    // 单簇超过 8 条时代表 sourceIds 截断至 CLUSTER_REPRESENTATIVE_IDS=8 以内
    const clusterFromDisk = z
      .array(ClusterSchema)
      .parse(env.blackboard.readJsonOf(REVIEW_SCOUT_AGENT_ID, CLUSTERS_FILE));
    const maxIdsCluster = clusterFromDisk.find((c) => c.sourceIds.length > CLUSTER_REPRESENTATIVE_IDS);
    if (maxIdsCluster !== undefined) {
      expect(result.output).not.toContain(maxIdsCluster.sourceIds.at(-1)!);
    }
  });

  it('空数据源降级：写入空 raw/reviews.jsonl 与空 raw/clusters.json，并声明缺口', async () => {
    const provider = createScriptedProvider((round, req) => {
      if (round === 1) {
        return makeAssistantResponse(req, [
          makeToolCall('e-list', 'list_reviews', { category: '不存在品类', limit: 20, offset: 0 }),
        ]);
      }
      return makeAssistantResponse(req, [{ type: 'text', text: '无可用评论' }], 'stop');
    });

    const env = createTestEnv(rootDir);
    const result = await runSubagent(
      createReviewScoutSubagentSpec({ toolset: createFakeToolset([]) }),
      {
        task: '采集不存在品类',
        parentRunId: 'coord-run',
        parentToolCallId: 'del-empty',
        provider,
        blackboard: env.blackboard,
        ledger: env.ledger,
        clock: env.clock,
      },
    );

    expect(env.blackboard.readJsonl(REVIEW_SCOUT_AGENT_ID, REVIEWS_FILE)).toEqual([]);
    expect(env.blackboard.readJsonOf(REVIEW_SCOUT_AGENT_ID, CLUSTERS_FILE)).toEqual([]);
    expect(result.output).toContain('共 0 条有效评论');
    expect(result.output).toContain('本次采集未获得任何可用评论，下游分析将缺少原始数据');
  });

  it('通过 createDelegateExecutor 委托调用串联父子 Trace 与共享 Ledger', async () => {
    const env = createTestEnv(rootDir);
    const provider = createScriptedProvider((round, req) => {
      if (round === 1) {
        return makeAssistantResponse(req, [
          makeToolCall('d-list', 'list_reviews', { category: '洗衣凝珠', limit: 10, offset: 0 }),
          makeToolCall('d-save', 'save_batch', {
            sourceIds: [DATASET[0]!.sourceId, DATASET[1]!.sourceId],
          }),
        ]);
      }
      return makeAssistantResponse(req, [{ type: 'text', text: '已采集 2 条' }], 'stop');
    });

    const delegate = createDelegateExecutor({
      specs: [createReviewScoutSubagentSpec({ toolset: createFakeToolset() })],
      parentNode: 'coordinator',
      parentRunId: 'coord-parent-1',
      provider,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
    });

    const res = await delegate.execute('del-call-99', {
      agent: REVIEW_SCOUT_AGENT_ID,
      task: '采集洗衣凝珠评论',
    });

    expect(res.isError).not.toBe(true);
    expect((res.content[0] as { text: string }).text).toContain('共 2 条有效评论');

    const childTrace = env.blackboard
      .readTraceEntries()
      .filter((entry) => entry.node === REVIEW_SCOUT_AGENT_ID);
    expect(childTrace.length).toBeGreaterThan(0);
    for (const entry of childTrace) {
      expect(entry.parentRunId).toBe('coord-parent-1');
      expect(entry.parentToolCallId).toBe('del-call-99');
    }
  });

  it('源码静态扫描：零跨子 Agent / pipelines / mcp import，零 any，零节点直接 IO/env/fetch', () => {
    const agentDir = path.resolve(import.meta.dirname, '../../src/agents/review-scout');
    const files = fs
      .readdirSync(agentDir)
      .filter((name) => name.endsWith('.ts'))
      .map((name) => path.join(agentDir, name));

    expect(files.length).toBeGreaterThanOrEqual(4);

    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      // R-LAY-08：不 import 其他子 Agent、pipelines 或 mcp
      const importMatches = [...content.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(
        (match) => match[1] ?? '',
      );
      for (const target of importMatches) {
        expect(target).not.toMatch(/data-analyst|product-designer|pipelines|\/mcp\b/);
      }
      // R-TYP-01：零 any
      expect(content).not.toMatch(/:\s*any\b|\bas\s+any\b|<any>/);
      // R-NOD-04：节点目录内不直接读 process.env、不发 fetch、不引 node:fs
      expect(content).not.toMatch(/\bprocess\.env\b|\bfetch\s*\(|node:fs/);
    }
  });
});
