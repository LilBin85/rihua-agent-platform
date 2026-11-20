import { describe, expect, it } from 'vitest';
import { bootstrap, bootstrapAsk, deriveTaskId } from '../src/index';

describe('bootstrap', () => {
  it('入口占位可被引用', () => {
    expect(bootstrap).toBeTypeOf('function');
  });

  it('缺 --topic 时返回 null 且不落目录', async () => {
    await expect(bootstrap([])).resolves.toBeNull();
  });
});

describe('bootstrapAsk（统一入口，M5.5-2）', () => {
  it('缺 --input 时返回 null，不落目录、不调模型', async () => {
    await expect(bootstrapAsk([])).resolves.toBeNull();
    await expect(bootstrapAsk(['--input', '   '])).resolves.toBeNull();
  });
});

describe('deriveTaskId（纪律 §14 裁决 #13）', () => {
  it('同一命题恒得同一 id，续跑语义不变', () => {
    const topic = '洗衣凝珠在年轻家庭市场的产品机会';
    expect(deriveTaskId(topic)).toBe(deriveTaskId(topic));
  });

  it('前 40 字相同的不同命题必得不同 id，不会撞目录', () => {
    const prefix = '洗衣凝珠在年轻家庭市场的产品机会与竞争格局分析报告之补充说明';
    const withPrefix = (tail: string) => `${prefix.slice(0, 45)}${tail}`;
    const a = deriveTaskId(withPrefix('甲'));
    const b = deriveTaskId(withPrefix('乙'));
    expect(a).not.toBe(b);
  });

  it('id 含可读 slug 与 8 位哈希，且不含路径分隔符或空格', () => {
    const id = deriveTaskId('洗衣凝珠 在年轻家庭市场的产品机会/竞品');
    expect(id).toMatch(/^[^-].*-[0-9a-f]{8}$/);
    expect(id).not.toContain('/');
    expect(id).not.toContain('\\');
    expect(id).not.toContain(' ');
  });

  it('空命题退化为 task-<hash>', () => {
    expect(deriveTaskId('///')).toMatch(/^task-[0-9a-f]{8}$/);
  });

  it('会话盐（M5.5-3）：同一文本在不同会话里得到不同 id，slug 仍可读', () => {
    const text = '那华南呢';
    const a = deriveTaskId(text, 'session-a');
    const b = deriveTaskId(text, 'session-b');
    expect(a).not.toBe(b);
    expect(a.startsWith('那华南呢-')).toBe(true);
  });
});
