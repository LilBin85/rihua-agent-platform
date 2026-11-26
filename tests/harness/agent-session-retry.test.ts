import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Blackboard } from '../../src/core/blackboard.js';
import type { Budget } from '../../src/core/constants.js';
import type { RequestBudgetAttemptRecord } from '../../src/core/harness/request-budget.js';
import {
  createHarnessSettingsManager,
  runHarnessStructuredTurn,
} from '../../src/core/harness/structured-turn.js';
import { Ledger } from '../../src/core/ledger.js';
import { runLlmNode } from '../../src/core/llm-node.js';
import { createZhipuProvider } from '../../src/core/llm-provider.js';
import type { PipelineLayout } from '../../src/core/pipeline.js';
import { systemClock } from '../../src/core/blackboard.js';

const TEST_LAYOUT: PipelineLayout = {
  initialState: 'INIT',
  terminalStates: ['DONE', 'FAILED'],
  taskSubdirs: [],
  nodeWriteDir: { plan: '.' },
};

const OutputSchema = z.object({
  title: z.string().min(1),
  items: z.number().int().min(1),
});

interface StubHttpRecord {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly body: string;
}

async function startLoopbackOpenAiStub(
  handler: (callNumber: number, req: StubHttpRecord, res: http.ServerResponse) => void,
): Promise<{
  readonly baseUrl: string;
  readonly received: readonly StubHttpRecord[];
  close(): Promise<void>;
}> {
  const received: StubHttpRecord[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const record: StubHttpRecord = {
        method: req.method,
        url: req.url,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      received.push(record);
      handler(received.length, record, res);
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v4`,
    received,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function writeSseJsonCompletion(res: http.ServerResponse, jsonText: string): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  const chunk1 = {
    id: 'chatcmpl-stub-1',
    object: 'chat.completion.chunk',
    created: 1_700_000_000,
    model: 'glm-5.3-flash',
    choices: [{ index: 0, delta: { role: 'assistant', content: jsonText }, finish_reason: null }],
  };
  const chunk2 = {
    id: 'chatcmpl-stub-1',
    object: 'chat.completion.chunk',
    created: 1_700_000_000,
    model: 'glm-5.3-flash',
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 90, completion_tokens: 30, total_tokens: 120 },
  };
  res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
  res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

describe('M7-1 真实 Pi AgentSession 双层 Retry 隔离合约测试（本地 loopback HTTP stub）', () => {
  let rootDir: string;
  const activeClosers: Array<() => Promise<void>> = [];

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-1-agent-retry-'));
  });

  afterEach(async () => {
    while (activeClosers.length > 0) {
      const close = activeClosers.pop();
      if (close) await close();
    }
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  const defaultBudget: Budget = {
    tokens: 50_000,
    toolCalls: 0,
    llmCalls: 10,
    wallclockMs: 60_000,
  };

  it('① Agent-level retry（retry.enabled=true, maxRetries=1, provider.maxRetries=0）：首次 503 产生恰好 2 个 wrapper attempts 与 2 个不同 attemptId', async () => {
    const stub = await startLoopbackOpenAiStub((call, _req, res) => {
      if (call === 1) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: '503 Service Unavailable: server_busy' } }));
        return;
      }
      writeSseJsonCompletion(res, JSON.stringify({ title: '重试成功计划', items: 3 }));
    });
    activeClosers.push(() => stub.close());

    const blackboard = Blackboard.open(rootDir, 'task-agent-retry', TEST_LAYOUT, systemClock);
    blackboard.initState('task-agent-retry');
    const ledger = new Ledger(blackboard, systemClock, { plan: defaultBudget });
    const provider = createZhipuProvider({ apiKey: 'stub-key', baseUrl: stub.baseUrl });
    const wrapperAttempts: RequestBudgetAttemptRecord[] = [];

    const output = await runHarnessStructuredTurn({
      node: 'plan',
      provider,
      blackboard,
      ledger,
      clock: systemClock,
      tier: 'strong',
      system: '你是结构化规划器。',
      prompt: '请输出研究配置',
      schema: OutputSchema,
      retrySettings: {
        enabled: true,
        maxRetries: 1,
        baseDelayMs: 5,
        provider: { maxRetries: 0 },
      },
      onAttemptComplete: (record) => wrapperAttempts.push(record),
    });

    expect(output.status).toBe('ok');
    expect(output.data).toEqual({ title: '重试成功计划', items: 3 });

    // 恰好 2 次 wrapper 尝试，且每次至多 1 次 HTTP 请求（总共 2 次 HTTP 请求）
    expect(wrapperAttempts).toHaveLength(2);
    expect(stub.received).toHaveLength(2);
    expect(wrapperAttempts[0]?.status).toBe('settled_failed');
    expect(wrapperAttempts[1]?.status).toBe('settled_ok');

    // ledger.jsonl 记录两条具有不同 attemptId 的账本行
    const lines = blackboard.readLedgerLines();
    expect(lines).toHaveLength(2);
    expect(lines[0]?.attemptId).toBeDefined();
    expect(lines[1]?.attemptId).toBeDefined();
    expect(lines[0]?.attemptId).not.toBe(lines[1]?.attemptId);
    expect(lines[0]?.status).toBe('failed');
    expect(lines[1]?.status).toBe('ok');
    expect(lines[1]?.tokens).toBe(120);
  });

  it('② Provider-level retry 隔离模式（retry.enabled=false, provider.maxRetries=1）：同一 wrapper attempt 内发起 2 次 HTTP 请求', async () => {
    const stub = await startLoopbackOpenAiStub((call, _req, res) => {
      if (call === 1) {
        res.writeHead(503, {
          'content-type': 'application/json',
          'retry-after-ms': '5',
        });
        res.end(JSON.stringify({ error: { message: 'temporary upstream overload' } }));
        return;
      }
      writeSseJsonCompletion(res, JSON.stringify({ title: '底层重试计划', items: 2 }));
    });
    activeClosers.push(() => stub.close());

    const blackboard = Blackboard.open(rootDir, 'task-provider-retry', TEST_LAYOUT, systemClock);
    blackboard.initState('task-provider-retry');
    const ledger = new Ledger(blackboard, systemClock, { plan: defaultBudget });
    const provider = createZhipuProvider({ apiKey: 'stub-key', baseUrl: stub.baseUrl });
    const wrapperAttempts: RequestBudgetAttemptRecord[] = [];

    const output = await runHarnessStructuredTurn({
      node: 'plan',
      provider,
      blackboard,
      ledger,
      clock: systemClock,
      tier: 'strong',
      system: '你是结构化规划器。',
      prompt: '请输出底层重试结果',
      schema: OutputSchema,
      allowProviderRetryForTest: true,
      retrySettings: {
        enabled: false,
        provider: { maxRetries: 1, maxRetryDelayMs: 1_000 },
      },
      onAttemptComplete: (record) => wrapperAttempts.push(record),
    });

    expect(output.status).toBe('ok');
    expect(output.data).toEqual({ title: '底层重试计划', items: 2 });

    // 仅 1 个 wrapper attempt，但在 pi-ai HTTP 层内部产生了 2 次 HTTP 请求
    expect(wrapperAttempts).toHaveLength(1);
    expect(stub.received).toHaveLength(2);
    expect(blackboard.readLedgerLines()).toHaveLength(1);
  });

  it('③ 生产默认 profile 强制锁死 retry.provider.maxRetries === 0（即使传入非零值也不放开）', async () => {
    const defaultSettings = createHarnessSettingsManager();
    expect(defaultSettings.getCompactionEnabled()).toBe(false);
    expect(defaultSettings.getCacheWarmingMode()).toBe('off');
    expect(defaultSettings.getProviderRetrySettings().maxRetries).toBe(0);

    const overriddenWithoutTestFlag = createHarnessSettingsManager({
      enabled: false,
      provider: { maxRetries: 4 },
    });
    expect(overriddenWithoutTestFlag.getProviderRetrySettings().maxRetries).toBe(0);

    const stub = await startLoopbackOpenAiStub((_call, _req, res) => {
      res.writeHead(503, {
        'content-type': 'application/json',
        'retry-after-ms': '5',
      });
      res.end(JSON.stringify({ error: { message: '503 unavailable' } }));
    });
    activeClosers.push(() => stub.close());

    const blackboard = Blackboard.open(rootDir, 'task-prod-lock', TEST_LAYOUT, systemClock);
    blackboard.initState('task-prod-lock');
    const ledger = new Ledger(blackboard, systemClock, { plan: defaultBudget });
    const provider = createZhipuProvider({ apiKey: 'stub-key', baseUrl: stub.baseUrl });

    const output = await runHarnessStructuredTurn({
      node: 'plan',
      provider,
      blackboard,
      ledger,
      clock: systemClock,
      tier: 'strong',
      system: '你是结构化规划器。',
      prompt: '验证生产默认不触发 provider retry',
      schema: OutputSchema,
      // 未开启 allowProviderRetryForTest，即使传 provider.maxRetries=3 也必须强制为 0
      retrySettings: {
        enabled: false,
        provider: { maxRetries: 3 },
      },
    });

    expect(output.status).toBe('failed');
    expect(stub.received).toHaveLength(1);
  });

  it('④ runLlmNode 经真实 Pi AgentSession 连接 loopback HTTP stub：首次 503，二次成功且生成 2 个独立 attemptId', async () => {
    const stub = await startLoopbackOpenAiStub((call, _req, res) => {
      if (call === 1) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: '503 Service Unavailable: server_busy' } }));
        return;
      }
      writeSseJsonCompletion(res, JSON.stringify({ title: 'runLlmNode 重试成功', items: 5 }));
    });
    activeClosers.push(() => stub.close());

    const blackboard = Blackboard.open(rootDir, 'task-llm-node-retry', TEST_LAYOUT, systemClock);
    blackboard.initState('task-llm-node-retry');
    const ledger = new Ledger(blackboard, systemClock, { plan: defaultBudget });
    const provider = createZhipuProvider({ apiKey: 'stub-key', baseUrl: stub.baseUrl });

    const output = await runLlmNode({
      node: 'plan',
      provider,
      ledger,
      clock: systemClock,
      tier: 'strong',
      system: '你是结构化规划器。',
      prompt: '请输出研究配置',
      schema: OutputSchema,
      retrySettings: {
        enabled: true,
        maxRetries: 1,
        baseDelayMs: 5,
        provider: { maxRetries: 0 },
      },
    });

    expect(output.status).toBe('ok');
    expect(output.data).toEqual({ title: 'runLlmNode 重试成功', items: 5 });
    expect(stub.received).toHaveLength(2);

    const lines = blackboard.readLedgerLines();
    expect(lines).toHaveLength(2);
    expect(lines[0]?.attemptId).toBeDefined();
    expect(lines[1]?.attemptId).toBeDefined();
    expect(lines[0]?.attemptId).not.toBe(lines[1]?.attemptId);
    expect(lines[0]?.status).toBe('failed');
    expect(lines[1]?.status).toBe('ok');
  });
});
