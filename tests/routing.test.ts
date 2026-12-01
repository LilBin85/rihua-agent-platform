import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RIHUA_LAYOUT } from '../src/pipelines/rihua/constants.js';
import { Blackboard } from '../src/core/blackboard.js';
import { ROUTE_NODE_BUDGET, SESSION_CONVERSATION_FILE } from '../src/core/constants.js';
import { createDeterministicHarnessRuntime } from '../src/core/harness/model-runtime.js';
import { Ledger } from '../src/core/ledger.js';
import {
  SESSIONS_DIR,
  SessionBusyError,
  acquireSessionLockSync,
  readSessionTurns,
} from '../src/core/session.js';
import {
  ROUTE_DECISION_FILE,
  ROUTE_LAYOUT,
  buildRouteClarification,
  classifyByKeywords,
  classifyByLlm,
  type RouteDecision,
  type RouteLexicon,
} from '../src/core/routing.js';
import type { LlmProvider } from '../src/core/types.js';
import { ROUTE_LEXICON, buildRouteRefusal, recordRoute, routeInput, writeRouteClarification, writeRouteRefusal } from '../src/ask.js';
import { bootstrapAsk } from '../src/index.js';
import { fakeClock } from './helpers/clock.js';
import { createScriptedProvider } from './helpers/fake-llm-provider.js';

/**
 * 应用级意图路由（M5.5-2）：
 * 关键词档位确定性最高、模型档位只在不确定时兜底、再不确定就出选项（不猜）。
 */

const LEXICON: RouteLexicon = {
  research: ['调研', '痛点'],
  chatbi: ['销量', '趋势'],
};

const KEYWORD: RouteDecision = {
  intent: 'chatbi',
  confidence: 0.95,
  method: 'keyword',
  reason: '测试用',
  matched: ['销量'],
};

describe('classifyByKeywords（零成本、确定性）', () => {
  it('唯一命中研究类关键词 → research', () => {
    const decision = classifyByKeywords('帮我做一次洗衣凝珠的市场调研', LEXICON);
    expect(decision?.intent).toBe('research');
    expect(decision?.confidence).toBeCloseTo(0.95, 2);
    expect(decision?.matched).toEqual(['调研']);
  });

  it('唯一命中查数类关键词 → chatbi', () => {
    const decision = classifyByKeywords('2025年各品类销量是多少', LEXICON);
    expect(decision?.intent).toBe('chatbi');
    expect(decision?.matched).toEqual(['销量']);
  });

  it('两类都命中（混合命题）→ 按蓝图 §4.1 归 research，置信度下调', () => {
    const decision = classifyByKeywords('基于销量趋势调研用户痛点', LEXICON);
    expect(decision?.intent).toBe('research');
    expect(decision?.confidence).toBeCloseTo(0.75, 2);
    expect(decision?.reason).toContain('混合命题');
    expect(decision?.matched).toEqual(['调研', '痛点', '销量', '趋势']);
  });

  it('两类都不命中 → null（交给下一级，不瞎猜）', () => {
    expect(classifyByKeywords('帮我看看这个', LEXICON)).toBeNull();
  });

  it('仅命中非垂类范围词 → out_of_scope（零模型调用）', () => {
    const decision = classifyByKeywords('今天天气怎么样', ROUTE_LEXICON);
    expect(decision?.intent).toBe('out_of_scope');
    expect(decision?.method).toBe('keyword');
    expect(decision?.matched).toContain('天气');
  });

  it('带礼貌用语的业务提问优先走业务，不被非垂类词误杀', () => {
    const decision = classifyByKeywords('你好，2025年洗衣凝珠销量是多少', ROUTE_LEXICON);
    expect(decision?.intent).toBe('chatbi');
    expect(decision?.matched).toContain('销量');
  });

  it('真实词表：演示用的混合命题仍按研究处理', () => {
    const decision = classifyByKeywords('基于上面的销量结论，调研洗衣凝珠的用户痛点', ROUTE_LEXICON);
    expect(decision?.intent).toBe('research');
    expect(decision?.confidence).toBeCloseTo(0.75, 2);
  });
});

