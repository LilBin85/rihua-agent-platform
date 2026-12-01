import { ClarificationSchema, type Clarification } from '../../core/clarify.js';
import { RIHUA_CATEGORIES, detectCategory } from '../../memory/constants.js';

/**
 * rihua 的澄清判定（M5-2，纯代码，不调模型）。
 *
 * 判定依据是数据边界而不是语义猜测：本地数据集只覆盖三个品类
 * （`data/dataset-manifest.json` 的 coverage.categories），命题没指明品类时
 * Plan 只能靠猜，采不到数据的概率极高——所以直接出选项澄清（R-NOD-07 同源：
 * 该由代码算的判断不交给模型自评）。
 *
 * M9-2：品类常量与识别函数已迁至 `src/memory/constants.ts`，此处保留过渡 re-export。
 */

export {
  RIHUA_CATEGORIES,
  RIHUA_CATEGORY_ALIASES,
  canonicalCategory,
  categoryMentions,
  detectCategory,
} from '../../memory/constants.js';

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
