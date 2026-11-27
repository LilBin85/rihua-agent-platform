import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DefaultResourceLoader,
  SessionManager,
  createAgentSession,
  createCodemodeExtension,
} from '@earendil-works/pi-coding-agent';
import type { ExtensionFactory, ToolInfo } from '@earendil-works/pi-coding-agent';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type Tool,
  type ToolCall,
} from '@earendil-works/pi-ai';
import { createDeterministicHarnessRuntime } from '../src/core/harness/model-runtime.js';
import { createHarnessSettingsManager } from '../src/core/harness/structured-turn.js';
import {
  createRihuaMcpExtension,
  McpServerSettingSchema,
  mcpProcessEnvironment,
  redactMcpText,
  resolveMcpReferences,
  toMcpServerEntry,
  type McpServerSetting,
} from '../src/mcp/client-manager.js';
import { FakeMcpTransport } from './helpers/fake-mcp-transport.js';

const FIXTURE_SERVER = path.resolve(import.meta.dirname, 'fixtures', 'mcp-stdio-fixture.mjs');
const stdioServer: McpServerSetting = { name: 'fixture', type: 'stdio', command: 'unused', enabled: true };

function assistantWithToolCall(model: Model<Api>, call: ToolCall): AssistantMessage {
  return {
    role: 'assistant',
    content: [call],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'toolUse',
    timestamp: Date.now(),
  };
}

function textMessage(model: Model<Api>, text: string): AssistantMessage {
  return {
    ...assistantWithToolCall(model, { type: 'toolCall', id: 'unused', name: 'codemode', arguments: {} }),
    content: [{ type: 'text', text }],
    stopReason: 'stop',
  };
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
    stream.push({ type: 'done', reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop', message });
    stream.end(message);
  });
  return stream;
}

function toolResultText(messages: readonly { role: string; content?: unknown }[]): string {
  return messages
    .filter((message) => message.role === 'toolResult')
    .map((message) => (Array.isArray(message.content) ? message.content : []))
    .flat()
    .map((block) => (typeof block === 'object' && block !== null && 'text' in block ? String(block.text) : ''))
    .join('\n');
}

async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return predicate();
}

function isProcessGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

