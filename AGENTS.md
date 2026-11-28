# 项目约定：rihua-agent-platform

**纪律正文 → [CODING-DISCIPLINE.md](CODING-DISCIPLINE.md)（评测、面板、记忆分册位于 `docs/discipline/`）。开工前必读第 1 章（任务包四段式）与第 12 章（阶段门禁），本文件只是指针。**

三条红线（违反即返工）：

1. `src/core/` 零业务逻辑——不出现品类、评论、指标、PRD、广告法等业务词。
2. `pipelines/rihua` 与 `pipelines/chatbi` 互不 import，只经 `core/` 通信。
3. 任何"已完成"都必须附证据：命令 + 关键输出，或文件路径 + 行号。无证据不接受。

执行规则：

- 任务包必须含「目标 / 涉及目录 / 验收命令 / 禁止项」，缺一段先问，不许自行补全。
- 只改白名单内文件；发现白名单外的问题**只报告不修**。
- **默认最笨的直接实现**：无真实触发路径的防御、不满 3 个用例的抽象、蓝图二期能力的提前实现，一律不做（详见 CODING-DISCIPLINE.md 第 16 章简洁纪律；交付说明须含「已改 / 发现未改 / 砍过什么」三栏）。
- 设计依据是 [docs/platform-blueprint.md](docs/platform-blueprint.md) 与 [docs/rihua-agent-architecture.md](docs/rihua-agent-architecture.md)；口径冲突以 CODING-DISCIPLINE.md 第 14 章裁决表为准。
- 当前仓库已具备脚手架（M1-A 起）：`pnpm install/typecheck/test/lint` 四条命令可用，命令口径见 CODING-DISCIPLINE.md 附录 B；**M1 已通过（2026-11-18）**；**M2 已通过（2026-11-18 签字）**；**M2.5 记忆层已通过（2026-11-18）**；**M3 已通过（2026-11-19 签字，A/C 两档评测 + core 机械搬运）**；**M4 已通过（2026-11-19 签字，chatbi + 语义层 + 50 题 dry-run 首跑；真实模型跑批按验收人决定暂不执行）**；**M5 已通过（2026-11-20 签字：澄清/自纠错/口径裁决 + 观测面板）**，证据见 [docs/M5-gate-report.md](docs/M5-gate-report.md)、任务包见 [docs/M5-task-packages.md](docs/M5-task-packages.md)；**M5.5 已通过（2026-11-20 签字：调研接数据中台 / 统一入口意图路由 / 单会话短期记忆）**，证据见 [docs/M5.5-gate-report.md](docs/M5.5-gate-report.md)；**M5.5 增补（2026-11-20，同报告 §7，同轮验收）：对话级用量统计（`pnpm usage`）/ 多轮会话面板 / 意图路由带上文与跨轮品类继承**；**M6 已通过（2026-11-23 签字：设计文档迁移 / 全 docs 证据审计 / 纪律 v2.0 拆分复审 / 真实模型 PRD 样例 / 本地演示与展示收口；视频项不适用）**，证据见 [docs/M6-gate-report.md](docs/M6-gate-report.md) 与 [docs/M6-project-showcase.md](docs/M6-project-showcase.md)；**M7 阶段编号已裁决启用；M7-0（2026-11-25）、M7-1 Plan 运行时及请求预算切片（2026-11-26）、M7-2 ChatBI Query AgentSession 迁移、M7-3 rihua Scout AgentSession 迁移、M7-4 Structured turns + VirtualModel + 意图路由账本统一（证据见 [docs/M7-4-delivery-record.md](docs/M7-4-delivery-record.md)）、M7-5 SessionManager 迁移（证据见 [docs/M7-5-delivery-record.md](docs/M7-5-delivery-record.md)）均已签字通过（2026-11-26）；M7-6 Pi trace.jsonl + 面板双事实源展示已签字通过（2026-11-27，证据见 [docs/M7-6-delivery-record.md](docs/M7-6-delivery-record.md)）；M7-7a rihua Skills 迁移到 SKILL.md + Pi Skill loader 已签字通过（2026-11-27，证据见 [docs/M7-7a-delivery-record.md](docs/M7-7a-delivery-record.md)，包序按 [ADR 0011](docs/adr/0011-m7-7-resequence-and-skill-injection.md) 把 MCP 顺延 M7-7b）；**M7-7b Codemode + MCP Extension（codemode 曝光）已签字通过（2026-11-27）**（证据见 [docs/M7-7b-delivery-record.md](docs/M7-7b-delivery-record.md)，落地口径见 [ADR 0012](docs/adr/0012-m7-7b-codemode-mcp.md)）；**设置文件契约层（`src/contracts/`，维护包）已同轮验收**（见 [ADR 0013](docs/adr/0013-settings-contract-layer.md)、[面板设置契约收口记录](docs/panel-settings-contract-delivery.md)）；**M7-7c TUI（`pnpm tui --profile chatbi|rihua`，Pi `InteractiveMode`/`runPrintMode` 宿主）已签字通过（2026-11-27）**（证据见 [docs/M7-7c-delivery-record.md](docs/M7-7c-delivery-record.md)，落地口径见 [ADR 0014](docs/adr/0014-tui-profiles-and-budget.md)）；**M7-8 全量回归与评测隔离已签字通过（2026-11-27，证据见 [docs/M7-8-delivery-record.md](docs/M7-8-delivery-record.md)）；M7-9 `R-MEM-07` 纪律修订已签字通过（2026-11-28，纪律 v3.2、[ADR 0015](docs/adr/0015-r-mem-07-native-compaction-governance.md)、证据见 [docs/M7-9-delivery-record.md](docs/M7-9-delivery-record.md)）；M7-10 Pi 原生 compaction 已签字通过（2026-11-28，证据见 [docs/M7-10-delivery-record.md](docs/M7-10-delivery-record.md)）**，治理依据见 [docs/adr/0010-m7-phase-governance.md](docs/adr/0010-m7-phase-governance.md)。
