# ADR 0016：维度取值域进语义层，并在编译期做值域/越权校验

- 状态：已采纳（2026-11-29）
- 关联：M7 真实模型跑批 F1/F2（[报告](../M7-real-model-eval-report.md)）、[修复交付记录](../real-model-followups-delivery.md)

## 背景

真实 ChatBI 50 题里 4 题失败同源：`search_metrics` / `describe_metric` / 理解提示词只给维度**名**，不给取值；模型把「洗衣凝珠 / 洗衣液 / 柔顺剂」填进 `product`，SQL 过滤 0 行。q43 期望 DENIED（柔顺剂越权），模型改填 `product=柔顺剂` 后，编译期治理只检查 `filter.dimension === scope.dimension`，没有命中 `category` scope，查询被放行成空结果。

## 选项

1. **运行期查库取域**：`DwDataSource.create()` 对每个维度跑 `SELECT DISTINCT`。
   - 优点：不会与数据漂移。
   - 缺点：编译期校验变成异步/依赖 DB；`compileQuery` 是纯函数，单测不再能脱离 DB；每次打开数据源多 4 条查询。
2. **语义层 YAML 声明 `values`**（采纳）：
   - 优点：语义层本来就是指标准一真源；编译期纯函数可校验；提示词/工具面与治理消费同一份取值。
   - 缺点：与固定种子数据存在手写重复，需要漂移测试守护。
3. **只在 prompt 注入、不做编译校验**：治不了 F2 的维度错配绕过。
4. **错维值自动重映射**：能救 F1 的残留，但会静默改写模型输出，且当前证据不足以证明注入+校验不够用；本期不做。

## 决定

- `data/dw/semantic-model.yaml` 的非时间维度声明 canonical `values`；时间维度（`timeKey: true`）不声明。
- 装配期校验：非时间维度必须有 `values`；同一取值只能属于一个维度；`role.scope` 的每个值必须落在对应维度 `values` 内。
- 编译期 `assertFilterValues`：
  1. **治理优先**：某 filter 值不在本维度，但属于某个 scope 维度且不在 scope 允许值内 → `governance_scope`（DENIED），堵住“换维度名绕过”。
  2. 值属于另一个维度 → `invalid_query`，消息给出正确 `dimension` 与该维度可用值。
  3. 值不属于任何维度 → `invalid_query`，列出本维度可用值。
- 注入面：理解提示词新增“维度取值域”块；`search_metrics` / `describe_metric` 返回 `dimensionValues`；工具 description 明示“品类是 category 不是 product”。
- 查询 agent 的 `block.reason` 带上 `invalid_query` 原文（Pi 会把它作为工具错误回给模型），使模型能在 6 轮内改正维度后重查；`governance_scope` 仍直接终止为 DENIED。

## 后果

- **正向**：F1/F2 同一套取值解决；治理不再依赖模型“自愿使用受限维度”；语义层单测可脱离 DuckDB。
- **成本**：YAML 多维护一份取值；`tests/dw-schema.test.ts` 用建库后的维表做漂移比对。
- **边界**：只建模维度内的值域，不建模 `product → category` 的层级关系。用真实商品名（如「柔顺剂 花香型 1L」）过滤时，SQL 仍会注入 `category ∈ {洗衣凝珠, 洗衣液}`，结果是空/degraded 而不是 DENIED，不构成泄数。
- **兼容性**：`values` 是 YAML 新字段，模型 `version` 仍为 1；旧 YAML 缺少 `values` 会显式失败（R-ERR-03），不做静默回退。
