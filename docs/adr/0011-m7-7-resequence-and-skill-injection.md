# ADR 0011：M7-7 包序修订（MCP 顺延 M7-7b）与 Skill 注入形态

> 状态：M7-7a 交付时提交，已随 M7-7a 签字确认（2026-11-27）；M7-7b 沿用本包序并已签字确认（见 [ADR 0012](0012-m7-7b-codemode-mcp.md)）。本 ADR 只调整 M7-7 内部的包序与 Skill 注入形态，不改 M1–M6 已签字结论、不放宽任何安全/预算/数据治理规则，也不构成 M7-7b 的开工授权。

## 背景

M7-6 已签字通过（2026-11-27，`docs/M7-6-delivery-record.md`）。迁移计划 §8.6 原定 M7-7a 为「Skills / MCP」同包，门禁写法是「Pi Skill loader 与 MCP Extension 逐项对照现有安全过滤、env refs 和失败行为」。

M7-7a 开包前的只读核查发现三条硬约束，导致原包序无法同时满足既有裁决：

1. **Pi 的 skills 段只在声明了 `read` 或 `bash` 工具时才进入 system prompt**（`@earendil-works/pi-coding-agent` `dist/core/system-prompt.js:100-107`：`readers = ["read","bash"]`，无 reader 时整段省略）。rihua 的结构化节点是 `noTools: 'all'`（`src/core/harness/structured-turn.ts:317-327`），Scout 只有 `list_reviews`/`save_batch`（`src/pipelines/rihua/nodes/scout.ts:333-337`），**没有任何节点能按需读取 SKILL.md**。因此 `formatSkillsForPrompt()`（只输出 name/description/path，不含正文）无法替代现有全文注入，progressive disclosure 在当前节点形态下不可用。
2. **Pi MCP Extension 不能在声明前按 `readOnlyHint` 预过滤工具**：`exposure: 'direct'` 会把服务端返回的全部工具声明给模型（`dist/extensions/mcp/tools.js:24,178-200`；`docs/mcp.md:191-206`）。这与 ADR 0008 §4「只有明确声明只读且未标记破坏性的工具进入模型工具集」直接冲突。
3. **唯一能同时满足 ADR 0008 §4 与 SDK 原生接入的形态是 `codemode` 曝光**：该曝光下 MCP 工具"既不声明给模型、也不进 codemode 描述"，但每次调用仍经过 `tool_call` 管线并携带 `parentToolCallId`（`docs/mcp.md:197,254`）。而 codemode 属于 M7-7b，SDK 会话不会自动加载 codemode/tool_search（`docs/sdk.md:116`）。

此外，`docs/rihua-agent-architecture.md` 自身存在口径张力：§3 第 24/49 行写「按需加载（progressive disclosure）」，§7 第 251 行写「skill 由编排层显式注入，不做自动发现」。纪律 §14 裁决表未覆盖此点。

## 选项

| 选项 | 做法 | 代价 |
|---|---|---|
| A. 按原计划同包迁 MCP | 7a 同时把 `client-manager.ts` 换成 `createMcpExtension`，MCP 用 `direct` 曝光 | 非只读工具变成"可见但调用被阻断"，须 supersede ADR 0008 §4，为当前无人使用的功能（本机 `mcpServers` 为空、无真实服务）付安全口径代价；且 7b 改用 codemode 曝光时要再改一次同一段代码 |
| **B. 7a 只迁 Skills，MCP 顺延 7b（codemode 曝光）** | 7a 交付 SKILL.md 载体 + 对照矩阵；7b 用 codemode 曝光接入 MCP，工具仍不对模型声明 | 7a 只覆盖原计划的一半；7b 范围扩大，需独立白名单与验收 |
| C. MCP 全部推迟到阶段末 | 7a 只做 Skills，`client-manager.ts` 保持到 M7-8 之后再议 | 与"完整 Pi 生态迁移"目标脱节，且 7b 的 codemode 缺少真实 MCP 用例 |

## 决定

采用 **B**：

