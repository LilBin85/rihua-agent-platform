# M9 架构演进与施工计划：统一 Supervisor-Subagent 多智能体平台（纯 Web 化）

> **状态**：**M9-0…M9-5 已全部通过（2026-12-02，用户授权自主验收），M9 阶段关闭**。总门禁证据见 [M9-gate-report.md](M9-gate-report.md)。依据用户 2026-12-01 决定（不新建 `docs/adr/`，决策理由由本文档、后续交付记录与 Git Commit 承担，见 commit `ef0de3d`）。

---

## 1. 背景与重构动因

M1–M7（基于双流水线 `rihua` / `chatbi`）与 M8（记忆写时合并与残差召回）已将 `@earendil-works/pi-*@1.5.2` SDK、DuckDB 语义层编译器、预扣式人民币账本与 React 19 工作台打磨成熟，但顶层采用「`src/ask.ts` 关键词/单次分类二元路由 + 两套硬编码状态机（`src/pipelines/rihua/state-machine.ts`、`src/pipelines/chatbi/state-machine.ts`）」逐渐暴露出三大瓶颈：

1. **能力复用僵硬**：调研流水线若需引用数据中台指标，只能在 `src/pipelines/rihua/market.ts` 中硬编码循环查询 4 个固定标量指标，无法随命题动态按区域、渠道、时间粒度下钻；每接入一类新数据源或业务能力都需另起状态机。
2. **多节点串联成本高且脆弱**：[M7 真实模型跑批报告](M7-real-model-eval-report.md) 实测表明，单 `AgentSession` 自主调工具的 A 档产出 6 条洞察、100% 引用覆盖率与 12/12 checklist 仅需 **¥0.0539 / 180s**；而 5 节点硬编码串联的 C 档成本高达 **¥0.1756 / 1046s**（约 3.3 倍），且长 JSON 节点间逐跳传递易因单步格式抖动引发级联降级。
3. **混合意图被二元割裂**：面对“查出华南差评率飙升原因并结合评论输出改进 PRD”这类复合问题，二元路由只能非此即彼，无法协同调度数据中台与评论采集。

---

## 2. 核心架构选型与决策理由

### 2.1 不引入 `LangGraph.js`，也不采用 CLI 子进程 `spawn("pi")`
- **拒绝 `LangGraph.js`**：M7 已在 `src/core/harness/` 全面落地 Pi `AgentSession`、`SessionManager`、`VirtualModel`、请求预扣包装器（`request-budget.ts`）与受控轨迹（`trace-recorder.ts`）。引入 `LangGraph.js` 会带来第二套状态/消息格式与 Checkpointer，与现有底座重复且冲突；而 Supervisor-Subagent 本质是星型动态工具委托，不需要静态有向图 DSL。
- **借鉴 Pi 多 Agent 插件设计并在进程内实现**：吸收 Pi `subagent` 扩展「Subagent-as-Tool + 上下文隔离 + 声明式角色」设计，但将底层执行从 `child_process.spawn("pi")` 替换为**进程内 `createAgentSession`**——消除 Windows 下每次 `spawn` 的冷启动延迟，并让父子会话共享同一个内存态 `Ledger` 预扣锁、同一 `Blackboard` 实例与常驻只读 `DwDataSource`。

### 2.2 彻底纯 Web 化，下线 TUI 与冗余 CLI
- 本项目在 [平台蓝图](platform-blueprint.md) 中已明确以本地 Web 工作台为唯一产品形态。`src/tui.ts`（终端交互）、`src/index.ts`（CLI 分发外壳）、`src/usage.ts`（命令行用量统计）、`src/ask.ts`（硬编码路由）与 `memory:list` 均无独立不可替代价值；Web 工作台原本点击发送还要通过 `child_process.spawn` 拉起 `src/index.ts`（Windows 下存在 2–4s 冷启动延迟）。
- **M9 决定**：彻底砍掉 TUI 与全部任务执行/统计 CLI，改为由 `src/panel/server.ts` / `src/panel/workbench.ts` 进程内异步直调 `runSupervisorTask()`，常驻复用 DuckDB 只读连接；仅保留 `pnpm panel`、`pnpm panel:build`、`pnpm dw:build`、MCP 服务脚本（`mcp:dw`、`mcp:rihua-data`）、质量门禁（`typecheck`、`lint`、`test`）与评测脚本（`eval:*`）。

