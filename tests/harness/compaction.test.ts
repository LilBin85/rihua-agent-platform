import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type JsonObject,
  type Model,
  type ToolCall,
} from '@earendil-works/pi-ai';
import {
  DefaultResourceLoader,
  SessionManager,
  createAgentSession,
  defineTool,
  type SessionEntry,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Blackboard } from '../../src/core/blackboard.js';
import type { Budget } from '../../src/core/constants.js';
import {
  checkCompactionBudgetReady,
  createCompactionDisabledExtension,
  createCompactionGuardExtension,
  findToolPairingViolation,
  isLatestUserInputInDiscardZone,
  resolveCompactionSettings,
  type CompactionPreparation,
} from '../../src/core/harness/compaction.js';
import {
  HARNESS_CONTEXT_WINDOW,
  createDeterministicHarnessRuntime,
  type DeterministicStreamRequest,
} from '../../src/core/harness/model-runtime.js';
import { wrapAgentStreamWithBudget } from '../../src/core/harness/request-budget.js';
import { createHarnessSettingsManager } from '../../src/core/harness/structured-turn.js';
import { attachSessionTraceRecorder } from '../../src/core/harness/trace-recorder.js';
import { Ledger } from '../../src/core/ledger.js';
import type { PipelineLayout } from '../../src/core/pipeline.js';
import { CLOCK_BASE, fakeClock } from '../helpers/clock.js';

const TEST_LAYOUT: PipelineLayout = {
  initialState: 'INIT',
  terminalStates: ['DONE', 'FAILED'],
  taskSubdirs: ['sessions'],
  nodeWriteDir: { scout: '.' },
};

const DEFAULT_BUDGET: Budget = {
  tokens: 200_000,
  toolCalls: 20,
  llmCalls: 20,
  wallclockMs: 60_000,
};

