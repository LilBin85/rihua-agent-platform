# M7-4 交付记录：Structured turns + VirtualModel + 意图路由账本统一

> 状态：实现与集成已完成，本地自动化验收结果见 §4。没有调用真实模型、远端 API、`eval:*` 或产出正式业务报告；合并 `main` 后的最终提交 SHA 见 §5 占位回填。

## 1. 基线与范围

- 前置基线：`main` @ `aea619029bf21153bf787c54589787a3fac31c35`（`aea6190`）
- 治理前置：用户已签字通过 M7-3（rihua Scout AgentSession 迁移），并批准 M7-4 两项测试扩包：`tests/fault-injection.test.ts`（`harness-core` 侧保持生产 `NODE_BUDGETS.plan.llmCalls = 3` 不变，断网 4 次退避用例显式传 `llmCalls: 4`）与 `tests/chatbi-query-integration.test.ts`（`chatbi-adapt` 侧非 `query` 节点委托 `base.createHarnessRuntime!(context)`）。
- 线性集成工作分支：`m7-4-ready`（基于 `m7-4-core` `422e435efaec3d7867d7e5fda85b3ef692656217` 线性 cherry-pick `m7-4-chatbi` `b300a52774147ff9cd2550a1d5310e8bdd0a15f6`，再合入 `route-ledger` 独占 7 文件）。

### Git 元数据与基线 SHA-256

| 项目 | 记录 |
|---|---|
| 任务包 | M7-4：Structured turns + VirtualModel + 意图路由账本统一 |
| 前置基线 | `main` @ `aea619029bf21153bf787c54589787a3fac31c35` |
| 集成工作分支 | `m7-4-ready` |
| 上游核心提交 | `422e435efaec3d7867d7e5fda85b3ef692656217`（`m7-4-core`，14 文件） |
| 上游 ChatBI 适配提交 | `b300a52774147ff9cd2550a1d5310e8bdd0a15f6`（`m7-4-chatbi`，5 文件） |
| 白名单扩包 | 用户批准：`tests/fault-injection.test.ts`、`tests/chatbi-query-integration.test.ts` |

23 个既有代码/测试文件（及 2 份治理状态文档）在基线 `aea6190` 的 SHA-256：

| # | 文件 | 基线 `aea6190` SHA-256 |
|---|---|---|
| 1 | `src/core/constants.ts` | `D84D8DEE645BC98EABA96154E5BBE49B6CB1276E4EDC40ACF4D45B8CF07214A0` |
| 2 | `src/core/types.ts` | `A1DE3FD5BD56DD17142D32C1196297EAFC6BD6AEB45B312F2C52B3E7D936573E` |
| 3 | `src/core/ledger.ts` | `9AC269FEDAE698A918E0EA4AE391AC9CAB6999E804BA292D995E9DD000AB73B0` |
| 4 | `src/core/llm-provider.ts` | `443FF862D78B65B7473502AEC1A06BC5D894E174849A2BB21256054B797FD0C4` |
| 5 | `src/core/harness/model-runtime.ts` | `53C6742D7E5745FF2A1F222D6D186AF8308B23F11B1E343CE0A85694196390BC` |
| 6 | `src/core/harness/request-budget.ts` | `B0F700493E820CDBED31BE34F4A2BA8BD676637C8780719EE2D56199C4A59E07` |
| 7 | `src/core/harness/structured-turn.ts` | `8F6A0D00290718C2BBD905490EB5F70B41B5E50F0B1CE31E728884160E3C0D98` |
| 8 | `src/core/llm-node.ts` | `CF0545F58B102596FFD4C7BE71BB0B9FFD9019610E7F8ADD7772D532A3DC28A3` |
| 9 | `tests/helpers/fake-llm-provider.ts` | `7BCC8C6A55F1602EFE06626072A77EA80F763D51CB8A11FE4FA5C1A0FD02F000` |
| 10 | `tests/llm-node.test.ts` | `8DDEE8373FDB85BDA3DD69153B5C2363146FFE61B9CCE562E5DB04329545AE68` |
| 11 | `tests/harness/virtual-model.test.ts` | `82B2A7D18844A57849C17FAB2A9E17F7F4E79DD9518508E4AE56A588F192A269` |
| 12 | `tests/harness/agent-session-retry.test.ts` | `33D3D653DA7AE48A1B93B47741499441B0A23704216A5BABD6B9F70E7958807E` |
| 13 | `tests/agent-provider.test.ts` | `CE1A2D7345795D7395C8CC64A05C391B98FABC6E5CE8268B71BF969EE40FA106` |
| 14 | `tests/fault-injection.test.ts` | `6E4DA80FA252609B548AFA98F0805A57D19AF41C8FAA095E311577EB375CFA9D` |
| 15 | `src/pipelines/chatbi/dry-run.ts` | `8A1FBA3C51994EA8B2F7B2B67088F55971B55526C572F0287316AE932F7D36CD` |
| 16 | `tests/chatbi.test.ts` | `3E2E30A128623441DF7C5FA75BA28B2B77C4CBF2776F01C76E0F54866E1A4BFF` |
| 17 | `tests/chatbi-arbitrate.test.ts` | `DE67A8BA343F9F9E6B0EB9F2ADB4370C4597C30BA4D3A564668D51531CFB36CE` |
| 18 | `tests/chatbi-self-correct.test.ts` | `417AB43132AD628C58AC3863CB58D467BD43613C9553DDFCAC5420D94E4369BB` |
| 19 | `tests/chatbi-query-integration.test.ts` | `9C6056DDA8EDA745A25CC9F6CF529BF31458F2CF3E95E62427F841BC5824C693` |
| 20 | `src/core/routing.ts` | `9244C0EDC5C5D66EC93E41D9B2BB8D04FD872B68E137AC0E1A249046E3C93F74` |
| 21 | `src/ask.ts` | `DD685969801A3DF97C5841704359028DDA545E46BF17817295BA6A92B4A8369D` |
| 22 | `src/index.ts` | `BA16AC1493B7EFE73E5B487DE5ABAAC46EDDEE01BFAED29E59B353D7E3EA390C` |
| 23 | `tests/routing.test.ts` | `5A0C8B78C749FA6537629ECB3516A48AE710D86604ADF664028094057CAD2581` |
| 24 | `AGENTS.md` | `B2095250C472F11A0F19ABB3800A1EDFE96300EBEB5F18657DC9CC8541E72A93` |
| 25 | `CODING-DISCIPLINE.md` | `9553E2D05D963B098B60B2C8C09927DE4F89ECAEF36AC11EB3281FE95A701CE3` |

