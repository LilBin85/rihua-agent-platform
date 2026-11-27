# M7-8 交付记录：全量回归与评测运行隔离

> 状态：**已签字通过（2026-11-27）**。实现与本地自动化验收完成；全程使用 `--dry-run` 与确定性测试桩，未调用真实模型、零出网、未运行一次性探针 `evals/tmp-cache-probe.ts`；全部临时运行目录已清理，5 份 golden/标注题集与 14 份历史已签字 `evals/results/*` 文件 SHA-256 零变化。

## 1. 基线与范围

- 前置基线：`main` @ `d9cc5d18d9fdd485bd216ff06d1e13ce062edfc9`（M7-7c 签字提交，干净工作树；`git status --porcelain` 为空）。
- 线性工作分支：`m7-8-regression`（从 `d9cc5d1` 建出，未建 worktree）。
- 治理前置：M7-0…M7-7c 均已签字；严守 `CODING-DISCIPLINE.md` §1.1 四段式、§16 简洁纪律与三条红线；按已确认方案保持 `src/` 零改动、纯离线 `--dry-run` 回归。

### 文件级白名单与基线 SHA-256

| 切片 | # | 文件 | 操作 | 基线 `d9cc5d1` SHA-256 |
|---|---|---|---|---|
| S1 | 1 | `evals/isolation.ts` | A | —（新建，96 行） |
| S1 | 2 | `evals/runners/harness.ts` | M | `79E28F0FE1CD553E5F7E087FB0F5266A3F3909443C9F7AAA899112D16A5AB3D` |
| S1 | 3 | `evals/runners/tier-a.ts` | M | `F23A7A33F068F5D7D49624B3777B87712658C07349A63C163895B9E27E6853FC` |
| S1 | 4 | `evals/runners/tier-c.ts` | M | `51F2EDE025615320AE809E5EEA54EE7B990F47CA1B69846261C3CB9D3C10FB21` |
| S1 | 5 | `evals/compare.ts` | M | `21B1D24AF5F4D8CD3498AADDA7BCC372C666877F2B4BDA10D708EEA62B9BEA60` |
| S1 | 6 | `evals/memory-compare.ts` | M | `161190F0506768DB890F5A905524EB098415B29352CE69FA8EA5E9AC33FE5E5A` |
| S1 | 7 | `evals/chatbi/run.ts` | M | `2E4CCCE188CA4AB6581EBF00AD07D5E3073296061FE755EF3F614588D580D2CF` |
| S1 | 8 | `tsconfig.json` | M | `C8270D8D2F31C6789B4D51ED677DF0B4E68E7082AA38758703991F9D658AC817` |
| S1 | 9 | `.gitignore` | M | `F7620A559932945E1444D9399922A962A0A726C3D2acef71A73D57AD84DF1A9E` |
| S1 | 10 | `tests/eval-isolation.test.ts` | A | —（新建，7 例） |
| S2 | 11 | `tests/index.test.ts` | M | `378C3D65F6C7474CD2292E0AA6B459F1728E5888DB69F4BA9D0B65354AE5F4B3` |
| S2 | 12 | `tests/session.test.ts` | M | `B8CE46B5E034826FFF087DFD18E6D312942BAF8E40572A71D4F7515ED1567FD9` |
| S2 | 13 | `tests/inspect.test.ts` | M | `5CB0246DA75F726CE56918D3789C7AC0C20870509ECA298EFB38347F4500CB2E` |
| S2 | 14 | `tests/usage.test.ts` | M | `4B41A57188437CE955166537CF7A3E412A73A27EA0EC6B540EC2D198655646C2` |
| S2 | 15 | `tests/panel-server.test.ts` | M | `3B4E1E1089678E94EEDC9A6E7EC1CD9797568CD23A595031D80C90F13C5EC602` |
| S3 | 16 | `docs/M7-8-delivery-record.md` | A | —（本文件） |
| S3 | 17 | `docs/discipline/evaluation.md` | M | `4E0D8B5471ADA8A0B797A3EF2617EE07A7AC85A529F6E6EB2DA0818C024A9E8B` |
| S3 | 18 | `docs/demo.md` | M | `17E67FC2DE51B690219667F49E492B9575512C531EB8F50A9792AB10AD3460B4` |
| S3 | 19 | `AGENTS.md` | M | `3D6F4FB4D886267D1E0FB31E9B44BECAACAD7342CDFC14471D7F90872FA383F7` |
| S3 | 20 | `CODING-DISCIPLINE.md` | M | `58AB61AD92A62FD2711E5F94AEA02C46049BFDDDA44E98B15DCBABA154114C12`（严格 400 行） |
| S3 | 21 | `docs/agh-pi-sdk-refactor-plan.md` | M | 被 `.gitignore:15` 忽略，本地文档（§8.6 同步） |
| S0–S3 | 22 | `docs/agh-pi-sdk-refactor-research/M7-8-progress.md` | A | 被 `.gitignore:16` 忽略，实时进度交接文档 |

