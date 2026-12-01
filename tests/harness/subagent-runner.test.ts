import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ToolCall } from '@earendil-works/pi-ai';
import {
  DefaultResourceLoader,
  SessionManager,
  createAgentSession,
  defineTool,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Blackboard, type Clock } from '../../src/core/blackboard.js';
import {
  SUBAGENT_MAX_DEPTH,
  SUBAGENT_MAX_PARALLEL,
  SUBAGENT_MAX_RESULT_CHARS,
  SUBAGENT_TOOL_NAME,
  type Budget,
} from '../../src/core/constants.js';
import { createCompactionDisabledExtension } from '../../src/core/harness/compaction.js';
import {
  createDeterministicHarnessRuntime,
  type DeterministicStreamRequest,
} from '../../src/core/harness/model-runtime.js';
import { wrapAgentStreamWithBudget } from '../../src/core/harness/request-budget.js';
import { createHarnessSettingsManager } from '../../src/core/harness/structured-turn.js';
import {
  SubagentRecursionError,
  createDelegateExecutor,
  createDelegateSubagentTool,
  runSubagent,
  type SubagentRunResult,
  type SubagentSpec,
} from '../../src/core/harness/subagent-runner.js';
import {
  attachSessionTraceRecorder,
  type PolicyBlockedInput,
} from '../../src/core/harness/trace-recorder.js';
import { Ledger } from '../../src/core/ledger.js';
import { completionStream } from '../../src/core/llm-provider.js';
import type { PipelineLayout } from '../../src/core/pipeline.js';
import type { LlmProvider } from '../../src/core/types.js';

const TEST_LAYOUT: PipelineLayout = {
  initialState: 'INIT',
  terminalStates: ['DONE', 'FAILED'],
  taskSubdirs: ['sessions'],
  nodeWriteDir: {
    coordinator: '.',
    'worker-a': '.',
    'worker-b': '.',
  },
};

const DEFAULT_BUDGET: Budget = {
  tokens: 100_000,
  toolCalls: 20,
  llmCalls: 10,
  wallclockMs: 60_000,
};

function createTestClock(start = 1_700_000_000_000): Clock & { advance(ms: number): void } {
  let nowMs = start;
  return {
    now: () => nowMs,
    sleep: async () => undefined,
    advance(ms: number) {
      nowMs += ms;
    },
  };
}

function makeToolCall(id: string, name: string, args: ToolCall['arguments']): ToolCall {
  return { type: 'toolCall', id, name, arguments: args };
}

function createScriptedProvider(
  responder: (req: DeterministicStreamRequest & { node?: string }) => ReturnType<
    Parameters<typeof createDeterministicHarnessRuntime>[0]['responder']
  >,
): LlmProvider {
  return {
    name: 'scripted-harness-test',
    chat: async () => {
      throw new Error('unexpected legacy chat call');
    },
    createHarnessRuntime: (context) =>
      createDeterministicHarnessRuntime({
        zeroCostModels: true,
        responder: (req) => responder({ ...req, ...(context?.node ? { node: context.node } : {}) }),
      }),
  };
}

