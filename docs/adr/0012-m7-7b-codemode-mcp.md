# ADR 0012：M7-7b Codemode / MCP 落地口径

> 状态：M7-7b 交付时提交，已随 M7-7b 门禁签字确认（2026-11-27）。本 ADR 只裁决 M7-7b 的实现形态，不改 M1–M7-7a 已签字结论，不放宽 ADR 0008 的 MCP 安全边界与预算/数据治理规则，也不构成 M7-7c 的开工授权。

## 背景

ADR 0011 已裁决「MCP 顺延 M7-7b、与 Codemode/Tool Search 同包、采用 `codemode` 曝光」，并给出 12 项行为对照矩阵（`docs/adr/0011-...md` §矩阵）。真正落地时还剩 7 个必须一次性定下的形态问题；下文逐条冻结，避免实现中临时取舍。

## 决定

1. **Codemode 只挂 Scout，`mode: 'on'`，直连工具保留声明。**
   `list_reviews` / `save_batch` 继续 `direct` 声明，脚本只是额外通路（`tools.list_reviews(...)`）。理由：`mode: 'only'` 会把直连声明从请求里去掉，逼现有 18 个 Scout 用例与 `--dry-run` 剧本全部改写，属 R-SIM-04 的二期化改造；而 `on` 模式下 Pi 会自动在直连工具描述后追加 "Codemode: `tools.x(args)` resolves to …"，模型可自行选择脚本或直连（`dist/extensions/codemode/tool.js` `prepareCodemodeLoadout`）。
2. **不启用 Tool Search。** MCP 固定 `codemode` 曝光后没有任何 `deferred` 工具需要"加载后声明"；且 SDK 的 `_isActivatable()` 要求 registry 里存在 `tool_search` 才允许激活 `mcp__*`（`agent-session.js:1211`），**不注册即物理上不可能**把 MCP 工具声明给模型，比"先挂再约束"更强。登记为"砍过什么"。
3. **MCP 由 `createMcpExtension({ loadConfig, createTransport, logPath })` 托管，不用 `pi.registerMcpServer`。**
   `loadConfig` 覆盖后不再读 `~/.pi/agent/mcp.json` 与 `.pi/mcp.json`，避免出现第二配置源；条目固定 `exposure: 'codemode'`、`timeout: 10`、`scope: 'extension'`（`scope !== 'extension'` 之外的分支才会写盘，见 `extensions/mcp/index.js` `saveConfig`）。凭证仍是 `${VAR}` 引用，只在建传输时解析。
4. **非只读 MCP 工具的阻断落在 Scout 的 `tool_call` 策略钩子，而非 MCP 模块。**
   阻断要同时写 `gaps`、`ledger` 预扣与 `trace.policy.blocked`，三个 sink 都在 Scout 的 `run()` 闭包；放进 `src/mcp` 需要回调反转，而 `pipelines/` 不得 import `src/mcp`（架构 §5.1）。钩子顺序为 `[mcp, codemode, policy]`，`runner.emitToolCall` 对首个 `{ block: true }` 短路后续钩子，所以被阻断的调用不会产生预扣。
5. **收尾必须显式发 `session_shutdown`。** `AgentSession.dispose()` 不触发该事件（`agent-session.js:1070-1089`），而 MCP 扩展的关连接只挂在该事件上；不发会让 stdio 子进程吊住 Node 事件循环，`pnpm dev` 不退出。改用公开的 `session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' })` 再 `dispose()`，仅在配置了 MCP 时执行。
6. **MCP 日志落 `tasks/<taskId>/mcp.log`。** 覆盖 `logPath` 以免默认写 `~/.pi/agent/mcp.log`；该文件随任务目录清理，且只在服务端发 `notifications/message` 时才会创建（ADR 0011 矩阵 #12）。
7. **父 `codemode` 调用与每次嵌套调用各占 1 个 `toolCalls` 名额。** 迁移计划 §8.3 的口径；Scout 50 次/节点上限不变。批量脚本省的是**轮次**，不是工具次数。
8. **Scout 不再手写"MCP 可用工具"清单**，改由 Pi 的 `mcp_servers` section 自动拼装（`systemPromptOverride` 只替换 `preamble`，扩展写入的 `sections` 仍进 system prompt，`system-prompt.js:78-118`），提示词只补一条「MCP 工具只能从脚本调用且仅只读可用」的规则。
9. **`--dry-run` 挂 codemode 但不建 MCP。** ADR 0008 §2「dry-run 不启动外部进程」不变；codemode 沙箱懒加载，dry-run 不触发，保持单一路径。
10. **ChatBI 不启用 codemode / MCP。** ADR 0008「ChatBI 工具面必须继续是语义层三件套」；本包门禁只要求"至少一个 pipeline 的批量组合用例"。

## 后果

- 正向：Scout 首次具备"一次脚本批量读多页 + 串联入库"的能力，且 MCP 工具在 SDK 层就不可声明，只读阻断只剩一处（`tool_call`），脱敏/错误隐藏集中在一个 `tool_result` 钩子。
- 正向：`src/core/` 与 `src/panel/` 零改动；`package.json`/lockfile 零改动（`pi-codemode`、`quickjs-wasi` 本就是 `pi-coding-agent` 的直接依赖）。
- 负向：直连工具声明文本被 codemode 追加说明，Scout 的 prompt 字节不再与 M2 完全一致（7a 的零漂移承诺只覆盖 skill 正文）。
- 负向：嵌套调用使单节点更费工具额度；未跑真实模型，批量行为对真实模型的收益尚未测量（留给 M7-8 全量回归观察）。
- 限制：`pi.getAllTools()` 只在扩展上下文中可用，运行后 MCP 缺口按"该服务无任何 `mcp__*` 工具注册"派生；连接错误原文不进 gaps（避免泄漏），详情只在 `/mcp` 状态与 `mcp.log`。
