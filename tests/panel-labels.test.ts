import { describe, expect, it } from 'vitest';
import { humanize, eventToStory, eventsToStories, stateLabel } from '../src/panel/ui/story.js';
import {
  columnName,
  dimensionName,
  formatAxis,
  formatCell,
  formatMetric,
  growthText,
  metricName,
  tableName,
  unitName,
  unitOfMetric,
} from '../src/panel/ui/labels.js';

/**
 * 展示层翻译（第三轮验收反馈）：页面上不得出现内部标识符。
 * 这些用例把"用户看不懂英文"这件事变成可回归的断言。
 */

describe('展示层词表：内部标识一律中文化', () => {
  it('指标名翻译成业务名，未知指标给出中性词而不是原样打印', () => {
    expect(metricName('gmv')).toBe('成交总额');
    expect(metricName('units_sold')).toBe('销量');
    expect(metricName('negative_review_rate')).toBe('差评率');
    expect(metricName(undefined)).toBe('结果');
    expect(metricName('some_unknown_metric')).toBe('该指标');
  });

  it('维度/单位/表名同样中文化', () => {
    expect(dimensionName('category')).toBe('品类');
    expect(dimensionName('region')).toBe('区域');
    expect(unitName('CNY')).toBe('元');
    expect(unitName('ratio')).toBe('%');
    expect(tableName('fact_sales')).toBe('销售明细');
    expect(tableName('dim_date')).toBe('日期档案');
  });

  it('数值格式化：金额千分位、比率百分比、空值破折号', () => {
    expect(formatMetric(58244279.8, 'CNY')).toBe('¥58,244,280');
    expect(formatMetric(0.0734, 'ratio')).toBe('7.3%');
    expect(formatMetric(760567, 'count')).toBe('760,567');
    expect(formatMetric(null, 'count')).toBe('—');
  });

  it('环比变化翻译成人话与涨跌语义', () => {
    expect(growthText(0.123)).toEqual({ text: '较上期 +12.3%', tone: 'up' });
    expect(growthText(-0.08).tone).toBe('down');
    expect(growthText(0).tone).toBe('flat');
  });

  it('数仓物理列名中文化，未知列回中性词（不打印内部标识）', () => {
    // 样例表表头曾经直接打印 date_key / product_key，这组断言把它钉住
    expect(columnName('date_key')).toBe('日期');
    expect(columnName('revenue')).toBe('成交额');
    expect(columnName('negative_count')).toBe('差评数');
    expect(columnName('unknown_column')).toBe('字段');
  });

  it('样例单元格：金额带 ¥、编号与日期原样、计数带千分位', () => {
    expect(formatCell('revenue', 1234.5)).toBe('¥1,234.5');
    expect(formatCell('list_price', 69.9)).toBe('¥69.9');
    expect(formatCell('product_key', 3)).toBe('3');
    expect(formatCell('date_key', 20250101)).toBe('20250101');
    expect(formatCell('review_count', 12345)).toBe('12,345');
  });

  it('坐标轴刻度用万/亿紧凑写法（避免 ¥10,000,000 被截断）', () => {
    expect(formatAxis(10000000, 'CNY')).toBe('¥1000万');
    expect(formatAxis(2500000, 'CNY')).toBe('¥250万');
    expect(formatAxis(0, 'CNY')).toBe('¥0');
    expect(formatAxis(120000, 'count')).toBe('12万');
    expect(formatAxis(3400, 'count')).toBe('3,400');
    expect(formatAxis(0.5, 'ratio')).toBe('50%');
    expect(formatAxis(150000000, 'CNY')).toBe('¥1.5亿');
  });

  it('指标单位取口径描述里的真实单位（count 是类型不是单位）', () => {
    // 订单量的 unit 是 count，但读者该看到"单"而不是"件"
    expect(unitOfMetric('订单数合计（单位：单）。', 'count')).toBe('单');
    expect(unitOfMetric('售出件数合计（单位：件）。', 'count')).toBe('件');
    expect(unitOfMetric('评论条数合计（单位：条）。', 'count')).toBe('条');
    // 描述里没写单位时回落到类型名
    expect(unitOfMetric('无单位说明', 'CNY')).toBe('元');
  });
});

