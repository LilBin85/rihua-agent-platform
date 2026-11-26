import { describe, expect, it } from 'vitest';
import type { PlatformEvent, TraceEntry } from '../src/core/types.js';
import { buildRuntimeTimeline, yearFallbackQuestion } from '../src/panel/ui/story';

const requested = { start: '2026-01-01', end: '2026-12-31' };
const dataThrough = '2025-12-31';

describe('问数缺少指定年份的数据', () => {
  it('只更换完整年份，保留问题里的指标与筛选条件', () => {
    expect(yearFallbackQuestion('2026年华南洗衣凝珠销量是多少', requested, dataThrough))
      .toBe('2025年华南洗衣凝珠销量是多少');
  });

  it('多年份或非全年请求不提供一键替换', () => {
    expect(yearFallbackQuestion('比较2026年和2025年销量', requested, dataThrough)).toBeNull();
    expect(yearFallbackQuestion('2026年第一季度销量', { ...requested, end: '2026-03-31' }, dataThrough)).toBeNull();
  });
});

describe('M7-6 双事实源时间线（buildRuntimeTimeline）', () => {
  const sampleEvents: PlatformEvent[] = [
    {
      v: 1,
      ts: '2026-11-27T01:00:00.000Z',
      name: 'state.transition',
      taskId: 't1',
      from: 'ASKED',
      to: 'QUERYING',
      guards: { status: true, budget: true, schema: true, wallclock: true },
      reason: '按指标 gmv 查询',
    },
  ];

  it('老任务无 trace 时仅返回状态跃迁项', () => {
    const items = buildRuntimeTimeline(sampleEvents, []);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ source: 'event', kind: 'state.transition', depth: 0 });
  });

  it('合并状态事件与轨迹：配对 turn/tool、跳过 message.end、计算同 runId 嵌套 depth 且孤儿父 ID 回退 0', () => {
    const trace: TraceEntry[] = [
      {
        schemaVersion: 1,
        ts: '2026-11-27T01:00:01.000Z',
        taskId: 't1',
        node: 'query',
        runId: 'run-1',
        kind: 'turn.start',
        turnIndex: 1,
      },
      {
        schemaVersion: 1,
        ts: '2026-11-27T01:00:01.100Z',
        taskId: 't1',
        node: 'query',
        runId: 'run-1',
        kind: 'message.end',
        role: 'assistant',
        byteLength: 128,
      },
      {
        schemaVersion: 1,
        ts: '2026-11-27T01:00:01.200Z',
        taskId: 't1',
        node: 'query',
        runId: 'run-1',
        kind: 'tool.start',
        toolCallId: 'parent-1',
        toolName: 'codemode',
        argKeys: ['code'],
        argsBytes: 64,
        argsSha256: 'a'.repeat(64),
      },
      {
        schemaVersion: 1,
        ts: '2026-11-27T01:00:01.300Z',
        taskId: 't1',
        node: 'query',
        runId: 'run-1',
        kind: 'tool.end',
        toolCallId: 'child-1',
        parentToolCallId: 'parent-1',
        toolName: 'query_metric',
        executed: true,
        durationMs: 35,
        isError: false,
        resultBytes: 512,
      },
      {
        schemaVersion: 1,
        ts: '2026-11-27T01:00:01.400Z',
        taskId: 't1',
        node: 'query',
        runId: 'run-1',
        kind: 'policy.blocked',
        target: 'tool',
        toolName: 'query_metric',
        toolCallId: 'child-blocked',
        parentToolCallId: 'parent-1',
        code: 'raw_sql_rejected',
        reason: '禁止裸 SQL',
      },
      {
        schemaVersion: 1,
        ts: '2026-11-27T01:00:01.500Z',
        taskId: 't1',
        node: 'query',
        runId: 'run-1',
        kind: 'tool.end',
        toolCallId: 'parent-1',
        toolName: 'codemode',
        executed: true,
        durationMs: 80,
        isError: false,
        resultBytes: 1024,
      },
      {
        schemaVersion: 1,
        ts: '2026-11-27T01:00:01.600Z',
        taskId: 't1',
        node: 'query',
        runId: 'run-1',
        kind: 'tool.end',
        toolCallId: 'orphan-1',
        parentToolCallId: 'non-existent-parent',
        toolName: 'search_metrics',
        executed: true,
        durationMs: 12,
        isError: false,
        resultBytes: 64,
      },
      {
        schemaVersion: 1,
        ts: '2026-11-27T01:00:01.700Z',
        taskId: 't1',
        node: 'query',
        runId: 'run-1',
        kind: 'request.retry',
        source: 'agent',
        attempt: 1,
        maxAttempts: 3,
        delayMs: 2000,
        reason: '429 rate limit',
      },
      {
        schemaVersion: 1,
        ts: '2026-11-27T01:00:01.800Z',
        taskId: 't1',
        node: 'query',
        runId: 'run-1',
        kind: 'compaction.end',
        source: 'deterministic',
        reason: 'threshold',
        tokensBefore: 35000,
        tokensAfter: 12000,
        compactedCount: 4,
        aborted: false,
        willRetry: false,
        isError: false,
      },
      {
        schemaVersion: 1,
        ts: '2026-11-27T01:00:02.000Z',
        taskId: 't1',
        node: 'query',
        runId: 'run-1',
        kind: 'turn.end',
        turnIndex: 1,
        durationMs: 1000,
        toolResultCount: 2,
        isError: false,
      },
    ];

    const items = buildRuntimeTimeline(sampleEvents, trace);
    // message.end 与已配对的 turn.start / tool.start 不重复出现
    expect(items.some((item) => item.kind === 'message.end')).toBe(false);
    expect(items.some((item) => item.kind === 'turn.start')).toBe(false);
    expect(items.some((item) => item.kind === 'tool.start')).toBe(false);

    const childTool = items.find((item) => item.label.includes('query_metric') && item.kind === 'tool.end');
    expect(childTool?.depth).toBe(1);
    expect(childTool?.durationMs).toBe(35);

    const blocked = items.find((item) => item.kind === 'policy.blocked');
    expect(blocked?.depth).toBe(1);
    expect(blocked?.tone).toBe('warn');
    expect(blocked?.detail).toContain('raw_sql_rejected');

    const orphan = items.find((item) => item.label.includes('search_metrics'));
    expect(orphan?.depth).toBe(0);

    const turnEnd = items.find((item) => item.kind === 'turn.end');
    expect(turnEnd?.durationMs).toBe(1000);
    expect(items.some((item) => item.kind === 'request.retry')).toBe(true);
    expect(items.some((item) => item.kind === 'compaction.end' && item.detail.includes('35000 → 12000'))).toBe(true);
  });
});
