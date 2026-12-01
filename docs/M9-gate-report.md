# M9 总门禁报告：统一 Supervisor-Subagent 架构与纯 Web 化（M9-0…M9-5）

> 状态：**已通过（2026-12-02，用户授权自主验收）**。本报告把 M9 各包签字状态、门禁判据与全量验收实测集中在同一处；阶段结论以本报告为准，各包细节以其提交说明与代码/测试证据为准。

## 1. 结论

M9-0…M9-5 六个执行包全部交付并通过门禁。判据 5 项全绿：静态检查、全量测试（51 文件 / 419 用例）、三条红线与 R-ENV-06 扫描零违规、面板 HTTP/SSE 真机冒烟、现行入口文档链接 0 缺失。零成本 dry-run 评测（A/S、记忆冷热、ChatBI 50 题、28 题 smoke）全部通过；真实模型调用按 R-TST-07 未在本阶段执行。

## 2. 包清单与签字状态

| 包 | 内容 | 签字 | 提交 / 证据 |
|---|---|---|---|
| M9-0 | 治理立项、施工计划与纪律 v4.0 | 2026-12-02 | `e28b413`；`docs/M9-plan.md` |
| M9-1 | 进程内 Subagent 委托底座与父子 Trace | 2026-12-02 | `afbecf1`；`tests/harness/{subagent-runner,trace-recorder}.test.ts`（8 用例） |
| M9-2 | 三个专职子 Agent 与共享 `src/memory/` | 2026-12-02 | `1370ec4`；`tests/agents/*.test.ts`（31 用例）、`tests/memory-*.test.ts` |
| M9-3 | `supervisor` 主控编排与全场景 dry-run | 2026-12-02 | `a7f164a`；`tests/supervisor/*.test.ts`（18 用例） |
| M9-4 | Web 进程内直连、评测 A/S 切流、旧架构清理 | 2026-12-02 | `fddc98a`、签字同步 `a7a275f`；51 文件 / 419 用例基线 |
| M9-5 | 总门禁实测、文档收口与归档 | 2026-12-02 | 本提交（`docs(m9-5)`）；本报告 |

M9-4 删除 `src/{tui,index,usage,ask}.ts`、`src/core/routing*.ts`、`src/pipelines/**` 与过渡 CLI 脚本；M9-5 未新增业务能力。

## 3. 门禁判据（纪律 §12 M9 条目）

| # | 判据 | 结果 | 证据位置 |
|---|---|---|---|
| 1 | 静态检查：`typecheck` / `lint` / `panel:build` | 通过（均退出码 0） | §4.1 |
| 2 | 全量测试 | 通过（51 文件 / 419 用例） | §4.1 |
| 3 | 红线扫描：core 零业务词、子 Agent 零互引、panel 白名单、R-ENV-06 | 通过（全 0） | §4.4 |
| 4 | 面板 HTTP/SSE 冒烟与演示脚本 | 通过 | §4.3、§4.5 |
| 5 | 现行入口文档链接与命令口径 | 通过（现行文档 0 缺失；历史归档 57 条死链登记） | §5 |

附：零成本评测（A/S、记忆冷热、50 题、28 题 smoke）作为回归补充证据见 §4.2。

## 4. 全量验收实测（2026-12-02，`main` @ `a7a275f` + 本包改动）

环境：Node `v24.13.0`、pnpm `12.21.0`、Windows PowerShell 7。

### 4.1 静态检查与自动化测试

```text
pnpm typecheck   -> 退出码 0（tsc --noEmit）
pnpm lint        -> 退出码 0（eslint .）
pnpm panel:build -> ✓ 125 modules transformed / ✓ built in 144ms
pnpm test        -> Test Files 51 passed (51)
                    Tests 419 passed (419)
                    Duration 44.81s
git diff --check -> 退出码 0（提交前复核）
(Get-Content CODING-DISCIPLINE.md).Count -> 390（≤ 400）
```

### 4.2 隔离 dry-run 评测（`EVAL_RUN_ID=m9gate-20261202`）