describe('叙事层：后端 reason 里的技术短语与标识符都不上屏', () => {
  it('指标名被替换成中文', () => {
    expect(humanize('按指标 units_sold 查询')).toBe('取数');
    expect(humanize('按指标 gmv 查询（经口径裁决）')).toBe('按已确定的口径取数');
  });

  it('工程短语换成日常说法（真实事件文本回归）', () => {
    // 这些字符串来自真实 events.jsonl，是用户实际会看到的内容
    expect(humanize('按指标 units_sold 查询')).not.toMatch(/units_sold|按指标/);
    expect(humanize('校验查询结果合理性')).toBe('核对结果是否合理');
    expect(humanize('生成带证据链的答案')).toBe('给出结论');
    expect(humanize('作答完成（降级：校验提示见答案）')).toBe('完成（结果有注意事项）');
    expect(humanize('匹配认证指标')).toBe('确定用哪个指标');
    expect(humanize('开始解析问题')).toBe('读懂你的问题');
  });

  it('校验错误码翻译成人话', () => {
    expect(humanize('校验未通过（empty_result），第 1 轮自纠错')).toBe('第 1 次核对发现问题（查询区间没有数据），重新取数');
    expect(humanize('校验未通过（empty_result），第 1 轮自纠错')).not.toContain('empty_result');
    expect(humanize('量纲校验失败：CNY 指标出现 -5')).not.toMatch(/[a-z]+_[a-z]+/);
  });

  it('裁决建议澄清的文本可直接读', () => {
    const text = humanize('口径裁决建议澄清（置信度 0.50）：问题只命中多个口径共用的说法，无法区分成交总额 / 销量');
    expect(text).toContain('口径不够明确');
    expect(text).toContain('0.50');
    expect(text).not.toMatch(/[a-z]+_[a-z]+/);
  });

  it('状态名翻译成中文阶段', () => {
    expect(stateLabel('SELF_CORRECT')).toBe('核对修正');
    expect(stateLabel('METRIC_MATCHING')).toBe('匹配口径');
  });

  it('事件 → 一句话叙事，且不含下划线标识', () => {
    const story = eventToStory({
      v: 1,
      ts: '2026-01-01T00:00:00.000Z',
      name: 'state.transition',
      taskId: 't',
      from: 'METRIC_MATCHING',
      to: 'QUERYING',
      guards: { status: true, budget: true, schema: true, wallclock: true },
      reason: '按指标 units_sold 查询（经口径裁决）',
    });
    expect(story?.phase).toBe('查询数据');
    expect(story?.detail).toBe('按已确定的口径取数');
  });

  it('未过守卫会附一句提示，且同状态自转移被丢弃', () => {
    const withGuard = eventToStory({
      v: 1,
      ts: '2026-01-01T00:00:00.000Z',
      name: 'state.transition',
      taskId: 't',
      from: 'COLLECTING',
      to: 'FINALIZING',
      guards: { status: true, budget: false, schema: true, wallclock: true },
      reason: '预算耗尽',
    });
    expect(withGuard?.detail).toContain('预算超限');

    const selfLoop = eventToStory({
      v: 1,
      ts: '2026-01-01T00:00:00.000Z',
      name: 'state.transition',
      taskId: 't',
      from: 'DONE',
      to: 'DONE',
      guards: { status: true, budget: true, schema: true, wallclock: true },
    });
    expect(selfLoop).toBeNull();
  });

  it('事件流倒序（最新在上）', () => {
    const stories = eventsToStories([
      { v: 1, ts: '2026-01-01T00:00:01.000Z', name: 'state.transition', taskId: 't', from: 'ASKED', to: 'UNDERSTANDING', guards: { status: true, budget: true, schema: true, wallclock: true }, reason: '开始解析' },
      { v: 1, ts: '2026-01-01T00:00:02.000Z', name: 'state.transition', taskId: 't', from: 'UNDERSTANDING', to: 'DONE', guards: { status: true, budget: true, schema: true, wallclock: true }, reason: '作答完成' },
    ]);
    expect(stories[0]?.phase).toBe('完成');
  });
});
