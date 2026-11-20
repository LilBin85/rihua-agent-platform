import { z } from 'zod';

/**
 * 澄清契约（M5-1）：两条流水线共用"出选项而非瞎猜"的落盘与渲染形状。
 * 本模块只管契约与渲染；候选选项由各流水线的业务判断（代码）产生，模型不参与。
 */

export const ClarificationOptionSchema = z.object({
  /** 机器可读的候选标识（具体词汇由各流水线自取，core 不解释业务含义）。 */
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().min(1),
});
export type ClarificationOption = z.infer<typeof ClarificationOptionSchema>;

export const ClarificationSchema = z.object({
  question: z.string().min(1),
  /** 选项 2–4 个：少于 2 个不构成选择题，超过 4 个用户无法速读。 */
  options: z.array(ClarificationOptionSchema).min(2).max(4),
  reason: z.string().min(1),
});
export type Clarification = z.infer<typeof ClarificationSchema>;

/** 统一澄清产物的 Markdown 渲染（两条流水线共用同一份格式）。 */
export function renderClarificationMarkdown(title: string, clarification: Clarification): string {
  return [
    `# ${title}`,
    '',
    '需要补充一个口径或范围后我再继续，候选：',
    '',
    ...clarification.options.map(
      (option, index) => `${index + 1}. **${option.label}**（${option.id}）：${option.description}`,
    ),
    '',
    `> 原因：${clarification.reason}`,
  ].join('\n');
}
