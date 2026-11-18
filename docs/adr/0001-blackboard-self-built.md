# ADR 0001：blackboard 由项目自写，而不是强依赖 pi-durable

- 状态：已采纳（2026-11-18，M2-9 归档；依据纪律 §14 裁决 #1）
- 决策者：人工门禁验收者；执行：编码 agent
- 相关文档：[platform-blueprint.md](../../platform-blueprint.md) §2、[rihua-agent-architecture.md](../../rihua-agent-architecture.md) §8、[CODING-DISCIPLINE.md](../../CODING-DISCIPLINE.md) 第 14 章裁决 #1

## 背景

架构文档 §2/§8 原写「blackboard / 断点续跑 / 成本账本由 pi-durable 托管」，蓝图 §2 又把 `blackboard` 划进 `core/`。M1 开工前实测 npm registry：**`pi-durable` 这个包不存在**（真实包为 `@earendil-works/pi-agent-core`、`pi-ai`、`pi-mcp`、`pi-codemode`）。因此「托管给 pi-durable」在实现层无处落地，必须给出替代方案。

同时 blackboard 承担的是**落盘语义**而不是能力封装：任务目录布局、单写者写区、幂等键 `task_id+node+round`、断点续跑、事件日志与账本分离（裁决 #10）。这些语义是评审会逐行看的核心叙事，不适合藏在第三方实现里。

## 选项

| 选项 | 优点 | 代价 | 结论 |
|---|---|---|---|
| A. 等 pi-durable 发布后再做 | 与架构原文一致 | 阻塞 M1；发布时间不可控；核心叙事延期 | 不采用 |
| B. 用通用 checkpoint 库（如 LangGraph checkpoint / 自建 SQLite） | 成熟、支持并发 | 引入新依赖与数据格式；任务目录不再是可读的 JSON/JSONL，评审成本上升；与 `tasks/` 目录契约冲突 | 不采用 |
| C. 项目自写 `blackboard.ts`，pi-durable 若选用只做 checkpoint 适配层 | 零新增依赖；落盘语义可单测；目录即文档；与 M3 机械搬运节奏一致 | 需要自己维护幂等/续跑逻辑（约 160 行） | **采用** |

## 决定

**自写 blackboard**，落在 `src/pipelines/rihua/blackboard.ts`（M3 机械搬运到 `core/`）：

1. 主机职责：目录布局（`plan.json` / `raw/` / `analysis/` / `design/` / `review/` / `ledger.jsonl` / `events.jsonl` / `state.json`）、单写者 `pathFor`、JSON/JSONL 读写、事件与账本分文件；
2. 幂等与续跑语义由状态机组合 checkpoints 实现（键 `task_id+node+round`）；
3. 不引入 pi-durable 依赖；若未来需要 checkpoint 适配，只做薄适配层，不改 blackboard 契约；
4. `tasks/` 保持 gitignore 的运行期产物（裁决 #6）。

## 后果

**正面**：

- 零新增依赖，`tasks/<id>/` 全部是人类可读的 JSON/JSONL，面试官可以逐行核对（与「逐行答辩」目标一致）；
- 断点续跑、幂等、账本行数 == 调用次数等判据都能用纯文件断言，测试不需要 mock 数据库；
- M3 的 `core/` 机械搬运只需 `git mv` + 改 import 路径，没有外部数据格式迁移。

**负面**：

- 幂等/续跑逻辑自己维护，出错就是评审问题（已用 `tests/blackboard.test.ts`、`tests/state-machine.test.ts`、`tests/rework.test.ts` 覆盖）；
- 多进程并发写不支持（架构 §9.6 已声明演示期单进程）；
- 没有自动 checkpoint 历史/回滚能力，只保留"当前 + 各节点 checkpoint"；返工历史靠按轮次命名的产物文件保留。
