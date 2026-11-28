# M7 总门禁报告：Pi SDK 生态迁移（M7-0…M7-11）

> 状态：**已通过（2026-11-28，用户验收签字）**。本报告把 M7 各包签字状态、门禁判据与全量验收实测集中在同一处，供复核与追溯；**阶段结论以本报告为准，各包细节仍以其交付记录为准**。

## 1. 结论

M7（Pi SDK 生态迁移）**M7-0 预备记录与 13 个执行包（M7-1…M7-11，其中 M7-7 拆为 7a/7b/7c）已全部交付并签字通过**。门禁判据 7 项全绿（见 §3），全量回归 3 次中 2 次直接全绿、1 次暴露并修掉一条既有的测试超时脆弱点（§6.1）。三条红线与 R-ENV-06 静态扫描零违规，破例登记全部关闭。

## 2. 包清单与签字状态

| 包 | 内容 | 签字 | 证据 |
|---|---|---|---|
| M7-0 | 只读基线预备 | 2026-11-25 | [ADR 0010](adr/0010-m7-phase-governance.md) |
| M7-1 | Plan 运行时 + 请求预算/崩溃恢复 | 2026-11-26 | `tests/harness/{request-budget,virtual-model}.test.ts`、`docs/M7-4-delivery-record.md` |
| M7-2 | ChatBI Query AgentSession 迁移 | 2026-11-26 | [M7-2 交付记录](M7-2-delivery-record.md) |
| M7-3 | rihua Scout AgentSession 迁移 | 2026-11-26 | [M7-3 交付记录](M7-3-delivery-record.md) |
| M7-4 | Structured turns + VirtualModel + 意图路由账本统一 | 2026-11-26 | [M7-4 交付记录](M7-4-delivery-record.md) |
| M7-5 | SessionManager 迁移（会话单写者锁） | 2026-11-26 | [M7-5 交付记录](M7-5-delivery-record.md) |
| M7-6 | Pi trace.jsonl + 面板双事实源 | 2026-11-27 | [M7-6 交付记录](M7-6-delivery-record.md) |
| M7-7a | rihua Skills → SKILL.md + Pi Skill loader | 2026-11-27 | [M7-7a 交付记录](M7-7a-delivery-record.md) |
| M7-7b | Codemode + MCP Extension（codemode 曝光） | 2026-11-27 | [M7-7b 交付记录](M7-7b-delivery-record.md)、[ADR 0012](adr/0012-m7-7b-codemode-mcp.md) |
| M7-7c | TUI（`InteractiveMode`/`runPrintMode` 宿主） | 2026-11-27 | [M7-7c 交付记录](M7-7c-delivery-record.md)、[ADR 0014](adr/0014-tui-profiles-and-budget.md) |
| M7-8 | 全量回归 + 评测 `EVAL_RUN_ID` 隔离 | 2026-11-27 | [M7-8 交付记录](M7-8-delivery-record.md) |
| M7-9 | `R-MEM-07` 纪律修订（Pi 原生 compaction 治理） | 2026-11-28 | [M7-9 交付记录](M7-9-delivery-record.md)、[ADR 0015](adr/0015-r-mem-07-native-compaction-governance.md) |
| M7-10 | Pi 原生 compaction 接入（scout / tui 启用，其余双关） | 2026-11-28 | [M7-10 交付记录](M7-10-delivery-record.md) |
| M7-11 | 遗留收口：Blackboard 原子写 / `.run.lock` 执行锁 / tier-a 迁 AgentSession / 删一次性探针 | 2026-11-28 | [M7-11 交付记录](M7-11-delivery-record.md) |

拆包顺序与治理依据见 [ADR 0010](adr/0010-m7-phase-governance.md)、[ADR 0011](adr/0011-m7-7-resequence-and-skill-injection.md)。M7-10 与 M7-11 拆成两个独立提交（`f3d0e55`、M7-11 合并前的 `839d6aa`），共享文件按 hunk 拆分。

## 3. 门禁判据（纪律 §12 M7 条目）

| # | 判据 | 结果 | 证据位置 |
|---|---|---|---|
| 1 | 各执行包按白名单交付、逐包签字 | 通过（M7-0 预备 + 13 包） | §2 表 + 各交付记录「白名单 + SHA-256」 |
| 2 | 全量回归：`pnpm typecheck` / `lint` / `test` / `panel:build` | 通过 | §4.1 |
| 3 | 离线端到端：dev / chatbi / ask / usage / tui 双 profile | 通过 | §4.2 |
| 4 | 隔离 dry-run 评测：A/C 对比、记忆冷热、chatbi 50 题 | 通过 | §4.3 |
| 5 | 三条红线（core 零业务词、跨流水线零 import、panel 白名单）+ R-ENV-06 | 通过（全 0） | §4.4 |
| 6 | 文档与纪律对齐（R-CHG-03）：命令口径、链接、破例清零 | 通过 | §5 |
| 7 | 阶段内无未消化破例（R-EXC-03） | 通过（4 条全部关闭） | `docs/exceptions.md` |

