import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DATA_ANALYST_AGENT_ID,
  DATA_QUERIES_FILE,
  DataQueriesFileSchema,
} from '../../src/agents/data-analyst/index.js';
import { PRODUCT_DESIGNER_AGENT_ID } from '../../src/agents/product-designer/constants.js';
import { REVIEW_SCOUT_AGENT_ID } from '../../src/agents/review-scout/index.js';
import { SESSION_CONVERSATION_FILE } from '../../src/core/constants.js';
import { createDeterministicHarnessRuntime } from '../../src/core/harness/model-runtime.js';
import {
  SESSION_BLOCK_HEADER,
  SESSION_FACTS_MARKER,
  SESSIONS_DIR,
  readSessionTurns,
} from '../../src/core/session.js';
import {
  EventSchema,
  TaskStateSchema,
  type LlmProvider,
  type NodeName,
  type PlatformEvent,
  type TaskState,
} from '../../src/core/types.js';
import {
  MEMORY_AUDIT_FILE,
  MEMORY_DIR,
  MEMORY_ENTRIES_FILE,
  MEMORY_RESULT_FILE,
  MemoryAuditLineSchema,
  MemoryEntrySchema,
  MemoryStore,
  MemoryWriteResultSchema,
  type MemoryAuditLine,
  type MemoryEntry,
  type MemoryWriteResult,
} from '../../src/memory/index.js';
import {
  SUPERVISOR_MEMORY_NODE_ID,
  SUPERVISOR_NODE_ID,
  SUPERVISOR_PIPELINE_ID,
  SUPERVISOR_RESULT_FILE,
  SupervisorResultFileSchema,
  createSupervisorDryRunProvider,
  runSupervisorTask,
} from '../../src/supervisor/index.js';
import { fakeClock } from '../helpers/clock.js';

function readJson<T>(filePath: string): T {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
}

function readJsonl<T>(filePath: string, parse: (raw: unknown) => T): T[] {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => parse(JSON.parse(line) as unknown));
}

function readEvents(taskDir: string): PlatformEvent[] {
  return readJsonl(path.join(taskDir, 'events.jsonl'), (raw) => EventSchema.parse(raw));
}

function readState(taskDir: string): TaskState {
  return TaskStateSchema.parse(readJson(path.join(taskDir, 'state.json')));
}

function readAuditLines(storeDir: string): MemoryAuditLine[] {
  return readJsonl(path.join(storeDir, MEMORY_AUDIT_FILE), (raw) =>
    MemoryAuditLineSchema.parse(raw),
  );
}

/**
 * 读取任务目录下 `sessions/supervisor/r1-*.jsonl` 中持久化的用户 prompt 正文，
 * 用于在不侵入底层私有字段的前提下验证 `【本会话上文】` 与 `<memory>` 注入效果。
 */
function readPersistedSupervisorPrompts(taskDir: string): string[] {
  const dir = path.join(taskDir, 'sessions', SUPERVISOR_NODE_ID);
  if (!fs.existsSync(dir)) return [];
  const prompts: string[] = [];
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.jsonl')) continue;
    const raw = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const line of raw.split('\n')) {
      if (line.trim().length === 0) continue;
      const entry = JSON.parse(line) as {
        type?: string;
        message?: { role?: string; content?: unknown };
      };
      if (entry.type === 'message' && entry.message?.role === 'user') {
        if (typeof entry.message.content === 'string') {
          prompts.push(entry.message.content);
        } else if (Array.isArray(entry.message.content)) {
          const text = entry.message.content
            .flatMap((block) =>
              typeof block === 'object' &&
              block !== null &&
              'type' in block &&
              block.type === 'text' &&
              'text' in block &&
              typeof block.text === 'string'
                ? [block.text]
                : [],
            )
            .join('\n');
          prompts.push(text);
        }
      }
    }
  }
  return prompts;
}

/** 构造在 `memory` 节点故意返回非法输出以触发记忆写入失败的 Dry-Run Provider 包装器。 */
function createMemoryFailingDryRunProvider(): LlmProvider {
  const base = createSupervisorDryRunProvider();
  return {
    name: 'dry-run-memory-failing',
    chat: async (request) => {
      if (request.node === SUPERVISOR_MEMORY_NODE_ID) {
        throw new Error('模拟记忆模型服务不可用');
      }
      return await base.chat(request);
    },
    createHarnessRuntime: async (context?: {
      readonly node?: NodeName;
      readonly isBudgetWarning?: () => boolean;
    }) => {
      if (context?.node === SUPERVISOR_MEMORY_NODE_ID) {
        return await createDeterministicHarnessRuntime({
          providerId: 'memory-failing-test',
          zeroCostModels: true,
          responder: () => '非法的非 JSON 输出，故意触发 MemoryWriter 失败',
        });
      }
      return await base.createHarnessRuntime!(context);
    },
  };
}