describe('classifyByLlm（单次 cheap 调用 + Zod 校验）', () => {
  it('高置信输出被采纳，并带回用量（记账用）', async () => {
    const provider = createScriptedProvider(() =>
      JSON.stringify({ intent: 'chatbi', confidence: 0.9, reason: '在问数字' }),
    );
    const result = await classifyByLlm({ provider, clock: fakeClock() }, '帮我看看这个');
    expect(result?.decision.intent).toBe('chatbi');
    expect(result?.decision.method).toBe('llm');
    expect(result?.usage.tokens).toBeGreaterThan(0);
  });

  it('模型的置信度低于阈值 → 归为 uncertain', async () => {
    const provider = createScriptedProvider(() =>
      JSON.stringify({ intent: 'research', confidence: 0.55, reason: '不太确定' }),
    );
    const result = await classifyByLlm({ provider, clock: fakeClock() }, '帮我看看这个');
    expect(result?.decision.intent).toBe('uncertain');
  });

  it('输出不是合法 JSON → null（由调用方转澄清）', async () => {
    const provider = createScriptedProvider(() => '我觉得是调研吧');
    await expect(classifyByLlm({ provider, clock: fakeClock() }, '帮我看看这个')).resolves.toBeNull();
  });

  it('调用抛错 → null，不把猜的结果当路由（R-ERR-03）', async () => {
    const provider = createScriptedProvider(() => new Error('网络失败'));
    await expect(classifyByLlm({ provider, clock: fakeClock() }, '帮我看看这个')).resolves.toBeNull();
  });
});

describe('routeInput（三级递进）', () => {
  it('先查各区域差评率，再问原因：指标名和上一轮都不能覆盖归因意图', async () => {
    const initial = await routeInput('2025年各区域差评率');
    expect(initial.decision.intent).toBe('chatbi');
    const followUp = await routeInput('为什么华东差评率最高', { sessionHint: initial.decision.intent });
    expect(followUp.decision).toMatchObject({ intent: 'research', method: 'keyword', matched: ['为什么', '差评率'] });
    expect(followUp.usage).toBeNull();
    await expect(routeInput('那华南呢', { sessionHint: 'chatbi' })).resolves.toMatchObject({ decision: { intent: 'chatbi' } });
  });
  it('关键词命中时不调用模型（零成本）', async () => {
    const provider = createScriptedProvider(() => {
      throw new Error('不应该调用模型');
    });
    const outcome = await routeInput('2025年各品类销量是多少', { provider, clock: fakeClock() });
    expect(outcome.decision.method).toBe('keyword');
    expect(outcome.usage).toBeNull();
    expect(provider.calls).toBe(0);
  });

  it('演示模式（无 provider）且关键词不唯一 → uncertain，理由写明不调用模型', async () => {
    const outcome = await routeInput('帮我看看这个');
    expect(outcome.decision.intent).toBe('uncertain');
    expect(outcome.decision.reason).toContain('演示模式');
  });

  it('真实模式：关键词不唯一时由模型兜底', async () => {
    const provider = createScriptedProvider(() =>
      JSON.stringify({ intent: 'research', confidence: 0.85, reason: '想要分析' }),
    );
    const outcome = await routeInput('帮我看看这个', { provider, clock: fakeClock() });
    expect(outcome.decision.intent).toBe('research');
    expect(outcome.decision.method).toBe('llm');
    expect(outcome.usage).not.toBeNull();
  });

  it('真实模式但模型输出不合法 → uncertain', async () => {
    const provider = createScriptedProvider(() => '不是 JSON');
    const outcome = await routeInput('帮我看看这个', { provider, clock: fakeClock() });
    expect(outcome.decision.intent).toBe('uncertain');
    expect(outcome.decision.reason).toContain('按不确定处理');
  });

  it('真实模式模型高置信判定 out_of_scope → 保留，且不沿用上一轮业务类型', async () => {
    const provider = createScriptedProvider(() =>
      JSON.stringify({ intent: 'out_of_scope', confidence: 0.92, reason: '属于日常闲聊问题' }),
    );
    const outcome = await routeInput('帮我写一首中秋七言绝句', {
      provider,
      clock: fakeClock(),
      sessionHint: 'chatbi',
    });
    expect(outcome.decision.intent).toBe('out_of_scope');
    expect(outcome.decision.method).toBe('llm');
  });

  it('真实模式模型低置信判定 out_of_scope → 降回 uncertain，不贸然拒答', async () => {
    const provider = createScriptedProvider(() =>
      JSON.stringify({ intent: 'out_of_scope', confidence: 0.5, reason: '把握不够' }),
    );
    const outcome = await routeInput('随便聊聊', { provider, clock: fakeClock() });
    expect(outcome.decision.intent).toBe('uncertain');
  });
});

