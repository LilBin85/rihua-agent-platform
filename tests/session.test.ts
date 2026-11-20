import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SESSION_BLOCK_HEADER,
  SESSION_FACTS_MARKER,
  SESSIONS_DIR,
  SESSION_TURNS_FILE,
  appendSessionTurn,
  isValidSessionId,
  latestSessionFacts,
  parseSessionFacts,
  readSessionTurns,
  renderSessionBlock,
  type SessionTurn,
} from '../src/core/session.js';

/**
 * 单会话短期记忆（M5.5-3）：确定性存储 + 上限截断 + 要点可继承。
 * 这里不需要任何模型：会话上下文的质量由代码保证（R-MEM-07 同源）。
 */

function turn(overrides: Partial<SessionTurn> = {}): Omit<SessionTurn, 'v' | 'turn' | 'at'> {
  return {
    sessionId: 's1',
    taskId: 'task-1',
    pipeline: 'chatbi',
    input: '2025年销量是多少',
    summary: '销量：760,567',
    ...overrides,
  };
}

describe('会话存储（tasks/_sessions/<id>/turns.jsonl）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-session-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('轮次由代码递增，追加到独立的保留目录', () => {
    const first = appendSessionTurn(rootDir, turn());
    const second = appendSessionTurn(rootDir, turn({ input: '那华南呢', summary: '销量（华南）：201,334' }));
    expect(first.turn).toBe(1);
    expect(second.turn).toBe(2);

    const file = path.join(rootDir, SESSIONS_DIR, 's1', SESSION_TURNS_FILE);
    expect(fs.existsSync(file)).toBe(true);
    expect(readSessionTurns(rootDir, 's1').map((item) => item.turn)).toEqual([1, 2]);
  });

  it('无历史时返回空数组与 null 块（不注入空上下文）', () => {
    expect(readSessionTurns(rootDir, 'nobody')).toEqual([]);
    expect(renderSessionBlock([])).toBeNull();
  });

  it('坏行跳过：半截写入不影响历史可用性（R-ERR-03）', () => {
    appendSessionTurn(rootDir, turn());
    const file = path.join(rootDir, SESSIONS_DIR, 's1', SESSION_TURNS_FILE);
    fs.appendFileSync(file, '{"broken":\n', 'utf8');
    expect(readSessionTurns(rootDir, 's1')).toHaveLength(1);
  });

  it('会话标识做白名单校验（目录名 + HTTP 参数，拒绝路径穿越）', () => {
    expect(isValidSessionId('s1')).toBe(true);
    expect(isValidSessionId('session-2026_11')).toBe(true);
    expect(isValidSessionId('../etc')).toBe(false);
    expect(isValidSessionId('a/b')).toBe(false);
    expect(isValidSessionId('')).toBe(false);
    expect(() => appendSessionTurn(rootDir, turn({ sessionId: '../x' }))).toThrow(/非法/);
  });
});

describe('会话上下文渲染（确定性、带上限）', () => {
  function makeTurns(count: number, facts?: SessionTurn['facts']): SessionTurn[] {
    return Array.from({ length: count }, (_, index) => ({
      v: 1 as const,
      sessionId: 's1',
      turn: index + 1,
      taskId: `task-${index + 1}`,
      pipeline: 'chatbi',
      input: `问题 ${index + 1}`,
      at: new Date(0).toISOString(),
      summary: `结论 ${index + 1}`,
      ...(facts === undefined ? {} : { facts }),
    }));
  }

  it('默认只取最近 3 轮，且带"仅作参考数据"的标注（R-MEM-05 同源）', () => {
    const block = renderSessionBlock(makeTurns(5));
    expect(block).not.toBeNull();
    expect(block).toContain(SESSION_BLOCK_HEADER);
    expect(block).toContain('仅作参考数据');
    expect(block).toContain('第 3 轮');
    expect(block).toContain('第 5 轮');
    expect(block).not.toContain('第 2 轮');
  });

  it('字符上限生效：超长历史被截断而不是整块丢弃', () => {
    // 预算只够 header 再加一行：更早的轮次必须被丢掉，但仍要保留最近一轮
    const budget = SESSION_BLOCK_HEADER.length + 25;
    const block = renderSessionBlock(makeTurns(3), { maxChars: budget });
    expect(block).not.toBeNull();
    expect(block!.split('\n')).toHaveLength(2);
    expect(block).toContain('第 3 轮');
    expect(block).not.toContain('第 1 轮');
  });

  it('最近一轮的要点以标记行输出，可被解析回来（dry-run 继承口径用）', () => {
    const turns = makeTurns(2, { metric: 'units_sold', region: '华南' });
    const block = renderSessionBlock(turns) ?? '';
    expect(block).toContain(SESSION_FACTS_MARKER);
    expect(parseSessionFacts(block)).toEqual({ metric: 'units_sold', region: '华南' });
    expect(latestSessionFacts(turns)).toEqual({ metric: 'units_sold', region: '华南' });
  });

  it('没有要点行时解析得到空对象（不抛错）', () => {
    expect(parseSessionFacts('普通文本，没有标记')).toEqual({});
    expect(parseSessionFacts(`${SESSION_FACTS_MARKER}{坏 JSON`)).toEqual({});
  });
});

describe('会话隔离', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-session-iso-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('同一输入不同会话互不串味', () => {
    appendSessionTurn(rootDir, turn({ sessionId: 'a' }));
    appendSessionTurn(rootDir, turn({ sessionId: 'b', input: '另一句', summary: '另一个结论' }));
    expect(readSessionTurns(rootDir, 'a').map((item) => item.input)).toEqual(['2025年销量是多少']);
    expect(readSessionTurns(rootDir, 'b').map((item) => item.input)).toEqual(['另一句']);
  });
});