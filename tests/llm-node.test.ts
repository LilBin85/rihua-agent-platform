import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Blackboard, type Clock } from '../src/core/blackboard.js';
import { MINUTE_MS } from '../src/core/constants.js';
import {
  DEFAULT_STRUCTURED_MAX_OUTPUT_TOKENS,
  buildCorrectionPrompt,
  runHarnessStructuredTurn,
} from '../src/core/harness/structured-turn.js';
import { Ledger } from '../src/core/ledger.js';
import type { NodeBudgets, PipelineLayout } from '../src/core/pipeline.js';
import { fakeClock } from './helpers/clock.js';
import { createScriptedProvider } from './helpers/fake-llm-provider.js';

/**
 * `runLlmNode` 已删（P1）：其行为薄封装已由 `runHarnessStructuredTurn` 直调替代。
 * 这里保留两条活入口门禁：16k 输出上限确实被下发（F3 默认值，全仓唯一），
 * 以及长度截断 / JSON 解析失败两类纠错提示的措辞。
 */

const TEST_LAYOUT: PipelineLayout = {
  taskSubdirs: ['sessions'],
  nodeWriteDir: { plan: '.' },
  initialState: 'INIT',
  terminalStates: ['DONE', 'FAILED'],
};

const NODE_BUDGETS = {
  plan: { tokens: 60_000, toolCalls: 1, llmCalls: 3, wallclockMs: 2 * MINUTE_MS },
} satisfies NodeBudgets;

const TestSchema = z.object({
  topic: z.string().min(1),
  count: z.number().int().positive(),
});
type TestData = z.infer<typeof TestSchema>;

const VALID = JSON.stringify({ topic: '洗衣凝珠', count: 3 });

describe('结构化回合：输出上限下发与纠错提示（架构 §9.3、R-BUD-01/03）', () => {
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

  it('合法输出一次通过：下发的 maxTokens 是 DEFAULT_STRUCTURED_MAX_OUTPUT_TOKENS（F3：16k，thinking 会吃满 4096）', async () => {
    const env = createEnv();
    const provider = createScriptedProvider(() => VALID);

    const output = await runHarnessStructuredTurn<TestData>({
      node: 'plan',
      provider,
      blackboard: env.blackboard,
      ledger: env.ledger,
      clock: env.clock,
      tier: 'strong',
      system: '你是测试节点。',
      prompt: '调研命题：洗衣凝珠',
      schema: TestSchema,
    });

    expect(output.status).toBe('ok');
    expect(output.data).toEqual({ topic: '洗衣凝珠', count: 3 });
    expect(provider.calls).toBe(1);
    expect(provider.dispatches[0]?.options?.maxTokens).toBe(DEFAULT_STRUCTURED_MAX_OUTPUT_TOKENS);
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
});
