# M7-7b 交付记录：Codemode / Tool Search + MCP Extension（codemode 曝光）

> 状态：**已签字通过（2026-11-27）**。实现与本地自动化验收完成，验收人在会话内确认签字；未调用真实模型、远端 API、`eval:*`；smoke 使用 `--dry-run` 并已清理临时任务/会话目录。最终合并 `main` 的提交以 `git rev-parse HEAD` 为准。
> 本包范围按 [ADR 0011](adr/0011-m7-7-resequence-and-skill-injection.md) 承接 MCP 顺延，落地口径见 [ADR 0012](adr/0012-m7-7b-codemode-mcp.md)。

## 1. 基线与范围

- 前置基线：`main` @ `7f54eb8b2fc7737776547febfc6cf677c4b071c7`（`7f54eb8`，M7-7a 签字同步提交，干净工作树）。
- 线性工作分支：`m7-7b-codemode-mcp`（从 `7f54eb8` 建出，未创建 worktree）。
- 治理前置：M7-7a 已签字；本包按纪律 §1.1 四段式、§16 简洁纪律与三条红线执行；包序依据 ADR 0011，实现口径依据 ADR 0012。
- 依赖：**未改 `package.json` / `pnpm-lock.yaml`**（`@earendil-works/pi-codemode@1.5.2`、`quickjs-wasi@3.6.2` 本就是 `pi-coding-agent` 的直接依赖，根导出可加载，已实测）。

### 文件级白名单与基线 SHA-256

全部 14 项白名单文件（`7 A + 3 M 源码/测试 + 1 D + 3 M 文档`）与既有文件在基线 `7f54eb8` 的 SHA-256（`Get-FileHash -Algorithm SHA256`）：

| 切片 | # | 文件 | 状态 | 基线 `7f54eb8` SHA-256 |
|---|---|---|---|---|
| S0 | 1 | `tests/harness/codemode.test.ts` | A | —（新建，256 行） |
| S1 | 2 | `src/mcp/client-manager.ts` | M | `41F93CAFDC7365EF671A377617C871BD837FED159587462D1C0363D8542FF8D1` |
| S1 | 3 | `tests/mcp-extension.test.ts` | A | —（新建，392 行） |
| S1 | 4 | `tests/helpers/fake-mcp-transport.ts` | A | —（新建，107 行） |
| S1 | 5 | `tests/fixtures/mcp-stdio-fixture.mjs` | A | —（新建，98 行） |
| S1 | 6 | `tests/mcp-runtime.test.ts` | D | `BB9B15CA6C4D2C9D360D8265E19307634485B256C48F95DB3944B0F3DAD9AA55`（10 例迁入 #3） |
| S2 | 7 | `src/pipelines/rihua/nodes/scout.ts` | M | `A97545386A311EDBC6714809E0C55C0BD1BA9F68BDC0B6D6D435DBF5C071DCBB` |
| S2 | 8 | `src/index.ts` | M | `D3FAE475C5B3918E6CFA0FFD6EE1FD04DCE14BB51CC04C3F82E54C9494095EBD` |
| S2 | 9 | `tests/scout.test.ts` | M | `7B8B8692CB0E50A2DC20BF13B367636B7233BB4C867031A3EEB0E07B4F091D68` |
| S3 | 10 | `docs/M7-7b-delivery-record.md` | A | —（新建，本文件） |
| S3 | 11 | `docs/adr/0012-m7-7b-codemode-mcp.md` | A | —（新建，31 行） |
| S3 | 12 | `AGENTS.md` | M | `B6AD92D29A1DA66657CC2A780DE3004DE6F3F861894A12512A70FD89EC6537B5` |
| S3 | 13 | `CODING-DISCIPLINE.md` | M | `CB345F5D1AFBB21D517DFF0DDF31C7E41D39C306463D96E2DF50E901591273B6` |
| S3 | 14 | `docs/agh-pi-sdk-refactor-plan.md` | M | 被 `.gitignore:15` 忽略，本地文档 |

改动规模：`git diff --stat 7f54eb8` = 13 文件、`+1490 / −365`（含本记录、ADR 0012 与状态同步）。

## 2. 已改

### (1) S0 硬门：Codemode 可行性（`tests/harness/codemode.test.ts`）

在**不改生产代码**的前提下先证明：真实 `AgentSession` + `createCodemodeExtension` + 确定性 provider 下，脚本可 `Promise.all` 批量调用两个自定义工具并串联写工具；断言脚本真的执行（`Script completed`）、两次只读调用与一次写调用都发生、父调用 + 3 次嵌套调用都走同一条 `tool_call` 管线且嵌套带 `parentToolCallId`。
结果：`1 passed`，`290ms`（Windows + Node 24.13 + vitest）。**门禁原文要求"未通过 Windows 测试不得默认启用"，此门先过再接线。**

