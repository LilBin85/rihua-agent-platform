import type { PlatformEvent, TraceEntry } from '../../core/types';
import { DIMENSION_NAMES, METRIC_NAMES, dimensionName, metricName } from './labels';

/**
 * 展示层叙事（第三轮）：把事件契约翻译成"人话"，绝不把内部标识符上屏。
 *
 * 后端 `event.reason` 是给开发看的（"按指标 units_sold 查询"、"校验未通过（empty_result）"），
 * 这一层负责：① 替换其中的指标名/维度名；② 去掉校验错误码；③ 保持一句话、单行可读。
 */

export const STATE_LABEL: Record<string, string> = {
  ASKED: '收到提问',
  UNDERSTANDING: '理解问题',
  METRIC_MATCHING: '匹配口径',
  CLARIFYING: '需要澄清',
  QUERYING: '查询数据',
  SELF_CORRECT: '核对修正',
  VALIDATING: '校验结果',
  ANSWERING: '生成答案',
  DENIED: '权限不足',
  INIT: '开始',
  PLANNING: '制定计划',
  COLLECTING: '采集评论',
  ANALYZING: '分析洞察',
  DESIGNING: '设计方案',
  REVIEWING: '专家评审',
  REWORK: '修改方案',
  FINALIZING: '汇编报告',
  DONE: '完成',
  FAILED: '失败',
  CANCELLED: '已取消',
};

export function stateLabel(state: string): string {
  return STATE_LABEL[state] ?? '处理中';
}

/** 校验错误码 → 人话（这些码本来只该出现在日志里）。 */
const ISSUE_TEXT: Record<string, string> = {
  empty_result: '查询区间没有数据',
  null_values: '区间内无有效数值',
  unit_mismatch: '数值超出该指标的合理范围',
  growth_jump: '环比变化异常',
};

/**
 * 工程短语 → 日常说法。后端的 reason 是写给人看的技术描述
 * （"生成带证据链的答案"、"匹配认证指标"），演示时读起来像日志，这里统一换掉。
 * 长短语在前，避免被短语吃掉。
 */
const PHRASE_TEXT: [RegExp, string][] = [
  [/生成带证据链的答案（降级：校验提示见答案）/, '给出结论（附带注意事项）'],
  [/生成带证据链的答案/, '给出结论'],
  [/作答完成（降级：校验提示见答案）/, '完成（结果有注意事项）'],
  [/作答完成/, '完成'],
  [/校验查询结果合理性/, '核对结果是否合理'],
  [/校验未通过（([^）]+)），第 (\d+) 轮自纠错/, '第 $2 次核对发现问题（$1），重新取数'],
  [/校验未通过（([^）]+)）/, '核对发现问题（$1）'],
  [/按校验问题重查（第 (\d+) 轮）/, '第 $2 次重新取数'],
  [/重新校验（第 (\d+) 轮自纠错后）/, '第 $2 次核对'],
  [/按指标 ([^ ]+) 查询（经口径裁决）/, '按已确定的口径取数'],
  [/按指标 ([^ ]+) 查询/, '取数'],
  [/匹配认证指标/, '确定用哪个指标'],
  [/开始解析问题/, '读懂你的问题'],
  [/匹配口径/, '确定用哪个指标'],
  [/口径裁决建议澄清（置信度 ([0-9.]+)）：(.+)/, '口径不够明确（把握 $1）：$2'],
  [/口径裁决建议澄清，出选项/, '给出可选口径'],
  [/口径裁决：选 ([^（]+)（置信度 ([0-9.]+)）/, '选定指标（把握 $2）'],
  [/口径裁决未产出结论，出选项澄清/, '口径无法确定，给出可选项'],
  [/置信度不足或指标无法唯一确定，出选项澄清/, '问题有歧义，给出可选项'],
  [/命题不足以定位品类，产出澄清选项：(.+)/, '命题缺少品类信息，给出可选项'],
  [/同时命中研究类关键词（(.+?)）与查数类关键词（(.+?)）：混合命题按调研处理.*/, '这句话既像调研又像查数（$1 / $2），按调研处理'],
  [/命中研究类关键词：(.+)/, '判断为调研：出现了「$1」'],
  [/命中数据查询类关键词：(.+)/, '判断为查数：出现了「$1」'],
  [/关键词无法唯一判定，且当前为演示模式（不调用模型）/, '演示模式无法自动判断，请先选一个方向'],
  [/分类调用失败或输出不合法，按不确定处理/, '没能判断清楚，请先选一个方向'],
  [/编译期治理拒绝：(.+)/, '数据权限拒绝：$1'],
  [/制定研究计划/, '制定计划'],
  [/进入采集/, '开始采集评论'],
  [/进入分析/, '开始分析评论'],
  [/进入设计/, '开始写方案'],
  [/评审通过，进入 FINALIZING/, '评审通过'],
  [/按结构化 issues 返工/, '按评审意见修改'],
  [/FINALIZING 汇编完成/, '报告汇编完成'],
];

