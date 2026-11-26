# M7-5 交付记录：SessionManager 迁移（业务会话 v3 + 锁 + 迁移 + 统一投影）

> 状态：已签字通过（2026-11-26）。实现与本地自动化验收已完成；未调用真实模型、远端 API、`eval:*`；smoke 全部使用 `--dry-run` 并已清理临时任务/会话目录。合并 `main` 的最终提交以 `git rev-parse HEAD` 为准。

## 1. 基线与范围

- 前置基线：`main` @ `a72a14f891396532f9d3a7107831ad9dcb299904`（`a72a14f`，干净工作树）。
- 门禁签字：用户已于 2026-11-26 在会话内确认签字通过 M7-5（本记录为其交付证据）。
- 线性工作分支：`m7-5-session`（从 `a72a14f` 建出，未创建额外 worktree）。
- 治理前置：用户已签字通过 M7-4；本包按 `CODING-DISCIPLINE.md` §1.1 四段式、§16 简洁纪律与三条红线执行；分包依据 `docs/agh-pi-sdk-refactor-plan.md` §8.2/§8.6。
- Pi SDK 锁定 1.5.2；未新增/升级依赖，未改 `package.json` / `pnpm-lock.yaml`。

### Git 元数据与基线 SHA-256

19 个既有文件在基线 `a72a14f` 的 SHA-256（`Get-FileHash -Algorithm SHA256`），另 1 个新文档：

| 切片 | # | 文件 | 状态 | 基线 `a72a14f` SHA-256 |
|---|---|---|---|---|
| S1 | 1 | `src/core/constants.ts` | M | `34A94D183994F45507413BFB9946E660121E8662403598F909FFA45F956AAFA8` |
| S1 | 2 | `src/core/session.ts` | M | `D7F0F107DEC00549CFD29462EDBC5E26005CEFEB224AB91A2031CFB6F2B0FAAF` |
| S1 | 3 | `src/core/harness/task-lock.ts` | M | `927D555F8C657859CDC19FF2F46A2CD1029A6AD86550B2BDEFDD5332459FDFAE` |
| S1 | 4 | `tests/session.test.ts` | M | `DC9D3963D88EC71B3B741F1CA2B3BD899D3B67A54E5659E2E107BAD6028F7EB0` |
| S3 | 5 | `src/core/inspect.ts` | M | `97C5353DE81849523E36C213B79FB2BF6021FBCD888A799548F21AC8CEE121C2` |
| S3 | 6 | `src/panel/server.ts` | M | `426275FC04C0066CA88A9E1DA3DA67BFD987E95D4D4A8045C67705637059A7AF` |
| S3 | 7 | `src/panel/workbench.ts` | M | `554E67BF8356CEB8EB4D188676FB32C667CDFD104B181FDFFD9D143EAC2FCE40` |
| S3 | 8 | `tests/inspect.test.ts` | M | `2A58671E05217CA6C88EBBD76506B6656628ECF9A1E39F0A4F9F423CB154BB07` |
| S3 | 9 | `tests/panel-server.test.ts` | M | `2A88E2940A48095713234B138666BA1984CB05304A7A495CFF438F2449152D8E` |
| S2 | 10 | `src/index.ts` | M | `4C9182B1CFEBFD953984FC658F2EBB83DFF2BBFF7321C8F7CE6E603AC38E3CDF` |
| S2 | 11 | `src/usage.ts` | M | `D3506E775E02432B09410885D635918FE4BD8ADE6FADACDE18459646A63D9EB7` |
| S2 | 12 | `src/pipelines/rihua/session.ts` | M | `6E7D66A9F11A020BB95CC9311DAB15F55F7BB9222DE18774380F3DE8C268B670` |
| S2 | 13 | `src/pipelines/chatbi/session.ts` | M | `8C9C46C7685166A9619DC1A3EE05D1E66BA342552929382641997D857A2C67A0` |
| S2 | 14 | `tests/usage.test.ts` | M | `744A7757489E92A5BCA42F1D82CBBB4F72BA586E33224F888B2D9829492C248B` |
| S2 | 15 | `tests/routing.test.ts` | M | `087C3BE3FEDD624BA3C3DDB57DAB6A4E685A9B97A230CA86611B15CC162D60E8` |
| S2 | 16 | `tests/chatbi-session.test.ts` | M | `AAB9DC240AFF961C3FD46D1969F38114B848BF6EDCEAB5DB2AC34AAE5BA48FAC` |
| S2 | 17 | `tests/rihua-prior-category.test.ts` | M | `C90200A2A15FF4F5BF839159DFC593158D182054AE7D334BA7905C94EF66073C` |
| S4 | 18 | `AGENTS.md` | M | `FC70CBC52C2DE2A93A9E41E914033DE6138F445C814A8B65265DE674B00B9499` |
| S4 | 19 | `CODING-DISCIPLINE.md` | M | `CEE59B4ECCBDD06B52D9F8B9D7D5D909C6A53F186FF54ACE2B74A1BC7EFF9665` |
| S4 | 20 | `docs/M7-5-delivery-record.md` | A | —（新建） |

