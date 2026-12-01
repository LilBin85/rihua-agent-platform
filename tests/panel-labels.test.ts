import { describe, expect, it } from 'vitest';
import { humanize, eventToStory, eventsToStories, stateLabel } from '../src/panel/ui/story.js';
import {
  artifactLabel,
  cleanUserMessage,
  columnName,
  dimensionName,
  displayTaskTitle,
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
    expect(humanize('命中非垂类范围关键词：天气')).toBe('识别为非日化业务问题（天气）');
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

  it('补充残留工程词翻译：wallclock / FINALIZING / degraded / 长期记忆写入 failed', () => {
    expect(humanize('全局 wallclock 超限：跳过剩余节点')).toBe('总耗时达到上限：跳过剩余节点');
    expect(humanize('单节点 wallclock 到点')).toBe('单节点 总耗时 到点');
    expect(humanize('评审通过，进入 FINALIZING')).toBe('评审通过');
    expect(humanize('FINALIZING 汇编完成')).toBe('报告汇编完成');
    expect(humanize('转入 FINALIZING 阶段')).toBe('转入 报告汇编 阶段');
    expect(humanize('状态标记为 degraded')).toBe('状态标记为 降级模式');
    expect(humanize('长期记忆写入 failed（新增 0 条）')).toBe('长期记忆写入未完成（新增 0 条）');
  });
});

describe('会话标题、用户消息清洗与产物名称中文化', () => {
  it('displayTaskTitle：优先使用原始输入，否则剥离内部前后缀并按流水线兜底', () => {
    expect(displayTaskTitle('  2025年洗衣凝珠销量是多少  ', 'ask-755d1faf', 'chatbi')).toBe('2025年洗衣凝珠销量是多少');
    expect(displayTaskTitle(undefined, '洗衣凝珠在年轻家庭市场的产品机会-73fdab72', 'rihua')).toBe(
      '洗衣凝珠在年轻家庭市场的产品机会',
    );
    expect(displayTaskTitle('', 'demo-1a2b3c-洗衣液痛点-abcdef12', 'rihua')).toBe('洗衣液痛点');
    expect(displayTaskTitle('   ', 'ask-90ab12-今年销量-deadbeef', 'chatbi')).toBe('今年销量');
    expect(displayTaskTitle(undefined, 'ask-755d1faf', 'chatbi')).toBe('历史数据问答');
    expect(displayTaskTitle(undefined, 'demo-01ab-test-12345678', 'rihua')).toBe('历史产品调研');
    expect(displayTaskTitle(undefined, 'route-1234abcd', 'route')).toBe('历史意图确认');
    expect(displayTaskTitle(undefined, 'sup-1234abcd', 'supervisor')).toBe('历史智能分析');
    expect(displayTaskTitle(undefined, 'task-1234abcd', null)).toBe('历史对话');
  });

  it('cleanUserMessage：清除澄清回填的英文 id 尾缀但不误伤正常文本', () => {
    expect(cleanUserMessage('2025年洗衣凝珠卖了多少钱（按成交总额口径，即gmv）')).toBe(
      '2025年洗衣凝珠卖了多少钱（按成交总额口径）',
    );
    expect(cleanUserMessage('各品类表现（按销量口径,即 units_sold)')).toBe('各品类表现（按销量口径)');
    expect(cleanUserMessage('2025年即买即用型产品销量是多少')).toBe('2025年即买即用型产品销量是多少');
  });

  it('artifactLabel：已知产物精确映射、评审轮次匹配与未知路径按扩展名回落', () => {
    expect(artifactLabel('final-report.md')).toBe('最终调研报告');
    expect(artifactLabel('design/prd.md')).toBe('产品需求文档');
    expect(artifactLabel('design/features.json')).toBe('功能需求清单');
    expect(artifactLabel('design/prototype-brief.md')).toBe('原型设计说明');
    expect(artifactLabel('analysis/insights.md')).toBe('市场洞察报告');
    expect(artifactLabel('analysis/clusters.json')).toBe('评论聚类结果');
    expect(artifactLabel('analysis/market.json')).toBe('数据中台事实');
    expect(artifactLabel('plan.json')).toBe('调研执行计划');
    expect(artifactLabel('raw/reviews.jsonl')).toBe('原始评论样本');
    expect(artifactLabel('answer/answer.md')).toBe('问数结论报告');
    expect(artifactLabel('answer/result.json')).toBe('问数结构化数据');
    expect(artifactLabel('route/decision.json')).toBe('意图路由记录');
    expect(artifactLabel('memory/result.json')).toBe('记忆提炼结果');
    expect(artifactLabel('design/result.json')).toBe('设计阶段数据');
    expect(artifactLabel('analysis/result.json')).toBe('分析阶段数据');
    expect(artifactLabel('review/review-r1.md')).toBe('专家评审报告（第 1 轮）');
    expect(artifactLabel('review/review-r3.md')).toBe('专家评审报告（第 3 轮）');
    expect(artifactLabel('notes/summary.md')).toBe('summary文档');
    expect(artifactLabel('memory/memory-result.json')).toBe('memory-result数据');
    expect(artifactLabel('raw/extra.jsonl')).toBe('extra数据');
    expect(artifactLabel('other/readme.txt')).toBe('readme.txt');
  });

  it('artifactLabel：覆盖 M9 supervisor / data / raw / design 产物与阶段前缀中文映射', () => {
    expect(artifactLabel('final-response.md')).toBe('最终分析答复');
    expect(artifactLabel('result.json')).toBe('任务结构化结果');
    expect(artifactLabel('clarification.md')).toBe('澄清说明文档');
    expect(artifactLabel('clarification.json')).toBe('澄清选项数据');
    expect(artifactLabel('data/queries.json')).toBe('数据中台查询事实');
    expect(artifactLabel('raw/clusters.json')).toBe('评论聚类结果');
    expect(artifactLabel('design/insights.md')).toBe('市场洞察报告');
    expect(artifactLabel('design/final-report.md')).toBe('最终调研报告');
    expect(artifactLabel('data/result.json')).toBe('问数阶段数据');
    expect(artifactLabel('supervisor/result.json')).toBe('主控阶段数据');
  });
});
