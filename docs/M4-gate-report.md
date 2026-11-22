# M4 阶段门禁报告（chatbi：DuckDB + 语义层 + mcp-dw + 问数 Agent）

> 状态：**已通过（2026-11-19 用户会话内确认签字）**。勾选与签字已完成；50 题首跑采用 dry-run，验收人决定暂不补真实模型跑批。
> 依据：CODING-DISCIPLINE.md §12「M4」、docs/platform-blueprint.md §3.3 / §5、docs/rihua-agent-architecture.md §2 / §6 / §9。
> 任务包清单与四段式定义见 [M4-task-packages.md](M4-task-packages.md)。

## 0. 一句话结论

第二条流水线（chatbi）跑通：自然语言问题 → 语义层指标选择 → **结构化 DSL 编译成受控 SQL** → 证据链答案；歧义题出选项、越权题在编译期被拒；50 题回归 dry-run 首跑 **50/50 通过**。M4-1 按"第二用例逼出接口"的节奏修正了 core（布局/预算/provider 注入），rihua 行为与既有 153 个用例不变。

## 1. 门禁清单逐项证据

| # | 门禁项 | 证据 |
|---|---|---|
| 1 | DuckDB 星型模型可构建，指标字典 YAML 通过 schema 校验 | `pnpm dw:build` 输出 `{dim_date:731, dim_product:7, dim_region:4, dim_channel:2, fact_sales:40936, fact_reviews:40936}`；`tests/dw-schema.test.ts` 5 用例（schema/引用完整性/两次建库 checksum 相同/越权取值存在） |
| 2 | YAML → DSL → SQL 编译器有 join / 聚合 / 时间行为三类单测 | `tests/semantic-compiler.test.ts` 6 用例：① join+按品类/区域聚合；② 比率型聚合；③ 月粒度 + 环比 LAG；另有越权/未知指标/非法时间范围/多余字段四条治理用例；`tests/semantic-execute.test.ts` 4 用例用独立手写 SQL 做 known-answer |
| 3 | mcp-dw 暴露 `search_metrics` 等工具，问数 Agent 不写裸 SQL | `tests/dw-mcp.test.ts` 5 用例经 MCP 协议真实调用；工具清单恰为 `search_metrics / describe_metric / query_metric`（无 sql 入口）；`tests/chatbi.test.ts` 用例「工具参数夹带 sql 字段时拒绝并留缺口」 |
| 4 | 编译期治理：角色/范围约束在编译期注入，非事后过滤 | `compileQuery` 对角色 scope 直接生成 `WHERE ... IN (...)`，越权值抛 `GovernanceError(code=governance_scope)`；`tests/semantic-compiler.test.ts`「按要求注入 WHERE」与「越权维度值被拒」；mcp 层返回结构化错误（`tests/dw-mcp.test.ts`） |
| 5 | 50 题首跑完成，歧义题进 CLARIFYING、越权题被拒 | `pnpm eval:chatbi --dry-run`：answer 31/31、clarify 9/9、deny 5/5、empty 5/5，合计 **50/50**；明细见 `evals/results/chatbi-dry-run.md`、题集 `evals/chatbi/questions.json` |
| 6 | `core/` 接口在此阶段被第二个用例修正 | M4-1：`NodeName/StateName` 下放为流水线词汇、新增 `core/pipeline.ts` 的 `PipelineLayout`、预算表/任务目录由各流水线注入、真实 provider 从 `rihua/models.ts` 搬入 `core/llm-provider.ts`；`grep` 确认 `src/core` 无业务目录名与品类词，`src/pipelines/chatbi`、`src/mcp/dw` 不 import rihua |

## 2. 命令证据

```
$ pnpm typecheck && pnpm test && pnpm lint
Test Files  28 passed (28)
     Tests  178 passed (178)

$ pnpm dw:build
{ "counts": { "dim_date": 731, "dim_product": 7, ..., "fact_sales": 40936, "fact_reviews": 40936 },
  "checksum": { "gmv": 191382347.17, "units": "2892240", ... } }

$ pnpm eval:chatbi --dry-run
| answer | 31 | 31 | 100% |
| clarify | 9 | 9 | 100% |
| deny | 5 | 5 | 100% |
| empty | 5 | 5 | 100% |
| 合计 | 50 | 50 | 100% |

$ pnpm chatbi --ask "2025年各品类洗衣凝珠的成交额是多少" --dry-run
taskId=2025年各品类洗衣凝珠的成交额是多少-6dd4be17 state=DONE status=ok
$ pnpm chatbi --ask "最近销售表现怎么样" --dry-run
taskId=最近销售表现怎么样-cfd58b96 state=CLARIFYING status=clarifying
$ pnpm chatbi --ask "2025年西南地区洗衣凝珠销量是多少" --dry-run
taskId=2025年西南地区洗衣凝珠销量是多少-b672feda state=DENIED status=denied

$ pnpm dev --dry-run --topic "洗衣凝珠在年轻家庭市场的产品机会"
taskId=洗衣凝珠在年轻家庭市场的产品机会-ed8d5f92 state=DONE
```

答案产物示例（`tasks/<taskId>/answer/answer.md`）包含：结论数字、结果表、指标定义/表达式、时间范围、生效过滤（标注"角色范围"）、queryId、编译后的 SQL（注明 agent 未手写）、模拟数据声明。

## 3. 交付说明三栏（R-FLOW-07 / R-SIM-09）