### (2) S1：`src/mcp/client-manager.ts` 改为 Pi MCP Extension 托管

保留（安全边界不变）：`McpServerSettingSchema`（env/header 只许 `${VAR}`、URL 禁止 userinfo、query 也要引用）、`resolveMcpReferences`、`mcpProcessEnvironment`（系统变量白名单 + 显式变量）。
新增：

- `toMcpServerEntry()`：固定 `exposure: 'codemode'`、`timeout: 10`、`scope: 'extension'`（不落盘）、`source: 'agent-settings:mcpServers'`。
- `createRihuaMcpExtension({ servers, logPath, transportFactory? })`：逐条校验 → 合法条目交 `createMcpExtension({ loadConfig, createTransport, logPath })`；`loadConfig` 覆盖后**不读** `~/.pi/agent/mcp.json` 与 `.pi/mcp.json`。
- `createTransport`：stdio 复用 `mcpProcessEnvironment` + `inheritEnv: false`；http 解析 query/headers 后自建 `StreamableHttpTransport` 且**不传 `authProvider`**（与旧实现一致：无 OAuth、不写 `mcp-auth.json`）。
- `pi.on('tool_result')`：`mcp__*` 结果按已解析凭证值脱敏（命中即不返回 `structuredContent`，使其被丢弃）；`isError` → 固定文案 `MCP 工具调用失败（上游错误内容已隐藏）` 并丢弃 `structuredContent`。
- 静态缺口：非法配置 / 缺环境变量 / 命名空间冲突 → `gaps`，该服务剔除，不阻断任务。
删除：`createMcpToolManager`、`McpToolManager`、`McpClient` 直连与 `listTools` 过滤循环、`toolDefinition`。

### (3) S2：Scout 接线（`scout.ts` / `index.ts`）

- `ScoutToolset` 收成 `{ listReviews }`；新增 `ScoutMcpBinding`（`extension` / `gaps` / `serverNamespaces` / `resourceToolNames`），Scout **不 import `src/mcp`**。
- `extensionFactories: [mcp?, createCodemodeExtension({ models: false, mode: 'on' }), policy]`；`tools: [...list_reviews, save_batch, codemode]`。
- 策略钩子新增：`mcp__*` 按 `pi.getAllTools().annotations` 做只读门（非 `readOnlyHint:true` 或 `destructiveHint:true` → `gaps` + `policy.blocked{mcp_not_readonly}` + `{block:true}`，不预扣）；允许 `codemode` 与三个只读资源工具名；顺序在 MCP 扩展之后，被阻断的调用短路后续钩子。
- 新增 `pi.on('tool_result')`：对非 `list_reviews`/`save_batch` 的工具补 `dispatching` 标记再按 `event.isError` 结算（父 `codemode` 与 MCP 工具由此入账）；结算失败置 `fatalError`，由收尾路径抛出。
- 收尾：`trace.unsubscribe()` → `emit({type:'session_shutdown',reason:'quit'})` → `session.dispose()` → 释放残余预扣。
- 运行后 MCP 缺口：按 `serverNamespaces` 检查注册表里是否出现该前缀的工具，没有则 `MCP <server> 未提供任何可用工具（连接失败或未声明只读）…`。
- `src/index.ts`：`taskId` 上移后构造 MCP 扩展，`logPath = tasks/<taskId>/mcp.log`；删除装配层 `McpToolManager` 与其 `close()`。

### (4) S3：文档

ADR 0012、本交付记录、`AGENTS.md` 阶段状态、`CODING-DISCIPLINE.md`（v2.11，仅状态行与变更记录，严格 400 行）、`docs/agh-pi-sdk-refactor-plan.md` §8.6（本地忽略文件）。

## 3. 发现未改 / 砍过什么

### 发现未改

- `src/panel/server.ts` 仍自带 `mcpServerSchema` / `skills` / `BUILTIN_SKILL_NAMES` 副本（R-LAY-09 禁止 panel import mcp/pipelines），本包未动面板。
- 参数未通过 Pi 契约校验的工具调用，其预扣名额会保留到本次 Scout 结束（`finally` 释放）；这是 M7-2/M7-3 既有语义（保守少给，不会超支），本包未改。
- 连接错误原文不再进 `gaps`（旧实现会带脱敏后的错误串）：ADR 0011 矩阵 #7 要求"运行后按该服务无工具派生 gap"，详情只在 `/mcp` 状态与 `mcp.log`。属有意的行为收窄，不是遗漏。
- `tests/scout.test.ts` 全量并行时仍有偶发 5s 默认超时（M7-5/M7-6 记录过），本包新增用例已显式 30s；未改全局配置。

