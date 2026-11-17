import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Blackboard, type Clock } from '../src/pipelines/rihua/blackboard.js';
import { BudgetExceededError, Ledger } from '../src/pipelines/rihua/ledger.js';

/** 可控时钟：让 latency 与 ts 确定化。 */
function fakeClock(start = 1_700_000_000_000): Clock {
  let current = start;
  return {
    now: () => {
      current += 10;
      return current;
    },
  };
}

describe('ledger 预扣式核算（R-BUD-03）', () => {
  let rootDir: string;
  let blackboard: Blackboard;
  let ledger: Ledger;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-ledger-'));
    blackboard = Blackboard.open(rootDir, 'task-1', fakeClock());
    ledger = new Ledger(blackboard, fakeClock());
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('提交后账本多一行，且用量计入预算', () => {
    const reservation = ledger.reserve({
      node: 'scout',
      type: 'tool',
      name: 'save_batch',
      tokens: 1_000,
      costCNY: 0.5,
    });
    ledger.commit(reservation);

    const lines = blackboard.readLedgerLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]?.status).toBe('ok');
    expect(lines[0]?.tokens).toBe(1_000);
    expect(ledger.usageOf('scout', 0)).toEqual({
      tokens: 1_000,
      toolCalls: 1,
      costCNY: 0.5,
      wallclockMs: 0,
    });
  });

  it('超预算时 reserve 直接抛错，不产生调用', () => {
    expect(() =>
      ledger.reserve({
        node: 'plan',
        type: 'llm',
        name: 'plan.complete',
        tokens: 500_000, // plan 档 tokens 上限 100k
        costCNY: 0,
      }),
    ).toThrow(BudgetExceededError);
    expect(blackboard.readLedgerLines()).toHaveLength(0);
  });

  it('失败回滚：预算恢复，账本仍留一行 status=failed 作为审计', () => {
    const reservation = ledger.reserve({
      node: 'scout',
      type: 'tool',
      name: 'save_batch',
      tokens: 2_000,
      costCNY: 1,
    });
    ledger.rollback(reservation);

    const lines = blackboard.readLedgerLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]?.status).toBe('failed');
    // 回滚后不占预算：同样的预扣可以再次通过
    expect(ledger.usageOf('scout', 0)).toEqual({
      tokens: 0,
      toolCalls: 0,
      costCNY: 0,
      wallclockMs: 0,
    });
    expect(() =>
      ledger.reserve({
        node: 'scout',
        type: 'tool',
        name: 'save_batch',
        tokens: 2_000,
        costCNY: 1,
      }),
    ).not.toThrow();
  });

  it('计数器由既有 ledger.jsonl 派生（续跑不丢账）', () => {
    const reservation = ledger.reserve({
      node: 'scout',
      type: 'llm',
      name: 'scout.turn',
      tokens: 3_000,
      costCNY: 2,
    });
    ledger.commit(reservation);

    const reopened = new Ledger(blackboard, fakeClock());
    expect(reopened.usageOf('scout', 0).tokens).toBe(3_000);
  });
});
