# M4 阶段任务包清单（chatbi：DuckDB + 语义层 + mcp-dw + 问数 Agent）

> 依据：CODING-DISCIPLINE.md §12「M4」门禁清单、docs/platform-blueprint.md §3.3 / §5、docs/rihua-agent-architecture.md §2 / §6 / §9。
> 每包四段式（纪律 §1.1：目标 / 涉及目录 / 验收命令 / 禁止项），缺段不开工；一包一验收（R-FLOW-01）。
> 本阶段的核心叙事：**问数 Agent 只选指标、不写 SQL；口径与治理在编译期完成；答案必须带证据链**。

## M4-1 core 接口修正（由第二个用例逼出来）

**目标**：让 chatbi 能复用 `core/` 的 blackboard / ledger / 预算 / provider，而 core 不再把 rihua 的节点枚举、任务目录、预算表焊死；rihua 行为与既有测试断言语义不变（R-LAY-07：M3 只搬路径，M4 才改接口）。

**涉及目录**：
- `src/core/types.ts`：`NodeName` / `StateName` 从 rihua 专属枚举改为流水线无关的字符串契约；`TaskState`/事件/账本的 schema 随之放宽；
- `src/core/constants.ts`：`NODE_BUDGETS` / `NODE_WRITE_DIR` / `TASK_SUBDIRS` 移出 core（业务布局归各流水线），仅保留全局预算、重试、状态机上限等平台常量；
- 新增 `src/core/pipeline.ts`：`PipelineLayout`（任务子目录 / 节点写区 / 初始态 / 终态）；
- 新增 `src/core/llm-provider.ts`：智谱真实 provider 装配从 `pipelines/rihua/models.ts` 搬入（价格表 / 档位映射仍集中一处），rihua `models.ts` 只留 dry-run 业务剧本并 re-export；
- `src/core/blackboard.ts`、`src/core/ledger.ts`、`src/core/budget-guard.ts`：改为接收注入的 layout / 预算表；
- `src/pipelines/rihua/{constants,types,models,state-machine}.ts` 与装配层 `src/index.ts`、`evals/runners/tier-a.ts`；
- `tests/`：只改构造参数（给 `Blackboard.open` / `new Ledger` 传 rihua layout 与预算表），不改任何断言语义。

**验收命令 / 判据**：
- `pnpm typecheck && pnpm test && pnpm lint` 全绿（既有用例数不减）；
- `grep -r "raw/|analysis/|design/|review/" src/core` 无业务目录名；`grep -r "洗衣\|评论\|PRD" src/core` 无业务词（R-LAY-01）；
- `pnpm dev --dry-run --topic "洗衣凝珠在年轻家庭市场的产品机会"` 仍到 `DONE`（行为未变）；
- `grep -r "pipelines/rihua" src/pipelines/chatbi src/mcp/dw` 为空（R-LAY-08）。

**禁止项**：改节点行为与产物文件名、改 golden 集与评测数据、提前写 chatbi 业务代码、为"以后可能"增加抽象（R-SIM-02/03）。

## M4-2 DuckDB 星型模型 + 指标字典 YAML

**目标**：`pnpm dw:build` 用固定种子确定性生成 `data/dw/rihua.duckdb`（星型模型：`fact_sales` / `fact_reviews` + `dim_product` / `dim_region` / `dim_channel` / `dim_date`）；`data/dw/semantic-model.yaml` 承载指标 / 维度 / join path / 时间行为 / 角色范围，并通过 Zod schema 校验。

**涉及目录**：`data/dw/`（新建：`semantic-model.yaml`；`.duckdb` 不入库，见 `.gitignore`）、`src/mcp/dw/build-db.ts`（数据生成）、`src/mcp/dw/semantic/schema.ts`（YAML 契约，Zod 唯一真源）、`package.json`（`dw:build` 脚本）、`tests/dw-schema.test.ts`。

**验收命令 / 判据**：
- `pnpm dw:build` 成功且输出六张表的行数；重复执行两次，`fact_sales` 的 checksum 一致（确定性）；
- `pnpm test tests/dw-schema.test.ts` 校验：YAML 通过 schema、指标引用的维度/表/列都存在、至少 1 个时间行为与 1 个角色范围；
- 生成的数据显式标注模拟（脚本输出与 YAML `synthetic: true`），R-DAT-02。