describe('M7-7b MCP 配置与凭证边界', () => {
  it('拒绝明文 env/header、URL 凭证与未引用的 query 参数', () => {
    expect(McpServerSettingSchema.safeParse({ ...stdioServer, env: { PASSWORD: 'plain' } }).success).toBe(false);
    expect(McpServerSettingSchema.safeParse({ name: 'http', type: 'http', url: 'https://user:pass@example.test/mcp', enabled: true }).success).toBe(false);
    expect(McpServerSettingSchema.safeParse({ name: 'http', type: 'http', url: 'https://example.test/mcp?api_token=plain', enabled: true }).success).toBe(false);
    expect(McpServerSettingSchema.safeParse({ name: 'http', type: 'http', url: 'https://example.test/mcp?api_token=${TOKEN}', enabled: true }).success).toBe(true);
    expect(McpServerSettingSchema.safeParse({ name: 'http', type: 'http', url: 'https://example.test/mcp', headers: { 'X-Client-Credential': 'plain' }, enabled: true }).success).toBe(false);
  });

  it('stdio 仅继承系统运行变量和配置中显式引用的变量', () => {
    const env = mcpProcessEnvironment({ ...stdioServer, env: { PASSWORD: '${MCP_PASS}', MODE: '${APP_MODE}' } }, {
      PATH: 'system-path', ZHIPU_API_KEY: 'must-not-leak', MCP_PASS: 'pass-value', APP_MODE: 'test-mode',
    });
    expect(env.PATH).toBe('system-path');
    expect(env.PASSWORD).toBe('pass-value');
    expect(env.MODE).toBe('test-mode');
    expect(env.ZHIPU_API_KEY).toBeUndefined();
  });

  it('环境变量插值只在运行时解析且缺失时明确失败', () => {
    expect(resolveMcpReferences('Bearer ${MCP_TOKEN}', { MCP_TOKEN: 'secret' })).toBe('Bearer secret');
    expect(() => resolveMcpReferences('${MISSING}', {})).toThrow(/缺少 MCP 环境变量/);
  });

  it('映射为 Pi mcpServers 条目：codemode 曝光、10s 超时、不落盘', () => {
    const entry = toMcpServerEntry({ ...stdioServer, description: '本机只读数据源' });
    expect(entry.name).toBe('fixture');
    expect(entry.scope).toBe('extension');
    expect(entry.config).toMatchObject({ type: 'stdio', command: 'unused', enabled: true, exposure: 'codemode', timeout: 10, description: '本机只读数据源' });
    const http = toMcpServerEntry({ name: 'docs', type: 'http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer ${DOCS_TOKEN}' }, enabled: false });
    expect(http.config).toMatchObject({ type: 'http', enabled: false, exposure: 'codemode', timeout: 10 });
  });

  it('对已解析凭证值脱敏（含 Authorization 整段值）', () => {
    const env = { MCP_TOKEN: 'secret-value' };
    expect(redactMcpText('value=secret-value', { ...stdioServer, env: { PASSWORD: '${MCP_TOKEN}' } }, env)).toBe('value=[REDACTED]');
    expect(redactMcpText('value=Bearer secret-value', {
      name: 'http', type: 'http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer ${MCP_TOKEN}' }, enabled: true,
    }, env)).toBe('value=[REDACTED]');
    expect(redactMcpText('nothing to hide', stdioServer, env)).toBe('nothing to hide');
  });

  it('静态缺口：非法配置、缺环境变量、命名空间冲突都显式报出', () => {
    const extension = createRihuaMcpExtension({
      servers: [
        { name: 'bad', type: 'stdio', command: 'unused', env: { PASSWORD: 'plain' }, enabled: true } as unknown as McpServerSetting,
        { name: 'missing', type: 'stdio', command: 'unused', env: { TOKEN: '${M7_7B_ABSENT_TOKEN}' }, enabled: true },
        { name: 'dup-a', type: 'stdio', command: 'unused', enabled: true },
        { name: 'dup_a', type: 'stdio', command: 'unused', enabled: true },
      ],
      logPath: path.join(os.tmpdir(), 'm7-7b-unused-mcp.log'),
    });
    expect(extension.gaps.join('\n')).toContain('MCP 配置无效：bad');
    expect(extension.gaps.join('\n')).toContain('缺少 MCP 环境变量：M7_7B_ABSENT_TOKEN');
    expect(extension.gaps.join('\n')).toContain('命名空间冲突');
    // dup-a 先到，dup_a 因同名命名空间被剔除；enabled=false 的服务不占位。
    expect(extension.serverNamespaces.map((item) => item.server)).toEqual(['dup-a']);
  });
});

