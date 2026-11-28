# M7-10 交付记录：Pi 原生 Compaction 接入与治理收口

> 状态：**已签字通过（2026-11-28）**。本包在 [M7-9](M7-9-delivery-record.md)（`R-MEM-07` 纪律修订 / [ADR 0015](adr/0015-r-mem-07-native-compaction-governance.md)）签字通过后正式实施：完成 `src/core/harness/compaction.ts` 治理底座，在 `scout` 与 `tui` 启用 Pi 原生 compaction，为未启用 profile 补全自动+手动双关，移除旧 `compactMessages()` 并完整保留 `estimateTokens`/`estimateMessageTokens`，通过 8 类离线门禁测试与全仓隔离回归。**本包未勾选 M7 总门禁，亦未新建 `docs/M7-gate-report.md`。**

## 1. 基线与范围

- 前置基线：`main` @ `9a6ef65cc5467773cfe64fe5204f6d8451e827e1`（M7-9 签字提交，干净工作树；`git status --short` 为空）。
- 治理依据：[CODING-DISCIPLINE.md](../CODING-DISCIPLINE.md) v3.2（严守 §1.1 四段式、§16 简洁纪律、`R-CHG-04` 400 行上限与三条红线）、[记忆纪律分册](discipline/memory.md) `R-MEM-07` / `§17.1` 与 [ADR 0015](adr/0015-r-mem-07-native-compaction-governance.md)。

### 白名单与修改前 SHA-256（实触 18 文件，其余 2 个预留白名单文件经核无需改动）

| # | 文件 | 操作 | 修改前 SHA-256（基线 `9a6ef65`） |
|---|---|---|---|
| 1 | `src/core/harness/compaction.ts` | A | —（新建，386 行） |
| 2 | `src/core/harness/model-runtime.ts` | M | `91C4FAD02EA3660CEC22DAEBC111DAC75278FBA1536C9B0F21E5E6B913841834` |
| 3 | `src/core/harness/structured-turn.ts` | M | `868D352FC98946A9A63B8FE19DF71E4AF0CC43F11E142C7FECD892D62F1A7F67` |
| 4 | `src/core/context-budget.ts` | M | `9C64DA86C8E7CF325745214E3056F58871BBF7856B76A86FBAC97B28C957FBA5` |
| 5 | `src/core/constants.ts` | M | `FE5491C806FB1E5072094BA9DBD0D02825838CFEE7E6D0757EAA70B68F468B25` |
| 6 | `src/pipelines/rihua/constants.ts` | M | `9B2BB6E3267444F657CD172DB91ED94C8B496DC5A307E3F7994651FCC5D96638` |
| 7 | `src/pipelines/rihua/nodes/scout.ts` | M | `CFDFB04CA92592FBAF6A22383D70AE828A8A35593EFC162AEB3E887E89DED4BB` |
| 8 | `src/pipelines/chatbi/nodes/query.ts` | M | `58E30A1DA6294B8307AF2D5B9A420B3064D0F69AD4EB3C58A645A3127C2E3D35` |
| 9 | `src/tui.ts` | M | `8F7E26142D0F1C793F1219FD66C3198D73ED81BC25233638678DA6B181F18CE2` |
| 10 | `tests/harness/compaction.test.ts` | A | —（新建，7 个套件用例覆盖 8 类门禁场景） |
| 11 | `tests/context-budget.test.ts` | M | `77FC68D08EA4BC2F899102F9DDA16785661FE72962BC49E828A34283FE885462` |
| 12 | `tests/scout.test.ts` | M | `58CC7A4A4308480C975B4B708AE2294AB7B9D48CF73BDEDD2A2781943ADD5A0B` |
| 13 | `tests/tui.test.ts` | M | `447ECC748F08014B9BA792CF7F9D1A9903185BC1C39D779C77B82743D43F9777` |
| 14 | `docs/rihua-agent-architecture.md` | M | `30125CF810AE16F1DC95617200049704D40E5EFA40345461E2DB45137F117599` |
| 15 | `AGENTS.md` | M | `9843D1339F4F75A691479C482A70A4DC7187E7CFF3D24082FA096C6990FFC715` |
| 16 | `CODING-DISCIPLINE.md` | M | `B16728F24CED02AA9D2037F4D17891B0DC1EEC1D7D40D33E74FD9C2DE933F571`（保持 400 行） |
| 17 | `docs/agh-pi-sdk-refactor-plan.md` | M | `C0753236CB6B73EF6AFD255F937739B003828E5EE2076EA1AA597B7C6F6D01BD`（被 `.gitignore:15` 忽略） |
| 18 | `docs/M7-10-delivery-record.md` | A | —（新建，本文件） |

## 2. 已改

