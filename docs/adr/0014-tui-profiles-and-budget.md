# ADR 0014：TUI 的宿主形态、profile 工具面与预算口径

> 状态：M7-7c 交付时提交，已随 M7-7c 门禁签字确认（2026-11-27）。本 ADR 只裁决 TUI 的实现形态与预算/观测口径，不改 M1–M7-7b 已签字结论，不放宽 ADR 0008 的 MCP 边界与 R-BUD/R-DAT 规则，也不构成 M7-8 的开工授权。

## 背景

迁移计划 §5.6/§8.6 要求 M7-7c 新增 `pnpm tui --profile chatbi|rihua`，宿主为 Pi 原生 `InteractiveMode` / `runPrintMode`。开包前的只读核查给出四条硬事实，决定了可用形态：

1. 两个 mode 吃的都是 **`AgentSessionRuntime`**（`pi-coding-agent` `dist/modes/interactive/interactive-mode.d.ts:140`、`dist/modes/print-mode.d.ts:27`），不是 `AgentSession`；`/new`、`/fork`、`/resume` 会经同一 runtime factory 重建会话（`dist/core/agent-session-runtime.js`）。
2. `runtimeHost.dispose()` 会 `abort → emit session_shutdown → dispose`，而 `InteractiveMode.shutdown()` 在 dispose 后直接 `process.exit(0)` —— **`finally` 不会执行**，工具预扣必须在 `session_shutdown` 里释放。
3. 手动 `/compact` 直接调 `session.compact()`，不读 settings 的 compaction 开关；唯一能同时拦住 threshold / overflow / 手动三条路径的是 `session_before_compact → {cancel:true}`（`dist/core/extensions/types.d.ts:1157`、`agent-session.js:2349-2362`）。
4. `PI_OFFLINE` 关闭 Pi 的安装遥测、`pi.dev` 版本检查、扩展包更新检查与模型目录刷新（`interactive-mode.js:862,959,1105`、`utils/version-check.js`），而 pi-ai / pi-agent-core 完全不读它 —— 用它保证零网络不会影响模型请求。

ADR 0011 §2 把 progressive disclosure 留给"有 `read` 工具的 TUI"，但那需要先有路径逃逸守卫（仓库根有 `.env`，含 `ZHIPU_API_KEY`）；本包不具备该前置条件。

## 选项

| 选项 | 做法 | 代价 |
|---|---|---|
| A. 自写 readline REPL 复用 `bootstrapAsk` | 每行输入转调既有流水线 | 放弃"TUI 迁到 Pi 原生能力"的迁移目标；交互会话与流水线语义混淆 |
| **B. Pi 原生 TUI + 只读 profile 工具** | `InteractiveMode`/`runPrintMode` 承接 `AgentSessionRuntime`，工具面为语义层三件套或评论分页，预算/账本/trace 沿用现有底座 | 需要自己解决会话替换重挂包装器、压缩关闭、离线与任务目录口径 |
| C. 只交付 `--print` | 不做交互渲染 | 不满足门禁"确认退出/abort/资源释放"的交互语义，也丢掉了 Pi TUI 的展示价值 |

## 决定

采用 **B**：

1. **宿主与接缝**：`createAgentSessionRuntime(factory, …)`；预算包装器（`wrapAgentStreamWithBudget`）与 trace recorder 写在 factory 内，因此 `/new`、`/fork` 重建的会话同样被计量。`resourceLoaderOptions` 复用结构化节点的隔离组合（`noExtensions/noSkills/noPromptTemplates/noThemes/noContextFiles`），`settingsManager` 复用 `createHarnessSettingsManager()`（compaction off、cacheWarming off、provider retries 0）。
2. **任务目录 = `tasks/_tui-<ASCII 戳>`（单层）**：账本、`requests.jsonl`、`trace.jsonl` 与 Pi transcript 都落在这里（R-LAY-05）。不写 `state.json`、不写 `events.jsonl`（没有状态机转移可发）。不采用 `tasks/_tui/<stamp>` 嵌套：账本 journal 的 `taskId` 取目录 basename，嵌套会让它与 trace/`taskDir` 口径分裂（实测过一次）。
3. **节点身份复用被托管的 agent**：chatbi → `query`，rihua → `scout`。预算表 `{ <node>: GLOBAL_BUDGET }`，不新造数字；`deadlineMs = 启动时刻 + GLOBAL_BUDGET.wallclockMs` 同时喂给 LLM 包装器与工具预扣（15 分钟后拒绝新调用，不打断在途流）。
4. **交互会话必须限制单次输出预扣**：`requestedMaxOutputTokens = DEFAULT_STRUCTURED_MAX_OUTPUT_TOKENS`(4096)。不设时单次预扣按物理模型 128k 上限吃掉大半预算（M7-1 该常量的注释即同一问题），多轮会话会在预算尾部莫名被拒。
5. **两个 profile 都只读**：chatbi 复用 `createQueryTools` + `QUERY_AGENT_SYSTEM_PROMPT`（含裸 SQL 阻断与语义越权映射）；rihua 在 TUI 内定义 `list_reviews`（name/description 与 `SCOUT_TOOLS[0]` 同文，第 2 处实现，R-SIM-03）。都不提供 `save_batch`：采集语义依赖 plan/目标条数，属 Scout 节点。
6. **不挂 skills / MCP / Codemode / tool_search，也不暴露 `read`/`bash`**：progressive disclosure 需要 `read`，而 `read` 可读仓库 `.env`；缺路径逃逸守卫前不加，另立包。登记为"砍过什么"。
7. **M7-10 前压缩双重关闭**：settings `compaction.enabled=false`（自动/阈值）+ `session_before_compact` 取消（手动 `/compact`）。两条路径各有真实触发点，不是重复防御。
8. **离线只作用于 Pi 自身的网络副作用**：`PI_OFFLINE=1` 只在 TUI 的直接执行块设置；模型请求走本仓 provider，不受影响。`--dry-run` 用确定性 runtime，零成本、零网络。
9. **`--print` 是一等入口**：`runPrintMode(host, {mode:'text', initialMessage})` 返回退出码，供脚本与无 TTY 环境使用，也是本包可自动化验证的完整路径；交互渲染的完整回路（打字 / Esc / `/quit`）只做人工 smoke。
10. **工具预扣释放双保险**：`session_shutdown` 钩子（会话替换与 quit）+ `runTui` 的 `finally`（print 模式）。`release` 幂等，集合内每个会话的工具释放只调一次。

## 后果

- 正向：`pnpm tui` 与其它入口共用同一预算边界、账本、请求日志与 trace；TUI 里每一次模型/工具调用都可指回 `ledger.jsonl` 行。
- 正向：零新依赖（`pi-tui` 是 `pi-coding-agent` 的传递依赖，未直接 import）、`src/core|panel|pipelines|mcp` 零改动。
- 负向：没有 `state.json`，TUI 运行不出现在面板任务列表与 `pnpm usage` 全局表（只能 `pnpm usage --task <id>` 或直接看账本）。
- 负向：`list_reviews` 的工具描述是第 2 处实现，与 Scout 的 `SCOUT_TOOLS[0]` 存在漂移风险（改动时需同步）。
- 负面：交互模式的完整回路无法自动化验证；本机无 TTY 时只有 `--print` 可用。
- 限制：`process.exit(0)` 跳过 `finally`，若某工具"已预扣但从未执行"，该会话目录会留一条 `reserved`；下个进程不会再打开该目录，不新增回收器（print 路径已覆盖，交互路径人工看账）。