### 砍过什么（§16 / R-SIM-09）

- **不启用 Tool Search**（`createToolSearchExtension` 未挂）：codemode 曝光下没有 `deferred` 工具需要"加载后声明"；且未注册 `tool_search` 时 SDK 的 `_isActivatable()` 恒拒绝激活 `mcp__*`，这比"挂上再约束"更强的物理保证（ADR 0012 §2）。
- **不用 `mode: 'only'`**：会把直连工具声明从请求中移除，逼 18 个既有 Scout 用例与 dry-run 剧本改为写脚本（二期化）。
- **不用 `pi.registerMcpServer` + 轮询等待**：`loadConfig` 能一次性接管配置且天然屏蔽外部 `mcp.json`，少一处状态同步。
- **不为 MCP 造单独的 policy 扩展**：阻断要写 Scout 的 gaps/账本/trace，回调反转的成本高于在既有钩子里加一个分支。
- **不导出 `sensitiveValues`**：只导出 `redactMcpText`（测试与复用都需要），其余保持私有。
- **不做连接重试/工具表热更新**：ADR 0011 矩阵 #11 列为"新增能力"，本包只在交付记录登记 SDK 原生具备该能力，不额外接线。
- **不给 ChatBI 接 codemode/MCP**：ADR 0008 要求 ChatBI 工具面保持语义层三件套。
- **不迁移历史 `tasks/` 产物**；无数据迁移、无 schema 变更。

## 4. ADR 0011 12 项矩阵逐项证据

| # | 要求 | 本包落地 | 证据 |
|---|---|---|---|
| 1 | env/header/query 只许 `${VAR}`；URL 禁 userinfo | 保留 `McpServerSettingSchema` + 连接前预解析 | `tests/mcp-extension.test.ts` "拒绝明文 env/header…" / "静态缺口：…缺环境变量" |
| 2 | stdio 仅继承白名单环境 | 自建 `createTransport` + `inheritEnv: false` | 集成用例断言子进程返回 `leak=none`（父进程 `ZHIPU_API_KEY` 不可见）与 `token=[REDACTED]` |
| 3 | 非只读工具不得进入工具集 | `codemode` 曝光（不声明）+ `tool_call` 按注解阻断 | 集成用例断言请求 `tools` 不含 `mcp__*`、注册态 `exposure='deferred'`；Scout 用例断言阻断后协议层 `calls=[]` |
| 4 | 工具名 `mcp__<server>__<tool>`，保留名不冲突 | 沿用 SDK `createMcpToolName`/`mcpNamespace`；`list_reviews`/`save_batch` 仍是 Scout 自有工具 | 集成用例工具名 `mcp__fixture__lookup`；Scout 用例 4 次额度含父 `codemode` |
| 5 | 结果对已解析凭证脱敏 | `tool_result` 钩子改写 `content`，命中即丢 `structuredContent` | 集成用例 `token=[REDACTED]`；单测 `redactMcpText`（含 `Bearer <token>` 整段） |
| 6 | 上游 `isError` 正文隐藏 | 固定文案 + 丢 `structuredContent` | 用例 "上游 isError 正文被隐藏为固定文案"（且 `transport.calls=['fail']` 证明真发过请求） |
| 7 | 连接失败 → gaps，不阻断 | 静态缺口在装配期；运行时按"该服务无工具"派生 | 用例 "服务没有可用工具时按运行后事实派生缺口" / "连接失败只体现为…不阻断会话" |
| 8 | 单请求 10s 超时 | 条目 `timeout: 10` → `timeoutMs` | 单测 "映射为 Pi mcpServers 条目…" |
| 9 | `close()` 收尾 | `session_shutdown`（`quit`）→ 扩展关连接 | 集成用例断言 stdio 子进程 PID 在收尾后消失；Scout 用例断言 `transport.closed === true` |
| 10 | 工具预算按 `runId + toolCallId` 预扣/结算一次 | `tool_call` 预扣；`tool_result` 补 `dispatching` 后结算；父 + 嵌套各占一次 | Scout 用例断言 4 条 `type='tool'` 账本行、阻断调用 0 条 |
| 11 | 重连 / 工具表刷新 | SDK 原生具备；本包不额外接线 | 本记录 §3 "砍过什么" |
| 12 | 日志不得落进仓库/用户配置目录 | `logPath = tasks/<taskId>/mcp.log`；仍不读用户 `mcp.log` | 单测/集成用法传入受控 `logPath`；dry-run smoke 断言未创建 `mcp.log` |

## 5. 验收命令与结果