## 2. 已改

### (1) `session-store`（4 文件）

- `src/core/constants.ts`：新增业务会话常量：`SESSION_CONVERSATION_FILE='conversation.jsonl'`、`SESSION_CONVERSATION_TEMP_PREFIX`、固定 `SESSION_CONVERSATION_MARKER`、`SESSION_LOCK_FILE='.session.lock'`、`SESSION_CUSTOM_TYPE_TURN='harness.turn'`、`SESSION_CUSTOM_TYPE_PENDING='harness.turn.pending'`。节点 transcript 的 `SESSIONS_DIR='sessions'` 不变（两条存储物理隔离）。
- `src/core/harness/task-lock.ts`：`TaskLockOptions` 增加 `lockFileName`（默认 `.task.lock`，既有调用行为不变），复用同一套 `wx` 建锁、PID/主机/token、`ESRCH` 才回收、存活/未知/跨主机 fail-closed 语义。
- `src/core/session.ts`：
  - 业务会话固定 `tasks/_sessions/<sessionId>/conversation.jsonl`，只经 Pi 公开 `SessionManager.open` + `appendMessage`（固定 synthetic marker）+ `appendCustomEntry` 写入；从不 `continueRecent()`、从不交给 `AgentSession`、从不写 `custom_message`。
  - 新文件 marker 先行触发 Pi 1.5.2 落盘（`appendMessage` 后才创建文件），随后每轮只写 Zod 校验后的 `harness.turn.pending` / `harness.turn`。
  - 严格 JSONL 读取器：首行必须 v3 session header；唯一 message 必须是固定 marker；custom 只接受两类且 data 过 Zod；未知 entry、重复 turn、sessionId 不符显式报错且不回读旧数据；仅容忍文件末尾无换行的在途半行。
  - 旧 `turns.jsonl` 宽容只读回读；首次写入在会话目录内生成临时 Pi 文件（marker + 按原轮次写 `harness.turn` 且标 `legacySummary:true`），重开校验条数/turn/facts 后 `renameSync` 原子发布；目标存在绝不覆写；失败清理临时文件可重试；旧文件字节不变、不双写。
  - `beginSessionTurn` / `commitSessionTurn`：执行前挂 pending；同 taskId 续跑复用原 turn（不重复追加/不重分配）；终态 `ok` 才写 final，缺产物写同轮 `summary_unavailable` pending 供重试；无 pending 时拒绝写成功轮。
  - `readSessionTurns` / `readSessionPendings` / `listSessionIds` / `hasSessionStore` / `sessionDirectoryOf`：统一投影与路径白名单/越界/symlink 校验。
  - `SessionBusyError`、`acquireSessionLockSync`、`resolveSessionScopeSync`、`releaseSessionScope`：会话锁文件 `_sessions/<sessionId>/.session.lock`，默认 timeout 0 立即 busy；已有 scope 复用不二次加锁、只释放 owned。
  - `appendSessionTurn` 保留为测试/种子兼容 helper，内部走 `begin+commit`，不绕过 pending 与 Zod。
- `tests/session.test.ts`：22 项（v3 布局/marker 无原文、严格校验、legacy 回读、迁移原子发布与旧文件不变、stale temp 重试、重复 turn 拒绝、幂等、summary_unavailable 重试、白名单/路径、锁 busy/ESRCH/alive/unknown/foreign/corrupt）。

### (2) `flow-session`（8 文件）

