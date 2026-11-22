# M6 全量 docs 证据链审计

## 审计范围、方法与日期

- **审计日期**：2026-11-23
- **审计范围**：全部版本化 `docs/**/*.md`（共 **30 份**文件，含 M1–M6 门禁/评测/工作日志/展示/审计报告、ADR 0001–0008、破例登记、演示指南、真实模型评测计划、设计蓝图与架构文档，以及示例/canary 证据文档；`docs/images/*.png` 二进制图片跳过）。
- **审计方法**：只读提取每份文档中的**事实性结论**（通过/完成声明、数字指标、评测结果、测试计数、已实现能力/契约、版本化路径/符号/命令；两份设计文档仅审计标明“已实现 / 已定 / M* 补充 / 实施偏差 / 实际运行”的事实声明，不含设计意图与未来规划）。对照仓库基线 `1740cfe`（及各阶段签字历史提交）的源码、测试、`evals/results/*`、数据清单、`package.json` 及 `git` 历史逐条核验；全程未修改历史报告原文，未调用真实模型/API。
- **统计口径**：`事实结论数 = 已指证 + 运行期证据 + 不一致/陈旧`：
  - **已指证**：可在仓库版本化文件（`src/`、`tests/`、`evals/`、`scripts/`、`data/`、`package.json`、`docs/`、`git` 历史）直接复核一致。
  - **运行期证据**：引用 `tasks/`（`.gitignore` 忽略）或一次性运行实测输出，无法仅从版本化仓库独立复核（对本地仍留存的 `tasks/` 产物标注本地核对情况）。
  - **不一致/陈旧**：包括历史演进（路径迁徙、测试文件数递增、构建产物哈希更新、后续 ADR 替代）、局部行号/数字笔误、以及未落地声明；所有已签字报告**只登记勘误，不改原文**。

---

## 核心结论：已签字报告的核心数字与通过判定是否被推翻？

**明确结论：全部已签字门禁报告（M1、M2、M2.5、M3、M4、M5、M5.5）的阶段通过判定与核心验收数字均未被推翻。**

1. **历史基线与评测数字全部成立**：
   - 各阶段签字提交时的测试文件数与用例数经 `git` 历史逐一核对完全一致：M1（`13b9c91`：7/50）、M2（`28dcab8`：17/112）、M2.5（`cf047fb`：22/144）、M3（`84d3bfd`：23/153）、M4（`0506268`：28/178），当前 HEAD 演进为 **49 文件 / 344 用例**全绿（`pnpm typecheck` 与 `pnpm lint` 通过）。
   - M3 两档评测主表（flash / 历史 `glm-5.3` / 记忆冷热对比）全部数字与 `evals/results/*` 一致；M4 DuckDB 6 表行数及 `checksum` 与 `generateStarModel(42)` 实算零误差吻合，50 题 dry-run 分布 `31/9/5/5 = 50/50` 吻合。
2. **重要跨文件口径边界提示（均在 M6 范围另行处理或勘误登记）**：
   - **M5 未来时间窗行为被 ADR 0007 替代**：`docs/M5-gate-report.md` 原“2026 年未来日期自动收紧并返回 `DONE/ok`”的演示判据已被提交 `32903ad`（`ADR 0007`）替代为保留原请求区间并返回 `DONE/degraded`；M5 门禁报告文首 L11–15 已补勘误，仅同报告 L124、`M5-task-packages.md:70,140` 漏标勘误，以及 `ADR 0007:13` 行号锚点偏移，在本审计统一登记。
   - **M3 洞察 ID 解析正则分裂**：`evals/runners/harness.ts:48` 支持任意加粗 ID（如 `ins-01`），与版本化 `compare-real.md` 的 100% 数字一致；但流水线内部 `src/pipelines/rihua/citations.ts:18` 硬编码仅匹配 `I-\d+`，导致真实运行期 `eval-C-20261118/final-report.md` 覆盖率落为 0% 且超 900s 降级（该矛盾已由 `docs/M6-project-showcase.md:23` 披露，并纳入后续代码修复包处理）。
   - **未落地设计声明**：`raw/sources.json`（M1/M2 报告偏差表及架构文档声明“M1-D 随真 Scout 落地”）在 `src/` 与 `tests/` 中从未实现；两份迁移后的设计文档（`docs/platform-blueprint.md`、`docs/rihua-agent-architecture.md`）存在若干 M1–M5.5 历史滞后（如 `strong` 档仍写 `glm-5.3`、模型表路径仍写 `rihua/models.ts`、M5.5 仍写“待签字”）。

