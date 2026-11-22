# 破例登记（纪律 §13 R-EXC-01/02）

> 格式：`日期 / 违反规则编号 / 原因 / 影响范围 / 消化期限`，一行一条（R-EXC-02）。
> 破例必须事前登记，且只能在本阶段内消化（R-EXC-03）。

## 未关闭

（无）

## 已关闭

| 日期 | 规则 | 原因 | 影响范围 | 消化期限 |
|---|---|---|---|---|
| 2026-11-18 | A4（`docs/rihua-agent-architecture.md` §10 定义三档对比 A/B/C） | 验收人明确要求「删除 B 档，以后也不跑 B」。B 档（纯 workflow 固定脚本采集）与 C 档仅差采集节点，第一轮跑批已得出结论：C 档 Scout 三次调用合计 ¥0.019，仅比脚本多约 2 分钱，却多出「数据不足自我停止」与「边际收益闸」两个能力；且 B 档在 glm-5.3 口径下 wallclock 1099s / ¥2.34，是最慢最贵档，每次跑批为它付 40% 时间与成本；flash 口径下两次触发全局 wallclock 降级导致产物不完整。 | `evals/runners/workflow-tiers.ts` 删除（B 档与 `createScriptedScoutNode`）；`evals/compare.ts` 与 `harness.ts` 收敛为 A/C；`docs/M3-eval-report.md`、`docs/M3-gate-report.md`、`docs/M3-task-packages.md`、`README.md` 同步；架构 §10 的三档表述在 M3 之后以本登记为准。历史数据保留于 `evals/results/compare-glm53-low.md` 与 `ledger-glm53-low.txt` | 本阶段内已消化：代码与文档同轮更新，`pnpm typecheck/test/lint` 全绿（153 tests），`pnpm eval:compare --score-only` 输出 A/C 两档正常（M3 门禁 2026-11-19 签字）；M5.5 门禁签字后关闭（2026-11-20） |
| 2026-11-20 | R-SIM-04（禁止提前实现蓝图标为二期能力） | 用户当轮明确要求三项优化：调研接数据中台（二期"跨流水线数据引用"的替代实现）、数据问答与调研入口合并 + 意图识别路由（M5 明确列为不做项）、单会话短期记忆（原设计只覆盖任务内工作记忆与跨任务长期记忆）。 | `src/core/{routing,session}.ts`、`src/ask.ts`、`src/pipelines/rihua/{market,session}.ts`、`src/pipelines/chatbi/session.ts`、`src/index.ts`、`src/panel/*`、`docs/adr/0004-0006`、`docs/M5.5-*`；`CODING-DISCIPLINE.md` §12 的 M5.5 小节已在 v1.14 补齐并勾选 | 本阶段内已消化：三项能力均有代码 + 单测（`tests/{routing,session,rihua-market}.test.ts`）+ dry-run E2E 证据；30 题 route 评测集与真实模型跑批仍不做（缺口已登记）；M5.5 门禁签字后关闭（2026-11-20） |
| 2026-11-20 | R-LAY-07（core 接口节奏：接口由用例逼出来，不提前抽） | 会话与路由两个新能力需要 core 侧的契约；chatbi 与 rihua 同时消费会话，路由被统一入口消费，均属"第二个真实用例已出现"。 | `src/core/session.ts`（新增）、`src/core/routing.ts`（新增）、`src/core/types.ts`（`TaskState` 只增 `sessionId/turn/route`，`EventName` 只增 `route.decided/session.context`）、`src/core/inspect.ts`（新增 `RESERVED_DIRS`） | 本阶段内已消化：字段与事件只增不改，旧任务与旧 state.json 仍可读（`tests/inspect.test.ts` 未回归）；M5.5 门禁签字后关闭（2026-11-20） |
| 2026-11-22 | M6 视频脚本交付项（用户批准取消） | 用户明确取消视频演示计划；以可复现本地演示指南和脚本替代录屏脚本，不把未制作视频列为阻塞项。 | M6 第一项从“演示视频脚本”调整为“本地演示指南与可复现演示脚本”；`docs/demo.md` 与 `scripts/demo.ps1` 为替代证据。 | 本地演示脚本已于 2026-11-23 复跑通过（dry-run，零 API 费用）；面板未做端到端复跑；纳入 M6 调整，不再要求视频脚本 |
