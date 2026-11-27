# ADR 0013：设置文件契约层（contracts/agent-settings.ts）

> 状态：维护包交付时提交，已于 2026-11-27 会话验收确认。不占 M7 编号、不作为阶段门禁依据；不改 M1–M7 已签字结论，不放宽任何 MCP / skill 校验规则。

## 背景

`.panel-data/agent-settings.json` 是面板进程与 CLI 共享的唯一配置通道，但字段形状曾有 4 份副本：MCP schema 同时在 `src/mcp/client-manager.ts` 与 `src/panel/server.ts`；自定义 skill schema 与节点枚举在 `src/pipelines/rihua/skills.ts`、`src/panel/server.ts`、`src/panel/ui/api.ts`；内置 skill 名单在 `skills.ts` 与 `panel/server.ts`。副本已出现细微差异（skill `nodes` 的 `.max(5)` 只在面板侧），且任一处修规则都不会同步到另一处——面板存得下、`readRuntimeAgentSettings()` 抛 Zod 错导致 CLI 起不来，正是这条链路的失效形态。

## 决定

1. **新增 `src/contracts/` 层，唯一契约 `src/contracts/agent-settings.ts`**：`NameSchema`、`McpServerSettingSchema`、`CUSTOM_SKILL_NODE_NAMES`、`CustomSkillInjectionItemSchema`/`CustomSkillInjectionSchema`、`BUILTIN_SKILL_NAMES`、`AgentSettingsFileSchema` 与派生类型只此一处；消费方 import 并 re-export，既有 import 点不变。
2. **不放 `core/`**：core 零业务词（R-LAY-01），而本契约必须含本平台业务事实（5 个节点名、4 个内置 skill 名）。放进 core 等于把业务枚举塞进两条流水线的共同底座。
3. **不放 `pipelines/rihua/`**：面板与 MCP 都必须 import 契约，而面板不得 import `pipelines/`（R-LAY-09）；放进去会把"面板只依赖 core"的单向箭头变成双向。
4. **依赖方向**：`panel/`、`mcp/`、`pipelines/`、`index.ts` → `contracts/`；`contracts/` 只依赖 `zod`（无 io / 无 pi / 无 `process.env`），是叶子层。
5. **R-LAY-09 白名单由「只有 core/」改为「core/ 与 contracts/」**：授权来源是本维护包任务包（用户当轮明确指令，纪律第 0 章 A1）；本轮只同步 `docs/discipline/panel.md` 的 R-LAY-09 一行，其余规则与判据不变。
6. **视图模型不纳入契约**：`src/panel/ui/api.ts` 的 `ManagedMcpServer` / `ManagedSkill` / `AgentSettings` 是可编辑表单的宽松结构（可选字段、字符串 `type`），不是校验 schema，保持原样；只有 `ManagedSkillNode` 从契约派生。改成 discriminated union 会牵动组件收窄，不在本包范围。

## 后果

- 正向：一处改规则，面板与运行时同轮生效；`SKILL_NAMES === BUILTIN_SKILL_NAMES` 是同一数组引用，内置名单不可再漂移；`server.ts` 与 `client-manager.ts` 合计净减 90 行。
- 负向：多一层目录与 ADR 维护；`contracts/` 必须持续守住"只依赖 zod"，一旦引入 io 就会变成第二个 core。
- 已知差异：面板侧 skill `nodes` 的 `.max(5)` 未保留——契约按冻结口径取运行时定义（`skills.ts` 原第 33–39 行）以保持两边完全一致；只影响重复节点名的冗余配置，不涉及凭证引用、URL userinfo、重名、覆盖内置四项安全规则。
- 限制：不改 MCP 传输、skill 注入行为、`events/ledger/trace` schema 与 `src/core/**`；`git diff --name-only 88d3bcc -- src/core` 为空。