function makeAssistantMessage(
  content: AssistantMessage['content'],
  options: {
    stopReason?: AssistantMessage['stopReason'];
    errorMessage?: string;
    inputTokens?: number;
    outputTokens?: number;
    model?: Model<Api>;
  } = {},
): AssistantMessage {
  const input = options.inputTokens ?? 100;
  const output = options.outputTokens ?? 20;
  return {
    role: 'assistant',
    content,
    api: options.model?.api ?? 'openai-completions',
    provider: options.model?.provider ?? 'fake',
    model: options.model?.id ?? 'fake-model',
    usage: {
      input,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: input + output,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: options.stopReason ?? 'stop',
    ...(options.errorMessage !== undefined ? { errorMessage: options.errorMessage } : {}),
    timestamp: CLOCK_BASE,
  };
}

function makeToolCall(id: string, name: string, args: JsonObject): ToolCall {
  return { type: 'toolCall', id, name, arguments: args };
}

function streamFromMessage(
  model: Model<Api>,
  message: AssistantMessage,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const partial: AssistantMessage = { ...message, content: [], stopReason: 'pending' };
  queueMicrotask(() => {
    stream.push({ type: 'start', partial });
    for (const [contentIndex, block] of message.content.entries()) {
      if (block.type === 'toolCall') {
        stream.push({ type: 'toolcall_start', contentIndex, partial: message });
        stream.push({ type: 'toolcall_end', contentIndex, toolCall: block, partial: message });
      } else if (block.type === 'text') {
        stream.push({ type: 'text_start', contentIndex, partial: message });
        stream.push({ type: 'text_end', contentIndex, content: block.text, partial: message });
      }
    }
    const reason =
      message.stopReason === 'error'
        ? 'error'
        : message.stopReason === 'aborted'
          ? 'aborted'
          : message.stopReason === 'toolUse'
            ? 'toolUse'
            : 'stop';
    if (reason === 'error' || reason === 'aborted') {
      stream.push({ type: 'error', reason, error: message });
    } else {
      stream.push({ type: 'done', reason, message });
    }
    stream.end(message);
  });
  return stream;
}

function isSummarizationRequest(req: DeterministicStreamRequest): boolean {
  return req.prompt.system.includes('context summarization assistant');
}

function makeEchoTool() {
  return defineTool({
    name: 'echo_tool',
    label: 'echo_tool',
    description: '回显工具用于测试配对完整性。',
    parameters: Type.Object({ payload: Type.String() }, { additionalProperties: false }),
    annotations: { readOnlyHint: true },
    execute: async (_id, rawArgs) => {
      const args = rawArgs as { payload: string };
      return { content: [{ type: 'text', text: `echo:${args.payload}` }], details: {} };
    },
  });
}

describe('M7-10 Pi 原生 Compaction 门禁套件（R-MEM-07 §17.1）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-10-compaction-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('① 阈值换算准确，且未启用 profile 具备双关守卫（settings 关闭 + 手动 compact 取消零调用）', async () => {
    const resolved = resolveCompactionSettings({
      triggerTokens: 32_000,
      keepRecentTokens: 8_000,
    });
    expect(resolved).toEqual({
      enabled: true,
      reserveTokens: HARNESS_CONTEXT_WINDOW - 32_000,
      keepRecentTokens: 8_000,
    });
    expect(() => resolveCompactionSettings({ triggerTokens: 0, keepRecentTokens: 100 })).toThrow();

    const clock = fakeClock();
    const board = Blackboard.open(rootDir, 'task-disabled', TEST_LAYOUT, clock);
    board.initState('task-disabled');
    const ledger = new Ledger(board, clock, { scout: DEFAULT_BUDGET });

    let summaryCalls = 0;
    const binding = await createDeterministicHarnessRuntime({
      providerId: `disabled-${randomUUID()}`,
      zeroCostModels: true,
      responder: (req) => {
        if (isSummarizationRequest(req)) {
          summaryCalls += 1;
          return '不应产生摘要';
        }
        return streamFromMessage(
          req.model,
          makeAssistantMessage([{ type: 'text', text: 'A'.repeat(45_000) }], {
            inputTokens: 0,
            outputTokens: 0,
            model: req.model,
          }),
        );
      },
    });

    const settingsManager = createHarnessSettingsManager({ enabled: false, maxRetries: 0 });
    const resourceLoader = new DefaultResourceLoader({
      cwd: board.taskDir,
      agentDir: board.taskDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [createCompactionDisabledExtension()],
    });
    await resourceLoader.reload();

    const { sessionDir, sessionFile } = board.sessionFileFor('scout', 1, 'run-disabled');
    const { session } = await createAgentSession({
      cwd: board.taskDir,
      modelRuntime: binding.modelRuntime,
      ...binding.getModelForTier('cheap'),
      noTools: 'all',
      tools: [],
      resourceLoader,
      settingsManager,
      sessionManager: SessionManager.open(sessionFile, sessionDir, board.taskDir),
    });
    session.agent.streamFunction = wrapAgentStreamWithBudget(session.agent.streamFunction, {
      ledger,
      clock,
      node: 'scout',
      runId: 'run-disabled',
      requestedMaxOutputTokens: 2_048,
    });

    try {
      await session.bindExtensions({});
      expect(session.autoCompactionEnabled).toBe(false);
      await session.prompt('轮次一' + 'A'.repeat(45_000), { expandPromptTemplates: false });
      await session.prompt('轮次二' + 'B'.repeat(45_000), { expandPromptTemplates: false });

      await expect(session.compact()).rejects.toThrow(/Compaction cancelled/);
      expect(summaryCalls).toBe(0);
      expect(board.readLedgerLines()).toHaveLength(2);
    } finally {
      session.dispose();
    }
  });

  it('② Threshold 自动触发 + ⑦ 确定性锚点重挂载 + 脱敏 trace + 独立入账', async () => {
    const clock = fakeClock();
    const board = Blackboard.open(rootDir, 'task-threshold', TEST_LAYOUT, clock);
    board.initState('task-threshold');
    const ledger = new Ledger(board, clock, { scout: DEFAULT_BUDGET });

    let capturedAfterCompact: DeterministicStreamRequest | undefined;
    let progressCount = 12;
    let summaryCalls = 0;

    const binding = await createDeterministicHarnessRuntime({
      providerId: `threshold-${randomUUID()}`,
      zeroCostModels: true,
      responder: (req) => {
        if (isSummarizationRequest(req)) {
          summaryCalls += 1;
          return {
            text: 'SECRET_COMPACTION_SUMMARY sk-live-secret999（模型遗漏了全部上下文）',
            usage: { input: 300, output: 40, totalTokens: 340 },
          };
        }
        if (req.callIndex >= 3) {
          capturedAfterCompact = req;
        }
        return streamFromMessage(
          req.model,
          makeAssistantMessage([{ type: 'text', text: 'B'.repeat(1_200) }], {
            inputTokens: 0,
            outputTokens: 0,
          }),
        );
      },
    });

    const compactionSettings = resolveCompactionSettings({
      triggerTokens: 350,
      keepRecentTokens: 80,
    });
    const settingsManager = createHarnessSettingsManager(
      { enabled: false, maxRetries: 0 },
      false,
      compactionSettings,
    );
    const resourceLoader = new DefaultResourceLoader({
      cwd: board.taskDir,
      agentDir: board.taskDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        createCompactionGuardExtension({
          ledger,
          node: 'scout',
          clock,
          preserveLatestUserInput: false,
          buildAnchorBlock: () => `任务锚点：核心目标\n实时已落盘进度：${progressCount} 条`,
        }),
      ],
    });
    await resourceLoader.reload();

    const { sessionDir, sessionFile } = board.sessionFileFor('scout', 1, 'run-threshold');
    const { session } = await createAgentSession({
      cwd: board.taskDir,
      modelRuntime: binding.modelRuntime,
      ...binding.getModelForTier('cheap'),
      noTools: 'all',
      tools: [],
      resourceLoader,
      settingsManager,
      sessionManager: SessionManager.open(sessionFile, sessionDir, board.taskDir),
    });
    const trace = attachSessionTraceRecorder(session, {
      blackboard: board,
      clock,
      node: 'scout',
      runId: 'run-threshold',
    });
    session.agent.streamFunction = wrapAgentStreamWithBudget(session.agent.streamFunction, {
      ledger,
      clock,
      node: 'scout',
      runId: 'run-threshold',
      requestedMaxOutputTokens: 2_048,
    });

    try {
      await session.bindExtensions({});
      await session.prompt('第一轮长请求：' + 'X'.repeat(800), { expandPromptTemplates: false });
      progressCount = 27;
      await session.prompt('第二轮继续追问', { expandPromptTemplates: false });

      expect(summaryCalls).toBeGreaterThanOrEqual(1);
      expect(capturedAfterCompact).toBeDefined();
      const firstInjectedUserText = JSON.stringify(capturedAfterCompact!.prompt.messages[0]);
      expect(firstInjectedUserText).toContain('[确定性上下文锚点]');
      expect(firstInjectedUserText).toContain('任务锚点：核心目标');
      expect(firstInjectedUserText).toContain('实时已落盘进度：27 条');

      const ledgerLines = board.readLedgerLines();
      expect(ledgerLines.length).toBe(2 + summaryCalls);
      expect(new Set(ledgerLines.map((line) => line.attemptId)).size).toBe(ledgerLines.length);

      const traceEntries = board.readTraceEntries();
      const compactionEnd = traceEntries.find(
        (entry) => entry.kind === 'compaction.end' && entry.source === 'pi_native',
      );
      expect(compactionEnd).toMatchObject({ reason: 'threshold', isError: false });
      const rawTrace = fs.readFileSync(board.tracePath, 'utf8');
      expect(rawTrace).not.toContain('SECRET_COMPACTION_SUMMARY');
      expect(rawTrace).not.toContain('sk-live-secret999');
    } finally {
      trace.unsubscribe();
      session.dispose();
    }
  });

  it('③ Overflow 触发与自动重试恢复 + ④ 手动 session.compact() 独立计量', async () => {
    const clock = fakeClock();
    const board = Blackboard.open(rootDir, 'task-overflow-manual', TEST_LAYOUT, clock);
    board.initState('task-overflow-manual');
    const ledger = new Ledger(board, clock, { scout: DEFAULT_BUDGET });

    let turn2Attempts = 0;
    const summaryReasons: string[] = [];

    const binding = await createDeterministicHarnessRuntime({
      providerId: `overflow-${randomUUID()}`,
      zeroCostModels: true,
      responder: (req) => {
        if (isSummarizationRequest(req)) {
          summaryReasons.push('summary');
          return { text: '压缩摘要', usage: { input: 200, output: 30, totalTokens: 230 } };
        }
        if (req.callIndex === 1) {
          return streamFromMessage(
            req.model,
            makeAssistantMessage([{ type: 'text', text: '第1轮结果：' + 'Y'.repeat(1_000) }], {
              inputTokens: 100,
              outputTokens: 250,
              model: req.model,
            }),
          );
        }
        const userText = JSON.stringify(req.prompt.messages);
        if (userText.includes('触发溢出') && turn2Attempts === 0) {
          turn2Attempts += 1;
          return streamFromMessage(
            req.model,
            makeAssistantMessage([], {
              stopReason: 'error',
              errorMessage: 'context_length_exceeded: maximum context length exceeded',
              inputTokens: 0,
              outputTokens: 0,
              model: req.model,
            }),
          );
        }
        return streamFromMessage(
          req.model,
          makeAssistantMessage([{ type: 'text', text: '溢出恢复成功' }], {
            inputTokens: 80,
            outputTokens: 20,
            model: req.model,
          }),
        );
      },
    });

    const compactionSettings = resolveCompactionSettings({
      triggerTokens: 900_000,
      keepRecentTokens: 40,
    });
    const settingsManager = createHarnessSettingsManager(
      { enabled: false, maxRetries: 0 },
      false,
      compactionSettings,
    );
    const resourceLoader = new DefaultResourceLoader({
      cwd: board.taskDir,
      agentDir: board.taskDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        createCompactionGuardExtension({ ledger, node: 'scout', clock }),
      ],
    });
    await resourceLoader.reload();

    const { sessionDir, sessionFile } = board.sessionFileFor('scout', 1, 'run-overflow');
    const { session } = await createAgentSession({
      cwd: board.taskDir,
      modelRuntime: binding.modelRuntime,
      ...binding.getModelForTier('cheap'),
      noTools: 'all',
      tools: [],
      resourceLoader,
      settingsManager,
      sessionManager: SessionManager.open(sessionFile, sessionDir, board.taskDir),
    });
    const trace = attachSessionTraceRecorder(session, {
      blackboard: board,
      clock,
      node: 'scout',
      runId: 'run-overflow',
    });
    session.agent.streamFunction = wrapAgentStreamWithBudget(session.agent.streamFunction, {
      ledger,
      clock,
      node: 'scout',
      runId: 'run-overflow',
      requestedMaxOutputTokens: 2_048,
    });

    try {
      await session.bindExtensions({});
      await session.prompt('先建立可压缩上下文：' + 'Z'.repeat(800), { expandPromptTemplates: false });
      await session.prompt('触发溢出请求', { expandPromptTemplates: false });

      expect(turn2Attempts).toBe(1);
      expect(summaryReasons).toHaveLength(1);
      expect(
        board
          .readTraceEntries()
          .some((e) => e.kind === 'compaction.end' && e.source === 'pi_native' && e.reason === 'overflow'),
      ).toBe(true);

      // 再新增一轮并执行手动 /compact
      await session.prompt('手动压缩前新回合：' + 'M'.repeat(800), { expandPromptTemplates: false });
      const manualResult = await session.compact('聚焦关键进展');
      expect(manualResult.summary).toContain('压缩摘要');
      expect(summaryReasons).toHaveLength(2);
      expect(
        board
          .readTraceEntries()
          .some((e) => e.kind === 'compaction.end' && e.source === 'pi_native' && e.reason === 'manual'),
      ).toBe(true);

      const ledgerLines = board.readLedgerLines();
      // round1 ok + round2 overflow error + overflow summary + round2 retry ok + round3 ok + manual summary = 6
      expect(ledgerLines).toHaveLength(6);
      expect(ledgerLines.filter((line) => line.status === 'failed')).toHaveLength(1);
      expect(new Set(ledgerLines.map((line) => line.attemptId)).size).toBe(6);
    } finally {
      trace.unsubscribe();
      session.dispose();
    }
  });

  it('⑤ Split-turn 多段摘要请求与摘要 Retry 各自独立写 requests.jsonl 与 ledger.jsonl', async () => {
    const clock = fakeClock();
    const board = Blackboard.open(rootDir, 'task-split-retry', TEST_LAYOUT, clock);
    board.initState('task-split-retry');
    const ledger = new Ledger(board, clock, { scout: DEFAULT_BUDGET });

    let summaryAttempt = 0;
    let agentStep = 0;
    const echoTool = makeEchoTool();

    const binding = await createDeterministicHarnessRuntime({
      providerId: `split-retry-${randomUUID()}`,
      zeroCostModels: true,
      responder: (req) => {
        if (isSummarizationRequest(req)) {
          summaryAttempt += 1;
          if (summaryAttempt === 1) {
            return new Error('503 temporary summarization outage');
          }
          return {
            text: `摘要片段-${summaryAttempt}`,
            usage: { input: 150, output: 20, totalTokens: 170 },
          };
        }
        agentStep += 1;
        if (agentStep === 1) {
          return streamFromMessage(
            req.model,
            makeAssistantMessage([{ type: 'text', text: '第一轮历史长回复：' + 'H'.repeat(800) }], {
              inputTokens: 100,
              outputTokens: 200,
            }),
          );
        }
        if (agentStep === 2) {
          return streamFromMessage(
            req.model,
            makeAssistantMessage(
              [makeToolCall('tc-1', 'echo_tool', { payload: 'P'.repeat(600) })],
              { stopReason: 'toolUse', inputTokens: 100, outputTokens: 30 },
            ),
          );
        }
        if (agentStep === 3) {
          return streamFromMessage(
            req.model,
            makeAssistantMessage(
              [makeToolCall('tc-2', 'echo_tool', { payload: 'Q'.repeat(600) })],
              { stopReason: 'toolUse', inputTokens: 100, outputTokens: 30 },
            ),
          );
        }
        return streamFromMessage(
          req.model,
          makeAssistantMessage([{ type: 'text', text: '工具链收尾完成' }], {
            inputTokens: 100,
            outputTokens: 20,
          }),
        );
      },
    });

    const compactionSettings = resolveCompactionSettings({
      triggerTokens: 900_000,
      keepRecentTokens: 180,
    });
    const settingsManager = createHarnessSettingsManager(
      { enabled: true, maxRetries: 1, baseDelayMs: 0, provider: { maxRetries: 0 } },
      false,
      compactionSettings,
    );
    const resourceLoader = new DefaultResourceLoader({
      cwd: board.taskDir,
      agentDir: board.taskDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        createCompactionGuardExtension({ ledger, node: 'scout', clock }),
      ],
    });
    await resourceLoader.reload();

    const { sessionDir, sessionFile } = board.sessionFileFor('scout', 1, 'run-split');
    const { session } = await createAgentSession({
      cwd: board.taskDir,
      modelRuntime: binding.modelRuntime,
      ...binding.getModelForTier('cheap'),
      tools: ['echo_tool'],
      customTools: [echoTool],
      resourceLoader,
      settingsManager,
      sessionManager: SessionManager.open(sessionFile, sessionDir, board.taskDir),
    });
    const trace = attachSessionTraceRecorder(session, {
      blackboard: board,
      clock,
      node: 'scout',
      runId: 'run-split',
    });
    session.agent.streamFunction = wrapAgentStreamWithBudget(session.agent.streamFunction, {
      ledger,
      clock,
      node: 'scout',
      runId: 'run-split',
      requestedMaxOutputTokens: 2_048,
    });

    try {
      await session.bindExtensions({});
      await session.prompt('第一轮历史：' + 'A'.repeat(400), { expandPromptTemplates: false });
      await session.prompt('第二轮多工具长调用：' + 'B'.repeat(400), { expandPromptTemplates: false });

      const result = await session.compact();
      expect(result.summary).toContain('Turn Context (split turn)');
      // 历史摘要 1 次失败 + 1 次重试成功 + turnPrefix 摘要 1 次成功 = 3 次摘要请求
      expect(summaryAttempt).toBe(3);

      const traceEntries = board.readTraceEntries();
      const summaryRetries = traceEntries.filter(
        (entry) => entry.kind === 'request.retry' && entry.source === 'summarization',
      );
      expect(summaryRetries).toHaveLength(1);

      const llmLedger = board.readLedgerLines().filter((line) => line.type === 'llm');
      // 4 次主对话 + 3 次摘要请求 = 7 条独立 LLM 账本行
      expect(llmLedger).toHaveLength(7);
      expect(llmLedger.filter((line) => line.status === 'failed')).toHaveLength(1);
      expect(new Set(llmLedger.map((line) => line.attemptId)).size).toBe(7);

      const journal = board.readRequestJournalEntries();
      const llmAttemptIds = new Set(
        journal
          .filter((entry) => entry.state === 'reserved' && entry.kind !== 'tool')
          .map((entry) => entry.attemptId),
      );
      const settledCount = journal.filter(
        (entry) => entry.state === 'settled' && llmAttemptIds.has(entry.attemptId),
      ).length;
      expect(settledCount).toBe(7);
    } finally {
      trace.unsubscribe();
      session.dispose();
    }
  });

  it('⑥ 预算不足（前置拦截 & wrapper 二道拦截）均零底层摘要调用、零伪造账本', async () => {
    // 场景 A：前置 llmCalls 用尽 → session_before_compact 取消
    const clockA = fakeClock();
    const boardA = Blackboard.open(rootDir, 'task-budget-pre', TEST_LAYOUT, clockA);
    boardA.initState('task-budget-pre');
    const ledgerA = new Ledger(boardA, clockA, {
      scout: { ...DEFAULT_BUDGET, llmCalls: 2 },
    });

    let summaryCallsA = 0;
    const cancelReasonsA: string[] = [];
    const bindingA = await createDeterministicHarnessRuntime({
      providerId: `budget-pre-${randomUUID()}`,
      zeroCostModels: true,
      responder: (req) => {
        if (isSummarizationRequest(req)) {
          summaryCallsA += 1;
          return '不应发出';
        }
        return streamFromMessage(
          req.model,
          makeAssistantMessage([{ type: 'text', text: 'R'.repeat(800) }], {
            inputTokens: 0,
            outputTokens: 0,
          }),
        );
      },
    });

    const settingsA = createHarnessSettingsManager(
      { enabled: false, maxRetries: 0 },
      false,
      resolveCompactionSettings({ triggerTokens: 900_000, keepRecentTokens: 40 }),
    );
    const loaderA = new DefaultResourceLoader({
      cwd: boardA.taskDir,
      agentDir: boardA.taskDir,
      settingsManager: settingsA,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        createCompactionGuardExtension({
          ledger: ledgerA,
          node: 'scout',
          clock: clockA,
          onCancelled: (info) => cancelReasonsA.push(info.reason),
        }),
      ],
    });
    await loaderA.reload();
    const sessionPathsA = boardA.sessionFileFor('scout', 1, 'run-a');
    const { session: sessionA } = await createAgentSession({
      cwd: boardA.taskDir,
      modelRuntime: bindingA.modelRuntime,
      ...bindingA.getModelForTier('cheap'),
      noTools: 'all',
      tools: [],
      resourceLoader: loaderA,
      settingsManager: settingsA,
      sessionManager: SessionManager.open(sessionPathsA.sessionFile, sessionPathsA.sessionDir, boardA.taskDir),
    });
    sessionA.agent.streamFunction = wrapAgentStreamWithBudget(sessionA.agent.streamFunction, {
      ledger: ledgerA,
      clock: clockA,
      node: 'scout',
      runId: 'run-a',
      requestedMaxOutputTokens: 2_048,
    });
    try {
      await sessionA.bindExtensions({});
      await sessionA.prompt('Q1 ' + 'A'.repeat(400), { expandPromptTemplates: false });
      await sessionA.prompt('Q2 ' + 'B'.repeat(400), { expandPromptTemplates: false });
      await expect(sessionA.compact()).rejects.toThrow(/Compaction cancelled/);
      expect(cancelReasonsA).toEqual(['budget_exhausted']);
      expect(summaryCallsA).toBe(0);
      expect(boardA.readLedgerLines()).toHaveLength(2);
    } finally {
      sessionA.dispose();
    }

    // 场景 B：wrapAgentStreamWithBudget 二道防线拦截（跳过前置直接试算拦截，验证零调用与 request.blocked）
    const clockB = fakeClock();
    const boardB = Blackboard.open(rootDir, 'task-budget-wrap', TEST_LAYOUT, clockB);
    boardB.initState('task-budget-wrap');
    const ledgerB = new Ledger(boardB, clockB, {
      scout: { ...DEFAULT_BUDGET, tokens: 3_000, llmCalls: 10 },
    });
    let summaryCallsB = 0;
    const bindingB = await createDeterministicHarnessRuntime({
      providerId: `budget-wrap-${randomUUID()}`,
      zeroCostModels: true,
      responder: (req) => {
        if (isSummarizationRequest(req)) {
          summaryCallsB += 1;
          return '不应调到底层';
        }
        return streamFromMessage(
          req.model,
          makeAssistantMessage([{ type: 'text', text: 'S'.repeat(1_400) }], {
            inputTokens: 1_200,
            outputTokens: 200,
          }),
        );
      },
    });
    const settingsB = createHarnessSettingsManager(
      { enabled: false, maxRetries: 0 },
      false,
      resolveCompactionSettings({ triggerTokens: 900_000, keepRecentTokens: 40 }),
    );
    const loaderB = new DefaultResourceLoader({
      cwd: boardB.taskDir,
      agentDir: boardB.taskDir,
      settingsManager: settingsB,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [],
    });
    await loaderB.reload();
    const sessionPathsB = boardB.sessionFileFor('scout', 1, 'run-b');
    const { session: sessionB } = await createAgentSession({
      cwd: boardB.taskDir,
      modelRuntime: bindingB.modelRuntime,
      ...bindingB.getModelForTier('cheap'),
      noTools: 'all',
      tools: [],
      resourceLoader: loaderB,
      settingsManager: settingsB,
      sessionManager: SessionManager.open(sessionPathsB.sessionFile, sessionPathsB.sessionDir, boardB.taskDir),
    });
    const traceB = attachSessionTraceRecorder(sessionB, {
      blackboard: boardB,
      clock: clockB,
      node: 'scout',
      runId: 'run-b',
    });
    sessionB.agent.streamFunction = wrapAgentStreamWithBudget(sessionB.agent.streamFunction, {
      ledger: ledgerB,
      clock: clockB,
      node: 'scout',
      runId: 'run-b',
      requestedMaxOutputTokens: 1_500,
    });
    try {
      await sessionB.bindExtensions({});
      // 消耗 1400 tokens，剩 1600 tokens；compact 时加上 SUMMARIZATION_SYSTEM_PROMPT 会超过可用预算
      await sessionB.prompt('Q1 ' + 'C'.repeat(400), { expandPromptTemplates: false });
      await sessionB.prompt('Q2', { expandPromptTemplates: false }).catch(() => undefined);
      // 直接触发 compact 验证 request-budget 拦截
      await expect(sessionB.compact()).rejects.toThrow(/out of budget/);
      expect(summaryCallsB).toBe(0);
      expect(boardB.readTraceEntries().some((e) => e.kind === 'request.blocked')).toBe(true);
    } finally {
      traceB.unsubscribe();
      sessionB.dispose();
    }
  });

  it('⑦ 简短单轮会话保护当前用户输入不进丢弃区，多轮溢出在 context 中确定性重挂载最新输入', async () => {
    const clock = fakeClock();
    const board = Blackboard.open(rootDir, 'task-user-input', TEST_LAYOUT, clock);
    board.initState('task-user-input');
    const ledger = new Ledger(board, clock, { scout: DEFAULT_BUDGET });

    const cancelReasons: string[] = [];
    let summaryCalls = 0;
    let latestRequestSeen: DeterministicStreamRequest | undefined;

    const binding = await createDeterministicHarnessRuntime({
      providerId: `user-keep-${randomUUID()}`,
      zeroCostModels: true,
      responder: (req) => {
        if (isSummarizationRequest(req)) {
          summaryCalls += 1;
          return { text: '模型总结：省略原问题', usage: { input: 200, output: 20, totalTokens: 220 } };
        }
        latestRequestSeen = req;
        return streamFromMessage(
          req.model,
          makeAssistantMessage([{ type: 'text', text: '答复内容：' + 'R'.repeat(600) }], {
            inputTokens: 80,
            outputTokens: 100,
          }),
        );
      },
    });

    const settingsManager = createHarnessSettingsManager(
      { enabled: false, maxRetries: 0 },
      false,
      resolveCompactionSettings({ triggerTokens: 900_000, keepRecentTokens: 40 }),
    );
    const resourceLoader = new DefaultResourceLoader({
      cwd: board.taskDir,
      agentDir: board.taskDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        createCompactionGuardExtension({
          ledger,
          node: 'scout',
          clock,
          preserveLatestUserInput: true,
          onCancelled: (info) => cancelReasons.push(info.reason),
        }),
      ],
    });
    await resourceLoader.reload();

    const { sessionDir, sessionFile } = board.sessionFileFor('scout', 1, 'run-user');
    const { session } = await createAgentSession({
      cwd: board.taskDir,
      modelRuntime: binding.modelRuntime,
      ...binding.getModelForTier('cheap'),
      noTools: 'all',
      tools: [],
      resourceLoader,
      settingsManager,
      sessionManager: SessionManager.open(sessionFile, sessionDir, board.taskDir),
    });
    session.agent.streamFunction = wrapAgentStreamWithBudget(session.agent.streamFunction, {
      ledger,
      clock,
      node: 'scout',
      runId: 'run-user',
      requestedMaxOutputTokens: 2_048,
    });

    try {
      await session.bindExtensions({});
      // 1. 单轮简短会话：唯一用户输入落入丢弃区 → 确定性取消
      await session.prompt('单轮关键提问：保留不要丢', { expandPromptTemplates: false });
      await expect(session.compact()).rejects.toThrow(/Compaction cancelled/);
      expect(cancelReasons).toEqual(['latest_user_input']);
      expect(summaryCalls).toBe(0);

      // 2. 多轮对话且第 2 轮已获长回复：允许压缩旧历史（历史+turnPrefix共2次请求），同时在下一轮发给模型的 context 中确定性保留第 2 轮最新输入
      await session.prompt('第二轮关键追问：绝对不要被压没', { expandPromptTemplates: false });
      const compacted = await session.compact();
      expect(compacted.summary).toContain('模型总结');
      expect(summaryCalls).toBe(2);

      await session.prompt('第三轮后续追问', { expandPromptTemplates: false });
      expect(latestRequestSeen).toBeDefined();
      const firstAfterCompact = JSON.stringify(latestRequestSeen!.prompt.messages[0]);
      expect(firstAfterCompact).toContain('当前轮用户输入（确定性保留）：第二轮关键追问：绝对不要被压没');
    } finally {
      session.dispose();
    }
  });

  it('⑧ toolCall/toolResult 配对完整性：未闭合或跨切割边界配对被拦截，完整多工具压缩保持配对完整', async () => {
    // 1. 纯函数判定测试
    const ts = new Date(CLOCK_BASE).toISOString();
    const userEntry: SessionEntry = {
      type: 'message',
      id: 'e-u1',
      parentId: null,
      timestamp: ts,
      message: { role: 'user', content: '执行工具', timestamp: CLOCK_BASE },
    };
    const callEntry: SessionEntry = {
      type: 'message',
      id: 'e-a1',
      parentId: 'e-u1',
      timestamp: ts,
      message: makeAssistantMessage([makeToolCall('c-1', 'echo_tool', { payload: 'x' })], {
        stopReason: 'toolUse',
      }),
    };
    const resultEntry: SessionEntry = {
      type: 'message',
      id: 'e-t1',
      parentId: 'e-a1',
      timestamp: ts,
      message: {
        role: 'toolResult',
        toolCallId: 'c-1',
        toolName: 'echo_tool',
        content: [{ type: 'text', text: 'ok' }],
        isError: false,
        timestamp: CLOCK_BASE,
      },
    };
    const basePrep = (firstKeptEntryId: string): CompactionPreparation => ({
      firstKeptEntryId,
      messagesToSummarize: [],
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 500,
      fileOps: { read: new Set(), written: new Set(), edited: new Set() },
      settings: { enabled: true, reserveTokens: 100, keepRecentTokens: 100 },
    });

    // 未完成 toolCall（缺少 toolResult）→ 拒绝
    expect(findToolPairingViolation(basePrep('e-a1'), [userEntry, callEntry])).toContain('未完成');
    // 切割线拆散 toolCall 与 toolResult → 拒绝
    expect(
      findToolPairingViolation(basePrep('e-t1'), [userEntry, callEntry, resultEntry]),
    ).toContain('拆散');
    // 孤立 toolResult → 拒绝
    expect(findToolPairingViolation(basePrep('e-t1'), [userEntry, resultEntry])).toContain('孤立');
    // 完整配对且保留在一起 → 通过
    expect(
      findToolPairingViolation(basePrep('e-a1'), [userEntry, callEntry, resultEntry]),
    ).toBeUndefined();
    // 辅助验证：最新用户输入判定
    expect(
      isLatestUserInputInDiscardZone(basePrep('e-a1'), [userEntry, callEntry, resultEntry]),
    ).toBe(true);

    // 2. 端到端验证：历史工具会话 + 预置未闭合 toolCall 的 SessionManager 触发拦截
    const clock = fakeClock();
    const board = Blackboard.open(rootDir, 'task-pairing-e2e', TEST_LAYOUT, clock);
    board.initState('task-pairing-e2e');
    const ledger = new Ledger(board, clock, { scout: DEFAULT_BUDGET });
    const cancelReasons: string[] = [];
    let summaryCalls = 0;

    const binding = await createDeterministicHarnessRuntime({
      providerId: `pairing-${randomUUID()}`,
      zeroCostModels: true,
      responder: (req) => {
        if (isSummarizationRequest(req)) {
          summaryCalls += 1;
          return '不应摘要';
        }
        return 'ok';
      },
    });
    const settingsManager = createHarnessSettingsManager(
      { enabled: false, maxRetries: 0 },
      false,
      resolveCompactionSettings({ triggerTokens: 900_000, keepRecentTokens: 40 }),
    );
    const resourceLoader = new DefaultResourceLoader({
      cwd: board.taskDir,
      agentDir: board.taskDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        createCompactionGuardExtension({
          ledger,
          node: 'scout',
          clock,
          onCancelled: (info) => cancelReasons.push(info.reason),
        }),
      ],
    });
    await resourceLoader.reload();

    const { sessionDir, sessionFile } = board.sessionFileFor('scout', 1, 'run-pairing');
    const sessionManager = SessionManager.open(sessionFile, sessionDir, board.taskDir);
    sessionManager.appendMessage({ role: 'user', content: '历史轮输入 ' + 'H'.repeat(500), timestamp: CLOCK_BASE });
    sessionManager.appendMessage(
      makeAssistantMessage([{ type: 'text', text: '历史轮回复 ' + 'A'.repeat(500) }], {
        stopReason: 'stop',
      }),
    );
    sessionManager.appendMessage({ role: 'user', content: '大输入 ' + 'K'.repeat(500), timestamp: CLOCK_BASE });
    sessionManager.appendMessage(
      makeAssistantMessage([makeToolCall('dangling-1', 'echo_tool', { payload: 'x' })], {
        stopReason: 'toolUse',
      }),
    );

    const { session } = await createAgentSession({
      cwd: board.taskDir,
      modelRuntime: binding.modelRuntime,
      ...binding.getModelForTier('cheap'),
      tools: ['echo_tool'],
      customTools: [makeEchoTool()],
      resourceLoader,
      settingsManager,
      sessionManager,
    });
    try {
      await session.bindExtensions({});
      await expect(session.compact()).rejects.toThrow(/Compaction cancelled/);
      expect(cancelReasons).toEqual(['tool_pairing']);
      expect(summaryCalls).toBe(0);
    } finally {
      session.dispose();
    }

    // 3. Budget readiness helper 校验：overrun 阻断
    const okCheck = checkCompactionBudgetReady({
      ledger,
      node: 'scout',
      clock,
      preparation: basePrep('e-a1'),
    });
    expect(okCheck.ok).toBe(true);
  });
});
