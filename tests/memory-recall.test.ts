import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { recallMemories } from '../src/pipelines/rihua/memory/recall.js';
import { memoryIdOf, MemoryStore } from '../src/pipelines/rihua/memory/store.js';
import type { MemoryEntry } from '../src/pipelines/rihua/types.js';

/**
 * 召回质量门禁（M8-1）：抗噪 / 别名 / 会话品类兜底 / 跨品类隔离。
 * 这些是审查时实测出的退化场景（「香味」查询 top1 是安全结论、「凝珠」召回 0 条），
 * 用固定语料锁住，回归即红。
 */

const NOW = Date.parse('2026-11-29T12:00:00.000Z');
const NOW_ISO = new Date(NOW).toISOString();

function entryOf(
  category: string,
  key: string,
  text: string,
  importance = 4,
): MemoryEntry {
  return {
    v: 1,
    id: memoryIdOf(category, 'insight', key, text),
    kind: 'insight',
    key,
    scope: { category },
    text,
    confidence: 0.9,
    importance,
    sources: [{ taskId: 'task-seed', path: 'analysis/insights.md' }],
    validFrom: NOW_ISO,
    validTo: null,
    supersedes: [],
  };
}

const CORPUS: MemoryEntry[] = [
  entryOf('洗衣凝珠', '外膜溶解', '外膜溶解是洗衣凝珠差评的第一归因，冷水快溶是优先改进方向', 4),
  entryOf('洗衣凝珠', '儿童误食防护包装', '洗衣凝珠儿童误食属最高严重度风险，防儿童开启包装与安全标识列为 P0', 5),
  entryOf('洗衣凝珠', '安全优先需求排序', '安全类问题始终优先于功能与体验排序，P0 核实接触脱皮假设', 4),
  entryOf('洗衣凝珠', '省事防误主卖点', '免量取、防倒多、高处存放即安心，是年轻家庭的核心好评来源', 5),
  entryOf('洗衣液', '大桶洒漏包装归因', '大桶提起沉、倒时洒与瓶身太软压变形，归因于包装设计层', 5),
];

describe('recallMemories（M8-1 召回质量）', () => {
  let rootDir: string;
  let store: MemoryStore;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rihua-memory-recall-'));
    store = new MemoryStore(rootDir, 'rihua');
    store.saveEntries(CORPUS);
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function recall(query: string, categoryHint?: string) {
    return recallMemories(store, {
      query,
      nowMs: NOW,
      taskId: 'task-recall',
      ...(categoryHint === undefined ? {} : { categoryHint }),
    });
  }

  it('抗噪：同品类但无残留词重合的查询不注入（不再用品类名冒充相关性）', () => {
    const result = recall('洗衣凝珠的香味持久度和留香表现');
    expect(result.hits).toEqual([]);
    expect(result.block).toBeNull();
  });

  it('别名：只写「凝珠」也能召回同品类记忆', () => {
    const result = recall('凝珠的差评集中在哪');
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.block).toContain('外膜溶解');
  });

  it('排序：词面最相关的条目排第一', () => {
    const result = recall('洗衣凝珠的儿童安全包装问题');
    expect(result.hits[0]?.entry.key).toBe('儿童误食防护包装');
    expect(result.block).toContain('儿童误食');
  });

  it('会话品类兜底：命题无品类时按品类概览召回（追问「再深入看看」）', () => {
    const result = recall('再深入看看', '洗衣凝珠');
    expect(result.hits).toHaveLength(4);
    expect(result.block).toContain('<memory>');
  });

  it('跨品类隔离：无有效条目的品类返回空块', () => {
    const result = recall('衣物柔顺剂市场洞察');
    expect(result.hits).toEqual([]);
    expect(result.block).toBeNull();
  });

  it('无品类且无线索：不召回（不猜）', () => {
    const result = recall('帮我看看智能牙刷的机会');
    expect(result.hits).toEqual([]);
    expect(result.block).toBeNull();
  });

  it('只含品类词的命题：无残差查询词，不召回', () => {
    const result = recall('洗衣凝珠');
    expect(result.hits).toEqual([]);
  });

  it('audit 记录命中 id，且不写正文（R-OBS-04）', () => {
    recall('洗衣凝珠的儿童安全包装问题');
    const lines = fs
      .readFileSync(path.join(store.dir, 'audit.jsonl'), 'utf8')
      .trim()
      .split('\n');
    const last = JSON.parse(lines.at(-1)!) as { op: string; count: number; ids: string[] };
    expect(last.op).toBe('recall');
    expect(last.count).toBeGreaterThan(0);
    expect(JSON.stringify(last)).not.toContain('儿童误食');
  });
});
