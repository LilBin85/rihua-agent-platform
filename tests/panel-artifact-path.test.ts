import { describe, expect, it } from 'vitest';
import { answerCandidates, CHATBI_ANSWER_MD, CHATBI_ANSWER_RESULT } from '../src/panel/ui/story.js';

/**
 * 面板产物路径解析（第五轮 bug 修复的回归锚点）。
 *
 * 背景：chatbi 是线性流程、不写 checkpoint（state.checkpoints 恒为空），
 * 旧实现只从 checkpoint 找 answer 节点，导致 chatbi 的答案/澄清选项永远渲染不出来
 * （用户截图：CLARIFYING 状态下只显示 3 行步骤、没有可点选项，看起来"卡住"）。
 *
 * 断言直接用 App.tsx 也调用的同一个函数，规则改动时本用例必须先红。
 */

describe('面板答案产物路径解析', () => {
  it('chatbi（无 checkpoint）回落到 answer/result.json', () => {
    expect(answerCandidates([])).toEqual([CHATBI_ANSWER_RESULT, CHATBI_ANSWER_MD]);
  });

  it('rihua（有 checkpoint）优先用 checkpoint 记录的路径', () => {
    const candidates = answerCandidates([{ node: 'answer', outputPath: 'answer/answer.md' }]);
    expect(candidates[0]).toBe(CHATBI_ANSWER_RESULT);
    expect(candidates).toContain(CHATBI_ANSWER_MD);
  });

  it('候选里始终包含 chatbi 的固定位置（防止只信 checkpoint 的旧 bug 回归）', () => {
    const candidates = answerCandidates([{ node: 'finalize', outputPath: 'final-report.md' }]);
    expect(candidates).toContain(CHATBI_ANSWER_RESULT);
  });
});