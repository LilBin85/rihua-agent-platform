import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Blackboard, type Clock } from '../src/core/blackboard.js';
import { MINUTE_MS } from '../src/core/constants.js';
import { Ledger } from '../src/core/ledger.js';
import { runLlmNode } from '../src/core/llm-node.js';
import type { NodeBudgets, PipelineLayout } from '../src/core/pipeline.js';
import {
  DEFAULT_STRUCTURED_MAX_OUTPUT_TOKENS,
  buildCorrectionPrompt,
} from '../src/core/harness/structured-turn.js';
import type { NodeOutput } from '../src/core/types.js';
import { fakeClock } from './helpers/clock.js';
import { createScriptedProvider } from './helpers/fake-llm-provider.js';

const TEST_LAYOUT: PipelineLayout = {
  taskSubdirs: ['sessions'],
  nodeWriteDir: { plan: '.' },
  initialState: 'INIT',
  terminalStates: ['DONE', 'FAILED'],
};

const NODE_BUDGETS = {
  plan: { tokens: 60_000, toolCalls: 1, llmCalls: 3, wallclockMs: 2 * MINUTE_MS },
} satisfies NodeBudgets;

/** 与 ResearchPlan 无关的最小契约：只验骨架的校验/重试/记账，不与业务字段耦合。 */
const TestSchema = z.object({
  topic: z.string().min(1),
  count: z.number().int().positive(),
});
type TestData = z.infer<typeof TestSchema>;

const VALID = JSON.stringify({ topic: '洗衣凝珠', count: 3 });
const INVALID = JSON.stringify({ topic: '', count: 0 });

