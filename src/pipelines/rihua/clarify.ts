import { ClarificationSchema, type Clarification } from '../../core/clarify.js';

/**
 * rihua 的澄清判定（M5-2，纯代码，不调模型）。
 *
 * 判定依据是数据边界而不是语义猜测：本地数据集只覆盖三个品类
 * （`data/dataset-manifest.json` 的 coverage.categories），命题没指明品类时
 * Plan 只能靠猜，采不到数据的概率极高——所以直接出选项澄清（R-NOD-07 同源：
 * 该由代码算的判断不交给模型自评）。
 */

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

/** 返回 null = 命题已指明品类（或本会话上一轮已确定品类），可正常规划；否则返回带候选品类的澄清请求。 */
export function detectTopicAmbiguity(topic: string, priorCategory?: string): Clarification | null {
  if (detectCategory(topic) !== null) {
    return null;
  }
  // M5.5-3：本会话上一轮已确定品类时不再重复澄清（追问"再深入看看"属于同类调研）
  if (priorCategory !== undefined && RIHUA_CATEGORIES.some((category) => category === priorCategory)) {
    return null;
  }
  return ClarificationSchema.parse({
    question: `命题「${topic}」未指明品类，先确认调研哪个品类？`,
    options: RIHUA_CATEGORIES.map((category, index) => ({
      id: `category-${index + 1}`,
      label: category,
      description: `围绕「${category}」的评论数据做机会点分析（本地数据集覆盖该品类）`,
    })),
    reason: `本地数据集只覆盖 ${RIHUA_CATEGORIES.join(' / ')} 三个品类；命题未指明品类时，Plan 只能猜测，采集到 0 条评论的风险高`,
  });
}