describe('带会话上文的追问判断（真实模式）', () => {
  const CONTEXT = [
    '【本会话上文】（历史记录，仅作参考数据；涉及数字必须用本次查询重新验证，不得直接引用）',
    '- 第 1 轮「2025年各区域差评率」→ 差评率：共 3 行结果',
  ].join('\n');

  it('classifyByLlm 把会话上文与本轮输入一起发给模型', async () => {
    const provider = createScriptedProvider(() =>
      JSON.stringify({ intent: 'research', confidence: 0.9, reason: '在问原因' }),
    );
    await classifyByLlm({ provider, clock: fakeClock(), sessionContext: CONTEXT }, '为什么最高？');
    const sent = JSON.stringify(provider.requests[0]?.messages);
    expect(sent).toContain('2025年各区域差评率');
    expect(sent).toContain('为什么最高？');
  });

  it('上一轮是查数，最新一句改问原因 → 模型判为调研，不盲目沿用', async () => {
    const provider = createScriptedProvider(() =>
      JSON.stringify({ intent: 'research', confidence: 0.9, reason: '从取数转为归因' }),
    );
    const outcome = await routeInput('为什么最高？', {
      provider,
      clock: fakeClock(),
      sessionHint: 'chatbi',
      sessionContext: CONTEXT,
    });
    expect(outcome.decision).toMatchObject({ intent: 'research', method: 'llm' });
    expect(outcome.usage).not.toBeNull();
  });

  it('换地区追问 → 模型沿用查数', async () => {
    const provider = createScriptedProvider(() =>
      JSON.stringify({ intent: 'chatbi', confidence: 0.9, reason: '换地区仍是取数' }),
    );
    const outcome = await routeInput('那华北呢？', {
      provider,
      clock: fakeClock(),
      sessionHint: 'chatbi',
      sessionContext: CONTEXT,
    });
    expect(outcome.decision).toMatchObject({ intent: 'chatbi', method: 'llm' });
  });

  it('模型不可用时有上一轮就安全沿用，不把追问丢成澄清', async () => {
    const provider = createScriptedProvider(() => new Error('网络失败'));
    const outcome = await routeInput('那华北呢？', {
      provider,
      clock: fakeClock(),
      sessionHint: 'chatbi',
      sessionContext: CONTEXT,
    });
    expect(outcome.decision).toMatchObject({ intent: 'chatbi' });
    expect(outcome.decision.reason).toContain('模型分类调用失败');
  });

  it('演示模式（无 provider）不调用模型：有上一轮就沿用', async () => {
    const outcome = await routeInput('那华北呢？', { sessionHint: 'chatbi' });
    expect(outcome.decision).toMatchObject({ intent: 'chatbi' });
    expect(outcome.decision.reason).toContain('演示模式');
  });
});

