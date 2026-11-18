import { NODE_BUDGETS, RIHUA_LAYOUT } from '../src/pipelines/rihua/constants.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Blackboard, type Clock } from '../src/core/blackboard.js';
import { Ledger } from '../src/core/ledger.js';
import { MemoryStore } from '../src/pipelines/rihua/memory/store.js';
import { createMemoryWriter } from '../src/pipelines/rihua/memory/writer.js';
import { INSIGHTS_FILE, REVIEWS_FILE } from '../src/pipelines/rihua/constants.js';
import { fakeClock } from './helpers/clock.js';
import { createScriptedProvider, type ScriptedProvider } from './helpers/fake-llm-provider.js';

const TASK = 'task-mem';

function candidatesJson(candidates: unknown[]): string {
  return JSON.stringify({ candidates });
}

const VALID_CANDIDATE = {
  kind: 'insight',
  key: '外膜溶解',
  text: '外膜溶解是洗衣凝珠差评第一归因',
  confidence: 0.9,
  importance: 4,
  sourcePath: 'analysis/insights.md',
  sourceIds: ['jd-0001'],
};

describe('MemoryWriter（M2.5-3 / 架构 §8.3 写入路径）', () => {
  let rootDir: string;
  let board: Blackboard;
  let clock: Clock;
  let ledger: Ledger;
  let store: MemoryStore;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-mem-writer-'));
    clock = fakeClock();
    board = Blackboard.open(rootDir, TASK, RIHUA_LAYOUT, clock);
    board.initState(TASK);
    ledger = new Ledger(board, clock, NODE_BUDGETS);
    store = new MemoryStore(rootDir, 'rihua');
    board.writeJson('plan', 'plan.json', {
      topic: '洗衣凝珠在年轻家庭市场的产品机会',
      scope: { category: '洗衣凝珠', region: '全国', audience: '年轻家庭' },
      dataSources: ['dataset'],
      targetReviewCount: 200,
      deliverables: ['insights'],
    });
    board.writeJsonl('scout', REVIEWS_FILE, [
      { sourceId: 'jd-0001', platform: 'jd', category: '洗衣凝珠', rating: 2, text: '外膜没化' },
    ]);
    board.writeFile('analyst', INSIGHTS_FILE, '## 洞察\n- 外膜溶解是差评第一归因\n');
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function runWriter(provider: ScriptedProvider) {
    return createMemoryWriter({ provider, store })({
      taskId: TASK,
      round: 1,
      blackboard: board,
      ledger,
      clock,
    });
  }

  it('合法候选：写 entries.jsonl + result.json + audit(op=write)，账本记 memory 节点的 LLM 行', async () => {
    const provider = createScriptedProvider(() => candidatesJson([VALID_CANDIDATE]));
    const output = await runWriter(provider);

    expect(output.status).toBe('ok');
    expect(output.data?.writtenIds).toHaveLength(1);
    expect(provider.calls).toBe(1);

    const entries = store.readEntries().entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.scope.category).toBe('洗衣凝珠');
    expect(entries[0]!.sources[0]!.taskId).toBe(TASK);

    const result = JSON.parse(board.readFile('memory', 'result.json')!) as {
      status: string;
      writtenIds: string[];
    };
    expect(result.status).toBe('ok');
    expect(result.writtenIds).toEqual([entries[0]!.id]);

    const audit = fs.readFileSync(path.join(store.dir, 'audit.jsonl'), 'utf8').trim().split('\n');
    expect(JSON.parse(audit.at(-1)!)).toMatchObject({ op: 'write', count: 1 });

    const ledgerLines = board.readLedgerLines();
    expect(ledgerLines).toHaveLength(1);
    expect(ledgerLines[0]).toMatchObject({ node: 'memory', type: 'llm', status: 'ok' });
  });

  it('PII 候选拒收 + 非法 sourceIds 拒收，合法候选仍写入（audit 记 reject）', async () => {
    const provider = createScriptedProvider(() =>
      candidatesJson([
        VALID_CANDIDATE,
        { ...VALID_CANDIDATE, key: '联系方式', text: '用户电话 13812345678 较多' },
        { ...VALID_CANDIDATE, key: '幽灵引用', sourceIds: ['ghost-9'] },
      ]),
    );
    const output = await runWriter(provider);

    expect(output.status).toBe('ok');
    expect(output.data?.writtenIds).toHaveLength(1);
    expect(output.data?.rejected).toHaveLength(2);
    expect(output.gaps?.some((gap) => gap.includes('PII'))).toBe(true);
    expect(store.readEntries().entries).toHaveLength(1);
  });

  it('无可抽取产物：failed reason=no-artifacts，不调用模型（R-MEM-06：只记失败不改终态）', async () => {
    board.writeFile('analyst', INSIGHTS_FILE, '');
    const provider = createScriptedProvider(() => candidatesJson([VALID_CANDIDATE]));
    const output = await runWriter(provider);

    expect(output.status).toBe('failed');
    expect(output.data?.reason).toContain('no-artifacts');
    expect(provider.calls).toBe(0);
    expect(provider.requests).toHaveLength(0);
    expect(JSON.parse(board.readFile('memory', 'result.json')!)).toMatchObject({ status: 'failed' });
  });

  it('预算耗尽（llmCalls=2）：failed reason=budget-exhausted，不抛异常', async () => {
    // 每次输出都非法 → runLlmNode 用掉 2 次额度，第 3 次预扣被拒
    const provider = createScriptedProvider(() => '不是 JSON');
    const output = await runWriter(provider);

    expect(output.status).toBe('failed');
    expect(output.data?.reason).toContain('budget-exhausted');
    expect(provider.calls).toBe(2); // memory 档 llmCalls=2
    const failedLines = board.readLedgerLines().filter((line) => line.status === 'ok');
    expect(failedLines).toHaveLength(2);
  });

  it('幂等（store 层）：同 id 重复写入 skipped=1，不产生重复条目', async () => {
    const provider = createScriptedProvider(() => candidatesJson([VALID_CANDIDATE]));
    await runWriter(provider);
    const second = await runWriter(provider);

    expect(second.data?.skipped).toBe(1);
    expect(second.data?.writtenIds).toHaveLength(0);
    expect(store.readEntries().entries).toHaveLength(1);
  });
});
