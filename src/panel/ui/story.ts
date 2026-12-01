import type { PlatformEvent, TraceEntry } from '../../core/types';
import { DIMENSION_NAMES, METRIC_NAMES, artifactLabel, dimensionName, metricName } from './labels';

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
  RUNNING: '分析调度',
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
const PHRASE_TEXT: [RegExp, string | ((...args: string[]) => string)][] = [
  [/开始执行子代理 ([a-z-]+)（runId=[^）]+）/, (_m, id: string) => `开始执行${nodeLabel(id)}`],
  [
    /完成子代理 ([a-z-]+)（status=([^,，）]+),\s*turns=(\d+)）/,
    (_m, id: string, status: string, turns: string) =>
      `${nodeLabel(id)}完成（${status === 'ok' ? '正常' : status === 'degraded' ? '降级' : '失败'}，${turns} 回合）`,
  ],
  [/子代理 ([a-z-]+) 执行失败（turns=(\d+)）/, (_m, id: string, turns: string) => `${nodeLabel(id)}执行失败（${turns} 回合）`],
  [/开始执行 Supervisor 主控调度/, '开始主控分析调度'],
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
  [/命中非垂类范围关键词：(.+)/, '识别为非日化业务问题（$1）'],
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
  [/全局 wallclock 超限/g, '总耗时达到上限'],
  [/wallclock/g, '总耗时'],
  [/FINALIZING/g, '报告汇编'],
  [/长期记忆写入 failed/g, '长期记忆写入未完成'],
  [/degraded/g, '降级模式'],
];

/**
 * 清理后端 reason：先换工程短语，再换内部标识。
 * 顺序很重要——短语里含指标名，先换短语才能得到自然的句子。
 */