- `src/index.ts`：`openSessionForRun` 统一“取锁 → 读投影”；`bootstrap` / `bootstrapChatbi` 增加可选 `existingScope`（下游复用，不二次加锁），执行前 `beginSessionTurn`（turn 落 state），终态后由校验产物生成 draft 并 `commitSessionTurn`；`bootstrapAsk` 从读历史（含意图判断）到提交全程持锁，意图澄清不 begin/不写业务 turn，确定 intent 后才 `begin → recordRoute(turn) → forward(scope)`；`finally` 只释放 owned 锁；direct-run 对 `SessionBusyError` / `TaskLockError` 输出 message + exit 1；摘要不可用时 stderr 可见提示（已提交 final 的续跑不重复告警）。
- `src/usage.ts`：会话由 `conversation.jsonl` 投影（旧 `turns.jsonl` 只读回退）；读错误显式报错 exit 1；`--session` 追加 `待补摘要：N 轮（pending / summary_unavailable）`。
- `src/pipelines/rihua/session.ts`：`summarizeRiHuaTurn(blackboard, state): SessionTurnDraft`；DONE 必须 plan.json 合法且 insights.md 可解析出 ≥1 条洞察，否则 `summary_unavailable` + 具体 gaps；CLARIFYING/FAILED/CANCELLED 保持既有 summary/facts 语义；非法 JSON 不再抛错。
- `src/pipelines/chatbi/session.ts`：`summarizeChatbiTurn(blackboard): SessionTurnDraft`；只接受 `answer/result.json` 合法 JSON 且过 `ChatbiResultSchema`，缺失/非法/不合契约 → `summary_unavailable`。
- 测试：`tests/routing.test.ts` +2（带 session 路由澄清零 turn/conversation；持锁 bootstrapAsk 立即 busy）；`tests/usage.test.ts` +2（同 taskId 续跑只算一次；pending 可见）；`tests/chatbi-session.test.ts` +4；`tests/rihua-prior-category.test.ts` +4（含非法 JSON）。

### (3) `panel-session`（5 文件）