**禁止项**：把生成脚本放 `data/`（R-LAY-05）、写真实数据冒充模拟数据、改 `evals/golden`。

## M4-3 语义层编译器（YAML → DSL → SQL）

**目标**：纯函数 `compileQuery(model, dsl, role)` 输出 `{ sql, params, evidence }`；覆盖 join / 聚合 / 时间行为（时间范围、粒度、环比同比）；**角色/范围约束在编译期注入 WHERE，不是查完再过滤**；越权维度值抛 `GovernanceError`（结构化原因码）。

**涉及目录**：`src/mcp/dw/semantic/{compile.ts,execute.ts}`、`src/mcp/dw/semantic/schema.ts`（DSL 契约，可与 M4-2 同文件）、`data/dw/semantic-model.yaml`、`tests/semantic-compiler.test.ts`、`tests/semantic-execute.test.ts`（如需）。

**验收命令 / 判据**：
- `pnpm test tests/semantic-compiler.test.ts` 至少三类用例：① join（指标按品类/区域聚合）；② 聚合（SUM / 比率型指标）；③ 时间行为（月粒度、时间范围、环比 LAG）；
- 治理用例：角色允许范围内自动注入过滤；请求范围外维度值被拒（错误码 `governance_scope`），SQL 中不存在"先查全量再过滤"的写法；
- 用 `executeQuery` 真查 DuckDB，数值与手写 SQL 手算一致（known-answer）。

**禁止项**：接受模型传入的 SQL 片段；把治理做成结果后置过滤；引新依赖（yaml / @duckdb/node-api 已在 M4-2 引入）。

## M4-4 mcp-dw server（只读工具面）

**目标**：stdio MCP server 暴露 `search_metrics` / `describe_metric` / `query_metric`，只读；`query_metric` 只接受结构化 DSL（无 `sql` 字段），返回行数据 + 证据（指标定义、生效的过滤条件含角色注入、时间范围、`queryId`、编译后的 SQL 供审计）。

**涉及目录**：`src/mcp/dw/{server.ts,data-source.ts}`、`package.json`（`mcp:dw` 脚本）、`tests/dw-mcp.test.ts`。

**验收命令 / 判据**：
- `pnpm mcp:dw` 能启动（stdio）；测试中 in-process 调三个工具均成功；
- `search_metrics` 只返回 `certified: true` 指标；`describe_metric` 返回口径与可用维度；
- 越权 DSL 返回结构化错误而非空结果（R-ERR-03）；空结果带 `note`；
- 账本：每次 `query_metric`/`search_metrics` 调用由 chatbi 侧记一行 tool 账本（R-BUD-01）。

**禁止项**：暴露任意 SQL 执行入口；写 DuckDB；绕过编译器直接查表。

## M4-5 chatbi 流水线 + 问数 Agent + CLI

**目标**：`pnpm chatbi --question "<问题>" [--dry-run]` 跑通 `ASKED → UNDERSTANDING → METRIC_MATCHING → QUERYING → VALIDATING → ANSWERING → DONE`；歧义题进 `CLARIFYING` 并给出候选选项，越权题进 `DENIED` 并给出原因；问数 Agent 只经 MCP 工具选择指标与查询，**不产裸 SQL**；答案 = 数字 + 口径解释 + 证据链；ledger / events 正常落盘。

**涉及目录**：`src/pipelines/chatbi/**`（新建：types / constants / state-machine / nodes / toolset / dry-run）、`src/index.ts`（注册 chatbi 分支）、`package.json`（`chatbi` 脚本）、`tests/chatbi-state-machine.test.ts`、`tests/chatbi-agent.test.ts`。

**验收命令 / 判据**：
- dry-run 三类问题各跑一次：正常题 `DONE`、歧义题 `CLARIFYING` 且 `options.length ≥ 2`、越权题 `DENIED` 且原因含角色/范围；
- Agent 工具调用轨迹中 `query_metric` 参数无 `sql` 字段；伪造含 SQL 的调用被拒（单测）；
- `questions.md` / `answer.json` 落 `tasks/{id}/answer/`，证据链含 metric 定义、filters、time range、queryId；
- `pnpm test && pnpm typecheck && pnpm lint` 全绿；`core/` 不出现 chatbi 业务词（指标/GMV/口径等）。