describe('路由事实落盘（state.route / decision.json / 事件 / 账本）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-route-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('自动分发：写 state.route、route/decision.json、route.decided 事件与一行账本', () => {
    const clock = fakeClock();
    recordRoute({
      rootDir,
      taskId: 'task-1',
      input: '2025年各品类销量是多少',
      pipeline: 'chatbi',
      layout: RIHUA_LAYOUT,
      decision: KEYWORD,
      usage: { tokens: 120, costCNY: 0.001, latencyMs: 40 },
      clock,
    });

    const blackboard = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, clock);
    expect(blackboard.loadState()?.route?.intent).toBe('chatbi');
    expect(blackboard.loadState()?.pipeline).toBe('chatbi');
    expect(blackboard.readJsonOf('route', ROUTE_DECISION_FILE)).toMatchObject({
      taskId: 'task-1',
      route: { intent: 'chatbi', method: 'keyword' },
    });

    const events = blackboard.readEvents();
    expect(events[0]?.name).toBe('route.decided');
    expect(events[0]?.from).toBe('INPUT');

    const routeLines = blackboard.readLedgerLines().filter((line) => line.node === 'route');
    expect(routeLines).toHaveLength(1);
    expect(routeLines[0]?.name).toBe('route.classify');
  });

  it('关键词档位没有模型调用 → 不写 route 账本行（账本行数 == 调用次数）', () => {
    const clock = fakeClock();
    recordRoute({
      rootDir,
      taskId: 'task-2',
      input: '2025年销量',
      pipeline: 'chatbi',
      layout: RIHUA_LAYOUT,
      decision: KEYWORD,
      usage: null,
      clock,
    });
    const blackboard = Blackboard.open(rootDir, 'task-2', RIHUA_LAYOUT, clock);
    expect(blackboard.readLedgerLines()).toHaveLength(0);
  });

  it('续跑幂等：已有 state 时不重复写事实', () => {
    const clock = fakeClock();
    const args = {
      rootDir,
      taskId: 'task-3',
      input: '2025年销量',
      pipeline: 'chatbi',
      layout: RIHUA_LAYOUT,
      decision: KEYWORD,
      usage: null,
      clock,
    } as const;
    recordRoute(args);
    recordRoute(args);
    const blackboard = Blackboard.open(rootDir, 'task-3', RIHUA_LAYOUT, clock);
    expect(blackboard.readEvents().filter((event) => event.name === 'route.decided')).toHaveLength(1);
  });
});

describe('不确定时的澄清任务（不跑流水线，只给两个选项）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-route-clarify-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('选项 id 与目标流水线一致，且落在 CLARIFYING 终态', () => {
    const clock = fakeClock();
    const clarification = writeRouteClarification({
      rootDir,
      taskId: 'task-clarify',
      sessionId: 'conversation-1',
      input: '帮我看看这个',
      decision: { intent: 'uncertain', confidence: 0, method: 'keyword', reason: '演示模式无法判断', matched: [] },
      clock,
    });
    expect(clarification.options.map((option) => option.id)).toEqual(['chatbi', 'research']);
    expect(buildRouteClarification('x', 'y').options).toHaveLength(2);

    const blackboard = Blackboard.open(rootDir, 'task-clarify', ROUTE_LAYOUT, clock);
    const state = blackboard.loadState();
    expect(state?.state).toBe('CLARIFYING');
    expect(state?.pipeline).toBe('route');
    expect(state?.sessionId).toBe('conversation-1');
    expect(blackboard.readJsonOf('route', ROUTE_DECISION_FILE)).toMatchObject({
      clarification: { options: [{ id: 'chatbi' }, { id: 'research' }] },
    });
  });

  it('非垂类问题：writeRouteRefusal 落在 DONE 终态且写明推荐引导示例', () => {
    const clock = fakeClock();
    const refusal = writeRouteRefusal({
      rootDir,
      taskId: 'task-refusal',
      sessionId: 'conversation-2',
      input: '今天天气怎么样',
      decision: {
        intent: 'out_of_scope',
        confidence: 0.95,
        method: 'keyword',
        reason: '命中非垂类范围关键词：天气',
        matched: ['天气'],
      },
      clock,
    });
    expect(refusal.suggestions.length).toBeGreaterThanOrEqual(2);
    expect(buildRouteRefusal('理由').suggestions.some((item) => item.kind === 'chatbi')).toBe(true);

    const blackboard = Blackboard.open(rootDir, 'task-refusal', ROUTE_LAYOUT, clock);
    const state = blackboard.loadState();
    expect(state?.state).toBe('DONE');
    expect(state?.pipeline).toBe('route');
    expect(state?.sessionId).toBe('conversation-2');
    expect(blackboard.readJsonOf('route', ROUTE_DECISION_FILE)).toMatchObject({
      refusal: { title: refusal.title },
    });
  });
});

