import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RIHUA_LAYOUT } from '../src/pipelines/rihua/constants.js';
import { Blackboard } from '../src/core/blackboard.js';
import {
  ROUTE_DECISION_FILE,
  ROUTE_LAYOUT,
  buildRouteClarification,
  classifyByKeywords,
  classifyByLlm,
  type RouteDecision,
  type RouteLexicon,
} from '../src/core/routing.js';
import { ROUTE_LEXICON, recordRoute, routeInput, writeRouteClarification } from '../src/ask.js';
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
});