/**
 * 清理后端 reason：先换工程短语，再换内部标识。
 * 顺序很重要——短语里含指标名，先换短语才能得到自然的句子。
 */
export function humanize(text: string): string {
  let output = text;
  for (const [pattern, replacement] of PHRASE_TEXT) {
    output = output.replace(pattern, replacement);
  }
  // 校验错误码：括号里整体换成一句人话
  for (const [code, label] of Object.entries(ISSUE_TEXT)) {
    output = output.replace(new RegExp(`[（(]\\s*${code}\\s*[）)]`, 'g'), `（${label}）`);
    output = output.replaceAll(code, label);
  }
  // 已知指标名/维度名：单词形式（gmv）与下划线形式（units_sold）都要处理，
  // 按长度倒序替换，避免短名先吃掉长名的片段。
  const known = [...Object.keys(METRIC_NAMES), ...Object.keys(DIMENSION_NAMES)].sort((a, b) => b.length - a.length);
  for (const name of known) {
    output = output.replace(new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`, 'g'), (match) =>
      METRIC_NAMES[match] ?? dimensionName(match),
    );
  }
  // 词表外的下划线标识（表名/列名）统一收敛成中性词
  output = output.replace(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g, (match) => {
    const label = metricName(match);
    return label === '该指标' ? dimensionName(match) : label;
  });
  return output.replace(/\s{2,}/g, ' ').trim();
}

export interface TimelineStory {
  phase: string;
  detail: string;
  tone: 'ok' | 'warn' | 'bad' | 'dim';
  at: string;
}

const GUARD_NOTE: Record<string, string> = {
  status: '节点状态异常',
  budget: '预算超限',
  schema: '输出格式异常',
  wallclock: '超时',
};

function guardNote(event: PlatformEvent): string | null {
  const failed = Object.entries(event.guards)
    .filter(([, passed]) => !passed)
    .map(([name]) => GUARD_NOTE[name] ?? name);
  return failed.length === 0 ? null : `（${failed.join('、')}）`;
}

function toneOf(state: string): TimelineStory['tone'] {
  if (state === 'DONE') return 'ok';
  if (state === 'FAILED' || state === 'CANCELLED') return 'bad';
  if (state === 'CLARIFYING' || state === 'DENIED' || state === 'SELF_CORRECT') return 'warn';
  return 'dim';
}

/** 事件 → 一句人话。返回 null 表示这一步不值得展示。 */
export function eventToStory(event: PlatformEvent): TimelineStory | null {
  if (event.name === 'budget.warning') {
    return { phase: '预算提醒', detail: '这一步的开销接近上限，已自动降级继续', tone: 'warn', at: event.ts };
  }
  if (event.name === 'context.compacted') {
    return { phase: '整理上下文', detail: '把过长的历史压短，关键信息保留', tone: 'dim', at: event.ts };
  }
  if (event.name === 'node.reused') {
    return { phase: '复用结果', detail: '这一步之前已跑完，直接沿用，不重复计算', tone: 'dim', at: event.ts };
  }
  if (event.name === 'caliber.arbitrated') {
    return { phase: '口径裁决', detail: humanize(event.reason ?? '在多个口径中选定一个'), tone: 'warn', at: event.ts };
  }
  if (event.name === 'route.decided') {
    return {
      phase: '识别意图',
      detail: humanize(event.reason ?? '已判断该由哪条流水线处理'),
      tone: 'dim',
      at: event.ts,
    };
  }
  if (event.name === 'session.context') {
    return {
      phase: '接上上文',
      detail: humanize(event.reason ?? '带上了本会话前几轮的信息'),
      tone: 'dim',
      at: event.ts,
    };
  }
  if (event.name === 'state.transition') {
    if (event.from === event.to) return null;
    const note = guardNote(event);
    const base = event.reason === undefined ? '' : humanize(event.reason);
    return {
      phase: stateLabel(event.to),
      detail: note === null ? base : `${base} ${note}`.trim(),
      tone: toneOf(event.to),
      at: event.ts,
    };
  }
  return null;
}

export function eventsToStories(events: readonly PlatformEvent[]): TimelineStory[] {
  return events
    .map(eventToStory)
    .filter((story): story is TimelineStory => story !== null)
    .reverse();
}

/** M7-6：节点中文标签（用于运行轨迹与节点会话折叠区）。 */
export const NODE_LABEL: Record<string, string> = {
  plan: '规划',
  scout: '采集',
  analyst: '分析',
  designer: '设计',
  critic: '评审',
  memory: '记忆',
  understand: '理解问题',
  query: '取数',
  arbitrate: '口径裁决',
  answer: '生成答案',
  route: '意图路由',
};

export function nodeLabel(node: string | undefined): string {
  if (node === undefined || node.length === 0) return '任务';
  return NODE_LABEL[node] ?? node;
}

export interface RuntimeTimelineItem {
  id: string;
  ts: string;
  source: 'event' | 'trace';
  kind: string;
  node?: string;
  label: string;
  detail: string;
  durationMs?: number;
  depth: number;
  tone: 'ok' | 'warn' | 'bad' | 'dim';
}

const COMPACTION_REASON_LABEL: Record<string, string> = {
  manual: '手动触发',
  threshold: '阈值触发',
  overflow: '上下文溢出',
};

const COMPACTION_SOURCE_LABEL: Record<string, string> = {
  pi_native: 'Pi 原生压缩',
  deterministic: '确定性压缩',
};

const BUDGET_DIMENSION_LABEL: Record<string, string> = {
  tokens: 'Token 上限',
  toolCalls: '工具调用次数',
  llmCalls: '模型调用次数',
  wallclockMs: '耗时上限',
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * M7-6：合并双事实源时间线（events.jsonl 状态跃迁 + trace.jsonl Pi 运行时轨迹）。
 *
 * - 配对 start/end（turn/tool/agent/request/compaction）避免刷屏；
 * - 不逐条渲染 `message.end`；
 * - 按同 `runId` 内 `parentToolCallId` 计算嵌套 `depth`（孤儿父 ID 安全回退 0）；
 * - 按时间戳升序稳定排序，老任务无 trace 时仅输出状态跃迁。
 */
export function buildRuntimeTimeline(
  events: readonly PlatformEvent[],
  trace: readonly TraceEntry[],
): RuntimeTimelineItem[] {
  const rows: { order: number; item: RuntimeTimelineItem }[] = [];
  let order = 0;

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (event === undefined) continue;
    const story = eventToStory(event);
    if (story === null) continue;
    rows.push({
      order: order++,
      item: {
        id: `event-${index}`,
        ts: event.ts,
        source: 'event',
        kind: event.name,
        ...(event.node === undefined ? {} : { node: event.node }),
        label: story.phase,
        detail: story.detail,
        depth: 0,
        tone: story.tone,
      },
    });
  }

  // 预扫描同 runId 内的成对结束事件与父子工具调用关系
  const endedAgents = new Set<string>();
  const endedTurns = new Set<string>();
  const endedTools = new Set<string>();
  const endedRequests = new Set<string>();
  const endedCompactions = new Set<string>();
  const toolStartMeta = new Map<string, { argKeys: string[]; argsBytes: number }>();
  const toolParent = new Map<string, string | undefined>();

  for (const entry of trace) {
    if (entry.kind === 'agent.end') endedAgents.add(entry.runId);
    if (entry.kind === 'turn.end') endedTurns.add(`${entry.runId}:${entry.turnIndex}`);
    if (entry.kind === 'tool.start') {
      const key = `${entry.runId}:${entry.toolCallId}`;
      toolStartMeta.set(key, { argKeys: entry.argKeys, argsBytes: entry.argsBytes });
      toolParent.set(key, entry.parentToolCallId);
    }
    if (entry.kind === 'tool.end') {
      const key = `${entry.runId}:${entry.toolCallId}`;
      endedTools.add(key);
      if (!toolParent.has(key)) toolParent.set(key, entry.parentToolCallId);
    }
    if (entry.kind === 'policy.blocked' && entry.toolCallId !== undefined) {
      const key = `${entry.runId}:${entry.toolCallId}`;
      if (!toolParent.has(key)) toolParent.set(key, entry.parentToolCallId);
    }
    if (entry.kind === 'request.end') endedRequests.add(`${entry.runId}:${entry.attemptId}`);
    if (entry.kind === 'compaction.end') endedCompactions.add(`${entry.runId}:${entry.source}`);
  }

  const depthOf = (runId: string, parentToolCallId: string | undefined): number => {
    let depth = 0;
    let current = parentToolCallId;
    const visited = new Set<string>();
    while (current !== undefined) {
      const key = `${runId}:${current}`;
      if (visited.has(key) || !toolParent.has(key)) break;
      visited.add(key);
      depth += 1;
      current = toolParent.get(key);
    }
    return depth;
  };

  for (let index = 0; index < trace.length; index += 1) {
    const entry = trace[index];
    if (entry === undefined || entry.kind === 'message.end') continue;

    const id = `trace-${index}`;
    const nodeText = nodeLabel(entry.node);

    if (entry.kind === 'agent.start') {
      if (endedAgents.has(entry.runId)) continue;
      rows.push({
        order: order++,
        item: {
          id,
          ts: entry.ts,
          source: 'trace',
          kind: entry.kind,
          node: entry.node,
          label: `${nodeText} · 启动会话`,
          detail: entry.modelId === undefined ? '运行中' : `模型 ${entry.modelId}`,
          depth: 0,
          tone: 'dim',
        },
      });
      continue;
    }

    if (entry.kind === 'agent.end') {
      const statusText =
        entry.outcome === 'ok' ? '正常结束' : entry.outcome === 'aborted' ? '已中止' : '异常结束';
      rows.push({
        order: order++,
        item: {
          id,
          ts: entry.ts,
          source: 'trace',
          kind: entry.kind,
          node: entry.node,
          label: `${nodeText} · 会话结束`,
          detail: `${statusText} · 耗时 ${entry.durationMs}ms${entry.willRetry ? '（待重试）' : ''}`,
          durationMs: entry.durationMs,
          depth: 0,
          tone: entry.outcome === 'ok' ? 'ok' : 'bad',
        },
      });
      continue;
    }

    if (entry.kind === 'turn.start') {
      if (endedTurns.has(`${entry.runId}:${entry.turnIndex}`)) continue;
      rows.push({
        order: order++,
        item: {
          id,
          ts: entry.ts,
          source: 'trace',
          kind: entry.kind,
          node: entry.node,
          label: `${nodeText} · 回合 #${entry.turnIndex}`,
          detail: '进行中',
          depth: 0,
          tone: 'dim',
        },
      });
      continue;
    }

    if (entry.kind === 'turn.end') {
      rows.push({
        order: order++,
        item: {
          id,
          ts: entry.ts,
          source: 'trace',
          kind: entry.kind,
          node: entry.node,
          label: `${nodeText} · 回合 #${entry.turnIndex}`,
          detail: `耗时 ${entry.durationMs}ms · 工具结果 ${entry.toolResultCount} 项${entry.isError ? ' · 出错' : ''}`,
          durationMs: entry.durationMs,
          depth: 0,
          tone: entry.isError ? 'bad' : 'dim',
        },
      });
      continue;
    }

    if (entry.kind === 'tool.start') {
      const key = `${entry.runId}:${entry.toolCallId}`;
      if (endedTools.has(key)) continue;
      rows.push({
        order: order++,
        item: {
          id,
          ts: entry.ts,
          source: 'trace',
          kind: entry.kind,
          node: entry.node,
          label: `${nodeText} · 工具 ${entry.toolName}`,
          detail: `调用中 · 参数 ${formatBytes(entry.argsBytes)}`,
          depth: depthOf(entry.runId, entry.parentToolCallId),
          tone: 'dim',
        },
      });
      continue;
    }

    if (entry.kind === 'tool.end') {
      const key = `${entry.runId}:${entry.toolCallId}`;
      const startMeta = toolStartMeta.get(key);
      const parts: string[] = [];
      if (!entry.executed) {
        parts.push('未执行（已被拦截）');
      } else if (entry.durationMs !== undefined) {
        parts.push(`耗时 ${entry.durationMs}ms`);
      }
      if (startMeta !== undefined && startMeta.argKeys.length > 0) {
        parts.push(`参数键 ${startMeta.argKeys.join(', ')}`);
      }
      parts.push(`结果 ${formatBytes(entry.resultBytes)}`);
      if (entry.isError) parts.push('失败');
      rows.push({
        order: order++,
        item: {
          id,
          ts: entry.ts,
          source: 'trace',
          kind: entry.kind,
          node: entry.node,
          label: `${nodeText} · 工具 ${entry.toolName}`,
          detail: parts.join(' · '),
          ...(entry.durationMs === undefined ? {} : { durationMs: entry.durationMs }),
          depth: depthOf(entry.runId, entry.parentToolCallId),
          tone: !entry.executed ? 'warn' : entry.isError ? 'bad' : 'ok',
        },
      });
      continue;
    }

    if (entry.kind === 'policy.blocked') {
      const subject = entry.toolName ?? (entry.target === 'llm' ? '模型调用' : '工具调用');
      rows.push({
        order: order++,
        item: {
          id,
          ts: entry.ts,
          source: 'trace',
          kind: entry.kind,
          node: entry.node,
          label: `${nodeText} · 策略拦截`,
          detail: `${subject}（${entry.code}）：${entry.reason}`,
          depth: depthOf(entry.runId, entry.parentToolCallId),
          tone: 'warn',
        },
      });
      continue;
    }

    if (entry.kind === 'request.start') {
      if (endedRequests.has(`${entry.runId}:${entry.attemptId}`)) continue;
      rows.push({
        order: order++,
        item: {
          id,
          ts: entry.ts,
          source: 'trace',
          kind: entry.kind,
          node: entry.node,
          label: `${nodeText} · 模型请求`,
          detail: `${entry.modelId} · 预估输入 ${entry.estimatedInputTokens} tokens`,
          depth: 0,
          tone: 'dim',
        },
      });
      continue;
    }

    if (entry.kind === 'request.end') {
      const statusText =
        entry.status === 'ok' ? '成功' : entry.status === 'aborted' ? '取消' : '失败';
      const tags: string[] = [];
      if (entry.usageEstimated === true) tags.push('保守估算');
      if (entry.overrun === true) tags.push('超预扣');
      rows.push({
        order: order++,
        item: {
          id,
          ts: entry.ts,
          source: 'trace',
          kind: entry.kind,
          node: entry.node,
          label: `${nodeText} · 模型请求`,
          detail: `${entry.modelId} · ${statusText} · 耗时 ${entry.durationMs}ms${tags.length > 0 ? `（${tags.join('、')}）` : ''}`,
          durationMs: entry.durationMs,
          depth: 0,
          tone: entry.status === 'ok' && entry.overrun !== true ? 'ok' : entry.overrun === true ? 'warn' : 'bad',
        },
      });
      continue;
    }

    if (entry.kind === 'request.blocked') {
      const dim = BUDGET_DIMENSION_LABEL[entry.dimension] ?? entry.dimension;
      rows.push({
        order: order++,
        item: {
          id,
          ts: entry.ts,
          source: 'trace',
          kind: entry.kind,
          node: entry.node,
          label: `${nodeText} · 预算拦截`,
          detail: `${entry.modelId} · 触发${dim}（上限 ${entry.limit}）`,
          depth: 0,
          tone: 'bad',
        },
      });
      continue;
    }

    if (entry.kind === 'request.retry') {
      rows.push({
        order: order++,
        item: {
          id,
          ts: entry.ts,
          source: 'trace',
          kind: entry.kind,
          node: entry.node,
          label: `${nodeText} · 请求重试`,
          detail: `第 ${entry.attempt}/${entry.maxAttempts} 次 · 等待 ${entry.delayMs}ms${entry.reason ? ` · ${entry.reason}` : ''}`,
          depth: 0,
          tone: 'warn',
        },
      });
      continue;
    }

    if (entry.kind === 'compaction.start') {
      if (endedCompactions.has(`${entry.runId}:${entry.source}`)) continue;
      rows.push({
        order: order++,
        item: {
          id,
          ts: entry.ts,
          source: 'trace',
          kind: entry.kind,
          node: entry.node,
          label: `${nodeText} · 上下文压缩`,
          detail: `${COMPACTION_SOURCE_LABEL[entry.source] ?? entry.source}（${COMPACTION_REASON_LABEL[entry.reason] ?? entry.reason}）`,
          depth: 0,
          tone: 'dim',
        },
      });
      continue;
    }

    if (entry.kind === 'compaction.end') {
      const parts = [
        `${COMPACTION_SOURCE_LABEL[entry.source] ?? entry.source}（${COMPACTION_REASON_LABEL[entry.reason] ?? entry.reason}）`,
      ];
      if (entry.tokensBefore !== undefined && entry.tokensAfter !== undefined) {
        parts.push(`${entry.tokensBefore} → ${entry.tokensAfter} tokens`);
      }
      if (entry.compactedCount !== undefined) {
        parts.push(`清理 ${entry.compactedCount} 条`);
      }
      if (entry.aborted) parts.push('已中止');
      else if (entry.isError) parts.push('失败');
      rows.push({
        order: order++,
        item: {
          id,
          ts: entry.ts,
          source: 'trace',
          kind: entry.kind,
          node: entry.node,
          label: `${nodeText} · 上下文压缩`,
          detail: parts.join(' · '),
          depth: 0,
          tone: entry.isError || entry.aborted ? 'warn' : 'dim',
        },
      });
    }
  }

  return rows
    .sort((left, right) => left.item.ts.localeCompare(right.item.ts) || left.order - right.order)
    .map((row) => row.item);
}