## 4. 全量验收实测（2026-11-28，`main` @ `839d6aa` + 本报告改动）

### 4.1 静态检查与自动化测试

```text
pnpm typecheck     -> 退出码 0（tsc --noEmit）
pnpm lint          -> 退出码 0（eslint .）
pnpm panel:build   -> ✓ built in 136ms
pnpm test          -> Test Files 63 passed (63) / Tests 517 passed (517) / Duration 60.47s
pnpm test（复跑）   -> Test Files 63 passed (63) / Tests 517 passed (517) / Duration 64.70s
git diff --check   -> 退出码 0
(Get-Content CODING-DISCIPLINE.md).Count -> 400（严格 ≤ 400）
```

### 4.2 离线 CLI 全链路（`--dry-run`，零出网）

```text
pnpm dev --topic "调研洗衣凝珠机会点" --task-id m7gate-rihua --session m7gate-s1 --dry-run
  -> taskId=m7gate-rihua state=DONE
pnpm chatbi --ask "2025年洗衣凝珠销量是多少" --task-id m7gate-chatbi --session m7gate-s1 --dry-run
  -> taskId=m7gate-chatbi state=DONE status=ok
pnpm ask --input "那华南呢" --task-id m7gate-ask --session m7gate-s1 --dry-run
  -> kind=chatbi intent=chatbi confidence=0.80 method=keyword（沿用上一轮流水线）
pnpm usage --session m7gate-s1
  -> 单段对话：m7gate-s1（3 轮任务）LLM=12 / tool=8
pnpm tui --profile chatbi --dry-run --print "2025年销量是多少"  -> 退出码 0
pnpm tui --profile rihua  --dry-run --print "调研洗衣凝珠"      -> 退出码 0
```

产物落 `tasks/m7gate-*` 与 `tasks/_tui-*`，验收后已清理；`*.lock` / `*.tmp-*` 零残留。

### 4.3 隔离 dry-run 评测（`EVAL_RUN_ID=m7gate-20261128`）

```text
pnpm eval:compare --dry-run
| 档 | 终态 | 洞察 | 引用覆盖率 | checklist | LLM | tool | 缺口 |
| A  | DONE | 3    | 100.0%     | 12/12     | 0   | 0    | 0    |
| C  | DONE | 3    | 100.0%     | 12/12     | 7   | 2    | 0    |
pnpm eval:memory --dry-run  -> 冷/热均 DONE，审计 3 行
pnpm eval:chatbi --dry-run  -> answer 31/31 100%（50 题集，分类通过率全绿）
```

> 口径：M3/M4 已定案「暂不跑真实模型跑批」，M7 门禁当时按零出网验收；**门禁后用户另行授权并已执行真实跑批（2026-11-28）**，结果见 [M7 真实模型跑批报告](M7-real-model-eval-report.md)：A 档 DONE（6 洞察 / 100% / 12-12 / ¥0.054）、C 档方差大（3 次 0/6/0 洞察）、ChatBI 50 题 46/50。历史 dry-run 数字与归档 `evals/results/compare-glm53-low.md` 保持不变。

### 4.4 红线与依赖边界扫描

```text
R-LAY-01 src/core 业务词（品类|评论|指标|PRD|广告法）命中 -> 0
R-LAY-02/08 跨流水线 import                              -> 0
R-LAY-09 panel 越界 import（pipelines/mcp/evals）        -> 0
R-ENV-06 pi-* 内部 /dist/ import                         -> 0
```

## 5. 纪律与仓库对齐（R-CHG-03）

- **命令口径**：附录 B 13 条命令与 `package.json` scripts 逐条对齐（`mcp:rihua-data` / `mcp:dw` / `dw:build` / `memory:list` / `usage` / `tui` 等均存在），无漂移。
- **文档链接**：仓库内 73 份受版本控制 Markdown、263 条相对链接，`missing=0`（脚本逐条 `Test-Path` 校验）。
- **破例清零**：`docs/exceptions.md` 4 条（B 档移除、M5.5 三项二期化、core 接口提前抽、M6 视频取消）全部标注"已消化/关闭"，无开放条目。
- **分册同步**：`docs/discipline/evaluation.md`（`EVAL_RUN_ID` 隔离）、`docs/discipline/memory.md`（`R-MEM-07` / §17.1）与主册一致。
- **已知非问题**：本地研究目录 `docs/agh-pi-sdk-refactor-research/`（`.gitignore:16` 忽略、不受版本控制）内 `M7-8-progress.md` 有 1 条失效相对链接，不进仓库文档口径。

