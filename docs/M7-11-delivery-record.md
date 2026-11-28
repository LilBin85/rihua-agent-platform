# M7-11 交付记录：遗留收口（Blackboard 原子写 / taskId 执行锁 / tier-a 迁 Pi AgentSession / 删除一次性探针）

> 状态：**已签字通过（2026-11-28）**。本包只收口 [M7-8 交付记录](M7-8-delivery-record.md) §3 登记的三条遗留（L66–L71）与一项清理，不顺手做别的。**不勾选 M7 总门禁，也不新建 `docs/M7-gate-report.md`。**

## 1. 基线与范围

- 基线：`main` @ `9a6ef65cc5467773cfe64fe5204f6d8451e827e1`（M7-9 签字提交）。**注意**：开工时工作树不干净——M7-10 的 16 个修改 + 4 个新增文件尚未提交（`src/core/harness/compaction.ts`、`docs/M7-10-delivery-record.md` 等），本包改动叠在其上，未改动、未提交、未验收 M7-10 的任何内容。
- 治理依据：[CODING-DISCIPLINE.md](../CODING-DISCIPLINE.md) v3.2 §1.1 四段式、§16 简洁纪律、`R-CHG-04` 400 行上限、三条红线；[ADR 0010](adr/0010-m7-phase-governance.md) 阶段治理。

### 白名单（实触 13 个：10 改、1 删、2 新建）

| # | 文件 | 操作 | 基线 SHA-256（`9a6ef65` + M7-10 工作树） | 交付后 SHA-256 |
|---|---|---|---|---|
| 1 | `src/core/constants.ts` | M | `EA3E65257C7A27DDF3F4329AC1AA34518E83417730F380365096C394DAD830C8` | `893A65836D7D689A830CA87CF6064C07F9505AB049B36EC4E497DFFD5533AD4F` |
| 2 | `src/core/blackboard.ts` | M | `640FCD89B38C130411B786A2F35D983CC0A3CAA8E536C4C9F7DEE072ACABACF6` | `E526047D90779ED9AA7685FC2344E650273B4618BB1F6E84A42F6B0E38FFC9D0` |
| 3 | `src/core/harness/task-lock.ts` | M | `EFA473169F4B7A73328431327246CE377BB912A8DDF40CD957233CB016AB3E45` | `BB45BC00228A1C5699568B3098BD45DC18FD0DC98F3892C8C2823793571DBECB` |
| 4 | `src/pipelines/rihua/state-machine.ts` | M | `FA0031D0A3881862E9BDFE30002AE6858F1EAE9AACAA3556780F2C5280260724` | `A988B609CCD67E0ACF14461D4ACCB90148566E58A19A9181E0D1936A946A16B5` |
| 5 | `src/pipelines/chatbi/state-machine.ts` | M | `2B9DC457D0AA1C5DE01E87AA877D46E9E7138D69CB4ACBC1C3A7813086A0DC59` | `212D624D0B3AAAD323BB9FCB21A1A4FBDA2A4399980197FFBF3DA447500D63E4` |
| 6 | `evals/runners/tier-a.ts` | M | `4362DB4E2FA4AD1E31D7333EFB05BA249DD482B8CB5E824F6DBF84538C65DF8E` | `76763D9CF16227925BFD6A13C641822D9D0C87D0FED634AF027061BCD4AB2A08` |
| 7 | `evals/tmp-cache-probe.ts` | D | `B0A8348480374924084108CA907159A04DC122B6A08552109165270B341CC5BD` | 已删除 |
| 8 | `tests/blackboard.test.ts` | M | `7E1BB77A77DABC2FAC1D4017A1F91566FEC096D117EB4A6D24B458251B046B6A` | `77EB26AEE416926FA5A107418AD9942E75A8E7D5F8149FBAF5C39A52937D0F30` |
| 9 | `tests/harness/task-run-lock.test.ts` | A | — | `44F1EE0EE006286EB2C191E88FAEACBDAE7C2B86BFD9EC7118A2B0428A9D40D8` |
| 10 | `tests/eval-tier-a.test.ts` | A | — | `D299B23C390194BC76EC77D2FC5C956B0157B99E9CF4CC3B487E188A4C712944` |
| 11 | `docs/rihua-agent-architecture.md` | M | `30125CF810AE16F1DC95617200049704D40E5EFA40345461E2DB45137F117599`（M7-10 前） | `E147F8F9CEE2B97660C4B22D9888CE52E37613FB019707C5B0621290FB3AD12A` |
| 12 | `AGENTS.md` | M | `9843D1339F4F75A691479C482A70A4DC7187E7CFF3D24082FA096C6990FFC715`（M7-10 前） | `AE5F52624CA51375C0D652020960486C5FF8946EC452B37832B79F8C5DE9767E` |
| 13 | `docs/M7-11-delivery-record.md` | A | — | 本文件 |

