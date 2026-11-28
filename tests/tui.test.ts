import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type JsonObject,
  type Model,
  type ToolCall,
} from '@earendil-works/pi-ai';
import { createDeterministicHarnessRuntime } from '../src/core/harness/model-runtime.js';
import { ProviderNotConfiguredError } from '../src/core/llm-provider.js';
import type { HarnessRuntimeBinding } from '../src/core/types.js';
import { CHATBI_TOOL_NAMES } from '../src/pipelines/chatbi/query-tools.js';
import type { ChatbiToolset } from '../src/pipelines/chatbi/types.js';
import { createTuiRuntime, runTui, type TuiRuntime } from '../src/tui.js';

/**
 * M7-7c：TUI 宿主的最小可用闭环 —— 装配、预算边界、工具结算、中断、退出与资源释放。
 * 全部走真实 AgentSession / AgentSessionRuntime，provider 用确定性 runtime，不联网、不调真实模型。
 * chatbi 语义层用注入的桩工具集：本包只验证 TUI 装配，DuckDB 连接由 chatbi 自己的用例覆盖
 * （同时避免在测试进程里拉起 DuckDB 线程、把别的包的 5s 用例挤超时）。
 */

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-7c-tui-'));
const runtimes: TuiRuntime[] = [];

/** 桩工具集：只给一个命中项，够断言 `search_metrics` 被真实执行与结算。 */
const STUB_CHATBI_TOOLSET: ChatbiToolset = {
  searchMetrics: () => ({
    metrics: [
      {
        name: 'gmv',
        label: '销售额',
        description: '成交金额',
        aliases: ['销售额'],
        unit: 'cny',
        dimensions: ['category', 'region'],
        time: { column: 'date', granularities: ['month'], default: 'month' },
      },
    ],
    note: '测试桩',
  }),
  describeMetric: () => ({ name: 'gmv' }),
  queryMetric: async () => {
    throw new Error('测试未使用 query_metric');
  },
};

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) {
    await runtime.host.dispose().catch(() => undefined);
    await runtime.release().catch(() => undefined);
  }
  vi.unstubAllEnvs();
});

async function openRuntime(
  options: Parameters<typeof createTuiRuntime>[0],
): Promise<TuiRuntime> {
  const runtime = await createTuiRuntime(options);
  runtimes.push(runtime);
  return runtime;
}

function assistantMessage(
  content: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'] = 'stop',
): AssistantMessage {
  return {
    role: 'assistant',
    content,
    api: 'openai-completions',
    provider: 'fake',
    model: 'fake-model',
    usage: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

function toolCall(id: string, name: string, args: JsonObject): ToolCall {
  return { type: 'toolCall', id, name, arguments: args };
}

function streamOf(model: Model<Api>, message: AssistantMessage): AssistantMessageEventStream {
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
    stream.push({
      type: 'done',
      reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop',
      message,
    });
    stream.end(message);
  });
  return stream;
}

interface ScriptedBinding {
  readonly binding: HarnessRuntimeBinding;
  readonly calls: number[];
}

/** 确定性 runtime：每次请求按序返回脚本里的 AssistantMessage，并记录调用次数。 */
async function createScriptedBinding(
  script: (call: number) => AssistantMessage,
): Promise<ScriptedBinding> {
  const calls: number[] = [];
  const binding = await createDeterministicHarnessRuntime({
    providerId: `tui-test-${randomUUID()}`,
    zeroCostModels: true,
    responder: ({ model }) => {
      const call = calls.length + 1;
      calls.push(call);
      return streamOf(model, script(call));
    },
  });
  return { binding, calls };
}

