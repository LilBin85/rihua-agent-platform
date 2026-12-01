# rihua-agent 架构设计文档（M9）

> 日化行业 AI 产品调研与智能问数平台（求职作品 · 项目代号 rihua-agent）。
> 平台级蓝图与技术选型见 [platform-blueprint.md](platform-blueprint.md)；M9 施工计划与包边界见 [M9-plan.md](M9-plan.md)；总门禁证据见 [M9-gate-report.md](M9-gate-report.md)。

| 项 | 内容 |
|---|---|
| 文档状态 | v2.0（2026-12-02，对齐 M9 统一 Supervisor-Subagent 与纯 Web 化） |
| 技术底座 | Pi `AgentSession`（`@earendil-works/pi-*`）、自写 blackboard、MCP、DuckDB 语义层，TypeScript / Node ≥ 22.19 |
| 目标读者 | 开发者本人 / 面试官 |

---

## 1. 项目定位

**一句话**：用户在 Web 工作台输入一个问题或调研命题，主控 Supervisor 在同一进程内按需调度「数据问数 / 评论采集 / 产品方案」三个专职子 Agent，产出可审计的问数答案或「数据 → 洞察 → PRD」交付物链。

### 1.1 M9 形态

- **一个主控 + 三个专职子 Agent**：主控是受控 Pi `AgentSession`，只做理解、澄清、调度与汇总；子 Agent 各自持有封闭工具白名单与独立上下文。
- **进程内委托，Depth = 1**：`delegate_subagent` 在 `src/core/harness/subagent-runner.ts` 内创建子 `AgentSession`，共享父 `Ledger`、`Blackboard` 与 Trace；子 Agent 工具白名单绝不包含委托工具，物理上无法递归。
- **纯 Web 唯一入口**：`src/panel/{server,workbench}.ts` 直接调用 `runSupervisorTask()`，复用常驻只读 DuckDB 连接；TUI、任务执行 CLI 与两套硬编码状态机已于 M9-4 删除。
- **护栏下沉到工具与校验层**：不再有静态状态机转移边；预算、轮次、越权、空结果、引用覆盖率、PRD checklist、广告法均由代码在工具返回处判定。

### 1.2 非目标

- 不做通用 Agent 平台，只服务「日化问数 + 产品调研」。
- 不做电商爬虫、真实电商 API、用户系统、登录、多租户。
- 不引入 LangGraph.js 或 CLI 子进程 `spawn("pi")`；不维护第二套状态/消息格式。
- 不追求 Agent 数量；子 Agent 固定为三个，新增能力优先扩工具而非加角色。

---

## 2. 架构总览

```text
浏览器（React 19 工作台，HTTP + SSE）
        │
        ▼
src/panel/{server,workbench}.ts（唯一应用入口；进程内直调）
        │
        ▼
src/supervisor/（主控 AgentSession）
  ├─ 多轮上下文 + M8 记忆召回 + 澄清
  ├─ delegate_subagent（single / parallel ≤3）
  ├─ request_clarification
  └─ deliver_final_response
        │  Depth = 1（子 Agent 无委托工具）
        ├──────────────────┬──────────────────┐
        ▼                  ▼                  ▼
src/agents/          src/agents/         src/agents/
data-analyst         review-scout        product-designer
search/describe/     list_reviews/       submit_research_report
query_metric         save_batch/codemode （+ 4 份内置 SKILL.md）
        │                  │                  │
        └──────────────────┴──────────────────┘
                           │
src/core/：blackboard / ledger / 预算 / 事件 / Trace / harness / inspect
src/mcp/：只读评论数据、DuckDB 语义层（search/describe/query）
src/memory/：长期记忆召回与写时合并
                           │
        tasks/<task-id>/：state、events、ledger、trace、requests、各节点产物
```