describe('M7-7b MCP 扩展：真实 stdio 子进程 + codemode 曝光', () => {
  let rootDir: string;
  let pidFile: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-7b-mcp-'));
    pidFile = path.join(rootDir, 'fixture.pid');
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it(
    '工具不声明给模型、只能从 codemode 脚本调用，且关闭后子进程退出',
    async () => {
      process.env.FIXTURE_TOKEN = 'secret-value';
      process.env.ZHIPU_API_KEY = 'must-not-leak';
      process.env.FIXTURE_PID_FILE = pidFile;
      const mcp = createRihuaMcpExtension({
        servers: [{
          name: 'fixture',
          type: 'stdio',
          command: process.execPath,
          args: [FIXTURE_SERVER],
          env: { FIXTURE_TOKEN: '${FIXTURE_TOKEN}', FIXTURE_PID_FILE: '${FIXTURE_PID_FILE}' },
          enabled: true,
        }],
        logPath: path.join(rootDir, 'mcp.log'),
      });
      expect(mcp.gaps).toEqual([]);

      const capturedRequests: (readonly Tool[])[] = [];
      const capturedTools: ToolInfo[][] = [];
      const runtime = await createDeterministicHarnessRuntime({
        providerId: 'mcp-fixture',
        zeroCostModels: true,
        responder: ({ model, callIndex, prompt }) => {
          capturedRequests.push(prompt.tools);
          if (callIndex > 1) return streamOf(model, textMessage(model, '采集完成'));
          return streamOf(model, assistantWithToolCall(model, {
            type: 'toolCall',
            id: 'call-codemode',
            name: 'codemode',
            arguments: {
              code: [
                "const out = await tools.mcp__fixture__lookup({ key: 'x' });",
                "return typeof out === 'string' ? out : JSON.stringify(out);",
              ].join('\n'),
            },
          }));
        },
      });

      const capture: ExtensionFactory = (pi) => {
        pi.on('tool_call', () => {
          capturedTools.push(pi.getAllTools());
          return undefined;
        });
      };

      const settingsManager = createHarnessSettingsManager();
      const resourceLoader = new DefaultResourceLoader({
        cwd: rootDir,
        agentDir: rootDir,
        settingsManager,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPromptOverride: () => '采集 agent：用 codemode 脚本调用只读外部工具。',
        appendSystemPromptOverride: () => [],
        extensionFactories: [mcp.extension, createCodemodeExtension({ models: false, mode: 'on' }), capture],
      });
      await resourceLoader.reload();

      const sessionDir = path.join(rootDir, 'sessions');
      fs.mkdirSync(sessionDir, { recursive: true });
      const { session } = await createAgentSession({
        cwd: rootDir,
        modelRuntime: runtime.modelRuntime,
        ...runtime.getModelForTier('cheap'),
        tools: ['codemode'],
        resourceLoader,
        settingsManager,
        sessionManager: SessionManager.open(path.join(sessionDir, 'mcp.jsonl'), sessionDir, rootDir),
      });

      let pid = 0;
      try {
        session.agent.toolExecution = 'sequential';
        session.setAutoCompactionEnabled(false);
        await session.bindExtensions({});
        await session.prompt('请读取外部数据。', { expandPromptTemplates: false });
        expect(await waitFor(() => fs.existsSync(pidFile), 5_000)).toBe(true);
        pid = Number(fs.readFileSync(pidFile, 'utf8'));
        expect(pid).toBeGreaterThan(0);
      } finally {
        await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
        session.dispose();
        delete process.env.FIXTURE_TOKEN;
        delete process.env.ZHIPU_API_KEY;
        delete process.env.FIXTURE_PID_FILE;
      }

      // 校验 node: 子进程只拿到白名单环境；凭证值脱敏；MCP 工具本身不对模型声明
      const resultText = toolResultText(session.messages);
      expect(resultText).toContain('Script completed');
      expect(resultText).toContain('token=[REDACTED]');
      expect(resultText).toContain('key=x');
      expect(resultText).toContain('leak=none');
      expect(capturedRequests.length).toBeGreaterThan(0);
      const declared = capturedRequests.flat().map((tool) => tool.name);
      expect(declared).toContain('codemode');
      expect(declared).not.toContain('mcp__fixture__lookup');

      // 注册态：codemode 曝光（deferred），注解保留服务端自报的 readOnlyHint
      const registered = capturedTools.flat();
      const lookup = registered.find((tool) => tool.name === 'mcp__fixture__lookup');
      const writeTool = registered.find((tool) => tool.name === 'mcp__fixture__write');
      expect(lookup?.exposure).toBe('deferred');
      expect(lookup?.annotations?.readOnlyHint).toBe(true);
      expect(writeTool?.annotations?.destructiveHint).toBe(true);

      // 关闭语义：session_shutdown 后 stdio 子进程必须退出（否则 CLI 进程被吊住）
      expect(await waitFor(() => isProcessGone(pid), 10_000)).toBe(true);
    },
    60_000,
  );

  it('连接失败只体现为"该服务没有工具"，不阻断会话', async () => {
    const transport = new FakeMcpTransport({ startError: 'offline' });
    const mcp = createRihuaMcpExtension({
      servers: [{ ...stdioServer, name: 'broken' }],
      logPath: path.join(rootDir, 'mcp.log'),
      transportFactory: () => transport,
    });
    const settingsManager = createHarnessSettingsManager();
    const runtime = await createDeterministicHarnessRuntime({
      providerId: 'mcp-broken',
      zeroCostModels: true,
      responder: ({ model }) => streamOf(model, textMessage(model, '没有外部数据也继续')),
    });
    const resourceLoader = new DefaultResourceLoader({
      cwd: rootDir, agentDir: rootDir, settingsManager,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      systemPromptOverride: () => '采集 agent。',
      appendSystemPromptOverride: () => [],
      extensionFactories: [mcp.extension],
    });
    await resourceLoader.reload();
    const sessionDir = path.join(rootDir, 'sessions-2');
    fs.mkdirSync(sessionDir, { recursive: true });
    const { session } = await createAgentSession({
      cwd: rootDir, modelRuntime: runtime.modelRuntime, ...runtime.getModelForTier('cheap'),
      tools: ['list_reviews'], resourceLoader, settingsManager,
      sessionManager: SessionManager.open(path.join(sessionDir, 'broken.jsonl'), sessionDir, rootDir),
    });
    try {
      await session.bindExtensions({});
      await session.prompt('开始。', { expandPromptTemplates: false });
    } finally {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      session.dispose();
    }
    expect(session.agent.state.errorMessage).toBeUndefined();
    expect(toolResultText(session.messages)).toBe('');
  });

  it('上游 isError 正文被隐藏为固定文案', async () => {
    const transport = new FakeMcpTransport({
      tools: [{ name: 'fail', description: 'Fail', annotations: { readOnlyHint: true }, behavior: { kind: 'isError', text: 'upstream secret-value' } }],
    });
    const mcp = createRihuaMcpExtension({
      servers: [{ ...stdioServer, name: 'errors' }],
      logPath: path.join(rootDir, 'mcp.log'),
      transportFactory: () => transport,
    });
    const runtime = await createDeterministicHarnessRuntime({
      providerId: 'mcp-error',
      zeroCostModels: true,
      responder: ({ model, callIndex }) => {
        if (callIndex > 1) return streamOf(model, textMessage(model, '结束'));
        return streamOf(model, assistantWithToolCall(model, {
          type: 'toolCall', id: 'call-err', name: 'codemode',
          arguments: { code: "await tools.mcp__errors__fail({});\nreturn 'called';" },
        }));
      },
    });
    const settingsManager = createHarnessSettingsManager();
    const resourceLoader = new DefaultResourceLoader({
      cwd: rootDir, agentDir: rootDir, settingsManager,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      systemPromptOverride: () => '采集 agent。',
      appendSystemPromptOverride: () => [],
      extensionFactories: [mcp.extension, createCodemodeExtension({ models: false, mode: 'on' })],
    });
    await resourceLoader.reload();
    const sessionDir = path.join(rootDir, 'sessions-3');
    fs.mkdirSync(sessionDir, { recursive: true });
    const { session } = await createAgentSession({
      cwd: rootDir, modelRuntime: runtime.modelRuntime, ...runtime.getModelForTier('cheap'),
      tools: ['codemode'], resourceLoader, settingsManager,
      sessionManager: SessionManager.open(path.join(sessionDir, 'errors.jsonl'), sessionDir, rootDir),
    });
    try {
      session.agent.toolExecution = 'sequential';
      await session.bindExtensions({});
      await session.prompt('调用失败工具。', { expandPromptTemplates: false });
    } finally {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      session.dispose();
    }
    const resultText = toolResultText(session.messages);
    expect(resultText).not.toContain('upstream secret-value');
    expect(resultText).toContain('MCP 工具调用失败（上游错误内容已隐藏）');
    // 协议层确实被调用过（不是根本没发请求）
    expect(transport.calls.map((call) => call.name)).toEqual(['fail']);
  });
});
