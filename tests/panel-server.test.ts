import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Blackboard } from '../src/core/blackboard.js';
import { acquireTaskRunLockSync } from '../src/core/harness/task-lock.js';
import type { PipelineLayout } from '../src/core/pipeline.js';
import {
  acquireSessionLockSync,
  appendSessionTurn,
  beginSessionTurn,
  readSessionTurns,
  SESSION_TURNS_FILE,
} from '../src/core/session.js';
import { createPanelServer, startPanelServer } from '../src/panel/server.js';
import { readMetricUsage } from '../src/panel/workbench.js';
import { SUPERVISOR_LAYOUT, SUPERVISOR_NODE_BUDGETS } from '../src/supervisor/constants.js';
import { fakeClock } from './helpers/clock.js';

const BUSINESS_SESSIONS_DIR = '_sessions';

/** 历史兼容用例使用的最小本地布局（不依赖已废弃的 pipelines/ 与 core/routing）。 */
const LEGACY_RIHUA_LAYOUT: PipelineLayout = {
  initialState: 'INIT',
  terminalStates: ['DONE', 'CLARIFYING', 'FAILED'],
  taskSubdirs: ['raw', 'analysis', 'design', 'review', 'memory', 'sessions'],
  nodeWriteDir: {
    plan: '.',
    scout: 'raw',
    analyst: 'analysis',
    designer: 'design',
    critic: 'review',
    memory: 'memory',
  },
};

const LEGACY_ROUTE_LAYOUT: PipelineLayout = {
  initialState: 'INIT',
  terminalStates: ['DONE', 'CLARIFYING', 'FAILED'],
  taskSubdirs: ['route'],
  nodeWriteDir: { route: 'route' },
};

/** 面板后端（M5-5 + M9-4 进程内直连 Supervisor）：只读接口、SSE 推帧、路径穿越拒绝、发起任务、数据中台。 */

