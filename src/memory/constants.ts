/**
 * 共享长期记忆常量与日化品类规范化口径（R-TYP-04）：
 * M9-2 从 `pipelines/rihua/` 抽离至独立共享层，供旧流水线与 M9 supervisor / 子 Agent 共用。
 */

/** 长期记忆根目录：tasks/_memory/<pipeline>/（裁决 #17：运行期产物，不进 data/）。 */
export const MEMORY_DIR = '_memory';
export const MEMORY_ENTRIES_FILE = 'entries.jsonl';
export const MEMORY_AUDIT_FILE = 'audit.jsonl';
export const MEMORY_RESULT_FILE = 'result.json';

/** 架构 §8.3 读取路径：topK=6、渲染 token 预算 1200、置信度入库阈值 0.6、时间衰减半衰期 90 天。 */
export const MEMORY_RECALL_TOP_K = 6;
export const MEMORY_RECALL_TOKEN_BUDGET = 1200;
export const MEMORY_MIN_CONFIDENCE = 0.6;
export const MEMORY_HALF_LIFE_DAYS = 90;
/**
 * 绝对相关性门槛（M8-1）：剔除品类词后，query 至少要命中这么多个不同的词。
 *
 * 取 1 =「只要有一个非品类词重合就算相关」。取 2 会把计划里自己的示例
 * （`凝珠的差评集中在哪` 只与「差评」重合）也挡掉，等于让记忆永远不触发；
 * 词法检索没有其他相关性信号，1 是最小可解释值。
 */
export const MEMORY_RECALL_MIN_OVERLAP = 1;
/** MemoryWriter 的输入装配预算（架构 §8.3 写入路径第 1 步：≤6k token）。 */
export const MEMORY_WRITER_INPUT_TOKENS = 6_000;
/** 单段截断标记（`【降级：上下文已截断…】`）预留的 token，避免截断后反超总预算。 */
export const MEMORY_WRITER_SECTION_RESERVE_TOKENS = 64;
/** 写时合并（M8-2）：prompt 里最多带多少条同品类已有记忆供模型做 add/update/delete 决策。 */
export const MEMORY_CONSOLIDATION_CANDIDATES = 8;
/** MemoryWriter 候选上限（架构 §8.3：≤6 条）。 */
export const MEMORY_WRITER_MAX_CANDIDATES = 6;

export const RIHUA_CATEGORIES = ['洗衣凝珠', '洗衣液', '衣物柔顺剂'] as const;

/**
 * 调研侧品类名 → 数仓 `dim_product.category` 的 canonical 值。
 *
 * 两个数据集对同一品类用了不同写法（评论集 `衣物柔顺剂`，数仓 `柔顺剂`），
 * 直接把命题里的品类当过滤值会让该品类 4 个市场指标静默返回 0 行。
 * 唯一真源是 `data/dw/semantic-model.yaml` 的 `dimensions[category].values`，
 * 由 `tests/rihua-category-canonical.test.ts` 逐项比对，漂移即红。
 */
const DW_CATEGORY_ALIASES: Readonly<Record<string, string>> = {
  衣物柔顺剂: '柔顺剂',
};

/**
 * 用户口语里对品类的其他叫法（M8-1）。
 *
 * 只用于「命题提到的是哪个品类」的识别与长期记忆召回；落库口径仍走
 * `canonicalCategory`。用户说「凝珠」时不能因为没写全称就当成没品类。
 */
export const RIHUA_CATEGORY_ALIASES: Readonly<Record<string, readonly string[]>> = {
  洗衣凝珠: ['凝珠'],
  洗衣液: [],
  衣物柔顺剂: ['柔顺剂'],
};

/** 归一品类名；已经是 canonical 值或没有映射项时原样返回（不猜）。 */
export function canonicalCategory(category: string): string {
  return DW_CATEGORY_ALIASES[category] ?? category;
}

/** 品类在文本里的所有可识别写法（含数仓 canonical 与口语别名）。 */
export function categoryMentions(category: string): readonly string[] {
  return [category, canonicalCategory(category), ...(RIHUA_CATEGORY_ALIASES[category] ?? [])];
}

/**
 * 识别文本里提到的品类；按 `RIHUA_CATEGORIES` 顺序取第一个命中，未命中返回 null（不猜）。
 * 多个品类同时出现时以数组顺序为准——这是确定性规则，不需要模型裁决。
 */
export function detectCategory(text: string): string | null {
  for (const category of RIHUA_CATEGORIES) {
    if (categoryMentions(category).some((term) => text.includes(term))) return category;
  }
  return null;
}