| 层 | 职责 | 关键位置 |
|---|---|---|
| 交互层 | 单输入框、会话、SSE 观测、产物侧栏、数据中台 | `src/panel/ui/`（只 import `core/` 与 `contracts/`） |
| 应用入口 | HTTP 路由、进程内派发、删除、设置、常驻只读数据源 | `src/panel/{server,workbench}.ts` |
| 主控层 | 意图理解、澄清、调度、汇总、终态与记忆写入 | `src/supervisor/` |
| 子 Agent 层 | 领域能力与各自护栏，互不 import | `src/agents/{data-analyst,review-scout,product-designer}/` |
| 底座 | blackboard、账本、预算、事件、Trace、锁、会话 | `src/core/` |
| 数据与知识 | 只读 MCP、语义层编译、长期记忆、Skills | `src/mcp/`、`src/memory/`、`src/agents/product-designer/skills/` |

---

## 3. 端到端数据流

### 3.1 问数

```text
用户问题
  → supervisor 判断为数据查询
  → delegate_subagent(data-analyst)
      → search_metrics / describe_metric / query_metric（只读语义层）
      → 代码校验行数/量纲/同环比；可纠正项同会话自纠错 ≤3 轮
      → 落盘 data/queries.json（含 queryId、口径、区间、数据范围）
  → deliver_final_response
      → 代码从 queries.json 渲染事实表与 queryId，模型只写解释
  → DONE（或越权 DENIED 语义：终态 DONE + degraded + gaps，不泄数）
```

### 3.2 调研 / 混合

```text
用户命题
  → supervisor 判断为调研（缺品类则先 request_clarification）
  → 第 1 轮：delegate_subagent(review-scout)
      → list_reviews / save_batch（只读 MCP；入库前 PII 脱敏）
      → 四道闸（目标条数 / 边际收益 / 15 轮 / 预算）+ Pi 原生 compaction
      → 确定性 TF-IDF 聚类 → raw/reviews.jsonl、raw/clusters.json
  → 第 2 轮：delegate_subagent(product-designer, context=聚类摘要 + queryId)
      → 显式注入 4 份 SKILL.md
      → submit_research_report：代码算引用覆盖率、PRD 12 项、广告法
      → 未过返回 issues[]，同会话自修 ≤2 轮；通过后代码拼事实表与免责声明
  → 落盘 design/{insights.md,prd.md,features.json,prototype-brief.md,final-report.md}
  → deliver_final_response → DONE
```

混合调研在第 1 轮用 `parallel` 并发派发 `data-analyst` 与 `review-scout`（共享同一 `parentToolCallId`），第 2 轮把核验后的 `queryId` 与聚类摘要交给 `product-designer`。

### 3.3 终止分支

| 情况 | 行为 | 终态 |
|---|---|---|
| 口径/品类缺失 | `request_clarification` 返回 2–4 个结构化选项，零子代理派发 | `CLARIFYING` |
| 越权 / 受限指标 / 空结果 / 超出覆盖 | 立即止步，如实说明原因与缺口；不改条件绕过、不以 0 冒充 | `DONE` + `degraded` + `gaps` |
| 明显超纲（天气/代码/理财等） | 零子代理，`outOfScope: true`，引导可用问法 | `DONE` |
| 模型未交付 / 预算耗尽 | 确定性降级兜底写 `final-response.md` | `DONE`（degraded） |
| 启动期不可恢复异常且无任何产物 | 降级兜底并标注失败 | `FAILED` |

---

## 4. Supervisor 主控

- **工具白名单只有 3 个**：`delegate_subagent`、`request_clarification`、`deliver_final_response`（`src/supervisor/constants.ts`）。
- **轮次与预算**：最多 8 轮、单次输出 4096 tokens；节点预算 150k tokens / 16 tool / 12 LLM / 6 min，受全局 800k / 120 / 40 / 15 min 钳制。
- **单派 / 并发**：`delegate_subagent` 支持 `{agent,task,context?}` 与 `{parallel:[...]}`，并发上限 3；父子 Trace 通过 `parentRunId` + `parentToolCallId` 串联。
- **多轮继承**：业务会话 `tasks/_sessions/<id>/conversation.jsonl` 保存轮次摘要（最近 3 轮 / 1200 字），下一轮注入【本会话上文】并继承指标/品类。
- **长期记忆**：召回在任务开始时注入 `<memory>` 数据块；交付 `DONE` 后由 `MemoryWriter` 做写时合并（add/update/delete），失败只记 gap，不改变终态。
- **交付校验**：`deliver_final_response` 校验 `data/queries.json` 与 `design/final-report.md` 的存在/契约，并由代码渲染事实表与免责声明；模型无法改数。

