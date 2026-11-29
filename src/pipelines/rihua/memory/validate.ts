import path from 'node:path';
import { MEMORY_MIN_CONFIDENCE } from '../constants.js';

/**
 * 候选校验（架构 §8.3 写入路径第 3 步 / R-MEM-01）：模型不自证，全部由代码判定。
 * PII 命中、sourcePath 不在白名单或路径穿越、sourceIds 查无、低置信、空 key 一律拒收。
 */

/** PII 正则拦截（R-DAT-01 / R-OBS-04）：手机号 / 邮箱 / 身份证号。 */
const PII_PATTERNS: { label: string; pattern: RegExp }[] = [
  { label: '手机号', pattern: /(?<!\d)1[3-9]\d{9}(?!\d)/ },
  { label: '邮箱', pattern: /[\w.+-]+@[\w-]+\.[\w.-]+/ },
  { label: '身份证号', pattern: /\d{17}[\dXx]/ },
];

export function findPii(text: string): string | null {
  for (const { label, pattern } of PII_PATTERNS) {
    if (pattern.test(text)) return label;
  }
  return null;
}

export interface CandidateValidationContext {
  /** 任务目录绝对路径：sourcePath 解析后必须仍位于其中（拒 `..` / 绝对路径）。 */
  taskDir: string;
  /** 白名单：本次任务实际产出的相对路径集合（如 analysis/insights.md）。 */
  allowedPaths: ReadonlySet<string>;
  /** raw/reviews.jsonl 中实际存在的 sourceId（sourceIds 声明必须能查到）。 */
  reviewSourceIds: ReadonlySet<string>;
}

/** 校验所需的最小字段集：调用方可以携带额外字段（op/kind/importance 等）。 */
export interface CandidateFields {
  key: string;
  text: string;
  confidence: number;
  sourcePath: string;
  sourceIds?: string[];
}

export interface CandidateValidationResult<T> {
  accepted: T[];
  rejected: { key: string; reason: string }[];
}

export function validateCandidates<T extends CandidateFields>(
  candidates: readonly T[],
  ctx: CandidateValidationContext,
): CandidateValidationResult<T> {
  const accepted: T[] = [];
  const rejected: { key: string; reason: string }[] = [];

  for (const candidate of candidates) {
    const reject = (reason: string): void => {
      rejected.push({ key: candidate.key, reason });
    };

    const pii = findPii(candidate.text);
    if (pii !== null) {
      reject(`文本命中 PII（${pii}），拒收`);
      continue;
    }

    // 路径白名单 + 解析后仍在任务目录内（拒 .. 与绝对路径）
    if (!ctx.allowedPaths.has(candidate.sourcePath)) {
      reject(`sourcePath 不在产物白名单内：${candidate.sourcePath}`);
      continue;
    }
    const resolved = path.resolve(ctx.taskDir, candidate.sourcePath);
    if (resolved !== ctx.taskDir && !resolved.startsWith(ctx.taskDir + path.sep)) {
      reject(`sourcePath 解析后越出任务目录：${candidate.sourcePath}`);
      continue;
    }

    const unknownIds = (candidate.sourceIds ?? []).filter((id) => !ctx.reviewSourceIds.has(id));
    if (unknownIds.length > 0) {
      reject(`sourceIds 有 ${unknownIds.length} 个在 reviews.jsonl 中不存在`);
      continue;
    }

    if (candidate.confidence < MEMORY_MIN_CONFIDENCE) {
      reject(`置信度 ${candidate.confidence} 低于入库阈值 ${MEMORY_MIN_CONFIDENCE}`);
      continue;
    }
    if (candidate.text.trim().length === 0) {
      reject('文本为空');
      continue;
    }
    if (candidate.key.trim().length === 0) {
      reject('主题键为空');
      continue;
    }

    accepted.push(candidate);
  }

  return { accepted, rejected };
}
