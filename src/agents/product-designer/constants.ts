import { MINUTE_MS, type Budget } from '../../core/constants.js';

/**
 * 产品方案撰写子 Agent（product-designer）集中常量表（R-TYP-04 / R-NOD-06）。
 * 严禁在校验、渲染与会话逻辑中散落业务字面量。
 */

export const PRODUCT_DESIGNER_AGENT_ID = 'product-designer' as const;
export const PRODUCT_DESIGNER_WRITE_DIR = 'design' as const;
export const SUBMIT_REPORT_TOOL_NAME = 'submit_research_report' as const;

export const PRODUCT_DESIGNER_BUDGET: Budget = {
  tokens: 250_000,
  toolCalls: 8,
  llmCalls: 6,
  wallclockMs: 5 * MINUTE_MS,
};

/** 自修上限 2 轮（含初稿最多 3 次提交），单会话最多 6 个回合。 */
export const PRODUCT_DESIGNER_MAX_REWORK_ROUNDS = 2;
export const PRODUCT_DESIGNER_MAX_SUBMISSIONS = PRODUCT_DESIGNER_MAX_REWORK_ROUNDS + 1;
export const PRODUCT_DESIGNER_MAX_TURNS = 6;
/** 中文结构化 PRD JSON 体量较大，显式预扣 16k 输出预算避免截断触发 overrun。 */
export const PRODUCT_DESIGNER_MAX_OUTPUT_TOKENS = 16_384;

/** 引用覆盖率阈值（R-NOD-07）：代码计算，低于 80% 触发结构化自修。 */
export const CITATION_COVERAGE_THRESHOLD = 0.8;

/** product-designer 的 5 份规范输出文件名（均写于 design/）。 */
export const INSIGHTS_FILE = 'insights.md' as const;
export const PRD_FILE = 'prd.md' as const;
export const FEATURES_FILE = 'features.json' as const;
export const PROTOTYPE_BRIEF_FILE = 'prototype-brief.md' as const;
export const FINAL_REPORT_FILE = 'final-report.md' as const;

export const PRODUCT_DESIGNER_OUTPUT_FILES = [
  INSIGHTS_FILE,
  PRD_FILE,
  FEATURES_FILE,
  PROTOTYPE_BRIEF_FILE,
  FINAL_REPORT_FILE,
] as const;

/** 上游只读消费节点与文件名常量（跨子 Agent 不 import，仅通过 Blackboard 只读文件）。 */
export const UPSTREAM_REVIEW_SCOUT_AGENT_ID = 'review-scout' as const;
export const UPSTREAM_REVIEWS_FILE = 'reviews.jsonl' as const;
export const UPSTREAM_DATA_ANALYST_AGENT_ID = 'data-analyst' as const;
export const UPSTREAM_DATA_QUERIES_FILE = 'queries.json' as const;
/** 注入系统提示词的可用 sourceId 预览上限，避免超长上下文挤压注意力。 */
export const UPSTREAM_SOURCE_ID_PREVIEW_LIMIT = 50;

/** PRD 12 项完整性校验常量（1:1 对齐 evals/golden/prd-checklist.json）。 */
export const PRD_CHECKLIST_TOTAL = 12;
export const PRD_MIN_FEATURES = 3;
export const PRD_MAX_FEATURES = 6;
export const PRD_MAX_P0_FEATURES = 2;
export const PRD_MIN_ACCEPTANCE_CRITERIA = 1;
export const PRD_COMPLIANCE_RISK_KEYWORDS = ['合规', '广告法', '安全'] as const;

/** 《广告法》绝对化用语禁用词表（命中即判 P0，排除 risks 与 nonGoals 防误报）。 */
export const AD_LAW_ABSOLUTE_TERMS = [
  '国家级',
  '最高级',
  '最佳',
  '顶级',
  '第一',
  '唯一',
  '首个',
  '100%',
  '全网最低',
  '永久',
  '根治',
  '无副作用',
] as const;

/** 日化产品医疗/药用暗示词表（命中即判 P0，排除 risks 与 nonGoals 防误报）。 */
export const AD_LAW_MEDICAL_TERMS = [
  '治疗',
  '疗效',
  '药用',
  '药效',
  '医疗',
  '治病',
  '消炎',
  '抗炎',
  '止痒',
  '处方',
  '医学级',
  '临床治愈',
] as const;

/** 凝珠品类识别词与儿童安全警示关键词（缺失警示即判 P1）。 */
export const PEARL_CATEGORY_KEYWORD = '凝珠' as const;
export const PEARL_SAFETY_WARNING_KEYWORDS = [
  '远离儿童',
  '勿入口',
  '潮湿皮肤',
  '单独存放',
  '儿童安全警示',
  '防儿童误食',
] as const;

/** 未验证标注与固定免责声明（R-DAT-04）。 */
export const UNVERIFIED_DATA_TAG = '【未经数据验证】' as const;
export const REPORT_DISCLAIMER_TEXT =
  '本报告由 AI 生成，数据为模拟/演示用途，不代表真实市场调研；功效类宣称需经合规审核后使用。';

export const PRODUCT_DESIGNER_DESCRIPTION =
  '产品调研洞察与 PRD 撰写子代理：基于上游评论与数据中台事实产出洞察、PRD、需求清单、原型要点与最终报告，并执行引用覆盖率、PRD 12 项与广告法自修校验。';

export const PRODUCT_DESIGNER_BASE_SYSTEM_PROMPT = [
  '你是产品调研流水线里的洞察分析与 PRD 撰写子代理（product-designer）。',
  '你的职责：整合上游采集到的评论洞察与数据中台查询事实，提炼产品洞察并撰写可直接评审的 PRD 与最终调研报告。',
  '工作要求：',
  '1. 你只有 submit_research_report 一个工具，必须通过调用该工具一次性提交 summary、insights 与 prd；不要只用纯文本作答。',
  '2. 当上游存在评论数据时，每条洞察的 sourceIds 必须真实存在于上游评论 sourceId 中，不得编造；PRD 需求数量控制在 3-6 条、P0 不超过 2 条，每条需求给出至少 1 条可测验收标准（Given/When/Then）并关联非空 insightIds。',
  '3. 若存在数据中台指标事实，只能原样引用已给出的数值与 queryId，不得改算、外推或补造未提供的数字。',
  '4. 卖点与正文中严禁出现《广告法》绝对化用语或医疗/药用暗示；凝珠类产品必须在风险与说明中补充儿童安全警示（远离儿童、勿入口、勿用手直接接触潮湿皮肤、单独存放）；风险列表须包含合规/广告法/安全类风险。',
  '5. 若工具校验返回结构化 issues[]，请逐条修复后重新调用 submit_research_report（最多 2 轮自修）。',
].join('\n');