describe('M9-3 Supervisor 多轮会话继承与长期记忆读写闭环（tests/supervisor/supervisor-memory-session）', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm9-3-supervisor-mem-session-'));
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('短期会话多轮继承：写入 conversation.jsonl、发 session.context 事件、注入【本会话上文】并继承指标/品类且覆写 region=华南', async () => {
    const clock = fakeClock();
    const sessionId = 'session-bi-region-override';

    const turn1 = await runSupervisorTask({
      input: '2025年华东洗衣凝珠 GMV',
      sessionId,
      dryRun: true,
      tasksDir: rootDir,
      clock,
    });

    expect(turn1.state).toBe('DONE');
    expect(turn1.degraded).toBe(false);
    expect(turn1.sessionTurn).toEqual({ written: true, turn: 1 });

    const conversationPath = path.join(rootDir, SESSIONS_DIR, sessionId, SESSION_CONVERSATION_FILE);
    expect(fs.existsSync(conversationPath)).toBe(true);
    expect(readSessionTurns(rootDir, sessionId)).toHaveLength(1);

    const turn2 = await runSupervisorTask({
      input: '那华南呢？',
      sessionId,
      dryRun: true,
      tasksDir: rootDir,
      clock,
    });

    expect(turn2.state).toBe('DONE');
    expect(turn2.degraded).toBe(false);
    expect(turn2.sessionTurn).toEqual({ written: true, turn: 2 });
    expect(turn2.subagents.map((s) => s.agent)).toEqual([DATA_ANALYST_AGENT_ID]);

    const turns = readSessionTurns(rootDir, sessionId);
    expect(turns).toHaveLength(2);
    expect(turns[1]?.facts).toMatchObject({
      metric: 'gmv',
      category: '洗衣凝珠',
    });

    const events2 = readEvents(turn2.taskDir);
    expect(events2.some((event) => event.name === 'session.context')).toBe(true);

    const prompts2 = readPersistedSupervisorPrompts(turn2.taskDir);
    expect(prompts2).toHaveLength(1);
    expect(prompts2[0]).toContain('【本会话上文】');
    expect(prompts2[0]).toContain(SESSION_BLOCK_HEADER);
    expect(prompts2[0]).toContain(SESSION_FACTS_MARKER);

    const queries2 = DataQueriesFileSchema.parse(
      readJson(path.join(turn2.taskDir, 'data', DATA_QUERIES_FILE)),
    );
    expect(queries2.queries).toHaveLength(1);
    expect(queries2.queries[0]?.evidence.metric.name).toBe('gmv');
    const userFilters = queries2.queries[0]!.evidence.filters.filter(
      (filter) => filter.source === 'user',
    );
    expect(userFilters).toEqual(
      expect.arrayContaining([
        { dimension: 'category', values: ['洗衣凝珠'], source: 'user' },
        { dimension: 'region', values: ['华南'], source: 'user' },
      ]),
    );
    expect(userFilters.some((f) => f.dimension === 'region' && f.values.includes('华东'))).toBe(
      false,
    );
  });

  it('跨场景品类继承：第 1 轮问「2025年洗衣凝珠 GMV」，第 2 轮追问调研不再澄清并自动沿用洗衣凝珠', async () => {
    const clock = fakeClock();
    const sessionId = 'session-cross-scenario-category';

    const turn1 = await runSupervisorTask({
      input: '2025年洗衣凝珠 GMV',
      sessionId,
      dryRun: true,
      tasksDir: rootDir,
      clock,
    });
    expect(turn1.state).toBe('DONE');
    expect(turn1.category).toBe('洗衣凝珠');

    const turn2 = await runSupervisorTask({
      input: '结合评论看看差评痛点并出改进方案',
      sessionId,
      dryRun: true,
      tasksDir: rootDir,
      clock,
    });

    expect(turn2.state).toBe('DONE');
    expect(turn2.degraded).toBe(false);
    expect(turn2.clarification).toBeUndefined();
    expect(turn2.category).toBe('洗衣凝珠');
    expect(turn2.subagents.map((s) => s.agent)).toEqual([
      REVIEW_SCOUT_AGENT_ID,
      PRODUCT_DESIGNER_AGENT_ID,
    ]);

    const prompts2 = readPersistedSupervisorPrompts(turn2.taskDir);
    expect(prompts2[0]).toContain('【本会话上文】');
    expect(fs.existsSync(path.join(turn2.taskDir, 'design', 'final-report.md'))).toBe(true);
  });

  it('dryRun: true 默认不读取也不写入长期记忆', async () => {
    const clock = fakeClock();
    const store = new MemoryStore(rootDir, SUPERVISOR_PIPELINE_ID);
    const seedEntry: MemoryEntry = {
      v: 1,
      id: 'mem-seed0001',
      kind: 'insight',
      key: '洗衣凝珠核心洞察',
      scope: { category: '洗衣凝珠' },
      text: '预置记忆：洗衣凝珠差评与包装痛点，干跑默认不应召回。',
      confidence: 0.9,
      importance: 5,
      sources: [{ taskId: 'seed-task', path: 'design/insights.md' }],
      validFrom: new Date(clock.now()).toISOString(),
      validTo: null,
      supersedes: [],
    };
    store.saveEntries([seedEntry]);

    const result = await runSupervisorTask({
      input: '调研洗衣凝珠消费者差评痛点并输出改进 PRD',
      dryRun: true,
      tasksDir: rootDir,
      clock,
    });

    expect(result.state).toBe('DONE');
    expect(result.memoryResult).toBeUndefined();
    expect(readState(result.taskDir).checkpoints[SUPERVISOR_MEMORY_NODE_ID]).toBeUndefined();
    expect(
      fs.existsSync(path.join(result.taskDir, SUPERVISOR_MEMORY_NODE_ID, MEMORY_RESULT_FILE)),
    ).toBe(false);

    // 预置条目未改动，且未写入任何 recall/write audit 行
    expect(store.readEntries().entries).toHaveLength(1);
    expect(fs.existsSync(path.join(store.dir, MEMORY_AUDIT_FILE))).toBe(false);

    const prompts = readPersistedSupervisorPrompts(result.taskDir);
    expect(prompts[0]).not.toContain('<memory>');
    expect(prompts[0]).not.toContain('mem-seed0001');
  });

  it('显式 enableMemory: true 完整闭环：第 1 轮写入 entries/audit 与 checkpoint，第 2 轮召回 <memory> 并写时合并 update/supersedes', async () => {
    const clock = fakeClock();

    // 第 1 轮：写入长期记忆
    const turn1 = await runSupervisorTask({
      input: '调研洗衣凝珠消费者差评痛点并输出改进 PRD',
      dryRun: true,
      enableMemory: true,
      tasksDir: rootDir,
      taskId: 'task-mem-round-1',
      clock,
    });

    expect(turn1.state).toBe('DONE');
    expect(turn1.degraded).toBe(false);
    expect(turn1.memoryResult?.status).toBe('ok');
    expect(turn1.memoryResult?.data?.added).toBeGreaterThanOrEqual(1);

    const memoryDir = path.join(rootDir, MEMORY_DIR, SUPERVISOR_PIPELINE_ID);
    const entriesPath = path.join(memoryDir, MEMORY_ENTRIES_FILE);
    const auditPath = path.join(memoryDir, MEMORY_AUDIT_FILE);
    expect(fs.existsSync(entriesPath)).toBe(true);
    expect(fs.existsSync(auditPath)).toBe(true);

    const store = new MemoryStore(rootDir, SUPERVISOR_PIPELINE_ID);
    const entriesAfterTurn1 = store.readEntries().entries;
    expect(entriesAfterTurn1.length).toBeGreaterThanOrEqual(1);
    const firstEntry = entriesAfterTurn1[0]!;
    expect(MemoryEntrySchema.parse(firstEntry).validTo).toBeNull();
    expect(firstEntry.scope.category).toBe('洗衣凝珠');

    const auditAfterTurn1 = readAuditLines(memoryDir);
    expect(auditAfterTurn1.some((line) => line.op === 'write' && line.taskId === turn1.taskId)).toBe(
      true,
    );

    const state1 = readState(turn1.taskDir);
    expect(state1.checkpoints[SUPERVISOR_MEMORY_NODE_ID]).toMatchObject({
      node: SUPERVISOR_MEMORY_NODE_ID,
      status: 'ok',
      outputPath: 'memory/result.json',
    });

    // 第 2 轮：同品类带重叠残差关键词（差评/痛点/包装/方案），验证 <memory> 召回注入与写时合并 update/supersedes
    const turn2 = await runSupervisorTask({
      input: '再次调研洗衣凝珠消费者差评痛点与包装改进方案',
      dryRun: true,
      enableMemory: true,
      tasksDir: rootDir,
      taskId: 'task-mem-round-2',
      clock,
    });

    expect(turn2.state).toBe('DONE');
    expect(turn2.degraded).toBe(false);

    // 验证主控 prompt 成功注入 <memory> 块并包含第 1 轮条目 id
    const prompts2 = readPersistedSupervisorPrompts(turn2.taskDir);
    expect(prompts2).toHaveLength(1);
    expect(prompts2[0]).toContain('<memory>');
    expect(prompts2[0]).toContain(`[memoryId=${firstEntry.id}`);

    // 验证第 2 轮写时合并触发 update / supersedes
    expect(turn2.memoryResult?.status).toBe('ok');
    expect(turn2.memoryResult?.data?.updated).toBe(1);
    expect(turn2.memoryResult?.data?.supersededCount).toBeGreaterThanOrEqual(1);

    const entriesAfterTurn2 = store.readEntries().entries;
    expect(entriesAfterTurn2).toHaveLength(entriesAfterTurn1.length + 1);
    const oldEntry = entriesAfterTurn2.find((entry) => entry.id === firstEntry.id);
    const newEntry = entriesAfterTurn2.find((entry) => entry.validTo === null);
    expect(oldEntry).toBeDefined();
    expect(newEntry).toBeDefined();
    expect(oldEntry!.validTo).not.toBeNull();
    expect(oldEntry!.supersededBy).toBe(newEntry!.id);
    expect(newEntry!.supersedes).toContain(firstEntry.id);

    const auditAfterTurn2 = readAuditLines(memoryDir);
    expect(
      auditAfterTurn2.some((line) => line.op === 'recall' && line.taskId === turn2.taskId),
    ).toBe(true);
    expect(
      auditAfterTurn2.some((line) => line.op === 'update' && line.taskId === turn2.taskId),
    ).toBe(true);

    const memResult2: MemoryWriteResult = MemoryWriteResultSchema.parse(
      readJson(path.join(turn2.taskDir, SUPERVISOR_MEMORY_NODE_ID, MEMORY_RESULT_FILE)),
    );
    expect(memResult2.updated).toBe(1);
    expect(memResult2.supersededCount).toBeGreaterThanOrEqual(1);
  });

  it('记忆写入失败时任务终态仍为 DONE，失败原因记录在 gaps 与 memory/result.json', async () => {
    const clock = fakeClock();
    const result = await runSupervisorTask({
      input: '调研洗衣凝珠消费者差评痛点并输出改进 PRD',
      provider: createMemoryFailingDryRunProvider(),
      enableMemory: true,
      tasksDir: rootDir,
      taskId: 'task-mem-write-fail',
      clock,
    });

    expect(result.state).toBe('DONE');
    expect(result.memoryResult?.status).toBe('failed');
    expect(result.gaps.length).toBeGreaterThan(0);
    expect(result.gaps.some((gap) => gap.includes('记忆'))).toBe(true);

    const memResultPath = path.join(
      result.taskDir,
      SUPERVISOR_MEMORY_NODE_ID,
      MEMORY_RESULT_FILE,
    );
    expect(fs.existsSync(memResultPath)).toBe(true);
    const memResult = MemoryWriteResultSchema.parse(readJson(memResultPath));
    expect(memResult.status).toBe('failed');
    expect(memResult.reason).toBeDefined();

    const persistedResult = SupervisorResultFileSchema.parse(
      readJson(path.join(result.taskDir, SUPERVISOR_RESULT_FILE)),
    );
    expect(persistedResult.state).toBe('DONE');
    expect(persistedResult.gaps).toEqual(result.gaps);

    const state = readState(result.taskDir);
    expect(state.state).toBe('DONE');
    expect(state.checkpoints[SUPERVISOR_MEMORY_NODE_ID]?.status).toBe('failed');
  });
});
