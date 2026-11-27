# M7-6 交付记录：Pi trace.jsonl 采集、双事实源快照与面板时间线

> 状态：已签字通过（2026-11-27）。实现与本地自动化验收已完成；未调用真实模型、远端 API、`eval:*`；smoke 全部使用 `--dry-run` 并已清理临时任务/会话目录。最终合并 `main` 的提交以 `git rev-parse HEAD` 为准。

## 1. 基线与范围

- 前置基线：`main` @ `f5d91b87ff9f96fa14de5f9eee122662ed27acb7`（`f5d91b8`，干净工作树）。
- 门禁签字：用户已于 2026-11-27 在会话内确认签字通过 M7-6（本记录为其交付证据）。
- 线性工作分支：`m7-6-trace`（从 `f5d91b8` 建出，未创建额外 worktree）。
- 治理前置：用户已签字通过 M7-5；本包按 `CODING-DISCIPLINE.md` §1.1 四段式、§16 简洁纪律与三条红线执行；分包依据 `docs/agh-pi-sdk-refactor-plan.md` §5.2/§5.6/§8.5/§8.6。
- Pi SDK 锁定 `1.5.2`；未新增/升级依赖，未改 `package.json` / `pnpm-lock.yaml`。

### Git 元数据与基线 SHA-256

全部 28 项白名单文件（`3 A + 25 M`）及既有 25 个文件在基线 `f5d91b8` 的 SHA-256（`Get-FileHash -Algorithm SHA256`）：

| 切片 | # | 文件 | 状态 | 基线 `f5d91b8` SHA-256 |
|---|---|---|---|---|
| S1 | 1 | `src/core/constants.ts` | M | `9E976D8991B54938E23E40C5678BECA0C22ABC8D07659AB0E2145688075A9D65` |
| S1 | 2 | `src/core/types.ts` | M | `BDAC968EF1872794C9DC645391110D2191B0E5DE65F6B501BCDB02D4A74F7DB0` |
| S1 | 3 | `src/core/blackboard.ts` | M | `FA9D1DDE8AA05D952A1172CB4195DA10F5DDD0A5C31E5EC24AD5FCD177D40F9B` |
| S1 | 4 | `src/core/harness/trace-recorder.ts` | A | —（新建） |
| S1 | 5 | `tests/blackboard.test.ts` | M | `95DBB570969DDF06488E7ADCBECE9E7E2D41CCB5FBE8E004C77273F2BB9D9135` |
| S1 | 6 | `tests/harness/trace-recorder.test.ts` | A | —（新建） |
| S2 | 7 | `src/core/harness/request-budget.ts` | M | `D09D4810DB6B8FDF7FE8CB60D6745AE23944F1EAD89C74B517FE0CC5E1480488` |
| S2 | 8 | `src/core/harness/structured-turn.ts` | M | `9512E70338891A654CCCC9AE16B4B5E25F48E7656715FF80623B9EE902B5DD10` |
| S2 | 9 | `src/core/routing.ts` | M | `AAAEEB315481C7B334AF63638F1CFDA7A2356D58FDCFA1D796A10B60AC7279EA` |
| S2 | 10 | `src/pipelines/chatbi/nodes/query.ts` | M | `094208FBD064D946AAE67A817228215843DBBFC85218107618D4A4AA3A2EF0D4` |
| S2 | 11 | `src/pipelines/chatbi/query-tools.ts` | M | `DA9386282758B93A89A3CBE8F60D2EBDCDD44D472B06630E59897DC91EFCFE90` |
| S2 | 12 | `src/pipelines/rihua/nodes/scout.ts` | M | `56C3C1EC4CC0650E8E736E23E9D75B9D34E0683E32334BDE918FBB62EF6308B1` |
| S2 | 13 | `tests/harness/request-budget.test.ts` | M | `5D855E8738876E052937CBC61582CEE3223ABCA0BA8815BF41DE294681A6FD9A` |
| S2 | 14 | `tests/chatbi-query-pi.test.ts` | M | `66A250B589F463114F37218C61EF274CFF3B6BE14D78D98E637EA3E8F45CEF7D` |
| S2 | 15 | `tests/scout.test.ts` | M | `6C0945DA97036FB620BEFBD1583B4150FBEA7ED45BEAA55415D0B46B9A91C49B` |
| S2 | 16 | `tests/routing.test.ts` | M | `D718EBF30AE682F3E798B0604F030EF4A6197E9FDF414A538052EF589483CF6C` |
| S3 | 17 | `src/core/inspect.ts` | M | `EF35AB996F60FB8E7D0058A617BE233167B245C88D533D172924199E3787A5CE` |
| S3 | 18 | `src/panel/server.ts` | M | `6425BEA0CDD804A59FB3177D0713F38AA0C577B0C10AEEAD4B807A1496EAEA3C` |
| S3 | 19 | `src/panel/ui/api.ts` | M | `B60A53B87ED5F07EC13C53A9C1DD50B02DA689A7B8F8183888C3CC7592F6A8BD` |
| S3 | 20 | `src/panel/ui/story.ts` | M | `0A5AB6E3BAB297D0E1E9EFDC3408CD8A103716BA15FB94FCA72DAD0464839A95` |
| S3 | 21 | `src/panel/ui/App.tsx` | M | `B001D01B8A91424A536936F6AB6F669B797262EE86706E60D949CE3AE55EA857` |
| S3 | 22 | `src/panel/ui/styles.css` | M | `49AF8420E39E1C760891B69E461BC2D9D488583CB6FA36CE7DA284E5F6F79016` |
| S3 | 23 | `tests/inspect.test.ts` | M | `8290CDB9E0DA62517A64728A708DEFF27AC432CF68103F7B1D0E9DBC9BA9B9B4` |
| S3 | 24 | `tests/panel-server.test.ts` | M | `D7866689D0AB211CC6EF4E04F74A39DFAFCC058B6D1358D336F525FC15A8A179` |
| S3 | 25 | `tests/panel-story.test.ts` | M | `2101DD1D367931C07AF48D5EE2BE6A026BC4FBCA71A22B48BF39FEBFE6C8B42F` |
| S4 | 26 | `docs/M7-6-delivery-record.md` | A | —（新建） |
| S4 | 27 | `AGENTS.md` | M | `5EBE2403D8F4819DAB68BDB84C4FB0126F57E21DDE222D89F7C19D56B0905EA4` |
| S4 | 28 | `CODING-DISCIPLINE.md` | M | `7EC62BC17D7AD98EA69E53933BA3E22269A000CAB3200910085A0F86AE573B56` |