**白名单外零改动**：`package.json` / `pnpm-lock.yaml` / `evals/golden/**` / `evals/results/**` / 已签字历史报告 / `src/panel/**` / `src/tui.ts` / `src/core/ledger.ts` / `src/core/types.ts` / 各节点实现均未触碰。

## 2. 已改

### (1) Blackboard 原子写（M7-8 §3.3 第 1 项）

- [src/core/blackboard.ts](../src/core/blackboard.ts#L83-L105)：新增私有 `writeFileAtomic`（同目录 `临时文件 + rename`），`writeFile` 改用它，因此 `writeJson` / `writeJsonl` 一并原子化；`saveState` 删掉内联的同形状实现，改为调用同一 helper（行为不变，少一份重复）。
- **append 路径不动**：`appendLedgerLine` / `appendEvent` / `appendTrace` / `appendRequestJournal` 仍是单次 `appendFileSync`。整文件替换会破坏「账本行数 == 调用次数」与并发追加语义，属纪律裁决 #10 的红线。
- 边界：只承诺「不产生半截文件」，不承诺 fsync 级持久性（与 `state.json`、M7-5 会话文件同口径）。
- 测试：[tests/blackboard.test.ts](../tests/blackboard.test.ts#L92-L120) 新增 3 例（覆盖写完整性 + 无 `.tmp-*` 残留、`writeFile` 是替换不是追加、rename 失败时清理临时文件并抛原始错误）。

### (2) taskId 执行锁（M7-8 §3.3 第 2 项）

- [src/core/constants.ts](../src/core/constants.ts#L64-L68)：新增 `TASK_RUN_LOCK_FILE = '.run.lock'`。
- [src/core/harness/task-lock.ts](../src/core/harness/task-lock.ts#L355-L392)：新增 `acquireTaskRunLockSync` / `withTaskRunLock`，复用既有 `lockFileName` 选项与 fail-closed 语义（只回收同机已退出进程的锁；跨主机/存活未知/损坏一律抛错）。
- **为什么必须与 `.task.lock` 分立**：`Ledger` 每次预扣/派发/结算都抢 `.task.lock`（`withAttemptAdmission`、`markAttemptDispatching`、`settleAttempt`）。复用同一文件名会让持锁任务在第一次记账时自我死锁——已用测试用例反向验证（持仓期间账本仍可正常预扣）。
- 接入点（唯一收口，不逐调用方加锁）：
  - [src/pipelines/rihua/state-machine.ts](../src/pipelines/rihua/state-machine.ts#L290-L296)：`runResearch` 变薄壳，原函数体整体改名为私有 `runResearchExclusive`，**逻辑一行未改**；`RunResearchOptions` 增 `lockOptions?`。
  - [src/pipelines/chatbi/state-machine.ts](../src/pipelines/chatbi/state-machine.ts#L100-L107)：`runChatbi` 同形状。
  - [evals/runners/tier-a.ts](../evals/runners/tier-a.ts#L185-L198)：`runTierA(..., options?)` 同形状（评测任务目录也受互斥）。
- CLI 侧无需改动：`src/index.ts:620-622` 已把 `TaskLockError` 映射为 stderr + `process.exitCode = 1`；面板 `dispatchTask` spawn CLI，天然继承退出码。
- 测试：[tests/harness/task-run-lock.test.ts](../tests/harness/task-run-lock.test.ts) 6 例（第二次获取超时并给可读原因、释放后可重获且不留锁、stale 锁回收、与账本短锁不自锁、`runResearch` 拒绝/放行且不留锁、`runChatbi` 拒绝）。

### (3) tier-a 迁 Pi AgentSession（M7-8 §3.3 第 1 项的真实分支）

- [evals/runners/tier-a.ts](../evals/runners/tier-a.ts)：`--real` 分支从 legacy `ledger.reserve/commit/rollback + provider.chat` 手写 loop 迁到与 Scout 同一套 M7 通道：
  `provider.createHarnessRuntime({node:'analyst'})` → `DefaultResourceLoader`（`systemPromptOverride` + `createCompactionDisabledExtension()` + 白名单/预算 `policy`）→ `createAgentSession`（`customTools`：`list_reviews` / `deliver_report`）→ `wrapAgentStreamWithBudget`（`requestedMaxOutputTokens: 8_192`，不显式给会按物理上限 131320 预扣吃穿预算）→ `attachSessionTraceRecorder` → 工具 `reserveToolAttempt → markAttemptDispatching → settleAttempt` → `finishTurn` 收尾判据。
- 语义保持：≤15 轮；`deliver_report` 合法即 `DONE`，未提交则 `gaps` + `FAILED`；产物落点（`raw/reviews.jsonl`、`analysis/insights.md`、`design/prd.md`、`design/features.json`、`state.json`）字段不变；预算仍为 `{ ...NODE_BUDGETS, analyst: GLOBAL_BUDGET }`。
- `--dry-run` 路径**一字未改**（确定性产物、零 provider、零账本行），只验证产物契约。
- 工具参数契约不双写：`deliver_report.parameters` 直接用 `z.toJSONSchema(DeliverableSchema)`（Pi 把 `parameters` 原样作为 JSON Schema 序列化给模型），避免 Zod 与 TypeBox 各写一份。
- 已知差异（有意为之）：参数 schema 校验由 Pi 在 `beforeToolCall` **之前**完成，失败直接作为工具错误回给模型并允许重试；legacy 是记 `gaps` 且不回传工具结果（留下悬空 toolCall）。本包的非法调用不进账本（从未派发），但在 `trace.jsonl` 留下 `tool.end(isError)` 可见记录。
- 测试：[tests/eval-tier-a.test.ts](../tests/eval-tier-a.test.ts) 4 例（两轮交付端到端：产物/账本 2 LLM+2 tool/attemptId 唯一/requests dispatching=4/trace 有 agent.start+end、15 轮闸 FAILED、非法交付物回错重试后 DONE、dry-run 零 provider 调用）。

### (4) 删除一次性探针

- `evals/tmp-cache-probe.ts` 已删（未挂 npm script、未进 `tsconfig.json`）。仓库内只剩 [M7-8 交付记录](M7-8-delivery-record.md) 的历史叙述提及（历史报告不改，以本记录标注已收口）。

### (5) 文档

- [docs/rihua-agent-architecture.md](rihua-agent-architecture.md) §8.2 增两条：原子替换、执行互斥（`runResearch`/`runChatbi`/评测 runner 持 `.run.lock`）。
- [AGENTS.md](../AGENTS.md) M7 状态串追加 M7-11「已交付待签字」。

## 3. 发现未改 / 砍过什么

### 发现未改

1. **`bootstrapAsk` 的路由决策写入不在执行锁内**：`recordRoute` / `writeRouteClarification` 发生在 `runResearch` / `runChatbi` 之前、锁之外；同 taskId 并发 `ask` 最坏是原子覆盖写（后写胜），下游重活仍互斥。做锁传递属 R-SIM-03 禁区，本包不做。
2. **`src/tui.ts` 不加 taskId 执行锁**：TUI 的 taskId 是 `_tui-<启动戳>`，出厂唯一，**没有真实并发触发路径**（R-SIM-01 三问不成立）。
3. **`memory/store.ts`、`core/agent-settings.ts` 的原子写重复实现不抽象**：三处各约 5 行，分属不同层（记忆 store / 面板设置 / blackboard），抽公共工具只有形式收益、没有第二个真实调用方，按 R-SIM-04 允许重复。
4. **append 中途崩溃的半行不做读取容错**：`ledger/events/trace/requests` 仍是追加写，进程被杀可能留下半行；读取方按 R-ERR-03 显式失败。本包只解决「整文件覆盖写」的半截问题，不扩大读取容错（会掩盖真实损坏）。
5. **面板「删除任务」与运行中任务并发无守卫**：既有行为，不属本包。
6. **A 档真实评测数字未重出**：`evals/results/compare-glm53-low.md` 等历史 A 档数字是 legacy 实现产物，保持归档不改；重跑真实模型需单独授权与费用，本包零出网。

### 砍过什么（§16 / `R-SIM-09`）

- 砍掉「新建 `core/atomic-file.ts` 公共工具」：三处 5 行重复，抽出来只多一个文件和一个 import 面。
- 砍掉 janitor/重试策略：原子 rename 受杀毒/索引器干扰的概率与 `saveState`、M7-5 会话文件同风险，加自动重试会掩盖真实 IO 故障。
- 砍掉「跑批器（scheduler）级全局锁」：本仓没有批跑器，同 taskId 互斥已由执行锁覆盖。
- 砍掉 tier-a 的 retry 开关抽象：直接复用 `createHarnessSettingsManager` 的既有参数（显式关 retry，与 legacy 一致）。
- 不勾选 M7 总门禁、不新建 `docs/M7-gate-report.md`（留待 M7-10/M7-11 都签字后统一收口）。

## 4. 验收命令与实测结果

| 命令 / 检查 | 实测结果 |
|---|---|
| `pnpm typecheck`（`tsc --noEmit`） | 退出码 `0` |
| `pnpm lint`（`eslint .`） | 退出码 `0` |
| `pnpm test`（`vitest run`） | `Test Files 63 passed (63)`；`Tests 517 passed (517)`；`Duration 45.90s`（M7-10 基线 61 文件 / 504 例 + 本包 3 文件 / 13 例） |
| `pnpm exec vitest run tests/blackboard.test.ts` | `9 passed`（原 6 + 新 3） |
| `pnpm exec vitest run tests/harness/task-run-lock.test.ts` | `6 passed` |
| `pnpm exec vitest run tests/eval-tier-a.test.ts` | `4 passed` |
| `pnpm panel:build` | `✓ built in 1.10s`（未改 panel，防回归） |
| `git diff --check` | 退出码 `0` |
| `(Get-Content CODING-DISCIPLINE.md -Encoding UTF8).Count` | `400`（本包未改纪律，保持上限内） |
| 三条红线与 `R-ENV-06` 静态扫描 | `src/core` 新增代码业务词 `0`；跨流水线 import `0`；`pi-*` 内部 `/dist/` import `0` |
| `Select-String evals/runners/tier-a.ts -Pattern "provider\.chat|ledger\.reserve\("` | 仅命中一处**注释**（迁移说明），无代码调用 |
| `EVAL_RUN_ID=m7-11-local pnpm eval:compare --dry-run` | `A=DONE（洞察 3、引用覆盖率 100.0%、checklist 12/12、LLM=0/tool=0）`；`C=DONE（LLM=7、tool=2）`；报告落 `evals/results/dry-run/m7-11-local/` |
| `pnpm dev --topic "调研洗衣凝珠机会点" --task-id m7-11-check-rihua --dry-run` | `taskId=m7-11-check-rihua state=DONE` |
| `pnpm chatbi --ask "2025年销量是多少" --task-id m7-11-check-chatbi --dry-run` | `taskId=m7-11-check-chatbi state=DONE status=ok` |
| `Get-ChildItem tasks -Recurse -Force -Filter "*.lock"` | 空（正常路径零残留） |
| `Get-ChildItem tasks -Recurse -Force -Filter "*.tmp-*"` | 空（原子写零残留） |
| 并发实测：另一进程持 `.run.lock` 时同 taskId 起 CLI | 退出码 `1`，stderr：`任务 m7-11-lock-demo 正在其他进程中执行，拒绝并发运行：获取任务锁超时（>5000ms）：…\.run.lock` |

> 说明：并发实测第一次用 6–10s 的持有窗口，CLI 因 5s 重试耐心等到锁释放后**成功**执行——这是互斥语义的正常表现（等待而非抢占），已改用 60s 持有窗口复现拒绝，记录以上证据。

## 5. 遗留与下一步

1. **M7-10 与 M7-11 均已签字通过（2026-11-28）**，按包拆成两个独立提交（M7-10 在前、M7-11 在后）；两者共享的 `src/core/constants.ts`、`docs/rihua-agent-architecture.md`、`AGENTS.md` 按 hunk 拆分，M7-10 提交只含本包内容（`git grep` 验证该提交树内无 `writeFileAtomic` / `withTaskRunLock` / `TASK_RUN_LOCK_FILE` 引用）。
2. **A 档真实跑批**：迁移后的真实分支尚未跑过真实模型（零出网验收）。若要重出 A/C 对比数字，用 `EVAL_RUN_ID=<id> pnpm eval:compare --real` 并单独授权费用。
3. **`bootstrapAsk` 锁边界**（发现未改 #1）如需收紧，应作为独立小包，形式是「把 session 锁的语义扩展到路由写入」，而不是在 `ask` 里再抢一把锁。