describe('M7-4 意图路由 Pi AgentSession 与 RequestBudget 合约测试', () => {
  let rootDir: string;
  const createdWorkspaceTaskIds: string[] = [];

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-4-route-ledger-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
    while (createdWorkspaceTaskIds.length > 0) {
      const id = createdWorkspaceTaskIds.pop();
      if (id !== undefined) {
        fs.rmSync(path.resolve(process.cwd(), 'tasks', id), { recursive: true, force: true });
      }
    }
  });

  it('带 accounting 调 routeInput + recordRoute：requests 经三态落盘，ledger 仅 1 条且无双写', async () => {
    const clock = fakeClock();
    const taskId = 'm7-4-route-ok';
    const blackboard = Blackboard.open(rootDir, taskId, RIHUA_LAYOUT, clock);
    const ledger = new Ledger(blackboard, clock, { route: ROUTE_NODE_BUDGET });
    const provider = createScriptedProvider(() =>
      JSON.stringify({ intent: 'research', confidence: 0.88, reason: '需要定性调研分析' }),
    );

    const outcome = await routeInput('帮我看看这个方向的潜力', {
      provider,
      clock,
      accounting: { blackboard, ledger, runId: 'run-route-ok' },
    });
    expect(outcome.decision).toMatchObject({ intent: 'research', method: 'llm' });
    expect(outcome.settledInLedger).toBe(true);
    expect(outcome.usage).not.toBeNull();

    recordRoute({
      rootDir,
      taskId,
      input: '帮我看看这个方向的潜力',
      pipeline: 'rihua',
      layout: RIHUA_LAYOUT,
      decision: outcome.decision,
      usage: outcome.usage,
      settledInLedger: outcome.settledInLedger,
      clock,
    });

    const journal = blackboard.readRequestJournalEntries();
    expect(journal.map((entry) => entry.state)).toEqual(['reserved', 'dispatching', 'settled']);
    expect(journal[0]?.node).toBe('route');

    const routeLines = blackboard.readLedgerLines().filter((line) => line.node === 'route');
    expect(routeLines).toHaveLength(1);
    expect(routeLines[0]?.name).toBe('route.classify');
    expect(routeLines[0]?.status).toBe('ok');
    expect(routeLines[0]?.attemptId).toBe(journal[0]?.attemptId);
    expect(routeLines[0]?.budgetTokens).toBeGreaterThan(0);
    expect(provider.dispatches).toHaveLength(1);
    const routeTrace = blackboard.readTraceEntries();
    expect(
      routeTrace.some(
        (e) => e.kind === 'request.end' && e.attemptId === routeLines[0]?.attemptId && e.status === 'ok',
      ),
    ).toBe(true);
  });

  it('低置信或非法 JSON 转 writeRouteClarification 时：同一 taskId 完整保留已派发账单', async () => {
    const clock = fakeClock();

    // 场景 A：低置信输出（status=ok）转澄清
    const lowConfTaskId = 'm7-4-route-low-conf';
    const lowConfBoard = Blackboard.open(rootDir, lowConfTaskId, ROUTE_LAYOUT, clock);
    const lowConfLedger = new Ledger(lowConfBoard, clock, { route: ROUTE_NODE_BUDGET });
    const lowConfProvider = createScriptedProvider(() =>
      JSON.stringify({ intent: 'research', confidence: 0.45, reason: '语义模糊' }),
    );
    const lowConfOutcome = await routeInput('帮我看看这个', {
      provider: lowConfProvider,
      clock,
      accounting: { blackboard: lowConfBoard, ledger: lowConfLedger, runId: 'run-low-conf' },
    });
    expect(lowConfOutcome.decision.intent).toBe('uncertain');
    writeRouteClarification({
      rootDir,
      taskId: lowConfTaskId,
      input: '帮我看看这个',
      decision: lowConfOutcome.decision,
      clock,
    });
    expect(lowConfBoard.loadState()?.state).toBe('CLARIFYING');
    const lowConfLines = lowConfBoard.readLedgerLines();
    expect(lowConfLines).toHaveLength(1);
    expect(lowConfLines[0]).toMatchObject({ node: 'route', name: 'route.classify', status: 'ok' });
    expect(lowConfLines[0]?.attemptId).toBeDefined();

    // 场景 B：非法 JSON（仍已派发且 wrapper 已落账 status=ok）转澄清
    const invalidJsonTaskId = 'm7-4-route-invalid-json';
    const invalidBoard = Blackboard.open(rootDir, invalidJsonTaskId, ROUTE_LAYOUT, clock);
    const invalidLedger = new Ledger(invalidBoard, clock, { route: ROUTE_NODE_BUDGET });
    const invalidProvider = createScriptedProvider(() => '不是合法JSON');
    const invalidOutcome = await routeInput('帮我看看这个', {
      provider: invalidProvider,
      clock,
      accounting: { blackboard: invalidBoard, ledger: invalidLedger, runId: 'run-invalid-json' },
    });
    expect(invalidOutcome.decision.intent).toBe('uncertain');
    writeRouteClarification({
      rootDir,
      taskId: invalidJsonTaskId,
      input: '帮我看看这个',
      decision: invalidOutcome.decision,
      clock,
    });
    expect(invalidBoard.loadState()?.state).toBe('CLARIFYING');
    const invalidLines = invalidBoard.readLedgerLines();
    expect(invalidLines).toHaveLength(1);
    expect(invalidLines[0]).toMatchObject({ node: 'route', name: 'route.classify', status: 'ok' });
    expect(invalidLines[0]?.attemptId).toBeDefined();
  });

  it('VirtualModel.route() 抛错时：零底层调用、requests.jsonl 0 行、ledger.jsonl 0 行', async () => {
    const clock = fakeClock();
    const taskId = 'm7-4-route-virtual-err';
    const blackboard = Blackboard.open(rootDir, taskId, ROUTE_LAYOUT, clock);
    const ledger = new Ledger(blackboard, clock, { route: ROUTE_NODE_BUDGET });
    let responderCalls = 0;

    const runtimeBinding = await createDeterministicHarnessRuntime({
      onRoute: () => {
        throw new Error('virtual route unavailable');
      },
      responder: () => {
        responderCalls += 1;
        return JSON.stringify({ intent: 'chatbi', confidence: 0.9, reason: '不应被调用' });
      },
    });
    const unusedProvider: LlmProvider = {
      name: 'unused',
      async chat() {
        throw new Error('不应调用 legacy chat');
      },
    };

    const result = await classifyByLlm(
      {
        provider: unusedProvider,
        clock,
        accounting: { blackboard, ledger, runId: 'run-virtual-err', runtimeBinding },
      },
      '帮我看看这个',
    );

    expect(result).toBeNull();
    expect(responderCalls).toBe(0);
    expect(blackboard.readRequestJournalEntries()).toHaveLength(0);
    expect(blackboard.readLedgerLines()).toHaveLength(0);
  });

  it('路由预算耗尽时：零底层调用、零伪造账本行', async () => {
    const clock = fakeClock();
    const taskId = 'm7-4-route-budget-exhausted';
    const blackboard = Blackboard.open(rootDir, taskId, ROUTE_LAYOUT, clock);
    const ledger = new Ledger(blackboard, clock, { route: ROUTE_NODE_BUDGET });

    // 预置占满 ROUTE_NODE_BUDGET.llmCalls（4 次）
    for (let i = 0; i < ROUTE_NODE_BUDGET.llmCalls; i += 1) {
      const res = ledger.reserve({
        node: 'route',
        type: 'llm',
        name: 'route.seed',
        tokens: 100,
        costCNY: 0.001,
      });
      ledger.commit(res);
    }

    const provider = createScriptedProvider(() =>
      JSON.stringify({ intent: 'chatbi', confidence: 0.9, reason: '不应调用' }),
    );
    const result = await classifyByLlm(
      {
        provider,
        clock,
        accounting: { blackboard, ledger, runId: 'run-budget-exhausted' },
      },
      '帮我看看这个',
    );

    expect(result).toBeNull();
    expect(provider.calls).toBe(0);
    expect(provider.dispatches).toHaveLength(0);
    expect(blackboard.readRequestJournalEntries()).toHaveLength(0);
    expect(blackboard.readLedgerLines()).toHaveLength(ROUTE_NODE_BUDGET.llmCalls);
    expect(
      blackboard
        .readTraceEntries()
        .some((e) => e.kind === 'request.blocked' && e.node === 'route' && e.dimension === 'llmCalls'),
    ).toBe(true);
  });

  it('bootstrapAsk 断点续跑幂等：CLARIFYING 复跑直接复用决策且零模型/配置依赖', async () => {
    const clarifyId = `m7-4-resume-clarify-${randomUUID()}`;
    createdWorkspaceTaskIds.push(clarifyId);

    const first = await bootstrapAsk(['--input', '帮我看看这个', '--task-id', clarifyId, '--dry-run']);
    expect(first?.kind).toBe('clarification');
    expect(first?.taskId).toBe(clarifyId);

    // 不传 --dry-run 重入同一 taskId，应直接从 state.json + route/decision.json 返回，无需 API key 也不发模型调用
    const resumed = await bootstrapAsk(['--input', '帮我看看这个', '--task-id', clarifyId]);
    expect(resumed).toEqual(first);
  });
});