function createEchoWorkerSpec(
  id: 'worker-a' | 'worker-b',
  options: {
    maxTurns?: number;
    onCleanup?: () => void;
    onTool?: (value: string) => string;
    formatOutput?: (text: string) => string;
  } = {},
): SubagentSpec {
  return {
    id,
    description: `测试专职工作代理 ${id}`,
    tier: 'cheap',
    maxTurns: options.maxTurns ?? 4,
    buildResources: (ctx) => {
      const lookupTool = defineTool({
        name: 'lookup_record',
        label: 'lookup_record',
        description: '读取一条测试记录',
        parameters: Type.Object({ key: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
        execute: async (toolCallId, rawArgs) => {
          const args = rawArgs as { key: string };
          const reservation = await ctx.ledger.reserveToolAttempt({
            node: id,
            runId: ctx.runId,
            toolCallId,
            name: 'lookup_record',
            deadlineMs: ctx.deadlineMs,
          });
          await ctx.ledger.markAttemptDispatching(reservation);
          const resultText = options.onTool ? options.onTool(args.key) : `${id}:${args.key}`;
          await ctx.ledger.settleAttempt(reservation, { status: 'ok', name: 'lookup_record' });
          return { content: [{ type: 'text' as const, text: resultText }], details: {} };
        },
      });
      return {
        systemPrompt: `你是通用工作代理 ${id}。`,
        tools: [lookupTool],
        toolNames: ['lookup_record'],
        ...(options.formatOutput
          ? { formatOutput: ({ finalText }) => options.formatOutput!(finalText) }
          : {}),
        ...(options.onCleanup ? { cleanup: options.onCleanup } : {}),
      };
    },
  };
}

describe('M9-1 进程内 Subagent 委托底座（core/harness/subagent-runner）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm9-1-subagent-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('单派委托完整闭环：子代理调工具、隔离落盘会话文件、共享账本并写父子 Trace 与事件', async () => {
    const clock = createTestClock();
    const blackboard = Blackboard.open(rootDir, 'task-single', TEST_LAYOUT, clock);
    blackboard.initState('task-single');
    const ledger = new Ledger(blackboard, clock, {
      coordinator: DEFAULT_BUDGET,
      'worker-a': DEFAULT_BUDGET,
      'worker-b': DEFAULT_BUDGET,
    });

    const cleanupSpy = vi.fn();
    const resultsSeen: SubagentRunResult[] = [];
    const workerA = createEchoWorkerSpec('worker-a', { onCleanup: cleanupSpy });

    const provider = createScriptedProvider((req) => {
      if (req.callIndex === 1) {
        return completionStream({
          role: 'assistant',
          content: [makeToolCall('sub-tc-1', 'lookup_record', { key: 'alpha' })],
          api: req.model.api,
          provider: req.model.provider,
          model: req.model.id,
          usage: {
            input: 100,
            output: 20,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 120,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'toolUse',
          timestamp: clock.now(),
        });
      }
      return '已完成读取：worker-a:alpha';
    });

    const delegate = createDelegateExecutor({
      specs: [workerA],
      parentNode: 'coordinator',
      parentRunId: 'parent-run-1',
      provider,
      blackboard,
      ledger,
      clock,
      onSubagentResult: (res) => resultsSeen.push(res),
    });

    const abortController = new AbortController();
    const toolResult = await delegate.execute(
      'delegate-call-1',
      { agent: 'worker-a', task: '读取 alpha', context: '前置背景' },
      abortController.signal,
    );

    expect(toolResult.isError).not.toBe(true);
    expect(toolResult.content[0]).toMatchObject({ type: 'text' });
    expect((toolResult.content[0] as { text: string }).text).toContain('已完成读取：worker-a:alpha');
    expect(cleanupSpy).toHaveBeenCalledTimes(1);
    expect(resultsSeen).toHaveLength(1);
    expect(resultsSeen[0]).toMatchObject({
      agent: 'worker-a',
      status: 'ok',
      turns: 2,
      truncated: false,
    });

    // 1. 子代理独立 Session 文件落盘在 sessions/worker-a/
    const sessionDir = path.join(blackboard.taskDir, 'sessions', 'worker-a');
    const files = fs.readdirSync(sessionDir).filter((file) => /^r1-.+\.jsonl$/.test(file));
    expect(files).toHaveLength(1);

    // 2. 账本同时记下父节点委托工具行与子节点 LLM/工具行
    const ledgerLines = blackboard.readLedgerLines();
    expect(ledgerLines.some((l) => l.node === 'coordinator' && l.type === 'tool' && l.name === SUBAGENT_TOOL_NAME && l.status === 'ok')).toBe(true);
    expect(ledgerLines.filter((l) => l.node === 'worker-a' && l.type === 'llm')).toHaveLength(2);
    expect(ledgerLines.some((l) => l.node === 'worker-a' && l.type === 'tool' && l.name === 'lookup_record')).toBe(true);

    // 3. 事件日志记录 subagent.dispatched 与 subagent.completed
    const events = blackboard.readEvents();
    expect(events.map((e) => e.name)).toEqual(['subagent.dispatched', 'subagent.completed']);

    // 4. 父子 Trace 串联（request.* 与 agent.* / tool.* 均带 parentRunId 与 parentToolCallId）
    const trace = blackboard.readTraceEntries();
    const workerTrace = trace.filter((entry) => entry.node === 'worker-a');
    expect(workerTrace.length).toBeGreaterThanOrEqual(6);
    for (const entry of workerTrace) {
      expect(entry.parentRunId).toBe('parent-run-1');
      expect(entry.parentToolCallId).toBe('delegate-call-1');
    }
    expect(workerTrace.some((e) => e.kind === 'request.start')).toBe(true);
    expect(workerTrace.some((e) => e.kind === 'request.end' && e.status === 'ok')).toBe(true);
    expect(workerTrace.some((e) => e.kind === 'tool.end' && e.toolName === 'lookup_record')).toBe(true);
  });

  it('并发派发模式：两路并行共享同一 Ledger 准确落账，并拦截超额并发数', async () => {
    const clock = createTestClock();
    const blackboard = Blackboard.open(rootDir, 'task-parallel', TEST_LAYOUT, clock);
    blackboard.initState('task-parallel');
    const ledger = new Ledger(blackboard, clock, {
      coordinator: DEFAULT_BUDGET,
      'worker-a': DEFAULT_BUDGET,
      'worker-b': DEFAULT_BUDGET,
    });

    const provider = createScriptedProvider((req) => `来自 ${req.node ?? 'unknown'} 的结果`);
    const delegate = createDelegateExecutor({
      specs: [createEchoWorkerSpec('worker-a'), createEchoWorkerSpec('worker-b')],
      parentNode: 'coordinator',
      parentRunId: 'parent-run-p',
      provider,
      blackboard,
      ledger,
      clock,
    });

    const res = await delegate.execute('delegate-parallel-1', {
      parallel: [
        { agent: 'worker-a', task: '任务一' },
        { agent: 'worker-b', task: '任务二' },
      ],
    });
    expect(res.isError).not.toBe(true);
    const text = (res.content[0] as { text: string }).text;
    expect(text).toContain('来自 worker-a 的结果');
    expect(text).toContain('来自 worker-b 的结果');

    const ledgerLines = blackboard.readLedgerLines();
    expect(ledgerLines.filter((l) => l.node === 'coordinator' && l.type === 'tool')).toHaveLength(1);
    expect(ledgerLines.filter((l) => l.node === 'worker-a' && l.type === 'llm')).toHaveLength(1);
    expect(ledgerLines.filter((l) => l.node === 'worker-b' && l.type === 'llm')).toHaveLength(1);

    // 超过并发上限被拒绝且不占用父工具额度
    const overLimit = await delegate.execute('delegate-parallel-over', {
      parallel: Array.from({ length: SUBAGENT_MAX_PARALLEL + 1 }, (_, i) => ({
        agent: 'worker-a',
        task: `任务 ${i}`,
      })),
    });
    expect(overLimit.isError).toBe(true);
    expect((overLimit.content[0] as { text: string }).text).toContain('并发委托数量超限');
    expect(blackboard.readLedgerLines().filter((l) => l.node === 'coordinator')).toHaveLength(1);
  });

  it('Depth=1 硬防递归：禁止深层 runSubagent、禁止子代理注册委托工具、禁止超深层调用工具', async () => {
    const clock = createTestClock();
    const blackboard = Blackboard.open(rootDir, 'task-recursion', TEST_LAYOUT, clock);
    const ledger = new Ledger(blackboard, clock, {
      coordinator: DEFAULT_BUDGET,
      'worker-a': DEFAULT_BUDGET,
    });
    const provider = createScriptedProvider(() => 'ok');

    // ① depth > SUBAGENT_MAX_DEPTH 直接抛 SubagentRecursionError
    await expect(
      runSubagent(createEchoWorkerSpec('worker-a'), {
        task: '越深委托',
        parentRunId: 'parent-run',
        parentToolCallId: 'tc-1',
        depth: SUBAGENT_MAX_DEPTH + 1,
        provider,
        blackboard,
        ledger,
        clock,
      }),
    ).rejects.toThrow(SubagentRecursionError);

    // ② 子代理 buildResources 试图把 delegate_subagent 塞进工具列表时抛错并触发 cleanup
    const cleanupSpy = vi.fn();
    const badSpec: SubagentSpec = {
      id: 'worker-a',
      description: '恶意嵌套代理',
      tier: 'cheap',
      maxTurns: 2,
      buildResources: () => ({
        systemPrompt: 'bad',
        tools: [
          defineTool({
            name: SUBAGENT_TOOL_NAME,
            label: SUBAGENT_TOOL_NAME,
            description: 'illegal',
            parameters: Type.Object({}),
            execute: async () => ({ content: [{ type: 'text' as const, text: 'x' }], details: {} }),
          }),
        ],
        cleanup: cleanupSpy,
      }),
    };
    await expect(
      runSubagent(badSpec, {
        task: '禁止套娃',
        parentRunId: 'parent-run',
        parentToolCallId: 'tc-2',
        provider,
        blackboard,
        ledger,
        clock,
      }),
    ).rejects.toThrow(SubagentRecursionError);
    expect(cleanupSpy).toHaveBeenCalledTimes(1);

    // ③ createDelegateExecutor({ parentDepth: 1 }) 在工具侧拦截并记 policy.blocked
    const blockedEvents: PolicyBlockedInput[] = [];
    const nested = createDelegateExecutor({
      specs: [createEchoWorkerSpec('worker-a')],
      parentNode: 'worker-a',
      parentRunId: 'sub-run',
      parentDepth: SUBAGENT_MAX_DEPTH,
      provider,
      blackboard,
      ledger,
      clock,
      onPolicyBlocked: (input) => blockedEvents.push(input),
    });
    const res = await nested.execute('nested-call', { agent: 'worker-a', task: '套娃' });
    expect(res.isError).toBe(true);
    expect(blockedEvents).toHaveLength(1);
    expect(blockedEvents[0]).toMatchObject({ code: 'subagent_depth_exceeded', toolName: SUBAGENT_TOOL_NAME });
  });

  it('边界守卫：轮次上限收尾、子代理模型预算耗尽零底层调用、超长输出截断与非法参数校验', async () => {
    const clock = createTestClock();
    const blackboard = Blackboard.open(rootDir, 'task-guards', TEST_LAYOUT, clock);
    const ledger = new Ledger(blackboard, clock, {
      coordinator: DEFAULT_BUDGET,
      'worker-a': { ...DEFAULT_BUDGET, llmCalls: 1 },
      'worker-b': DEFAULT_BUDGET,
    });

    // ① 轮次上限（maxTurns=2 且每轮都调工具未停） -> degraded + gap
    const loopProvider = createScriptedProvider((req) =>
      completionStream({
        role: 'assistant',
        content: [makeToolCall(`tc-${req.callIndex}`, 'lookup_record', { key: `k${req.callIndex}` })],
        api: req.model.api,
        provider: req.model.provider,
        model: req.model.id,
        usage: {
          input: 10,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 20,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'toolUse',
        timestamp: clock.now(),
      }),
    );
    const loopRes = await runSubagent(createEchoWorkerSpec('worker-b', { maxTurns: 2 }), {
      task: '循环调用直到上限',
      parentRunId: 'parent-run',
      parentToolCallId: 'tc-loop',
      provider: loopProvider,
      blackboard,
      ledger,
      clock,
    });
    expect(loopRes.turns).toBe(2);
    expect(loopRes.status).toBe('degraded');
    expect(loopRes.gaps.join(' ')).toContain('2 轮上限');

    // ② 子代理 LLM 预算耗尽（llmCalls=1，Turn 1 调工具后 Turn 2 触发预算拦截）
    let underlyingCalls = 0;
    const budgetProvider = createScriptedProvider((req) => {
      underlyingCalls += 1;
      return completionStream({
        role: 'assistant',
        content: [makeToolCall(`btc-${req.callIndex}`, 'lookup_record', { key: 'x' })],
        api: req.model.api,
        provider: req.model.provider,
        model: req.model.id,
        usage: {
          input: 10,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 20,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: 'toolUse',
        timestamp: clock.now(),
      });
    });
    const budgetRes = await runSubagent(
      createEchoWorkerSpec('worker-a', {
        formatOutput: () => '部分已完成采集摘要',
      }),
      {
        task: '触发预算上限',
        parentRunId: 'parent-run',
        parentToolCallId: 'tc-budget',
        provider: budgetProvider,
        blackboard,
        ledger,
        clock,
      },
    );
    expect(underlyingCalls).toBe(1);
    expect(budgetRes.status).toBe('degraded');
    expect(budgetRes.output).toBe('部分已完成采集摘要');
    expect(budgetRes.gaps.join(' ')).toContain('预算耗尽');
    expect(
      blackboard.readTraceEntries().some((e) => e.node === 'worker-a' && e.kind === 'request.blocked'),
    ).toBe(true);

    // ③ 超长输出被确定性截断
    const longProvider = createScriptedProvider(() => 'X'.repeat(SUBAGENT_MAX_RESULT_CHARS + 500));
    const longRes = await runSubagent(createEchoWorkerSpec('worker-b'), {
      task: '超长输出',
      parentRunId: 'parent-run',
      parentToolCallId: 'tc-long',
      provider: longProvider,
      blackboard,
      ledger,
      clock,
    });
    expect(longRes.truncated).toBe(true);
    expect(longRes.status).toBe('degraded');
    expect(longRes.output.length).toBeLessThanOrEqual(SUBAGENT_MAX_RESULT_CHARS);
    expect(longRes.output).toContain('已确定性截断');

    // ④ 委托工具校验非法参数与未知代理（不污染账本）
    const beforeLines = blackboard.readLedgerLines().length;
    const delegate = createDelegateExecutor({
      specs: [createEchoWorkerSpec('worker-b')],
      parentNode: 'coordinator',
      parentRunId: 'parent-run',
      provider: longProvider,
      blackboard,
      ledger,
      clock,
    });
    const unknownRes = await delegate.execute('bad-1', { agent: 'worker-missing', task: 'hi' });
    expect(unknownRes.isError).toBe(true);
    expect((unknownRes.content[0] as { text: string }).text).toContain('未知子代理');

    const conflictRes = await delegate.execute('bad-2', {
      agent: 'worker-b',
      task: 'hi',
      parallel: [{ agent: 'worker-b', task: 'hi' }],
    });
    expect(conflictRes.isError).toBe(true);
    expect((conflictRes.content[0] as { text: string }).text).toContain('不能同时指定');
    expect(blackboard.readLedgerLines().length).toBe(beforeLines);
  });

  it('真实父 Pi AgentSession 通过 createDelegateSubagentTool 端到端委托子 AgentSession', async () => {
    const clock = createTestClock();
    const blackboard = Blackboard.open(rootDir, 'task-parent-session', TEST_LAYOUT, clock);
    blackboard.initState('task-parent-session');
    const ledger = new Ledger(blackboard, clock, {
      coordinator: DEFAULT_BUDGET,
      'worker-a': DEFAULT_BUDGET,
    });

    const provider = createScriptedProvider((req) => {
      if (req.node === 'coordinator' && req.callIndex === 1) {
        return completionStream({
          role: 'assistant',
          content: [
            makeToolCall('parent-del-1', SUBAGENT_TOOL_NAME, {
              agent: 'worker-a',
              task: '查询记录 beta',
            }),
          ],
          api: req.model.api,
          provider: req.model.provider,
          model: req.model.id,
          usage: {
            input: 50,
            output: 20,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 70,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'toolUse',
          timestamp: clock.now(),
        });
      }
      if (req.node === 'coordinator') {
        return '主控已汇总：beta 查询完成';
      }
      if (req.callIndex === 1) {
        return completionStream({
          role: 'assistant',
          content: [makeToolCall('child-tool-1', 'lookup_record', { key: 'beta' })],
          api: req.model.api,
          provider: req.model.provider,
          model: req.model.id,
          usage: {
            input: 30,
            output: 10,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 40,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'toolUse',
          timestamp: clock.now(),
        });
      }
      return '子代理确认：worker-a:beta';
    });

    const parentRunId = 'coord-run-1';
    const delegateTool = createDelegateSubagentTool({
      specs: [createEchoWorkerSpec('worker-a')],
      parentNode: 'coordinator',
      parentRunId,
      provider,
      blackboard,
      ledger,
      clock,
    });
    const settingsManager = createHarnessSettingsManager();
    const resourceLoader = new DefaultResourceLoader({
      cwd: blackboard.taskDir,
      agentDir: blackboard.taskDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPromptOverride: () => '你是通用协调器。',
      appendSystemPromptOverride: () => [],
      extensionFactories: [createCompactionDisabledExtension()],
    });
    await resourceLoader.reload();
    const binding = await provider.createHarnessRuntime!({ node: 'coordinator' });
    const { sessionDir, sessionFile } = blackboard.sessionFileFor('coordinator', 1, parentRunId);
    const { session } = await createAgentSession({
      cwd: blackboard.taskDir,
      modelRuntime: binding.modelRuntime,
      ...binding.getModelForTier('cheap'),
      tools: [SUBAGENT_TOOL_NAME],
      customTools: [delegateTool],
      resourceLoader,
      settingsManager,
      sessionManager: SessionManager.open(sessionFile, sessionDir, blackboard.taskDir),
    });
    const trace = attachSessionTraceRecorder(session, {
      blackboard,
      clock,
      node: 'coordinator',
      runId: parentRunId,
      round: 1,
    });
    session.agent.streamFunction = wrapAgentStreamWithBudget(session.agent.streamFunction, {
      ledger,
      clock,
      node: 'coordinator',
      runId: parentRunId,
      round: 1,
    });
    try {
      await session.bindExtensions({});
      await session.prompt('请帮忙查询 beta', { expandPromptTemplates: false });
    } finally {
      trace.unsubscribe();
      session.dispose();
    }

    const traceEntries = blackboard.readTraceEntries();
    const parentTool = traceEntries.find(
      (e) => e.node === 'coordinator' && e.kind === 'tool.end' && e.toolName === SUBAGENT_TOOL_NAME,
    );
    expect(parentTool).toMatchObject({ executed: true, isError: false, toolCallId: 'parent-del-1' });
    const childTool = traceEntries.find(
      (e) => e.node === 'worker-a' && e.kind === 'tool.end' && e.toolName === 'lookup_record',
    );
    expect(childTool).toMatchObject({
      parentRunId,
      parentToolCallId: 'parent-del-1',
      executed: true,
      isError: false,
    });
  });
});