describe('panel 后端（M5-5）', () => {
  let rootDir: string;
  let distDir: string;
  let settingsFile: string;
  let server: http.Server;
  let baseUrl: string;
  let blackboard: Blackboard;

  beforeEach(async () => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-panel-'));
    distDir = path.join(rootDir, 'no-dist');
    settingsFile = path.join(rootDir, 'settings', 'agent-settings.json');
    blackboard = Blackboard.open(rootDir, 'task-1', SUPERVISOR_LAYOUT, fakeClock());
    blackboard.initState('task-1', { pipeline: 'supervisor' });
    blackboard.saveBudgets(SUPERVISOR_NODE_BUDGETS);
    blackboard.writeFile('supervisor', 'final-response.md', '# 演示\n');
    blackboard.appendEvent({
      v: 1,
      ts: new Date(0).toISOString(),
      name: 'state.transition',
      taskId: 'task-1',
      from: 'INIT',
      to: 'RUNNING',
      guards: { status: true, budget: true, schema: true, wallclock: true },
      reason: '开始执行 Supervisor 主控调度',
    });

    server = createPanelServer({ rootDir, distDir, pollIntervalMs: 20, settingsFile });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    // SSE 是长连接：测试结束时若客户端还挂着，server.close() 会一直等到钩子超时。
    // closeAllConnections 主动断开所有连接，是 Node 18+ 处理该场景的标准做法。
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('任务列表与快照可用', async () => {
    const list = (await (await fetch(`${baseUrl}/api/tasks`)).json()) as { tasks: { taskId: string }[] };
    expect(list.tasks.map((task) => task.taskId)).toEqual(['task-1']);

    const snapshot = (await (await fetch(`${baseUrl}/api/tasks/task-1`)).json()) as {
      state: string;
      pipeline: string;
      events: unknown[];
      usage: { node: string; limit: { tokens: number } | null }[];
    };
    expect(snapshot.state).toBe('INIT');
    expect(snapshot.pipeline).toBe('supervisor');
    expect(snapshot.events).toHaveLength(1);
    expect(snapshot.usage.find((item) => item.node === 'supervisor')?.limit?.tokens).toBe(
      SUPERVISOR_NODE_BUDGETS.supervisor?.tokens,
    );
  });

  it('快照携带输入/输出 tokens 与缓存命中率（无数据时为 null）', async () => {
    blackboard.appendLedgerLine({
      ts: new Date(0).toISOString(),
      node: 'supervisor',
      type: 'llm',
      name: 'supervisor.complete',
      tokens: 1_000,
      costCNY: 0.02,
      latencyMs: 5,
      status: 'ok',
      cacheRead: 100,
      inputTokens: 800,
      outputTokens: 100,
    });
    const snapshot = (await (await fetch(`${baseUrl}/api/tasks/task-1`)).json()) as {
      globalUsage: { inputTokens: number; outputTokens: number; cacheRead: number; cacheHitRate: number | null };
    };
    expect(snapshot.globalUsage.inputTokens).toBe(800);
    expect(snapshot.globalUsage.outputTokens).toBe(100);
    expect(snapshot.globalUsage.cacheRead).toBe(100);
    expect(snapshot.globalUsage.cacheHitRate).toBeCloseTo(100 / 900);
  });

  it('产物读取与路径穿越拒绝', async () => {
    const ok = await fetch(`${baseUrl}/api/tasks/task-1/artifact?path=final-response.md`);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain('演示');

    const traversal = await fetch(`${baseUrl}/api/tasks/task-1/artifact?path=../../package.json`);
    expect(traversal.status).toBe(400);

    // M7-5：任务内原始 transcript 不作为产物预览（HTTP 400，不是 404/500）
    const transcript = await fetch(
      `${baseUrl}/api/tasks/task-1/artifact?path=${encodeURIComponent('sessions/supervisor/r1-x.jsonl')}`,
    );
    expect(transcript.status).toBe(400);
  });

  it('未知任务返回 404，未构建前端给出指引', async () => {
    expect((await fetch(`${baseUrl}/api/tasks/missing`)).status).toBe(404);

    const index = await fetch(`${baseUrl}/`);
    expect(index.status).toBe(404);
    expect(await index.text()).toContain('pnpm panel:build');
  });

  it('前端已构建：首页可取，缺失静态资源明确 404 而不是回退成 HTML', async () => {
    fs.mkdirSync(path.join(distDir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<html>panel</html>\n', 'utf8');

    const index = await fetch(`${baseUrl}/`);
    expect(index.status).toBe(200);
    expect(await index.text()).toContain('panel');

    const missing = await fetch(`${baseUrl}/assets/missing.js`);
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain('静态资源不存在');
  });

  it('SSE：连接推快照，追加事件后推新帧', async () => {
    const controller = new AbortController();
    const response = await fetch(`${baseUrl}/api/tasks/task-1/stream`, { signal: controller.signal });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();

    const first = decoder.decode((await reader.read()).value);
    expect(first).toContain('"events"');
    expect(first).toContain('开始执行 Supervisor 主控调度');

    blackboard.appendEvent({
      v: 1,
      ts: new Date(1).toISOString(),
      name: 'state.transition',
      taskId: 'task-1',
      from: 'RUNNING',
      to: 'DONE',
      guards: { status: true, budget: true, schema: true, wallclock: true },
      reason: '任务完成',
    });

    const nextFrame = await Promise.race([
      reader.read().then((chunk) => decoder.decode(chunk.value)),
      new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 2_000)),
    ]);
    controller.abort();
    expect(nextFrame).toContain('任务完成');
  });

  it('M7-6 SSE：仅追加 trace.jsonl 时也触发推送新快照帧', async () => {
    const controller = new AbortController();
    const response = await fetch(`${baseUrl}/api/tasks/task-1/stream`, { signal: controller.signal });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();

    const first = decoder.decode((await reader.read()).value);
    expect(first).toContain('"trace":[]');

    blackboard.appendTrace({
      schemaVersion: 1,
      ts: new Date(2).toISOString(),
      taskId: 'task-1',
      node: 'review-scout',
      runId: 'run-sse',
      round: 1,
      kind: 'tool.end',
      toolCallId: 'tc-1',
      toolName: 'list_reviews',
      executed: true,
      durationMs: 42,
      isError: false,
      resultBytes: 256,
    });

    const nextFrame = await Promise.race([
      reader.read().then((chunk) => decoder.decode(chunk.value)),
      new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 2_000)),
    ]);
    controller.abort();
    expect(nextFrame).toContain('"kind":"tool.end"');
    expect(nextFrame).toContain('list_reviews');
  });

  it('M7-6：GET /api/tasks/:id/sessions 返回安全元数据且不含原文，未知任务 404，/artifact 仍 400', async () => {
    expect((await fetch(`${baseUrl}/api/tasks/missing-task/sessions`)).status).toBe(404);

    const { sessionFile } = blackboard.sessionFileFor('supervisor', 1, 'run-meta');
    fs.writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: 'session', version: 3, id: 's-1', timestamp: '2026-11-27T02:00:00.000Z', cwd: '/host/private' }),
        JSON.stringify({ type: 'message', id: 'm-1', parentId: null, timestamp: '2026-11-27T02:00:01.000Z', message: { role: 'user', content: '敏感提示词内容', timestamp: 1 } }),
      ].join('\n') + '\n',
      'utf8',
    );

    const res = await fetch(`${baseUrl}/api/tasks/task-1/sessions`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      taskId: string;
      sessions: { node: string; fileName: string; entryCount: number; messageCount: number }[];
    };
    expect(body.taskId).toBe('task-1');
    expect(body.sessions).toHaveLength(1);
    expect(body.sessions[0]).toMatchObject({
      node: 'supervisor',
      fileName: 'r1-run-meta.jsonl',
      entryCount: 1,
      messageCount: 1,
    });
    expect(JSON.stringify(body)).not.toContain('敏感提示词内容');
    expect(JSON.stringify(body)).not.toContain('/host/private');

    const preview = await fetch(
      `${baseUrl}/api/tasks/task-1/artifact?path=${encodeURIComponent('sessions/supervisor/r1-run-meta.jsonl')}`,
    );
    expect(preview.status).toBe(400);
  });

  it('SSE：任务目录还没出现时挂起等待，出现后推首帧（不能 404）', async () => {
    const lateId = 'late-task-efgh5678';
    const controller = new AbortController();
    const response = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(lateId)}/stream`, {
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');

    const reader = response.body!.getReader();
    const decoder = new TextDecoder();

    // 目录出现的时刻到了：建任务并落一个事件
    const late = Blackboard.open(rootDir, lateId, LEGACY_RIHUA_LAYOUT, fakeClock());
    late.initState(lateId, { pipeline: 'chatbi' });
    late.appendEvent({
      v: 1,
      ts: new Date(0).toISOString(),
      name: 'state.transition',
      taskId: lateId,
      from: 'ASKED',
      to: 'UNDERSTANDING',
      guards: { status: true, budget: true, schema: true, wallclock: true },
      reason: '开始解析问题',
    });

    // 服务端会先发一个 `: connected` 注释帧（让客户端尽快拿到响应头），
    // 跳过它继续读，直到读到真正的 data 帧
    let frame = '';
    const deadline = Date.now() + 4_000;
    while (!frame.includes('data:') && Date.now() < deadline) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 500)),
      ]);
      if (chunk === null || chunk.done === true) {
        // 还没到，等一下再读（服务端轮询）
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      frame += decoder.decode(chunk.value);
    }
    expect(frame).toContain('开始解析问题');

    // 先取消读取（释放 body），再断开；否则 server.close() 会一直等这条长连接
    await reader.cancel().catch(() => {});
    controller.abort();
    // 主动销毁服务端这一侧的连接，避免 afterEach 的 server.close 等待
    server.closeAllConnections();
    await new Promise((resolve) => setTimeout(resolve, 100));
  });

  it('startPanelServer 在指定端口可用', async () => {
    const other = await startPanelServer({ rootDir, distDir, port: 0 });
    const address = other.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${address.port}/api/tasks`);
    expect(response.status).toBe(200);
    await new Promise<void>((resolve) => other.close(() => resolve()));
  });

  it('真实端到端：POST /api/dispatch (dryRun=true) 进程内直调 runSupervisorTask 并经 SSE 收到 DONE 快照帧', async () => {
    const res = await fetch(`${baseUrl}/api/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: '2025年洗衣凝珠销量是多少', dryRun: true }),
    });
    expect(res.status).toBe(200);
    const dispatched = (await res.json()) as { taskId: string; dryRun: boolean; pid?: unknown };
    expect(dispatched.dryRun).toBe(true);
    expect(dispatched.pid).toBeUndefined();
    expect(dispatched.taskId).toMatch(/-\w{8}$/);

    const controller = new AbortController();
    const sse = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(dispatched.taskId)}/stream`, {
      signal: controller.signal,
    });
    expect(sse.status).toBe(200);
    const reader = sse.body!.getReader();
    const decoder = new TextDecoder();

    let buffer = '';
    let doneSnapshot: { state: string; pipeline: string | null } | null = null;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && doneSnapshot === null) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_000)),
      ]);
      if (chunk === null) continue;
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue;
          try {
            const parsed = JSON.parse(line.slice(5).trim()) as {
              state: string;
              pipeline: string | null;
            };
            if (parsed.state === 'DONE' || parsed.state === 'FAILED') {
              doneSnapshot = parsed;
            }
          } catch {
            // 忽略半行或非 JSON 数据
          }
        }
      }
    }

    await reader.cancel().catch(() => {});
    controller.abort();

    expect(doneSnapshot).not.toBeNull();
    expect(doneSnapshot?.state).toBe('DONE');
    expect(doneSnapshot?.pipeline).toBe('supervisor');

    const finalDoc = await fetch(
      `${baseUrl}/api/tasks/${encodeURIComponent(dispatched.taskId)}/artifact?path=${encodeURIComponent('final-response.md')}`,
    );
    expect(finalDoc.status).toBe(200);
    expect(await finalDoc.text()).toContain('洗衣凝珠');
  }, 30_000);

  it('真实模式缺少智谱密钥时 /api/dispatch 同步返回 400（不让前端空等 SSE）', async () => {
    vi.stubEnv('ZHIPU_API_KEY', '');
    vi.stubEnv('ZHIPU_BASE_URL', '');
    const res = await fetch(`${baseUrl}/api/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: '2025年洗衣凝珠卖了多少钱' }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('ZHIPU_API_KEY');
  });

  it('发起任务：空输入被拒、同一会话持锁 409 拒绝派发、同一会话每轮独立 taskId', async () => {
    let seq = 0;
    const dispatchSpy = vi.fn((request: { sessionId?: string }) => {
      seq += 1;
      return { taskId: `${request.sessionId ?? 'single'}-${seq}-abcd1234` };
    });
    const injectedServer = createPanelServer({
      rootDir,
      distDir,
      pollIntervalMs: 20,
      settingsFile,
      dispatchTask: dispatchSpy,
    });
    await new Promise<void>((resolve) => injectedServer.listen(0, '127.0.0.1', resolve));
    const injectedUrl = `http://127.0.0.1:${(injectedServer.address() as AddressInfo).port}`;

    try {
      const empty = await fetch(`${injectedUrl}/api/dispatch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ input: '   ' }),
      });
      expect(empty.status).toBe(400);

      const sessionId = 'dispatch-busy';
      const scope = acquireSessionLockSync(rootDir, sessionId);
      try {
        const busy = await fetch(`${injectedUrl}/api/dispatch`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ input: '同一会话并发追问', sessionId, dryRun: true }),
        });
        expect(busy.status).toBe(409);
        expect(((await busy.json()) as { error: string }).error).toContain('会话正忙');
        expect(dispatchSpy).not.toHaveBeenCalled();
      } finally {
        scope.lock.release();
      }

      const send = async (dryRun?: boolean) =>
        (await (
          await fetch(`${injectedUrl}/api/dispatch`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              input: '帮我看看这个',
              sessionId,
              ...(dryRun === undefined ? {} : { dryRun }),
            }),
          })
        ).json()) as { taskId: string; sessionId: string; dryRun: boolean };

      const first = await send();
      const second = await send(true);
      expect(first).toMatchObject({ sessionId, dryRun: false });
      expect(second).toMatchObject({ sessionId, dryRun: true });
      expect(second.taskId).not.toBe(first.taskId);
      expect(dispatchSpy).toHaveBeenCalledTimes(2);
      expect(dispatchSpy).toHaveBeenLastCalledWith(
        { mode: 'auto', input: '帮我看看这个', dryRun: true, sessionId },
        { tasksDir: rootDir, settingsFile },
      );
    } finally {
      injectedServer.closeAllConnections();
      await new Promise<void>((resolve) => injectedServer.close(() => resolve()));
    }
  });

  it('会话任务沿用会话 ID，旧任务获得稳定的独立对话 ID', async () => {
    const later = Blackboard.open(rootDir, 'task-2', LEGACY_RIHUA_LAYOUT, fakeClock());
    later.initState('task-2', { pipeline: 'rihua', sessionId: 'conversation-1' });
    // M7-5：只有会话 store 仍存在的任务才归到该会话，先造出真实 store。
    appendSessionTurn(rootDir, {
      taskId: 'task-2',
      sessionId: 'conversation-1',
      pipeline: 'rihua',
      input: '第一个问题',
      summary: '已处理',
    });
    const list = async () => (await (await fetch(`${baseUrl}/api/tasks`)).json()) as {
      tasks: { taskId: string; conversationId: string; sessionId: string | null }[];
    };
    const rows = (await list()).tasks;
    const legacy = rows.find((task) => task.taskId === 'task-1');
    expect(legacy).toMatchObject({ sessionId: null, conversationId: expect.stringMatching(/^legacy-[0-9a-f]{40}$/) });
    expect((await list()).tasks.find((task) => task.taskId === 'task-1')).toEqual(legacy);
    expect(rows.find((task) => task.taskId === 'task-2')?.conversationId).toBe('conversation-1');
  });

  it('意图确认任务（pipeline=route）出现在列表里，面板可点选项', async () => {
    const routeClock = fakeClock();
    const route = Blackboard.open(rootDir, 'route-task-1', LEGACY_ROUTE_LAYOUT, routeClock);
    route.initState('route-task-1', { pipeline: 'route', input: '帮我看看这个' });
    route.saveState({ ...route.loadState()!, state: 'CLARIFYING' });
    route.writeJson('route', 'decision.json', {
      taskId: 'route-task-1',
      input: '帮我看看这个',
      route: { intent: 'uncertain', confidence: 0, method: 'keyword', reason: '演示模式无法判断' },
      clarification: {
        question: '是查数据还是做调研？',
        options: [
          { id: 'chatbi', label: '查数据', description: '按口径返回数字' },
          { id: 'research', label: '做调研', description: '分析评论产出洞察' },
        ],
        reason: '演示模式无法判断',
      },
    });

    const list = (await (await fetch(`${baseUrl}/api/tasks`)).json()) as {
      tasks: { taskId: string; pipeline: string | null; state: string }[];
    };
    const found = list.tasks.find((task) => task.taskId === 'route-task-1');
    expect(found?.pipeline).toBe('route');
    expect(found?.state).toBe('CLARIFYING');

    const decision = await fetch(
      `${baseUrl}/api/tasks/route-task-1/artifact?path=${encodeURIComponent('route/decision.json')}`,
    );
    expect(decision.status).toBe(200);
    expect(await decision.text()).toContain('"research"');
  });

  it('MCP 与自定义 Skill 管理 API：新增、读取、删除并校验敏感字段', async () => {
    const initial = await fetch(`${baseUrl}/api/agent-settings`);
    expect(await initial.json()).toEqual({ mcpServers: [], skills: [] });

    const mcp = await fetch(`${baseUrl}/api/mcp`, {
      method: 'POST',
      headers: { origin: baseUrl, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'docs', type: 'http', url: 'https://localhost/mcp', headers: { Authorization: 'Bearer ${DOCS_TOKEN}' }, enabled: true }),
    });
    expect(mcp.status).toBe(201);
    expect(await mcp.text()).toContain('${DOCS_TOKEN}');

    const skill = await fetch(`${baseUrl}/api/skills`, {
      method: 'POST',
      headers: { origin: baseUrl, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'citation-check', name: 'Citation check', content: 'Verify every claim.', nodes: ['analyst'] }),
    });
    expect(skill.status).toBe(201);
    expect(await skill.text()).toContain('citation-check');

    expect((await fetch(`${baseUrl}/api/mcp/docs`, { method: 'DELETE', headers: { origin: baseUrl } })).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/skills/citation-check`, { method: 'DELETE', headers: { origin: baseUrl } })).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/skills/ad-law-compliance`, { method: 'DELETE', headers: { origin: baseUrl } })).status).toBe(400);
    expect((await fetch(`${baseUrl}/api/mcp/../settings`, { method: 'DELETE' })).status).toBe(404);
  });

  it('管理 API 拒绝缺失 Origin 的非浏览器写请求', async () => {
    const response = await fetch(`${baseUrl}/api/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'no-origin', type: 'stdio', command: 'node', enabled: true }),
    });
    expect(response.status).toBe(403);
  });

  it('管理 API 拒绝跨站 Origin 发起的配置写入', async () => {
    const response = await fetch(`${baseUrl}/api/mcp`, {
      method: 'POST',
      headers: { origin: 'http://attacker.example', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'hostile', type: 'stdio', command: 'node', enabled: true }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: '拒绝跨站管理请求' });
  });

  it('配置 API 拒绝不安全凭证与非法节点', async () => {
    const unsafeCredential = await fetch(`${baseUrl}/api/mcp`, {
      method: 'POST',
      headers: { origin: baseUrl, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'bad', type: 'stdio', command: 'node', env: { API_KEY: 'plain-text-secret' }, enabled: true }),
    });
    expect(unsafeCredential.status).toBe(400);

    const passwordValue = await fetch(`${baseUrl}/api/mcp`, {
      method: 'POST',
      headers: { origin: baseUrl, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'bad-password', type: 'stdio', command: 'node', env: { PASSWORD: 'plain-value' }, enabled: true }),
    });
    expect(passwordValue.status).toBe(400);

    const embeddedUrlSecret = await fetch(`${baseUrl}/api/mcp`, {
      method: 'POST',
      headers: { origin: baseUrl, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'bad-url-secret', type: 'http', url: 'https://user:pass@example.test/mcp?api_key=plain-value', enabled: true }),
    });
    expect(embeddedUrlSecret.status).toBe(400);

    const invalidSkill = await fetch(`${baseUrl}/api/skills`, {
      method: 'POST',
      headers: { origin: baseUrl, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'bad-node', name: 'Bad', content: 'test', nodes: ['memory'] }),
    });
    expect(invalidSkill.status).toBe(400);
  });

  it('数据中台：返回语义层文档与数仓统计（本地仓库真实数据）', async () => {
    const body = (await (await fetch(`${baseUrl}/api/data-platform`)).json()) as {
      semantic: { synthetic: boolean; metrics: unknown[]; roles: unknown[] };
      warehouse: { available: boolean; note?: string; tables: { table: string; rows: number }[] };
    };
    expect(body.semantic.synthetic).toBe(true);
    expect(body.semantic.metrics.length).toBeGreaterThanOrEqual(7);
    expect(body.semantic.roles.length).toBeGreaterThanOrEqual(1);
    // 本仓库 data/dw/rihua.duckdb 在 M4 已构建（pnpm dw:build），行数应真实非零
    if (body.warehouse.available) {
      const factSales = body.warehouse.tables.find((item) => item.table === 'fact_sales');
      expect(factSales?.rows).toBeGreaterThan(0);
    } else {
      expect(body.warehouse.note).toContain('dw:build');
    }
  });

  it('数据中台：血缘/字段/样例/质量/使用热度齐备', async () => {    const body = (await (await fetch(`${baseUrl}/api/data-platform`)).json()) as {
      semantic: {
        metrics: {
          name: string;
          expression: string;
          columns: string[];
          table: string;
          time: { column: string; granularities: string[] };
        }[];
        dimensions: { name: string; table: string; join: { factKey: string; dimKey: string } }[];
      };
      warehouse: {
        available: boolean;
        tables: {
          table: string;
          rows: number;
          columns: { name: string; type: string }[];
          sample: Record<string, unknown>[];
          nullRate?: { column: string; ratio: number };
        }[];
      };
      usage: { totalAnswers: number; byMetric: { name: string; count: number }[] };
    };

    // 血缘：指标能指出物理列、所属事实表、时间字段
    const gmv = body.semantic.metrics.find((metric) => metric.name === 'gmv');
    expect(gmv?.table).toBe('fact_sales');
    expect(gmv?.columns).toContain('revenue');
    expect(gmv?.time.column).toBe('date_key');
    // 比率型指标的表达式有两个列
    const rate = body.semantic.metrics.find((metric) => metric.name === 'negative_review_rate');
    expect(rate?.columns).toEqual(expect.arrayContaining(['negative_count', 'review_count']));
    // 维度能给出 join path
    const region = body.semantic.dimensions.find((dimension) => dimension.name === 'region');
    expect(region?.join).toEqual({ factKey: 'region_key', dimKey: 'region_key' });

    expect(body.usage.totalAnswers).toBeGreaterThanOrEqual(0);
    expect(Array.isArray(body.usage.byMetric)).toBe(true);

    if (body.warehouse.available) {
      const factSales = body.warehouse.tables.find((table) => table.table === 'fact_sales');
      expect(factSales?.columns.length).toBeGreaterThan(3);
      expect(factSales?.columns.some((column) => column.name === 'revenue')).toBe(true);
      expect(factSales?.sample.length).toBeGreaterThan(0);
      // 样例值必须可 JSON 序列化（BigInt 已转成普通数字）
      expect(JSON.stringify(factSales?.sample)).not.toContain('n,');
      // 日期列曾被渲染成 [object Object]（DuckDB 的日期包装对象）：必须已被转成 ISO 字符串
      expect(JSON.stringify(factSales?.sample)).not.toContain('[object');
      expect(String(factSales?.sample[0]?.date_key)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(factSales?.nullRate?.column).toBe('revenue');
      expect(factSales?.nullRate?.ratio).toBeGreaterThanOrEqual(0);
    }
  });

  it('readMetricUsage 优先读取 M9 data/queries.json 并保留历史 answer/result.json 兼容', () => {
    const usageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-usage-'));
    try {
      const m9Dir = path.join(usageRoot, 'sup-task-1', 'data');
      fs.mkdirSync(m9Dir, { recursive: true });
      fs.writeFileSync(
        path.join(m9Dir, 'queries.json'),
        JSON.stringify({
          v: 1,
          queries: [
            { evidence: { metric: { name: 'gmv' } } },
            { evidence: { metric: { name: 'negative_review_rate' } } },
          ],
        }),
        'utf8',
      );

      const legacyDir = path.join(usageRoot, 'chatbi-task-1', 'answer');
      fs.mkdirSync(legacyDir, { recursive: true });
      fs.writeFileSync(path.join(legacyDir, 'result.json'), JSON.stringify({ metric: 'units_sold' }), 'utf8');

      const bothTask = path.join(usageRoot, 'both-task-1');
      fs.mkdirSync(path.join(bothTask, 'data'), { recursive: true });
      fs.mkdirSync(path.join(bothTask, 'answer'), { recursive: true });
      fs.writeFileSync(
        path.join(bothTask, 'data', 'queries.json'),
        JSON.stringify({ v: 1, queries: [{ evidence: { metric: { name: 'gmv' } } }] }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(bothTask, 'answer', 'result.json'),
        JSON.stringify({ metric: 'rating_avg' }),
        'utf8',
      );

      const usage = readMetricUsage(usageRoot);
      expect(usage.totalAnswers).toBe(4);
      expect(usage.byMetric[0]).toEqual({ name: 'gmv', count: 2 });
      expect(usage.byMetric).toHaveLength(3);
      expect(usage.byMetric).toEqual(
        expect.arrayContaining([
          { name: 'gmv', count: 2 },
          { name: 'negative_review_rate', count: 1 },
          { name: 'units_sold', count: 1 },
        ]),
      );
    } finally {
      fs.rmSync(usageRoot, { recursive: true, force: true });
    }
  });

  it('删除整段对话：彻底清理会话存储以及全部任务目录与产物', async () => {
    const sessionId = 'conversation-delete';
    const ids = ['turn-1', 'turn-2'];
    for (const taskId of ids) {
      const task = Blackboard.open(rootDir, taskId, LEGACY_RIHUA_LAYOUT, fakeClock());
      const state = task.initState(taskId, { pipeline: 'rihua', sessionId });
      task.saveState({ ...state, state: 'DONE' });
      fs.mkdirSync(path.join(rootDir, taskId, 'answer'), { recursive: true });
      fs.writeFileSync(path.join(rootDir, taskId, 'answer', 'result.json'), '{"metric":"gmv"}\n', 'utf8');
      // 每个任务都有节点 transcript（tasks/<id>/sessions/<node>/r1-*.jsonl）
      const { sessionFile } = task.sessionFileFor('scout', 1, 'r1');
      fs.writeFileSync(sessionFile, '{"role":"user","content":"原文"}\n', 'utf8');
      appendSessionTurn(rootDir, { taskId, sessionId, pipeline: 'rihua', input: taskId, summary: '已完成' });
    }
    // 另一段对话（任务 + store）必须不受影响
    const other = Blackboard.open(rootDir, 'other-task', LEGACY_RIHUA_LAYOUT, fakeClock());
    other.saveState({
      ...other.initState('other-task', { pipeline: 'rihua', sessionId: 'conversation-keep' }),
      state: 'DONE',
    });
    appendSessionTurn(rootDir, {
      taskId: 'other-task',
      sessionId: 'conversation-keep',
      pipeline: 'rihua',
      input: '保留',
      summary: '保留',
    });

    const response = await fetch(`${baseUrl}/api/conversations/${sessionId}`, { method: 'DELETE' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deleted: sessionId });

    // 会话目录与全部任务目录（含产物与 transcript）彻底消失，列表不再出现
    expect(fs.existsSync(path.join(rootDir, '_sessions', sessionId))).toBe(false);
    expect(readSessionTurns(rootDir, sessionId)).toEqual([]);
    for (const taskId of ids) {
      expect(fs.existsSync(path.join(rootDir, taskId))).toBe(false);
    }
    const listed = (await (await fetch(`${baseUrl}/api/tasks`)).json()) as {
      tasks: { taskId: string; conversationId: string }[];
    };
    for (const taskId of ids) {
      expect(listed.tasks.some((task) => task.taskId === taskId)).toBe(false);
    }

    // 其他对话与无关任务不受影响
    expect(readSessionTurns(rootDir, 'conversation-keep')).toHaveLength(1);
    expect(fs.existsSync(path.join(rootDir, 'other-task'))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, 'task-1'))).toBe(true);
  });

  it('对话中还有未结束的任务时，不删除任何一轮', async () => {
    const sessionId = 'conversation-running';
    for (const [taskId, state] of [['completed', 'DONE'], ['running', 'PLANNING']] as const) {
      const task = Blackboard.open(rootDir, taskId, LEGACY_RIHUA_LAYOUT, fakeClock());
      task.saveState({ ...task.initState(taskId, { pipeline: 'rihua', sessionId }), state });
    }
    // M7-5：分组以 store 是否存在为准，先造出 store 才能命中该对话。
    appendSessionTurn(rootDir, {
      taskId: 'completed',
      sessionId,
      pipeline: 'rihua',
      input: '已完成',
      summary: '已完成',
    });
    const response = await fetch(`${baseUrl}/api/conversations/${sessionId}`, { method: 'DELETE' });
    expect(response.status).toBe(409);
    expect(fs.existsSync(path.join(rootDir, 'completed'))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, 'running'))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, '_sessions', sessionId, 'conversation.jsonl'))).toBe(true);
  });

  it('会话正忙时拒绝删除（409），锁释放后可删', async () => {
    const sessionId = 'conversation-locked';
    const task = Blackboard.open(rootDir, 'locked-task', LEGACY_RIHUA_LAYOUT, fakeClock());
    task.saveState({ ...task.initState('locked-task', { pipeline: 'rihua', sessionId }), state: 'DONE' });
    appendSessionTurn(rootDir, {
      taskId: 'locked-task',
      sessionId,
      pipeline: 'rihua',
      input: '锁定中',
      summary: '已完成',
    });

    const scope = acquireSessionLockSync(rootDir, sessionId);
    try {
      const busy = await fetch(`${baseUrl}/api/conversations/${sessionId}`, { method: 'DELETE' });
      expect(busy.status).toBe(409);
      expect(((await busy.json()) as { error: string }).error).toContain('会话正忙');
    } finally {
      scope.lock.release();
    }
    // 409 时什么都没删
    expect(fs.existsSync(path.join(rootDir, '_sessions', sessionId, 'conversation.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(rootDir, 'locked-task'))).toBe(true);

    const released = await fetch(`${baseUrl}/api/conversations/${sessionId}`, { method: 'DELETE' });
    expect(released.status).toBe(200);
    expect(fs.existsSync(path.join(rootDir, '_sessions', sessionId))).toBe(false);
    expect(fs.existsSync(path.join(rootDir, 'locked-task'))).toBe(false);
  });

  it('任一任务持 .run.lock 时原子拒绝删除（409），释放后整段连带产物删除', async () => {
    const sessionId = 'conversation-run-locked';
    for (const taskId of ['run-free', 'run-busy']) {
      const task = Blackboard.open(rootDir, taskId, LEGACY_RIHUA_LAYOUT, fakeClock());
      task.saveState({ ...task.initState(taskId, { pipeline: 'rihua', sessionId }), state: 'DONE' });
      appendSessionTurn(rootDir, { taskId, sessionId, pipeline: 'rihua', input: taskId, summary: '已完成' });
    }
    const lockHandle = acquireTaskRunLockSync(path.join(rootDir, 'run-busy'), { timeoutMs: 0 });
    try {
      const busy = await fetch(`${baseUrl}/api/conversations/${sessionId}`, { method: 'DELETE' });
      expect(busy.status).toBe(409);
      expect(fs.existsSync(path.join(rootDir, 'run-free'))).toBe(true);
      expect(fs.existsSync(path.join(rootDir, 'run-busy'))).toBe(true);
      expect(fs.existsSync(path.join(rootDir, '_sessions', sessionId))).toBe(true);
    } finally {
      lockHandle.release();
    }
    const ok = await fetch(`${baseUrl}/api/conversations/${sessionId}`, { method: 'DELETE' });
    expect(ok.status).toBe(200);
    expect(fs.existsSync(path.join(rootDir, 'run-free'))).toBe(false);
    expect(fs.existsSync(path.join(rootDir, 'run-busy'))).toBe(false);
    expect(fs.existsSync(path.join(rootDir, '_sessions', sessionId))).toBe(false);
  });

  it('store 已不存在的任务回退为 legacy 单任务会话：删除连带清除整个任务目录', async () => {
    const taskId = 'orphan-task';
    const task = Blackboard.open(rootDir, taskId, LEGACY_RIHUA_LAYOUT, fakeClock());
    task.saveState({
      ...task.initState(taskId, { pipeline: 'rihua', sessionId: 'gone-session' }),
      state: 'DONE',
    });
    const { sessionFile } = task.sessionFileFor('scout', 1, 'r1');
    fs.writeFileSync(sessionFile, '{"role":"user"}\n', 'utf8');

    const listed = (await (await fetch(`${baseUrl}/api/tasks`)).json()) as {
      tasks: { taskId: string; conversationId: string }[];
    };
    const conversationId = listed.tasks.find((item) => item.taskId === taskId)?.conversationId ?? '';
    expect(conversationId).toMatch(/^legacy-[0-9a-f]{40}$/);

    const response = await fetch(`${baseUrl}/api/conversations/${conversationId}`, { method: 'DELETE' });
    expect(response.status).toBe(200);
    expect(fs.existsSync(path.join(rootDir, taskId))).toBe(false);
    const after = (await (await fetch(`${baseUrl}/api/tasks`)).json()) as { tasks: { taskId: string }[] };
    expect(after.tasks.some((item) => item.taskId === taskId)).toBe(false);
  });

  it('删除会话：校验边界并真的删掉中文命名的任务目录', async () => {
    // 中文任务目录正是本机 rmSync 会静默失败的那类路径，用真实命名回归
    const chineseId = '删除测试-中文目录-abcd1234';
    const target = path.join(rootDir, chineseId);
    fs.mkdirSync(path.join(target, 'answer'), { recursive: true });
    fs.writeFileSync(path.join(target, 'answer', 'result.json'), '{"metric":"gmv"}\n', 'utf8');
    blackboard.initState(chineseId, { pipeline: 'chatbi' });

    const response = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(chineseId)}`, { method: 'DELETE' });
    expect(response.status).toBe(200);
    expect(fs.existsSync(target)).toBe(false);
    expect(fs.existsSync(`${target}-should-not-exist`)).toBe(false);

    // 目录没了 → 后续读取应 404
    expect((await fetch(`${baseUrl}/api/tasks/${encodeURIComponent(chineseId)}`)).status).toBe(404);
  });

  it('删除会话：拒绝越权与非法标识', async () => {
    // `..` 在 URL 规范化阶段就被折叠成 /api/，早于删除逻辑被拒（同样是安全结果）
    const traversal = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent('..')}`, { method: 'DELETE' });
    expect(traversal.status).toBeGreaterThanOrEqual(400);

    const separator = await fetch(`${baseUrl}/api/tasks/${encodeURIComponent('a/b')}`, { method: 'DELETE' });
    // 路径分隔符在 route 正则层就不匹配，返回 404（不进入删除逻辑）
    expect([400, 404]).toContain(separator.status);

    // 保留目录必须被删除逻辑本身拒掉（400），而不是被路由挡掉
    const reserved = await fetch(`${baseUrl}/api/tasks/_memory`, { method: 'DELETE' });
    expect(reserved.status).toBe(400);
    expect(fs.existsSync(path.join(rootDir, '_memory'))).toBe(false);

    appendSessionTurn(rootDir, {
      taskId: 'turn-keep',
      sessionId: 'keep-session',
      pipeline: 'rihua',
      input: '保留测试',
      summary: '不能误删 _sessions',
    });
    const reservedSessions = await fetch(`${baseUrl}/api/tasks/_sessions`, { method: 'DELETE' });
    expect(reservedSessions.status).toBe(400);
    expect(fs.existsSync(path.join(rootDir, '_sessions'))).toBe(true);
  });

  it('M7-8：M7 前老任务 Fixture 全接口零回写兼容，追加 ledger 触发 SSE 推帧', async () => {
    const legacyId = 'legacy-pre-m7';
    const legacyDir = path.join(rootDir, legacyId);
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(
      path.join(legacyDir, 'state.json'),
      JSON.stringify({
        taskId: legacyId,
        pipeline: 'rihua',
        state: 'DONE',
        startedAt: '2026-11-18T00:00:00.000Z',
        updatedAt: '2026-11-18T00:01:00.000Z',
        checkpoints: {},
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(legacyDir, 'events.jsonl'),
      `${JSON.stringify({
        v: 1,
        ts: '2026-11-18T00:00:01.000Z',
        name: 'state.transition',
        taskId: legacyId,
        from: 'INIT',
        to: 'DONE',
        guards: { status: true, budget: true, schema: true, wallclock: true },
        reason: '完成',
      })}\n`,
      'utf8',
    );
    fs.writeFileSync(
      path.join(legacyDir, 'ledger.jsonl'),
      `${JSON.stringify({
        ts: '2026-11-18T00:00:02.000Z',
        node: 'plan',
        type: 'llm',
        name: 'plan.legacy',
        tokens: 0,
        costCNY: 0,
        latencyMs: 10,
        status: 'failed',
      })}\n`,
      'utf8',
    );

    const hashSnapshot = () => {
      const files = fs.readdirSync(legacyDir).sort();
      return files.map((file) => ({
        file,
        sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(legacyDir, file))).digest('hex'),
      }));
    };
    const before = hashSnapshot();

    const listRes = await fetch(`${baseUrl}/api/tasks`);
    expect(listRes.status).toBe(200);
    expect(((await listRes.json()) as { tasks: { taskId: string }[] }).tasks.some((t) => t.taskId === legacyId)).toBe(true);

    const snapRes = await fetch(`${baseUrl}/api/tasks/${legacyId}`);
    expect(snapRes.status).toBe(200);
    const snap = (await snapRes.json()) as { trace: unknown[]; globalUsage: { budgetTokens: number } };
    expect(snap.trace).toEqual([]);
    expect(snap.globalUsage.budgetTokens).toBe(0);

    const sessRes = await fetch(`${baseUrl}/api/tasks/${legacyId}/sessions`);
    expect(sessRes.status).toBe(200);
    expect(await sessRes.json()).toEqual({ taskId: legacyId, sessions: [] });

    const controller = new AbortController();
    const sse = await fetch(`${baseUrl}/api/tasks/${legacyId}/stream`, { signal: controller.signal });
    const reader = sse.body!.getReader();
    const decoder = new TextDecoder();
    const firstFrame = decoder.decode((await reader.read()).value);
    expect(firstFrame).toContain(legacyId);
    expect(hashSnapshot()).toEqual(before);

    // 追加 ledger.jsonl 应触发 changeToken 推送新帧
    fs.appendFileSync(
      path.join(legacyDir, 'ledger.jsonl'),
      `${JSON.stringify({
        ts: '2026-11-18T00:00:03.000Z',
        node: 'plan',
        type: 'llm',
        name: 'plan.followup',
        tokens: 250,
        costCNY: 0.001,
        latencyMs: 5,
        status: 'ok',
      })}\n`,
      'utf8',
    );
    let secondFrame = '';
    for (let i = 0; i < 6 && !secondFrame.includes('250'); i += 1) {
      const chunk = await reader.read();
      if (chunk.done) break;
      secondFrame += decoder.decode(chunk.value);
    }
    controller.abort();
    expect(secondFrame).toContain('250');
  });

  it('M7-8：DELETE /api/conversations/:id 覆盖纯 turns、双文件及任务产物彻底删除与损坏 500 原子预检', async () => {
    // 1. 纯 turns.jsonl + 懒迁移双文件分别连带任务目录彻底删除
    for (const [sessionId, migrate] of [['pure-legacy', false], ['migrated-both', true]] as const) {
      const taskId = `t-${sessionId}`;
      const task = Blackboard.open(rootDir, taskId, LEGACY_RIHUA_LAYOUT, fakeClock());
      task.saveState({ ...task.initState(taskId, { pipeline: 'rihua', sessionId }), state: 'DONE' });
      fs.mkdirSync(path.join(rootDir, taskId, 'answer'), { recursive: true });
      fs.writeFileSync(path.join(rootDir, taskId, 'answer', 'result.json'), '{"ok":true}\n', 'utf8');
      const { sessionFile } = task.sessionFileFor('scout', 1, 'r1');
      fs.writeFileSync(sessionFile, '{"role":"user"}\n', 'utf8');

      const turnsPath = path.join(rootDir, BUSINESS_SESSIONS_DIR, sessionId, SESSION_TURNS_FILE);
      fs.mkdirSync(path.dirname(turnsPath), { recursive: true });
      fs.writeFileSync(
        turnsPath,
        `${JSON.stringify({ v: 1, sessionId, turn: 1, taskId, pipeline: 'rihua', input: 'x', at: 't1', summary: 'x' })}\n`,
        'utf8',
      );
      if (migrate) {
        beginSessionTurn(rootDir, sessionId, { taskId: `${taskId}-2`, pipeline: 'rihua', input: 'y' });
      }

      const res = await fetch(`${baseUrl}/api/conversations/${sessionId}`, { method: 'DELETE' });
      expect(res.status).toBe(200);
      expect(fs.existsSync(path.join(rootDir, BUSINESS_SESSIONS_DIR, sessionId))).toBe(false);
      expect(fs.existsSync(path.join(rootDir, taskId))).toBe(false);
    }

    // 2. conversation.jsonl 损坏时预检拦截返 500 且零删除
    const brokenSession = 'broken-conv-session';
    const brokenTask = Blackboard.open(rootDir, 't-broken-conv', LEGACY_RIHUA_LAYOUT, fakeClock());
    brokenTask.saveState({ ...brokenTask.initState('t-broken-conv', { pipeline: 'rihua', sessionId: brokenSession }), state: 'DONE' });
    const { sessionFile } = brokenTask.sessionFileFor('scout', 1, 'r1');
    fs.writeFileSync(sessionFile, '{"role":"user"}\n', 'utf8');
    const brokenFile = path.join(rootDir, BUSINESS_SESSIONS_DIR, brokenSession, 'conversation.jsonl');
    fs.mkdirSync(path.dirname(brokenFile), { recursive: true });
    fs.writeFileSync(brokenFile, '{"corrupted":\n', 'utf8');

    const failRes = await fetch(`${baseUrl}/api/conversations/${brokenSession}`, { method: 'DELETE' });
    expect(failRes.status).toBe(500);
    expect(fs.existsSync(brokenFile)).toBe(true);
    expect(fs.existsSync(sessionFile)).toBe(true);
  });

  it('M7-8：Panel 对 _tui-* 目录物理隔离（列表不显示，直查返 404）', async () => {
    const tuiDir = path.join(rootDir, '_tui-20261127-abc');
    fs.mkdirSync(tuiDir, { recursive: true });
    fs.writeFileSync(path.join(tuiDir, 'ledger.jsonl'), '{"ts":"t","node":"query","type":"llm","name":"tui.chat","tokens":1,"costCNY":0,"latencyMs":1,"status":"ok"}\n', 'utf8');

    const listBody = (await (await fetch(`${baseUrl}/api/tasks`)).json()) as { tasks: { taskId: string }[] };
    expect(listBody.tasks.some((task) => task.taskId.startsWith('_tui-'))).toBe(false);
    expect((await fetch(`${baseUrl}/api/tasks/_tui-20261127-abc`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/tasks/_tui-20261127-abc/sessions`)).status).toBe(404);
  });
});