---

## 3. 目标拓扑与护栏下沉设计

```text
用户输入（Web 工作台单输入框 / 多轮会话）
  │
  ▼
src/supervisor/ （主控 Supervisor AgentSession）
  ├─ 职责：多轮上下文理解（sessionContext + M8 残差 BM25 记忆召回）· 歧义反问 · 任务拆解与并行/单派调度 · 汇总交付
  ├─ 工具：delegate_subagent（single / parallel ≤3） | request_clarification | deliver_final_response
  │
  ▼  [src/core/harness/subagent-runner.ts：进程内 createAgentSession，Depth=1 防递归，共享 Ledger 与 parentToolCallId Trace]
  │
  ├──► src/agents/data-analyst/    （数据问数子 Agent）
  │      工具：search_metrics / describe_metric / query_metric（直连语义层）
  │      护栏：禁裸 SQL + 编译期角色/值域治理 + validateQueryResult 行数/量纲/同环比代码校验 + 结果落盘 data/queries.json
  │
  ├──► src/agents/review-scout/    （评论与情报采集子 Agent）
  │      工具：list_reviews / save_batch / codemode（外部只读 MCP）
  │      护栏：入库前 PII 脱敏 + 15 轮/边际收益四道闸 + Pi 原生 compaction + 结束时自动 TF-IDF 聚类并返回紧凑摘要
  │
  └──► src/agents/product-designer/ （洞察与 PRD 撰写子 Agent）
         资产：显式注入 4 份内置 SKILL.md + 自定义 Skills
         工具：submit_research_report（内聚 sourceId 引用覆盖率代码计算 + PRD 12 项规则 + 《广告法》扫描；未过返回 issues[] 同会话自修 ≤2 次；通过后代码拼入数据中台事实表与合规免责声明）
```

### 关键工程约束
1. **`Depth = 1` 硬隔离**：仅 `supervisor` 持有 `delegate_subagent`，子 Agent 工具白名单绝不包含委托工具，防止递归套娃。
2. **用 `single + parallel` 替代静态 `chain` DSL**：`supervisor` 本身是受控多轮 `AgentSession`，第 1 轮并发采集数据与评论后，可根据真实返回值决定第 2 轮把核验后的 `queryId`/`sourceId` 交给 `product-designer`，或遇到权限拒绝/无数据时立刻停步反问。
3. **无损保留全部确定性护栏**：原本挂在状态机转移边上的 `SELF_CORRECT` 与 `REWORK` 全部下沉到工具返回与校验层；报告及问数答案中的数值全部由代码从语义层查询产物（`data/queries.json`）直接渲染，模型只解释数字、不改数字。

---

## 4. 渐进执行包路线图（M9-0 ~ M9-5）

严格遵守 [CODING-DISCIPLINE.md](../CODING-DISCIPLINE.md) 「一包一交付一验收、白名单隔离、每包全绿」协议：