### (1) S1：核心 Compaction 底座与双关守卫（零业务词）
- 新建 [src/core/harness/compaction.ts](../src/core/harness/compaction.ts)：
  - `resolveCompactionSettings`：按 `reserveTokens = Math.max(0, Math.floor(contextWindow - policy.triggerTokens))` 从集中常量阈值换算 Pi 设置，避免 `HARNESS_CONTEXT_WINDOW = 1_000_000` 下沿用 SDK 默认 16k `reserveTokens`；
  - `findToolPairingViolation` / `isLatestUserInputInDiscardZone` / `checkCompactionBudgetReady` / `injectAnchorIntoSummary`：纯函数校验工具调用配对（拒绝未完成或被切点拆散的 `toolCall`/`toolResult`）、最新用户输入丢弃风险、预算准入（wallclock / overrun / `llmCalls` / `tokens`）与幂等锚点注入；
  - `createCompactionDisabledExtension`：统一注册 `session_before_compact → { cancel: true }`；
  - `createCompactionGuardExtension`：在 `session_before_compact` 拦下不安全或超预算压缩（零底层调用、零伪造账本行），在 `context` 钩子把业务确定性锚点（及多轮压缩切出时的最新用户输入）重挂载到 `compactionSummary` 头部。
- [src/core/harness/model-runtime.ts](../src/core/harness/model-runtime.ts#L46-L47)：导出 `HARNESS_CONTEXT_WINDOW` 与 `HARNESS_MAX_TOKENS`。
- [src/core/harness/structured-turn.ts](../src/core/harness/structured-turn.ts#L95-L128)：`createHarnessSettingsManager` 支持可选 `compaction` 配置（默认仍 `{ enabled: false }`），并在 `runHarnessStructuredTurn` 挂载 `createCompactionDisabledExtension()` 完成结构化节点双关。
- [src/pipelines/chatbi/nodes/query.ts](../src/pipelines/chatbi/nodes/query.ts#L55)：为 ChatBI `query` 挂载 `createCompactionDisabledExtension()` 完成双关。

### (2) S2：Scout 与 TUI 启用 Pi 原生 Compaction
- [src/pipelines/rihua/constants.ts](../src/pipelines/rihua/constants.ts#L18-L21)：集中定义 `SCOUT_COMPACT_TRIGGER_TOKENS = 32_000`、`SCOUT_COMPACT_KEEP_RECENT_TOKENS = 8_000`、`SCOUT_MAX_OUTPUT_TOKENS = 4_096`（删除对旧 `SCOUT_CONTEXT_MAX_TOKENS` / `SCOUT_COMPACT_KEEP_TURNS` 的重导出）。
- [src/pipelines/rihua/nodes/scout.ts](../src/pipelines/rihua/nodes/scout.ts)：移除 `session.setAutoCompactionEnabled(false)` 与 `transformContext` 中旧 `compactMessages()`（不再写伪状态转移 `context.compacted`）；装配原生 compaction settings 与 `createCompactionGuardExtension`（重挂载命题/品类/目标条数/实时已入库评论条数与最近摘要）；显式传入 `requestedMaxOutputTokens: SCOUT_MAX_OUTPUT_TOKENS` 防止按 128k 预扣吃光预算；启用 1 次 Agent/摘要重试（锁死 `provider.maxRetries = 0`）；预算不足阻断时设置 `budgetDegraded = true`，保留已落盘 `raw/reviews.jsonl` 并返回 `status: 'degraded'` + `gaps[]`。
- [src/tui.ts](../src/tui.ts)：集中定义 `TUI_COMPACT_TRIGGER_TOKENS = 64_000`、`TUI_COMPACT_KEEP_RECENT_TOKENS = 16_000`；移除旧 `createCompactionGuard()`，在 `AgentSessionRuntime` factory 中装配 `createCompactionGuardExtension`（开启 `preserveLatestUserInput: true` 与只读 profile 锚点），确保手动 `/compact`、自动触发及 `/new`、`/fork` 会话替换均走同一预算包装器与守卫。

### (3) S3：清理旧压缩实现并完整保留估算器
- [src/core/context-budget.ts](../src/core/context-budget.ts)：移除 `compactMessages` 与 `Compaction` 接口，完整保留 `estimateTokens` 与 `estimateMessageTokens`；
- [src/core/constants.ts](../src/core/constants.ts)：移除旧 `SCOUT_CONTEXT_MAX_TOKENS`、`SCOUT_COMPACT_KEEP_TURNS`；
- [tests/context-budget.test.ts](../tests/context-budget.test.ts)：移除 `compactMessages` 测试块，完整保留 `estimateTokens` / `estimateMessageTokens` 单测。

### (4) S4：8 类离线门禁测试与文档同步
- 新建 [tests/harness/compaction.test.ts](../tests/harness/compaction.test.ts)（7 个测试组覆盖 8 类门禁场景：阈值换算与未启用双关、`threshold` 触发与确定性锚点/脱敏 trace/独立入账、`overflow` 触发与自动恢复 + 手动 `session.compact()`、`split-turn` 多段请求与 `summarization_retry_scheduled` 各自落 `requests.jsonl`/`ledger.jsonl`、前置及二道预算拦截零底层调用、单轮与多轮最新用户输入保护、`toolCall`/`toolResult` 配对完整性校验与拦截）；
- 更新 [tests/scout.test.ts](../tests/scout.test.ts#L396-L561)（3 条端到端用例覆盖原生 threshold compaction + 锚点 + 入账、预算不足保留已落盘产物降级收尾、断点续采恢复）与 [tests/tui.test.ts](../tests/tui.test.ts#L484-L586)（3 条用例覆盖 TUI 原生压缩计量、简短单轮保护、预算不足与 `/new` 会话守卫）；
- 同步 [docs/rihua-agent-architecture.md](rihua-agent-architecture.md#L355-L370) §8.4、[CODING-DISCIPLINE.md](../CODING-DISCIPLINE.md)（升至 `v3.2`，严格保持 400 行，M7 总门禁保持 `[ ]` 未勾选）、[AGENTS.md](../AGENTS.md#L17) 与本地 [docs/agh-pi-sdk-refactor-plan.md](agh-pi-sdk-refactor-plan.md)。

## 3. 发现未改 / 砍过什么

### 发现未改
1. **`src/core/harness/request-budget.ts` & `tests/harness/agent-session-retry.test.ts`**：经核 `agent-session.js:2305` 原生把 `this.agent.streamFunction` 传给 `compact()` → `completeSummarization()`，现有 `wrapAgentStreamWithBudget` 与 `onBudgetRejected` 已无缝覆盖全部摘要请求及 retry，无需修改。
2. **`src/core/routing.ts`**：该节点不对外暴露 `session` 实例且遵守 `R-NOD-01` 单次分类、无工具不触发超长上下文，`settingsManager` 已默认 `compaction.enabled = false`；未超出白名单改动。
3. **`src/core/types.ts`、`src/core/inspect.ts`、`src/panel/ui/story.ts`**：保留 `TraceCompactionSourceSchema` 中的 `'deterministic'` 枚举、`events.jsonl` 的 `'context.compacted'` 读取分支与 `story.ts` 对应展示逻辑，兼容 M7-10 前历史任务产物。
4. **`src/core/session.ts`**：跨任务业务会话（`conversation.jsonl` 的 `harness.turn`）按 `R-MEM-07 §17.1 #1` 永久保持确定性代码，未触碰。
5. **未运行真实模型或修改 `evals/` / `data/` / `package.json` / `pnpm-lock.yaml`**：零新增依赖、零出网。

### 砍过什么（§16 / `R-SIM-09`）
- **砍掉额外抽象层或独立摘要模型选择器**：摘要请求直接复用节点当前 `session.agent.streamFunction` 与 `VirtualModel`，不新增独立配置插槽（`R-SIM-02`）。
- **砍掉对 `context.compacted` 的双写**：Scout 切换原生 compaction 后只写 `trace.jsonl`（`pi_native`），不再向 `events.jsonl` 写伪状态转移。
- **砍掉多轮工具场景的一刀切取消**：仅对单轮简短会话或无回复当前输入直接取消；多轮切出时在 `context` 钩子确定性重挂载最新输入，避免死锁 `overflow`。
- **不提前新建 `docs/M7-gate-report.md` 也不勾选 M7 总门禁**：留待 M7-10 门禁签字后统一核对收口（`R-FLOW-05`）。

## 4. 验收命令与实测结果

| 命令 / 检查 | 实测结果 |
|---|---|
| `pnpm typecheck`（`tsc --noEmit`） | 退出码 `0` |
| `pnpm lint`（`eslint .`） | 退出码 `0` |
| `pnpm test`（`vitest run`） | 退出码 `0`；`Test Files 61 passed (61)`，`Tests 504 passed (504)`，`Duration 48.53s` |
| `pnpm panel:build` | `✓ built in 1.09s`（118 modules） |
| `git diff --check` | 退出码 `0` |
| `(Get-Content CODING-DISCIPLINE.md -Encoding UTF8).Count` | `400`（严格 `<= 400`） |
| 三条红线与 `R-ENV-06` 静态扫描 | `src/core` 仅既有 26 行命中（`llm-provider.ts,pipeline.ts,routing.ts,types.ts`，`compaction.ts` 与本次改动 0 新增）；跨流水线 import `0`；`pi-*` 内部 `/dist/` import `0` |
| 离线 CLI 串联与 TUI `--print`（`runId=4e107f6acb44`，已清理） | `dev` → `state=DONE`；`chatbi` → `state=DONE status=ok`；`ask` → `kind=chatbi confidence=0.80`；`usage` → 3 轮任务 / LLM=12 / tool=8 / 559ms；`tui --profile chatbi\|rihua --dry-run --print` → 退出码 `0` |
| `EVAL_RUN_ID=m7-10-4e107f6acb44` 隔离评测（已清理并还原 `_memory`） | `eval:compare --dry-run` → A=DONE(100.0%, 12/12)、C=DONE(100.0%, 12/12, LLM=7, tool=2)；`eval:memory --dry-run` → 冷/热均 DONE(LLM=8)，审计 3 行；`eval:chatbi --dry-run` → 50 题通过（answer 31/31 100%） |
| 最终文档链接、格式与白名单复验 | `REL_LINKS=108 MISSING=0`；5 份修改/新建文档均 `crlf=0`、行尾空格 `0`；白名单外（含 `request-budget.ts`、`session.ts`、`routing.ts`、`evals/`、`package.json`）零改动 |