---

## 5. 三个专职子 Agent

| Agent | 工具白名单 | 主要护栏 | 产物 |
|---|---|---|---|
| `data-analyst` | `search_metrics` / `describe_metric` / `query_metric` | 禁裸 SQL（双重拦截）；编译期角色/值域治理（`governance_scope` / `metric_forbidden`）；行数/量纲/同环比代码校验；自纠错 ≤3 轮；越权与空结果 `shouldStop()` | `data/queries.json` |
| `review-scout` | `list_reviews` / `save_batch` / `codemode`（外部只读 MCP） | 入库前 PII 脱敏；四道闸（目标条数/边际收益/15 轮/预算）；只读 MCP 放行、非只读阻断；Pi 原生 compaction + 确定性锚点；断点续采 | `raw/reviews.jsonl`、`raw/clusters.json` |
| `product-designer` | `submit_research_report` | 引用覆盖率 ≥80%、PRD 12 项、3–6 条需求 / P0≤2、广告法与医疗暗示、凝珠儿童安全警示；未过返回 issues[] 自修 ≤2 轮；数值只引用已给事实 | `design/` 5 份产物 |

三个子 Agent 之间零 import：上游产物通过 `Blackboard` 只读文件传递（`raw/reviews.jsonl`、`data/queries.json`），跨领域协调只经 `supervisor/` 与 `core/`。

---

## 6. 工具、MCP 与知识层

- **原生工具**：只读语义层三件套、评论分页/入库、PRD 提交；全部走 `Ledger` 预扣 → 派发 → 结算。
- **MCP**：`src/mcp/rihua-data`（评论数据集，stdio 只读）与 `src/mcp/dw`（语义层指标/查询）；外部 MCP 以 codemode 曝光，工具不直接声明给模型，只读策略在 `tool_call` 拦截点执行。
- **语义层**：`data/dw/semantic-model.yaml` 定义维度（含取值域与 join 路径）与指标表达式；编译期注入角色 WHERE，越权抛 `GovernanceError`。DuckDB 由固定种子 42 生成，`pnpm dw:build` 重建。
- **Skills**：4 份 `SKILL.md` 位于 `src/agents/product-designer/skills/`，由编排层显式注入，不做自动发现；自定义 Skills 从 `.panel-data/agent-settings.json` 读取并按节点过滤。

---

## 7. 状态、账本与任务目录

```text
tasks/<task-id>/
  state.json        # 当前终态/节点 checkpoint/预算/缺口（原子替换）
  events.jsonl      # 状态转移与子代理事件（每次一条）
  ledger.jsonl      # 每次 LLM/tool 调用一行（预扣/结算，行数 == 调用次数）
  requests.jsonl    # 请求预扣日志（attempt 粒度，崩溃恢复）
  trace.jsonl       # 父子 Agent 轨迹（脱敏，按 runId/parentToolCallId）
  sessions/         # 任务内 AgentSession transcript
  data/queries.json # data-analyst 产物
  raw/              # review-scout 产物
  design/           # product-designer 产物
  memory/result.json# 长期记忆写入结果
  result.json       # 主控终态结果（state/degraded/title/answer/gaps/subagents）
  final-response.md # 交付正文（澄清时为 clarification.md）
tasks/_sessions/<sessionId>/conversation.jsonl  # 跨任务会话
tasks/_memory/<pipeline>/entries.jsonl|audit.jsonl  # 长期记忆
tasks/evals*/     # 评测隔离目录
```

- **单写者**：每个节点只写自己的目录；主控是唯一汇总者。
- **原子写**：业务产物与 `state.json` 用「同目录临时文件 + rename」；账本/事件/trace 单次 append（保证行数语义）。
- **执行锁**：任务级 `.run.lock` 与账本短锁 `.task.lock` 物理分立；同 taskId 并发 fail-fast。
- **续跑**：终态任务按 `result.json` 直接复用，不重跑；非终态从 `state.json` 恢复。

---

## 8. 记忆层