- `src/core/inspect.ts`：`readArtifact` 规范化路径（含 `\`/`./`）后首段为 `sessions` 一律 `ArtifactPathError`（HTTP 400），原始 transcript 不再经通用预览接口暴露。
- `src/panel/workbench.ts`：删除改为硬化 `removePathWithin(root, target)`（resolve 边界 + 整树 `lstat` + 拒绝 symlink + `readdirSync`/`unlinkSync`/`rmdirSync`，不用 `fs.rmSync` 递归）；新增 `assertRemovablePath`（只读预检）、`taskTranscriptsDirOf`、`deleteTaskTranscripts`、`deleteConversationStore`；`deleteTask` 改用同一 helper 且错误文案不变。
- `src/panel/server.ts`：
  - `/api/tasks`：`conversationId` 只在会话 store 仍存在时用 `sessionId`，否则稳定 `legacy-<sha256 前 40 hex>`；store 删后任务回退单任务 legacy 分组（产物保留）。
  - `/api/dispatch`：合法 sessionId 先探锁（acquire→release），`SessionBusyError`/`TaskLockError` → 409 且不 spawn；CLI 仍是最终互斥权威。
  - `DELETE /api/conversations/:id`：store 存在先取会话锁（忙/不可判定 409）→ 锁内列任务 → 非终态 409 → 只读预检（`readSessionTurns` 校验 + 全部待删路径 `assertRemovablePath`，失败 500 且零删除）→ 先删各终态任务 `sessions/` transcript，再删会话目录（新旧文件/临时文件/锁）；**任务目录与业务产物保留**；legacy 伪会话只删 transcript；无 store/无任务 404。
- 测试：`tests/inspect.test.ts` +1（transcript 拒绝）；`tests/panel-server.test.ts` 更新分组与删除语义，+4（dispatch 409、删除 409、删除后 legacy 回退、store 已删仅清 transcript），并覆盖删除后任务 `answer/result.json` 与 state.json 保留。

### (4) 文档

- `docs/M7-5-delivery-record.md`（本文件）、`AGENTS.md`（M7-4 签字 / M7-5 待签字状态）、`CODING-DISCIPLINE.md`（v2.5，严格 400 行）。

### 完整 20 项白名单文件清单

| 状态 | 文件 | 归属切片 |
|---|---|---|
| `M` | `src/core/constants.ts` | `session-store` |
| `M` | `src/core/session.ts` | `session-store` |
| `M` | `src/core/harness/task-lock.ts` | `session-store` |
| `M` | `tests/session.test.ts` | `session-store` |
| `M` | `src/core/inspect.ts` | `panel-session` |
| `M` | `src/panel/server.ts` | `panel-session` |
| `M` | `src/panel/workbench.ts` | `panel-session` |
| `M` | `tests/inspect.test.ts` | `panel-session` |
| `M` | `tests/panel-server.test.ts` | `panel-session` |
| `M` | `src/index.ts` | `flow-session` |
| `M` | `src/usage.ts` | `flow-session` |
| `M` | `src/pipelines/rihua/session.ts` | `flow-session` |
| `M` | `src/pipelines/chatbi/session.ts` | `flow-session` |
| `M` | `tests/usage.test.ts` | `flow-session` |
| `M` | `tests/routing.test.ts` | `flow-session` |
| `M` | `tests/chatbi-session.test.ts` | `flow-session` |
| `M` | `tests/rihua-prior-category.test.ts` | `flow-session` |
| `M` | `AGENTS.md` | `docs`（仅状态同步） |
| `M` | `CODING-DISCIPLINE.md` | `docs`（v2.5，仅状态同步） |
| `A` | `docs/M7-5-delivery-record.md` | `docs` |

## 3. 发现未改 / 砍过什么

### 发现未改

- `§8.2` 提到的“同一 taskId 执行另由 task 锁保护”未实现：本包按用户硬性边界只做 session 单写者锁，task 幂等仍由 state/checkpoint 提供；如需执行锁应另立包。
- `src/panel/ui/App.tsx` DELETE 成功后仍在本地内存剔除该 conversationId；按新语义任务产物保留，刷新后会以 `legacy-*` 单任务对话重新出现。UI 文案/交互未改（本包不改前端）。
- 旧 `turns.jsonl` 中可能存在的重复 taskId 历史轮次原样保留（只读），不重写；新写入已幂等。
- `docs/M5-gate-report.md` 仍引用旧 `removeDirRecursive` 名称（历史报告，不回改）。
- 节点 transcript 仍为 M7-1 的 `r<round>-<runId>.jsonl`（`roundKey=r<round>`），未重命名。

### 砍过什么（§16 / R-SIM-09）

- 不新建 `session-store.ts` / `session-lock.ts` / 协调器类：锁与存储在 `core/session.ts` 内以函数实现，复用既有 `task-lock`。
- 不做“一键迁移全部历史会话”CLI：仅首次写入按会话懒迁移，读路径只读。
- 不新增 panel 会话详情 GET 接口，不改前端会话历史渲染/删除文案：服务端投影与分组已满足硬性边界。
- 不做 busy 排队/重试、不做 pending/会话文件 compaction（append-only，final 结算后 pending 自动从投影剔除）。
- 不双写、不迁移节点 transcript、不改 `events.jsonl`/`trace.jsonl`、不启用 native compaction/Codemode/MCP/Tool Skills/TUI。
- 不把 `appendSessionTurn` 直接删除：保留为测试/种子 helper（内部仍走 pending+commit），避免跨切片提交不可运行。

## 4. 验收命令与结果

| 命令 / 检查 | 结果 |
|---|---|
| `pnpm typecheck` | 退出码 `0`（`tsc --noEmit`） |
| `pnpm lint` | 退出码 `0`（`eslint .`） |
| `pnpm test` | 退出码 `0`：`Test Files 55 passed (55); Tests 445 passed (445)`，耗时 `57.28s` |
| `pnpm panel:build` | 退出码 `0`（`118 modules transformed`，产物 `src/panel/dist/`） |
| `git diff --check a72a14f` | 退出码 `0` |
| `(Get-Content CODING-DISCIPLINE.md).Count` | `400`（严格 `<= 400`） |
| `continueRecent` 扫描（`src/**/*.ts`） | 0 命中 |
| `appendCustomMessageEntry|custom_message` 扫描 | 0 命中（仅代码；注释已改写避免误导性命中） |
| `rmSync\([^)]*recursive` 扫描 | 0 命中（注释已改写；代码路径全部逐项删除） |
| `src/core` diff 业务词扫描 | 0 命中 |
| 跨流水线 import 扫描 | 0 命中 |

> 说明：一次全仓运行曾出现 `tests/scout.test.ts` 闸 1（15 轮上限）5s 默认超时的负载抖动；该文件单独重跑 `tests/scout.test.ts tests/harness/agent-session-retry.test.ts` 为 `22/22 passed`，随后全仓重跑 `445/445 passed`。该用例与 M7-5 改动无调用关系，未改测试/配置。

### 端到端 smoke（`--dry-run`，唯一 runId，已清理）

1) 新会话 + 幂等（session `m7-5-346333d3`）：

```text
pnpm dev --topic "调研洗衣凝珠机会点" --task-id m7-5-rihua-346333d3 --session m7-5-346333d3 --dry-run
  → taskId=m7-5-rihua-346333d3 state=DONE