## 2. 已改

### (1) S1：评测隔离与类型检查闭环（`955a8f3`）
- `evals/isolation.ts`（新建，96 行纯函数）：实现 `isValidEvalRunId`、`resolveEvalIsolation`（解析 `--run-id` / `EVAL_RUN_ID`、`--dry-run` / `--real` 互斥及缺失守卫）、`assertEvalTargetsAvailable`（双层防覆盖：物理拦截 `evals/results` 顶层写入、同套件重复 runId 阻断，并允许同一 `EVAL_RUN_ID` 顺序执行三套互不相交评测）。
  - `dry-run` 映射到 `tasks/evals-dryrun/<runId>/`（`memoryStoreRoot` 同目录）与 `evals/results/dry-run/<runId>/`；
  - `real` 映射到 `tasks/evals/real/<runId>/`（`memoryStoreRoot` 同目录）与 `evals/results/real/<runId>/`。
- `evals/runners/{harness,tier-a,tier-c}.ts`、`evals/{compare,memory-compare,chatbi/run}.ts`：移除顶层硬编码根目录，接入 `resolveEvalIsolation` + `assertEvalTargetsAvailable`；收紧 `eval:compare` 与 `eval:memory` 为显式 `--dry-run|--real` 必选，封堵无参误调真实模型风险；`memory-compare` 冷/热两轮共享同一隔离 `MemoryStore`；修复 `harness.ts:55-60` `noUncheckedIndexedAccess` 空值守卫。
- `tsconfig.json` & `.gitignore`：把 `evals/{isolation,compare,memory-compare,score}.ts`、`evals/chatbi/*.ts`、`evals/runners/*.ts` 纳入 `pnpm typecheck`；`.gitignore` 追加 `/evals/results/dry-run/`。
- `tests/eval-isolation.test.ts`（7 例）：验证缺失/非法/冲突 `EVAL_RUN_ID`、模式守卫、路径映射、长期记忆物理隔离（不建全局 `tasks/_memory/`）、跨套件共存与重跑阻断、顶层禁写与 5 份 golden + 14 份 `evals/results/*` 校验和不变。

### (2) S2：全链路自动化回归测试（`fb5c3bb`，+13 例）
- `tests/index.test.ts`（+4 例）：
  1. 跨流水线同 `--session` 正反向串联（`dev` → `chatbi("2025年销量是多少")` → `ask("那华南呢")` 透传锁无死锁与口径继承；`chatbi(洗衣凝珠)` → `ask("为什么差评率最高")` 跨轮品类继承免澄清 `DONE`）；
  2. 预置旧 `turns.jsonl` 只读不迁 → 首次写入懒迁移（原文件字节不变、`legacySummary: true`）→ 同 `taskId` 断进程重入幂等（轮次不增、无重复路由）→ 新 `taskId` 增轮；
  3. 入口级 `commitSessionTurnSafely` 缺 `insights.md` 触发 `summary_unavailable` stderr 告警与同 `taskId` 补齐收敛 + `SessionBusyError` 守卫；
  4. 完整 `rihua`（8 次 `state.transition`）与 `chatbi`（6 次 `state.transition`）落盘四文件一致性（`ledger`/`requests`/`trace` LLM `attemptId` 集合 1:1 相等、`trace.jsonl` 零密钥/`costCNY`/`SELECT `）。
- `tests/session.test.ts`（+1 例）：旧 `turns.jsonl` 含坏 JSON 行与异构 `sessionId` 时只读过滤，懒迁移仅导入合法行且原文件字节不变。
- `tests/inspect.test.ts`（+2 例）：真实 Scout Codemode 落盘（正常子调用 + 被拦非只读 MCP 工具）→ `readTaskSnapshot` + `readTaskSessions` + `buildRuntimeTimeline`（父 `depth=0`、子 `tool.end`/`policy.blocked` `depth=1`、工具 ledger = 4）；`structured-turn` `node_budget_gate` 零账本拦截及 `inspect` 与 `taskUsage` 对账。
- `tests/usage.test.ts`（+3 例）：`_tui-*` print 与流式 abort 的 `taskUsage` 统计及 `globalUsage` 跳过；旧 `turns.jsonl` `sessionUsage` 只读与懒迁移前后等价；`src/usage.ts` CLI 全分支（Top N、`--task`、`--session` 含待补摘要脚注、互斥/损坏退出码 1）。
- `tests/panel-server.test.ts`（+3 例）：M7 前老任务 Fixture HTTP/SSE 零回写与 `ledger.jsonl` 追加 SSE 推帧；`DELETE /api/conversations/:id` 纯 `turns.jsonl`、双文件清理与损坏 `conversation.jsonl` 返 500 原子零删除；Panel 对 `_tui-*` 目录物理隔离（列表不显示、直查 404）。

