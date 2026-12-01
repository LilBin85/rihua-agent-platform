import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Blackboard, type Clock } from '../src/core/blackboard.js';
import { MINUTE_MS } from '../src/core/constants.js';
import { Ledger } from '../src/core/ledger.js';
import type { NodeBudgets, PipelineLayout } from '../src/core/pipeline.js';
import { memoryIdOf, MemoryStore } from '../src/memory/store.js';
import { createMemoryWriter } from '../src/memory/writer.js';
import type { MemoryEntry } from '../src/memory/types.js';
import { fakeClock } from './helpers/clock.js';
import { createScriptedProvider, type ScriptedProvider } from './helpers/fake-llm-provider.js';

const REVIEWS_FILE = 'reviews.jsonl';
const INSIGHTS_FILE = 'insights.md';

const LEGACY_LAYOUT: PipelineLayout = {
  taskSubdirs: ['raw', 'analysis', 'design', 'review', 'memory'],
  nodeWriteDir: {
    plan: '.',
    scout: 'raw',
    analyst: 'analysis',
    designer: 'design',
    critic: 'review',
    finalize: '.',
    memory: 'memory',
  },
  initialState: 'INIT',
  terminalStates: ['DONE', 'FAILED'],
};

const NODE_BUDGETS = {
  plan: { tokens: 60_000, toolCalls: 1, llmCalls: 3, wallclockMs: 2 * MINUTE_MS },
  scout: { tokens: 300_000, toolCalls: 50, llmCalls: 20, wallclockMs: 6 * MINUTE_MS },
  analyst: { tokens: 100_000, toolCalls: 10, llmCalls: 3, wallclockMs: 3 * MINUTE_MS },
  designer: { tokens: 150_000, toolCalls: 5, llmCalls: 6, wallclockMs: 4 * MINUTE_MS },
  critic: { tokens: 80_000, toolCalls: 5, llmCalls: 4, wallclockMs: 3 * MINUTE_MS },
  finalize: { tokens: 0, toolCalls: 0, llmCalls: 0, wallclockMs: MINUTE_MS },
  memory: { tokens: 20_000, toolCalls: 1, llmCalls: 2, wallclockMs: MINUTE_MS },
} satisfies NodeBudgets;

const TASK = 'task-mem';

function candidatesJson(candidates: unknown[]): string {
  return JSON.stringify({ candidates });
}