```text
pnpm eval:compare --dry-run
| 档 | 终态 | 洞察 | 引用覆盖率 | checklist | ¥ | LLM | tool | wallclock(ms) | 缺口 |
| A  | DONE | 3    | 100.0%     | 12/12     | 0 | 0   | 0    | 4             | 0    |
| S  | DONE | 3    | 100.0%     | 12/12     | 0 | 8   | 6    | 965           | 0    |

pnpm eval:memory --dry-run
| 轮     | 终态 | 召回条数(audit) | LLM | 写入 |
| 冷启动 | DONE | 0               | 8   | —    |
| 预热   | DONE | 1               | 8   | update=1 / reject=0 |

pnpm eval:chatbi --dry-run
| 分类    | 题数 | 通过 | 通过率 |
| answer  | 31   | 31   | 100%   |
| clarify | 9    | 9    | 100%   |
| deny    | 5    | 5    | 100%   |
| empty   | 5    | 5    | 100%   |
| 合计    | 50   | 50   | 100%   |

pnpm eval:real-smoke -- --dry-run
runId=20261201224856-6utfu8 cases=28 differences=0
```

产物落 `evals/results/dry-run/m9gate-20261202/`（gitignore）与 `tasks/evals-dryrun/m9gate-20261202/`；未覆盖任何历史签字结果。

### 4.3 面板 HTTP/SSE 真机冒烟

固定端口 4321 启动 `pnpm panel` 后实测：

```text
GET /                       -> 200（726 bytes）
GET /api/tasks              -> 200（任务列表）
POST /api/dispatch          -> 200，taskId=2025年洗衣凝珠卖了多少钱-efb8dabb，dryRun=true
  （轮询 GET /api/tasks/:id）-> state=DONE degraded=false gaps=0
GET /api/tasks/:id/stream   -> SSE 首帧 ": connected"，随后 "data:" 快照含
                                4 条 state/subagent 事件、trace 父子 runId 与 checkpoint
GET  .../artifact?path=final-response.md -> 200（1575 bytes，答案由代码渲染事实表）
DELETE /api/tasks/:id       -> 200
DELETE /api/conversations/demo-… -> 200（会话与 5 个任务目录连同产物删除）
```

停止面板后端口释放（`127.0.0.1:4321` 不可再连）。

### 4.4 红线与依赖边界扫描

```text
R-LAY-01 src/core 业务词（品类|评论|指标|PRD|广告法） -> 0
R-LAY-08 src/agents 跨子 Agent import                 -> 0
R-LAY-09 src/panel/ui import 白名单（core|contracts|相对模块|react|zod） -> 0 违规
R-ENV-06 pi-* 内部 /dist/、/src/ import               -> 0
```

本包修复了唯一一处历史命中：`src/core/harness/structured-turn.ts:47` 注释中的业务词 `PRD`，改为中性表述（仅注释，零行为变化），登记见 §6.1。

### 4.5 演示脚本（`scripts/demo.ps1`）

```text
=== 纯问数 ===            state=DONE       degraded=False gaps=0
=== 模糊输入澄清 ===      state=CLARIFYING degraded=False gaps=0
=== 越权区域拒绝 ===      state=DONE       degraded=True  gaps=3
=== 超出覆盖区间 ===      state=DONE       degraded=True  gaps=2
=== 数据+评论混合调研 === state=DONE       degraded=False gaps=0
```

脚本通过面板 HTTP 派发（`dryRun: true`），每次使用独立会话，重复运行不复用旧任务；面板未启动时显式报错退出。

## 5. 纪律与仓库对齐（R-CHG-03）

