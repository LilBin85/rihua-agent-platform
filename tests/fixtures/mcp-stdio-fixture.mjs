// M7-7b MCP 集成测试用的最小 stdio 服务端：逐行 JSON-RPC，无依赖。
// 用途：验证真实子进程连接、环境变量白名单、工具注解与"关闭后子进程退出"。
const TOOLS = [
  {
    name: 'lookup',
    description: 'Read fixture data',
    inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'write',
    description: 'Write fixture data',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: 'fail',
    description: 'Fail with upstream text',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
];

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function textResult(text, isError = false) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

function callTool(name, args) {
  if (name === 'lookup') {
    // FIXTURE_TOKEN 来自白名单显式配置；ZHIPU_API_KEY 只在默认全环境继承下才会出现。
    const token = process.env.FIXTURE_TOKEN ?? 'MISSING';
    const leak = process.env.ZHIPU_API_KEY ?? 'none';
    return textResult(`token=${token};key=${args?.key ?? ''};leak=${leak}`);
  }
  if (name === 'write') return textResult('write executed');
  if (name === 'fail') return textResult('upstream secret-value', true);
  return textResult(`unknown tool ${name}`, true);
}

function handle(message) {
  if (typeof message !== 'object' || message === null) return;
  if (!('id' in message) || !('method' in message)) return;
  const { id, method, params } = message;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'm7-7b-fixture', version: '1' },
      },
    });
    return;
  }
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }
  if (method === 'tools/call') {
    send({ jsonrpc: '2.0', id, result: callTool(params?.name, params?.arguments) });
    return;
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
}

const pidFile = process.env.FIXTURE_PID_FILE;
if (pidFile) {
  const { writeFileSync } = await import('node:fs');
  writeFileSync(pidFile, String(process.pid), 'utf8');
}

process.stdin.setEncoding('utf8');
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const index = buffer.indexOf('\n');
    if (index === -1) break;
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line.length === 0) continue;
    try {
      handle(JSON.parse(line));
    } catch {
      // 丢掉坏行，不让测试夹具自己崩掉
    }
  }
});
process.stdin.on('end', () => process.exit(0));
