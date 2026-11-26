# M7-3 交付记录：rihua Scout 迁移到 Pi AgentSession

> 状态：实现完成，自动化验收结果见 §4。没有调用真实模型、远端 API、`eval:*` 或 `pnpm dev`。

## 1. 基线与范围

开工轻量确认：`git status --short --branch` 显示 `## main`，仅有任务包预告的 `AGENTS.md`、`CODING-DISCIPLINE.md` 修改；`git rev-parse HEAD` 为 `f91f4f7694519bdc45694b3101d8457a805735fe`。忽略的本地 `docs/agh-pi-sdk-refactor-plan.md` 未纳入实现或最终 diff。

### Git 元数据

| 项目 | 记录 |
|---|---|
| 任务包 | M7-3：rihua Scout 迁移到 Pi AgentSession |
| 前置基线 | `main` @ `f91f4f7694519bdc45694b3101d8457a805735fe` |
| 工作分支 | `main`（用户 2026-11-26 批准不建临时分支、直接提交） |
| 实施提交 | `cfeb2ef`（`feat(m7-3): migrate rihua Scout to Pi AgentSession`） |
| 提交后 main HEAD | 以 `git rev-parse HEAD` 为准（本记录回填提交见 §5） |
| 白名单扩包 | 用户批准：`AGENTS.md`、`CODING-DISCIPLINE.md` 仅做 M7 状态同步（v2.3） |

实现前四个白名单文件 SHA-256：

| 文件 | SHA-256 |
|---|---|
| `src/pipelines/rihua/nodes/scout.ts` | `5C1B5D0602EF9E43013AE460C771F11147310CA816266069D0CB48C7573E025C` |
| `src/pipelines/rihua/models.ts` | `CDA5B94A3E851239440538BE053A2C6B12BE24BCD60F138AC72C841A1E421093` |
| `tests/scout.test.ts` | `C1919BF178A3E5C410AF051E8D910EA28C6AB9420CC681ADC7D1A3A218F8D71C` |
| `tests/fault-injection.test.ts` | `FCA4184BEA7FBEE60025EAA622F4C30F58006F461D31D6AD6AA627A43864DD14` |

最终变更限于任务包白名单：修改上述四个源码/测试文件，新增本交付记录。经用户 2026-11-26 批准扩包后，另同步 `AGENTS.md` 与 `CODING-DISCIPLINE.md` 的 M7 阶段状态（v2.3，仅状态文字，不含纪律规则变更），并按授权直接在 `main` 提交。未修改共享 core、MCP manager、ChatBI、fixture、package manifest 或其它 Scout 周边测试。

## 2. 已改

- Scout 改用 Pi 1.5.2 根导出的 `createAgentSession`、`AgentSession`、`defineTool`，custom tools 顺序执行；Pi transcript 只用于本次运行。native compaction、Agent retry、provider retry 均关闭。
- provider stream 使用 `provider.createHarnessRuntime({ node: 'scout' })` 与 `wrapAgentStreamWithBudget`。每次模型 dispatch 由 M7-1 wrapper 建立唯一 attempt journal 和账本行；预算拒绝不派发、不伪造成功行。
- 工具先过 Pi schema 和 Scout policy，再 reserve tool attempt、标记 dispatching、执行并按真实结果结算。`list_reviews` 的超时重试每次独立 reserve/dispatch/settle；未执行或准入拒绝不形成成功工具账；账本/准入自身失败会终止本次 Scout，不落账目不完整的成功 checkpoint。只读 MCP 仍通过既有 manager 注入，不启用 Pi MCP Extension。
- `save_batch` 是业务评论写入唯一入口；按 sourceId 去重、先脱敏，再把完整已完成批次写到 `raw/reviews.jsonl`。保留空文件契约。Blackboard JSONL 覆盖写非原子：只承诺完整批次可续采，不承诺半写崩溃恢复。
- 从 raw 重建续采与去重集合；保持 15 轮、单次收尾回合、边际收益公式和 streak、目标条数停止阈值语义。确定性 `compactMessages` 通过 Agent transformContext 保留 brief、最近轮次及工具调用/结果配对。
- dry-run provider 和测试 fake provider 改用确定性 ModelRuntime stream，故障注入不再通过旧 `provider.chat()` 路径执行 Scout。
- 测试临时目录使用 `m7-3-scout-*` ASCII 前缀。

### 白名单文件清单与状态

| 状态 | 文件 |
|---|---|
| `M` | `src/pipelines/rihua/nodes/scout.ts` |
| `M` | `src/pipelines/rihua/models.ts` |
| `M` | `tests/scout.test.ts` |
| `M` | `tests/fault-injection.test.ts` |
| `A` | `docs/M7-3-delivery-record.md` |
| `M` | `AGENTS.md`（用户批准扩包：仅 M7 状态文字） |
| `M` | `CODING-DISCIPLINE.md`（用户批准扩包：v2.3 文档状态 / M7 节 / 变更记录） |

## 3. 发现未改 / 砍过什么

### 发现未改

- Blackboard `writeJsonl` 是覆盖写，不是原子替换。进程若在覆盖写到一半时崩溃，旧批次可能损坏；本阶段不声称可恢复该情况。
- 初始 `git status` 中的 `AGENTS.md` 与 `CODING-DISCIPLINE.md` 用户文档修改保持原样；被忽略的本地 Pi 计划文档也未触碰。
- 未运行真实模型、远端 API、正式任务、评测报告写入或 `pnpm dev`。

### 砍过什么

- 不引入 Pi MCP Extension、额外 checkpoint/transcript 恢复机制、共享 core 改造、通用工具策略框架或新依赖。
- 不把目标采集量改为硬上限，不持久化内存轮次/streak，不声称修复非原子写入。
- 不纳入超出任务包白名单的周边代码和评测。

## 4. 验收命令与结果

| 命令 | 结果 |
|---|---|
| `pnpm typecheck` | 退出码 `0` |
| `pnpm lint` | 退出码 `0` |
| `pnpm test tests/scout.test.ts tests/fault-injection.test.ts` | `Test Files 2 passed (2); Tests 22 passed (22)` |
| `pnpm test` | `Test Files 55 passed (55); Tests 406 passed (406)` |
| `git diff --check` | 退出码 `0` |
| 最终工作区白名单核对 | 实现变更仅 4 个既有白名单文件 + 本交付记录 + 用户批准扩包的两份状态文档；忽略的本地计划文档未跟踪/未触碰。 |

## 5. 提交记录

见下方表；提交后 `git log --oneline` 与 `git status` 结果同步在此。

| 顺序 | 提交 | 内容 |
|---|---|---|
| 1 | `cfeb2ef` `feat(m7-3): migrate rihua Scout to Pi AgentSession` | 4 个代码/测试文件 + 本交付记录 + `AGENTS.md` / `CODING-DISCIPLINE.md` 状态同步 |
| 2 | `docs(m7-3): record delivery commit metadata` | 回填本表提交 SHA 与最终工作区核对 |