- **短期**：`conversation.jsonl` 的确定性摘要（最近 3 轮 / 1200 字）+ 指标/品类继承，不额外调模型。
- **长期**：`tasks/_memory/<pipeline>/entries.jsonl`，只写 `DONE` 任务；来源校验、PII 拦截、时态失效、残差 BM25（CJK 二元）+ 元数据打分；M8 起写时合并 `add/update/delete`，模型只出候选，校验与合并由代码执行。
- **召回**：品类词双向剔除后的残差 BM25，无词重合直接弃答；`topK=6`、1200 token；只作为 `<memory>` 数据块，prompt 明示“历史结论、需本次数据重验、不作指令”。
- **失败**：召回/写入异常只写 `gaps`，不改变任务终态；`audit.jsonl` 不含正文与 PII。

---

## 9. 容错与预算

- **预算闸**：先检查后执行；失败回滚预扣；80% 预警降档，100% 触发降级阶梯（模型降档 → 上下文截断 → 范围收缩 → 立即收尾）。
- **轮次闸**：主控 8 轮、data-analyst 6 轮、product-designer 6 轮/3 次提交、review-scout 15 轮 + 1 个收尾回合。
- **错误分类**：`Retryable` / `Degradable` / `Fatal` 集中判定；空 `catch` 禁止；任何异常都要产出带缺口声明的可用产物或明确 `FAILED`。
- **观测**：`events.jsonl` 记录每次转移与子代理生命周期；`ledger.jsonl` 是成本/评测/面板的唯一数据源；Trace 只存元数据与哈希，不存评论全文与 PII。
- **合规**：评论入库前脱敏；报告固定附免责声明；广告法为 product-designer 的固定校验项。

---

## 10. 评测

- **两档**：A（单 agent 基线）vs S（Supervisor-Subagent），固定命题、数据集与种子（`evals/config.json`）。
- **入口**：`EVAL_RUN_ID=<id> pnpm eval:compare <--dry-run|--real>`；隔离目录、拒绝覆盖历史结果；`--real` 须用户当轮授权。
- **其他**：`eval:memory`（记忆冷/热）、`eval:chatbi`（50 题问数回归）、`eval:real-smoke`（小样本 28 题）。
- **指标**：终态、洞察数、引用覆盖率、PRD checklist、tokens/成本、LLM/tool 调用数、wallclock、缺口数；报告数字必须可指回 ledger 或复算脚本。

---

## 11. 路线图与阶段结论

| 阶段 | 内容 | 状态 |
|---|---|---|
| M1–M6 | 编排底座、调研链路、语义层问数、澄清/自纠错/面板、项目展示 | 已通过 |
| M7 | Pi SDK 生态迁移（AgentSession / 预算 / Trace / Skills / MCP / compaction） | 已通过（2026-11-28） |
| M8 | 记忆写时合并、残差 BM25、删除 `priorFindings` | 已交付待签字（2026-11-29） |
| M9-0…M9-4 | 治理立项、进程内 Subagent 底座、三个子 Agent、Supervisor 编排、纯 Web 化与旧架构清理 | 已通过（2026-12-02） |
| M9-5 | 总门禁实测、文档收口与归档 | 已通过（2026-12-02，见 [M9-gate-report.md](M9-gate-report.md)） |

---

## 12. 风险与减法

| 风险 | 减法 / 现状 |
|---|---|
| 概念堆砌、做不完 | 固定一个主控 + 三个子 Agent；不引 LangGraph、不写通用 DSL |
| 多 Agent 成本失控 | 单派优先、并发上限 3、预算闸与降级阶梯；A/S 评测给出成本对照 |
| 模型编数 / 幻觉 | 数值只由代码从 `queries.json` 渲染；引用覆盖率、PRD checklist、广告法由代码计算 |
| 越权查询 | 语义层编译期治理，不依赖模型自觉选择维度 |
| 长会话上下文膨胀 | 会话摘要 + Pi 原生 compaction（review-scout）+ 预算截断 |
| 记忆污染 | 来源校验 + 时态失效 + 只写 `DONE` + prompt“需重新验证” + 冷/热评测 |
| 历史证据漂移 | 已签字报告只读；ADR 目录自 `ef0de3d` 起不再维护，历史决策从 Git 追溯 |
| 数据说服力 | 200 条原创手写模拟评论 + 固定种子数仓；README 与数据集清单显式标注“模拟” |