## 2. 已改

### (1) `harness-core`（14 文件）
- `src/core/constants.ts`：新增路由分类单任务预算 `ROUTE_NODE_BUDGET` 与 `ROUTE_MAX_OUTPUT_TOKENS`（零业务词）。
- `src/core/types.ts`、`src/core/llm-provider.ts`、`src/core/ledger.ts`：扩展 `ScoutProvider.createHarnessRuntime(context)` 支持 `isBudgetWarning` 回调并由 `createZhipuProvider` 透传；将 `Ledger` 构造参数 `blackboard` 公开为 `readonly blackboard`。
- `src/core/harness/model-runtime.ts`：规范化瞬态错误流消息以原生触发 Pi SDK Agent-level retry 与 `VirtualModel.route({ reason: 'retry' })`；新增 `resolveHarnessRuntimeBinding` 优先走 `createHarnessRuntime`，仅对未定义的外部测试桩桥接 `provider.chat()`。
- `src/core/harness/request-budget.ts`：`WrapAgentStreamBudgetDeps` 新增 `operationName` 与 `beforeAttempt` 钩子。
- `src/core/harness/structured-turn.ts`：`HarnessStructuredTurnOptions` 新增 `onCallOrBudgetFailure?: 'failed' | 'degraded'`（默认 `'failed'`）；支持假时钟 `Clock.sleep` 退避接管（`baseDelayMs: 0` + `beforeAttempt`）；连续 3 次 Schema 校验失败仍恒返回 `'failed'`。
- `src/core/llm-node.ts`：移除旧 `provider.chat` / `retryWithBackoff` / 同步 `reserve/commit/rollback` 手写实现，统一委托 `runHarnessStructuredTurn({ ..., blackboard: options.blackboard ?? options.ledger.blackboard, onCallOrBudgetFailure: 'degraded' })`。
- `tests/helpers/fake-llm-provider.ts` 及 `tests/llm-node.test.ts`、`tests/fault-injection.test.ts`、`tests/harness/virtual-model.test.ts`、`tests/harness/agent-session-retry.test.ts`、`tests/agent-provider.test.ts`：补充 `requests.jsonl` / `attemptId` / 80% 降档锁死 / 瞬态重试跨阈值降档 / loopback 503 重试 / 保持生产 `NODE_BUDGETS.plan.llmCalls = 3` 下的预算拦截等测试。