## 2. 已改

### (1) S1 + S2：`trace-core` 与 `trace-runtime-nodes`（16 文件，Commit C1 `bee451b`）

- `src/core/constants.ts`：新增 `TRACE_FILE = 'trace.jsonl'`。
- `src/core/types.ts`：新增 `TraceBaseSchema`、`TraceEntrySchema`（`schemaVersion: 1`，14 种全小写点分 `kind`：`agent.start|end`、`turn.start|end`、`message.end`、`tool.start|end`、`policy.blocked`、`request.start|end|blocked|retry`、`compaction.start|end`）及 `TraceEntry`；严格 allowlist，不含 prompt/message 正文、thinking、raw tool args/result、compaction summary 或实付费用。
- `src/core/blackboard.ts`：公开 `readonly taskId: string`，新增 `tracePath`、`appendTrace`、`readTraceEntries`（无写入不建空文件）；既有 `appendEvent`/`appendLedgerLine`/`saveState` 原样不变。
- `src/core/harness/trace-recorder.ts`：纯函数模块（仅导入 Pi 公开根入口），实现 `summarizeToolArgs`、`measureResultBytes`、`measureMessageSummary`、`sanitizeTraceReason` 与 `attachSessionTraceRecorder`（1-based `turnIndex`、`parentToolCallId` 映射、`blockedCallIds` 防双写与 Schema 拦截兜底、忽略流式噪音事件）。
- `src/core/harness/request-budget.ts`、`structured-turn.ts`、`routing.ts`、`pipelines/chatbi/nodes/query.ts`、`query-tools.ts`、`pipelines/rihua/nodes/scout.ts`：
  - 请求准入/派发/结算/预算拦截分别写入 `request.start`/`request.end`/`request.blocked`（`attemptId` 与 `ledger.jsonl` 一致，预算拒绝零 ledger 行、不侵入短锁区间）；
  - `structured-turn`、`routing`（`accounting !== undefined`）、`query`、`scout` 全部挂载 `attachSessionTraceRecorder` 并在 `finally` 取消订阅；
  - `chatbi/nodes/query.ts` 同步由 `SessionManager.inMemory` 改为 `ledger.blackboard.sessionFileFor('query', round, runId)` + `SessionManager.open` 落盘节点 transcript；
  - `query-tools` 与 `scout` 各策略/额度拦截分支写入 `policy.blocked`，`scout` 确定性压缩保留既有 `context.compacted` 事件同时写 `compaction.start|end` 轨迹。
