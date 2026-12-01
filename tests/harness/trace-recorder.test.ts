import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentSessionEvent, AgentSessionEventListener } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Blackboard, type Clock } from '../../src/core/blackboard.js';
import {
  attachSessionTraceRecorder,
  measureMessageSummary,
  measureResultBytes,
  sanitizeTraceReason,
  summarizeToolArgs,
} from '../../src/core/harness/trace-recorder.js';
import type { PipelineLayout } from '../../src/core/pipeline.js';

const TEST_LAYOUT: PipelineLayout = {
  initialState: 'INIT',
  terminalStates: ['DONE', 'FAILED'],
  taskSubdirs: [],
  nodeWriteDir: { plan: '.' },
};

function createStepClock(start = 1_700_000_000_000): Clock & { advance(ms: number): void } {
  let current = start;
  return {
    now: () => current,
    sleep: async () => {},
    advance(ms: number) {
      current += ms;
    },
  };
}

function createFakeSession() {
  const listeners = new Set<AgentSessionEventListener>();
  return {
    model: { id: 'glm-5.3-flash' } as never,
    thinkingLevel: 'low' as const,
    subscribe(listener: AgentSessionEventListener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(event: AgentSessionEvent) {
      for (const listener of listeners) listener(event);
    },
  };
}

describe('M7-6 Pi Trace Recorder 与 Allowlist 契约测试', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-6-trace-recorder-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('summarizeToolArgs / measureResultBytes / sanitizeTraceReason 严格脱敏且仅输出受控元数据', () => {
    const argsA = { b: 'secret-value-13812345678', a: 'sk-abc123456' };
    const argsB = { a: 'sk-abc123456', b: 'secret-value-13812345678' };
    const summaryA = summarizeToolArgs(argsA);
    const summaryB = summarizeToolArgs(argsB);
    expect(summaryA.argKeys).toEqual(['a', 'b']);
    expect(summaryA.argsSha256).toHaveLength(64);
    expect(summaryA.argsSha256).toBe(summaryB.argsSha256);
    expect(summaryA.argsBytes).toBeGreaterThan(0);
    expect(JSON.stringify(summaryA)).not.toContain('secret-value');
    expect(JSON.stringify(summaryA)).not.toContain('sk-abc123456');

    const resultBytes = measureResultBytes({
      content: [{ type: 'text', text: '敏感结果正文不应落盘' }],
      details: { raw: 'hidden' },
    });
    expect(resultBytes).toBe(Buffer.byteLength('敏感结果正文不应落盘', 'utf8'));

    const cleaned = sanitizeTraceReason(
      '请求 https://api.example.com/v1 失败 Bearer tok_999 sk-secret123 联系 13812345678 test@example.com 11010519491231002X',
    );
    expect(cleaned).not.toMatch(/https?:\/\/|tok_999|sk-secret123|13812345678|test@example\.com|11010519491231002X/);
    expect(cleaned).toContain('[REDACTED]');

    const msgSummary = measureMessageSummary({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '内部推理正文绝不落盘' },
        { type: 'text', text: '模型回复正文绝不落盘' },
        { type: 'toolCall', id: 'tc-1', name: 'lookup', arguments: { secret: '123' } },
      ],
      api: 'openai-completions',
      provider: 'zhipu',
      model: 'glm-5.3-flash',
      usage: {
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'toolUse',
      timestamp: 1_000,
    });
    expect(msgSummary).toEqual({
      role: 'assistant',
      byteLength:
        Buffer.byteLength('内部推理正文绝不落盘', 'utf8') +
        Buffer.byteLength('模型回复正文绝不落盘', 'utf8') +
        Buffer.byteLength(
          JSON.stringify({ type: 'toolCall', id: 'tc-1', name: 'lookup', arguments: { secret: '123' } }),
          'utf8',
        ),
      toolCallCount: 1,
      hasThinking: true,
      modelId: 'glm-5.3-flash',
      stopReason: 'toolUse',
    });
    expect(JSON.stringify(msgSummary)).not.toContain('绝不落盘');
  });

  it('覆盖 7 域映射、parentToolCallId 透传、blockedCallIds 防双写、Schema 拦截兜底与零原文泄露', () => {
    const clock = createStepClock();
    const blackboard = Blackboard.open(rootDir, 'task-trace-all', TEST_LAYOUT, clock);
    const session = createFakeSession();
    let reqId = 'run-1-turn-1';

    const recorder = attachSessionTraceRecorder(session, {
      blackboard,
      clock,
      node: 'plan',
      runId: 'run-1',
      round: 2,
      getRequestId: () => reqId,
    });

    session.emit({ type: 'agent_start' });
    session.emit({ type: 'turn_start' });
    // 流式噪音事件应被忽略
    session.emit({
      type: 'message_start',
      message: { role: 'user', content: 'SECRET_PROMPT_BODY', timestamp: clock.now() },
    });
    session.emit({
      type: 'message_end',
      message: { role: 'user', content: 'SECRET_PROMPT_BODY', timestamp: clock.now() },
    });

    // 1. 普通工具 + 嵌套子工具（parentToolCallId）
    session.emit({
      type: 'tool_execution_start',
      toolCallId: 'parent-1',
      toolName: 'batch_runner',
      args: { script: 'SECRET_CODE_VALUE' },
    });
    session.emit({
      type: 'tool_execution_start',
      toolCallId: 'parent-1/1',
      parentToolCallId: 'parent-1',
      toolName: 'child_lookup',
      args: { token: 'sk-live-secret' },
    });
    session.emit({
      type: 'tool_execution_end',
      toolCallId: 'parent-1/1',
      parentToolCallId: 'parent-1',
      toolName: 'child_lookup',
      result: { content: [{ type: 'text', text: 'SECRET_CHILD_RESULT' }], details: {} },
      isError: false,
      durationMs: 35,
    });
    session.emit({
      type: 'tool_execution_end',
      toolCallId: 'parent-1',
      toolName: 'batch_runner',
      result: { content: [{ type: 'text', text: 'SECRET_PARENT_RESULT' }], details: {} },
      isError: false,
      durationMs: 80,
    });

    // 2. 业务侧显式 policy.blocked 防双写（自动补齐 parentToolCallId，且 tool_execution_end 不重复兜底）
    session.emit({
      type: 'tool_execution_start',
      toolCallId: 'parent-1/2',
      parentToolCallId: 'parent-1',
      toolName: 'blocked_tool',
      args: { badKey: 'SECRET_BAD_ARG' },
    });
    recorder.recordPolicyBlocked({
      target: 'tool',
      toolName: 'blocked_tool',
      toolCallId: 'parent-1/2',
      code: 'custom_denied',
      reason: '策略拒绝 sk-secret999',
    });
    // 重复调用同一 toolCallId 必须被去重
    recorder.recordPolicyBlocked({
      target: 'tool',
      toolName: 'blocked_tool',
      toolCallId: 'parent-1/2',
      code: 'custom_denied',
      reason: '重复拒绝',
    });
    session.emit({
      type: 'tool_execution_end',
      toolCallId: 'parent-1/2',
      parentToolCallId: 'parent-1',
      toolName: 'blocked_tool',
      result: { content: [{ type: 'text', text: 'blocked' }], details: {} },
      isError: true,
    });

    // 3. Schema 校验失败/未注册工具（durationMs 缺失且未调用 recordPolicyBlocked -> 自动补写兜底 policy.blocked）
    session.emit({
      type: 'tool_execution_start',
      toolCallId: 'schema-fail-1',
      toolName: 'unknown_tool',
      args: { raw: 'SECRET_SCHEMA_ARG' },
    });
    session.emit({
      type: 'tool_execution_end',
      toolCallId: 'schema-fail-1',
      toolName: 'unknown_tool',
      result: { content: [{ type: 'text', text: 'invalid' }], details: {} },
      isError: true,
    });

    clock.advance(120);
    const assistantMsg = {
      role: 'assistant' as const,
      content: [
        { type: 'thinking' as const, thinking: 'SECRET_THINKING_TEXT' },
        { type: 'text' as const, text: 'SECRET_ASSISTANT_TEXT' },
      ],
      api: 'openai-completions' as const,
      provider: 'zhipu',
      model: 'glm-5.3-flash',
      usage: {
        input: 100,
        output: 50,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 150,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'stop' as const,
      timestamp: clock.now(),
    };
    session.emit({ type: 'message_end', message: assistantMsg });
    session.emit({ type: 'turn_end', message: assistantMsg, toolResults: [] });

    // 4. Retry 与 Native + Deterministic Compaction
    session.emit({
      type: 'auto_retry_start',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 2_000,
      errorMessage: '503 https://secret.host/v4 Bearer abc123',
    });
    session.emit({
      type: 'summarization_retry_scheduled',
      attempt: 1,
      maxAttempts: 2,
      delayMs: 1_000,
      errorMessage: 'timeout 13900001111',
    });
    session.emit({ type: 'compaction_start', reason: 'threshold' });
    session.emit({
      type: 'compaction_end',
      reason: 'threshold',
      result: {
        summary: 'SECRET_COMPACTION_SUMMARY',
        firstKeptEntryId: 'e-1',
        tokensBefore: 40_000,
        estimatedTokensAfter: 12_000,
      },
      aborted: false,
      willRetry: false,
    });
    recorder.recordDeterministicCompaction({
      tokensBefore: 35_000,
      tokensAfter: 8_000,
      compactedCount: 4,
    });

    reqId = 'run-1-turn-2';
    clock.advance(30);
    session.emit({ type: 'agent_end', messages: [assistantMsg], willRetry: false });
    recorder.unsubscribe();

    const entries = blackboard.readTraceEntries();
    const rawFile = fs.readFileSync(blackboard.tracePath, 'utf8');

    // Allowlist 硬性断言：零原文、零思考、零密钥、零 PII、零实付费用键
    expect(rawFile).not.toMatch(
      /SECRET_PROMPT_BODY|SECRET_CODE_VALUE|SECRET_CHILD_RESULT|SECRET_PARENT_RESULT|SECRET_BAD_ARG|SECRET_SCHEMA_ARG|SECRET_THINKING_TEXT|SECRET_ASSISTANT_TEXT|SECRET_COMPACTION_SUMMARY|sk-live-secret|sk-secret999|secret\.host|abc123|13900001111/,
    );
    expect(rawFile).not.toContain('"costCNY"');

    // 关键语义验证
    expect(entries.find((e) => e.kind === 'turn.start')).toMatchObject({
      turnIndex: 1,
      requestId: 'run-1-turn-1',
      round: 2,
    });
    expect(entries.find((e) => e.kind === 'turn.end')).toMatchObject({
      turnIndex: 1,
      durationMs: 120,
      isError: false,
    });
    expect(entries.find((e) => e.kind === 'agent.end')).toMatchObject({
      durationMs: 150,
      outcome: 'ok',
      willRetry: false,
    });

    const childStart = entries.find((e) => e.kind === 'tool.start' && e.toolCallId === 'parent-1/1');
    expect(childStart).toMatchObject({ parentToolCallId: 'parent-1', argKeys: ['token'] });

    const policyBlocks = entries.filter((e) => e.kind === 'policy.blocked');
    expect(policyBlocks).toHaveLength(2);
    expect(policyBlocks[0]).toMatchObject({
      toolCallId: 'parent-1/2',
      parentToolCallId: 'parent-1',
      code: 'custom_denied',
    });
    expect(policyBlocks[1]).toMatchObject({
      toolCallId: 'schema-fail-1',
      code: 'schema_or_unknown_tool',
    });

    const compactions = entries.filter((e) => e.kind === 'compaction.end');
    expect(compactions).toHaveLength(2);
    expect(compactions[0]).toMatchObject({
      source: 'pi_native',
      tokensBefore: 40_000,
      tokensAfter: 12_000,
    });
    expect(compactions[1]).toMatchObject({
      source: 'deterministic',
      tokensBefore: 35_000,
      tokensAfter: 8_000,
      compactedCount: 4,
    });
  });

  it('M9-1：透传 parentRunId 与 parentToolCallId，且嵌套工具保留自身 event.parentToolCallId', () => {
    const clock = createStepClock();
    const blackboard = Blackboard.open(rootDir, 'task-trace-parent', TEST_LAYOUT, clock);
    const session = createFakeSession();

    const recorder = attachSessionTraceRecorder(session, {
      blackboard,
      clock,
      node: 'worker',
      runId: 'sub-run-1',
      round: 1,
      parentRunId: 'parent-run-0',
      parentToolCallId: 'delegate-call-1',
      getRequestId: () => 'sub-run-1-turn-1',
    });

    session.emit({ type: 'agent_start' });
    session.emit({ type: 'turn_start' });

    // 子代理直属工具：无 event.parentToolCallId -> 继承选项中的 delegate-call-1
    session.emit({
      type: 'tool_execution_start',
      toolCallId: 'sub-tool-1',
      toolName: 'lookup_item',
      args: { id: 'a1' },
    });
    recorder.recordPolicyBlocked({
      target: 'tool',
      toolName: 'lookup_item',
      toolCallId: 'sub-tool-1',
      code: 'rule_blocked',
      reason: '普通工具被拦截',
    });
    session.emit({
      type: 'tool_execution_end',
      toolCallId: 'sub-tool-1',
      toolName: 'lookup_item',
      result: { content: [{ type: 'text', text: 'blocked' }], details: {} },
      isError: true,
    });

    // 子代理内嵌批量工具的子调用：保留自身 event.parentToolCallId，不被外层 delegate-call-1 覆盖
    session.emit({
      type: 'tool_execution_start',
      toolCallId: 'sub-cm-1/1',
      parentToolCallId: 'sub-cm-1',
      toolName: 'nested_read',
      args: { key: 'k' },
    });
    session.emit({
      type: 'tool_execution_end',
      toolCallId: 'sub-cm-1/1',
      parentToolCallId: 'sub-cm-1',
      toolName: 'nested_read',
      result: { content: [{ type: 'text', text: 'ok' }], details: {} },
      isError: false,
      durationMs: 15,
    });

    session.emit({ type: 'agent_end', messages: [], willRetry: false });
    recorder.unsubscribe();

    const entries = blackboard.readTraceEntries();
    expect(entries.length).toBeGreaterThanOrEqual(7);
    for (const entry of entries) {
      expect(entry.parentRunId).toBe('parent-run-0');
    }

    expect(entries.find((e) => e.kind === 'agent.start')).toMatchObject({
      parentRunId: 'parent-run-0',
      parentToolCallId: 'delegate-call-1',
    });
    expect(entries.find((e) => e.kind === 'tool.start' && e.toolCallId === 'sub-tool-1')).toMatchObject({
      parentRunId: 'parent-run-0',
      parentToolCallId: 'delegate-call-1',
    });
    expect(entries.find((e) => e.kind === 'policy.blocked' && e.toolCallId === 'sub-tool-1')).toMatchObject({
      parentRunId: 'parent-run-0',
      parentToolCallId: 'delegate-call-1',
    });
    expect(entries.find((e) => e.kind === 'tool.start' && e.toolCallId === 'sub-cm-1/1')).toMatchObject({
      parentRunId: 'parent-run-0',
      parentToolCallId: 'sub-cm-1',
    });
    expect(entries.find((e) => e.kind === 'tool.end' && e.toolCallId === 'sub-cm-1/1')).toMatchObject({
      parentRunId: 'parent-run-0',
      parentToolCallId: 'sub-cm-1',
    });
  });
});