### (3) S3：文档与治理同步
- 新建本交付记录（`docs/M7-8-delivery-record.md`）；更新 `docs/discipline/evaluation.md` 附录 B 补充 `EVAL_RUN_ID` 隔离参数口径；修正 `docs/demo.md:55` 的 `turns.jsonl` → `conversation.jsonl`；同步 `AGENTS.md`、`CODING-DISCIPLINE.md`（v2.16，严格 400 行，M7 总门禁仍为未勾选）及本地 `docs/agh-pi-sdk-refactor-plan.md` §8.6。

## 3. 发现未改 / 砍过什么 / 剩余风险归档

### 发现未改与剩余风险归档（M7-1…M7-7c 集中登记）

1. **评测真实分支仍为 legacy 调用（`evals/runners/tier-a.ts:184-210`）**：`tier-a.ts` 的 `--real` 分支仍用 `ledger.reserve/commit/rollback` + `provider.chat`；M7-8 保持不跑真实模型且按 R-SIM-06 不重写。
2. **临时测试探针未删（`evals/tmp-cache-probe.ts`）**：未挂 npm script、未纳入 `tsconfig.json`，保持不动禁跑。
3. **非原子 JSONL 与并发执行边界**：
   - Blackboard `writeJsonl` 为覆盖写（M7-3）；
   - 仅实现了 session 单写者锁与预算短锁，无跨进程同 `taskId` 执行级互斥锁（M7-5）；
   - `inspect.ts` 复用 `readJsonLines`，不对损坏文件末尾半行作特殊区分；`sessions/**` 原始 transcript 拒绝经通用产物接口预览（HTTP 400，M7-6）。
4. **Panel 会话删除语义（M7-5）**：`DELETE /api/conversations/:id` 保留任务业务产物（不可逆删除旧 `turns.jsonl`），刷新后回退为 `legacy-*` 单任务分组；前端 `App.tsx` 未作额外改造。
5. **Scout / MCP / Prompt 边界（M7-7b / ADR 0012）**：未过契约校验的预扣保留至 Scout `finally` 释放；MCP 连接错误原文仅落 `tasks/<taskId>/mcp.log` 不进 `gaps`；Tool Search 不启用；Codemode 使 Scout prompt 字节不再与 M2 完全一致。
6. **TUI 运行态边界（M7-7c / ADR 0014）**：无 `state.json`/`events.jsonl`，不进 Panel 列表与 `pnpm usage` 全局表（可 `pnpm usage --task <id>` 查）；`InteractiveMode` `process.exit(0)` 跳过 `finally`，极少数未执行预扣留 `reserved`；无 TTY 仅 `--print` 可自动化验证；`list_reviews` 在 `tui.ts` 与 `scout.ts` 为两处独立定义。
7. **后续包边界（M7-9 / M7-10 与 `read` 工具）**：`R-MEM-07`（`docs/discipline/memory.md`）、Pi 原生 compaction（当前各处 `compaction.enabled = false` 与 TUI 拦截保持不变）、`src/core/context-budget.ts` 以及 TUI `read` 工具/progressive disclosure 均明确未在 M7-8 提前触碰。

### 砍过什么（§16 / R-SIM-09）

- 不改造已自带 `tasks/evals/real-smoke/<runId>/` 隔离的 `evals/real-smoke.ts`（R-SIM-06）。
- 不修改 `src/index.ts` 增加 `rootDir` 参数：保持 `src/` 零改动，测试在 `beforeEach/afterEach` 快照恢复 `tasks/_memory/rihua/`。
- 不修改 `scripts/demo.ps1`（TUI 不写 `state.json`，避免混淆 Web 面板演示数据脚本职责）。
- 不新建非标文件名测试或公共测试辅助框架：按 `tests/<module>.test.ts` 就地扩展 5 个既有文件（+13 例）与 1 个隔离模块单测 `tests/eval-isolation.test.ts`（7 例）。
- 不提前新建 `docs/M7-gate-report.md`（留待 M7-9 与 M7-10 完成后总门禁签字时统一收口）。

## 4. 验收命令与实测结果

