# M7-2 交付记录：ChatBI Query 迁移到 Pi AgentSession

> 状态：已实现并通过本地自动化门禁；代码提交与合入 `main` 状态见下方 Git 元数据。未调用真实模型，未运行会写固定报告路径的 50 题评测。

## 1. Git 元数据

| 项目 | 记录 |
|---|---|
| 任务包 | M7-2：ChatBI Query 迁移到 Pi AgentSession |
| 前置基线 | `main` @ `b45b3a0c56e2cd444778e70e528932f4df50d3e3` |
| 工作分支 | `feat/m7-2-chatbi-query` |
| 实施提交 | `f11c776` |
| 合并后 main HEAD | `fd8f10af9ae373526ea6a0a8136d8c46ed9eb1c6`（M7-2 实现与首份交付记录快进后；本次 HEAD 字段修订另有文档提交） |
| 提交信息 | `feat(m7-2): migrate ChatBI Query to Pi AgentSession` |
| 变更规模 | `19 files changed, 666 insertions(+), 614 deletions(-)`；含 1 项旧 runner 删除 |

开工前 `git status --short --branch` 为 `## main`，`git rev-parse HEAD` 与批准基线一致。M7-0 的 10 个 ChatBI 专属候选 SHA-256 在只读勘察时 `10/10` 匹配；M7-1 已修改共享 `src/core/types.ts` 与 `src/core/llm-provider.ts`，M7-2 从 M7-1 已签字基线继续，没有重做 M7-1。

## 2. 已改

- 将唯一生产查询入口收敛到 `src/pipelines/chatbi/nodes/query.ts` 的 `AgentSession`。使用 Pi 1.5.2 公开 `createAgentSession` / `defineTool` API、内存 `SessionManager` 和确定性零网络 dry-run `ModelRuntime`；native compaction、缓存预热和 Provider retry 关闭，LLM stream 使用 M7-1 `wrapAgentStreamWithBudget`。
- 移除旧 `query-pi.ts` 双轨 runner；CLI、状态机、自纠错与 eval adapter 均调用统一 runner。`QUERYING` 仍最多 6 个 Agent turn，外层 SELF_CORRECT 仍最多 3 轮。
- 工具顺序固定为参数 schema 校验 → policy / 语义预检 → 工具额度 reservation → dispatch marker → 语义执行 → 账本 settle。DuckDB 语义查询在 policy 阶段只编译和校验角色范围，获准后执行同一份已编译查询，避免校验和执行请求不一致。
- 扩展 `requests.jsonl` 与 Ledger：以 `runId + toolCallId` 幂等预留工具额度，使用已有跨进程 task lock、attempt journal 与账务 projection；dispatch 前失败释放 reservation，dispatch 后失败按失败占用结算，恢复确认 owner 已退出后将未知结果记为 `failed` 且不伪造 token/cost；活动或无法确认状态的 owner 保持 fail closed。
- 更新 dry-run runtime、ChatBI 状态机、生产装配、eval adapter 和确定性测试 fixture；将锁文件中已有的 `typebox@1.3.27` 声明为精确直接依赖，没有升级 Pi 包。

### 文件清单

`M`：`evals/chatbi/run.ts`、`package.json`、`pnpm-lock.yaml`、`src/core/ledger.ts`、`src/core/types.ts`、`src/index.ts`、`src/mcp/dw/data-source.ts`、`src/pipelines/chatbi/dry-run.ts`、`src/pipelines/chatbi/nodes/query.ts`、`src/pipelines/chatbi/query-tools.ts`、`src/pipelines/chatbi/state-machine.ts`、`src/pipelines/chatbi/types.ts`、`tests/chatbi-arbitrate.test.ts`、`tests/chatbi-query-integration.test.ts`、`tests/chatbi-query-pi.test.ts`、`tests/chatbi-self-correct.test.ts`、`tests/chatbi.test.ts`、`tests/ledger.test.ts`。

`D`：`src/pipelines/chatbi/nodes/query-pi.ts`。

## 3. 验收证据

| 命令 / 检查 | 结果 |
|---|---|
| `pnpm typecheck` | 退出码 `0` |
| `pnpm lint` | 退出码 `0` |
| `pnpm test --maxWorkers=4` | `Test Files 55 passed (55); Tests 401 passed (401)`；全部为离线测试 |
| `pnpm test tests/chatbi-query-pi.test.ts tests/chatbi-query-integration.test.ts tests/ledger.test.ts` | `Test Files 3 passed (3); Tests 31 passed (31)` |
| `git diff --check main` | 退出码 `0` |
| `pnpm chatbi --ask '2025年销量是多少' --task-id m7-2-chatbi-55dc3894aaa04df39b4731fefa9231cb --dry-run` | `state=DONE status=ok`；账本为 understand LLM 1 条、query LLM 1 条、query tool 1 条，均零 token / 零成本 |
| Pi 1.5.2 顺序核验 | 本地 AgentSession 确认无效参数不触发 `tool_call` 或 `execute`；policy block 触发 hook 但不执行。`tests/chatbi-query-pi.test.ts` 现含 schema 无效、裸 SQL、语义拒绝、额度耗尽、混合批次和派发标记故障回归 |
| 裸 SQL 原缺陷复现 | 加入 ledger 断言后，旧 runner 用例红灯：语义工具调用数为 0，却有 6 条 `status=ok` 工具账；迁移后定向测试通过且拒绝路径工具成功账为 0 |

## 4. 发现未改

- 没有运行 `pnpm eval:chatbi`：脚本当前写固定文件 `evals/results/chatbi-dry-run.md`，不属于本包获准的隔离评测运行；真实评测亦未获本轮授权。
- 没有修改 golden / 题集、`events.jsonl` schema、业务 session、Trace/Panel、MCP 扩展、Rihua 或数据模型。没有调用真实模型或远端 API。
- Pi 在 `tool_execution_start` 早于参数 schema 校验。该事件仅用于裸 SQL 拒绝审计；工具额度只在 schema 校验后的 `tool_call` hook 预留，不把 start 当作已执行账。

## 5. 砍过什么

- 删除 `query-pi.ts` 旧 pilot runner，避免双轨生产路径；不新增 runner 开关或永久 legacy fallback。
- 不新建通用 policy、预算或恢复框架，直接扩展 M7-1 已有 request journal、task lock、Ledger 和共享 accounting projection。
- 不纳入 50 题评测输出隔离、Trace、session migration、Codemode、Tool Search、Skills、MCP Extension、TUI 或 native compaction；这些能力不属于 M7-2。