### (2) `chatbi-adapt`（5 文件）
- `src/pipelines/chatbi/dry-run.ts`：`createHarnessRuntime(context)` 透传 `node: context?.node ?? 'query'` 至 `provider.chat`。
- `tests/chatbi.test.ts`、`tests/chatbi-arbitrate.test.ts`、`tests/chatbi-self-correct.test.ts`、`tests/chatbi-query-integration.test.ts`：内联测试桩的 `createHarnessRuntime(context)` 在 `context?.node !== undefined && context.node !== 'query'` 时委托非 `query` 节点（如 `understand`、`arbitrate`），`query` 节点维持原有 toolCall 行为。

### (3) `route-ledger` 与集成归档（7 文件）
- `src/core/routing.ts`：移除 `options.provider.chat(...)`，改用 Pi 1.5.2 公开 API（`DefaultResourceLoader`、`SessionManager`、`createAgentSession`）与 `resolveHarnessRuntimeBinding` / `wrapAgentStreamWithBudget` / `createHarnessSettingsManager`；新增 `RouteAccountingContext` 与 `settledInLedger?: boolean`，实现无账本时内存 `SessionManager` 计费、有账本时走 `RequestBudget` 三态落盘且在 `VirtualModel.route()` 抛错或预算拒绝时零派发、零伪造账单。
- `src/ask.ts`：`routeInput` 透传 `accounting` 并返回 `settledInLedger`；`recordRoute` 检查 `options.settledInLedger === true` 或 `ledger.jsonl` 中已存在带 `attemptId` 的 `route` 行，避免重复写账，同时 100% 兼容历史裸 `usage` 单测。
- `src/index.ts`：`bootstrapAsk` 增加 `state.json` 断点续跑幂等检查（`CLARIFYING` 直接返回既有选项、`research`/`chatbi` 直接续跑，零额外模型调用）；实施按需开账（归因/关键词未命中且非 `--dry-run` 时才以当前 `taskId` 打开 `ROUTE_LAYOUT` 与 `Ledger`）；真实模式下模型分类转为 `uncertain` 时在同一个 `taskId` 落盘 `writeRouteClarification` 以保留分类账单。
- `tests/routing.test.ts`：保留全部既有测试，新增 5 项 M7-4 合约测试（`routeInput + recordRoute` 单条带 `attemptId` 账本无双写；低置信与非法 JSON 转 `writeRouteClarification` 保留同 `taskId` 账单；`VirtualModel.route()` 抛错零派发零账单；路由预算耗尽零派发零伪造行；`bootstrapAsk` 断点续跑幂等零模型依赖）。
- `docs/M7-4-delivery-record.md`（新建）、`AGENTS.md`、`CODING-DISCIPLINE.md`（v2.4，严格 `400` 行）：同步 M7-3 签字通过与 M7-4 实现状态。

### 完整 26 项白名单文件清单

| 状态 | 文件 | 归属切片 |
|---|---|---|
| `M` | `src/core/constants.ts` | `harness-core` |
| `M` | `src/core/types.ts` | `harness-core` |
| `M` | `src/core/ledger.ts` | `harness-core` |
| `M` | `src/core/llm-provider.ts` | `harness-core` |
| `M` | `src/core/harness/model-runtime.ts` | `harness-core` |
| `M` | `src/core/harness/request-budget.ts` | `harness-core` |
| `M` | `src/core/harness/structured-turn.ts` | `harness-core` |
| `M` | `src/core/llm-node.ts` | `harness-core` |
| `M` | `tests/helpers/fake-llm-provider.ts` | `harness-core` |
| `M` | `tests/llm-node.test.ts` | `harness-core` |
| `M` | `tests/harness/virtual-model.test.ts` | `harness-core` |
| `M` | `tests/harness/agent-session-retry.test.ts` | `harness-core` |
| `M` | `tests/agent-provider.test.ts` | `harness-core` |
| `M` | `tests/fault-injection.test.ts` | `harness-core`（批准扩包） |
| `M` | `src/pipelines/chatbi/dry-run.ts` | `chatbi-adapt` |
| `M` | `tests/chatbi.test.ts` | `chatbi-adapt` |
| `M` | `tests/chatbi-arbitrate.test.ts` | `chatbi-adapt` |
| `M` | `tests/chatbi-self-correct.test.ts` | `chatbi-adapt` |
| `M` | `tests/chatbi-query-integration.test.ts` | `chatbi-adapt`（批准扩包） |
| `M` | `src/core/routing.ts` | `route-ledger` |
| `M` | `src/ask.ts` | `route-ledger` |
| `M` | `src/index.ts` | `route-ledger` |
| `M` | `tests/routing.test.ts` | `route-ledger` |
| `A` | `docs/M7-4-delivery-record.md` | `route-ledger` |
| `M` | `AGENTS.md` | `route-ledger`（仅状态同步） |
| `M` | `CODING-DISCIPLINE.md` | `route-ledger`（仅状态同步，v2.4，`400` 行） |

