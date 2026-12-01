import { z } from 'zod';

/**
 * 意图路由共享契约（纯 Zod 定义，零 Node/SDK 依赖）：
 * 同时被后端 `core/routing.ts` 与浏览器前端 `panel/ui/` 安全复用，
 * 遵守 R-TYP-02（Zod 为唯一真源）与 R-LAY-01（零业务词）。
 */

export const RouteIntentSchema = z.enum(['research', 'chatbi', 'out_of_scope', 'uncertain']);
export type RouteIntent = z.infer<typeof RouteIntentSchema>;

export const RouteDecisionSchema = z.object({
  intent: RouteIntentSchema,
  confidence: z.number().min(0).max(1),
  method: z.enum(['keyword', 'llm']),
  reason: z.string().min(1),
  /** 命中的关键词（关键词档位下用于解释"为什么分发到这里"）。 */
  matched: z.array(z.string().min(1)).default([]),
});
export type RouteDecision = z.infer<typeof RouteDecisionSchema>;

/** 超出垂类范围时的推荐示例按钮（通用结构，具体业务引导文案由应用层注入）。 */
export const RouteSuggestionSchema = z.object({
  label: z.string().min(1),
  prompt: z.string().min(1),
  kind: z.enum(['chatbi', 'research']),
});
export type RouteSuggestion = z.infer<typeof RouteSuggestionSchema>;

/** 超出能力范围时的礼貌拒答与引导结构（Zod 唯一真源，R-TYP-02）。 */
export const RouteRefusalSchema = z.object({
  title: z.string().min(1),
  message: z.string().min(1),
  reason: z.string().min(1),
  suggestions: z.array(RouteSuggestionSchema).min(1),
});
export type RouteRefusal = z.infer<typeof RouteRefusalSchema>;