- **命令口径**：`package.json` scripts 与 README、纪律附录 B 逐条对齐；`src/{tui,index,usage,ask}.ts` 与过渡 CLI 已删除，唯一应用入口为 `pnpm panel`。
- **文档现状**：`README.md`、`docs/demo.md`、`docs/rihua-agent-architecture.md` 已按 M9 现状重写；`CODING-DISCIPLINE.md` 升 v4.1（390 行）；`AGENTS.md`、`docs/M9-plan.md` 状态同步为 M9 通过。
- **文档链接**：79 份受控 Markdown 中，现行入口文档（README、AGENTS、纪律、M9 计划、demo、架构、本报告、分册）相对链接 **0 缺失**；剩余 57 条失效链接全部位于已签字历史归档（引用 `docs/adr/` 与 M9-4 删除的旧 `pipelines/`、`src/tui.ts` 等），按“归档只读”原则保留，登记见 §6.2。
- **破例清零**：`docs/exceptions.md` 既有条目均为已关闭；本包新增 3 项白名单扩容按 R-EXC-01 事前登记并在包内消化（§6.1）。

## 6. 偏差、风险与发现未改

### 6.1 白名单扩容登记（R-EXC-01）

| 日期 | 规则 | 原因 | 影响范围 | 消化 |
|---|---|---|---|---|
| 2026-12-02 | R-FLOW-02 白名单 | M9-5 原白名单未含计划文件、演示脚本与 core 注释 | `docs/M9-plan.md`（状态同步）、`scripts/demo.ps1`（CLI 删除后已不可运行）、`src/core/harness/structured-turn.ts`（1 行注释去业务词） | 本包内完成，无遗留 |

### 6.2 发现未改

1. **57 条历史归档死链**：均位于 M1–M8 的签字/交付报告与 M6 展示文档，引用已删除的 `docs/adr/` 与旧 `src/pipelines/**`。改归档等于篡改历史证据，本包只读保留，并以上述“现行文档 0 缺失”作为可验收口径。
2. **M8 仍为“待签字”**：`docs/MEM-refactor-delivery.md` 的签字状态不在本包白名单，M9 以其实现为基线，不代为签字。
3. **`docs/platform-blueprint.md` 仍描述 M1–M6 路线图与双流水线**：平台级蓝图不在 M9-5 白名单；M9 现状以 `docs/M9-plan.md` 与 `docs/rihua-agent-architecture.md` 为准。
4. **历史报告中的旧命令**：M1–M7 报告保留 `pnpm dev/chatbi/ask` 等当时命令，属历史证据，不批量改写。
5. **真实模型跑批未执行**：R-TST-07 要求当轮授权；本门禁全部为零成本 dry-run，报告数字不代表模型质量。

### 6.3 砍过什么

- **不修历史归档死链**：改 15 份已签字报告只为让链接变绿，会污染证据链；改为登记 + 现行文档零缺失口径。
- **不重建 `docs/adr/` 桩目录**：用户 2026-12-01 已明确取消 ADR 目录，建桩属于反向违背决定。
- **不给门禁单建“证据快照”目录**：命令与关键输出直接写进本报告，可复跑。
- **不让 `scripts/demo.ps1` 自启动/自关闭面板**：避免留下后台进程或误杀用户已开的面板；保持“显式两终端”。
- **不跑真实模型**：无当轮授权，且 dry-run 已覆盖调度、护栏与产物链路。

## 7. 交付物索引

- 阶段规划：[docs/M9-plan.md](M9-plan.md)
- 架构现状：[docs/rihua-agent-architecture.md](rihua-agent-architecture.md)
- 演示指南：[docs/demo.md](demo.md)
- 入口文档：[README.md](../README.md)、[AGENTS.md](../AGENTS.md)、[CODING-DISCIPLINE.md](../CODING-DISCIPLINE.md)（v4.1）
- 历史阶段：[M7 门禁报告](M7-gate-report.md)、[M7 真实模型跑批](M7-real-model-eval-report.md)、[M8 记忆重构交付](MEM-refactor-delivery.md)

## 8. 签字

| 项 | 内容 |
|---|---|
| 验收人 | 用户（2026-12-02 授权自主验收） |
| 结论 | M9 通过，阶段关闭 |
| 备注 | 全部为零成本 dry-run 与本地 HTTP 冒烟；真实模型调用未执行；历史归档死链 57 条登记保留 |
