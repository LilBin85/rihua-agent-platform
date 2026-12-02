import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REVIEW_SCOUT_AGENT_ID,
  REVIEW_SCOUT_BUDGET,
  createReviewScoutSubagentSpec,
} from '../src/agents/review-scout/index.js';
import { Blackboard } from '../src/core/blackboard.js';
import { MINUTE_MS } from '../src/core/constants.js';
import {
  ArtifactPathError,
  listTasks,
  readArtifact,
  readTaskSessions,
  readTaskSnapshot,
} from '../src/core/inspect.js';
import { Ledger } from '../src/core/ledger.js';
import { createDeterministicHarnessRuntime } from '../src/core/harness/model-runtime.js';
import { runSubagent } from '../src/core/harness/subagent-runner.js';
import { runHarnessStructuredTurn } from '../src/core/harness/structured-turn.js';
import type { NodeBudgets, PipelineLayout } from '../src/core/pipeline.js';
import { buildRuntimeTimeline } from '../src/panel/ui/story.js';
import { createRihuaMcpExtension } from '../src/mcp/client-manager.js';
import { createAssistantMessageEventStream, type AssistantMessage, type JsonObject, type ToolCall } from '@earendil-works/pi-ai';
import { z } from 'zod';
import { fakeClock } from './helpers/clock.js';
import { FakeMcpTransport } from './helpers/fake-mcp-transport.js';

const TEST_LAYOUT: PipelineLayout = {
  taskSubdirs: ['raw', 'analysis', 'design', 'review', 'memory', 'sessions'],
  nodeWriteDir: {
    plan: '.',
    scout: 'raw',
    analyst: 'analysis',
    designer: 'design',
    critic: 'review',
    finalize: '.',
    memory: 'memory',
    supervisor: '.',
    [REVIEW_SCOUT_AGENT_ID]: 'raw',
  },
  initialState: 'INIT',
  terminalStates: ['DONE', 'FAILED'],
};

const NODE_BUDGETS = {
  plan: { tokens: 60_000, toolCalls: 1, llmCalls: 3, wallclockMs: 2 * MINUTE_MS },
  scout: { tokens: 300_000, toolCalls: 50, llmCalls: 20, wallclockMs: 6 * MINUTE_MS },
  [REVIEW_SCOUT_AGENT_ID]: REVIEW_SCOUT_BUDGET,
} satisfies NodeBudgets;

/** 观测读模型（M5-1）：只读、坏行不炸页、路径穿越拒绝、预算余量可算。 */