### 4.1 静态检查与自动化测试
| 命令 / 检查 | 结果 |
|---|---|
| `pnpm typecheck` | 退出码 `0`（已含 `evals/` 除 `tmp-cache-probe.ts` 外全部文件） |
| `pnpm lint` | 退出码 `0` |
| `pnpm test` | `Test Files 60 passed (60)`；`Tests 497 passed (497)`（含新增 7+13=20 例） |
| `pnpm panel:build` | `✓ built in 135ms`（118 modules） |
| `git diff --check` | 退出码 `0` |
| `(Get-Content CODING-DISCIPLINE.md -Encoding UTF8).Count` | `400`（严格 `<= 400`） |
| `git diff --name-only d9cc5d1 -- src/ package.json pnpm-lock.yaml` | 空（`src/` 与依赖零改动） |
| 三条红线静态扫描 | `src/core` 26 行既有命中（0 新增、`品类\|评论\|指标\|PRD\|广告法` 为 0）；跨流水线 import 0 |
| 5 份 golden + 14 份 `evals/results/*` SHA-256 | 全部精确未变（已在 `tests/eval-isolation.test.ts` 第 7 例固化断言） |

### 4.2 离线 CLI 全链路 & 隔离评测实录（`runId=m78s3aa43c7`，已清理并还原 `_memory/rihua`）
```text
pnpm dw:build -> fact_sales=40936, fact_reviews=40936, gmv=191382347.17
pnpm dev --topic "调研洗衣凝珠机会点" --task-id m7-8-rihua-m78s3aa43c7 --session m7-8-m78s3aa43c7 --dry-run -> state=DONE
pnpm chatbi --ask "2025年销量是多少" --task-id m7-8-chatbi-m78s3aa43c7 --session m7-8-m78s3aa43c7 --dry-run -> state=DONE status=ok
pnpm ask --input "那华南呢" --task-id m7-8-ask-m78s3aa43c7 --session m7-8-m78s3aa43c7 --dry-run -> kind=chatbi
pnpm ask --input "那华南呢" --task-id m7-8-ask-m78s3aa43c7 --session m7-8-m78s3aa43c7 --dry-run -> CONV_HARNESS_TURNS=3（幂等不增轮）
pnpm usage --session m7-8-m78s3aa43c7 -> 3 轮任务，LLM 调用数 12，tool 调用数 8，总延迟 561ms
pnpm tui --profile chatbi --dry-run --print "2025年洗衣凝珠销量是多少" --task-id _tui-m7-8-m78s3aa43c7 -> exit 0
pnpm usage --task _tui-m7-8-m78s3aa43c7 -> LLM 调用数 1，tool 调用数 0

$env:EVAL_RUN_ID="m7-8-m78s3aa43c7"
pnpm eval:compare --dry-run -> A=DONE(100.0%, 12/12), C=DONE(100.0%, 12/12, LLM=7, tool=2)，落盘 evals/results/dry-run/m7-8-m78s3aa43c7/
pnpm eval:memory --dry-run -> 冷启动=DONE(LLM=8), 预热=DONE(LLM=8)，审计 3 行落盘 tasks/evals-dryrun/m7-8-m78s3aa43c7/_memory/rihua-eval-mem/audit.jsonl
pnpm eval:chatbi --dry-run -> 50 题回归通过（exit 0，answer 31/31 100%），落盘 evals/results/dry-run/m7-8-m78s3aa43c7/chatbi-dry-run.md
pnpm eval:real-smoke -- --dry-run -> cases=28 differences=1（预期 rc08 dry-run 差异）
MEM_DIRS_BEFORE === MEM_DIRS_AFTER（全局 tasks/_memory 零新增目录）；CLEANUP_DONE=true
```

## 5. 提交记录

| 顺序 | 分支 | SHA | 说明 |
|---|---|---|---|
| 1 | `m7-8-regression` | `955a8f3` | `feat(m7-8): isolate eval runners by EVAL_RUN_ID and enforce typecheck`（S1：10 文件） |
| 2 | `m7-8-regression` | `fb5c3bb` | `test(m7-8): add end-to-end session, trace, codemode, usage and panel regression tests`（S2：5 文件） |
| 3 | `m7-8-regression` | `482ef93` | `docs(m7-8): archive delivery record and sync discipline status`（S3：交付记录与状态同步） |
| 4 | `main` | `482ef93` | 快进合并 `m7-8-regression`（合并基准 `d9cc5d1`），未 push |
| 5 | `main` | 本提交 | `docs(m7-8): record gate signature`（记录 2026-11-27 用户签字通过 M7-8；纪律 v2.17，无代码变更） |
