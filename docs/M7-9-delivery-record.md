# M7-9 交付记录：`R-MEM-07` 纪律修订与原生 Compaction 治理边界

> 状态：**已签字通过（2026-11-28）**。本包为 M7-9 纯治理与纪律修订交付（仅修改/新建 6 份文档，`src/`、`tests/`、`evals/`、`package.json`、`pnpm-lock.yaml` 与历史档案零改动）；本签字解除 [ADR 0010](adr/0010-m7-phase-governance.md) 对 M7-10 的纪律前置门禁阻塞，但**不自动授权 M7-10 开工**（M7-10 仍须独立四段式任务包与白名单确认）；在 M7-10 验收落地前，各处 Pi 原生 compaction 继续保持自动关闭与手动拦截双关。

## 1. 基线与范围

- 前置基线：`main` @ `1492de6ebdabc99260622cef00686288bf49f920`（M7-8 签字提交，干净工作树；`git status --short` 为空）。
- 协作方式：在 `main` 干净基线上按 6 文件白名单多角色并行交付（`@discipline-author` 负责纪律分册与 ADR 0015，`@governance-author` 负责主册、指针、本地计划与本交付记录，`@verifier` 只读独立验收）。
- 治理前置：M7-0…M7-8 均已签字通过；严守 [CODING-DISCIPLINE.md](../CODING-DISCIPLINE.md) §1.1 四段式、§15 变更规则（`R-CHG-02` 改判据升大版本至 `v3.0`、`R-CHG-04` 硬上限 `<= 400` 行）、§16 简洁纪律与三条红线；包级并行依据见 [ADR 0010](adr/0010-m7-phase-governance.md)。

### 6 文件白名单与修改前 SHA-256

| # | 文件 | 操作 | 修改前 SHA-256（基线 `1492de6`） | 归属 |
|---|---|---|---|---|
| 1 | `docs/discipline/memory.md` | M | `AF98A4A0BDC6D3C50972B85EA923E4FC538B6F457922C8137C61CFC921121583`（见注 1） | `@discipline-author` |
| 2 | `docs/adr/0015-r-mem-07-native-compaction-governance.md` | A | —（新建） | `@discipline-author` |
| 3 | `CODING-DISCIPLINE.md` | M | `D291F20ADCAB4F0433B44FC654B1ED842049BC8540E1DE3F67F19D3FCFC23A27`（严格 400 行，LF） | `@governance-author` |
| 4 | `AGENTS.md` | M | `8B6BE3D0F915D523DC36C653C7858C42E53805F306B23857ADF14E898F93B828`（17 行，LF） | `@governance-author` |
| 5 | `docs/agh-pi-sdk-refactor-plan.md` | M | `2E2D868974192D86B0CF485A54AAABF963762185C9FECAAB02B54BDAD6ECA79A`（见注 2） | `@governance-author` |
| 6 | `docs/M7-9-delivery-record.md` | A | —（新建，本文件） | `@governance-author` |

> **表注 1**：`docs/discipline/memory.md` 在基线提交 `1492de6ebdabc99260622cef00686288bf49f920` 的 `git show` 原始字节（2,620 B，LF）与修改前工作区文件（`git ls-files --eol` 为 `i/lf w/lf attr/text=auto eol=lf`）经 `Get-FileHash -Algorithm SHA256` 实测完全一致，均为 `AF98A4A0BDC6D3C50972B85EA923E4FC538B6F457922C8137C61CFC921121583`；若在 CRLF 检出环境换算（2,638 B），对应哈希为 `7B9F6517FF8A46F0DC9F08EDE48B7D85ADACADC37C3813E15320DDAFF0098EFB`。
> **表注 2**：`docs/agh-pi-sdk-refactor-plan.md` 被 `.gitignore:15` 忽略，属本地规划文档，以上为修改前工作副本（445 行，LF）实测 SHA-256。

## 2. 已改