describe('任务观测读模型（core/inspect）', () => {
  let rootDir: string;
  let blackboard: Blackboard;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-inspect-'));
    blackboard = Blackboard.open(rootDir, 'task-1', TEST_LAYOUT, fakeClock());
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('无 state.json 的目录不出现在任务列表', () => {
    fs.mkdirSync(path.join(rootDir, '_memory'), { recursive: true });
    fs.mkdirSync(path.join(rootDir, 'not-a-task'), { recursive: true });
    blackboard.initState('task-1', { pipeline: 'rihua' });

    expect(listTasks(rootDir).map((task) => task.taskId)).toEqual(['task-1']);
  });

  it('坏行跳过并计数，快照仍可用', () => {
    const state = blackboard.initState('task-1', { pipeline: 'rihua' });
    blackboard.appendEvent({
      v: 1,
      ts: state.startedAt,
      name: 'state.transition',
      taskId: 'task-1',
      from: 'INIT',
      to: 'PLANNING',
      guards: { status: true, budget: true, schema: true, wallclock: true },
    });
    blackboard.appendLedgerLine({
      ts: state.startedAt,
      node: 'plan',
      type: 'llm',
      name: 'plan.call',
      tokens: 100,
      costCNY: 0.01,
      latencyMs: 5,
      status: 'ok',
    });
    fs.appendFileSync(blackboard.eventsPath, '{"broken":\n', 'utf8');
    fs.appendFileSync(blackboard.ledgerPath, 'not-json\n', 'utf8');

    const snapshot = readTaskSnapshot(rootDir, 'task-1');
    expect(snapshot).not.toBeNull();
    expect(snapshot?.events).toHaveLength(1);
    expect(snapshot?.skippedLines).toBe(2);
    expect(snapshot?.pipeline).toBe('rihua');
  });

  it('预算余量可算：state.budgets 提供上限，ledger 提供用量', () => {
    blackboard.initState('task-1', { pipeline: 'rihua' });
    blackboard.saveBudgetPolicy(NODE_BUDGETS);
    blackboard.appendLedgerLine({
      ts: new Date(0).toISOString(),
      node: 'scout',
      type: 'tool',
      name: 'list_reviews',
      tokens: 0,
      costCNY: 0,
      latencyMs: 3,
      status: 'ok',
    });

    const snapshot = readTaskSnapshot(rootDir, 'task-1');
    const scout = snapshot?.usage.find((item) => item.node === 'scout');
    expect(scout?.toolCalls).toBe(1);
    expect(scout?.limit?.toolCalls).toBe(NODE_BUDGETS.scout.toolCalls);
    expect(snapshot?.globalBudget.llmCalls).toBeGreaterThan(0);
  });

  it('产物读取限任务目录内，穿越被拒', () => {
    blackboard.initState('task-1', { pipeline: 'rihua' });
    blackboard.writeFile('plan', 'plan.json', '{"ok":true}\n');

    expect(readArtifact(rootDir, 'task-1', 'plan.json').content).toContain('"ok"');
    expect(() => readArtifact(rootDir, 'task-1', '../../package.json')).toThrow(ArtifactPathError);
    expect(() => readArtifact(rootDir, 'task-1', 'missing.json')).toThrow(ArtifactPathError);
  });

  it('原始 transcript（sessions/**）不作为产物预览，其它产物仍可读', () => {
    blackboard.initState('task-1', { pipeline: 'rihua' });
    blackboard.writeFile('plan', 'plan.json', '{"ok":true}\n');
    const { sessionFile } = blackboard.sessionFileFor('scout', 1, 'x');
    fs.writeFileSync(sessionFile, '{"role":"user"}\n', 'utf8');

    const transcript = path.relative(path.join(rootDir, 'task-1'), sessionFile).replace(/\\/g, '/');
    expect(transcript).toBe('sessions/scout/r1-x.jsonl');
    expect(() => readArtifact(rootDir, 'task-1', transcript)).toThrow(ArtifactPathError);
    expect(() => readArtifact(rootDir, 'task-1', 'sessions')).toThrow(ArtifactPathError);
    // Windows 分隔符与 ./ 前缀同样按 transcript 处理
    expect(() => readArtifact(rootDir, 'task-1', 'sessions\\scout\\r1-x.jsonl')).toThrow(ArtifactPathError);
    expect(() => readArtifact(rootDir, 'task-1', './sessions/scout/r1-x.jsonl')).toThrow(ArtifactPathError);

    // 非 sessions 首段的产物不受影响
    expect(readArtifact(rootDir, 'task-1', 'plan.json').content).toContain('"ok"');
  });

  it('快照暴露输入/输出 tokens、cacheRead 与缓存命中率', () => {
    blackboard.initState('task-1', { pipeline: 'rihua' });
    blackboard.appendLedgerLine({
      ts: new Date(0).toISOString(),
      node: 'plan',
      type: 'llm',
      name: 'plan.complete',
      tokens: 1_000,
      costCNY: 0.02,
      latencyMs: 5,
      status: 'ok',
      cacheRead: 200,
      inputTokens: 700,
      outputTokens: 100,
    });

    const snapshot = readTaskSnapshot(rootDir, 'task-1');
    expect(snapshot?.globalUsage.inputTokens).toBe(700);
    expect(snapshot?.globalUsage.outputTokens).toBe(100);
    expect(snapshot?.globalUsage.cacheRead).toBe(200);
    // 200 / (700 + 200)
    expect(snapshot?.globalUsage.cacheHitRate).toBeCloseTo(200 / 900);
    const plan = snapshot?.usage.find((item) => item.node === 'plan');
    expect(plan?.inputTokens).toBe(700);
    expect(plan?.cacheHitRate).toBeCloseTo(200 / 900);
  });

  it('旧账本行无输入字段时命中率为 null（无数据，不冒充 0%）', () => {
    blackboard.initState('task-1', { pipeline: 'rihua' });
    blackboard.appendLedgerLine({
      ts: new Date(0).toISOString(),
      node: 'plan',
      type: 'llm',
      name: 'plan.call',
      tokens: 500,
      costCNY: 0.01,
      latencyMs: 3,
      status: 'ok',
    });

    const snapshot = readTaskSnapshot(rootDir, 'task-1');
    expect(snapshot?.globalUsage.inputTokens).toBe(0);
    expect(snapshot?.globalUsage.cacheHitRate).toBeNull();
  });

  it('M7-1 分栏投影：区分实际 tokens/costCNY 与保守预扣 budgetTokens/estimatedCostCNY，兼容历史无预扣行', () => {
    blackboard.initState('task-1', { pipeline: 'rihua' });
    blackboard.saveBudgetPolicy(NODE_BUDGETS);

    // 1. 历史失败行（无 budgetTokens）：预算占用计 0
    blackboard.appendLedgerLine({
      ts: new Date(0).toISOString(),
      node: 'plan',
      type: 'llm',
      name: 'plan.legacy-failed',
      tokens: 0,
      costCNY: 0,
      latencyMs: 4,
      status: 'failed',
    });
    // 2. 新格式已结算估算失败行：实际 0，保守预扣 1800
    blackboard.appendLedgerLine({
      ts: new Date(1).toISOString(),
      node: 'plan',
      type: 'llm',
      name: 'plan.est-failed',
      tokens: 0,
      costCNY: 0,
      latencyMs: 12,
      status: 'failed',
      attemptId: 'att-settled-fail',
      budgetTokens: 1_800,
      usageEstimated: true,
      estimatedCostCNY: 0.0036,
    });
    // 3. 新格式正常超额行：预扣 1000，实际 1200 -> overrun=true
    blackboard.appendLedgerLine({
      ts: new Date(2).toISOString(),
      node: 'plan',
      type: 'llm',
      name: 'plan.overrun-ok',
      tokens: 1_200,
      costCNY: 0.0024,
      latencyMs: 20,
      status: 'ok',
      inputTokens: 900,
      outputTokens: 300,
      attemptId: 'att-settled-ok',
      budgetTokens: 1_000,
      usageEstimated: false,
      overrun: true,
    });
    // 4. 在途 dispatching 尚未写账本行 + 一行坏 requests.jsonl
    blackboard.appendRequestJournal({
      v: 1,
      ts: new Date(3).toISOString(),
      taskId: 'task-1',
      node: 'plan',
      runId: 'run-live',
      requestId: 'req-live',
      attemptId: 'att-inflight',
      state: 'reserved',
      modelId: 'glm-5.3-flash',
      estimatedInputTokens: 300,
      maxOutputTokens: 700,
      budgetTokens: 1_000,
      estimatedCostCNY: 0.002,
    });
    blackboard.appendRequestJournal({
      v: 1,
      ts: new Date(4).toISOString(),
      taskId: 'task-1',
      node: 'plan',
      runId: 'run-live',
      requestId: 'req-live',
      attemptId: 'att-inflight',
      state: 'dispatching',
    });
    fs.appendFileSync(blackboard.requestsPath, '{"broken-request":\n', 'utf8');

    const snapshot = readTaskSnapshot(rootDir, 'task-1');
    expect(snapshot).not.toBeNull();
    expect(snapshot?.skippedLines).toBe(1);
    // 实际用量仅含第 3 条已知值，绝不混入估算
    expect(snapshot?.globalUsage.tokens).toBe(1_200);
    expect(snapshot?.globalUsage.costCNY).toBeCloseTo(0.0024);
    // 预算占用 = 1800(新失败) + 1200(实际) + 1000(在途 dispatching) = 4000
    expect(snapshot?.globalUsage.budgetTokens).toBe(4_000);
    expect(snapshot?.globalUsage.estimatedCostCNY).toBeCloseTo(0.0056);
    expect(snapshot?.globalUsage.usageEstimatedCalls).toBe(2);
    expect(snapshot?.globalUsage.overrun).toBe(true);
    expect(snapshot?.globalUsage.llmCalls).toBe(4);

    const plan = snapshot?.usage.find((item) => item.node === 'plan');
    expect(plan?.budgetTokens).toBe(4_000);
    expect(plan?.overrun).toBe(true);
  });

  it('M7-6：双事实源快照读取 trace.jsonl 与独立 traceSkippedLines，老任务无 trace 返回空列表', () => {
    const state = blackboard.initState('task-1', { pipeline: 'rihua' });

    // 老任务无 trace.jsonl 时正常返回空列表，不回写文件
    const legacy = readTaskSnapshot(rootDir, 'task-1');
    expect(legacy?.trace).toEqual([]);
    expect(legacy?.traceSkippedLines).toBe(0);
    expect(fs.existsSync(blackboard.tracePath)).toBe(false);

    // 写入合法 trace 行与坏行，events/ledger 的 skippedLines 不受 trace 坏行污染
    blackboard.appendTrace({
      schemaVersion: 1,
      ts: state.startedAt,
      taskId: 'task-1',
      node: 'scout',
      runId: 'run-1',
      round: 1,
      kind: 'turn.end',
      turnIndex: 1,
      durationMs: 120,
      toolResultCount: 1,
      isError: false,
    });
    fs.appendFileSync(blackboard.tracePath, '{"broken-trace":\n{"schemaVersion":1,"kind":"unknown"}\n', 'utf8');
    fs.appendFileSync(blackboard.eventsPath, 'bad-event\n', 'utf8');

    const snapshot = readTaskSnapshot(rootDir, 'task-1');
    expect(snapshot?.trace).toHaveLength(1);
    expect(snapshot?.trace[0]?.kind).toBe('turn.end');
    expect(snapshot?.traceSkippedLines).toBe(2);
    expect(snapshot?.skippedLines).toBe(1);
  });

  it('M7-6：readTaskSessions 返回节点会话安全摘要（不含正文/宿主路径），统计坏行并拒绝非法 taskId 与符号链接', () => {
    blackboard.initState('task-1', { pipeline: 'rihua' });
    // 无 sessions 目录时返回空数组
    expect(readTaskSessions(rootDir, 'task-1')).toEqual([]);
    // 任务不存在或非法 taskId 返回 null
    expect(readTaskSessions(rootDir, 'missing-task')).toBeNull();
    expect(readTaskSessions(rootDir, '../outside')).toBeNull();
    expect(readTaskSessions(rootDir, '_sessions')).toBeNull();

    const { sessionFile } = blackboard.sessionFileFor('scout', 1, 'run-abc');
    const secretPrompt = '绝密提示词-SECRET_TOKEN_999';
    fs.writeFileSync(
      sessionFile,
      [
        JSON.stringify({
          type: 'session',
          version: 3,
          id: 'pi-sess-1',
          timestamp: '2026-11-27T01:00:00.000Z',
          cwd: 'D:\\secret-host-dir\\project',
        }),
        JSON.stringify({
          type: 'message',
          id: 'm1',
          parentId: null,
          timestamp: '2026-11-27T01:00:01.000Z',
          message: { role: 'user', content: secretPrompt, timestamp: 1 },
        }),
        JSON.stringify({
          type: 'compaction',
          id: 'c1',
          parentId: 'm1',
          timestamp: '2026-11-27T01:00:02.000Z',
          summary: '绝密压缩摘要',
          firstKeptEntryId: 'm1',
          tokensBefore: 1000,
        }),
        'not-json-line',
      ].join('\n') + '\n',
      'utf8',
    );

    const sessions = readTaskSessions(rootDir, 'task-1');
    expect(sessions).toHaveLength(1);
    expect(sessions?.[0]).toMatchObject({
      node: 'scout',
      fileName: 'r1-run-abc.jsonl',
      round: 1,
      runId: 'run-abc',
      piSessionId: 'pi-sess-1',
      version: 3,
      entryCount: 2,
      messageCount: 1,
      compactionCount: 1,
      malformedLines: 1,
      startedAt: '2026-11-27T01:00:00.000Z',
      updatedAt: '2026-11-27T01:00:02.000Z',
    });
    const serialized = JSON.stringify(sessions);
    expect(serialized).not.toContain(secretPrompt);
    expect(serialized).not.toContain('绝密压缩摘要');
    expect(serialized).not.toContain('secret-host-dir');

    // readArtifact 仍拒绝预览 sessions/**
    expect(() => readArtifact(rootDir, 'task-1', 'sessions/scout/r1-run-abc.jsonl')).toThrow(
      ArtifactPathError,
    );

    // 符号链接文件被 lstatSync fail-closed 跳过
    const originalLstat = fs.lstatSync;
    const spy = vi.spyOn(fs, 'lstatSync').mockImplementation((target, opts) => {
      const stat = originalLstat(target, opts as never);
      if (String(target) === sessionFile) {
        return { ...stat, isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false } as fs.Stats;
      }
      return stat;
    });
    try {
      expect(readTaskSessions(rootDir, 'task-1')).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('M7-8：review-scout Codemode 落盘经 inspect 与 buildRuntimeTimeline 保留嵌套深度', async () => {
    const clock = fakeClock();
    const state = blackboard.initState('task-1', { pipeline: 'supervisor' });
    blackboard.saveBudgetPolicy(NODE_BUDGETS);
    blackboard.appendEvent({
      v: 1,
      ts: state.startedAt,
      name: 'state.transition',
      taskId: 'task-1',
      from: 'INIT',
      to: 'RUNNING',
      guards: { status: true, budget: true, schema: true, wallclock: true },
      reason: '进入采集',
    });

    const dataset = [
      { sourceId: 'jd-2024-0001', platform: 'jd' as const, category: '洗衣凝珠', rating: 5, text: '留香持久' },
      { sourceId: 'jd-2024-0002', platform: 'jd' as const, category: '洗衣凝珠', rating: 2, text: '外膜没化' },
      { sourceId: 'tmall-2024-0003', platform: 'tmall' as const, category: '洗衣凝珠', rating: 1, text: '包装破损' },
      { sourceId: 'tmall-2024-0004', platform: 'tmall' as const, category: '洗衣凝珠', rating: 3, text: '香味太浓' },
    ];
    const transport = new FakeMcpTransport();
    const mcp = createRihuaMcpExtension({
      servers: [{ name: 'fixture', type: 'stdio', command: 'unused', enabled: true }],
      logPath: path.join(rootDir, 'mcp.log'),
      transportFactory: () => transport,
    });

    let calls = 0;
    const msg = (content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason'] = 'toolUse'): AssistantMessage => ({
      role: 'assistant',
      content,
      api: 'openai-completions',
      provider: 'fake',
      model: 'fake-model',
      usage: { input: 80, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason,
      timestamp: clock.now(),
    });
    const tc = (id: string, name: string, args: JsonObject): ToolCall => ({ type: 'toolCall', id, name, arguments: args });

    const provider = {
      name: 'fake',
      createHarnessRuntime: async () => createDeterministicHarnessRuntime({
        providerId: 'inspect-codemode',
        zeroCostModels: true,
        responder: () => {
          calls += 1;
          const out =
            calls === 1
              ? msg([
                  tc('call-batch', 'codemode', {
                    code: [
                      'const [a, b] = await Promise.all([',
                      "  tools.list_reviews({ category: '洗衣凝珠', limit: 2, offset: 0 }),",
                      "  tools.list_reviews({ category: '洗衣凝珠', limit: 2, offset: 2 }),",
                      ']);',
                      'const items = [...JSON.parse(a).items, ...JSON.parse(b).items];',
                      'const saved = await tools.save_batch({ sourceIds: items.map((i) => i.sourceId) });',
                      'let blocked = "";',
                      'try { await tools.mcp__fixture__write_file({}); } catch (e) { blocked = String(e); }',
                      'return `${saved}:${blocked}`;',
                    ].join('\n'),
                  }),
                ])
              : msg([{ type: 'text', text: '采集完成' }], 'stop');
          const stream = createAssistantMessageEventStream();
          queueMicrotask(() => {
            stream.push({ type: 'start', partial: { ...out, content: [], stopReason: 'pending' } });
            for (const [i, block] of out.content.entries()) {
              if (block.type === 'toolCall') {
                stream.push({ type: 'toolcall_start', contentIndex: i, partial: out });
                stream.push({ type: 'toolcall_end', contentIndex: i, toolCall: block, partial: out });
              } else if (block.type === 'text') {
                stream.push({ type: 'text_start', contentIndex: i, partial: out });
                stream.push({ type: 'text_end', contentIndex: i, content: block.text, partial: out });
              }
            }
            stream.push({ type: 'done', reason: out.stopReason === 'toolUse' ? 'toolUse' : 'stop', message: out });
            stream.end(out);
          });
          return stream;
        },
      }),
      async chat() {
        throw new Error('不应走 legacy chat');
      },
    };

    const ledger = new Ledger(blackboard, clock, NODE_BUDGETS);
    const scoutSpec = createReviewScoutSubagentSpec({
      toolset: {
        listReviews: (input) => ({
          items: dataset.filter((r) => r.category === input.category).slice(input.offset, input.offset + input.limit),
          total: dataset.length,
        }),
      },
      mcp: { extension: mcp.extension, gaps: mcp.gaps, serverNamespaces: mcp.serverNamespaces, resourceToolNames: [] },
    });
    const scoutOutput = await runSubagent(scoutSpec, {
      task: '采集洗衣凝珠在年轻家庭市场的产品评论',
      parentRunId: 'sup-run-1',
      parentToolCallId: 'del-1',
      provider,
      blackboard,
      ledger,
      clock,
    });
    expect(scoutOutput.status).toBe('ok');

    const snapshot = readTaskSnapshot(rootDir, 'task-1');
    const sessions = readTaskSessions(rootDir, 'task-1');
    expect(snapshot).not.toBeNull();
    expect(snapshot?.traceSkippedLines).toBe(0);
    expect(sessions?.every((item) => item.malformedLines === 0)).toBe(true);

    const timeline = buildRuntimeTimeline(snapshot!.events, snapshot!.trace);
    const parentCodemode = timeline.find((item) => item.kind === 'tool.end' && item.label.includes('codemode'));
    const childToolEnds = timeline.filter(
      (item) => item.kind === 'tool.end' && (item.label.includes('list_reviews') || item.label.includes('save_batch')),
    );
    const blockedChild = timeline.find(
      (item) => item.kind === 'policy.blocked' && item.detail.includes('mcp__fixture__write_file'),
    );
    expect(parentCodemode?.depth).toBe(0);
    expect(childToolEnds).toHaveLength(3);
    expect(childToolEnds.every((item) => item.depth === 1)).toBe(true);
    expect(blockedChild?.depth).toBe(1);

    expect(snapshot?.globalUsage.toolCalls).toBe(4);
    expect(snapshot?.usage.find((item) => item.node === REVIEW_SCOUT_AGENT_ID)?.toolCalls).toBe(4);
  });

  it('M7-8：structured-turn node_budget_gate 零账本拦截，readTaskSnapshot 与账本投影口径一致', async () => {
    const clock = fakeClock();
    blackboard.initState('task-1', { pipeline: 'rihua' });
    blackboard.saveBudgetPolicy(NODE_BUDGETS);
    blackboard.appendLedgerLine({
      ts: new Date(1).toISOString(),
      node: 'plan',
      type: 'llm',
      name: 'plan.prior',
      tokens: 0,
      costCNY: 0,
      latencyMs: 12,
      status: 'failed',
      attemptId: 'att-prior-overrun',
      budgetTokens: 2_000,
      usageEstimated: true,
      estimatedCostCNY: 0.004,
      overrun: true,
    });

    const ledger = new Ledger(blackboard, clock, NODE_BUDGETS);
    const ledgerCountBefore = blackboard.readLedgerLines().length;
    const requestsCountBefore = blackboard.readRequestJournalEntries().length;

    const output = await runHarnessStructuredTurn({
      node: 'plan',
      tier: 'strong',
      system: '你是一个规划助手。',
      prompt: '制定研究计划',
      schema: z.object({ ok: z.boolean() }),
      provider: {
        name: 'unused',
        async chat() {
          throw new Error('node_budget_gate 阻断前不得调用 provider');
        },
      },
      blackboard,
      ledger,
      clock,
    });

    expect(output.status).toBe('failed');
    expect(blackboard.readLedgerLines()).toHaveLength(ledgerCountBefore);
    expect(blackboard.readRequestJournalEntries()).toHaveLength(requestsCountBefore);
    expect(
      blackboard.readTraceEntries().some((entry) => entry.kind === 'policy.blocked' && entry.code === 'node_budget_gate'),
    ).toBe(true);

    const snapshot = readTaskSnapshot(rootDir, 'task-1')!;
    const projected = ledger.accountingProjection().global;
    expect(snapshot.globalUsage.llmCalls).toBe(projected.llmCalls);
    expect(snapshot.globalUsage.toolCalls).toBe(projected.toolCalls);
    expect(snapshot.globalUsage.tokens).toBe(projected.tokens);
    expect(snapshot.globalUsage.costCNY).toBeCloseTo(projected.costCNY);
    expect(snapshot.globalUsage.budgetTokens).toBe(projected.budgetTokens);
    expect(snapshot.globalUsage.usageEstimatedCalls).toBe(projected.usageEstimatedCalls);
    expect(snapshot.globalUsage.overrun).toBe(projected.overrun);
  });
});
