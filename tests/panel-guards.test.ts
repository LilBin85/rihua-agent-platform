import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Blackboard } from '../src/core/blackboard.js';
import { acquireTaskRunLockSync } from '../src/core/harness/task-lock.js';
import { ArtifactPathError, readArtifact, readTaskSnapshot } from '../src/core/inspect.js';
import { createPanelServer } from '../src/panel/server.js';
import { SUPERVISOR_LAYOUT, SUPERVISOR_NODE_BUDGETS } from '../src/supervisor/constants.js';
import { fakeClock } from './helpers/clock.js';

/**
 * 面板入参守卫（M7-12）：taskId 与 URL 都是外部输入。
 *
 * 回归的是两条真实可触发路径：
 * 1. `/api/tasks/..%5C/artifact?path=secret.txt` —— 路由正则 `[^/]+` 收下解码后的 `..\`，
 *    未校验时 taskDir 会解析成任务根的上一级；
 * 2. `GET /%` —— `decodeURIComponent` 抛 URIError，未捕获时打崩面板进程。
 */
describe('panel 入参守卫（M7-12）', () => {
  let outsideDir: string;
  let rootDir: string;
  let server: http.Server;
  let baseUrl: string;

  const SECRET = 'TOP_SECRET_MARKER';

  beforeEach(async () => {
    outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-guard-'));
    rootDir = path.join(outsideDir, 'tasks');
    fs.mkdirSync(rootDir, { recursive: true });
    // 任务目录的上一级放一个"机密"文件：任何越界读取都会把它读出来。
    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), SECRET, 'utf8');

    const blackboard = Blackboard.open(rootDir, 'task-1', SUPERVISOR_LAYOUT, fakeClock());
    blackboard.initState('task-1', { pipeline: 'supervisor' });
    blackboard.saveBudgetPolicy(SUPERVISOR_NODE_BUDGETS);
    blackboard.writeFile('supervisor', 'final-response.md', '# 演示\n');

    server = createPanelServer({
      rootDir,
      distDir: path.join(outsideDir, 'no-dist'),
      pollIntervalMs: 20,
      settingsFile: path.join(outsideDir, 'settings.json'),
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(outsideDir, { recursive: true, force: true });
  });

  it('拒绝 `..\\` taskId 读取任务目录外的文件', async () => {
    const response = await fetch(`${baseUrl}/api/tasks/..%5C/artifact?path=secret.txt`);
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain(SECRET);
  });

  it('拒绝 `..` 与含分隔符的 taskId 读快照', async () => {
    for (const taskId of ['..', '..%5C', 'a%2Fb', '_sessions']) {
      const response = await fetch(`${baseUrl}/api/tasks/${taskId}`);
      expect(response.status, taskId).toBe(404);
    }
  });

  it('畸形 URL 编码回 400 且进程存活', async () => {
    const broken = await fetch(`${baseUrl}/%`);
    expect(broken.status).toBe(400);
    // 进程还活着：紧接着的正常请求仍然成功。
    const ok = await fetch(`${baseUrl}/api/tasks`);
    expect(ok.status).toBe(200);
  });

  it('任务目录内的符号链接指向目录外时拒绝读取', async () => {
    const link = path.join(rootDir, 'task-1', 'leak.txt');
    try {
      fs.symlinkSync(path.join(outsideDir, 'secret.txt'), link, 'file');
    } catch {
      // Windows 无开发者模式时建不了符号链接：该平台跳过（真实路径校验另有 realpath 兜底）。
      return;
    }
    const response = await fetch(`${baseUrl}/api/tasks/task-1/artifact?path=leak.txt`);
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain(SECRET);
  });

  it('dispatch 拒绝无 Origin 的非 JSON 请求（CSRF 兜底）', async () => {
    const response = await fetch(`${baseUrl}/api/dispatch`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ mode: 'auto', input: '洗衣凝珠' }),
    });
    expect(response.status).toBe(415);
  });

  it('运行中的任务拒绝删除（409），释放锁后可删', async () => {
    const taskDir = path.join(rootDir, 'task-1');
    const handle = acquireTaskRunLockSync(taskDir, { timeoutMs: 0 });
    try {
      const busy = await fetch(`${baseUrl}/api/tasks/task-1`, { method: 'DELETE' });
      expect(busy.status).toBe(409);
      expect(fs.existsSync(taskDir)).toBe(true);
    } finally {
      handle.release();
    }
    const ok = await fetch(`${baseUrl}/api/tasks/task-1`, { method: 'DELETE' });
    expect(ok.status).toBe(200);
    expect(fs.existsSync(taskDir)).toBe(false);
  });

  it('读模型层同样 fail-closed', () => {
    expect(readTaskSnapshot(rootDir, '..\\')).toBeNull();
    expect(readTaskSnapshot(rootDir, 'task-1')).not.toBeNull();
    expect(() => readArtifact(rootDir, '..\\', 'secret.txt')).toThrow(ArtifactPathError);
  });
});
