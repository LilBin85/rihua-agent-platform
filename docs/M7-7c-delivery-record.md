# M7-7c 交付记录：TUI（Pi `InteractiveMode` / `runPrintMode` 宿主）

> 状态：**已签字通过（2026-11-27）**。实现与本地自动化验收完成；未调用真实模型、无出网、未跑 `eval:*`；smoke 使用 `--dry-run` 并已清理临时任务目录。签字前按验收人实机复现返修了两项：真实模式自动加载本地 `.env`（见 §2(5)）、全仓 `vitest.config.ts` 显式超时（见 §3）。
> 落地口径见 [ADR 0014](adr/0014-tui-profiles-and-budget.md)；本包不依赖未完成的面板/session 迁移。

## 1. 基线与范围

- 前置基线：`main` @ `a6b618c`（M7-7b 签字同步提交，干净工作树；`git status --porcelain` 为空）。
- 线性工作分支：`m7-7c-tui`（从 `a6b618c` 建出，未创建 worktree）。
- 治理前置：M7-7b 已签字；本包按纪律 §1.1 四段式、§16 简洁纪律与三条红线执行。
- 依赖：**未改 `pnpm-lock.yaml`**；`pi-tui` 只经 `pi-coding-agent` 根导出使用，未直接 import（`node_modules/@earendil-works/pi-tui` 在本仓库顶层不存在，直接 import 会被 pnpm 严格解析拒绝）。

### 文件级白名单与基线 SHA-256

既有文件在基线 `a6b618c` 的 SHA-256（`Get-FileHash -Algorithm SHA256`）：

| 切片 | # | 文件 | 状态 | 基线 `a6b618c` SHA-256 / 行数 |
|---|---|---|---|---|
| S1 | 1 | `src/tui.ts` | A | —（新建，557 行） |
| S1 | 2 | `package.json` | M | `FA6B1A67C99ACDFE20578A9DAF53EEDB7C0308884EE7E70D16F4449743F917E8` |
| S2 | 3 | `tests/tui.test.ts` | A | —（新建，498 行 / 9 例） |
| S3 | 4 | `docs/M7-7c-delivery-record.md` | A | —（本文件） |
| S3 | 5 | `docs/adr/0014-tui-profiles-and-budget.md` | A | —（新建） |
| S3 | 6 | `AGENTS.md` | M | `867563AC4CE3B6246EC14976FA3333A2BA9B7C9A0940DD262F7514DE7A9FF787` |
| S3 | 7 | `CODING-DISCIPLINE.md` | M | `9D34E498D536E6E67B9E614C40A5EAC949F325E213A9236551714D66D932BE81`（严格 400 行） |
| S3 | 8 | `docs/agh-pi-sdk-refactor-plan.md` | M | 被 `.gitignore:15` 忽略，本地文档 |
| S1（返修） | 9 | `src/index.ts` | M | `ACF9814A2B45D251A3DB4BC887D43F91B04A4433ED44A2EC0118AE303127B0E1`（仅 `loadLocalEnv` 注释 + 加 `export`，2 行） |
| 附随维护 | 10 | `vitest.config.ts` | M | `CA50A0EB43780D733EA8C31C4F6A9B966FB8E8DCE52BF768EEA80D69A7A5C89B`（6 行；加 `testTimeout: 30_000` / `hookTimeout: 60_000` 与注释；不属于 M7-7c 交付范围） |

## 2. 已改

### (1) `src/tui.ts`：宿主与接缝

- `createTuiRuntime(options)`：`Blackboard.open(rootDir, taskId, TUI_LAYOUT)` → `Ledger(budgets = { <node>: GLOBAL_BUDGET })` → runtime factory → `createAgentSessionRuntime`。
- factory（每次会话创建都跑）内：`createAgentSessionServices`（`noExtensions/noSkills/noPromptTemplates/noThemes/noContextFiles` + `systemPromptOverride` + 三个内联扩展）→ `createAgentSessionFromServices` → `session.agent.streamFunction = wrapAgentStreamWithBudget(...)` → `attachSessionTraceRecorder`。`/new`、`/fork` 因此同样被计量（用例 4 断言两个 `runId`）。
- 工具定义按会话创建：chatbi 复用 `createQueryTools`（裸 SQL 阻断 + 语义越权映射 + 预算预扣），rihua 用本地 `defineTool` 的 `list_reviews`（`reserveToolAttempt → markAttemptDispatching → settleAttempt`）。
- 收尾：`session_shutdown` 钩子释放本会话残余预扣（会话替换与 quit 都走它），`runTui` 的 `finally → release()` 覆盖 print 路径；`release()` 幂等。
- `runTui(argv)`：`--profile chatbi|rihua`（必填）、`--dry-run`、`--print "<文本>"`、`--task-id <id>`、`--help`；直接执行块设 `PI_OFFLINE=1` 后再跑。