## 3. 发现未改 / 砍过什么

### 发现未改
- 保持 `src/pipelines/rihua/constants.ts` 的 `NODE_BUDGETS.plan.llmCalls = 3` 不变，未因旧断网重试测试改大生产节点预算。
- `src/core/routing.ts` 既有注释中原本存在历史背景术语（如 `chatbi`），本次改动严格零新增任何业务词。
- 未触碰 `tests/index.test.ts`、评测脚本、Panel 前端与真实智谱 API。

### 砍过什么
- 遵循 R-SIM-03/05，未在 `core/` 引入新的通用 `AgentSession` 抽象基类或共享 helper 封装 `findLatestAssistantMessage`，`routing.ts` 保持直接单函数实现。
- 未启用 Pi native compaction、未更改 `TIER_CONFIG`、未让 `VirtualModel.route()` 承担业务 Zod Schema 校验。
- `bootstrapAsk` 仅在真实模式且归因/关键词未命中时按需创建 `ROUTE_LAYOUT` 与 `Ledger`，不在关键词命中或 `--dry-run` 路径提前写空 `requests.jsonl`。

## 4. 验收命令与结果

| 命令 / 检查 | 结果 |
|---|---|
| `pnpm typecheck` | 退出码 `0`（`tsc --noEmit` 通过） |
| `pnpm lint` | 退出码 `0`（`eslint .` 通过） |
| `pnpm test` | 退出码 `0`（`Test Files 55 passed (55); Tests 416 passed (416)`，耗时 `43.79s`） |
| `git diff --check aea6190` | 退出码 `0`（无空白或格式错误） |
| `(Get-Content CODING-DISCIPLINE.md).Count` | `400`（严格 `<= 400`） |
| `pnpm dev --topic "调研洗衣凝珠机会点" --task-id m7-4-smoke-rihua --dry-run` | `taskId=m7-4-smoke-rihua state=DONE`；LLM 与 Scout 工具 `requests.jsonl` 与 `ledger.jsonl` `attemptId` 一致（`30` journal 行 / `10` settled） |
| `pnpm chatbi --ask "2025年销量是多少" --task-id m7-4-smoke-chatbi --dry-run` | `taskId=m7-4-smoke-chatbi state=DONE status=ok`；`requests.jsonl` `9` 行（`3` settled），`ledger.jsonl` `3` 行（`understand` / `query` / `query_metric`），`attemptId` 100% 匹配 |
| `pnpm ask --input "2025年销量是多少" --task-id m7-4-smoke-ask --dry-run` | `taskId=m7-4-smoke-ask kind=chatbi intent=chatbi confidence=0.95 method=keyword`；关键词命中零 route 账单，`requests.jsonl` `9` 行（`3` settled），`ledger.jsonl` `3` 行，`attemptId` 100% 匹配 |

## 5. 提交记录

> 已快进合并至 `main` 并回填提交元数据；临时 `tasks/m7-4-smoke-*` 目录已全部清理。

| 顺序 | 分支 / 阶段 | 提交 SHA | 说明 |
|---|---|---|---|
| 1 | `m7-4-core` | `422e435efaec3d7867d7e5fda85b3ef692656217` | 核心底座、结构化节点迁移与 14 文件测试 |
| 2 | `m7-4-chatbi` | `b300a52774147ff9cd2550a1d5310e8bdd0a15f6`（`main` 线性 cherry-pick：`fc3d843982333367cada0638881913c0e376b01b`、`067f40d239265ce7a551276a97282549de6cf75d`） | ChatBI dry-run 与 4 份测试内联桩适配 |
| 3 | `m7-4-ready` | `f37cf5edd30afdc0fc91507133367264f48a4c1f` | 意图路由与集成归档 7 文件收口 |
| 4 | `main` | 快进基线 `f37cf5edd30afdc0fc91507133367264f48a4c1f`；最终 `HEAD` 以 `git rev-parse HEAD` 为准（`docs(m7-4): record delivery commit metadata`） | 最终合并与交付记录回填提交 |