### (1) 记忆纪律分册与治理 ADR（`@discipline-author` 并行交付）
- [docs/discipline/memory.md](discipline/memory.md)（29 行）：保持 `R-MEM-01..08` 编号不变，修订 L17 `R-MEM-07` 主表项（跨任务业务会话保持确定性代码，任务内 `AgentSession` transcript 允许对通过门禁的 profile 启用 Pi 原生 compaction，未过门禁前保持自动与手动双关），并在 L20–L29 新增 `### 17.1 R-MEM-07 实施细则：Pi 原生 Compaction 边界（M7-9 修订）`（含适用范围与默认双关、阈值与保留窗口常量化 `R-TYP-04`、关键上下文锚点与 `toolCall`/`toolResult` 配对完整、三触发路径经唯一预算包装器 `requests.jsonl`+`ledger.jsonl` 与不足零调用/降级兜底、`trace.jsonl` 脱敏边界、8 类离线测试门禁与清理 `compactMessages`/保留 `estimateTokens` 与 `estimateMessageTokens` 等 6 条硬约束）。
- [docs/adr/0015-r-mem-07-native-compaction-governance.md](adr/0015-r-mem-07-native-compaction-governance.md)（58 行，新建）：按 `R-DOC-03` 全中文撰写，状态已随门禁签字更新为 `已随 M7-9 门禁签字确认（2026-11-28）`，含「背景（L7–L19）/ 选项（L21–L27）/ 决定（L29–L51）/ 后果（L53–L58）」四段，明确局部演进取代 ADR 0002 第 1 条且不回改 ADR 0002、与 ADR 0010 / ADR 0014 对齐、不自动授权 M7-10 开工且不放宽其他红线。

### (2) 主纪律、根指针、本地计划与交付记录（`@governance-author` 交付 + 签字同步）
- `CODING-DISCIPLINE.md`（保持严格 400 行，守住 `R-CHG-04` 硬上限）：
  - L8：版本于首轮交付按 `R-CHG-02`（修订判据升大版本）从 `v2.17` 升至 `v3.0`，并随本次用户签字按 `R-CHG-02` 同步至 `v3.1`，记录 M7-9 `R-MEM-07` 纪律修订已签字通过（ADR 0015）、M7-10 未开工；
  - L278–L280（§12 M7 门禁）：同步 M7-9 已签字通过状态与 [docs/M7-9-delivery-record.md](M7-9-delivery-record.md) / [ADR 0015](adr/0015-r-mem-07-native-compaction-governance.md) 链接，M7 总门禁 `- [ ]` 保持未勾选；
  - L333（§15 变更记录）：原地在同一行末追加 `v3.0` 交付条目与 `v3.1` 签字条目，未新增行，也未改动 §14 裁决表。
- `AGENTS.md`：仅更新 L17 阶段进度指针末尾，同步 M7-9 `R-MEM-07` 纪律修订已签字通过（`v3.1`、ADR 0015、本交付记录），M7-10 尚未开工。
- `docs/agh-pi-sdk-refactor-plan.md`：同步 L3 文首修订说明、§8.6 进度总述与 M7-9 行（L401）以及 §8.8 状态说明（L443），标明 M7-9 已签字通过（2026-11-28），M7-10 仍须独立开包并完成验收，在此之前保持 compaction 双关。
- `docs/M7-9-delivery-record.md`：新建并同步签字态的本交付记录。

## 3. 发现未改 / 砍过什么

### 发现未改
1. **`docs/adr/0002-memory-layer.md`**：历史已采纳 ADR（2026-11-18）保持原样未改；工作记忆压缩路线由新 ADR `0015` 局部演进取代其第 1 条，不回改历史文件。
2. **历史门禁与交付报告**：`docs/M2.5-gate-report.md`、`docs/M6-gate-report.md`、`docs/M7-8-delivery-record.md` 等所有既有阶段报告保持未改。
3. **`docs/rihua-agent-architecture.md` §8.4（第 355–366 行）**：当前仍描述 M2.5 的确定性 `context-budget.ts` 实现，本次按白名单约定暂未改动，留待 M7-10 代码切换时同轮更新。
4. **`src/core/context-budget.ts`**：`estimateTokens`（L14）、`estimateMessageTokens`（L25）与 `compactMessages`（L50）均未改动；前两者仍被 `src/core/harness/request-budget.ts` 与 `src/pipelines/rihua/memory/{recall,writer}.ts` 消费，`compactMessages` 仍被 `src/pipelines/rihua/nodes/scout.ts` 消费。
5. **`src/tui.ts` 与全部 `compaction.enabled = false` 开关**：`src/core/harness/structured-turn.ts:103` 的 `createHarnessSettingsManager()` 默认 `compaction: { enabled: false }`（供 `structured-turn.ts`、`routing.ts`、`query.ts`、`scout.ts`、`tui.ts` 共用）与 `src/tui.ts:141` 的 `pi.on('session_before_compact', () => ({ cancel: true }))` 手动拦截均保持未改。
6. **源码、测试、评测与依赖**：`src/`、`tests/`、`evals/`、`package.json`、`pnpm-lock.yaml` 全量保持零改动。

