import { describe, expect, it } from 'vitest';
import { groupTasks, type ConversationTask } from '../src/panel/ui/conversation.js';

function task(taskId: string, conversationId: string, startedAt: string, updatedAt = startedAt): ConversationTask {
  return {
    taskId, conversationId, sessionId: conversationId, startedAt, updatedAt,
    input: '同一个问题', pipeline: 'chatbi', state: 'DONE',
    round: null, turn: null, degraded: false, gaps: [],
  };
}

describe('面板对话分组', () => {
  it('同一会话的重复提问保留为两轮，其他会话不混入', () => {
    const first = task('a-1', 'a', '2026-11-20T01:00:00Z');
    const next = task('a-2', 'a', '2026-11-20T03:00:00Z');
    const other = task('b-1', 'b', '2026-11-20T02:00:00Z');
    expect(groupTasks([next, other, first])).toEqual([[first, next], [other]]);
  });

  it('侧栏最近活动优先，但会话内仍按提问时间排列', () => {
    const first = task('a-1', 'a', '2026-11-20T01:00:00Z', '2026-11-20T04:00:00Z');
    const next = task('a-2', 'a', '2026-11-20T02:00:00Z');
    const other = task('b-1', 'b', '2026-11-20T03:00:00Z');
    expect(groupTasks([other, next, first])).toEqual([[first, next], [other]]);
  });
});