| 包号 | 状态 | 目标 | 涉及白名单目录 / 文件 | 核心验收判据 | 禁止项 |
|---|---|---|---|---|---|
| **M9-0** | 已签字通过 | 治理立项与编码纪律 v4.0 修订 | `docs/M9-plan.md`、`CODING-DISCIPLINE.md`、`AGENTS.md`、`docs/discipline/{panel,evaluation,memory}.md`、`docs/platform-blueprint.md` | 纪律 ≤ 400 行、本包相对链接 `missing=0`、`pnpm typecheck/lint/test` 全绿 | 不动 `src/`、`evals/`、`tests/`、`package.json`；不建 `docs/adr/` |
| **M9-1** | 已签字通过 | `core/harness` 进程内 Subagent 委托底座与父子 Trace | `src/core/types.ts`、`src/core/harness/{trace-recorder,subagent-runner}.ts`、`tests/harness/{subagent-runner,trace-recorder}.test.ts` | 单派/并发限流、Depth=1、共享 `Ledger` 并发预扣、父子 Trace 单测全绿；`core/` 业务词 = 0 | 不出现业务词；不动现有流水线与面板 |
| **M9-2** | 已签字通过 | 落地三个专职子 Agent 与共享 `src/memory/` | `src/agents/**`、`src/memory/**`、`src/contracts/agent-settings.ts`、`src/pipelines/rihua/**`（过渡 re-export）、`tests/agents/**`、`tests/memory-*.test.ts`、`tests/settings-contract.test.ts` | 三个子 Agent 护栏单测全绿；`src/agents/*` 跨子 Agent import = 0；全仓回归全绿 | 不改 `src/core/`、`src/panel/`、`evals/` |
| **M9-3** | 已签字通过 | 实现 `src/supervisor/` 主控编排与全场景确定性 Dry-Run | `src/supervisor/**`、`tests/supervisor/**` | 单测覆盖纯问数、多口径澄清、越权拒绝、空结果、纯调研、数据+评论混合调研、超纲引导、多轮记忆读写闭环 | 暂不删旧流水线，不改 `evals/` golden 集 |
| **M9-4** | 已签字通过 | Web 工作台进程内直连、评测切流与 CLI/TUI/双状态机清理 | `package.json`、`src/panel/**`、`src/core/**`（清退旧路由/节点）、`src/supervisor/dry-run.ts`（事前扩包）、`evals/**`、删除 `src/{tui,index,usage,ask}.ts`、`src/pipelines/**`（含 `memory/cli.ts`）、`evals/runners/tier-c.ts`、更新 `tests/**` | `typecheck`/`lint`/`panel:build`/`test` 全绿；隔离 `eval:chatbi`/`compare`/`memory`/`real-smoke --dry-run` 全绿；`src/panel/ui` 白名单 0 违规 | 不改 `evals/golden/*`、`evals/chatbi/questions.json` 与历史归档评测报告 |
| **M9-5** | 已签字通过 | M9 总门禁全量实测、文档同步与收口归档 | `docs/M9-gate-report.md`、`docs/demo.md`、`docs/rihua-agent-architecture.md`、`CODING-DISCIPLINE.md`、`AGENTS.md`、`README.md` | 静态检查、全量测试、红线扫描、面板 HTTP/SSE 冒烟、文档链接全绿 | 不改业务与核心代码 |

---

## 5. 收口结论（2026-12-02）

- 全量门禁：`pnpm typecheck` / `pnpm lint` / `pnpm panel:build` / `pnpm test`（51 文件 419 用例）全绿；三条红线与 R-ENV-06 静态扫描零违规。
- 零成本评测：A/S 两档、记忆冷/热、ChatBI 50 题、28 题小样本 smoke 全部通过；真实模型调用未在本阶段执行。
- 面板真机冒烟：`POST /api/dispatch` 进程内直调 Supervisor 到 `DONE`，SSE 推送快照与父子 Trace，任务/会话删除可用；`scripts/demo.ps1` 五个 dry-run 场景全部到预期终态。
- 文档：`README`、`docs/demo.md`、`docs/rihua-agent-architecture.md` 已切换到纯 Web / Supervisor-Subagent 现状；纪律升至 v4.1；现行入口文档相对链接 0 缺失，历史归档中的 ADR/旧代码引用只读保留并在门禁报告登记。
- 逐条证据、偏差与「发现未改」清单见 [M9-gate-report.md](M9-gate-report.md)。
