import { describe, expect, it } from 'vitest';
import { compileQuery } from '../src/mcp/dw/semantic/compile.js';
import { loadSemanticModel } from '../src/mcp/dw/semantic/model.js';
import { GovernanceError } from '../src/mcp/dw/semantic/schema.js';

const model = loadSemanticModel();
const ROLE = 'cn_analyst';
const TIME_RANGE = { start: '2025-01-01', end: '2025-12-31' };

describe('语义层编译器：三类必测（R-TST-02）', () => {
  it('① join + 聚合：按品类/区域聚合 GMV，join 维表且角色过滤注入 WHERE', () => {
    const compiled = compileQuery(
      model,
      { metric: 'gmv', dimensions: ['category', 'region'], timeRange: TIME_RANGE },
      ROLE,
    );
    expect(compiled.sql).toContain('JOIN dim_product d_dim_product');
    expect(compiled.sql).toContain('JOIN dim_region d_dim_region');
    expect(compiled.sql).toContain('SUM(f.revenue) AS value');
    expect(compiled.sql).toContain('GROUP BY d_dim_product.category, d_dim_region.region');
    // 治理：角色 scope 的 region/category 在编译期进 WHERE，不是 SELECT 后再过滤
    expect(compiled.sql).toContain('d_dim_region.region IN (?, ?, ?)');
    expect(compiled.sql).toContain('d_dim_product.category IN (?, ?)');
    expect(compiled.params).toContain('华东');
    expect(compiled.params).not.toContain('西南');
    expect(compiled.evidence.filters.filter((filter) => filter.source === 'role')).toHaveLength(2);
  });

  it('② 聚合：比率型指标编译为 分子/分母，不做后置计算', () => {
    const compiled = compileQuery(
      model,
      { metric: 'negative_review_rate', dimensions: ['product'], timeRange: TIME_RANGE },
      ROLE,
    );
    expect(compiled.sql).toContain('SUM(f.negative_count) / NULLIF(SUM(f.review_count), 0) AS value');
  });

  it('③ 时间行为：月粒度时间序列 + 环比（LAG 1）', () => {
    const compiled = compileQuery(
      model,
      { metric: 'gmv', granularity: 'month', comparison: 'mom', timeRange: TIME_RANGE },
      ROLE,
    );
    expect(compiled.sql).toContain("strftime(f.date_key, '%Y-%m') AS period");
    expect(compiled.sql).toContain('LAG(SUM(f.revenue), 1) OVER (ORDER BY period)');
    expect(compiled.sql).toContain('ORDER BY period');
    expect(compiled.evidence.comparison).toBe('mom');
  });
});

describe('维度取值域校验（F1/F2）', () => {
  const codeOf = (run: () => unknown): string => {
    try {
      run();
    } catch (error) {
      return (error as GovernanceError).code;
    }
    return 'no-error';
  };

  it('品类名填进 product：invalid_query 并提示正确维度 category', () => {
    const run = () =>
      compileQuery(
        model,
        {
          metric: 'units_sold',
          timeRange: TIME_RANGE,
          filters: [{ dimension: 'product', values: ['洗衣凝珠'] }],
        },
        ROLE,
      );
    expect(codeOf(run)).toBe('invalid_query');
    expect(() => run()).toThrowError(/category/);
  });

  it('越权品类值即使填错维度仍按 governance_scope 拒绝（F2 回归）', () => {
    const run = () =>
      compileQuery(
        model,
        {
          metric: 'units_sold',
          timeRange: TIME_RANGE,
          filters: [{ dimension: 'product', values: ['柔顺剂'] }],
        },
        ROLE,
      );
    expect(codeOf(run)).toBe('governance_scope');
    expect(() => run()).toThrowError(/柔顺剂/);
  });

  it('未知取值：invalid_query 并列出该维度可用值', () => {
    const run = () =>
      compileQuery(
        model,
        {
          metric: 'gmv',
          timeRange: TIME_RANGE,
          filters: [{ dimension: 'product', values: ['火星'] }],
        },
        ROLE,
      );
    expect(codeOf(run)).toBe('invalid_query');
    expect(() => run()).toThrowError(/凝珠四合一/);
  });

  it('合法维度取值不受影响', () => {
    const compiled = compileQuery(
      model,
      {
        metric: 'gmv',
        timeRange: TIME_RANGE,
        filters: [{ dimension: 'category', values: ['洗衣凝珠'] }],
      },
      ROLE,
    );
    expect(compiled.params).toContain('洗衣凝珠');
  });
});

describe('编译期治理（compile-time governance）', () => {
  it('越权维度值被拒（西南不在角色范围）', () => {
    expect(() =>
      compileQuery(
        model,
        {
          metric: 'gmv',
          dimensions: ['region'],
          timeRange: TIME_RANGE,
          filters: [{ dimension: 'region', values: ['西南'] }],
        },
        ROLE,
      ),
    ).toThrowError(GovernanceError);

    try {
      compileQuery(
        model,
        {
          metric: 'gmv',
          dimensions: [],
          timeRange: TIME_RANGE,
          filters: [{ dimension: 'category', values: ['柔顺剂'] }],
        },
        ROLE,
      );
    } catch (error) {
      expect((error as GovernanceError).code).toBe('governance_scope');
    }
  });

  it('未知指标 / 未知维度 / 非法时间范围都带结构化错误码', () => {
    const codeOf = (run: () => unknown): string => {
      try {
        run();
      } catch (error) {
        return (error as GovernanceError).code;
      }
      return 'no-error';
    };
    expect(codeOf(() => compileQuery(model, { metric: 'nope', timeRange: TIME_RANGE }, ROLE))).toBe(
      'unknown_metric',
    );
    expect(
      codeOf(() =>
        compileQuery(model, { metric: 'gmv', dimensions: ['city'], timeRange: TIME_RANGE }, ROLE),
      ),
    ).toBe('invalid_query');
    expect(
      codeOf(() =>
        compileQuery(
          model,
          { metric: 'gmv', timeRange: { start: '2025-12-31', end: '2025-01-01' } },
          ROLE,
        ),
      ),
    ).toBe('invalid_query');
  });

  it('DSL 中没有 SQL 字段可用：多余字段被 schema 丢弃，模型无法注入 SQL', () => {
    const compiled = compileQuery(
      model,
      { metric: 'gmv', timeRange: TIME_RANGE, sql: 'SELECT * FROM fact_sales' },
      ROLE,
    );
    expect(compiled.sql).not.toContain('SELECT * FROM fact_sales');
  });
});
