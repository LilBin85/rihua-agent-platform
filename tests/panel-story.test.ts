import { describe, expect, it } from 'vitest';
import type { PlatformEvent, TraceEntry } from '../src/core/types.js';
import {
  answerCandidates,
  buildRuntimeTimeline,
  CHATBI_ANSWER_MD,
  CHATBI_ANSWER_RESULT,
  cleanReportText,
  DATA_ANALYST_QUERIES,
  eventToStory,
  nodeLabel,
  parseMarkdown,
  parseStructuredReport,
  stateLabel,
  yearFallbackQuestion,
} from '../src/panel/ui/story';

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

describe('报告文案清洗与 Markdown 结构化解析', () => {
  it('cleanReportText：替换 queryId、数据集路径、过滤表达式与工程词', () => {
    expect(cleanReportText('gmv · queryId=bb149093776e')).toBe('成交总额 · 语义层认证口径');
    expect(cleanReportText('来源 queryId=deadbeef1234')).toBe('来源 语义层认证口径');
    expect(cleanReportText('120 条（模拟数据集，见 data/dataset-manifest.json）')).toBe('120 条（模拟演示数据集）');
    expect(cleanReportText('详情见 data/dataset-manifest.json')).toBe('详情模拟演示数据集');
    expect(cleanReportText('角色范围 region in [华东、华南、华北]；category in [洗衣凝珠、洗衣液]')).toBe(
      '角色范围 区域：华东、华南、华北；品类：洗衣凝珠、洗衣液',
    );
    expect(cleanReportText('**PRD（r1）** 在 FINALIZING 超出 wallclock 后进入 degraded')).toBe(
      'PRD（第 1 轮） 在 报告汇编 超出 总耗时 后进入 降级模式',
    );
    expect(cleanReportText('引用 `plan.json` 与 **核心指标**')).toBe('引用 plan.json 与 核心指标');
    expect(cleanReportText('状态：ok ｜ 数据：raw/reviews.jsonl 120 条')).toBe(
      '状态：正常 ｜ 数据：原始评论样本 120 条',
    );
    expect(cleanReportText('状态：degraded ｜ 数据：raw/reviews.jsonl')).toBe(
      '状态：降级 ｜ 数据：原始评论样本',
    );
    expect(
      cleanReportText(
        '- **ins-dose-expectation**（P1） 最大聚类61条。 —— 引用：jd-2024-0015、jd-2024-0017、tmall-2024-0045',
      ),
    ).toBe('- [P1 洞察] 最大聚类61条。（已关联原始评论）');
    expect(cleanReportText('- 来源洞察：ins-safety-skin；参考 jd-2024-0013 与 tmall-2024-0045')).toBe(
      '- 来源洞察：重点洞察；参考 原始评论 与 原始评论',
    );
  });

  it('parseMarkdown：解析多级标题、引用、无序/有序列表、多列表格与段落', () => {
    const md = [
      '# 一级标题',
      '',
      '## 二级标题',
      '',
      '### 三级标题',
      '',
      '> 第一条引用说明',
      '',
      '这是第一行段落，',
      '紧接**第二行**内容。',
      '',
      '- 无序条目一',
      '* 无序条目二',
      '',
      '1. 有序条目一',
      '2. 有序条目二',
      '',
      '| 指标 | 数值 | 说明 |',
      '| :--- | :---: | ---: |',
      '| `成交总额` | **¥100** | 核心口径 |',
      '| 销量 | 500 |  正常  |',
    ].join('\n');

    const blocks = parseMarkdown(md);
    expect(blocks).toEqual([
      { type: 'h1', text: '一级标题' },
      { type: 'h2', text: '二级标题' },
      { type: 'h3', text: '三级标题' },
      { type: 'quote', text: '第一条引用说明' },
      { type: 'paragraph', text: '这是第一行段落， 紧接第二行内容。' },
      { type: 'list', items: ['无序条目一', '无序条目二'] },
      { type: 'list', items: ['有序条目一', '有序条目二'] },
      {
        type: 'table',
        headers: ['指标', '数值', '说明'],
        rows: [
          ['成交总额', '¥100', '核心口径'],
          ['销量', '500', '正常'],
        ],
      },
    ]);
  });

  it('parseStructuredReport：提取标题与元数据胶囊、隐藏 taskId 哈希并拆分附录章节', () => {
    const isoTime = '2026-12-01T12:21:46.085Z';
    const localDate = new Date(isoTime);
    const expectedTimeLabel = `生成于 ${localDate.getFullYear()}-${String(localDate.getMonth() + 1).padStart(2, '0')}-${String(localDate.getDate()).padStart(2, '0')} ${String(localDate.getHours()).padStart(2, '0')}:${String(localDate.getMinutes()).padStart(2, '0')}`;

    const report = [
      '# 最终报告：洗衣凝珠在年轻家庭市场的产品机会',
      '',
      `> 状态：ok ｜ 任务：洗衣凝珠在年轻家庭市场的产品机会-73fdab72 ｜ 设计轮次：r1 ｜ 生成方式：FINALIZING 代码节点（不调用模型） ｜ 生成时间：${isoTime}`,
      '',
      '## 一、交付物清单',
      '',
      '| 产物 | 路径 | 状态 |',
      '|---|---|---|',
      '| 研究计划 | `plan.json` | 已产出 |',
      '| PRD（r1） | `design/prd.md` | 已产出 |',
      '| 评审报告（r1） | `review/review-r1.md` | 已产出 |',
      '',
      '## 二、结论摘要',
      '',
      '- 原始评论：120 条（模拟数据集，见 data/dataset-manifest.json）',
      '',
      '## 三、可溯源引用',
      '',
      '### 洞察 → 原始评论',
      '',
      '- ins-01 → jd-2024-0001',
      '',
      '## 数据中台事实',
      '',
      '| 指标 | 数值 | 口径来源 |',
      '|---|---|---|',
      '| 成交总额 | ¥58,244,280 | gmv · queryId=bb149093776e |',
      '',
      '> 统计范围：品类 洗衣凝珠；角色范围 region in [华东、华南]；category in [洗衣凝珠]。',
      '',
      '## 四、缺口清单',
      '',
      '（无）',
      '',
      '## 五、评审意见附录',
      '',
      '> 以下为最后一轮评审原文，供人工复核：',
      '',
      '## 一、总结',
      '',
      '整体质量达标（degraded）。',
      '',
      '## 免责声明',
      '',
      '本报告由 AI 生成。',
    ].join('\n');

    const parsed = parseStructuredReport(report);
    expect(parsed.title).toBe('最终报告：洗衣凝珠在年轻家庭市场的产品机会');
    expect(parsed.metaChips).toEqual([
      { label: '已完成', tone: 'ok' },
      { label: '第 1 轮设计', tone: 'dim' },
      { label: expectedTimeLabel, tone: 'dim' },
    ]);

    const serialized = JSON.stringify(parsed);
    expect(serialized).not.toContain('73fdab72');
    expect(serialized).not.toContain('FINALIZING');
    expect(serialized).not.toContain('bb149093776e');
    expect(serialized).not.toContain('dataset-manifest.json');

    expect(parsed.appendixSections.map((sec) => sec.title)).toEqual([
      '一、交付物清单',
      '三、可溯源引用',
      '五、评审意见附录',
    ]);

    const deliverablesTable = parsed.appendixSections[0]?.blocks[0];
    expect(deliverablesTable).toEqual({
      type: 'table',
      headers: ['产物', '路径', '状态'],
      rows: [
        ['研究计划', '调研执行计划', '已产出'],
        ['PRD（第 1 轮）', '产品需求文档', '已产出'],
        ['评审报告（第 1 轮）', '专家评审报告（第 1 轮）', '已产出'],
      ],
    });

    // 可溯源引用附录保留原始编号链供技术核对
    expect(parsed.appendixSections[1]?.blocks).toEqual([
      { type: 'h3', text: '洞察 → 原始评论' },
      { type: 'list', items: ['ins-01 → jd-2024-0001'] },
    ]);

    // 评审意见附录内嵌的 ## 一、总结 应留在附录内，免责声明应回到 mainBlocks
    expect(parsed.appendixSections[2]?.blocks).toEqual([
      { type: 'quote', text: '以下为最后一轮评审原文，供人工复核：' },
      { type: 'h2', text: '一、总结' },
      { type: 'paragraph', text: '整体质量达标（降级模式）。' },
    ]);

    expect(parsed.mainBlocks).toEqual([
      { type: 'h2', text: '结论摘要' },
      { type: 'list', items: ['原始评论：120 条（模拟演示数据集）'] },
      { type: 'h2', text: '数据中台事实' },
      {
        type: 'table',
        headers: ['指标', '数值', '口径来源'],
        rows: [['成交总额', '¥58,244,280', '成交总额 · 语义层认证口径']],
      },
      { type: 'quote', text: '统计范围：品类 洗衣凝珠；角色范围 区域：华东、华南；品类：洗衣凝珠。' },
      { type: 'h2', text: '缺口清单' },
      { type: 'paragraph', text: '（无）' },
      { type: 'h2', text: '免责声明' },
      { type: 'paragraph', text: '本报告由 AI 生成。' },
    ]);
  });

  it('parseStructuredReport：降级状态识别为 warn 胶囊', () => {
    const parsed = parseStructuredReport('# 调研报告\n\n> 状态：degraded ｜ 设计轮次：r2');
    expect(parsed.metaChips).toEqual([
      { label: '降级生成', tone: 'warn' },
      { label: '第 2 轮设计', tone: 'dim' },
    ]);
  });
});