- 测试：`tests/harness/trace-recorder.test.ts`（新建）及 `tests/blackboard.test.ts`、`tests/harness/request-budget.test.ts`、`tests/chatbi-query-pi.test.ts`、`tests/scout.test.ts`、`tests/routing.test.ts` 补齐 allowlist、嵌套 ID、阻断审计与 `events.jsonl`/`ledger.jsonl` 隔离回归。

### (2) S3：`trace-inspect-panel`（9 文件，Commit C2 `5bf75d0`）

- `src/core/inspect.ts`（零业务词）：
  - `TaskSnapshot` 新增 `trace: TraceEntry[]` 与独立坏行计数 `traceSkippedLines: number`（原 `skippedLines` 公式不变，老任务无 `trace.jsonl` 返回空数组且不回写）；
  - 新增 `NodeSessionMeta` 与纯只读 `readTaskSessions(rootDir, taskId)`：校验 `taskId` 边界与 `state.json`，`lstatSync` 拒绝 symlink/非普通文件，逐行安全 `JSON.parse` 统计元数据（不调用 `SessionManager.open`，不返回任何消息/摘要正文或宿主绝对路径）；
  - `readArtifact` 原样保留对 `sessions/**` 的 `ArtifactPathError`（HTTP 400）。
- `src/panel/server.ts`：
  - `changeToken(taskDir)` 扩展监控 `[STATE_FILE, EVENTS_FILE, LEDGER_FILE, REQUESTS_FILE, TRACE_FILE]`；
  - 新增 `GET /api/tasks/:id/sessions`（不存在 404，合法返回 `200 { taskId, sessions }`）。
- `src/panel/ui/{api.ts, story.ts, App.tsx, styles.css}`：
  - `ui/*` 对 `../../core/*` 严格仅用 `import type`，保证浏览器 bundle 零 Node 依赖；
  - `story.ts` 保持 `eventToStory`/`eventsToStories` 不动，新增 `nodeLabel` 与 `buildRuntimeTimeline(events, trace)`（合并状态事件与轨迹，配对 start/end，跳过 `message.end`，按同 `runId` 内 `parentToolCallId` 计算 `depth`，孤儿父 ID 回退 `0`）；
  - `App.tsx` 主流 `StepFlow` 不变，坏行提示可见，在 `UsageStrip` 下新增默认收起的 `<details className="runtime-details">`「运行轨迹与节点会话」，展开后渲染合并时间线并按需调用 `fetchTaskSessions(taskId)`（绝不对 `sessions/*.jsonl` 调 `fetchArtifact`）。
- 测试：`tests/inspect.test.ts`、`tests/panel-server.test.ts`、`tests/panel-story.test.ts` 补齐双事实源快照、独立坏行计数、老任务兼容、`readTaskSessions` 隐私与 symlink 拒绝、SSE 仅追加 `trace.jsonl` 推帧、`buildRuntimeTimeline` 嵌套深度与孤儿回退测试。

### (3) S4：交付记录与状态同步（3 文件，Commit C3 `b70fcc4`）

- `docs/M7-6-delivery-record.md`（本文件）、`AGENTS.md`（同步 M7-6 实现完成待签字）、`CODING-DISCIPLINE.md`（v2.7，仅更新状态行与变更记录，严格 400 行）。

## 3. 发现未改 / 砍过什么

### 发现未改

- 全量并行跑 56 个测试文件时，本机偶发 `tests/scout.test.ts` 闸 1（15 轮上限）5s 默认超时抖动（与 M7-5 交付记录 §4 同现象）；单跑耗时 1.68s（22/22 passed），全仓复跑 56/56（454/454 passed）。未改动超时配置或测试代码。
- `src/core/inspect.ts` 的 `readTaskSnapshot` 仍复用 `readJsonLines`，不对损坏文件末尾半行做特殊区分（与既有 `events.jsonl`/`ledger.jsonl` 坏行计数口径一致）。

### 砍过什么（§16 / R-SIM-09）

