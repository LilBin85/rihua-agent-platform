import { NODE_BUDGETS, RIHUA_LAYOUT } from '../src/pipelines/rihua/constants.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Blackboard } from '../src/core/blackboard.js';
import { BudgetExceededError, Ledger } from '../src/core/ledger.js';
import { fakeClock } from './helpers/clock.js';

describe('ledger 预扣式核算（R-BUD-03）', () => {
  let rootDir: string;
  let blackboard: Blackboard;
  let ledger: Ledger;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-ledger-'));
    blackboard = Blackboard.open(rootDir, 'task-1', RIHUA_LAYOUT, fakeClock());
    ledger = new Ledger(blackboard, fakeClock(), NODE_BUDGETS);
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

    const reopened = new Ledger(blackboard, fakeClock(), NODE_BUDGETS);
    expect(reopened.usageOf('scout', 0).tokens).toBe(3_000);
  });

  it('commit 的 actual 携带 inputTokens/outputTokens 时落进账本行', () => {
    const reservation = ledger.reserve({
      node: 'scout',
      type: 'llm',
      name: 'scout.turn',
      tokens: 0,
      costCNY: 0,
    });
    ledger.commit(reservation, {
      tokens: 1_000,
      costCNY: 0.5,
      cacheRead: 120,
      inputTokens: 680,
      outputTokens: 200,
    });

    const lines = blackboard.readLedgerLines();
    expect(lines[0]?.inputTokens).toBe(680);
    expect(lines[0]?.outputTokens).toBe(200);
    expect(lines[0]?.cacheRead).toBe(120);
    expect(lines[0]?.tokens).toBe(1_000);
  });

  it('commit 不带 inputTokens/outputTokens 时不写这两个键（tool 调用账本形态不变）', () => {
    const reservation = ledger.reserve({
      node: 'scout',
      type: 'tool',
      name: 'list_reviews',
      tokens: 0,
      costCNY: 0,
    });
    ledger.commit(reservation);

    const lines = blackboard.readLedgerLines();
    expect(lines[0]).not.toHaveProperty('inputTokens');
    expect(lines[0]).not.toHaveProperty('outputTokens');
  });
});