---

## 汇总表（全部 30 份 `docs/**/*.md`）

| 文件 | 事实结论数 | 已指证 | 运行期证据（tasks/ 未入库，无法从仓库复核） | 不一致/陈旧 | 备注 |
|---|---:|---:|---:|---:|---|
| `docs/M1-gate-report.md` | 23 | 10 | 2 | 11 | 已签字（2026-11-18）；1 项 `raw/sources.json` 未实现，10 项属后续演进/路径迁徙（M1 原 `tasks/` 已无存） |
| `docs/M2-gate-report.md` | 48 | 30 | 3 | 15 | 已签字（2026-11-18，`60312d5`）；`critic.test.ts` 写 9 实为 10、`raw/sources.json` 未实现、留空提示未删、其余路径迁徙 |
| `docs/M2.5-gate-report.md` | 33 | 18 | 3 | 12 | 已签字（2026-11-18，`48c26f0`）；2 处行号笔误、1 处提示残留、1 处运行期数量增长、其余路径迁徙 |
| `docs/M2-worklog.md` | 95 | 48 | 10 | 37 | 过程日志（未签字）；1 处用例数笔误、1 处“200 条真实数据集”口径冲突、8 处初版行号偏差、27 项路径迁徙/演进 |
| `docs/M3-eval-report.md` | 26 | 17 | 4 | 5 | 核心数字与 `evals/results/*` 吻合；5 处局部说明/倍率/B 档结束状态偏差；另注与 `citations.ts` 正则分裂边界 |
| `docs/M3-gate-report.md` | 19 | 14 | 1 | 4 | 已签字（2026-11-19，`84d3bfd` 时 23/153 全吻合）；4 项属快照范围、M5.5 演进及 B 档移除残留 |
| `docs/M3-task-packages.md` | 13 | 9 | 1 | 3 | 执行结果表已指证；3 项属规划段 B 档/输出目录与 B 档移除后回填旧 commit 描述差异 |
| `docs/M4-gate-report.md` | 20 | 16 | 1 | 3 | 已签字（2026-11-19，`0506268` 时 28/178 及 DuckDB/50 题全吻合）；3 项为用例拆解措辞与 M5.5 演进 |
| `docs/M4-task-packages.md` | 20 | 12 | 1 | 7 | 执行结果表已指证；7 项集中于规划段预拟文件名/参数与实际落地及 `core/` 演进差异 |
| `docs/M5-gate-report.md` | 39 | 20 | 7 | 12 | 已签字（2026-11-20）；2026 未来日期判据已被 ADR 0007 取代（L11-15 已勘误，L124 漏标），其余测试/dist/演进 |
| `docs/M5-task-packages.md` | 20 | 12 | 2 | 6 | 任务包（未单独立栏签字）；L70/140 未补 ADR 0007 勘误；`arbitrate.ts` 重试机制与注释细节偏差 |
| `docs/M5.5-gate-report.md` | 32 | 16 | 7 | 9 | 已签字（2026-11-20）；L205 误称“蓝图未改”、L69/172 已被同文 §7 取代、L261“M5 待签”及快照陈旧 |
| `docs/adr/0001-blackboard-self-built.md` | 9 | 6 | 0 | 3 | 错列 `pi-codemode`（实为 `pi-coding-agent`）；`blackboard.ts` 行数（160→193）与子目录陈旧 |
| `docs/adr/0002-memory-layer.md` | 9 | 7 | 0 | 2 | 引用已删除的 `M2-kickoff-prompt.md`；将 `truncateContext` 归于 `context-budget.ts`（实属 `budget-guard.ts`） |
| `docs/adr/0003-panel-read-only-sse.md` | 15 | 9 | 2 | 4 | “只读/只两个写操作”已被后续修订与 ADR 0008 取代；`deleteTask` 未复用 `RESERVED_DIRS` |
| `docs/adr/0004-unified-intent-routing.md` | 13 | 10 | 1 | 2 | 正文旧 dry-run 策略与 17 用例已被同文修订段及现况（23 用例）取代 |
| `docs/adr/0005-session-short-term-memory.md` | 12 | 10 | 1 | 1 | L36“无条件 0.80 沿用”已被同文 L55 修订取代 |
| `docs/adr/0006-research-uses-data-platform.md` | 8 | 8 | 0 | 0 | 全部结论与 `market.ts`/`index.ts`/YAML/测试及 gap 行为完全一致 |
| `docs/adr/0007-chatbi-date-scope.md` | 5 | 4 | 0 | 1 | L13 锚点 `../M5-gate-report.md#L16` 指向空行（因插入勘误，实际原判据位于 `#L22`、`#L50-L52`） |
| `docs/adr/0008-panel-mcp-skill-management.md` | 9 | 8 | 0 | 1 | L39 称“stdout 文本脱敏”，实际是对 MCP `callTool` 返回文本与错误消息脱敏 |
| `docs/exceptions.md` | 8 | 5 | 2 | 1 | 4 条破例均已关闭且替代证据完备；L14 `153 tests` 为 M3 历史快照 |
| `docs/demo.md` | 9 | 7 | 2 | 0 | 脚本、命令、端口与预期全部一致 |
| `docs/real-model-evaluation-plan.md` | 12 | 10 | 1 | 1 | L49 字段名误写为 `or`（实际 JSON 与核心逻辑用 `acceptableStates`） |
| `docs/platform-blueprint.md` | 12 | 7 | 0 | 5 | 仅统计已实现声明；档位/映射路径、M5.5“待签字”、三级vs四级路由及面板读写口径滞后 |
| `docs/rihua-agent-architecture.md` | 11 | 6 | 0 | 5 | 仅统计已实现声明；模型/映射路径、`clean_text`/`dedupe_reviews`/`raw/sources.json`、§9.1 M1 表滞后 |
| `docs/M6-discipline-audit.md` | 16 | 15 | 1 | 0 | 44 篇/94 链、`typecheck`/`lint`/41 tests、418 行与漂移登记均实测一致；`demo-08a72b8bde33` 属运行期 |
| `docs/M6-evidence-index.md` | 9 | 8 | 1 | 0 | 所有指向源码/测试/数据/边界的声明一致；原始 canary 隔离报告属运行期 |
| `docs/M6-project-showcase.md` | 16 | 11 | 4 | 1 | 核心边界一致；L50 `git status 显示 R 重命名` 属提交 `1740cfe` 前暂存态措辞 |
| `docs/evidence/route-canary-20261121.md` | 12 | 7 | 4 | 1 | 模型/费率/结果一致；L20 `rr04` 题干比 JSON 多两个空格属轻微排版差异 |
| `docs/examples/prd-dry-run.md` | 6 | 3 | 2 | 1 | 语义、5 条模拟输入与 3/3 覆盖率一致；L3 声称“原样归档”，但个别句号/列表缩进与代码生成格式略异 |
| **合计（30 份）** | **579** | **363** | **63** | **153** | 精确闭合：`579 = 363 + 63 + 153` |

