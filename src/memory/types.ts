import { z } from 'zod';
import { MEMORY_WRITER_MAX_CANDIDATES } from './constants.js';

/**
 * 长期记忆契约唯一真源（R-TYP-02 / 架构 §8.3 / 纪律 §17）：
 * 所有 TS 类型均由 z.infer 派生。
 */

export const MemoryKindSchema = z.enum(['episode', 'insight', 'failure']);
export type MemoryKind = z.infer<typeof MemoryKindSchema>;

export const MemoryScopeSchema = z.object({
  category: z.string().min(1),
  region: z.string().min(1).optional(),
  audience: z.string().min(1).optional(),
});
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;

export const MemorySourceSchema = z.object({
  taskId: z.string().min(1),
  /** 相对任务目录的产物路径；writer 校验白名单与路径穿越（R-MEM-01）。 */
  path: z.string().min(1),
  sourceIds: z.array(z.string().min(1)).optional(),
});
export type MemorySource = z.infer<typeof MemorySourceSchema>;

/** 架构 §8.3 条目契约：时态失效不删除（R-MEM-03），历史条目 validTo 非空仍保留。 */
export const MemoryEntrySchema = z.object({
  v: z.literal(1),
  id: z.string().min(1),
  kind: MemoryKindSchema,
  key: z.string().min(1).max(40),
  scope: MemoryScopeSchema,
  text: z.string().min(1).max(400),
  confidence: z.number().min(0).max(1),
  importance: z.number().int().min(1).max(5),
  sources: z.array(MemorySourceSchema).min(1),
  validFrom: z.string().min(1),
  validTo: z.string().nullable(),
  supersedes: z.array(z.string().min(1)),
  supersededBy: z.string().min(1).optional(),
});
export type MemoryEntry = z.infer<typeof MemoryEntrySchema>;

/**
 * 写入决策（M8-2）：模型对「同品类已有记忆 + 本次产物」输出 op。
 * - `add` 新结论；`update` 修正/补全（必须 memoryId + 新证据 sourcePath）；
 * - `delete` 被本次数据推翻（必须 memoryId + reason，不得因“本次没提到”就删）。
 *
 * schema 保持扁平（字段可空、按 op 由代码校验必填），避免 discriminatedUnion 生成
 * anyOf 拖累 glm 的 JSON 稳定性。
 */
export const MemoryOpSchema = z.enum(['add', 'update', 'delete']);
export type MemoryOp = z.infer<typeof MemoryOpSchema>;

/** LLM（MemoryWriter）产出的候选：模型不自证，校验归代码（裁决 #18）。 */
export const MemoryCandidateSchema = z.object({
  op: MemoryOpSchema,
  /** update/delete 的目标；只能取自 prompt 的「已有记忆」列表。 */
  memoryId: z.string().max(64).optional(),
  /** delete 的理由（审计用；命中 PII 一律拒收）。 */
  reason: z.string().max(200).optional(),
  kind: MemoryKindSchema.optional(),
  key: z.string().max(40).optional(),
  text: z.string().max(400).optional(),
  confidence: z.number().min(0).max(1).optional(),
  importance: z.number().int().min(1).max(5).optional(),
  sourcePath: z.string().min(1).optional(),
  sourceIds: z.array(z.string()).optional(),
});
export type MemoryCandidate = z.infer<typeof MemoryCandidateSchema>;

export const MemoryCandidateListSchema = z.object({
  candidates: z.array(MemoryCandidateSchema).max(MEMORY_WRITER_MAX_CANDIDATES),
});
export type MemoryCandidateList = z.infer<typeof MemoryCandidateListSchema>;

/**
 * audit.jsonl 行（R-OBS-04：不写正文/PII）。
 * op=recall 记 ids/count；write/update/delete 记 ids；reject/skip/fail 记 reason 与计数。
 */
export const MemoryAuditLineSchema = z.object({
  v: z.literal(1),
  ts: z.string().min(1),
  op: z.enum(['recall', 'write', 'update', 'delete', 'reject', 'skip', 'fail']),
  taskId: z.string().min(1),
  ids: z.array(z.string()).optional(),
  count: z.number().int().nonnegative().optional(),
  reason: z.string().min(1).optional(),
});
export type MemoryAuditLine = z.infer<typeof MemoryAuditLineSchema>;

/** memory/result.json 的形态（架构 §8.1：MemoryWriter 专属写区；M8-2 增 op 计数）。 */
export const MemoryWriteResultSchema = z.object({
  status: z.enum(['ok', 'degraded', 'failed']),
  reason: z.string().min(1).optional(),
  writtenIds: z.array(z.string()),
  added: z.number().int().nonnegative().default(0),
  updated: z.number().int().nonnegative().default(0),
  deleted: z.number().int().nonnegative().default(0),
  rejected: z.array(z.object({ key: z.string(), reason: z.string() })),
  skipped: z.number().int().nonnegative(),
  supersededCount: z.number().int().nonnegative(),
  gaps: z.array(z.string().min(1)).optional(),
});
export type MemoryWriteResult = z.infer<typeof MemoryWriteResultSchema>;