## 6. 偏差、风险与发现未改

### 6.1 门禁期间修掉的一条测试脆弱点（本报告唯一代码级改动）

`tests/usage.test.ts`「M7-8：CLI 入口覆盖全局、--task、--session…」用例显式超时由 `30_000` 调至 `120_000`。

- 现象：门禁首跑 `Test timed out in 30000ms`，该用例实测耗时 32929ms；单文件跑同用例 12.2s，能过。
- 定性：**负载放大**，不是断言失败——该用例真实 `spawnSync` 5 次 `tsx` 子进程，20 路并行（同时有 DuckDB 建库 59s、panel-overview 28s）时单次启动被拖到 6–10s。与 M7-5/M7-6/M7-7c 记录过的"默认超时对本仓过紧"同一类问题，只是这条用例自己带了显式 30s 而没吃到全局口径。
- 处置：只改这一处显式超时（1 行 + 注释），不动断言、不动全局 `testTimeout`（全局 30s 对真挂死仍有效）。改后连跑 2 次全绿（§4.1）。
- 判定：**不构成 M7 功能缺陷**；M7-11 之前该用例一直处于 29.9s 边缘，属既有隐患，门禁把它暴露出来。

### 6.2 发现未改（跨包累积登记）

1. ~~A 档真实模型跑批未执行~~ → **已执行（2026-11-28，用户授权）**，结论与缺陷记录见 [M7 真实模型跑批报告](M7-real-model-eval-report.md)；其中暴露的「维度取值域未暴露」「越权治理可被维度选择绕过」两条列为后续独立包。
2. `bootstrapAsk` 的路由决策写入不在 `.run.lock` 保护范围内（M7-11 登记）。
3. TUI 不加 taskId 执行锁（taskId 出厂唯一，无真实并发路径）。
4. 账本/事件/trace 的 `appendFileSync` 中途被杀可留半行，读取方显式失败不做容错（R-ERR-03）。
5. 面板「删除任务」与运行中任务并发无状态守卫（既有行为）。
6. `src/core/context-budget.ts` 的 `compactMessages()` 已在 M7-10 删除，历史任务 `events.jsonl` 里的 `context.compacted` 仍可读（只增不改）。
7. 本机 pnpm 装包需在终端/更高权限下执行（DSH 沙箱内 store 写权限失败），属环境事实非代码问题。

### 6.3 砍过什么（本门禁阶段）

- 不新建「M7 汇总任务包文档」：13 个包的任务包与证据已分散在各自交付记录与 `docs/agh-pi-sdk-refactor-plan.md` §8，汇总只增加一份需要同步的副本。
- 不改动任何已签字历史报告：M7-8 遗留登记保留原文，由 M7-11 记录标注已收口。
- 不为门禁单独加"证据快照"目录：命令与关键输出直接写进本报告，可复跑。

## 7. 交付物索引

- 阶段规划：[ADR 0010](adr/0010-m7-phase-governance.md)、[ADR 0011](adr/0011-m7-7-resequence-and-skill-injection.md)
- 落地口径：[ADR 0012](adr/0012-m7-7b-codemode-mcp.md)（Codemode/MCP）、[ADR 0013](adr/0013-settings-contract-layer.md)（设置契约层）、[ADR 0014](adr/0014-tui-profiles-and-budget.md)（TUI）、[ADR 0015](adr/0015-r-mem-07-native-compaction-governance.md)（compaction 治理）
- 分包证据：[M7-2](M7-2-delivery-record.md)…[M7-11](M7-11-delivery-record.md) 交付记录、[M7-8](M7-8-delivery-record.md)（全量回归与隔离基线）
- 纪律：[CODING-DISCIPLINE.md](../CODING-DISCIPLINE.md) v3.3（M7 门禁已勾选）、[docs/discipline/](../docs/discipline/) 分册
- 归档报告：[M6 门禁](M6-gate-report.md) → [M7 门禁](M7-gate-report.md)（本文件）

## 8. 签字

| 项 | 内容 |
|---|---|
| 验收人 | 用户（唯一批准人） |
| 结论 | M7 通过，阶段关闭 |
| 日期 | 2026-11-28 |
| 备注 | 真实模型跑批仍按 M3/M4 既定决定不执行；未消化破例为 0 |
