# 项目约定：rihua-agent-platform

**纪律正文 → [CODING-DISCIPLINE.md](CODING-DISCIPLINE.md)（评测、面板、记忆分册位于 `docs/discipline/`）。开工前必读第 1 章（任务包四段式）与第 12 章（阶段门禁），本文件只是指针。**

三条红线（违反即返工）：

1. `src/core/` 零业务逻辑——不出现品类、评论、指标、PRD、广告法等业务词。
2. `src/agents/*` 专职子 Agent 之间（M9-4 清理前的旧 `pipelines/rihua` 与 `pipelines/chatbi` 同样如此）互不 import，只经 `core/` 与 `supervisor/` 协调。
3. 任何"已完成"都必须附证据：命令 + 关键输出，或文件路径 + 行号。无证据不接受。

执行规则：

- 任务包必须含「目标 / 涉及目录 / 验收命令 / 禁止项」，缺一段先问，不许自行补全。
- 只改白名单内文件；发现白名单外的问题**只报告不修**。
- **默认最笨的直接实现**：无真实触发路径的防御、不满 3 个用例的抽象、蓝图二期能力的提前实现，一律不做（详见 CODING-DISCIPLINE.md 第 16 章简洁纪律；交付说明须含「已改 / 发现未改 / 砍过什么」三栏）。
- 设计依据是 [docs/platform-blueprint.md](docs/platform-blueprint.md)、[docs/rihua-agent-architecture.md](docs/rihua-agent-architecture.md) 与 [docs/M9-plan.md](docs/M9-plan.md)；口径冲突以 CODING-DISCIPLINE.md 第 14 章裁决表为准。
- 阶段进展：M1–M6 已通过；M7（Pi SDK 生态迁移，M7-0…M7-11）总门禁已通过并关闭（2026-11-28，证据见 [docs/M7-gate-report.md](docs/M7-gate-report.md)，真实模型跑批见 [docs/M7-real-model-eval-report.md](docs/M7-real-model-eval-report.md)）；M8 记忆重构已交付待签字（2026-11-29，见 [docs/MEM-refactor-delivery.md](docs/MEM-refactor-delivery.md)）；2026-12-01 移除 `docs/adr/`（commit `ef0de3d`，历史 ADR 归档于 git `682eb7b`）；**M9（统一 Supervisor-Subagent 架构与纯 Web 化）总门禁已通过并关闭（2026-12-02，用户授权自主验收，证据见 [docs/M9-gate-report.md](docs/M9-gate-report.md)），纪律 v4.1**。