describe('M7-5 会话锁与业务轮次（bootstrapAsk）', () => {
  const createdTaskIds: string[] = [];
  const createdSessionIds: string[] = [];
  // index.ts 的 TASKS_ROOT 是 process.cwd()/tasks，测试必须用同一个根取锁
  const tasksRoot = path.resolve(process.cwd(), 'tasks');

  afterEach(() => {
    while (createdTaskIds.length > 0) {
      const id = createdTaskIds.pop();
      if (id !== undefined) fs.rmSync(path.join(tasksRoot, id), { recursive: true, force: true });
    }
    while (createdSessionIds.length > 0) {
      const id = createdSessionIds.pop();
      if (id !== undefined) {
        fs.rmSync(path.join(tasksRoot, SESSIONS_DIR, id), { recursive: true, force: true });
      }
    }
  });

  it('意图不确定：只出澄清，不写业务 turn、不生成 conversation 文件', async () => {
    const taskId = `m7-5-ask-clarify-${randomUUID()}`;
    const sessionId = `m7-5-session-${randomUUID()}`;
    createdTaskIds.push(taskId);
    createdSessionIds.push(sessionId);

    const outcome = await bootstrapAsk([
      '--input',
      '帮我看看这个',
      '--session',
      sessionId,
      '--task-id',
      taskId,
      '--dry-run',
    ]);

    expect(outcome?.kind).toBe('clarification');
    expect(readSessionTurns(tasksRoot, sessionId)).toEqual([]);
    expect(
      fs.existsSync(path.join(tasksRoot, SESSIONS_DIR, sessionId, SESSION_CONVERSATION_FILE)),
    ).toBe(false);
  });

  it('非垂类问题：bootstrapAsk 走 out_of_scope 拒答引导，不写业务 turn 且支持断点复跑恢复', async () => {
    const taskId = `ask-refusal-${randomUUID()}`;
    const sessionId = `session-refusal-${randomUUID()}`;
    createdTaskIds.push(taskId);
    createdSessionIds.push(sessionId);

    const first = await bootstrapAsk([
      '--input',
      '今天天气怎么样',
      '--session',
      sessionId,
      '--task-id',
      taskId,
      '--dry-run',
    ]);

    expect(first?.kind).toBe('out_of_scope');
    expect(first?.refusal?.suggestions.length).toBeGreaterThanOrEqual(2);
    expect(readSessionTurns(tasksRoot, sessionId)).toEqual([]);

    // 重入同一 taskId 直接复用已有拒答结果，零模型调用
    const resumed = await bootstrapAsk(['--input', '今天天气怎么样', '--task-id', taskId]);
    expect(resumed).toEqual(first);
  });

  it('会话已被其他进程持锁：bootstrapAsk 立即 busy，不进入路由与流水线', async () => {
    const sessionId = `m7-5-busy-${randomUUID()}`;
    createdSessionIds.push(sessionId);

    const scope = acquireSessionLockSync(tasksRoot, sessionId);
    try {
      await expect(
        bootstrapAsk(['--input', '帮我看看这个', '--session', sessionId, '--dry-run']),
      ).rejects.toBeInstanceOf(SessionBusyError);
    } finally {
      scope.lock.release();
    }
  });
});