describe('M9 Supervisor 叙事与跨 parentRunId 嵌套轨迹', () => {
  it('状态与节点中文映射覆盖 RUNNING、supervisor 与三名专职子代理', () => {
    expect(stateLabel('RUNNING')).toBe('分析调度');
    expect(nodeLabel('supervisor')).toBe('主控调度');
    expect(nodeLabel('data-analyst')).toBe('数据问数');
    expect(nodeLabel('review-scout')).toBe('评论采集');
    expect(nodeLabel('product-designer')).toBe('方案设计');
  });

  it('eventToStory 支持 subagent.dispatched 与 subagent.completed 并清洗内部标识符', () => {
    const dispatched = eventToStory({
      v: 1,
      ts: '2026-12-02T01:00:00.000Z',
      name: 'subagent.dispatched',
      taskId: 'sup-1',
      node: 'data-analyst',
      round: 1,
      from: 'data-analyst',
      to: 'data-analyst',
      guards: { status: true, budget: true, schema: true, wallclock: true },
      reason: '开始执行子代理 data-analyst（runId=sub-run-1）',
    });
    expect(dispatched).toMatchObject({
      phase: '派发子代理',
      detail: '开始执行数据问数',
      tone: 'dim',
    });

    const completedOk = eventToStory({
      v: 1,
      ts: '2026-12-02T01:00:02.000Z',
      name: 'subagent.completed',
      taskId: 'sup-1',
      node: 'data-analyst',
      round: 1,
      from: 'data-analyst',
      to: 'data-analyst',
      guards: { status: true, budget: true, schema: true, wallclock: true },
      reason: '完成子代理 data-analyst（status=ok, turns=2）',
    });
    expect(completedOk).toMatchObject({
      phase: '子代理完成',
      detail: '数据问数完成（正常，2 回合）',
      tone: 'ok',
    });

    const completedFailed = eventToStory({
      v: 1,
      ts: '2026-12-02T01:00:03.000Z',
      name: 'subagent.completed',
      taskId: 'sup-1',
      node: 'review-scout',
      round: 1,
      from: 'review-scout',
      to: 'review-scout',
      guards: { status: false, budget: true, schema: true, wallclock: true },
      reason: '子代理 review-scout 执行失败（turns=1）',
    });
    expect(completedFailed?.phase).toBe('子代理完成');
    expect(completedFailed?.tone).toBe('bad');
    expect(completedFailed?.detail).toContain('评论采集执行失败');
    expect(completedFailed?.detail).toContain('节点状态异常');
  });

  it('buildRuntimeTimeline 支持跨 parentRunId + parentToolCallId 多级嵌套 depth 且孤儿 ID 回退 0', () => {
    const events: PlatformEvent[] = [
      {
        v: 1,
        ts: '2026-12-02T01:00:00.000Z',
        name: 'subagent.dispatched',
        taskId: 'sup-1',
        node: 'data-analyst',
        round: 1,
        from: 'data-analyst',
        to: 'data-analyst',
        guards: { status: true, budget: true, schema: true, wallclock: true },
        reason: '开始执行子代理 data-analyst（runId=da-run）',
      },
    ];
    const trace: TraceEntry[] = [
      {
        schemaVersion: 1,
        ts: '2026-12-02T01:00:00.100Z',
        taskId: 'sup-1',
        node: 'supervisor',
        runId: 'sup-run',
        kind: 'tool.start',
        toolCallId: 'delegate-1',
        toolName: 'delegate_subagent',
        argKeys: ['agent', 'task'],
        argsBytes: 120,
        argsSha256: 'a'.repeat(64),
      },
      {
        schemaVersion: 1,
        ts: '2026-12-02T01:00:00.200Z',
        taskId: 'sup-1',
        node: 'data-analyst',
        runId: 'da-run',
        parentRunId: 'sup-run',
        parentToolCallId: 'delegate-1',
        kind: 'turn.start',
        turnIndex: 1,
      },
      {
        schemaVersion: 1,
        ts: '2026-12-02T01:00:00.300Z',
        taskId: 'sup-1',
        node: 'data-analyst',
        runId: 'da-run',
        parentRunId: 'sup-run',
        parentToolCallId: 'delegate-1',
        kind: 'tool.start',
        toolCallId: 'da-codemode',
        toolName: 'codemode',
        argKeys: ['code'],
        argsBytes: 80,
        argsSha256: 'b'.repeat(64),
      },
      {
        schemaVersion: 1,
        ts: '2026-12-02T01:00:00.400Z',
        taskId: 'sup-1',
        node: 'data-analyst',
        runId: 'da-run',
        parentRunId: 'sup-run',
        parentToolCallId: 'da-codemode',
        kind: 'tool.end',
        toolCallId: 'da-mcp',
        toolName: 'query_metric',
        executed: true,
        durationMs: 25,
        isError: false,
        resultBytes: 300,
      },
      {
        schemaVersion: 1,
        ts: '2026-12-02T01:00:00.500Z',
        taskId: 'sup-1',
        node: 'data-analyst',
        runId: 'da-run',
        parentRunId: 'sup-run',
        parentToolCallId: 'delegate-1',
        kind: 'tool.end',
        toolCallId: 'da-codemode',
        toolName: 'codemode',
        executed: true,
        durationMs: 40,
        isError: false,
        resultBytes: 320,
      },
      {
        schemaVersion: 1,
        ts: '2026-12-02T01:00:00.600Z',
        taskId: 'sup-1',
        node: 'data-analyst',
        runId: 'da-run',
        parentRunId: 'sup-run',
        parentToolCallId: 'delegate-1',
        kind: 'turn.end',
        turnIndex: 1,
        durationMs: 400,
        toolResultCount: 1,
        isError: false,
      },
      {
        schemaVersion: 1,
        ts: '2026-12-02T01:00:00.700Z',
        taskId: 'sup-1',
        node: 'supervisor',
        runId: 'sup-run',
        kind: 'tool.end',
        toolCallId: 'delegate-1',
        toolName: 'delegate_subagent',
        executed: true,
        durationMs: 600,
        isError: false,
        resultBytes: 512,
      },
      {
        schemaVersion: 1,
        ts: '2026-12-02T01:00:00.800Z',
        taskId: 'sup-1',
        node: 'data-analyst',
        runId: 'orphan-run',
        parentRunId: 'missing-parent-run',
        parentToolCallId: 'missing-tool-id',
        kind: 'tool.end',
        toolCallId: 'orphan-tool',
        toolName: 'search_metrics',
        executed: true,
        durationMs: 10,
        isError: false,
        resultBytes: 64,
      },
    ];

    const items = buildRuntimeTimeline(events, trace);
    expect(items.find((item) => item.kind === 'subagent.dispatched')?.depth).toBe(0);
    expect(items.find((item) => item.label.includes('delegate_subagent'))?.depth).toBe(0);
    expect(items.find((item) => item.kind === 'turn.end')?.depth).toBe(1);
    expect(items.find((item) => item.label.includes('codemode'))?.depth).toBe(1);
    expect(items.find((item) => item.label.includes('query_metric'))?.depth).toBe(2);
    expect(items.find((item) => item.label.includes('search_metrics'))?.depth).toBe(0);
  });

  it('answerCandidates 兼容 supervisor / data-analyst 产物路径并保留历史回落', () => {
    expect(answerCandidates([{ node: 'data-analyst', outputPath: DATA_ANALYST_QUERIES }])).toEqual([
      DATA_ANALYST_QUERIES,
      CHATBI_ANSWER_RESULT,
      CHATBI_ANSWER_MD,
    ]);
    expect(answerCandidates([], 'supervisor')).toEqual([
      DATA_ANALYST_QUERIES,
      CHATBI_ANSWER_RESULT,
      CHATBI_ANSWER_MD,
    ]);
  });
});
