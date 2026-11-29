import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EVAL_CONFIG, evalTaskId, readTierArtifact } from '../evals/runners/harness.js';
import { isTransientFailureText, runEvalAttempts } from '../evals/runners/retry.js';

/** 评测入口瞬态重试（F4）：只重试链路抖动，不重试业务结果。 */

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-retry-'));
  roots.push(root);
  return root;
}

function ledgerLine(name: string): string {
  return JSON.stringify({
    ts: '2026-01-01T00:00:00.000Z',
    node: 'analyst',
    type: 'llm',
    name,
    tokens: 1,
    costCNY: 0,
    latencyMs: 1,
    status: 'ok',
  });
}

describe('评测入口瞬态重试', () => {
  it('瞬态抛错重试一次后成功', async () => {
    let calls = 0;
    const result = await runEvalAttempts(
      'A 档',
      async () => {
        calls += 1;
        if (calls === 1) throw new Error('Connection error: other side closed (UND_ERR_SOCKET)');
        return 'ok';
      },
      () => false,
      { attempts: 2, sleep: async () => {} },
    );
    expect(result).toEqual({ value: 'ok', attempts: 2 });
    expect(calls).toBe(2);
  });

  it('非瞬态抛错不重试', async () => {
    let calls = 0;
    await expect(
      runEvalAttempts(
        'A 档',
        async () => {
          calls += 1;
          throw new Error('LLM 输出连续 3 次未通过 schema 校验');
        },
        () => false,
        { attempts: 2, sleep: async () => {} },
      ),
    ).rejects.toThrow('schema');
    expect(calls).toBe(1);
  });

  it('返回可重试状态时重试；不可重试则原样返回', async () => {
    let calls = 0;
    const retried = await runEvalAttempts(
      'C 档',
      async () => {
        calls += 1;
        return { state: calls === 1 ? 'FAILED' : 'DONE', gaps: ['other side closed'] };
      },
      (value) => value.state === 'FAILED',
      { attempts: 2, sleep: async () => {} },
    );
    expect(retried.attempts).toBe(2);
    expect(retried.value.state).toBe('DONE');

    let single = 0;
    const notRetried = await runEvalAttempts(
      'C 档',
      async () => {
        single += 1;
        return { state: 'DONE' };
      },
      (value) => value.state === 'FAILED',
      { attempts: 2, sleep: async () => {} },
    );
    expect(notRetried.attempts).toBe(1);
    expect(single).toBe(1);
  });

  it('attempts=1 时不重试', async () => {
    let calls = 0;
    await expect(
      runEvalAttempts(
        'A 档',
        async () => {
          calls += 1;
          throw new Error('UND_ERR_SOCKET');
        },
        () => false,
        { attempts: 1, sleep: async () => {} },
      ),
    ).rejects.toThrow('UND_ERR_SOCKET');
    expect(calls).toBe(1);
  });

  it('瞬态文本判定覆盖真实错误原文，不把 schema 失败当瞬态', () => {
    expect(isTransientFailureText('Connection error.: other side closed (UND_ERR_SOCKET)')).toBe(true);
    expect(isTransientFailureText('LLM 输出连续 3 次未通过 schema 校验')).toBe(false);
  });

  it('重试任务 id 有 -r2 后缀，且 readTierArtifact 读最高 attempt 并合并账本', () => {
    expect(evalTaskId('A')).toBe(`eval-A-${EVAL_CONFIG.seed}`);
    expect(evalTaskId('A', 2)).toBe(`eval-A-${EVAL_CONFIG.seed}-r2`);

    const root = tempRoot();
    const base = path.join(root, evalTaskId('A'));
    const retry = path.join(root, evalTaskId('A', 2));
    fs.mkdirSync(base, { recursive: true });
    fs.mkdirSync(retry, { recursive: true });
    fs.writeFileSync(path.join(base, 'ledger.jsonl'), `${ledgerLine('first')}\n`);
    fs.writeFileSync(path.join(retry, 'ledger.jsonl'), `${ledgerLine('second')}\n`);

    const artifact = readTierArtifact('A', root);
    expect(artifact.taskId).toBe(evalTaskId('A', 2));
    expect(artifact.ledger.map((entry) => entry.name)).toEqual(['first', 'second']);
  });
});