- 不新建独立 Trace SSE 流（`/api/tasks/:id/trace/stream`）：复用既有单连接 `/api/tasks/:id/stream` 推完整只读快照。
- 不做节点原始 transcript（`sessions/<node>/*.jsonl`）全文预览或下载接口：只提供 `NodeSessionMeta` 统计摘要，`readArtifact` 继续 400 拒绝。
- 不在前端逐条渲染 `message.end` 或流式 `message_update`/`tool_execution_update`，避免时间线噪音与磁盘膨胀。
- 不在 `trace.jsonl` 重复记录实付 `tokens`/`costCNY`，严守 `ledger.jsonl` 唯一费用事实源。
- 不引第三方时间线/树组件库：纯函数计算 `depth` + 原生 `<details>` 默认收起 + 18 行 CSS。
- 不迁移、不双写、不回填历史任务的 `events.jsonl` 或补造假 `trace.jsonl`。

## 4. 验收命令与结果

| 命令 / 检查 | 结果 |
|---|---|
| `pnpm typecheck` | 退出码 `0`（`tsc --noEmit`） |
| `pnpm lint` | 退出码 `0`（`eslint .`） |
| `pnpm panel:build` | 退出码 `0`（`118 modules transformed`，耗时 `989ms`，产物 `src/panel/dist/`） |
| `pnpm test` | 退出码 `0`：`Test Files 56 passed (56); Tests 454 passed (454)`，耗时 `41.79s` |
| `git diff --check f5d91b8` | 退出码 `0` |
| `(Get-Content CODING-DISCIPLINE.md).Count` | `400`（严格 `<= 400`） |
| `src/core/` 新增行业务词扫描 | `0` 命中（`品类\|评论\|指标\|PRD\|广告法\|rihua\|chatbi`） |
| 跨流水线 import 扫描 / `panel/` import 白名单 | `0` 违规；`src/panel/ui/*` 仅对 `core/*` 使用 `import type` |

### 离线端到端 Smoke（`--dry-run`，`SMOKE_RUN_ID=0bad3ea1`，已清理）

```text
pnpm dev --topic "调研洗衣凝珠机会点" --task-id m7-6-rihua-0bad3ea1 --session m7-6-0bad3ea1 --dry-run
  → taskId=m7-6-rihua-0bad3ea1 state=DONE
  → events=8, trace=64 (traceSkipped=0, skippedLines=0), ledgerLlmAttempts=8 === traceReqEndAttempts=8 (attemptIdsMatch=true), hasSecretInTrace=false
  → readTaskSessions: plan / scout / analyst / designer / critic / memory 共 6 个节点会话全部 bad=0

pnpm chatbi --ask "2025年销量是多少" --task-id m7-6-chatbi-0bad3ea1 --session m7-6-0bad3ea1 --dry-run
  → taskId=m7-6-chatbi-0bad3ea1 state=DONE status=ok
  → events=7, trace=19 (traceSkipped=0, skippedLines=0), ledgerLlmAttempts=2 === traceReqEndAttempts=2 (attemptIdsMatch=true), hasSecretInTrace=false
  → readTaskSessions: understand / query 共 2 个节点会话全部 bad=0

pnpm usage --session m7-6-0bad3ea1
  → 单段对话：m7-6-0bad3ea1（2 轮任务），LLM 调用数 10，tool 调用数 7

CLEANED { rihuaExists: false, chatbiExists: false, sessionExists: false }
```

## 5. 提交记录

| 顺序 | 提交 | SHA | 说明 |
|---|---|---|---|
| 1 | `m7-6-trace` C1 | `bee451b223d074f996b4a73d2af408a59d800ea4` | `feat(m7-6): add Pi runtime trace schema, recorder and node instrumentation`（16 文件） |
| 2 | `m7-6-trace` C2 | `5bf75d062ad227b7cdb117c6f158251e048bcdd8` | `feat(m7-6): project dual event-trace timeline and session metadata in panel`（9 文件） |
| 3 | `m7-6-trace` C3 | `b70fcc471ef10f166ed5282bb3752fb111bd7635` | `docs(m7-6): archive delivery record and sync phase status`（3 文件） |
| 4 | `main` | 快进合并 `m7-6-trace`（`5dd5eec`，合并基准 `b70fcc4`）；最终 `HEAD` 以 `git rev-parse HEAD` 为准 | 快进合并 `m7-6-trace` 并回填交付提交元数据（未 push） |
| 5 | `main` | 签字状态同步提交（本提交，`docs(m7-6): record gate signature`） | 记录 2026-11-27 用户签字通过 M7-6；纪律 v2.8（未 push） |