### (2) 两个只读 profile

| profile | 节点身份 | 工具 | 系统提示词 | 数据依赖 |
|---|---|---|---|---|
| `chatbi` | `query` | `search_metrics` / `describe_metric` / `query_metric`（复用 `createQueryTools`） | `QUERY_AGENT_SYSTEM_PROMPT`（复用） | `data/dw/rihua.duckdb`（`pnpm dw:build`） |
| `rihua` | `scout` | `list_reviews`（只读分页，`src/mcp/rihua-data`） | 8 行只读浏览提示词（写在 `tui.ts`） | 无 |

两个 profile 都不挂 skills / MCP / Codemode / tool_search，也不暴露 `read`/`bash`（理由见 ADR 0014 §6）。

### (3) 预算、账本与观测口径

- 任务目录 `tasks/_tui-<ASCII 戳>`（单层）。**单层不是风格选择**：账本 journal 的 `taskId` 取目录 basename，最初用 `tasks/_tui/<stamp>` 时实测 journal 写 `spike-53174`、trace 写 `_tui/spike-53174`，两个事实源口径分裂；改单层后二者一致（smoke 实见 §5）。
- `requests.jsonl`：`reserved → dispatching → settled` 三段；`ledger.jsonl` 每次调用一行，`name` 统一 `tui.chat`；`trace.jsonl` 记录 `agent/turn/message/tool/request/policy` 观测。不写 `state.json`、不写 `events.jsonl`（无状态机转移可发）。
- `deadlineMs = 启动时刻 + GLOBAL_BUDGET.wallclockMs`（15 分钟）同时喂给 LLM 包装器与工具预扣：15 分钟后拒绝新调用、不打断在途流。
- `requestedMaxOutputTokens = DEFAULT_STRUCTURED_MAX_OUTPUT_TOKENS`(4096)：不设时单次预扣按物理模型上限记 131 320 tokens（首次 smoke 实测），多轮会话会在预算尾部被莫名拒绝；设后单次预扣 4 344 tokens（smoke 实测）。

### (4) 压缩与离线

- `settingsManager.compaction.enabled=false`（threshold/overflow）+ `session_before_compact → {cancel:true}`（手动 `/compact`，`handleCompactCommand` 不读 settings）。M7-10 前不允许任何摘要请求绕过预算包装器。
- `PI_OFFLINE=1` 只在直接执行块设置：关掉 Pi 的安装遥测 / `pi.dev` 版本检查 / 扩展包更新检查 / 模型目录刷新；pi-ai 与 pi-agent-core 不读该变量，模型请求不受影响。

### (5) 签字前返修：真实模式自动加载本地 `.env`

- 问题（验收人实机复现）：`pnpm tui --profile chatbi` 报 `智谱 provider 未配置：缺少环境变量 ZHIPU_API_KEY、ZHIPU_BASE_URL`，但 `.env` 里已配好。
- 根因：`pnpm dev` / `pnpm chatbi` 都在装配层调 `loadLocalEnv()`（`<cwd>/.env` → `process.loadEnvFile`），而 `src/tui.ts` 的 `createBinding` 直接读 `process.env`，**漏了这一步**。
- 修法（最小复用）：`src/index.ts` 的 `loadLocalEnv` 改为 `export`，`src/tui.ts` 在 `createBinding(!dryRun)` 里先调它再 `loadZhipuConfig(process.env)`。`--dry-run` 仍不读 `.env`（零网络确定性路径）。`process.loadEnvFile` 不覆盖已存在的变量，所以 shell 导出与测试桩仍然优先（实测：预置 `FOO=env-value` 时 `.env` 的 `FOO=file-value` 不生效）。
- 回归守护：`tests/tui.test.ts` 新增第 9 例——临时切到带 `.env` 的目录、清空相关变量后装配 real runtime；**把 `src/tui.ts` 回退到修复前，该例会以同一条 `ProviderNotConfiguredError` 失败**（已实测）。

