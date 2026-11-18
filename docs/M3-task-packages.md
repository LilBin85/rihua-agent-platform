# M3 阶段任务包清单（A/C 两档评测 + core 机械搬运）

> 依据：CODING-DISCIPLINE.md §12「M3」门禁清单、蓝图 §6、架构 §10–11。每包四段式（纪律 §1.1），缺段不开工。
> 口径说明：语义层编译器属 M4（chatbi），M3 不提前建（R-SIM-04），故 §12「编译器三类必测」在本阶段落为「状态机 / 预算闸必测保持全绿」。

## M3-1 core 机械搬运

**目标**：把 rihua 内联的编排底座原样搬进 `src/core/`，diff 只含路径搬迁 + import 改写，不改任何函数签名与行为（R-LAY-07）。

**涉及目录**：
- 新建 `src/core/`：`blackboard.ts`、`retry.ts`、`context-budget.ts`、`ledger.ts`、`budget-guard.ts`、`llm-node.ts` 整文件搬迁；
- `types.ts` / `constants.ts` 为混合文件（通用 + 业务），做**契约切片搬迁**：通用部分（NodeName / NodeStatus / Usage / NodeOutput 信封 / Budget / PlanBudget / LedgerLine / ModelTier / BudgetUsage；预算与重试常量、SCOUT 压缩常量、STATE/LEDGER/EVENTS 文件名）落 `src/core/types.ts`、`src/core/constants.ts`；业务部分（ResearchPlan / Review / Insight / Feature / PRD / Critic / Memory 契约；PLAN/REVIEWS/INSIGHTS 等产物文件名与 NODE_OUTPUT_FILE）留在 `src/pipelines/rihua/` 并改为从 core 导入。切片是路径搬迁的机械结果，不改任何字段与签名；
- 改 import 行：`src/pipelines/rihua/**`、`src/index.ts`、`tests/*.test.ts`；
- `package.json`（`memory:list` 脚本路径不变则不动）。

**验收命令 / 判据**：`pnpm typecheck && pnpm test && pnpm lint` 全绿；`git diff` 审查：core 内零业务词（R-LAY-01）、无接口改动；`src/pipelines/rihua` 与未来流水线之间仍零互引（R-LAY-08）。

**禁止项**：改函数签名/行为、动 `nodes/`、`memory/`、`skills/`、`citations.ts`、`state-machine.ts`（state-machine 仍硬接线 rihua 的 finalize，通用化属 M4 接口修正）、`models.ts` 整体（dry-run 业务夹具含业务词，留 rihua；仅 `ModelTier` 类型切片进 core）、优化接口。

## M3-2 evals 基建 + golden 集

**目标**：新建 `evals/`（20 条 golden 洞察 JSON + PRD 12 项 checklist + A/C 两档 runner + 打分汇总纯函数），`pnpm eval:compare` 可用；固定命题 / 数据集 / 种子（R-TST-06）。A 档 = 单 agent 直调 strong 模型（B 档纯 workflow 经验收人确认移除，破例登记见 `docs/exceptions.md`）；C 档 = 现有混合链路。

**涉及目录**：`evals/`（新建）、`package.json`（`eval:compare` 脚本）、`tests/`（打分/汇总单测）、`src/index.ts` 或 `src/pipelines/rihua/` 仅允许新增「B 档固定脚本采集」所需的最小接线，不改既有函数签名。

**验收命令 / 判据**：`pnpm eval:compare --dry-run` 零成本跑出两档汇总表；`pnpm test` 全绿（新增打分/汇总用例）。

**禁止项**：改 golden 集迁就实现（R-TST-04）、动 `src/core/` 已搬迁文件的签名、引新 npm 依赖（R-SIM-07）、实现蓝图二期能力。

## M3-3 记忆冷/热对比 + 报告生成

**目标**：记忆专项 runner（同品类两个 held-out 命题，冷启动 vs 预热各跑一次，协议见架构 §10）+ 评测报告生成脚本；报告每个数字可指回 ledger 或复算脚本（R-TST-05）。

**涉及目录**：`evals/`、`docs/`（评测报告 md 由脚本生成）、`package.json`（如需 `eval:memory` 脚本）。

**验收命令 / 判据**：dry-run 下报告生成，抽查任一数字能指回 ledger 行 / 复算脚本；`pnpm test` 全绿。

**禁止项**：改 golden 集、手填数字、改任务终态、动 `src/core/` 签名。

## M3-4 真实模型评测跑批 + 门禁报告

**目标**：真实 API（智谱）跑 A/C 两档 + 记忆专项，golden 打分留人工一轮的入口文件；产出 `docs/M3-gate-report.md`（含三栏交付说明、减法判定、纪律对齐）。

**涉及目录**：`tasks/`（运行产物，gitignore）、`docs/`、`README.md`（进度行）、`CODING-DISCIPLINE.md` 仅在用户批准下更新 M3 清单勾选。

**验收命令 / 判据**：评测表成型；每个数字可指回 ledger；M3 门禁清单七项逐条有证据位置。

**禁止项**：修改 golden 集与标注、把模拟数据描述为真实采集（裁决 #16）、跳过人工评分轮。

---

**执行顺序**：M3-1 → M3-2 → M3-3 → M3-4；每包验收通过才开下一包（R-FLOW-01）。真实跑批成本预计 ¥1–5 量级，执行前向用户报数。

## 执行结果

| 包 | 状态 | 提交 | 证据 |
|---|---|---|---|
| M3-1 core 机械搬运 | 完成 | `6829982` | `pnpm typecheck/test/lint` 全绿；`core/` 零业务词；git 记录为 rename |
| M3-2 evals 基建 + golden 集 | 完成 | `7ea0e22` | `pnpm eval:compare --dry-run` A/C DONE；`tests/eval-score.test.ts` 9 用例 |
| M3-3 记忆冷/热对比 | 完成 | `3a5171c`（后续修复见 `9ec41d3`） | `pnpm eval:memory --dry-run` 两轮 DONE；真实跑批预热 `priorFindings=1` |
| M3-4 真实跑批 + 门禁报告 | 完成 | 见 `docs/M3-gate-report.md` | A/C 全 DONE、`compare-real.md` / `ledger-glm53-low.txt` |

**与计划的偏差**（已登记，不需破例）：
- A 档预算档从「复用 Scout 档」改为「全局预算档」：15 轮单 agent loop 的上下文累积超出 Scout 档，实测撞 300k tokens 上限
- A 档工具结果改为增量 + 截断回传：全量回传导致单次跑批烧 26 万 tokens（¥1.88），改后降至 ¥0.05 量级
- analyst/designer 增加输出长度硬约束：单次输出 21.6k tokens 导致 205 秒延迟，实测瓶颈是解码速率（70–110 t/s）
- 两档改为并行执行：A/C 互不依赖（独立任务目录与记忆 pipeline），wallclock 约减半
- `memory-compare` 接线 `memoryWriter`：首版漏传导致冷启动未写记忆、预热召回恒为 0

