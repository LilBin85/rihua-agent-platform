import type { TaskSummary } from '../../core/inspect';

export type ConversationTask = TaskSummary & { conversationId: string };

/** 侧栏按最近活动排序，同一会话内按发起时间从旧到新展示。 */
export function groupTasks(tasks: readonly ConversationTask[]): ConversationTask[][] {
  const conversations = new Map<string, ConversationTask[]>();
  for (const task of [...tasks].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
    const turns = conversations.get(task.conversationId);
    if (turns === undefined) conversations.set(task.conversationId, [task]);
    else turns.push(task);
  }
  return [...conversations.values()].map((turns) =>
    turns.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || (a.turn ?? 0) - (b.turn ?? 0)),
  );
}

export function isFinished(state: string): boolean {
  return ['DONE', 'FAILED', 'CLARIFYING', 'DENIED', 'CANCELLED'].includes(state);
}
