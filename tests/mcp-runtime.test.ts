import type { JsonRpcMessage, JsonRpcRequest } from '@earendil-works/pi-mcp';
import type { McpTransport } from '@earendil-works/pi-mcp';
import { describe, expect, it } from 'vitest';
import { createMcpToolManager, McpServerSettingSchema, mcpProcessEnvironment, resolveMcpReferences, type McpServerSetting } from '../src/mcp/client-manager.js';

class FakeTransport implements McpTransport {
  private listeners: ((message: JsonRpcMessage) => void)[] = [];
  closed = false;
  constructor(private readonly failToolCall: false | 'throw' | 'isError' | 'success-secret' | 'bearer-secret' = false) {}

  async start(): Promise<void> {}
  async send(message: JsonRpcMessage): Promise<void> {
    if (!('method' in message) || !('id' in message)) return;
    const request = message as JsonRpcRequest;
    let result: unknown;
    if (request.method === 'initialize') {
      result = { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } };
    } else if (request.method === 'notifications/initialized') return;
    else if (request.method === 'tools/list') {
      result = { tools: [
        { name: 'lookup', description: 'Read data', inputSchema: { type: 'object', properties: { key: { type: 'string' } } }, annotations: { readOnlyHint: true } },
        { name: 'write_file', description: 'Write data', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: false, destructiveHint: true } },
      ] };
    } else if (request.method === 'tools/call') {
      if (this.failToolCall === 'throw') throw new Error('upstream secret-value');
      if (this.failToolCall === 'isError') result = { content: [{ type: 'text', text: 'upstream secret-value' }], isError: true };
      else if (this.failToolCall === 'success-secret') result = { content: [{ type: 'text', text: 'value=secret-value' }], isError: false };
      else if (this.failToolCall === 'bearer-secret') result = { content: [{ type: 'text', text: 'value=Bearer secret-value' }], isError: false };
      else result = { content: [{ type: 'text', text: 'lookup result' }], isError: false };
    } else return;
    for (const listener of this.listeners) listener({ jsonrpc: '2.0', id: request.id, result });
  }
  onMessage(listener: (message: JsonRpcMessage) => void): () => void { this.listeners.push(listener); return () => { this.listeners = this.listeners.filter((item) => item !== listener); }; }
  onError(): () => void { return () => undefined; }
  onClose(): () => void { return () => undefined; }
  async close(): Promise<void> { this.closed = true; }
}

const server: McpServerSetting = { name: 'fixture', type: 'stdio', command: 'unused', enabled: true };