### 砍过什么（§16 / R-SIM-09）
1. **砍掉“纪律 Markdown 文本单测”**：不在 `tests/` 新增匹配纪律文本关键字的单测（`R-SIM-02` / `R-SIM-03`），避免把文档排版/措辞固化为测试维护税；文档一致性通过交付核验、链接扫描与行数检查保障。
2. **暂不动 `docs/rihua-agent-architecture.md` §8.4**：在 M7-10 原生 compaction 代码上线前不提前改写架构 §8.4，留待 M7-10 代码变更同轮按 `R-DOC-02` 同步，防止架构描述超前于代码现状。
3. **不在 `CODING-DISCIPLINE.md` §14 裁决表加行**：基线主册已达 400 行硬上限（`R-CHG-04`），不扩表加行；将 `R-MEM-07` 细则留在分册 `docs/discipline/memory.md` §17.1、将取舍决策落在 ADR `0015`，主册仅原地更新 L8、L278–L280、L333。
4. **不提前新建 `docs/M7-gate-report.md`**：M7-10 尚未开工，M7 总门禁未闭环，不提前建阶段门禁报告，也不提前勾选 `CODING-DISCIPLINE.md` §12 的 M7 总门禁 `- [ ]`（`R-FLOW-05`）。

## 4. 验收命令与实测结果

> 以下数据由独立只读验收员 `@verifier` 在 `main` @ `1492de6ebdabc99260622cef00686288bf49f920` 上实测产出并回填（全流程未改动任何源码、测试、评测与依赖）。

| 检查项 | 实测结果 |
|---|---|
| `git rev-parse HEAD` | `1492de6ebdabc99260622cef00686288bf49f920` |
| `git status --short --branch` | `## main`，tracked `M` 仅 `AGENTS.md`、`CODING-DISCIPLINE.md`、`docs/discipline/memory.md`；untracked `??` 仅 `docs/M7-9-delivery-record.md`、`docs/adr/0015-r-mem-07-native-compaction-governance.md`（另含 `.gitignore` 本地更新的 `docs/agh-pi-sdk-refactor-plan.md`） |
| `git diff --name-only HEAD` | `AGENTS.md`、`CODING-DISCIPLINE.md`、`docs/discipline/memory.md` |
| `git diff --name-only HEAD -- src/ tests/ evals/ package.json pnpm-lock.yaml`（及 `ADR 0002` / `M7-8` / `rihua-agent-architecture.md`） | 空（0 改动） |
| `(Get-Content CODING-DISCIPLINE.md -Encoding UTF8).Count` | `400`（严格 `<= 400`） |
| `git diff --check` 与格式检查 | `git diff --check` 退出码 `0`；6 文件均 `crlf=0`、行尾空格 `0`（含 `docs/agh-pi-sdk-refactor-plan.md` 445 行 `\s+$` 匹配数 `0`） |
| 6 文件相对 Markdown 链接扫描 | `TOTAL_MISSING_LINKS=0`（`memory.md` 5/5、`ADR 0015` 17/17、`CODING-DISCIPLINE.md` 26/26 相对链接、`AGENTS.md` 23/23、`agh-pi-sdk-refactor-plan.md` 30/30 相对链接、`M7-9-delivery-record.md` 6/6，共 107 条相对链接全部存在） |
| `pnpm typecheck`（`tsc --noEmit`） | 退出码 `0` |
| `pnpm lint`（`eslint .`） | 退出码 `0` |
| `pnpm test`（`vitest run`） | 退出码 `0`；`Test Files 60 passed (60)`，`Tests 497 passed (497)`，`Duration 57.38s` |