**禁止项**：节点内直连 DuckDB 或 import `mcp/dw`（必须经装配层注入 toolset，R-LAY-06 口径）、提前做 SELF_CORRECT / 口径裁决 / 澄清交互（M5）、裸 SQL 入口。

## M4-6 50 题回归 + 门禁报告

**目标**：`evals/chatbi/questions.json` 50 题（正常 / 歧义 / 越权 / 空结果），`pnpm eval:chatbi` 首跑输出分类通过率；答案数字由独立复算函数（不复用编译器）校验；产出 `docs/M4-gate-report.md`（含三栏交付说明、M4 六项门禁逐条证据、遗留清单）。

**涉及目录**：`evals/chatbi/**`（questions.json / runner.ts / recompute.ts）、`docs/M4-gate-report.md`、`README.md`（进度行）、`CODING-DISCIPLINE.md` 仅在用户批准后更新勾选。

**验收命令 / 判据**：
- `pnpm eval:chatbi --dry-run` 50 题跑完并输出 `answer / clarify / deny` 分类通过率与失败明细；
- 数值题与 `recompute.ts` 的独立 SQL 结果一致（相对误差 0）；
- 门禁六项逐条有命令 + 关键输出 / 文件行号（R-FLOW-06），报告含「已改 / 发现未改 / 砍过什么」三栏（R-FLOW-07 / R-SIM-09）。

**禁止项**：改题集迁就实现（R-TST-04）、手填数字（R-TST-05）、把模拟数据描述为真实销售（R-DAT-02）。

---

**执行顺序**：M4-1 → M4-2 → M4-3 → M4-4 → M4-5 → M4-6（后包依赖前包契约；每包验收通过才开下一包，R-FLOW-01）。
**成本预估**：dry-run 全程零成本；50 题真实模型跑批预计 ¥0.1–1（flash 档），执行前报数。

## 执行结果（2026-11-19）

> **M4 已通过门禁（2026-11-19 用户会话内确认签字）**。50 题首跑采用 dry-run；验收人决定暂不跑真实模型跑批，`--real` 入口保留。

| 包 | 状态 | 证据 |
|---|---|---|
| M4-1 core 接口修正 | 完成 | core 注入 layout/预算 + provider 搬入 `core/llm-provider.ts`；`pnpm typecheck/test/lint` 全绿（153 tests），`pnpm dev --dry-run` 仍 DONE |
| M4-2 DuckDB 星型模型 + 指标字典 | 完成 | `pnpm dw:build` 六表 `{fact_sales:40936, fact_reviews:40936}`；`tests/dw-schema.test.ts` 5 用例（两次建库 checksum 相同） |
| M4-3 语义层编译器 | 完成 | `tests/semantic-compiler.test.ts` 6 用例（join/聚合/时间三类 + 治理）+ `tests/semantic-execute.test.ts` 4 用例 known-answer |
| M4-4 mcp-dw server | 完成 | `tests/dw-mcp.test.ts` 5 用例（三工具、只读、越权结构化错误） |
| M4-5 chatbi 流水线 + CLI | 完成 | `tests/chatbi.test.ts` 5 用例（正常/歧义/越权/裸 SQL 拒绝/量纲降级）；CLI 三场景 DONE/CLARIFYING/DENIED |
| M4-6 50 题回归 + 门禁报告 | 完成（dry-run 首跑） | `pnpm eval:chatbi --dry-run` **50/50**，报告 `evals/results/chatbi-dry-run.md`；门禁证据见 `docs/M4-gate-report.md` |

**与计划的偏差**：
- 50 题首跑使用 dry-run（确定性规则 provider）；真实模型跑批入口 `--real` 已接好，待验收人决定是否追加一轮（预估 ¥0.1–1）。
- `evals/chatbi` 任务目录改用 ASCII 运行戳命名：Node 24.13 在 Windows 上对含中文路径执行 `fs.rmSync(recursive)` 会原生崩溃（退出码 0xC0000409），避开即可，不影响业务代码。

