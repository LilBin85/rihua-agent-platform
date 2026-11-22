# M6 阶段门禁报告（求职项目展示与文档收口）

> 状态：**已通过（2026-11-23，用户会话内确认签字）**。`CODING-DISCIPLINE.md` v2.0 §12「M6」六项均已通过验收并归档，`AGENTS.md` 已同步更新为 M6 通过状态。
> 依据：[CODING-DISCIPLINE.md](../CODING-DISCIPLINE.md) v2.0 §12「M6」、[evaluation.md](discipline/evaluation.md)、[panel.md](discipline/panel.md)、[memory.md](discipline/memory.md)、[M6 展示与证据清单](M6-project-showcase.md)。

## 0. 一句话结论

已完成设计文档迁入 `docs/` 与全仓相对链接校验、全量 30 份 `docs/**/*.md` 事实与证据审计（[M6-evidence-audit.md](M6-evidence-audit.md)）、纪律 v2.0 主册（398 行 ≤ 400）+ 三分册拆分与整册复审（[M6-discipline-audit.md](M6-discipline-audit.md)）、`src/pipelines/rihua/citations.ts` 任意洞察 ID 解析修复（`467ed7d`），以及按授权执行一次 `glm-5.3-flash` 调研（`m6-prd-real-20261123`）并归档非降级、覆盖率 `6/6 = 100.0%`、评审 `4.5/5 pass` 的真实模型 PRD 样例（[prd-real-glm53flash-20261123.md](examples/prd-real-glm53flash-20261123.md)）；`pnpm typecheck`、`pnpm lint`、`pnpm test`（49 文件 / 345 用例）及本地 dry-run 演示全绿。

---

## 1. M6 门禁清单逐项对照（`CODING-DISCIPLINE.md` v2.0 §12）

| # | 门禁条款 | 状态 | 版本化证据与实测关键输出 |
|---|---|---|---|
| 1 | 评测报告与 README 齐备；存在 dry-run / 真实模型 / 模拟数据限制声明 | 已通过（2026-11-23 签字） | [README.md](../README.md)、[M3-eval-report.md](M3-eval-report.md)、[M4-gate-report.md](M4-gate-report.md)、[M5-gate-report.md](M5-gate-report.md)、[M5.5-gate-report.md](M5.5-gate-report.md)、[real-model-evaluation-plan.md](real-model-evaluation-plan.md)、[data/dataset-manifest.json](../data/dataset-manifest.json)（`isSynthetic: true`）；`README.md` 已明示模拟数据、50 题 dry-run 回归及小样本 canary 边界 |
| 2 | 至少一个非降级、引用覆盖率达标的版本化 PRD 展示样例 | 已通过（2026-11-23 签字） | 包 3（`467ed7d`）修复 `src/pipelines/rihua/citations.ts:18` 正则，使 `tests/citations.test.ts` 7/7 通过且离线回放两份历史产物由 `0/5` 恢复至 `5/5`；包 4（`029065c`）按授权执行 `pnpm dev --topic "洗衣凝珠在年轻家庭市场的产品机会" --task-id m6-prd-real-20261123`：终态 `DONE` / 状态 `ok`（非 `degraded`，缺口无）、覆盖率 `6/6 = 100.0%`、评审 `4.5/5 pass`、14 次调用 / `60,599` tokens（入 `30,023` / 出 `30,576`）/ `¥0.109631`、召回 4 条长期记忆，原样归档于 [prd-real-glm53flash-20261123.md](examples/prd-real-glm53flash-20261123.md)（另保留结构样例 [prd-dry-run.md](examples/prd-dry-run.md)） |
| 3 | 本地演示指南与可重复演示脚本齐备（视频脚本不适用） | 已通过（2026-11-23 签字） | [demo.md](demo.md) + [scripts/demo.ps1](../scripts/demo.ps1) 于 2026-11-23 复跑退出码 0（`--dry-run`、零 API 费用、输出 `演示完成。会话 ID：demo-08a72b8bde33`）；视频演示取消已登记于 [exceptions.md](exceptions.md)（2026-11-22 条目，状态为不适用） |
| 4 | 每份面向展示的文档结论均指到代码、测试或评测数据；全仓证据链审计完成 | 已通过（2026-11-23 签字） | 包 1（`aa9a125`）完成全部 30 份 `docs/**/*.md` 只读核验（`579 = 363 已指证 + 63 运行期证据 + 153 演进/勘误`），归档 [M6-evidence-audit.md](M6-evidence-audit.md) 与展示索引 [M6-evidence-index.md](M6-evidence-index.md)；全部已签字历史门禁报告的核心数字与通过判定均未被推翻 |
| 5 | 根目录整洁（R-DOC-04），两份设计文档迁入 `docs/` 并修正全仓链接 | 已通过（2026-11-23 签字） | 提交 `1740cfe` 完成 `platform-blueprint.md` 与 `rihua-agent-architecture.md` 迁入 `docs/`；根目录 `.md` 仅余 `AGENTS.md`、`CODING-DISCIPLINE.md`、`README.md`；全仓 Markdown 相对链接扫描输出 `missing: []` |
| 6 | 本纪律完成整册复审，规则与仓库漂移项登记 | 已通过（2026-11-23 签字） | 包 2（`4943da2`）经用户批准升 `CODING-DISCIPLINE.md` 至 `v2.0`（主册实测 **398 行 ≤ 400**，拆出 [evaluation.md](discipline/evaluation.md)、[panel.md](discipline/panel.md)、[memory.md](discipline/memory.md)，修订 `R-DOC-04` 与 `R-CHG-04`，新增 `R-TST-07`），逐条复审表与代码漂移登记见 [M6-discipline-audit.md](M6-discipline-audit.md)（其中 `R-NOD-03/07` 漂移已由 `467ed7d` 关闭） |

