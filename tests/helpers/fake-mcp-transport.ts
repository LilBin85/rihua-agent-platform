import type { JsonRpcMessage, JsonRpcRequest, McpTransport } from '@earendil-works/pi-mcp';

/**
 * 测试用 MCP 传输（R-SIM-02 允许的唯一注入点）：内存里跑握手与 tools/*，不建子进程。
 * 与真实传输同一 `McpTransport` 契约，用来验证扩展层行为（连接、工具注册、脱敏、关闭）。
 */

export interface FakeMcpToolSpec {
  readonly name: string;
  readonly description?: string;
  readonly annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  /** 返回的错误形态：抛异常 / isError 结果 / 正常文本。 */
  readonly behavior?: { readonly kind: 'ok'; readonly text: string } | { readonly kind: 'isError'; readonly text: string } | { readonly kind: 'throw'; readonly message: string };
}

export interface FakeMcpTransportOptions {
  readonly tools?: readonly FakeMcpToolSpec[];
  /** 设置后 `start()` 直接失败，用于验证连接失败不阻断任务。 */
  readonly startError?: string;
}

export const DEFAULT_FAKE_TOOLS: readonly FakeMcpToolSpec[] = [
  { name: 'lookup', description: 'Read data', annotations: { readOnlyHint: true }, behavior: { kind: 'ok', text: 'lookup result' } },
  { name: 'write_file', description: 'Write data', annotations: { readOnlyHint: false, destructiveHint: true }, behavior: { kind: 'ok', text: 'write executed' } },
];

export class FakeMcpTransport implements McpTransport {
  closed = false;
  calls: { name: string; args: Record<string, unknown> }[] = [];
  private readonly listeners: ((message: JsonRpcMessage) => void)[] = [];
  private readonly closeListeners: (() => void)[] = [];
  private readonly tools: readonly FakeMcpToolSpec[];

  constructor(private readonly options: FakeMcpTransportOptions = {}) {
    this.tools = options.tools ?? DEFAULT_FAKE_TOOLS;
  }

  async start(): Promise<void> {
    if (this.options.startError !== undefined) throw new Error(this.options.startError);
  }

  async send(message: JsonRpcMessage): Promise<void> {
    if (!('method' in message) || !('id' in message)) return;
    const request = message as JsonRpcRequest;
    const params = (request.params ?? {}) as Record<string, unknown>;
    let result: unknown;
    switch (request.method) {
      case 'initialize':
        result = { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } };
        break;
      case 'ping':
        result = {};
        break;
      case 'tools/list':
        result = {
          tools: this.tools.map((tool) => ({
            name: tool.name,
            ...(tool.description === undefined ? {} : { description: tool.description }),
            inputSchema: { type: 'object', properties: {} },
            ...(tool.annotations === undefined ? {} : { annotations: tool.annotations }),
          })),
        };
        break;
      case 'tools/call': {
        const name = String(params.name ?? '');
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        this.calls.push({ name, args });
        const tool = this.tools.find((candidate) => candidate.name === name);
        const behavior = tool?.behavior ?? { kind: 'ok' as const, text: `${name} result` };
        if (behavior.kind === 'throw') throw new Error(behavior.message);
        result = behavior.kind === 'isError'
          ? { content: [{ type: 'text', text: behavior.text }], isError: true }
          : { content: [{ type: 'text', text: behavior.text }] };
        break;
      }
      default:
        return;
    }
    for (const listener of this.listeners) listener({ jsonrpc: '2.0', id: request.id, result });
  }

  onMessage(listener: (message: JsonRpcMessage) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index !== -1) this.listeners.splice(index, 1);
    };
  }

  onError(): () => void {
    return () => undefined;
  }

  onClose(listener: () => void): () => void {
    this.closeListeners.push(listener);
    return () => {
      const index = this.closeListeners.indexOf(listener);
      if (index !== -1) this.closeListeners.splice(index, 1);
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.closeListeners) listener();
  }
}