### 已改

- **core（M4-1）**：`pipelines`/`ledger`/`budget-guard` 改为注入布局与预算；`NodeName/StateName` 改为字符串契约；新增 `core/pipeline.ts`、`core/llm-provider.ts`（provider 装配/价目表从 rihua 搬入）；rihua 增加 `RIHUA_LAYOUT` 与业务枚举，测试构造参数同步（断言语义不变）。
- **数据层（M4-2）**：`data/dw/semantic-model.yaml`（7 指标 / 5 维度 / 1 角色）、`src/mcp/dw/build-db.ts`（固定种子 42，2024–2025 日粒度模拟数据）、`src/mcp/dw/semantic/schema.ts`（Zod 唯一真源）、`model.ts`（引用完整性校验）、`tests/dw-schema.test.ts`。
- **编译器（M4-3）**：`semantic/compile.ts`（DSL→SQL、角色 WHERE 编译期注入、越权抛 GovernanceError、queryId）、`semantic/execute.ts`（只执行编译产物）、两类单测。
- **MCP（M4-4）**：`src/mcp/dw/{data-source,server}.ts` 三工具、只读连接、结构化错误；`tests/dw-mcp.test.ts`。
- **流水线（M4-5）**：`src/pipelines/chatbi/**`（types/constants/state-machine/nodes/dry-run）、`src/index.ts` 装配 chatbi 分支与 `createDwToolset`、`package.json`（`chatbi` / `dw:build` / `mcp:dw` / `eval:chatbi`）。
- **评测（M4-6）**：`evals/chatbi/questions.json`（50 题）、`run.ts`、`recompute.ts`（独立手写 SQL 复算可加型指标）、`evals/results/chatbi-dry-run.md`。

### 发现未改

- **真实模型 50 题跑批尚未执行**（本轮只跑 dry-run）：`--real` 入口已接 `createZhipuProvider`，但真实跑批成本与语义理解质量需单独一轮，建议门禁验收时决定是否花 ¥0.1–1 跑一次。
- **M3 遗留项未处理**：Analyst 聚类摘要信息损失（低频高严重度通道）属 rihua 改进，不属 M4 包，未动。
- **`src/index.ts` 的 chatbi 装配函数 `createDwToolset` 定位**：按"装配层唯一"暂放入口文件；若 M5 panel 也需要语义层工具，再评估是否抽到独立装配模块（现在只有 1 个调用方，不提前抽，R-SIM-03）。
- **`evals/chatbi/run.ts` 的独立复算只覆盖可加型指标**（GMV/销量/订单量/评论数）；比率型指标用值域校验，未做加权独立复算。

### 砍过什么（主动放弃）

- **不做跨事实表联合查询**：一个 DSL 只能查一个指标/一个事实表；双事实指标混查会带来粒度与去重口径问题，M4 无真实用例，直接拒绝（编译期 invalid_query），留到确有需求再评估。
- **不做 SELF_CORRECT / 口径裁决 / 澄清交互**：属 M5 范围（蓝图 §6）。M4 的 CLARIFYING 只出选项并终止，不等待用户回填。
- **不做答案生成的 LLM 归因**：ANSWERING 用确定性模板（数字 + 口径 + 证据链），避免为"叙述好听"多花一次调用；归因标"假设"属 M5/M6。
- **不给 query_metric 加 limit/order 之外的翻页、缓存、预聚合**：50 题规模下 DuckDB 毫秒级返回，无真实性能问题（R-SIM-01/02）。
- **不引入 SQL 解析器/ORM/semantic-layer 框架**：语义层只用 YAML + 手写编译器（~250 行），依赖只加 `@duckdb/node-api` 与 `yaml`（R-SIM-07；YAML 解析无法 20 行内可靠自写）。
- **不做多角色/行列级权限全量实现**：演示单角色 `cn_analyst`，但"编译期注入 + 越权拒绝"机制真实实现，扩角色只需加 YAML 条目。

## 4. 偏差与已知限制

| 项 | 说明 | 影响 |
|---|---|---|
| 50 题首跑为 dry-run | 确定性规则 provider 覆盖题集表达方式，不证明真实 LLM 的理解准确率 | 门禁签字前建议补一轮真实跑批；报告会区分 `chatbi-dry-run.md` / `chatbi-real.md` |
| 数据为模拟数据 | 固定种子生成的 2024–2025 销售/评论数据；指标字典 `synthetic: true`、DB 构建脚本与答案均标注 | 符合 R-DAT-02；不得在面试材料中描述为真实销售 |
| `node` 维度名与预算名 | `core` 的 `NodeName` 已放宽为字符串，拼写错误只能靠流水线布局/预算表在运行时暴露 | 每个流水线的节点集合由常量表集中声明，测试覆盖装配 |
| 前端/事件 | M4 不涉及 panel；事件已按 §8.1 写 `events.jsonl`，M5 可直接消费 | 无 |

## 5. 签字栏

| 项 | 结论 | 签字 / 日期 |
|---|---|---|
| M4 六项门禁 | **通过** | 用户会话内确认，2026-11-19 |
| 是否补真实模型 50 题跑批 | **暂不执行**（dry-run 50/50 作为首跑证据；`--real` 入口保留，后续可单独立项） | 用户决定，2026-11-19 |

> 纪律 §12 的 M4 六项复选框已随本次签字勾选（CODING-DISCIPLINE.md v1.13）。