### (6) `package.json` / 文档

- `"tui": "tsx src/tui.ts"` 一行。
- ADR 0014、本记录、`AGENTS.md` 与 `CODING-DISCIPLINE.md`（v2.14：状态行、§12 M7 块、§15 变更记录、附录 B 新增 `pnpm tui` 一行；为守住 400 行上限把两条 MCP 启动命令合并为一行，信息零丢失）、迁移计划 §8.6（本地忽略文档）。

## 3. 发现未改 / 砍过什么

### 发现未改

- **全仓 5s 默认超时的既有 flake：已在本轮附带维护中收口（附随维护，不占 M7-7c 白名单）**。现象：`tests/scout.test.ts`「15 轮上限」与 `tests/rework.test.ts`「两轮返工后通过」在 20 路并行时偶发 `Test timed out in 5000ms`，单独跑该文件必过。定性：在基线 `a6b618c` 上移除本包测试文件后连跑 3 次仍有 1 次红 → 与本包无关，是 vitest 默认 `testTimeout: 5000` 相对本仓（DuckDB 建库约 40s、真 AgentSession 循环、Codemode WASM）过紧。修法：`vitest.config.ts` 加 `testTimeout: 30_000` / `hookTimeout: 60_000`（同一类问题一次定口径，而不是给两处 `it` 各补一个 30s；正常用例 1–2s，真挂死仍在 30s 内失败）。证据：改后连跑 3 次全绿（`477 passed`×3，见 §4）；两处原 flake 用例未改一行。
- 交互模式启动时会打印 `Warning: fd not found` / `ripgrep not found`（离线模式下跳过下载），来自 Pi 的启动诊断，本包未处理。
- TUI 运行不出现在面板任务列表与 `pnpm usage` 全局表（没有 `state.json`）；`pnpm usage --task _tui-<戳>` 可查单任务账本。
- 交互式 `process.exit(0)` 跳过 `finally`：若某工具"已预扣但从未执行"，该会话目录会留一条 `reserved`。print 路径的 `finally` 已覆盖；不新增回收器（下个进程不会再打开该目录，需人工看账）。
- `src/panel/server.ts` 的 `mcpServerSchema` / `skills` 副本仍在（R-LAY-09 禁止 panel import mcp/pipelines），本包未动面板。

### 砍过什么（§16 / R-SIM-09）

- **不做 progressive disclosure / skills 注入**：需要 `read` 工具，而它可以读仓库 `.env`（含 `ZHIPU_API_KEY`），缺路径逃逸守卫前不加。ADR 0011 §2 把该能力留给"有 read 工具的 TUI"，本包只登记前置条件未满足。
- **不接 MCP / Codemode / Tool Search**：TUI 工具面只需要本地只读数据；接 MCP 会重新引入"非只读工具不得声明"的阻断逻辑，属 7b 已收口能力的重复接线。
- **不做 `--session` 续跑**：每次运行一个新任务目录；会话续跑与 `_sessions` 业务会话是两套语义，混用会让 `pnpm usage`/面板口径更乱。
- **不写 `state.json`**：让 TUI 变成半个流水线任务（`pipeline: 'tui'` 无节点）比"不可见"更贵；代价已登记在上一条。
- **不给 TUI 造专用预算常量**：直接复用 `GLOBAL_BUDGET` 作为节点预算，不新造数字（ADR 0014 §3）。
- **不实现 `save_batch` / 采集语义**：采集依赖 plan 与目标条数，属 Scout 节点；TUI 只读。
- **不做 `--print` 的 `@file`/斜杠命令隔离**：`runPrintMode` 内部 `session.prompt(initialMessage)` 默认展开模板；输入由调用方提供（不是模型可控），保持 SDK 行为。
- **不改 `scripts/demo.ps1`**：演示脚本未加 `pnpm tui --print` 行；命令已进纪律附录 B。
- **不跑真实模型**：`--print`/交互 smoke 只跑 `--dry-run`；真实会话留给验收人本地执行（需 `.env`）。

## 4. 验收命令与结果