export function humanize(text: string): string {
  let output = text;
  for (const [pattern, replacement] of PHRASE_TEXT) {
    output =
      typeof replacement === 'string'
        ? output.replace(pattern, replacement)
        : output.replace(pattern, replacement);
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
  if (event.name === 'subagent.dispatched') {
    const base = event.reason === undefined ? `开始执行${nodeLabel(event.node)}` : humanize(event.reason);
    return {
      phase: '派发子代理',
      detail: base,
      tone: 'dim',
      at: event.ts,
    };
  }
  if (event.name === 'subagent.completed') {
    const note = guardNote(event);
    const base = event.reason === undefined ? `${nodeLabel(event.node)}完成` : humanize(event.reason);
    const isFailed =
      !event.guards.status ||
      event.reason?.includes('failed') === true ||
      event.reason?.includes('失败') === true;
    const isDegraded =
      !event.guards.budget ||
      !event.guards.wallclock ||
      event.reason?.includes('degraded') === true;
    return {
      phase: '子代理完成',
      detail: note === null ? base : `${base} ${note}`.trim(),
      tone: isFailed ? 'bad' : isDegraded ? 'warn' : 'ok',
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

/**
 * 事件 → 展示用叙事，附带稳定 id（events.jsonl 只追加，旧事件序号不变），
 * 供列表以稳定 key 渲染：新事件插到列表前面时，已展开的行不会错挂到别的行上。
 */
export function eventsToStories(events: readonly PlatformEvent[]): (TimelineStory & { id: string })[] {
  return events
    .map((event, index) => {
      const story = eventToStory(event);
      return story === null ? null : { ...story, id: `event-${index}` };
    })
    .filter((story): story is TimelineStory & { id: string } => story !== null)
    .reverse();
}

/** M7-6 / M9：节点中文标签（用于运行轨迹、节点会话折叠区与扩展配置页）。 */
export const NODE_LABEL: Record<string, string> = {
  supervisor: '主控调度',
  'data-analyst': '数据问数',
  'review-scout': '评论采集',
  'product-designer': '方案设计',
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

  /**
   * trace 行的公共字段只写一处：id 规则（`trace-<序号>`）、时间戳、来源、节点、order 递增
   * 都在这里，各分支只给 label/detail/tone 与差异字段（durationMs/depth）。
   */
  const pushTrace = (
    index: number,
    entry: TraceEntry,
    fields: Pick<RuntimeTimelineItem, 'label' | 'detail' | 'tone'> & { depth?: number; durationMs?: number },
  ): void => {
    rows.push({
      order: order++,
      item: {
        id: `trace-${index}`,
        ts: entry.ts,
        source: 'trace',
        kind: entry.kind,
        node: entry.node,
        label: fields.label,
        detail: fields.detail,
        ...(fields.durationMs === undefined ? {} : { durationMs: fields.durationMs }),
        depth: fields.depth ?? 0,
        tone: fields.tone,
      },
    });
  };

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

  // 预扫描同 runId 及跨 parentRunId 内的成对结束事件与父子工具调用关系
  interface ToolTraceNode {
    readonly runId: string;
    readonly parentRunId?: string;
    readonly parentToolCallId?: string;
  }
  const traceKey = (runId: string, toolCallId: string): string => `${runId}\u0000${toolCallId}`;
  const endedAgents = new Set<string>();
  const endedTurns = new Set<string>();
  const endedTools = new Set<string>();
  const endedRequests = new Set<string>();
  const endedCompactions = new Set<string>();
  const toolStartMeta = new Map<string, { argKeys: string[]; argsBytes: number }>();
  const toolNodes = new Map<string, ToolTraceNode>();

  const registerToolNode = (
    runId: string,
    toolCallId: string,
    parentRunId: string | undefined,
    parentToolCallId: string | undefined,
  ): void => {
    const key = traceKey(runId, toolCallId);
    const existing = toolNodes.get(key);
    if (existing === undefined) {
      toolNodes.set(key, {
        runId,
        ...(parentRunId !== undefined ? { parentRunId } : {}),
        ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
      });
    } else {
      const mergedParentRunId = existing.parentRunId ?? parentRunId;
      const mergedParentToolCallId = existing.parentToolCallId ?? parentToolCallId;
      toolNodes.set(key, {
        runId,
        ...(mergedParentRunId !== undefined ? { parentRunId: mergedParentRunId } : {}),
        ...(mergedParentToolCallId !== undefined ? { parentToolCallId: mergedParentToolCallId } : {}),
      });
    }
  };

  for (const entry of trace) {
    if (entry.kind === 'agent.end') endedAgents.add(entry.runId);
    if (entry.kind === 'turn.end') endedTurns.add(traceKey(entry.runId, String(entry.turnIndex)));
    if (entry.kind === 'tool.start') {
      const key = traceKey(entry.runId, entry.toolCallId);
      toolStartMeta.set(key, { argKeys: entry.argKeys, argsBytes: entry.argsBytes });
      registerToolNode(entry.runId, entry.toolCallId, entry.parentRunId, entry.parentToolCallId);
    }
    if (entry.kind === 'tool.end') {
      const key = traceKey(entry.runId, entry.toolCallId);
      endedTools.add(key);
      registerToolNode(entry.runId, entry.toolCallId, entry.parentRunId, entry.parentToolCallId);
    }
    if (entry.kind === 'policy.blocked' && entry.toolCallId !== undefined) {
      registerToolNode(entry.runId, entry.toolCallId, entry.parentRunId, entry.parentToolCallId);
    }
    if (entry.kind === 'request.end') endedRequests.add(traceKey(entry.runId, entry.attemptId));
    if (entry.kind === 'compaction.end') endedCompactions.add(traceKey(entry.runId, entry.source));
  }

  /** 解析当前条目的直接父工具键：先同 runId 内查，未命中再沿 parentRunId + parentToolCallId 跨 run 查找。 */
  const resolveParentKey = (
    runId: string,
    parentRunId: string | undefined,
    parentToolCallId: string | undefined,
  ): string | null => {
    if (parentToolCallId === undefined) return null;
    const sameRunKey = traceKey(runId, parentToolCallId);
    if (toolNodes.has(sameRunKey)) return sameRunKey;
    if (parentRunId !== undefined) {
      const crossRunKey = traceKey(parentRunId, parentToolCallId);
      if (toolNodes.has(crossRunKey)) return crossRunKey;
    }
    return null;
  };

  const depthOf = (
    runId: string,
    parentRunId: string | undefined,
    parentToolCallId: string | undefined,
  ): number => {
    let depth = 0;
    let currentKey = resolveParentKey(runId, parentRunId, parentToolCallId);
    const visited = new Set<string>();
    while (currentKey !== null) {
      if (visited.has(currentKey)) break;
      const meta = toolNodes.get(currentKey);
      if (meta === undefined) break;
      visited.add(currentKey);
      depth += 1;
      currentKey = resolveParentKey(meta.runId, meta.parentRunId, meta.parentToolCallId);
    }
    return depth;
  };

  for (let index = 0; index < trace.length; index += 1) {
    const entry = trace[index];
    if (entry === undefined || entry.kind === 'message.end') continue;

    const nodeText = nodeLabel(entry.node);
    const baseDepth = depthOf(entry.runId, entry.parentRunId, entry.parentToolCallId);

    if (entry.kind === 'agent.start') {
      if (endedAgents.has(entry.runId)) continue;
      pushTrace(index, entry, {
        label: `${nodeText} · 启动会话`,
        detail: entry.modelId === undefined ? '运行中' : `模型 ${entry.modelId}`,
        depth: baseDepth,
        tone: 'dim',
      });
      continue;
    }

    if (entry.kind === 'agent.end') {
      const statusText =
        entry.outcome === 'ok' ? '正常结束' : entry.outcome === 'aborted' ? '已中止' : '异常结束';
      pushTrace(index, entry, {
        label: `${nodeText} · 会话结束`,
        detail: `${statusText} · 耗时 ${entry.durationMs}ms${entry.willRetry ? '（待重试）' : ''}`,
        durationMs: entry.durationMs,
        depth: baseDepth,
        tone: entry.outcome === 'ok' ? 'ok' : 'bad',
      });
      continue;
    }

    if (entry.kind === 'turn.start') {
      if (endedTurns.has(traceKey(entry.runId, String(entry.turnIndex)))) continue;
      pushTrace(index, entry, {
        label: `${nodeText} · 回合 #${entry.turnIndex}`,
        detail: '进行中',
        depth: baseDepth,
        tone: 'dim',
      });
      continue;
    }

    if (entry.kind === 'turn.end') {
      pushTrace(index, entry, {
        label: `${nodeText} · 回合 #${entry.turnIndex}`,
        detail: `耗时 ${entry.durationMs}ms · 工具结果 ${entry.toolResultCount} 项${entry.isError ? ' · 出错' : ''}`,
        durationMs: entry.durationMs,
        depth: baseDepth,
        tone: entry.isError ? 'bad' : 'dim',
      });
      continue;
    }

    if (entry.kind === 'tool.start') {
      if (endedTools.has(traceKey(entry.runId, entry.toolCallId))) continue;
      pushTrace(index, entry, {
        label: `${nodeText} · 工具 ${entry.toolName}`,
        detail: `调用中 · 参数 ${formatBytes(entry.argsBytes)}`,
        depth: baseDepth,
        tone: 'dim',
      });
      continue;
    }

    if (entry.kind === 'tool.end') {
      const key = traceKey(entry.runId, entry.toolCallId);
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
      pushTrace(index, entry, {
        label: `${nodeText} · 工具 ${entry.toolName}`,
        detail: parts.join(' · '),
        durationMs: entry.durationMs,
        depth: baseDepth,
        tone: !entry.executed ? 'warn' : entry.isError ? 'bad' : 'ok',
      });
      continue;
    }

    if (entry.kind === 'policy.blocked') {
      const subject = entry.toolName ?? (entry.target === 'llm' ? '模型调用' : '工具调用');
      pushTrace(index, entry, {
        label: `${nodeText} · 策略拦截`,
        detail: `${subject}（${entry.code}）：${entry.reason}`,
        depth: baseDepth,
        tone: 'warn',
      });
      continue;
    }

    if (entry.kind === 'request.start') {
      if (endedRequests.has(traceKey(entry.runId, entry.attemptId))) continue;
      pushTrace(index, entry, {
        label: `${nodeText} · 模型请求`,
        detail: `${entry.modelId} · 预估输入 ${entry.estimatedInputTokens} tokens`,
        depth: baseDepth,
        tone: 'dim',
      });
      continue;
    }

    if (entry.kind === 'request.end') {
      const statusText = entry.status === 'ok' ? '成功' : entry.status === 'aborted' ? '取消' : '失败';
      const tags: string[] = [];
      if (entry.usageEstimated === true) tags.push('保守估算');
      if (entry.overrun === true) tags.push('超预扣');
      pushTrace(index, entry, {
        label: `${nodeText} · 模型请求`,
        detail: `${entry.modelId} · ${statusText} · 耗时 ${entry.durationMs}ms${tags.length > 0 ? `（${tags.join('、')}）` : ''}`,
        durationMs: entry.durationMs,
        depth: baseDepth,
        tone: entry.status === 'ok' && entry.overrun !== true ? 'ok' : entry.overrun === true ? 'warn' : 'bad',
      });
      continue;
    }

    if (entry.kind === 'request.blocked') {
      const dim = BUDGET_DIMENSION_LABEL[entry.dimension] ?? entry.dimension;
      pushTrace(index, entry, {
        label: `${nodeText} · 预算拦截`,
        detail: `${entry.modelId} · 触发${dim}（上限 ${entry.limit}）`,
        depth: baseDepth,
        tone: 'bad',
      });
      continue;
    }

    if (entry.kind === 'request.retry') {
      pushTrace(index, entry, {
        label: `${nodeText} · 请求重试`,
        detail: `第 ${entry.attempt}/${entry.maxAttempts} 次 · 等待 ${entry.delayMs}ms${entry.reason ? ` · ${entry.reason}` : ''}`,
        depth: baseDepth,
        tone: 'warn',
      });
      continue;
    }

    if (entry.kind === 'compaction.start') {
      if (endedCompactions.has(traceKey(entry.runId, entry.source))) continue;
      pushTrace(index, entry, {
        label: `${nodeText} · 上下文压缩`,
        detail: `${COMPACTION_SOURCE_LABEL[entry.source] ?? entry.source}（${COMPACTION_REASON_LABEL[entry.reason] ?? entry.reason}）`,
        depth: baseDepth,
        tone: 'dim',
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
      pushTrace(index, entry, {
        label: `${nodeText} · 上下文压缩`,
        detail: parts.join(' · '),
        depth: baseDepth,
        tone: entry.isError || entry.aborted ? 'warn' : 'dim',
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

/** M9 Supervisor 与历史 chatbi 答案产物的固定位置。 */
export const DATA_ANALYST_QUERIES = 'data/queries.json';
export const SUPERVISOR_FINAL_RESPONSE = 'final-response.md';
export const CHATBI_ANSWER_RESULT = 'answer/result.json';
export const CHATBI_ANSWER_MD = 'answer/answer.md';
/** 统一入口的澄清任务把选项写在 route/decision.json（M5.5-2）。 */
export const ROUTE_DECISION = 'route/decision.json';

/**
 * 答案产物的候选路径，按优先级排列。
 *
 * 为什么需要回落：M9 `supervisor` 与 `rihua` 通过 checkpoint 记录产出路径，而历史 `chatbi` 是线性流程、
 * `state.checkpoints` 恒为空——只从 checkpoint 找 answer 节点会让 chatbi 的答案与澄清选项永远渲染不出来。
 */
export function answerCandidates(
  nodes: readonly { node: string; outputPath: string }[],
  pipeline?: string | null,
): string[] {
  const dataAnalyst = nodes.find((node) => node.node === 'data-analyst');
  const hasSupervisor = nodes.some((node) => node.node === 'supervisor');
  const m9Candidates =
    dataAnalyst !== undefined
      ? [dataAnalyst.outputPath, DATA_ANALYST_QUERIES]
      : pipeline === 'supervisor' || hasSupervisor
        ? [DATA_ANALYST_QUERIES]
        : [];

  const answer = nodes.find((node) => node.node === 'answer');
  const fromCheckpoint =
    answer === undefined
      ? []
      : [answer.outputPath.replace(/answer\.md$/, 'result.json'), answer.outputPath];

  return [...new Set([...m9Candidates, ...fromCheckpoint, CHATBI_ANSWER_RESULT, CHATBI_ANSWER_MD])];
}

export interface ReportMetaChip {
  label: string;
  tone?: 'ok' | 'warn' | 'dim';
}

export type MarkdownBlock =
  | { type: 'h1' | 'h2' | 'h3' | 'quote' | 'paragraph'; text: string }
  | { type: 'list'; items: string[] }
  | { type: 'table'; headers: string[]; rows: string[][] };

export interface ParsedReport {
  title: string | null;
  metaChips: ReportMetaChip[];
  mainBlocks: MarkdownBlock[];
  appendixSections: { title: string; blocks: MarkdownBlock[] }[];
}

/**
 * 清理报告正文里的内部标识符与工程术语：
 * 替换口径 queryId、数据集内部路径、过滤条件表达式、工程状态词及冗余 Markdown 修饰符。
 */
export function cleanReportText(text: string): string {
  return text
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*/g, '')
    .replace(/([a-zA-Z0-9_]+)\s*·\s*queryId=[a-f0-9]+/gi, (_, metricId: string) => `${metricName(metricId)} · 语义层认证口径`)
    .replace(/queryId=[a-f0-9]+/gi, '语义层认证口径')
    .replace(/[（(]模拟数据集[，,]\s*见\s*data\/dataset-manifest\.json[）)]/g, '（模拟演示数据集）')
    .replace(/见\s*data\/dataset-manifest\.json/g, '模拟演示数据集')
    .replace(/raw\/reviews\.jsonl/g, '原始评论样本')
    .replace(/\b([a-zA-Z_]+)\s+in\s+\[([^\]]+)\]/g, (_, dim: string, values: string) => `${dimensionName(dim)}：${values.trim()}`)
    .replace(/状态[：:]\s*ok\b/gi, '状态：正常')
    .replace(/状态[：:]\s*degraded\b/gi, '状态：降级')
    .replace(/(?<![a-zA-Z0-9_-])ins-[a-z0-9-]+(?:\s*[（(](P\d)[）)])?/gi, (_, priority?: string) =>
      priority === undefined ? '重点洞察' : `[${priority.toUpperCase()} 洞察]`,
    )
    .replace(
      /\s*——\s*引用[：:]\s*(?:jd|tmall|pdd|tb|douyin)-[\w-]+(?:[、,，\s]+(?:jd|tmall|pdd|tb|douyin)-[\w-]+)*/gi,
      '（已关联原始评论）',
    )
    .replace(/(?<![a-zA-Z0-9_-])(?:jd|tmall|pdd|tb|douyin)-\d{4}-\d+(?![a-zA-Z0-9_-])/gi, '原始评论')
    .replace(/全局\s*wallclock\s*超限/gi, '总耗时达到上限')
    .replace(/\bwallclock\b/gi, '总耗时')
    .replace(/\bFINALIZING\b/g, '报告汇编')
    .replace(/[（(]r(\d+)[）)]/g, '（第 $1 轮）')
    .replace(/\bdegraded\b/gi, '降级模式')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/** 清理行内成对反引号与加粗标记，用于通用 Markdown 块的单元格与正文。 */
function cleanInlineMarkdown(text: string): string {
  return text
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*/g, '')
    .trim();
}

/** 判定是否为 Markdown 表格分隔行（例如 |---|---| 或 |:---|---:|）。 */
function isTableSeparatorRow(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|')) return false;
  let inner = trimmed.slice(1);
  if (inner.endsWith('|')) inner = inner.slice(0, -1);
  const cells = inner.split('|').map((cell) => cell.trim());
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell));
}

/** 解析单行表格并去除单元格首尾空格与冗余反引号/加粗标记。 */
function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((cell) => cleanInlineMarkdown(cell));
}

/** 解析通用 Markdown 为结构化块（标题/引用/无序与有序列表/多列表格/段落）。 */
export function parseMarkdown(markdown: string): MarkdownBlock[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let paragraphLines: string[] = [];
  let listItems: string[] = [];
  let quoteLines: string[] = [];
  let tableLines: string[] = [];
  let inCodeFence = false;
  let codeLines: string[] = [];

  const flushParagraph = (): void => {
    if (paragraphLines.length === 0) return;
    const text = paragraphLines.map(cleanInlineMarkdown).filter((item) => item.length > 0).join(' ');
    paragraphLines = [];
    if (text.length > 0) blocks.push({ type: 'paragraph', text });
  };

  const flushList = (): void => {
    if (listItems.length === 0) return;
    blocks.push({ type: 'list', items: listItems });
    listItems = [];
  };

  const flushQuote = (): void => {
    if (quoteLines.length === 0) return;
    const text = quoteLines.join('\n').trim();
    quoteLines = [];
    if (text.length > 0) blocks.push({ type: 'quote', text });
  };

  const flushTable = (): void => {
    if (tableLines.length === 0) return;
    const collected = tableLines;
    tableLines = [];
    if (collected.length < 2) {
      // 仅单行以 | 开头时不视作多列表格，按普通段落处理
      paragraphLines.push(...collected);
      flushParagraph();
      return;
    }
    const dataRows = collected.filter((rowLine) => !isTableSeparatorRow(rowLine)).map(splitTableRow);
    const [headers, ...rows] = dataRows;
    if (headers === undefined || headers.length === 0) return;
    const normalizedRows = rows.map((row) => headers.map((_, colIdx) => row[colIdx] ?? ''));
    blocks.push({ type: 'table', headers, rows: normalizedRows });
  };

  const flushAll = (): void => {
    flushParagraph();
    flushList();
    flushQuote();
    flushTable();
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    if (trimmed.startsWith('```')) {
      if (inCodeFence) {
        inCodeFence = false;
        const codeText = codeLines.join('\n').trim();
        codeLines = [];
        if (codeText.length > 0) blocks.push({ type: 'paragraph', text: codeText });
      } else {
        flushAll();
        inCodeFence = true;
      }
      continue;
    }

    if (inCodeFence) {
      codeLines.push(rawLine);
      continue;
    }

    if (trimmed.length === 0) {
      flushAll();
      continue;
    }

    if (trimmed.startsWith('### ')) {
      flushAll();
      const text = cleanInlineMarkdown(trimmed.slice(4));
      if (text.length > 0) blocks.push({ type: 'h3', text });
      continue;
    }
    if (trimmed.startsWith('## ')) {
      flushAll();
      const text = cleanInlineMarkdown(trimmed.slice(3));
      if (text.length > 0) blocks.push({ type: 'h2', text });
      continue;
    }
    if (trimmed.startsWith('# ')) {
      flushAll();
      const text = cleanInlineMarkdown(trimmed.slice(2));
      if (text.length > 0) blocks.push({ type: 'h1', text });
      continue;
    }

    if (trimmed.startsWith('>')) {
      flushParagraph();
      flushList();
      flushTable();
      const content = cleanInlineMarkdown(trimmed.replace(/^>\s?/, ''));
      if (content.length > 0) {
        quoteLines.push(content);
      } else {
        flushQuote();
      }
      continue;
    }

    if (trimmed.startsWith('|')) {
      flushParagraph();
      flushList();
      flushQuote();
      tableLines.push(trimmed);
      continue;
    }

    const listMatch = /^(?:[-*]|\d+\.)\s+(.+)$/.exec(trimmed);
    if (listMatch?.[1] !== undefined) {
      flushParagraph();
      flushQuote();
      flushTable();
      const itemText = cleanInlineMarkdown(listMatch[1]);
      if (itemText.length > 0) listItems.push(itemText);
      continue;
    }

    flushList();
    flushQuote();
    flushTable();
    paragraphLines.push(trimmed);
  }

  if (inCodeFence && codeLines.length > 0) {
    const codeText = codeLines.join('\n').trim();
    if (codeText.length > 0) blocks.push({ type: 'paragraph', text: codeText });
  }
  flushAll();

  return blocks;
}

const APPENDIX_TITLES = ['交付物清单', '可溯源引用', '评审意见附录'] as const;

function isAppendixTitle(title: string): boolean {
  return APPENDIX_TITLES.some((keyword) => title.includes(keyword));
}

function formatLocalDateTime(iso: string): string | null {
  const date = new Date(iso.trim());
  if (Number.isNaN(date.getTime())) return null;
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${year}-${month}-${day} ${hours}:${minutes}`;
}

function isMetaQuoteLine(line: string): boolean {
  if (!line.startsWith('>')) return false;
  return (
    /(?:^|\s|｜|\|)状态[：:]/.test(line) &&
    (line.includes('｜') ||
      line.includes('|') ||
      /生成时间[：:]/.test(line) ||
      /(?:设计)?轮次[：:]/.test(line) ||
      /任务[：:]/.test(line))
  );
}

/** 将顶部状态元数据引用行拆解为简明中文状态胶囊，隐藏 taskId 与内部节点描述。 */
function parseMetaQuoteLine(line: string): ReportMetaChip[] {
  const body = line.replace(/^>\s*/, '').trim();
  const segments = body
    .split(/[｜|]/)
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0);
  const chips: ReportMetaChip[] = [];

  for (const segment of segments) {
    const statusMatch = /^状态[：:]\s*(.+)$/i.exec(segment);
    if (statusMatch?.[1] !== undefined) {
      const value = statusMatch[1].trim().toLowerCase();
      if (value === 'ok' || value === 'done' || value === '已完成') {
        chips.push({ label: '已完成', tone: 'ok' });
      } else if (value === 'degraded' || value.includes('降级')) {
        chips.push({ label: '降级生成', tone: 'warn' });
      } else if (value === 'failed' || value.includes('失败')) {
        chips.push({ label: '未完成', tone: 'warn' });
      }
      continue;
    }

    const roundMatch = /^(?:设计)?轮次[：:]\s*r?(\d+)$/i.exec(segment);
    if (roundMatch?.[1] !== undefined) {
      chips.push({ label: `第 ${roundMatch[1]} 轮设计`, tone: 'dim' });
      continue;
    }

    const timeMatch = /^生成时间[：:]\s*(.+)$/.exec(segment);
    if (timeMatch?.[1] !== undefined) {
      const formatted = formatLocalDateTime(timeMatch[1]);
      if (formatted !== null) {
        chips.push({ label: `生成于 ${formatted}`, tone: 'dim' });
      }
    }
    // 刻意忽略「任务：...-hash」「生成方式：FINALIZING 代码节点」等内部开发信息
  }

  return chips;
}

function cleanMarkdownBlock(block: MarkdownBlock): MarkdownBlock {
  if (block.type === 'table') {
    return {
      type: 'table',
      headers: block.headers.map(cleanReportText),
      rows: block.rows.map((row) => row.map(cleanReportText)),
    };
  }
  if (block.type === 'list') {
    return {
      type: 'list',
      items: block.items.map(cleanReportText),
    };
  }
  return {
    type: block.type,
    text: cleanReportText(block.text),
  };
}

function transformDeliverablesTable(block: Extract<MarkdownBlock, { type: 'table' }>): MarkdownBlock {
  const pathColIndex = block.headers.findIndex((header) => header.trim() === '路径');
  const headers = block.headers.map(cleanReportText);
  const rows = block.rows.map((row) =>
    row.map((cell, index) => (index === pathColIndex ? artifactLabel(cell) : cleanReportText(cell))),
  );
  return { type: 'table', headers, rows };
}

/**
 * 解析结构化调研报告：
 * 提取标题与顶部元数据胶囊，隐藏任务哈希与节点实现字样，并将交付物/溯源/评审附录拆至折叠区。
 */
export function parseStructuredReport(markdown: string): ParsedReport {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let cursor = 0;

  while (cursor < lines.length && lines[cursor]?.trim().length === 0) {
    cursor += 1;
  }

  let title: string | null = null;
  const firstLine = lines[cursor]?.trim() ?? '';
  if (firstLine.startsWith('# ')) {
    const cleaned = cleanReportText(firstLine.slice(2));
    title = cleaned.length > 0 ? cleaned : null;
    cursor += 1;
  }

  while (cursor < lines.length && lines[cursor]?.trim().length === 0) {
    cursor += 1;
  }

  let metaChips: ReportMetaChip[] = [];
  const metaCandidate = lines[cursor]?.trim() ?? '';
  if (isMetaQuoteLine(metaCandidate)) {
    metaChips = parseMetaQuoteLine(metaCandidate);
    cursor += 1;
  }

  const bodyBlocks = parseMarkdown(lines.slice(cursor).join('\n'));
  const mainBlocks: MarkdownBlock[] = [];
  const appendixSections: { title: string; blocks: MarkdownBlock[] }[] = [];
  let currentAppendix: { title: string; blocks: MarkdownBlock[] } | null = null;

  for (const block of bodyBlocks) {
    if (block.type === 'h2') {
      const cleanedTitle = cleanReportText(block.text);
      if (isAppendixTitle(cleanedTitle)) {
        currentAppendix = { title: cleanedTitle, blocks: [] };
        appendixSections.push(currentAppendix);
        continue;
      }
      // 评审意见附录内嵌评审原文的二级小节，只有遇到免责声明等后续顶层章节才切回正文
      if (
        currentAppendix !== null &&
        currentAppendix.title.includes('评审意见附录') &&
        !cleanedTitle.includes('免责声明')
      ) {
        currentAppendix.blocks.push(cleanMarkdownBlock(block));
        continue;
      }
      currentAppendix = null;
      // 主区隐藏掉交付物与溯源附录后，剥离残留的中文序号前缀（如“二、结论摘要” → “结论摘要”），防止主界面跳号
      const mainTitle = cleanedTitle.replace(/^[一二三四五六七八九十]+、\s*/, '');
      mainBlocks.push({ type: 'h2', text: mainTitle.length > 0 ? mainTitle : cleanedTitle });
      continue;
    }

    if (currentAppendix !== null) {
      if (currentAppendix.title.includes('交付物清单') && block.type === 'table') {
        currentAppendix.blocks.push(transformDeliverablesTable(block));
      } else if (currentAppendix.title.includes('可溯源引用')) {
        // 可溯源引用折叠区供技术核对使用，保留原始洞察与评论编号链
        currentAppendix.blocks.push(block);
      } else {
        currentAppendix.blocks.push(cleanMarkdownBlock(block));
      }
    } else {
      mainBlocks.push(cleanMarkdownBlock(block));
    }
  }

  return { title, metaChips, mainBlocks, appendixSections };
}