| 命令 / 检查 | 结果 |
|---|---|
| `pnpm typecheck` | 退出码 `0` |
| `pnpm lint` | 退出码 `0` |
| `pnpm test` | `Test Files 57 passed (57)`；`Tests 460 passed (460)`；`38.99s`（基线 457 − 旧 MCP 10 + 新 MCP 9 + codemode 1 + Scout 3） |
| `pnpm panel:build` | `✓ built in 1.10s`（未改 `panel/`，仅防回归） |
| 定向 `pnpm test tests/harness/codemode.test.ts` | `1 passed (1)`，`290ms` |
| 定向 `pnpm test tests/mcp-extension.test.ts` | `9 passed (9)`，`1165ms` |
| 定向 `pnpm test tests/scout.test.ts` | `21 passed (21)`，`5589ms` |
| `git diff --check` | 退出码 `0` |
| `(Get-Content CODING-DISCIPLINE.md).Count` | `400`（严格 `<= 400`） |
| `git diff --name-only 7f54eb8 -- src/core src/panel package.json pnpm-lock.yaml` | 空（`src/core` / `panel` / 依赖零改动） |
| 跨流水线 import / `panel/` import 白名单 | 0 违规（本包未改 `panel/`、未新增跨流水线 import） |

### 离线端到端 Smoke（`--dry-run`，runId `7b259bdd`，已清理）

```text
pnpm dev --topic "调研洗衣凝珠机会点" --task-id m7-7b-rihua-7b259bdd --session m7-7b-7b259bdd --dry-run
  → taskId=m7-7b-rihua-7b259bdd state=DONE
  → events=8, trace=64, ledger=14（与 M7-6 / M7-7a 完全同口径）
  → 产物：analysis / design / memory / raw / review / route / sessions / events.jsonl / trace.jsonl / ledger.jsonl / requests.jsonl / plan.json / final-report.md
  → mcp.log 未创建（dry-run 不建 MCP，Test-Path=False）

CLEANED TASK=False SESSION=False
```

### 关键判据说明

- **工具不声明给模型**：Pi 的 allowlist 不对 `mcp__*` 生效时，MCP 工具照常注册但不激活；`_isActivatable()` 又要求存在 `tool_search`，故本包永不注册 `tool_search` 时 `mcp__*` 物理上不可声明（集成用例断言请求 `tools` 里没有它）。
- **批量收益**：一次 `codemode` 调用内完成 2 页读取 + 1 次入库，只消耗 1 个模型轮次；工具额度仍按 §8.3 计 4 次。

## 6. 提交记录

| 顺序 | 提交 | SHA | 说明 |
|---|---|---|---|
| 1 | `m7-7b-codemode-mcp` C1 | `cf3e0ed4b5c515cd8b67d69a32a37320cde499f5` | `feat(m7-7b): add codemode batch execution and pi mcp extension for scout`（S0 门禁 + S1 模块 + S2 接线与测试，9 文件，+1303/−359） |
| 2 | `m7-7b-codemode-mcp` C2 | `e88ecefedcedaba57cb45c753c0dad11c318cd07` | `docs(m7-7b): record codemode and mcp delivery`（ADR 0012 + 本记录 + 状态同步，4 文件） |
| 3 | `main` | `e88ecef` | 快进合并 `m7-7b-codemode-mcp`（合并基准 `7f54eb8`）并回填交付提交元数据（未 push） |
| 4 | `main` | 本提交 | 签字状态同步提交（`docs(m7-7b): record gate signature`）：记录 2026-11-27 验收人签字通过 M7-7b，并同轮确认设置文件契约层维护包（ADR 0013） |

> 代码与文档分两次提交：C1 单独即可通过 `pnpm typecheck/lint/test`，C2 只动文档与状态行。
>
> **签字时复跑门禁（2026-11-27，`main @ da1eade` + 本次状态同步）**：`pnpm typecheck` / `pnpm lint` / `pnpm panel:build` 退出码 `0`；`pnpm test` = `Test Files 58 passed (58)`、`Tests 468 passed (468)`（含同轮验收的设置文件契约层维护包 8 例）；`git diff --check` 干净；`(Get-Content CODING-DISCIPLINE.md).Count` = `400`。本提交只改 `docs/**`、`AGENTS.md`、`CODING-DISCIPLINE.md`，无代码变更（`git diff --name-only da1eade -- src/` 为空）。

## 7. 遗留与下一步

- 本包完成 M7-7 的 MCP 与 Codemode 部分：**7c = TUI**（`pnpm tui`，届时可回看 progressive disclosure / Pi 原生 skills 段）。
- 未跑真实模型：批量脚本对真实模型的收益（轮次 vs 工具次数）留给 M7-8 全量回归观察；Scout 的工具额度语义未变，不需要改预算表。
- 开 7c 前须按纪律 §1 重新冻结文件级白名单，并复跑 `git status` / 哈希核对基线。