const VALID_CANDIDATE = {
  op: 'add',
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
    board = Blackboard.open(rootDir, TASK, LEGACY_LAYOUT, clock);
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

  it('round>1：features.json 按自身文件名装配（不被 prd-r{n}.md 顶替），其来源候选能通过白名单', async () => {
    board.writeFile('designer', 'prd-r2.md', '# PRD r2\n\n冷水速溶外膜方案\n');
    board.writeJson('designer', 'features.json', {
      features: [
        {
          id: 'F-1',
          name: '冷水速溶外膜',
          description: '改进外膜配方',
          priority: 'P0',
          userStory: '作为用户，我希望快洗也溶解',
          acceptanceCriteria: ['残留率低于 1%'],
          insightIds: ['I-1'],
        },
      ],
    });
    const featureCandidate = {
      ...VALID_CANDIDATE,
      key: '冷水速溶',
      text: '需求清单把冷水速溶列为 P0',
      sourcePath: 'design/features.json',
    };
    const provider = createScriptedProvider(() => candidatesJson([featureCandidate]));

    const output = await createMemoryWriter({ provider, store })({
      taskId: TASK,
      round: 2,
      blackboard: board,
      ledger,
      clock,
    });

    expect(output.status).toBe('ok');
    expect(output.data?.writtenIds).toHaveLength(1);
    const prompt = JSON.stringify(provider.requests[0]?.messages);
    expect(prompt).toContain('[sourcePath=design/features.json]');
    expect(prompt).toContain('[sourcePath=design/prd-r2.md]');
    // 旧缺陷会把 prd-r2 同时当 features 装两次：这里必须只出现一次
    expect(prompt.split('[sourcePath=design/prd-r2.md]')).toHaveLength(2);
  });

  function seedExisting(
    text = '旧结论：外膜溶解是差评第一归因',
    category = '洗衣凝珠',
  ): MemoryEntry {
    const entry: MemoryEntry = {
      v: 1,
      id: memoryIdOf(category, 'insight', '外膜溶解', text),
      kind: 'insight',
      key: '外膜溶解',
      scope: { category },
      text,
      confidence: 0.9,
      importance: 4,
      sources: [{ taskId: 'task-seed', path: 'analysis/insights.md' }],
      validFrom: '2026-11-01T00:00:00.000Z',
      validTo: null,
      supersedes: [],
    };
    store.saveEntries([entry]);
    return entry;
  }

  function readAudit(): { op: string; reason?: string; ids?: string[] }[] {
    return fs
      .readFileSync(path.join(store.dir, 'audit.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { op: string; reason?: string; ids?: string[] });
  }

  it('写时合并 update：引用已有 memoryId 时旧条目失效、新条目 supersedes，条数不增（M8-2）', async () => {
    const old = seedExisting();
    const provider = createScriptedProvider(() =>
      candidatesJson([
        {
          ...VALID_CANDIDATE,
          op: 'update',
          memoryId: old.id,
          text: '本次数据修正：外膜溶解仍是一级归因，冷水速溶可缓解',
        },
      ]),
    );

    const output = await runWriter(provider);

    expect(output.status).toBe('ok');
    expect(output.data?.updated).toBe(1);
    expect(output.data?.added).toBe(0);
    const entries = store.readEntries().entries;
    expect(entries).toHaveLength(2); // 旧条目保留（失效）+ 新条目
    expect(entries.find((entry) => entry.id === old.id)!.validTo).not.toBeNull();
    expect(readAudit().some((line) => line.op === 'update')).toBe(true);
  });

  it('写时合并 delete：只失效不删除，audit 记 reason（R-MEM-03）', async () => {
    const old = seedExisting();
    const provider = createScriptedProvider(() =>
      candidatesJson([{ op: 'delete', memoryId: old.id, reason: '本次数据推翻了该结论' }]),
    );

    const output = await runWriter(provider);

    expect(output.status).toBe('ok');
    expect(output.data?.deleted).toBe(1);
    const entries = store.readEntries().entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.validTo).not.toBeNull();
    expect(entries[0]!.supersededBy).toBeUndefined();
    const deleteLine = readAudit().find((line) => line.op === 'delete');
    expect(deleteLine?.reason).toContain('推翻');
  });

  it('伪造 / 跨品类 memoryId 与 add 携带 memoryId 一律拒收，不落库（R-MEM-01）', async () => {
    const old = seedExisting();
    const cross = seedExisting('跨品类结论', '洗衣液');
    // seedExisting 会覆盖 store：重建两份有效条目
    store.saveEntries([old, cross]);
    const provider = createScriptedProvider(() =>
      candidatesJson([
        { ...VALID_CANDIDATE, op: 'update', memoryId: 'mem-forged0' },
        { ...VALID_CANDIDATE, op: 'update', memoryId: cross.id },
        { ...VALID_CANDIDATE, memoryId: old.id },
      ]),
    );

    const output = await runWriter(provider);

    expect(output.status).toBe('ok');
    expect(output.data?.added).toBe(0);
    expect(output.data?.updated).toBe(0);
    expect(output.data?.rejected).toHaveLength(3);
    expect(store.readEntries().entries.filter((entry) => entry.validTo === null)).toHaveLength(2);
  });

  it('装配均分预算：insights 再长也不挤掉 review / final-report，截断写进 gaps（M8-3）', async () => {
    const long = (label: string): string => `${label}\n${'占'.repeat(4000)}`;
    board.writeFile('analyst', INSIGHTS_FILE, long('## 洞察'));
    board.writeFile('designer', 'features.json', JSON.stringify({ note: '占'.repeat(4000) }));
    board.writeFile('designer', 'prd.md', long('# PRD'));
    board.writeFile('critic', 'review-r1.md', long('## 评审'));
    board.writeFile('finalize', 'final-report.md', long('# 最终报告'));

    const provider = createScriptedProvider(() => candidatesJson([VALID_CANDIDATE]));
    const output = await runWriter(provider);

    expect(output.status).toBe('ok');
    const prompt = JSON.stringify(provider.requests[0]?.messages);
    for (const artifactPath of [
      'analysis/insights.md',
      'design/features.json',
      'design/prd.md',
      'review/review-r1.md',
      'final-report.md',
    ]) {
      expect(prompt).toContain(`[sourcePath=${artifactPath}]`);
    }
    expect(prompt).toContain('【降级：上下文已截断');
    const result = JSON.parse(board.readFile('memory', 'result.json')!) as { gaps?: string[] };
    expect(result.gaps?.filter((gap) => gap.includes('已截断'))).toHaveLength(5);
  });
});

const M9_SUPERVISOR_LAYOUT: PipelineLayout = {
  taskSubdirs: ['data', 'design', 'memory'],
  nodeWriteDir: {
    supervisor: '.',
    memory: 'memory',
  },
  initialState: 'INIT',
  terminalStates: ['DONE', 'FAILED'],
};

const M9_SUPERVISOR_BUDGETS = {
  supervisor: { tokens: 100_000, toolCalls: 20, llmCalls: 10, wallclockMs: 60_000 },
  memory: NODE_BUDGETS.memory,
};

