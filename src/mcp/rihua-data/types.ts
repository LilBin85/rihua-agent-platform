import { z } from 'zod';

/**
 * mcp-rihua-data 的对外契约（R-TYP-02：Zod 是唯一真源）。
 * 刻意不从 `pipelines/rihua` 复用：MCP server 是独立服务边界，
 * 与流水线的耦合应经 MCP 协议而非源码 import（R-LAY-06 的反向约束）。
 */

export const ReviewSchema = z.object({
  sourceId: z.string().min(1),
  platform: z.string().min(1),
  category: z.string().min(1),
  rating: z.number().min(1).max(5),
  text: z.string().min(1),
});
export type Review = z.infer<typeof ReviewSchema>;

export const CompetitorSpecSchema = z.object({
  sku: z.string().min(1),
  brand: z.string().min(1),
  title: z.string().min(1),
  netWeightG: z.number().positive(),
  unitPriceCNY: z.number().nonnegative(),
  formula: z.string().min(1),
  keyClaims: z.array(z.string()),
});
export type CompetitorSpec = z.infer<typeof CompetitorSpecSchema>;

export const SalesPointSchema = z.object({
  sku: z.string().min(1),
  region: z.string().min(1),
  month: z.string().min(1),
  units: z.number().int().nonnegative(),
});
export type SalesPoint = z.infer<typeof SalesPointSchema>;

/**
 * 查询结果统一信封：数据 + 说明。
 * `note` 承载"无数据/被截断/口径说明"等信息，保证空结果不被当成错误，
 * 也不被静默吞掉（R-ERR-03）。
 */
export interface QueryResult<T> {
  items: T[];
  total: number;
  note?: string;
}

export interface DatasetManifest {
  datasetName: string;
  source: string;
  isSynthetic: boolean;
  generatedAt: string;
  notes: string[];
}