pnpm chatbi --ask "2025年销量是多少" --task-id m7-5-chatbi-346333d3 --session m7-5-346333d3 --dry-run
  → taskId=m7-5-chatbi-346333d3 state=DONE status=ok
pnpm usage --session m7-5-346333d3
  → 单段对话：m7-5-346333d3（2 轮任务）
```

`tasks/_sessions/m7-5-346333d3/conversation.jsonl`：`lineCount=6`；首行 `"type":"session","version":3`；唯一 message 为固定 marker `会话索引占位（系统生成，不是用户消息）`；custom 序列 `harness.turn.pending,harness.turn,harness.turn.pending,harness.turn`；`hasAssistant=False hasCustomMessage=False`；同 taskId 重跑 `lineCount before=6 after=6`；无 `turns.jsonl`；无 `.session.lock` 残留。

2) 旧 turns 首次写入迁移（session `m7-5-legacy-346333d3`，预置 2 条合法旧轮次）：

```text
turns.jsonl SHA-256 before=9C04BB058812486BED2A6A5733D1B1566E96F6C59AA44D3CA99515B4CABBCF75
after =9C04BB058812486BED2A6A5733D1B1566E96F6C59AA44D3CA99515B4CABBCF75（字节不变）
conversation.jsonl：lineCount=6；turns=3；turn=(1,2,3)；legacyFlags=(true,true,-)；
taskIds=(m7-5-legacy-a-346333d3, m7-5-legacy-b-346333d3, m7-5-migrate-346333d3)
```

3) CLI 并发 busy（持锁进程 6s，期间发起同一 session 的 `ask`）：

```text
会话正忙（busy）：m7-5-busy-346333d3 正被另一进程处理，请稍后重试
askExitCode=1
busyTaskDirExists=False
```

4) 未调用真实模型/远端 API；未运行 `eval:*`；临时 `tasks/m7-5-*` 与 `tasks/_sessions/m7-5-*` 已全部清理（`git status --short` 仅剩文档改动）。

## 5. 兼容与回滚

- 旧 `turns.jsonl` 保留为只读回滚输入：本包不删除、不改写、不双写；读路径在无 `conversation.jsonl` 时仍可读旧轮次。
- 新文件存在但不可校验时显式报错，绝不静默回退旧数据；迁移仅在首次写入发生，失败可重试。
- 回滚只能回到仍能读取 v3 的兼容版本，不能直接退到只认识旧 `turns.jsonl` 的版本；对话删除会同时移除该会话 `turns.jsonl`（面板二次确认的显式操作，不可逆）。
- 删除会话保留任务目录与业务产物（按本包边界）；面板会把相关任务回退为 `legacy-*` 单任务分组。

## 6. 提交记录

| 顺序 | 提交 | SHA | 说明 |
|---|---|---|---|
| 1 | `m7-5-session` C1 | `83258b50e07bb003a2ae526ff85b1ed5d742d8c0` | v3 会话存储、严格读取/迁移、session 锁、panel 分组/安全删除与 transcript 拒绝 |
| 2 | `m7-5-session` C2 | `64ad8fa577e69d1d10ed6a5c613c41ed18eaab37` | 入口全程持锁、pending/终态提交、两条流水线摘要 draft、usage 投影 |
| 3 | `m7-5-session` C3 | 本文件所在文档提交 | 交付记录、AGENTS/纪律 v2.5 状态同步 |
| 4 | `main` | 快进合并 `m7-5-session`（`331a0a3`）；最终 `HEAD` 以 `git rev-parse HEAD` 为准 | 未 push |
| 5 | `main` | 签字状态同步提交（本提交） | 记录 2026-11-26 用户签字通过 M7-5；纪律 v2.6 |