describe('MemoryWriter（M9 直传 scope + topic + artifacts，无 plan.json）', () => {
  const M9_TASK = 'task-m9-mem';
  let rootDir: string;
  let board: Blackboard;
  let clock: Clock;
  let ledger: Ledger;
  let store: MemoryStore;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm9-mem-writer-'));
    clock = fakeClock();
    board = Blackboard.open(rootDir, M9_TASK, M9_SUPERVISOR_LAYOUT, clock);
    board.initState(M9_TASK);
    ledger = new Ledger(board, clock, M9_SUPERVISOR_BUDGETS);
    store = new MemoryStore(rootDir, 'supervisor');
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('直传 scope + topic + artifacts（无 plan.json / 无 scout 写区）：过滤空白后写入成功', async () => {
    const provider = createScriptedProvider(() =>
      candidatesJson([
        {
          op: 'add',
          kind: 'insight',
          key: '冷水溶解',
          text: '洗衣凝珠外膜在冷水快洗场景中存在溶解偏慢问题',
          confidence: 0.9,
          importance: 4,
          sourcePath: 'final-report.md',
        },
      ]),
    );

    const output = await createMemoryWriter({ provider, store })({
      taskId: M9_TASK,
      round: 1,
      blackboard: board,
      ledger,
      clock,
      scope: { category: '洗衣凝珠', region: '全国', audience: '年轻家庭' },
      topic: '洗衣凝珠冷水快洗痛点调研',
      artifacts: [
        { path: 'final-report.md', content: '# 最终报告\n外膜在冷水快洗时容易残留。' },
        { path: 'data/empty.json', content: '   \n\t  ' },
      ],
    });

    expect(output.status).toBe('ok');
    expect(output.data?.added).toBe(1);
    expect(output.data?.writtenIds).toHaveLength(1);
    expect(provider.calls).toBe(1);

    const prompt = JSON.stringify(provider.requests[0]?.messages);
    expect(prompt).toContain('洗衣凝珠冷水快洗痛点调研');
    expect(prompt).toContain('[sourcePath=final-report.md]');
    expect(prompt).not.toContain('data/empty.json');

    const entries = store.readEntries().entries;
    expect(entries).toHaveLength(1);
    expect(entries[0]!.scope).toEqual({
      category: '洗衣凝珠',
      region: '全国',
      audience: '年轻家庭',
    });
    expect(entries[0]!.sources[0]).toEqual({ taskId: M9_TASK, path: 'final-report.md' });
    expect(JSON.parse(board.readFile('memory', 'result.json')!)).toMatchObject({
      status: 'ok',
      added: 1,
    });
  });

  it('直传 artifacts 全为空白或空数组：failed reason=no-artifacts，不调用模型', async () => {
    const provider = createScriptedProvider(() => candidatesJson([VALID_CANDIDATE]));

    const blankOut = await createMemoryWriter({ provider, store })({
      taskId: M9_TASK,
      round: 1,
      blackboard: board,
      ledger,
      clock,
      scope: { category: '洗衣凝珠' },
      topic: '空产物测试',
      artifacts: [{ path: 'design/final-report.md', content: '  \n\t  ' }],
    });

    expect(blankOut.status).toBe('failed');
    expect(blankOut.data?.reason).toContain('no-artifacts');
    expect(provider.calls).toBe(0);
    expect(JSON.parse(board.readFile('memory', 'result.json')!)).toMatchObject({
      status: 'failed',
    });

    const emptyOut = await createMemoryWriter({ provider, store })({
      taskId: M9_TASK,
      round: 1,
      blackboard: board,
      ledger,
      clock,
      scope: { category: '洗衣凝珠' },
      topic: '空数组测试',
      artifacts: [],
    });

    expect(emptyOut.status).toBe('failed');
    expect(emptyOut.data?.reason).toContain('no-artifacts');
    expect(provider.calls).toBe(0);
  });

  it('直传 reviewSourceIds：无 scout 写区时按注入集合校验 sourceIds', async () => {
    const provider = createScriptedProvider(() =>
      candidatesJson([
        {
          op: 'add',
          kind: 'insight',
          key: '包装防潮',
          text: '密封包装可显著降低凝珠粘连率',
          confidence: 0.85,
          importance: 4,
          sourcePath: 'design/final-report.md',
          sourceIds: ['jd-0001'],
        },
        {
          op: 'add',
          kind: 'insight',
          key: '幽灵评论',
          text: '不存在的评论引用应被拒收',
          confidence: 0.85,
          importance: 3,
          sourcePath: 'design/final-report.md',
          sourceIds: ['jd-9999'],
        },
      ]),
    );

    const output = await createMemoryWriter({ provider, store })({
      taskId: M9_TASK,
      round: 1,
      blackboard: board,
      ledger,
      clock,
      scope: { category: '洗衣凝珠' },
      topic: '凝珠防潮包装评估',
      artifacts: [{ path: 'design/final-report.md', content: '密封包装降低粘连。' }],
      reviewSourceIds: new Set(['jd-0001']),
    });

    expect(output.status).toBe('ok');
    expect(output.data?.added).toBe(1);
    expect(output.data?.rejected).toHaveLength(1);
    expect(store.readEntries().entries).toHaveLength(1);
    expect(store.readEntries().entries[0]!.sources[0]!.sourceIds).toEqual(['jd-0001']);
  });
});