---

## 2. 显式边界、不适用项与发现未改项

1. **视频演示（不适用，非阻塞）**：用户于 2026-11-22 明确取消视频演示计划，已登记于 [exceptions.md](exceptions.md)，由可复现本地演示 [demo.md](demo.md) + [scripts/demo.ps1](../scripts/demo.ps1) 替代。
2. **ChatBI 真实 canary（未执行）**：ChatBI 真实小样本评测不在 M6 门禁清单内，尚未调用真实模型（当前 50/50 为确定性 dry-run 回归），后续如需执行需由用户另行明确授权（遵循 `R-TST-07` 与 [real-model-evaluation-plan.md](real-model-evaluation-plan.md)）。
3. **route 真实模型 canary（定向 smoke，非总体准确率）**：已完成的 3 题运行（`rr01` / `rr04` / `rr06`，GLM-5.3-Flash，3 次调用，¥0.001613，3/3）仅证明这 3 个定向边界用例符合预先标签，不构成总体分类准确率或统计置信区间，归档见 [route-canary-20261121.md](evidence/route-canary-20261121.md)。
4. **PRD 真实模型样例的数据边界**：[prd-real-glm53flash-20261123.md](examples/prd-real-glm53flash-20261123.md) 由真实模型 `glm-5.3-flash` 生成，但输入仍为 `data/reviews.jsonl` 手写模拟评论与固定种子模拟数仓 `data/dw/rihua.duckdb`，不代表真实电商平台口碑或实际业务收益。
5. **保留边界与发现未改项**：
   - **模型档位开发期策略**：用户于 2026-11-23 确认 `strong = glm-5.3` 为设计定案，当前开发期主动暂以 `glm-5.3-flash` 映射降本，全项目开发完成后换回 `glm-5.3`；因此保留 `src/core/llm-provider.ts:16` 注释与设计文档 `strong = glm-5.3` 定义不改。
   - 面板浏览器端到端路径本轮未启动浏览器复跑（仅运行 `panel-server.test.ts` 等自动化单测与 `scripts/demo.ps1`）。
   - `src/pipelines/rihua/types.ts:7`、`docs/M2.5-gate-report.md:64` 等历史文件中以纯文本提及 `rihua-agent-architecture.md` 以及 M1–M5.5 已签字历史报告正文保持原样不改（全量勘误已登记于 [M6-evidence-audit.md](M6-evidence-audit.md)）；其余非历史文档笔误及 `src/panel/workbench.ts:95` 任务删除保留目录拦截已随收尾清理包修复。

---

## 3. 本轮提交序列与验收命令实测

| 阶段/包 | Commit | 说明 | 关键验证 |
|---|---|---|---|
| M6 展示与文档迁移基础 | `1740cfe` | `docs(m6): 迁移设计文档并收口展示证据与纪律审计` | `demo.ps1` dry-run 通过；44 md / 94 链 `missing: []`；41 tests passed |
| 包 1（全量 docs 审计） | `aa9a125` | `docs(m6): 全量 docs 证据链审计` | 30 份 `docs/**/*.md`（579 条结论）核验；45 md / 96 链 `missing: []`；`git diff --check` 空 |
| 包 2（纪律 v2.0 拆分复审） | `4943da2` | `docs(discipline): v2.0 整册复审并拆分评测/面板/记忆分册` | 主册 `398` 行 ≤ 400；48 md / 113 链 `missing: []`；`pnpm lint` 通过 |
| 包 3（引用正则修复） | `467ed7d` | `fix(rihua): 引用覆盖率解析支持模型生成的任意洞察 id` | 先红（1 failed）→ 后绿（7/7）；离线回放 `0/5 → 5/5`；`pnpm typecheck/lint/test` 49 文件 / 345 用例通过；`dry-run` `DONE` |
| 包 4（真实调研与 PRD 归档） | `029065c` | `docs(m6): 归档真实模型 PRD 样例` | `m6-prd-real-20261123` `DONE / ok`、6/6 (100.0%)、`4.5/5 pass`、`¥0.109631`；49 md / 119 链 `missing: []` |
| 包 5（门禁报告初始归档） | `0ddfe52` | `docs(m6): 门禁报告（待签字）` | 50 md / 154 链 `missing: []`；`git diff --check` 空；`pnpm typecheck/lint` 通过 |
| 收尾清理包 | `7bf511d` | `fix(m6): 拦截 _sessions 任务删除并同步设计文档与审计记录` | `panel-server.test.ts` 先红（`200 != 400`）→ 后绿 `23/23`；非历史文档笔误修正；全仓链接扫描、`git diff --check`、`typecheck/lint` 通过 |
| 签字归档 | 本提交 | `docs(m6): 门禁签字归档——M6 六项通过、AGENTS 同步` | 2026-11-23 用户会话内确认签字通过；链接扫描、`git diff --check`、`pnpm lint` 通过 |

---

## 4. 签字（人工门禁验收）

- [x] 人工确认：M6 六项门禁条款证据均已核实（视频不适用）
- [x] 人工批准：准予将 `AGENTS.md` 同步更新为 M6 通过状态

验收人签字：用户（会话内确认） ｜ 验收日期：2026-11-23
