import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { findPii, validateCandidates } from '../src/pipelines/rihua/memory/validate.js';
import type { MemoryCandidate } from '../src/pipelines/rihua/types.js';

const TASK_DIR = path.join(os.tmpdir(), 'rihua-validate-task');

function candidateOf(partial: Partial<MemoryCandidate>): MemoryCandidate {
  return {
    kind: 'insight',
    key: '外膜溶解',
    text: '外膜溶解是差评第一归因',
    confidence: 0.9,
    importance: 4,
    sourcePath: 'analysis/insights.md',
    ...partial,
  };
}

const CTX = {
  taskDir: TASK_DIR,
  allowedPaths: new Set(['analysis/insights.md', 'raw/reviews.jsonl', 'design/prd.md']),
  reviewSourceIds: new Set(['jd-0001', 'jd-0002']),
};

describe('候选校验（R-MEM-01：模型不自证，代码拒收）', () => {
  it('合法候选通过', () => {
    const result = validateCandidates(
      [candidateOf({ sourceIds: ['jd-0001'] })],
      CTX,
    );
    expect(result.rejected).toEqual([]);
    expect(result.accepted).toHaveLength(1);
  });

  it('PII：手机号 / 邮箱 / 身份证号任一命中即拒', () => {
    expect(findPii('联系我 13812345678')).toBe('手机号');
    expect(findPii('邮箱 a.b@test.com')).toBe('邮箱');
    expect(findPii('身份证 110101199003077758')).toBe('身份证号');
    expect(findPii('无敏感信息的结论')).toBeNull();

    const result = validateCandidates(
      [candidateOf({ text: '用户反馈电话 13912345678 较多' })],
      CTX,
    );
    expect(result.accepted).toHaveLength(0);
    expect(result.rejected[0]!.reason).toContain('PII');
  });

  it('sourcePath 不在白名单 / 路径穿越 / 绝对路径均拒收', () => {
    const results = [
      validateCandidates([candidateOf({ sourcePath: 'secrets/notes.md' })], CTX),
      validateCandidates([candidateOf({ sourcePath: '../other-task/insights.md' })], CTX),
      validateCandidates([candidateOf({ sourcePath: 'C:\\other\\insights.md' })], CTX),
    ];
    for (const result of results) {
      expect(result.accepted).toHaveLength(0);
      expect(result.rejected[0]!.reason).toMatch(/白名单|越出任务目录/);
    }
  });

  it('sourceIds 查无即拒；低置信度（<0.6）拒；空 key / 空 text 拒', () => {
    const results = [
      validateCandidates([candidateOf({ sourceIds: ['ghost-1'] })], CTX),
      validateCandidates([candidateOf({ confidence: 0.3 })], CTX),
      validateCandidates([candidateOf({ key: '  ' })], CTX),
      validateCandidates([candidateOf({ text: '   ' })], CTX),
    ];
    for (const result of results) {
      expect(result.accepted).toHaveLength(0);
      expect(result.rejected).toHaveLength(1);
    }
    expect(results[0]!.rejected[0]!.reason).toContain('reviews.jsonl');
  });
});
