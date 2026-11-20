# ADR 0006：调研流水线接入数据中台（确定性指标快照）

> 状态：已采纳（2026-11-20，M5.5-1）。
> 涉及：`src/pipelines/rihua/market.ts`、`nodes/{analyst,finalize}.ts`、`src/index.ts`、`data/dw/semantic-model.yaml`。

## 背景

改造前调研只读 `data/reviews.jsonl`（200 条模拟评论），数据中台（DuckDB 星型模型 + 语义层 7 个认证指标）
只被 chatbi 使用。用户要求"调研功能可以用上数据中台中的数据"：调研结论需要规模/件数/口碑/评分这类
**已认证口径的事实**，而不只是评论文本的聚类。

## 选项

1. **给 Scout 加一个 `query_metric` 工具**：灵活，但 scout 是 15 轮采集 agent，加取数工具会
   把"要什么数"的决定交给模型，多花轮次、多占预算，且 dry-run 剧本要再写一套。
2. **让调研 import chatbi 的取数代码**：直接违反 R-LAY-08（流水线之间零 import）。
3. **装配层注入确定性快照（采纳）**：Analyst 在聚类后一次性取固定指标集，模型只解释数字。

## 决定

- **接口在流水线内，实现在装配层**：`pipelines/rihua/market.ts` 定义 `MarketQuery`（结构对齐 mcp-dw 的
  QueryResponse，rihua 侧不 import mcp 类型）；`src/index.ts` 的 `createMarketQuery()` 用 `DwDataSource` 实现，
  懒建只读连接、失败缓存（DW 未构建不让整条调研启动失败）。
- **固定 4 个认证指标 + 固定窗口**：`gmv`（规模）、`units_sold`（件数）、`negative_review_rate`（口碑）、
  `rating_avg`（评分），区间 2025 全年（与 `DATA_MAX_DATE` 一致），按 `plan.scope.category` 过滤。
  不做成配置项：当前只有 Analyst 一个调用方（R-SIM-02）。
- **数字不经模型**：快照由代码写 `analysis/market.json`，insights.md 与 final-report.md 的
  「数据中台事实」段由 `renderMarketMarkdown` 渲染（表格 + queryId + 角色范围脚注）；
  模型只在 prompt 里拿到一份紧凑事实块，约束"只能引用、不得改算"。
- **每次查询记一行 tool 账**（`market.<metric>`），Analyst 的 tool 预算 10 次足够覆盖 4 次查询。
- **降级可见**：单指标失败（越权/无数据/连接异常）只记 gap，不中断聚类与归因；
  品类不在角色范围（如 `衣物柔顺剂` 只存在于评论数据集、不在语义层）时 4 个指标全部落 gap 并在报告写明。
- **评测集不动**：`evals/` 与 golden 集保持原样（R-TST-04），因此 A/C 两档对比口径不变。

## 后果

- 调研报告多了「数据中台事实」段与 `analysis/market.json` 交付物，`final-report` 的交付物清单同步增加一行。
- 混合命题（"调研一下销量下滑背后的机会"）由路由分给调研后，数据事实在 Analyst 阶段自动补齐，
  不需要二期"跨流水线引用"。
- 已知限制：只取单期聚合（不取时间序列），因为调研要的是"量级与口碑"，趋势问题归 chatbi。