describe('LLM 节点骨架：校验、纠错重试与记账（架构 §9.3、R-BUD-01/03）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-llm-node-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function createEnv(budgets = NODE_BUDGETS): { clock: Clock; blackboard: Blackboard; ledger: Ledger } {
    const clock = fakeClock();
    const blackboard = Blackboard.open(rootDir, 'task-1', TEST_LAYOUT, clock);
    blackboard.initState('task-1');
    return { clock, blackboard, ledger: new Ledger(blackboard, clock, budgets) };
  }

  function run(
    provider: ReturnType<typeof createScriptedProvider>,
    tier: 'strong' | 'cheap' = 'strong',
    budgets = NODE_BUDGETS,
  ): Promise<NodeOutput<TestData>> {
    const env = createEnv(budgets);
    return runLlmNode<TestData>({
      node: 'plan',
      provider,
      ledger: env.ledger,
      clock: env.clock,
      tier,
      system: '你是测试节点。',
      prompt: '调研命题：洗衣凝珠',
      schema: TestSchema,
    });
  }

  it('合法输出：一次调用通过，账本一行', async () => {
    const provider = createScriptedProvider(() => VALID);
    const output = await run(provider);

    expect(output.status).toBe('ok');
    expect(output.data).toEqual({ topic: '洗衣凝珠', count: 3 });
    expect(provider.calls).toBe(1);
    // F3：thinking 会吃满 4096，结构化节点默认值改为 16k（预扣上限，不是实际计费）
    expect(provider.dispatches[0]?.options?.maxTokens).toBe(DEFAULT_STRUCTURED_MAX_OUTPUT_TOKENS);

    const board = Blackboard.open(rootDir, 'task-1', TEST_LAYOUT, fakeClock());
    const ledger = board.readLedgerLines();
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.node).toBe('plan');
    expect(ledger[0]?.type).toBe('llm');
    expect(ledger[0]?.status).toBe('ok');
    expect(ledger[0]?.tokens).toBeGreaterThan(0);
    expect(ledger[0]?.attemptId).toBeDefined();
    expect(ledger[0]?.budgetTokens).toBeGreaterThan(0);
    expect(output.usage.tokens).toBeGreaterThan(0);

    const journal = board.readRequestJournalEntries();
    expect(journal.map((entry) => entry.state)).toEqual(['reserved', 'dispatching', 'settled']);
    expect(journal.every((entry) => entry.attemptId === ledger[0]?.attemptId)).toBe(true);
  });

  it('非法输出：把校验错误带回给模型，第二次通过', async () => {
    const provider = createScriptedProvider((call) => (call === 1 ? INVALID : VALID));
    const output = await run(provider);

    expect(output.status).toBe('ok');
    expect(output.data).toEqual({ topic: '洗衣凝珠', count: 3 });
    expect(provider.calls).toBe(2);

    // 第二次请求必须带上第一次的校验错误（架构 §9.3「带错误信息重试」）
    // 断言到字段名才是 Zod issue 细节送达，而不只是包装文案命中
    const retryText = JSON.stringify(provider.requests[1]?.messages);
    expect(retryText).toContain('未通过校验');
    expect(retryText).toContain('topic');

    const ledger = Blackboard.open(rootDir, 'task-1', TEST_LAYOUT, fakeClock()).readLedgerLines();
    expect(ledger).toHaveLength(2); // 每次调用恰好一行（R-BUD-01）
    expect(ledger.every((line) => line.status === 'ok')).toBe(true);
  });

  it('三次都非法：返回 failed + 缺口声明，不抛裸异常，账本三行', async () => {
    const provider = createScriptedProvider(() => INVALID);
    const output = await run(provider);

    expect(output.status).toBe('failed');
    expect(output.data).toBeUndefined();
    expect(provider.calls).toBe(3);
    expect(output.gaps?.some((gap) => gap.includes('连续 3 次'))).toBe(true);

    const ledger = Blackboard.open(rootDir, 'task-1', TEST_LAYOUT, fakeClock()).readLedgerLines();
    expect(ledger).toHaveLength(3);
  });

  it('前两次非法时第 3 次换强档：tier 序列为 cheap → cheap → strong', async () => {
    const provider = createScriptedProvider((call) => (call === 3 ? VALID : INVALID));
    const output = await run(provider, 'cheap');

    expect(output.status).toBe('ok');
    expect(provider.requests.map((request) => request.tier)).toEqual([
      'cheap',
      'cheap',
      'strong',
    ]);
  });

  it('JSON 被 Markdown 代码块包裹时仍能解析（真实模型常见输出形态）', async () => {
    const provider = createScriptedProvider(() => `\`\`\`json\n${VALID}\n\`\`\``);
    const output = await run(provider);

    expect(output.status).toBe('ok');
    expect(provider.calls).toBe(1);
  });

  it('长度截断失败的重试提示指出长度上限（F3 真实失败模式）', () => {
    const prompt = buildCorrectionPrompt('模型未返回任何文本内容', 'length');
    expect(prompt).toContain('未通过校验');
    expect(prompt).toContain('长度上限');
  });

  it('JSON 解析失败的重试提示禁止英文双引号（F3 真实失败模式）', () => {
    const prompt = buildCorrectionPrompt('输出不是合法 JSON：Expected ...', 'stop');
    expect(prompt).toContain('英文双引号');
  });

  it('provider 抛错：退避重试 3 次后降级返回（不再上抛），每次调用留一行 failed 审计', async () => {
    const provider = createScriptedProvider(() => new Error('网络不可用'));
    const output = await run(provider, 'strong', {
      ...NODE_BUDGETS,
      plan: { ...NODE_BUDGETS.plan, llmCalls: 4 },
    });

    // M2-8：断网不再抛裸异常，而是退避重试后返回 degraded + 缺口（R-ERR-04）
    expect(output.status).toBe('degraded');
    expect(output.gaps?.some((gap) => gap.includes('退避重试 3 次'))).toBe(true);
    expect(provider.calls).toBe(4); // 1 次初始 + 3 次退避重试

    const ledger = Blackboard.open(rootDir, 'task-1', TEST_LAYOUT, fakeClock()).readLedgerLines();
    expect(ledger).toHaveLength(4); // 账本行数 == 调用次数
    expect(ledger.every((line) => line.status === 'failed')).toBe(true);
    expect(ledger.every((line) => line.tokens === 0)).toBe(true);
  });

  it('默认 NODE_BUDGETS.plan（llmCalls=3）下连续断网：第 4 次尝试被 BudgetExceededError 拦截（provider.calls === 3）', async () => {
    const provider = createScriptedProvider(() => new Error('网络不可用'));
    const output = await run(provider);

    expect(output.status).toBe('degraded');
    expect(provider.calls).toBe(3);
    expect(output.gaps?.some((gap) => gap.includes('预算耗尽（llmCalls，上限 3）'))).toBe(true);

    const board = Blackboard.open(rootDir, 'task-1', TEST_LAYOUT, fakeClock());
    const ledger = board.readLedgerLines();
    expect(ledger).toHaveLength(3);
    expect(ledger.every((line) => line.status === 'failed')).toBe(true);
    expect(ledger.every((line) => line.attemptId !== undefined && (line.budgetTokens ?? 0) > 0)).toBe(true);
    expect(board.readRequestJournalEntries().filter((entry) => entry.state === 'settled')).toHaveLength(3);
  });

  it('80% 预算预警降档后：即使前 2 次 Schema 校验失败，第 3 次仍禁止升回 strong（tier 序列 cheap → cheap → cheap）', async () => {
    const clock = fakeClock();
    const blackboard = Blackboard.open(rootDir, 'task-warning-lock', TEST_LAYOUT, clock);
    blackboard.initState('task-warning-lock');
    const budgets = {
      ...NODE_BUDGETS,
      plan: { ...NODE_BUDGETS.plan, llmCalls: 10 },
    };
    const ledger = new Ledger(blackboard, clock, budgets);
    const seedRes = ledger.reserve({
      node: 'plan',
      type: 'llm',
      name: 'plan.seed',
      tokens: 0,
      costCNY: 0,
    });
    // 预置 48,000 / 60,000 = 80% warning 水位
    ledger.commit(seedRes, { tokens: 48_000, costCNY: 0.01 });

    const provider = createScriptedProvider((call) => (call === 3 ? VALID : INVALID));
    const output = await runLlmNode<TestData>({
      node: 'plan',
      provider,
      ledger,
      clock,
      tier: 'strong',
      system: '你是测试节点。',
      prompt: '调研命题：洗衣凝珠',
      schema: TestSchema,
    });

    expect(output.status).toBe('degraded');
    expect(output.data).toEqual({ topic: '洗衣凝珠', count: 3 });
    expect(output.gaps?.some((gap) => gap.includes('模型降档'))).toBe(true);
    expect(provider.requests.map((request) => request.tier)).toEqual([
      'cheap',
      'cheap',
      'cheap',
    ]);

    const lines = blackboard.readLedgerLines().filter((line) => line.name !== 'plan.seed');
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => line.attemptId !== undefined && (line.budgetTokens ?? 0) > 0)).toBe(true);
    expect(blackboard.readRequestJournalEntries().length).toBe(9);
  });
});