/** 极简 Markdown 渲染（标题/引用/表格行），不为一个函数引解析器（R-SIM-07）。 */
export function renderMiniMarkdown(markdown: string): { type: 'h1' | 'h2' | 'row' | 'text' | 'quote'; text: string }[] {
  return markdown
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      if (line.startsWith('# ')) return { type: 'h1' as const, text: line.slice(2) };
      if (line.startsWith('## ')) return { type: 'h2' as const, text: line.slice(3) };
      if (line.startsWith('> ')) return { type: 'quote' as const, text: line.slice(2) };
      if (line.startsWith('|')) return { type: 'row' as const, text: line };
      return { type: 'text' as const, text: line.replace(/\*\*/g, '') };
    });
}

/** 只对明确的整年问题提供一键改查，季度及跨年区间留给用户选择。 */
export function yearFallbackQuestion(
  question: string,
  requested: { start: string; end: string },
  dataThrough: string,
): string | null {
  const requestedYear = requested.start.slice(0, 4);
  const availableYear = dataThrough.slice(0, 4);
  if (requested.start !== `${requestedYear}-01-01` || requested.end !== `${requestedYear}-12-31`) return null;
  if (dataThrough !== `${availableYear}-12-31` || requestedYear <= availableYear) return null;
  const years = question.match(/\d{4}年/g);
  if (years?.length !== 1 || years[0] !== `${requestedYear}年`) return null;
  return question.replace(`${requestedYear}年`, `${availableYear}年`);
}

/** chatbi 答案产物的固定位置（线性流程、不写 checkpoint）。 */
export const CHATBI_ANSWER_RESULT = 'answer/result.json';
export const CHATBI_ANSWER_MD = 'answer/answer.md';
/** 统一入口的澄清任务把选项写在 route/decision.json（M5.5-2）。 */
export const ROUTE_DECISION = 'route/decision.json';

/**
 * 答案产物的候选路径，按优先级排列。
 *
 * 为什么需要回落：rihua 通过 checkpoint 记录产出路径，而 chatbi 是线性流程、
 * `state.checkpoints` 恒为空——只从 checkpoint 找 answer 节点会让 chatbi 的答案
 * 与澄清选项永远渲染不出来（表现为"卡住：只有几行步骤，没有内容"）。
 */
export function answerCandidates(nodes: readonly { node: string; outputPath: string }[]): string[] {
  const answer = nodes.find((node) => node.node === 'answer');
  const fromCheckpoint =
    answer === undefined
      ? []
      : [answer.outputPath.replace(/answer\.md$/, 'result.json'), answer.outputPath];
  return [...fromCheckpoint, CHATBI_ANSWER_RESULT, CHATBI_ANSWER_MD];
}