---

## 不一致 / 陈旧清单（勘误登记，不改原文）

> 说明：为便于阅读与核对，`docs/M2-worklog.md` 的 37 项统计按单条独立声明（如 9 处测试数快照各计 1 项）计入汇总表，下表将同类快照归并列出并完整标明全部行号；其余 29 份文档逐条一一对应。

| 文件:行 | 原文摘要 | 实际证据 | 处理（勘误登记，不改原文） |
|---|---|---|---|
| `docs/M1-gate-report.md:37` | 偏差 #14：`raw/sources.json` 保留独立文件，M1-D 随真 Scout 落地 | `src/` 与 `tests/` 中在 `13b9c91` 与当前 HEAD 均 **0 命中**，从未落地 | 勘误登记：未实现项（不在 M1 门禁 8 项内） |
| `docs/M1-gate-report.md:11,13,14,17,22,32,34,35,45,52/56` | M1 止步 `COLLECTING`、5 行账本、`node.reused`、无 `src/core/`、7/50 测试、strong=`glm-5.3`、`ledger.ts` 路径等 10 项 | M2–M6 演进后已迁至 `src/core/ledger.ts`、全 `glm-5.3-flash`（`src/core/llm-provider.ts:41-44`）、49/344 测试；`13b9c91` 时点全数成立 | 勘误登记：M1 历史快照/路径迁徙，保留原文 |
| `docs/M2-gate-report.md:15` | `tests/critic.test.ts` → 9 passed | 创建起即实有 **10** 条 `it()` 用例；同文件第 23 行总数 112 已按 10 计入 | 勘误登记：单文件计数笔误，不影响 112 总通过数 |
| `docs/M2-gate-report.md:55` | 偏差 #14：`sources.json` 仍属 M1-D 落点 | 同 `M1-gate-report.md:37`，代码从未实现 `raw/sources.json` | 勘误登记：未实现项 |
| `docs/M2-gate-report.md:6,83` | 顶/尾部提示“签字栏留空（人工动作，留空）” | 提交 `60312d5` 已在 `:85-90` 签字勾选，旧提示未删 | 勘误登记：签字已生效，提示文字残留 |
| `docs/M2-gate-report.md:13,16,23,35-42,50,88` | `skills.ts:38-48`（7 用例）、`budget-guard.ts`、17/112 测试、契约路径、`strong=glm-5.3`、M2.5 暂缓（12 项） | 现 `skills.ts:48-58`（8 用例）、7 项核心模块迁 `src/core/`、`NodeNameSchema` 泛化、49/344 测试、M2.5 后已补签 | 勘误登记：M2 历史快照/路径迁徙，保留原文 |
| `docs/M2.5-gate-report.md:21` | `SCOUT_CONTEXT_MAX_TOKENS` 等位于 `constants.ts:73-77` | `cf047fb` 时位于 `rihua/constants.ts:57-59`（73-77 为 `MEMORY_*`），现迁 `src/core/constants.ts:29-30` | 勘误登记：源码行号笔误及后续迁徙 |
| `docs/M2.5-gate-report.md:38` | 时态失效实现位于 `memory/store.ts:74-103` | `applyNewEntries` 实际在 `src/pipelines/rihua/memory/store.ts:82-117` | 勘误登记：源码行号笔误 |
| `docs/M2.5-gate-report.md:4` | checkbox 由验收人签字时勾选 | `48c26f0`/`52d87af` 已完成 `:74-77` 勾选签字 | 勘误登记：提示语陈旧 |
| `docs/M2.5-gate-report.md:10,14,21-23,53,59,63,64` | 22/144 测试、`entries.jsonl=2`、`context-budget.ts`、`scout.ts:340-358`、README M2.5 段、`capText` 等（9 项） | 现 49/344 测试、本地运行 `entries.jsonl` 累计 14 条、`context-budget.ts`/`budget-guard.ts` 迁 `src/core/`、`scout.ts:356-372`、README 已重写 | 勘误登记：历史快照/路径迁徙 |
| `docs/M2-worklog.md:307` | `tests/critic.test.ts` 新增 9 用例 | 实际新增 **10** 用例（总数 91=75+6+10 亦印证为 10） | 勘误登记：过程日志笔误 |
| `docs/M2-worklog.md:142` | “200 条真实数据集上的聚类抽查” | `data/reviews.jsonl` 为手写模拟数据集（`isSynthetic: true`，裁决 #16） | 勘误登记：过程日志违反 R-DAT-02 用词，不代表真实采集 |
| `docs/M2-worklog.md:21-24,27,106,250,424,479` | 初版 `llm-node.ts`(172行)、`plan.ts`(54行)、`models.ts:257-259`、`analyst.ts`(419行)、`designer.ts`(226行)、`budget-guard.ts`(200行)、`retry.ts`(85行) 行号/行数 | 对应 commit 实为 163 / 56 / `:297-299` / 470 / 218 / 192 / 95 行 | 勘误登记：过程日志初版统计偏差 |
| `docs/M2-worklog.md:25-28,53,59+,81-88,107,300,368-370,397,425-429,478-481,530-552` | M2-1~9 各步测试递增（9 项）、`core/` 搬运前旧路径、`STEPS` 线性表、8 项交付物、`M2-kickoff-prompt.md` 已删等（27 项） | 均已随 M2.5–M6 重构演进或迁移至 `src/core/`、`finalize.ts` 增至 9 项交付物（含 `market.json`） | 勘误登记：过程日志历史轨迹，保留原文 |
| `docs/M3-eval-report.md:17` | 实验设置表写 `全部 glm-5.3` 且档位表只在 `rihua/models.ts` | M3 签字实际跑全 `glm-5.3-flash`（第 42 行已写），自 M4-1 起档位表迁至 `src/core/llm-provider.ts:41-44` | 勘误登记：实验表与当前路径滞后，主表数字准确 |
| `docs/M3-eval-report.md:85` | A 档“3 轮共 3 次 `list_reviews`” | `compare-real.md:7` 总 `tool=3`，第 2/3 轮各 1 次 `deliver_report`，故 `list_reviews` 实为 1 次 | 勘误登记：解释句笔误，不改主表 `3 LLM / 3 tool` |
| `docs/M3-eval-report.md:102` | 已删除 B 档表写“最终 review 通过” | `ledger-glm53-low.txt:28-38` 无第 3 次 critic，累计 1099s 超 900s 上限转 `FINALIZING` | 勘误登记：已移除 B 档历史存档表述不准确 |
| `docs/M3-eval-report.md:139` | 记忆专项写“本次两轮模型档位不同” | `memory-cold-hot-real.md` 与 `9ec41d3` 证实冷/热两轮均为全 `glm-5.3-flash` | 勘误登记：早期跨表参照措辞残留 |
| `docs/M3-eval-report.md:167` | 小结写“A 比 C 便宜约 4.6 倍” | 正文第 69 行已订正为约 1/2.9（flash）及 1/6.9（glm-5.3），此处漏改 | 勘误登记：订正遗漏，以第 69 行及主表为准 |
| `docs/M3-gate-report.md:37-38,64-65,87,98` | 仅 `ledger-glm53-low.txt` 作逐行快照、M3 时点 `core/` grep、B 档删除前 `runners×3` 与 ¥4.6 重建预估 | flash 无逐行 ledger 快照；M5.5 后 `core/routing.ts` 含「调研」；B 档已删、`evals/runners/` 为 2 runner + harness | 勘误登记：M3 时点快照与 B 档清理后遗留（不推翻 M3 签字） |
| `docs/M3-task-packages.md:24,34,59` | M3-2 规划含 B 档接线；M3-3 规划报告写进 `docs/`；`7ea0e22` 写 A/C | B 档已移除；脚本实际写进 `evals/results/`；`7ea0e22` 提交实含 A/B/C（`16b09bb` 才删 B） | 勘误登记：任务包规划及事后回填偏差 |
| `docs/M4-gate-report.md:16,18,20` | `semantic-compiler.test.ts` 写“3+4 条治理用例”与“按要求注入 WHERE”；`core/` grep 无口径/调研词 | 实际共 6 个 `it()`（3 必测 + 3 治理）；L11 标题为“角色过滤注入 WHERE”；M5.5 后 `core/` 含「口径」「调研」 | 勘误登记：措辞拆解及跨阶段演进 |
| `docs/M4-task-packages.md:70,72,72,77,78,86,98` | 规划段 `--question`、`chatbi/toolset.ts`、拆两测试文件、`questions.md/answer.json`、M4 禁「口径」、`runner.ts`、¥0.1-1 预估 | 实为 `--ask`、`src/index.ts:109`、`tests/chatbi.test.ts`、`answer.md/result.json`、`evals/chatbi/run.ts`；最新预估见 `real-model-evaluation-plan.md` | 勘误登记：规划段预拟与实际落点差异 |
| `docs/M5-gate-report.md:22,50-52,115,124` | 2026 年查询经 1 轮自纠错返回 `DONE/ok`（§4 L124 称“自纠错只修时间窗”） | 已被 `ADR 0007`（`32903ad`）取代，现保留原区间并返回 `DONE/degraded`；文首 L11-15 已勘误但漏列 L124 | 勘误登记：补充 L124 同属 ADR 0007 替代范围 |
| `docs/M5-gate-report.md:3/261,9/24,9+,22,24,69+,110,160+,164,198` | 纪律 v1.15、仅只读/4 入口/类型选择器、34/206～38/243 测试、单测数（4/6/12）、旧 dist 哈希、不做路由 | 现 v1.16、5 入口含写操作及自动识别路由、49/344 测试（5/23/16）、新版 dist | 勘误登记：M5.5 / ADR 0008 / M6 演进快照 |
| `docs/M5-task-packages.md:51` | `arbitrate` 单次 LLM 节点“至多一次纠错重试” | 预算 `llmCalls: 2` 卡在 1 次重试，但 `arbitrate.ts` 调 3 轮 `runLlmNode` 且注释写“模型三轮都没给出合法裁决” | 勘误登记：代码与注释细节偏差，预算硬上限与描述一致 |
| `docs/M5-task-packages.md:70,140` | 2026 年查询走 `SELF_CORRECT` 改查最近区间返回 `DONE/ok` | 已被 `ADR 0007` 取代，本任务包未补勘误提示 | 勘误登记：该行为判据已由 ADR 0007 取代 |
| `docs/M5-task-packages.md:33/125,128,133,137-143` | 不做路由、不做交互回填、“待门禁签字”、旧测试计数 | M5 已签字、M5.5 已建路由、面板已支持澄清点击新发任务、测试升至 49/344 | 勘误登记：历史状态与演进快照 |
| `docs/M5.5-gate-report.md:205` | 声称“蓝图 §4.1/§3.5 的标注未做，留到 M6 处理” | 同次提交 `0986265` 实际已更新 `docs/platform-blueprint.md:132-135,196-202` | 勘误登记：文档同步记录失准 |
| `docs/M5.5-gate-report.md:3+,12+,69/118,142,172,177,249,261` | v1.14、旧固定 0.80 口径、`routing.test.ts` 17 用例、`index.ts` 近 300 行、“M5 待签”、286/318 测试及 dist 哈希 | 同文 §7 已改为带上下文分类及 23 用例；`index.ts` 478 行；M5 已签；现 49/344 测试 | 勘误登记：同文未回改段落及跨阶段演进 |
| `docs/adr/0001-blackboard-self-built.md:9,19,25` | 列出 `pi-codemode`、`blackboard.ts` 约 160 行、仅 M2 六子目录 | `package.json` 为 `pi-coding-agent`（无 `pi-codemode`）；现 193 行、`PipelineLayout` 泛型并含 `memory`/`route` | 勘误登记：包名笔误与后续扩展 |
| `docs/adr/0002-memory-layer.md:4,33` | 引用已删的 `docs/M2-kickoff-prompt.md`；将节点输入截断归于 `context-budget.ts` | `c2c777b` 已删 kickoff 文档；`truncateContext` 实位于 `src/core/budget-guard.ts:76-79` | 勘误登记：历史引用与职责表述偏差 |
| `docs/adr/0003-panel-read-only-sse.md:1,19-20,43,45,62,65` | 只读/四视图/不写文件/只两写操作、`deleteTask` 拒 `_memory` | M5.5 §7.2 与 ADR 0008 增删对话与 `.panel-data` 写；`workbench.ts:95` 曾仅拒 `_memory` | 勘误登记；`workbench.ts:95` 已于 M6 收尾包改为 `RESERVED_DIRS.has(taskId)` 并补测试 |
| `docs/adr/0004-unified-intent-routing.md:36,43` | 正文“dry-run 不唯一即澄清”、“17 个用例” | 同文修订段已改为有上一轮即沿用；现 `routing.test.ts` 为 23 用例 | 勘误登记：正文未随同文修订段同步 |
| `docs/adr/0005-session-short-term-memory.md:36-37` | 正文“无新意图词固定 0.80 沿用” | 已被同文 L55 修订段取代（仅模型不可用或演示模式才 0.80 回退） | 勘误登记：正文未随同文修订段同步 |
| `docs/adr/0007-chatbi-date-scope.md:13` | 原锚点链接 `../M5-gate-report.md#L16` | M5 报告插入勘误后第 16 行为空行，原判据位于 `#L22`、`#L50-L52` | 已于 M6 收尾清理包修正锚点为 `#L22` |
| `docs/adr/0008-panel-mcp-skill-management.md:39` | `stdout` 文本脱敏 | `client-manager.ts` 仅对 MCP `callTool` 返回文本与错误消息调用 `redactText()` | 勘误登记：表述措辞微偏 |
| `docs/exceptions.md:14` | 2026-11-18 条目记当时全绿 `153 tests` | 当前全库 49/345；M3 消化证据属实 | 勘误登记：历史数字快照 |
| `docs/real-model-evaluation-plan.md:49` | 原文允许状态字段误写为 `or` | `evals/chatbi/real-smoke.json:72` 与 `real-smoke-core.ts:11,67` 实为 `acceptableStates` | 已于 M6 收尾清理包修正为 `acceptableStates` |
| `docs/platform-blueprint.md:74,132,196-198,217` | 原写映射在 `rihua/models.ts`、M5.5“待签字”、三级路由、面板“只消费三文件” | 现全 `glm-5.3-flash`（用户确认完成后换回 `glm-5.3`）且映射在 `core/llm-provider.ts`；M5.5 已签字；`ask.ts` 已四级路由；面板含受控写 | L74 映射路径与 L132/196 M5.5 签字状态已于 M6 收尾清理包更新；L196-198/217 演进细节保留登记 |
| `docs/rihua-agent-architecture.md:70/72/74/77,193,280/324,383-390` | 原写映射在 `models.ts`、`clean_text`/`dedupe_reviews` 属 M2、`raw/sources.json` 已落地、§9.1 仍为 M1 表 | 用户确认开发期暂切 flash 降本后换回 `glm-5.3`；`clean_text`/`dedupe_reviews`/`raw/sources.json` 未单独实现；M2 已落地 2 轮返工与转 `FINALIZING` | L77 映射路径、L280/324 `sources.json` 一期口径及 L383-390 四道闸实现状态已于 M6 收尾清理包更新 |
| `docs/M6-project-showcase.md:50` | `git status 显示 R 重命名` | 属于 `1740cfe` 提交前暂存态措辞，现重命名已入库 | 勘误登记：时点措辞 |
| `docs/evidence/route-canary-20261121.md:20` | `rr04` 题干含 `2025 年`（带空格） | `evals/route/real-smoke.json:27` 为 `2025年`（无空格） | 勘误登记：轻微排版差异 |
| `docs/examples/prd-dry-run.md:3` | 称 `tasks/m2-6-check/design/prd.md`“原样归档” | 与 `designer.ts:128-129`/`models.ts` 生成格式相比，样例末尾多了几个 `。` 与单行缩进微调（语义/追溯全一致） | 勘误登记：轻微排版差异 |
