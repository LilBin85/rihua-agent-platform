# rihua-agent-platform

基于 [pi](https://pi.dev) 的企业智能体平台：一个自写编排底座（状态机 + blackboard + 成本账本），两条业务流水线（产品调研 / 智能问数）。

| 文档 | 内容 |
|---|---|
| [platform-blueprint.md](platform-blueprint.md) | 平台级设计与技术选型 |
| [rihua-agent-architecture.md](rihua-agent-architecture.md) | 应用一（调研流水线）详细设计 |
| [CODING-DISCIPLINE.md](CODING-DISCIPLINE.md) | 编码纪律，开发期唯一权威（含第 14 章口径裁决表） |

## 环境

- Node ≥ 22.19（`package.json` 的 `engines` 已声明）
- pnpm（锁精确版本，单一 lockfile）

## 命令

| 用途 | 命令 |
|---|---|
| 安装依赖 | `pnpm install` |
| 类型检查 | `pnpm typecheck` |
| 单元测试 | `pnpm test` |
| 单文件测试 | `pnpm test tests/<file>.test.ts` |
| Lint | `pnpm lint` |
| 统一入口（M5.5，自动识别调研/问数） | `pnpm ask --input "<问题或命题>"` |
| 同一会话追问（M5.5） | `pnpm ask --input "那华南呢" --session <id>`（带上最近 3 轮上文） |
| 跑一轮调研（真实模型） | `pnpm dev --topic "<命题>"` |
| 跑一轮调研（零成本自检） | `pnpm dev --dry-run --topic "<命题>"` |
| 启动 mcp-rihua-data（stdio） | `pnpm mcp:rihua-data` |
| 查看长期记忆（M2.5 起） | `pnpm memory:list [--store <dir>] [--all]` |
| 构建问数数仓（M4） | `pnpm dw:build` |
| 问数（M4，真实模型） | `pnpm chatbi --ask "<问题>"` |
| 问数（M4，零成本自检） | `pnpm chatbi --ask "<问题>" --dry-run` |
| 启动 mcp-dw（语义层，M4） | `pnpm mcp:dw` |
| 问数 50 题回归（M4） | `pnpm eval:chatbi --dry-run` |
| 构建观测面板前端（M5） | `pnpm panel:build` |
| 启动智能工作台（M5; M5.5 起单输入框自动识别） | `pnpm panel` → http://127.0.0.1:4321（数据问答 / 产品调研 / 数据中台 / 运行观测，可直接在页面上发起任务与追问） |
| 对话级用量统计（单次问答 / 单段对话 / 全局 Top N） | `pnpm usage --task <taskId>`；`pnpm usage --session <sessionId>`；`pnpm usage`（口径见下方「成本口径」） |

> M5.5 已通过（2026-11-20 签字）：调研报告带「数据中台事实」段（语义层认证口径 + queryId）；统一入口先识别意图再分发，
> 路由决策落 `route/decision.json` 与 `route.decided` 事件；同一 `--session` 的追问会继承上一轮口径。
> 证据与取舍见 [docs/M5.5-gate-report.md](docs/M5.5-gate-report.md)、[ADR 0004](docs/adr/0004-unified-intent-routing.md) /
> [0005](docs/adr/0005-session-short-term-memory.md) / [0006](docs/adr/0006-research-uses-data-platform.md)。
>
> M5.5 增补（2026-11-20）：账本增记输入/输出 token 与缓存命中率，新增 `pnpm usage` 三视图；面板支持多轮对话
> 滚动回看与整段删除、默认真实模式；路由在真实模式下带最近 3 轮上文判断追问（归因提问进调研），
> 调研追问跨轮继承已确定品类。详见 [docs/M5.5-gate-report.md](docs/M5.5-gate-report.md) §7。

跑真实调研前需在本地 `.env` 配置 `ZHIPU_API_KEY` 与 `ZHIPU_BASE_URL`（键名见 `.env.example`，取值不入库）；未配置时 CLI 会直接报缺少哪个变量。`--dry-run` 用确定性 provider，不联网、不消耗 token。

## 目录结构

```
src/
  index.ts                  # 唯一应用入口（CLI 装配：rihua + chatbi）
  usage.ts                  # M5.5 增补：对话级用量统计（只读聚合 ledger，按任务/会话/全局）
  core/                     # 编排底座（状态机底座/blackboard/ledger/预算/provider/澄清契约/观测读模型）
  pipelines/rihua/          # 应用一：调研流水线（节点 / skills / 记忆 / 命题澄清）
  pipelines/chatbi/         # 应用二（M4）：问数流水线（理解 / 口径裁决 / 查询 agent / 自纠错 / 作答）
  panel/                    # M5：观测面板（node:http 只读接口 + SSE；ui/ 为 React 19 + Vite）
  mcp/rihua-data/           # MCP server：评论 / 竞品 / 销量（只读）
  mcp/dw/                   # MCP server：语义层 + 指标字典 + 受控查询（M4）
data/                       # 数据集（模拟数据，见下方声明）
  dw/                       # 指标字典 YAML + 构建后的 DuckDB（*.duckdb 不入库，pnpm dw:build）
tasks/                      # 运行期产物（gitignore）
  _memory/<pipeline>/       # 长期记忆 entries/audit（M2.5，运行期，不进库）
tests/                      # 单元测试与测试辅助
evals/chatbi/               # 问数 50 题回归集与 runner（M4）
```

## 当前进度

**M1 已通过**（2026-11-18，8 条验收标准证据见 [docs/M1-gate-report.md](docs/M1-gate-report.md)）：

- **M1-A** 工程骨架与门禁基线：四条命令全绿、单一 lockfile
- **M1-B** blackboard + 状态机 + ledger：幂等复用、断点续跑、预扣回滚
- **M1-C** 数据集 + `mcp-rihua-data`：三工具只读可用、返回带 `sourceId`
- **M1-D** Scout agent loop：真模型两闸（15 轮上限 / 边际收益归零）+ 断点续采

**M2 已通过**（2026-11-18 签字，9 个包；逐项证据见 [docs/M2-gate-report.md](docs/M2-gate-report.md)）：

- **M2-1** 通用 LLM 节点骨架 + Plan 真 LLM 化：`llm-node.ts`（单次调用 → Zod 校验 → 带错纠错重试 → 换强档 → 预扣/提交记账 → `NodeOutput` 信封），Plan 删除占位实现
- **M2-2** Analyst 节点：自实现汉字二元组 TF-IDF + 确定性 KMeans → `analysis/clusters.json`；聚类摘要交强模型做归因 → `analysis/insights.md`，每条洞察的 `sourceId` 由代码校验可溯源；状态机接第三站 `ANALYZING`
- **M2-3** 4 个 skills + 显式注入：`skills/` 四份（品类知识 / 评论分析方法 / PRD 规范 / 广告法合规）+ `skills.ts` 注入表（节点 → skills）；装配期解析，漏配抛 `SkillInjectionError` 而非裸跑
- **M2-4** Designer 节点：insights.md + 写作规范 → `design/prd.md`、`features.json`（与 prd 同源渲染，含 insightIds 追溯）、`prototype-brief.md`；`nodeOutputFile()` 统一轮次命名（r2 起 `prd-r2.md`），状态机接 `DESIGNING`
- **M2-5** Critic 节点 + 引用覆盖率：`citations.ts` 由代码算覆盖率（features.insightIds → insights 引用 → reviews.sourceId），低于 80% 的表述标「未经数据验证」；verdict 三条件（评分<3.5 / 覆盖率<80% / 存在 P0）由代码判定，产出 `review/review-r{n}.md`
- **M2-6** 返工循环 + FINALIZING：REWORK ≤ 2 轮（第 n 轮落 `prd-r{n}.md` / `review-r{n}.md`），第 3 轮仍不过则 `degraded` + 评审附录；`finalize.ts` 代码节点汇编 `final-report.md`；wallclock 超限从 FAILED 改为 FINALIZING 兜底
- **M2-7** 预算四步降级阶梯：`budget-guard.ts`（降档 / 截断 / 收缩 / 收尾四函数 + 80% 预警 100% 触发）、plan.json 预算覆盖与全局钳制、PLANNING 档回填；降级落 degraded + gaps + `budget.warning` 事件，不再直接 FAILED
- **M2-8** 故障注入三项：断网按 2s/4s/8s 退避重试 ≤3 次后降级（账本行数仍 == 调用次数）、空数据源不调模型出缺口产物、工具超时 10s 重试 1 次后标记数据源不可用；等待全部走注入的 `Clock.sleep`，测试不真等
- **M2-9** 阶段门禁归档：`docs/M2-gate-report.md`（七项 × 命令 × 输出）、`docs/adr/0001-blackboard-self-built.md`、契约变更与偏差登记、README/纪律状态行同步；签字栏留空

**M2.5 已通过**（2026-11-18 签字，4 个包；逐项证据见 [docs/M2.5-gate-report.md](docs/M2.5-gate-report.md)）：

- **M2.5-1** 工作记忆：`context-budget.ts`（token 估算 / 确定性压缩，不调模型）+ Scout 超阈值压缩 + `context.compacted` 事件
- **M2.5-2** 长期记忆 store + 召回：`memory/store.ts`（原子写 + 时态失效，R-MEM-03）+ `memory/bm25.ts`（CJK 二元 BM25）+ Plan 节点召回注入 `<memory>` 块并校验 `priorFindings`（R-MEM-04/05）
- **M2.5-3** MemoryWriter：DONE 后编排层写入（LLM 只产候选，代码做白名单/路径穿越/PII/置信度校验，R-MEM-01），失败不改任务终态（R-MEM-06）；dry-run 全链路零成本含记忆
- **M2.5-4** `pnpm memory:list` CLI + 文档同步 + 本门禁报告

**M3 已通过**（2026-11-19 签字，4 个包；逐项证据见 [docs/M3-gate-report.md](docs/M3-gate-report.md)，评测数据见 [docs/M3-eval-report.md](docs/M3-eval-report.md)）：

- **M3-1** 编排底座机械搬运：`src/core/` 收纳 blackboard / retry / context-budget / ledger / budget-guard / llm-node（`git mv` 整文件）+ types/constants 通用切片，**零接口改动**，`core/` 零业务词
- **M3-2** 评测 harness：`evals/` 含 golden 集（20 条洞察 + 12 项 PRD checklist）、A 单 agent / C 混合两档 runner（原 B 纯 workflow 档已移除，见 [docs/exceptions.md](docs/exceptions.md)）、代码打分与汇总纯函数；`pnpm eval:compare`
- **M3-3** 记忆冷/热对比：`pnpm eval:memory`，held-out 双命题冷启动 vs 预热，预热跑 `priorFindings=1` 证明召回生效
- **M3-4** 真实跑批与门禁归档：A/C 全 DONE（洞察 6/6、引用覆盖率 100%、checklist 12/12），成本 A ¥0.057 / C ¥0.167（glm-5.3 口径 A ¥0.28 / C ¥1.96）；人工评分 A 覆盖 11/20 得 5 分、C 覆盖 6/20 得 4 分；返工是成本与耗时第一大头

**M4 开发完成，待门禁签字**（2026-11-19；证据见 [docs/M4-gate-report.md](docs/M4-gate-report.md)，任务包与执行结果见 [docs/M4-task-packages.md](docs/M4-task-packages.md)）：

- **M4-1** core 第二用例驱动接口修正：布局/预算/节点状态名由流水线注入，真实 provider 搬入 `core/llm-provider.ts`；rihua 153 个既有用例语义不变
- **M4-2** DuckDB 星型模型：固定种子生成 2024–2025 模拟销售/评论数据（`fact_sales`/`fact_reviews` 各 40,936 行 + 4 张维表），指标字典 `data/dw/semantic-model.yaml` 通过 Zod + 引用完整性校验
- **M4-3** 语义层编译器：YAML 指标 + 结构化 DSL → SQL（join / 聚合 / 时间行为），角色范围在编译期注入 WHERE，越权抛 `governance_scope`；带 queryId 与编译 SQL 的证据链
- **M4-4** `mcp-dw`：只读暴露 `search_metrics` / `describe_metric` / `query_metric`，没有裸 SQL 入口
- **M4-5** chatbi 流水线：`ASKED→UNDERSTANDING→METRIC_MATCHING→QUERYING→VALIDATING→ANSWERING→DONE`，歧义进 `CLARIFYING` 出选项、越权进 `DENIED`；查询 agent ≤6 轮且只经语义层工具
- **M4-6** 50 题回归：`pnpm eval:chatbi --dry-run` 首跑 **50/50**（answer 31、clarify 9、deny 5、empty 5），数值题用独立手写 SQL 复算

**M5 开发完成，待门禁签字**（2026-11-19；证据见 [docs/M5-gate-report.md](docs/M5-gate-report.md)，任务包与执行结果见 [docs/M5-task-packages.md](docs/M5-task-packages.md)，面板取舍见 [docs/adr/0003-panel-read-only-sse.md](docs/adr/0003-panel-read-only-sse.md)）：

- **M5-1** core 契约扩展 + 共用澄清：`core/clarify.ts`（`{id,label,description}` 选项、2–4 项、统一渲染）；`core/inspect.ts` 只读读模型（坏行跳过并计数、路径穿越拒绝）；`state.json` 只增 `pipeline` / `input` / `budgets`，事件只增 `caliber.arbitrated`
- **M5-2** rihua CLARIFYING：命题没指明数据集品类时由**代码**判定歧义、跳过 Plan 的模型调用，`plan.json` 承载澄清形态，出 3 个候选品类后终止
- **M5-3** 口径裁决：指标 YAML 加 `aliases`，代码算"多口径词"候选（命中 ≥2 个认证指标），单次 LLM 只在候选内裁决 → 落 `arbitration/arbitration.json`（建议 + 审计）+ `caliber.arbitrated` 事件，答案带「口径与裁决」段；低置信转澄清
- **M5-4** SELF_CORRECT ≤3 轮：行数 / 空值 / 量纲 / 同环比突变由代码判定为结构化 issues（含 `correctable`），可纠正项带指令重查，同类问题提前停止，达上限降级作答并在答案声明
- **M5-5/6** 智能工作台：`src/panel/server.ts`（`node:http`：任务快照 / SSE / 产物预览 / **发起任务** / **数据中台**）+ React 19 + Vite；交互形态：左侧会话栏（问数+调研合并、类型过滤）+ 单一对话流 + **步骤行内嵌**（小子浅浅显示每步执行内容）+ 答案卡片（结论优先、口径折叠）；**只 import core**，发起任务经 CLI 子进程（ADR 0003，含两轮验收整改修订）
- **M5-7** 回归：`pnpm test` **206 用例全绿**、`eval:chatbi --dry-run` 仍 **50/50**、`eval:compare --score-only` A/C 无回归；`pnpm panel:build` 成功；验收整改轮（对话式发起 / 中文叙事 / 数据中台）后 **227 用例全绿**，见 [docs/M5-gate-report.md](docs/M5-gate-report.md) §7
- **M5-8**（第七轮）数据中台图表化：中文表格（表头/字段/单位全部中文化，单位按口径描述取真实单位）+ **六维雷达**（6 项同向指标 × 品类）+ **12 个月成交额折线**（按品类对比），手写 SVG 零新依赖；图表驱动来自只读聚合 `readDataOverview()`（口径取 YAML、范围取角色 scope、最近 12 个月两图同窗口），问数链路一行未改，见 [docs/M5-gate-report.md](docs/M5-gate-report.md) §7.6 与 [docs/adr/0003-panel-read-only-sse.md](docs/adr/0003-panel-read-only-sse.md) 修订 4；当前全量 **243 用例全绿**

**M5.5 已通过**（2026-11-20 签字；三项：调研接数据中台 / 统一入口意图路由 / 单会话短期记忆，另含用量统计、多轮面板、路由增强三项增补；证据见 [docs/M5.5-gate-report.md](docs/M5.5-gate-report.md)）。

**M4 已通过门禁**（2026-11-19 签字；50 题回归 dry-run 50/50，真实模型跑批按验收人决定暂不执行），证据见 [docs/M4-gate-report.md](docs/M4-gate-report.md)，任务包与执行结果见 [docs/M4-task-packages.md](docs/M4-task-packages.md)。
M3 遗留项（Analyst 聚类摘要信息损失等）见 [docs/M3-gate-report.md](docs/M3-gate-report.md)。
记忆层设计与选型见 [platform-blueprint.md](platform-blueprint.md) §3.5、[rihua-agent-architecture.md](rihua-agent-architecture.md) §8.3–§8.5、[docs/adr/0002-memory-layer.md](docs/adr/0002-memory-layer.md)；门禁见 [CODING-DISCIPLINE.md](CODING-DISCIPLINE.md) §12。

## 数据声明（R-DAT-02）

- `data/` 下全部为**模拟数据**，仅供演示与自测，不代表任何真实采集或真实销售
- 评论 200 条：**原创撰写**，未复制任何平台真实用户评论原文；撰写前参考公开报道中的常见痛点（外膜溶解、单颗克重、单次成本、留香强度、包装与儿童安全、深色衣物残留等）
- 竞品参数 6 个 SKU、销量 48 条（区域 × 月份），销量为模拟值
- 机器可读声明见 `data/dataset-manifest.json`（`isSynthetic: true`），口径依据见纪律第 14 章裁决 #16
- 本项目不包含爬虫，不接真实电商 API

## 记忆口径（M2.5）

- **短期记忆 = 工作记忆**：单任务内的上下文预算与压缩（Scout 工具结果清理、Designer/Critic 输入截断），确定性代码实现，不额外调模型。
- **长期记忆**：只存跨任务的提炼结论（`episode` / `insight` / `failure`），每条带来源（taskId + 产物路径）、置信度与有效期；同主题新结论使旧结论时态失效而不删除。**不存原始评论、完整对话、密钥或 PII**。
- 存储位置 `tasks/_memory/<pipeline>/`（运行期、gitignore），不进 `data/`；v1 不引入向量库/图库或外部记忆服务（升级触发条件见蓝图 §3.5）。

## 成本口径

账本 `tasks/<task_id>/ledger.jsonl` 逐条记录每次 LLM 与 tool 调用（tokens / costCNY / latencyMs / status），所有成本数字均从账本派生。单次真实调研（Scout 采集 120 条评论）实测约 **¥0.018**、端到端约 **40 秒**。

LLM 账本行另记 `inputTokens` / `outputTokens` / `cacheRead`（旧行缺字段按 0 读，不报错）：

- `tokens` 仍是输入+输出+缓存合计（`usage.totalTokens`），既有口径不变；
- 缓存命中率 = `cacheRead / (inputTokens + cacheRead)`，分母即 prompt tokens——pi-ai 的 `Usage.input` 已扣除 `cacheRead`/`cacheWrite`；
- 输入 token 缺失或全为 0 时，`pnpm usage` 与面板显示「无数据」而非 0%；整个任务 tokens 全为 0（演示 provider）显示「演示模式无用量」。