| 命令 / 检查 | 结果 |
|---|---|
| `pnpm typecheck` | 退出码 `0` |
| `pnpm lint` | 退出码 `0`（首轮 2 错已修：`preserve-caught-error` 补 `cause`、`prefer-const` 改可变对象承接策略 sink） |
| `pnpm test` | `Test Files 59 passed (59)`；`Tests 477 passed (477)`（含签字前返修新增的 `.env` 用例）。改前的 5s 默认超时 flake 已在附随维护里收口，见下方「`pnpm test` ×3」与 §3 |
| 定向 `pnpm test tests/tui.test.ts` | `9 passed (9)`；`3.17s` |
| `.env` 回归守护反证 | 把 `src/tui.ts` 回退到修复前，第 9 例以同一条 `ProviderNotConfiguredError` 失败（`Tests 1 failed | 8 skipped`） |
| `pnpm test` ×3（超时口径落地后） | `477 passed` ×3 连续全绿（改前 4 次复跑 2 次因 5s 超时红） |
| 实机 end-to-end（无模型调用） | `pnpm tui --profile chatbi` 空 stdin 启动 10s：stderr 只有「任务目录：tasks/_tui-…」，**不再出现 provider 未配置**，DW 连接与 TUI 帧正常；已清理该临时任务目录 |
| `pnpm panel:build` | `✓ built in 140ms`（未改 `panel/`，仅防回归） |
| `git diff --check` | 退出码 `0` |
| `(Get-Content CODING-DISCIPLINE.md).Count` | `400`（严格 `<= 400`） |
| `git diff --name-only a6b618c -- src/core src/panel src/pipelines src/mcp pnpm-lock.yaml` | 空（底座/流水线/面板/依赖零改动） |
| `git diff --name-only a6b618c -- package.json` | 仅 `package.json`（+1 行 script） |
| 跨流水线 import / `panel/` import 白名单 | 0 违规（本包未改 `panel/`、未新增跨流水线 import） |

### 9 例用例清单（`tests/tui.test.ts`）

| # | 用例 | 关键断言 |
|---|---|---|
| 1 | chatbi 装配 + 一轮工具调用 | 工具表 = 语义层三件套；`ledger` 2 行 llm(`tui.chat`) + 1 行 tool(`search_metrics`)；3 个 attempt 全 `settled`；trace 含 `request.start/end`、`tool.start`；transcript 落 `sessions/query/` |
| 2 | LLM 额度用尽 | 预置 40 条 ok 账本行 → provider 调用 **0 次**、账本仍 40 行、journal 0 行、trace 有 `request.blocked`、assistant `stopReason='error'` |
| 3 | 中断 | 等到 `dispatching` 后 `session.abort()` → 1 行 `failed` + `usageEstimated`，attempt `settled`，trace `request.end{aborted}` |
| 4 | rihua + `/new` + dispose/release | 只声明 `list_reviews`，tool 行 ok；`/new` 后 session 文件与 `runId` 都变（预算与 trace 重挂）；`dispose` + `release`×2 幂等且无悬挂 |
| 5 | `--print` 退出与目录 | 返回 0、stdout 含 dry-run 文本；ledger/requests/trace/sessions 齐备；第二次运行生成新目录不串号 |
| 6 | 参数校验 | 缺 `--profile` / 空 `--print` 返回 1 且**不建任务目录** |
| 7 | real 装配 | 缺 key → `ProviderNotConfiguredError`；补 key 后 `harness/cheap` 且 `fetch` 零调用 |
| 8 | 压缩守卫 | `autoCompactionEnabled === false` 且 `hasHandlers('session_before_compact')` |
| 9 | `.env` 自动加载（返修） | 清空变量 + 切到带 `.env` 的目录 → real runtime 正常装配为 `harness/cheap`（回退修复则抛 `ProviderNotConfiguredError`） |

## 5. 离线 Smoke 实录（`--dry-run`，runId `10411cf8`，已清理）