/** 只在 AbortSignal 触发后结束的流：用来验证中断路径的结算。 */
async function createAbortableBinding(): Promise<ScriptedBinding> {
  const calls: number[] = [];
  const binding = await createDeterministicHarnessRuntime({
    providerId: `tui-abort-${randomUUID()}`,
    zeroCostModels: true,
    responder: ({ model, options }) => {
      calls.push(calls.length + 1);
      const stream = createAssistantMessageEventStream();
      const partial: AssistantMessage = {
        ...assistantMessage([], 'pending'),
        api: model.api,
        provider: model.provider,
        model: model.id,
      };
      stream.push({ type: 'start', partial });
      const finish = (): void => {
        const aborted: AssistantMessage = {
          ...partial,
          content: [{ type: 'text', text: '（被中断的部分输出）' }],
          stopReason: 'aborted',
          errorMessage: 'Request aborted',
        };
        stream.push({ type: 'error', reason: 'aborted', error: aborted });
        stream.end(aborted);
      };
      if (options?.signal?.aborted === true) {
        finish();
      } else {
        options?.signal?.addEventListener('abort', finish, { once: true });
      }
      return stream;
    },
  });
  return { binding, calls };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const startedMs = Date.now();
  while (!predicate()) {
    if (Date.now() - startedMs > timeoutMs) throw new Error('waitFor 超时');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** 每个 attemptId 的最终 journal 状态（reserved → dispatching → settled/released）。 */
function attemptStates(runtime: TuiRuntime): Map<string, string> {
  const states = new Map<string, string>();
  for (const entry of runtime.blackboard.readRequestJournalEntries()) {
    states.set(entry.attemptId, entry.state);
  }
  return states;
}

describe('M7-7c TUI（Pi InteractiveMode / runPrintMode 宿主）', () => {
  it('chatbi profile 只声明语义层三件套，一轮工具调用按 attempt 结算', async () => {
    const { binding } = await createScriptedBinding((call) =>
      call === 1
        ? assistantMessage([toolCall('call-1', 'search_metrics', {})], 'toolUse')
        : assistantMessage([{ type: 'text', text: '已找到可用指标。' }]),
    );
    const runtime = await openRuntime({
      profile: 'chatbi',
      taskId: 'tui-chatbi',
      rootDir: tmpDir,
      dryRun: true,
      binding,
      chatbiToolset: STUB_CHATBI_TOOLSET,
    });
    await runtime.host.session.bindExtensions({});
    await runtime.host.session.prompt('有哪些指标', { expandPromptTemplates: false });

    expect(new Set(runtime.host.session.getActiveToolNames())).toEqual(
      new Set(CHATBI_TOOL_NAMES),
    );

    const ledger = runtime.blackboard.readLedgerLines();
    const llmLines = ledger.filter((line) => line.type === 'llm');
    const toolLines = ledger.filter((line) => line.type === 'tool');
    expect(llmLines).toHaveLength(2);
    expect(llmLines.every((line) => line.status === 'ok' && line.name === 'tui.chat')).toBe(true);
    expect(toolLines).toHaveLength(1);
    expect(toolLines[0]?.name).toBe('search_metrics');
    expect(toolLines[0]?.status).toBe('ok');

    const states = attemptStates(runtime);
    expect(states.size).toBe(3);
    expect([...states.values()].every((state) => state === 'settled')).toBe(true);

    const kinds = runtime.blackboard.readTraceEntries().map((entry) => entry.kind);
    expect(kinds).toContain('request.start');
    expect(kinds).toContain('request.end');
    expect(kinds).toContain('tool.start');

    const sessionFile = runtime.host.session.sessionFile ?? '';
    expect(sessionFile.startsWith(path.join(tmpDir, 'tui-chatbi', 'sessions', 'query'))).toBe(true);
    expect(fs.existsSync(sessionFile)).toBe(true);
  }, 60_000);

  it('LLM 额度用尽时零底层调用、零新账本行、不留预扣', async () => {
    const taskId = 'tui-budget';
    const taskDir = path.join(tmpDir, taskId);
    fs.mkdirSync(taskDir, { recursive: true });
    const used = Array.from({ length: 40 }, () => ({
      ts: new Date().toISOString(),
      node: 'query',
      type: 'llm',
      name: 'tui.chat',
      tokens: 10,
      costCNY: 0,
      latencyMs: 1,
      status: 'ok',
    }));
    fs.writeFileSync(
      path.join(taskDir, 'ledger.jsonl'),
      `${used.map((line) => JSON.stringify(line)).join('\n')}\n`,
      'utf8',
    );

    const { binding, calls } = await createScriptedBinding(() =>
      assistantMessage([{ type: 'text', text: '不应该走到这里' }]),
    );
    const runtime = await openRuntime({
      profile: 'chatbi',
      taskId,
      rootDir: tmpDir,
      dryRun: true,
      binding,
      chatbiToolset: STUB_CHATBI_TOOLSET,
    });
    await runtime.host.session.bindExtensions({});
    await runtime.host.session.prompt('再问一次', { expandPromptTemplates: false });

    expect(calls).toHaveLength(0);
    expect(runtime.blackboard.readLedgerLines()).toHaveLength(40);
    expect(runtime.blackboard.readRequestJournalEntries()).toHaveLength(0);
    expect(
      runtime.blackboard.readTraceEntries().some((entry) => entry.kind === 'request.blocked'),
    ).toBe(true);

    const last = runtime.host.session.messages.at(-1);
    expect(last?.role).toBe('assistant');
    expect(last?.role === 'assistant' ? last.stopReason : undefined).toBe('error');
  }, 60_000);

  it('中断在途请求按 failed 结算，且该 attempt 有终态', async () => {
    const { binding } = await createAbortableBinding();
    const runtime = await openRuntime({
      profile: 'rihua',
      taskId: 'tui-abort',
      rootDir: tmpDir,
      dryRun: true,
      binding,
    });
    const session = runtime.host.session;
    await session.bindExtensions({});
    const pending = session.prompt('讲一个很长的故事', { expandPromptTemplates: false }).catch(
      () => undefined,
    );
    await waitFor(() =>
      runtime.blackboard
        .readRequestJournalEntries()
        .some((entry) => entry.state === 'dispatching'),
    );
    await session.abort();
    await pending;

    const ledger = runtime.blackboard.readLedgerLines();
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.status).toBe('failed');
    expect(ledger[0]?.usageEstimated).toBe(true);

    const states = attemptStates(runtime);
    expect(states.size).toBe(1);
    expect([...states.values()]).toEqual(['settled']);

    const endEntries = runtime.blackboard
      .readTraceEntries()
      .filter((entry) => entry.kind === 'request.end');
    expect(endEntries.at(-1)).toMatchObject({ status: 'aborted' });
  }, 60_000);

  it('rihua profile 只声明只读 list_reviews；/new 重挂预算与 trace，dispose/release 幂等', async () => {
    const { binding } = await createScriptedBinding((call) =>
      call === 1
        ? assistantMessage(
            [toolCall('call-list', 'list_reviews', { category: '洗衣凝珠', limit: 2 })],
            'toolUse',
          )
        : assistantMessage([{ type: 'text', text: '已读到评论。' }]),
    );
    const runtime = await openRuntime({
      profile: 'rihua',
      taskId: 'tui-rihua',
      rootDir: tmpDir,
      dryRun: true,
      binding,
    });
    await runtime.host.session.bindExtensions({});
    expect(runtime.host.session.getActiveToolNames()).toEqual(['list_reviews']);
    await runtime.host.session.prompt('看看差评', { expandPromptTemplates: false });

    const ledger = runtime.blackboard.readLedgerLines();
    expect(ledger.filter((line) => line.type === 'llm')).toHaveLength(2);
    const toolLine = ledger.find((line) => line.type === 'tool');
    expect(toolLine?.name).toBe('list_reviews');
    expect(toolLine?.status).toBe('ok');
    expect([...attemptStates(runtime).values()].every((state) => state === 'settled')).toBe(true);

    const firstSessionFile = runtime.host.session.sessionFile ?? '';
    await runtime.host.newSession();
    await runtime.host.session.bindExtensions({});
    const secondSessionFile = runtime.host.session.sessionFile ?? '';
    expect(secondSessionFile).not.toBe(firstSessionFile);
    expect(secondSessionFile.startsWith(path.join(tmpDir, 'tui-rihua', 'sessions', 'scout'))).toBe(
      true,
    );
    await runtime.host.session.prompt('再看一页', { expandPromptTemplates: false });

    const runIds = new Set(runtime.blackboard.readTraceEntries().map((entry) => entry.runId));
    expect(runIds.size).toBe(2);

    await runtime.host.dispose();
    await runtime.release();
    await runtime.release();
    expect([...attemptStates(runtime).values()].every((state) => state === 'settled')).toBe(true);
  }, 60_000);

  it('--print 非交互入口返回 0、写出回答，默认任务目录不串号', async () => {
    const rootDir = fs.mkdtempSync(path.join(tmpDir, 'print-'));
    const chunks: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    // runPrintMode 的 writeRawStdout 会 await stdout.write 的 callback，替身必须回调，否则测试挂死。
    process.stdout.write = ((
      chunk: string | Uint8Array,
      encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
      callback?: (error?: Error | null) => void,
    ) => {
      chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      const done = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
      done?.(null);
      return true;
    }) as typeof process.stdout.write;
    try {
      const code = await runTui(
        [
          '--profile',
          'rihua',
          '--dry-run',
          '--print',
          '你好',
          '--task-id',
          'tui-print-explicit',
        ],
        { rootDir },
      );
      expect(code).toBe(0);
      expect(chunks.join('')).toContain('dry-run');

      const taskDir = path.join(rootDir, 'tui-print-explicit');
      expect(fs.existsSync(path.join(taskDir, 'ledger.jsonl'))).toBe(true);
      expect(fs.existsSync(path.join(taskDir, 'requests.jsonl'))).toBe(true);
      expect(fs.existsSync(path.join(taskDir, 'trace.jsonl'))).toBe(true);
      expect(fs.existsSync(path.join(taskDir, 'sessions', 'scout'))).toBe(true);

      expect(await runTui(['--profile', 'rihua', '--dry-run', '--print', '再来一次'], { rootDir })).toBe(0);
      const generated = fs.readdirSync(rootDir).filter((name) => name.startsWith('_tui-'));
      expect(generated).toHaveLength(1);
    } finally {
      process.stdout.write = originalWrite;
    }
  }, 60_000);

  it('缺 --profile 或空 --print 时不建任务目录，直接返回 1', async () => {
    const rootDir = fs.mkdtempSync(path.join(tmpDir, 'invalid-'));
    expect(await runTui(['--profile', 'chatbi', '--print', ''], { rootDir })).toBe(1);
    expect(await runTui(['--dry-run'], { rootDir })).toBe(1);
    expect(fs.readdirSync(rootDir)).toHaveLength(0);
  }, 30_000);

  it('real 模式只装配真实 provider：缺 key 显式失败，有 key 也不出网', async () => {
    vi.stubEnv('ZHIPU_API_KEY', '');
    vi.stubEnv('ZHIPU_BASE_URL', '');
    await expect(
      createTuiRuntime({
        profile: 'rihua',
        taskId: 'tui-real-missing',
        rootDir: tmpDir,
        dryRun: false,
      }),
    ).rejects.toBeInstanceOf(ProviderNotConfiguredError);

    vi.stubEnv('ZHIPU_API_KEY', 'test-key');
    vi.stubEnv('ZHIPU_BASE_URL', 'http://127.0.0.1:9/v4');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const runtime = await openRuntime({
        profile: 'rihua',
        taskId: 'tui-real',
        rootDir: tmpDir,
        dryRun: false,
      });
      expect(runtime.host.session.model?.provider).toBe('harness');
      expect(runtime.host.session.model?.id).toBe('cheap');
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  }, 60_000);

  it('real 模式自动加载本地 .env（不要求 shell 里先导出变量）', async () => {
    const envDir = fs.mkdtempSync(path.join(tmpDir, 'envdir-'));
    fs.writeFileSync(
      path.join(envDir, '.env'),
      'ZHIPU_API_KEY=from-dotenv\nZHIPU_BASE_URL=http://127.0.0.1:9/v4\n',
      'utf8',
    );
    const originalCwd = process.cwd();
    // loadLocalEnv 解析 <cwd>/.env；这里临时切到带 .env 的目录，并由 stubEnv(name, undefined) 先清空变量，
    // 使 .env 成为唯一来源（process.loadEnvFile 不覆盖已存在的变量，故 shell/stub 优先）。
    vi.stubEnv('ZHIPU_API_KEY', undefined);
    vi.stubEnv('ZHIPU_BASE_URL', undefined);
    process.chdir(envDir);
    try {
      const runtime = await openRuntime({
        profile: 'rihua',
        taskId: 'tui-dotenv',
        rootDir: envDir,
        dryRun: false,
      });
      expect(runtime.host.session.model?.provider).toBe('harness');
      expect(runtime.host.session.model?.id).toBe('cheap');
    } finally {
      process.chdir(originalCwd);
    }
  }, 60_000);

  it('M7-10 TUI 启用原生 compaction：手动 /compact 走同一预算账本与 trace', async () => {
    let summaryCalls = 0;
    const binding = await createDeterministicHarnessRuntime({
      providerId: `tui-compact-${randomUUID()}`,
      zeroCostModels: true,
      responder: (req) => {
        if (req.prompt.system.includes('context summarization assistant')) {
          summaryCalls += 1;
          return { text: 'TUI 会话摘要', usage: { input: 100, output: 20, totalTokens: 120 } };
        }
        return streamOf(
          req.model,
          assistantMessage([{ type: 'text', text: '回答内容：' + 'T'.repeat(800) }]),
        );
      },
    });
    const runtime = await openRuntime({
      profile: 'rihua',
      taskId: 'tui-compaction-enabled',
      rootDir: tmpDir,
      dryRun: true,
      binding,
      compactionPolicy: { triggerTokens: 900_000, keepRecentTokens: 60 },
    });

    expect(runtime.host.session.autoCompactionEnabled).toBe(true);
    await runtime.host.session.prompt('第一问：' + 'Q'.repeat(300));
    await runtime.host.session.prompt('第二问：' + 'W'.repeat(300));
    const compacted = await runtime.host.session.compact('保留问数关键点');
    expect(compacted.summary).toContain('TUI 会话摘要');
    // 多轮 split-turn 下产生历史摘要 + turn-prefix 摘要 2 次独立摘要请求
    expect(summaryCalls).toBe(2);

    const ledgerLines = runtime.blackboard.readLedgerLines();
    expect(ledgerLines).toHaveLength(2 + summaryCalls);
    expect(new Set(ledgerLines.map((l) => l.attemptId)).size).toBe(ledgerLines.length);
    expect(
      runtime.blackboard
        .readTraceEntries()
        .some((e) => e.kind === 'compaction.end' && e.source === 'pi_native' && e.reason === 'manual'),
    ).toBe(true);
  }, 60_000);

  it('M7-10 TUI 保护简短单轮会话与最新用户输入不被 compaction 静默丢弃', async () => {
    let summaryCalls = 0;
    const binding = await createDeterministicHarnessRuntime({
      providerId: `tui-protect-${randomUUID()}`,
      zeroCostModels: true,
      responder: (req) => {
        if (req.prompt.system.includes('context summarization assistant')) {
          summaryCalls += 1;
          return '不应触发摘要';
        }
        return streamOf(
          req.model,
          assistantMessage([{ type: 'text', text: '长回复：' + 'R'.repeat(800) }]),
        );
      },
    });
    const runtime = await openRuntime({
      profile: 'rihua',
      taskId: 'tui-compaction-protect',
      rootDir: tmpDir,
      dryRun: true,
      binding,
      compactionPolicy: { triggerTokens: 900_000, keepRecentTokens: 40 },
    });

    await runtime.host.session.prompt('用户本轮唯一问题：不要被压没 ' + 'U'.repeat(200));
    await expect(runtime.host.session.compact()).rejects.toThrow(/Compaction cancelled/);
    expect(summaryCalls).toBe(0);
    expect(runtime.blackboard.readLedgerLines()).toHaveLength(1);
  }, 60_000);

  it('M7-10 TUI 预算不足拦截摘要请求且 /new 会话仍保留预算与压缩守卫', async () => {
    let summaryCalls = 0;
    const binding = await createDeterministicHarnessRuntime({
      providerId: `tui-budget-${randomUUID()}`,
      zeroCostModels: true,
      responder: (req) => {
        if (req.prompt.system.includes('context summarization assistant')) {
          summaryCalls += 1;
          return '不应发出';
        }
        return streamOf(
          req.model,
          assistantMessage([{ type: 'text', text: '回答：' + 'B'.repeat(800) }]),
        );
      },
    });
    const runtime = await openRuntime({
      profile: 'rihua',
      taskId: 'tui-compaction-budget',
      rootDir: tmpDir,
      dryRun: true,
      binding,
      compactionPolicy: { triggerTokens: 900_000, keepRecentTokens: 40 },
    });

    await runtime.host.session.prompt('第一问 ' + 'A'.repeat(200));
    await runtime.host.session.prompt('第二问 ' + 'B'.repeat(200));
    // 把 scout 节点 llmCalls 预算压到当前已用的 2 次，此时手动 compact 必须被前置拦截（零调用）
    runtime.ledger.updateBudgets({
      scout: { tokens: 200_000, toolCalls: 20, llmCalls: 2, wallclockMs: 60_000 },
    });
    await expect(runtime.host.session.compact()).rejects.toThrow(/Compaction cancelled/);
    expect(summaryCalls).toBe(0);

    // /new 重建会话后，仍挂载同一预算包装器并拦截
    await runtime.host.newSession();
    expect(runtime.host.session.autoCompactionEnabled).toBe(true);
    await runtime.host.session.prompt('新会话超限问题');
    expect(runtime.blackboard.readTraceEntries().some((e) => e.kind === 'request.blocked')).toBe(true);
  }, 60_000);
});