1. **M7-7a = Skills only**：4 份 skill 正文迁到标准 `src/pipelines/rihua/skills/<name>/SKILL.md`（frontmatter `name` + `description`），由 Pi 公开的 `loadSkillsFromDir()` 加载与校验；`NODE_SKILL_INJECTION` 显式注入关系、注入正文、段标题与错误语义全部保持不变。
2. **注入形态裁决：显式注入全文**。架构 §7 第 251 行优先于 §3 "按需加载"的措辞；`formatSkillsForPrompt()`、`createSyntheticSourceInfo()` 与 `HarnessProfile.skills` 本轮**不使用**（在 `systemPromptOverride` + 无 reader 工具的组合下是死接线）。progressive disclosure 留给有 `read` 工具的 TUI（M7-7c）；若要提前给结构化节点加 reader 工具，必须另立包并重算预算（R-BUD / R-SIM-04）。
3. **MCP Extension 顺延 M7-7b**，与 Codemode/Tool Search 同包，采用 `codemode` 曝光；迁移前必须逐项落实下方对照矩阵，任何一项无法等价保留都要在 7b 开包前单独裁决，不得默认放弃。
4. `docs/agh-pi-sdk-refactor-plan.md` §5.4/§8.6 同步本裁决（该文件被 `.gitignore:15` 忽略，属本地文档；持久记录以本 ADR 为准）。

### MCP 现有行为 → Pi MCP Extension 对照矩阵（M7-7b 的设计输入）

| # | 现有行为（`src/mcp/client-manager.ts` / ADR 0008） | Pi MCP Extension（SDK 1.5.2） | 7b 必须的落地方式 |
|---|---|---|---|
| 1 | env/header/query 只许 `${VAR}`；URL 禁止 userinfo | 不校验，原样交给传输层 | 保留 `McpServerSettingSchema` 前置校验，`loadConfig` 只输出合法条目；非法项进 `LoadedMcpConfig.errors` → 转 gaps |
| 2 | stdio 仅继承系统变量白名单（`inheritEnv: false`） | 可用自定义 `createTransport` 接管 | 复用 `mcpProcessEnvironment()`，不得退回默认全环境继承 |
| 3 | 只有 `readOnlyHint && !destructiveHint` 的工具进入工具集 | 无注解预过滤；`direct` 全声明 | `codemode` 曝光（不声明）+ `tool_call` 内按 `pi.getAllTools().annotations` 阻断非只读 |
| 4 | 工具名 `mcp__<server>__<tool>`，冲突消歧 | 同实现（pi-mcp `createMcpToolName`） | allowlist 用 `mcpNamespace(server)+'__*'`，保留 `list_reviews`/`save_batch` 保留名 |
| 5 | 结果对已解析凭证值脱敏 | 无脱敏 | `tool_result` 钩子改写 `content`（须同步替换 `structuredContent`，否则会被丢弃） |
| 6 | 上游 `isError` 正文隐藏为固定文案 | 原样返回 | 同 §5 钩子 |
| 7 | 连接失败 → Scout 初始 `gaps`，不阻断任务 | 只打印一次并写日志，无回调 | 静态错误走 `errors`；运行后按"该 server 无 `mcp__*` 工具"派生 gap |
| 8 | 单请求 10s 超时 | `config.timeout`（秒） | 映射为 10 |
| 9 | `close()` 收尾 | `session.dispose()` | 同 |
| 10 | 工具预算按 `runId + toolCallId` 预扣/结算一次 | 可挂 `tool_call` / `tool_result` | 预扣在 `tool_call`，结算在 `tool_result`，`finally` 兜底未结算项 |
| 11 | 无重连、无工具表变更通知 | 原生支持重连与工具表刷新 | 新增能力，写入 7b 交付记录 |
| 12 | 不写任何 MCP 日志 | 默认写 `getAgentDir()/mcp.log`（本机为 `~/.pi/agent/mcp.log`，不在仓库内，但会在用户配置目录产生新文件） | 7b 决定保留（需显式 `logPath` 到受控位置）还是改为 `tasks/` 下；不得落进仓库 |

## 后果

- 正向：ADR 0008 §4 的"非只读工具不进模型工具集"继续有效，不需要为 SDK 形态让步；同一段 MCP 接入代码只改一次（7b），不在 7a 做一次 `direct`、7b 再推倒重来（R-SIM-06）。
- 正向：7a 变成低风险的内容载体迁移，prompt 文本零漂移可逐字节验证；MCP 的行为差异在 7b 开包前就有 12 项清单，不会在实现中临时发现。
- 负向：M7-7a 只覆盖原计划的一半，M7-7 的能力交付被拆成三次签字；7b 需同时承担 Codemode/Tool Search 与 MCP 切换，白名单更大。
- 负向：架构文档 §3 "按需加载"与代码口径的措辞差异仍在文档层，本 ADR 只裁决优先级，不改架构正文；M7-7c 引入 `read` 工具后需回看是否恢复 progressive disclosure。
- 限制：本 ADR 不改变 M7-2…M7-6 各交付记录的结论，也不授权 7b 开工；7b 仍须按纪律 §1 出四段式任务包、冻结文件级白名单并独立签字。
