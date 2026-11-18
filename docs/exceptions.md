# 破例登记（纪律 §13 R-EXC-01/02）

> 格式：`日期 / 违反规则编号 / 原因 / 影响范围 / 消化期限`，一行一条（R-EXC-02）。
> 破例必须事前登记，且只能在本阶段内消化（R-EXC-03）。

## 未关闭

| 日期 | 规则 | 原因 | 影响范围 | 消化期限 |
|---|---|---|---|---|
| 2026-11-18 | A4（`rihua-agent-architecture.md` §10 定义三档对比 A/B/C） | 验收人明确要求「删除 B 档，以后也不跑 B」。B 档（纯 workflow 固定脚本采集）与 C 档仅差采集节点，第一轮跑批已得出结论：C 档 Scout 三次调用合计 ¥0.019，仅比脚本多约 2 分钱，却多出「数据不足自我停止」与「边际收益闸」两个能力；且 B 档在 glm-5.3 口径下 wallclock 1099s / ¥2.34，是最慢最贵档，每次跑批为它付 40% 时间与成本；flash 口径下两次触发全局 wallclock 降级导致产物不完整。 | `evals/runners/workflow-tiers.ts` 删除（B 档与 `createScriptedScoutNode`）；`evals/compare.ts` 与 `harness.ts` 收敛为 A/C；`docs/M3-eval-report.md`、`docs/M3-gate-report.md`、`docs/M3-task-packages.md`、`README.md` 同步；架构 §10 的三档表述在 M3 之后以本登记为准。历史数据保留于 `evals/results/compare-glm53-low.md` 与 `ledger-glm53-low.txt` | 本阶段内已消化：代码与文档同轮更新，`pnpm typecheck/test/lint` 全绿（153 tests），`pnpm eval:compare --score-only` 输出 A/C 两档正常 |

## 已关闭

（无）
