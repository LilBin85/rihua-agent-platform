import { describe, expect, it } from 'vitest';
import { bootstrap } from '../src/index';

describe('bootstrap', () => {
  it('入口占位可被引用', () => {
    expect(bootstrap).toBeTypeOf('function');
  });
});