```text
pnpm tui --profile rihua --dry-run --print "看看洗衣凝珠的差评" --task-id _tui-smoke-10411cf8
  → stderr: 任务目录：tasks\_tui-smoke-10411cf8（账本 / 请求日志 / trace 在此）
  → stdout: （dry-run）TUI 链路已连通；未调用真实模型。
  → exit 0
  → ledger 1 行（node=scout, type=llm, name=tui.chat, status=ok, budgetTokens=4344）
  → requests 3 行（reserved / dispatching / settled，同一 attemptId）
  → trace 8 行；sessions/scout/r1-<uuid>.jsonl
  → journal taskId 与 trace taskId 均为 `_tui-smoke-10411cf8`（同一口径）

pnpm tui --profile chatbi --dry-run --print "2025年洗衣凝珠销量是多少" --task-id _tui-smoke2-10411cf8
  → exit 0；ledger 1 行（node=query, budgetTokens=4710）；sessions/query/r1-<uuid>.jsonl

CLEANED: tasks\_tui* = 0 个目录（6 个临时目录已逐个 Remove-Item 并校验前缀）
```

交互模式的无 TTY 探针（`Start-Process` + 空 stdin，12s 后 kill）：TUI 正常渲染启动帧（Pi 版本头、key hints、`[Extensions] <inline:1>, <inline:2>`、页脚 `(harness) cheap • low`），未崩溃；输入回路需要真实 TTY，管道按键无法驱动（实测 ledger 未产生），因此**"打字 → Esc 中断 → `/quit` → 退出码 0 + 终端恢复"列为人工 smoke**，由验收人本地执行：

```powershell
pnpm tui --profile chatbi          # 提一个问题，作答中按 Esc，再 /quit
```

## 6. 提交记录

| 顺序 | 提交 | SHA | 说明 |
|---|---|---|---|
| 1 | `m7-7c-tui` | `3b53ae3` | `feat(m7-7c): add pi-native tui entry with budgeted readonly profiles`（`src/tui.ts` 557 行 + `package.json` 1 行 + `tests/tui.test.ts` 471 行，3 文件 +1029） |
| 2 | `m7-7c-tui` | `2e94905` | `docs(m7-7c): record tui delivery`（ADR 0014 + 本记录 + 状态同步，4 文件 +203/−7） |
| 3 | `main` | `2e94905` | 快进合并 `m7-7c-tui`（合并基准 `a6b618c`）并回填交付提交元数据（未 push） |
| 4 | `main` | `e8f4535` | `docs(m7-7c): record delivery commit metadata` |
| 5 | `main` | `5b2529e` | `docs(m7-7c): correct suite-flake diagnosis in delivery record`（A/B 实测修正，见 §3） |
| 6 | `main` | `4dd72cf` | `fix(m7-7c): load local .env for real-mode tui`（签字前返修：`src/index.ts` export + `src/tui.ts` 调 `loadLocalEnv` + 第 9 例回归，见 §2(5)） |
| 7 | `main` | `4136ec6` | `docs(m7-7c): record dotenv fix`（本记录 §2(5)/§4/用例表/白名单同步） |
| 8 | `main` | `f44119c` | `chore(test): set explicit vitest timeouts` + 记录（附随维护：`vitest.config.ts` + 本记录 §3/§4/白名单/提交表，与 flake 收口同轮） |
| 9 | `main` | `4ed7ae3` | `docs(m7-7c): record gate signature`（状态转签字通过 + §6.1 复跑门禁 + 四份状态文档同步；无代码变更） |

## 6.1 签字时复跑门禁（2026-11-27）

验收人在会话内确认签字后，同轮复跑：`pnpm typecheck` / `pnpm lint` / `pnpm panel:build` 退出码均 `0`；`pnpm test` = `Test Files 59 passed (59)`、`Tests 477 passed (477)`；`git diff --check` 干净；`(Get-Content CODING-DISCIPLINE.md).Count` = `400`。签字提交只改 `docs/**`、`AGENTS.md`、`CODING-DISCIPLINE.md`，无代码变更（`git diff --name-only f44119c -- src/ tests/ vitest.config.ts package.json` 为空）。

## 7. 遗留与下一步

- 门禁签字后进入 **M7-8 全量回归**（旧 turns fixture、新 SessionManager 会话、events+trace、dry-run 隔离评测、panel/usage 全回归）。
- **M7-9 纪律修订**（R-MEM-07 文本 + 版本记录）按 ADR 0010 §4 可与不依赖 compaction 的包并行，但需人工批准规则文本；**M7-10 native compaction** 只在 M7-9 签字后开工，届时 TUI 的压缩双关与 `requestedMaxOutputTokens` 需一并复看。
- 待验收人决定：是否把 `pnpm tui --print` 加进 `scripts/demo.ps1`（本包按"不改演示脚本"处理）。
