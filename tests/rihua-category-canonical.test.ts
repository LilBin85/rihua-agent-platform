import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { RIHUA_CATEGORIES, canonicalCategory } from '../src/pipelines/rihua/clarify.js';

/**
 * 品类名口径守卫（M7-12）。
 *
 * 两个数据集对同一品类写法不同：评论集 `衣物柔顺剂`、数仓 `dim_product.category` `柔顺剂`。
 * 直接把命题里的品类当过滤值会让该品类的市场指标**静默返回 0 行**（真实跑批只跑洗衣凝珠，从未暴露）。
 * 真源是语义层 YAML 的 `dimensions[category].values`，这里逐项比对，漂移即红。
 */

const SEMANTIC_YAML = path.resolve(import.meta.dirname, '../data/dw/semantic-model.yaml');

function dwCategoryValues(): string[] {
  const model = parse(fs.readFileSync(SEMANTIC_YAML, 'utf8')) as {
    dimensions?: { name?: string; values?: string[] }[];
  };
  const category = (model.dimensions ?? []).find((dimension) => dimension.name === 'category');
  return category?.values ?? [];
}

describe('rihua 品类名与数仓 canonical 值对齐', () => {
  it('RIHUA_CATEGORIES 每一项都能归一到数仓的 category values', () => {
    const values = dwCategoryValues();
    expect(values).toContain('洗衣凝珠');
    for (const category of RIHUA_CATEGORIES) {
      expect(values, `${category} → ${canonicalCategory(category)}`).toContain(
        canonicalCategory(category),
      );
    }
  });

  it('归一函数对 canonical 值幂等', () => {
    for (const value of dwCategoryValues()) {
      expect(canonicalCategory(value)).toBe(value);
    }
  });

  it('未知品类原样透传（不猜）', () => {
    expect(canonicalCategory('洗衣粉')).toBe('洗衣粉');
  });
});