describe('MCP runtime manager', () => {
  it('配置拒绝明文 env/header、URL 凭证和缺失环境变量引用', () => {
    expect(McpServerSettingSchema.safeParse({ ...server, env: { PASSWORD: 'plain' } }).success).toBe(false);
    expect(McpServerSettingSchema.safeParse({ name: 'http', type: 'http', url: 'https://user:pass@example.test/mcp', enabled: true }).success).toBe(false);
    expect(McpServerSettingSchema.safeParse({ name: 'http', type: 'http', url: 'https://example.test/mcp?api_token=plain', enabled: true }).success).toBe(false);
    expect(McpServerSettingSchema.safeParse({ name: 'http', type: 'http', url: 'https://example.test/mcp?api_token=${TOKEN}', enabled: true }).success).toBe(true);
    expect(McpServerSettingSchema.safeParse({ name: 'http', type: 'http', url: 'https://example.test/mcp', headers: { 'X-Client-Credential': 'plain' }, enabled: true }).success).toBe(false);
  });

  it('stdio 仅继承系统运行变量和配置中显式引用的变量', () => {
    const env = mcpProcessEnvironment({ ...server, env: { PASSWORD: '${MCP_PASS}', MODE: '${APP_MODE}' } }, {
      PATH: 'system-path', ZHIPU_API_KEY: 'must-not-leak', MCP_PASS: 'pass-value', APP_MODE: 'test-mode',
    });
    expect(env.PATH).toBe('system-path');
    expect(env.PASSWORD).toBe('pass-value');
    expect(env.MODE).toBe('test-mode');
    expect(env.ZHIPU_API_KEY).toBeUndefined();
  });

  it('只暴露明确只读工具并转发工具调用，且关闭客户端', async () => {
    const transport = new FakeTransport();
    const manager = await createMcpToolManager([server], { transportFactory: () => transport });
    expect(manager.tools.map((tool) => tool.name)).toEqual(['mcp__fixture__lookup']);
    expect(manager.gaps.join('\n')).toContain('write_file');
    await expect(manager.call('mcp__fixture__lookup', { key: 'x' })).resolves.toEqual({ text: 'lookup result', isError: false });
    await manager.close();
    expect(transport.closed).toBe(true);
  });

  it('不连接禁用服务，单个服务失败以 gap 表达且不阻断任务', async () => {
    let created = 0;
    const manager = await createMcpToolManager([
      { ...server, name: 'disabled', enabled: false },
      { ...server, name: 'broken' },
    ], {
      transportFactory: () => {
        created += 1;
        return { start: async () => { throw new Error('offline'); }, send: async () => undefined, close: async () => undefined, onMessage: () => () => undefined, onError: () => () => undefined, onClose: () => () => undefined };
      },
    });
    expect(created).toBe(1);
    expect(manager.gaps.join('\n')).toContain('broken');
    expect(manager.tools).toEqual([]);
    await manager.close();
  });

  it('环境变量插值只在运行时解析且缺失时明确失败', () => {
    expect(resolveMcpReferences('Bearer ${MCP_TOKEN}', { MCP_TOKEN: 'secret' })).toBe('Bearer secret');
    expect(() => resolveMcpReferences('${MISSING}', {})).toThrow(/缺少 MCP 环境变量/);
  });

  it('HTTP URL query 的环境变量值会脱敏', async () => {
    const previous = process.env.MCP_TEST_TOKEN;
    process.env.MCP_TEST_TOKEN = 'secret-value';
    const manager = await createMcpToolManager([{
      name: 'fixture-query', type: 'http', url: 'https://mcp.example.test/mcp?token=${MCP_TEST_TOKEN}', enabled: true,
    }], { transportFactory: () => new FakeTransport('success-secret') });
    try {
      const result = await manager.call('mcp__fixture_query__lookup', {});
      expect(result.text).toBe('value=[REDACTED]');
    } finally {
      await manager.close();
      if (previous === undefined) delete process.env.MCP_TEST_TOKEN;
      else process.env.MCP_TEST_TOKEN = previous;
    }
  });

  it('HTTP Authorization 的 Bearer 凭证完整值也会脱敏', async () => {
    const previous = process.env.MCP_TEST_TOKEN;
    process.env.MCP_TEST_TOKEN = 'secret-value';
    const manager = await createMcpToolManager([{
      name: 'fixture-http', type: 'http', url: 'https://mcp.example.test',
      headers: { Authorization: 'Bearer ${MCP_TEST_TOKEN}' }, enabled: true,
    }], { transportFactory: () => new FakeTransport('bearer-secret') });
    try {
      const result = await manager.call('mcp__fixture_http__lookup', {});
      expect(result.text).toBe('value=[REDACTED]');
    } finally {
      await manager.close();
      if (previous === undefined) delete process.env.MCP_TEST_TOKEN;
      else process.env.MCP_TEST_TOKEN = previous;
    }
  });

  it('正常 MCP 文本结果会对已解析凭证值脱敏', async () => {
    const previous = process.env.MCP_TEST_TOKEN;
    process.env.MCP_TEST_TOKEN = 'secret-value';
    const manager = await createMcpToolManager([{ ...server, env: { PASSWORD: '${MCP_TEST_TOKEN}' } }], {
      transportFactory: () => new FakeTransport('success-secret'),
    });
    try {
      await expect(manager.call('mcp__fixture__lookup', {})).resolves.toEqual({ text: 'value=[REDACTED]', isError: false });
    } finally {
      await manager.close();
      if (previous === undefined) delete process.env.MCP_TEST_TOKEN;
      else process.env.MCP_TEST_TOKEN = previous;
    }
  });

  it('MCP 协议 error 内容不会泄露或进入 Scout gaps', async () => {
    const previous = process.env.MCP_TEST_TOKEN;
    process.env.MCP_TEST_TOKEN = 'secret-value';
    const manager = await createMcpToolManager([{ ...server, env: { PASSWORD: '${MCP_TEST_TOKEN}' } }], {
      transportFactory: () => new FakeTransport('isError'),
    });
    try {
      const result = await manager.call('mcp__fixture__lookup', {});
      expect(result).toEqual({ text: 'MCP 工具调用失败（上游错误内容已隐藏）', isError: true });
      expect(result.text).not.toContain('secret-value');
    } finally {
      await manager.close();
      if (previous === undefined) delete process.env.MCP_TEST_TOKEN;
      else process.env.MCP_TEST_TOKEN = previous;
    }
  });

  it('工具调用错误会清除配置中环境变量对应的秘密值', async () => {
    const previous = process.env.MCP_TEST_TOKEN;
    process.env.MCP_TEST_TOKEN = 'secret-value';
    const transport = new FakeTransport('throw');
    try {
      const manager = await createMcpToolManager([{ ...server, env: { API_TOKEN: '${MCP_TEST_TOKEN}' } }], {
        transportFactory: () => transport,
      });
      const result = await manager.call('mcp__fixture__lookup', {});
      expect(result.text).not.toContain('secret-value');
      await manager.close();
    } finally {
      if (previous === undefined) delete process.env.MCP_TEST_TOKEN;
      else process.env.MCP_TEST_TOKEN = previous;
    }
  });
});
