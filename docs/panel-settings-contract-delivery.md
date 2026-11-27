# 面板设置文件契约层收口 · 交付记录

> **包属性**：维护包（refactor），不占 M7 编号、不作为阶段门禁依据，不回填任何 M7 签字状态。依据：本包任务包 + [ADR 0013](adr/0013-settings-contract-layer.md)。
> **验收**：2026-11-27 用户在会话内确认验收（同轮一并确认 M7-7b 门禁签字）；仅状态同步，无代码变更。
> **基线**：`main @ 88d3bcc`（M7-7b 交付待签字）。开工前 `git status --short --branch` 输出 `## main`（干净），`git rev-parse HEAD` 输出 `88d3bccbfffb34e1d1aadf55caa583ae14b578c7`。
> **分支**：`refactor/settings-contract`（从上述 HEAD 拉出），`--ff-only` 合回 `main`，未 push。

## 1. 已改

| 文件 | 改动 |
|---|---|
| `src/contracts/agent-settings.ts`（新增 103 行） | 唯一契约：`NameSchema`、`McpServerSettingSchema`（stdio/http + env/header `${VAR}`、authorization 允许 `Bearer ${VAR}`、URL 禁 userinfo、query 只许 `${VAR}`）、`CUSTOM_SKILL_NODE_NAMES`、`CustomSkillInjectionItemSchema/Schema`、`BUILTIN_SKILL_NAMES`、`AgentSettingsFileSchema`（重名 / skill id 重名 / 覆盖内置三条 superRefine）与三个派生类型 |
| `src/mcp/client-manager.ts` | 删 schema 与重复的 `ENV_REFERENCE`，改 import + re-export（`export { McpServerSettingSchema }` / `export type { McpServerSetting }`）；传输/脱敏/logPath 零改动 |
| `src/pipelines/rihua/skills.ts` | 删自定义 skill schema / 节点枚举 / 内置名单字面量；`SKILL_NAMES = BUILTIN_SKILL_NAMES`（同一数组引用）；re-export 保持既有 import 点；注入逻辑与 prompt 文本零改动 |
| `src/index.ts` | 删 `RuntimeSettingsSchema` + `RuntimeAgentSettings`，`readRuntimeAgentSettings()` 改用 `AgentSettingsFileSchema.parse`，类型 `AgentSettingsFile` |
| `src/panel/server.ts` | 删 `BUILTIN_SKILL_NAMES` / `CUSTOM_SKILL_NODES` / `safeName` / `mcpServerSchema` / `customSkillSchema` / `settingsSchema.superRefine`；`settingsSchema = AgentSettingsFileSchema`，POST 改用 `McpServerSettingSchema` / `CustomSkillInjectionItemSchema`；HTTP/SSE/spawn/删除逻辑零改动 |
| `src/panel/ui/api.ts` | `ManagedSkillNode` 改为 `CustomSkillInjection['nodes'][number]`；三个视图模型接口保持原样 |
| `tests/settings-contract.test.ts`（新增 89 行 / 8 用例） | 凭证/URL/query 拒绝与 `${VAR}` 接受、跨字段规则、`SKILL_NAMES === BUILTIN_SKILL_NAMES`、re-export 同一对象、panel/CLI 源码级同源断言 |
| `docs/adr/0013-settings-contract-layer.md`、本文件、`docs/discipline/panel.md`（R-LAY-09 一行）、`CODING-DISCIPLINE.md`（v2.12 状态行 + 变更记录） | 文档同步 |

**已知差异（唯一一处）**：面板原来给 skill `nodes` 加了 `.max(5)`，运行时没有。契约按冻结口径取运行时定义（`skills.ts` 原第 33–39 行），两边由此完全一致；仅影响重复节点名的冗余配置，不涉及凭证引用 / URL userinfo / 重名 / 覆盖内置四项安全规则。

## 2. 发现未改

1. `CODING-DISCIPLINE.md` 第 14 章裁决 #15 的括号描述仍写「R-LAY-09（panel import 白名单只有 `core/`）」。本包只允许改版本状态行 + 变更记录，未动；建议下一次纪律维护时同步为「`core/` 与 `contracts/`」。
2. `src/core` 有 26 处 `rihua|chatbi` 命中（`core/routing.ts` 的路由意图词汇 + 各文件注释里的流水线名），均为 `88d3bcc` 既有内容：`git diff --name-only 88d3bcc -- src/core` 为空。裁决 #5 明确允许 `core/routing.ts` 的意图词汇，本包不改 `core/**`。
3. `src/panel/ui` 的 `ManagedMcpServer` / `ManagedSkill` / `AgentSettings` 仍是手写视图模型（见 §3）。

## 3. 砍过什么

- **视图模型不并入契约**：`ManagedMcpServer` 等是可编辑表单的宽松结构（可选字段、字符串 `type`），改成 discriminated union 会牵动组件收窄，超出本包；只把 `ManagedSkillNode` 从契约派生。
- **不为测试给 `panel/server.ts` 导出 settings schema**：避免为测试改生产可见性；改用源码级同源断言，行为面由既有 `tests/panel-server.test.ts`（非法 MCP 条目返回 400，第 476–504 行）覆盖。
- **不新增依赖、不引 io**：契约只依赖已有 `zod`；没有把 `NameSchema` 再包一层、没有做通用契约框架（rule of three 未到）。
- **不改** `src/core/**`、`src/mcp/dw/**`、`src/mcp/rihua-data/**`、流水线业务逻辑、既有测试文件、`package.json`/lockfile、事件/账本/trace schema。

## 4. 基线文件哈希（SHA256 @ 88d3bcc）

| 文件 | SHA256 |
|---|---|
| `src/mcp/client-manager.ts` | `3DC5BE8CA3917B45AAB0A5325541A1F2200CF4C78016BFD1EECB5CE293AB023D` |
| `src/pipelines/rihua/skills.ts` | `EDB97969BC3CD70885757CBA247BE04C563278912A9F1E26566995D62DDFC4D2` |
| `src/index.ts` | `75AA3FBBDFC6D4713742AA0136FBF89770DDB46983872DA7D492F8A7794B9BA1` |
| `src/panel/server.ts` | `86173207BC696E948B9947141C3DE56741552F4C282BC4A20F0099515D377068` |
| `src/panel/ui/api.ts` | `CB9F5165B4BE407F260DDB41403466188D9923B5ED9EC47AA47BD9907AEDAC9A` |
| `docs/discipline/panel.md` | `89DD157C084515004BB276CCFF100CA38BD34F271B5DE0A28DA966C76FFA58B5` |
| `CODING-DISCIPLINE.md` | `C9B4F7D8710884BD15FAD560AB8E654CA803D958660851A12693124E396EE361` |

## 5. 验收命令与输出

```text
$ git status --short --branch
## refactor/settings-contract           # 提交后干净
$ pnpm typecheck
$ tsc --noEmit                          # 退出码 0
$ pnpm lint
$ eslint .                              # 退出码 0
$ pnpm test
Test Files  58 passed (58)
     Tests  468 passed (468)            # 基线 57 文件 / 460 tests + 本包 8 用例
$ pnpm panel:build
✓ 118 modules transformed.
✓ built in 145ms
$ git diff --check                      # 退出码 0
$ (Get-Content CODING-DISCIPLINE.md).Count
400                                     # 仍 ≤ 400
```

**去重证据**：

```text
# 内置名单字面量：只剩契约（skills.ts 是 re-export 与注入表使用处）
src\contracts\agent-settings.ts:78  'prd-writing-standard',
src\contracts\agent-settings.ts:79  'ad-law-compliance',
src\pipelines\rihua\skills.ts:98    designer: ['prd-writing-standard', 'ad-law-compliance'],
src\pipelines\rihua\skills.ts:99    critic: ['ad-law-compliance'],
# （critic.ts / designer.ts 的命中是提示词与注释里提到 skill 名，不是名单副本）

# MCP discriminatedUnion：只剩契约
src\contracts\agent-settings.ts:24: export const McpServerSettingSchema = z.discriminatedUnion('type', [

# 面板旧 schema 符号：0 命中
Get-ChildItem src -Recurse -Filter *.ts | Select-String -Pattern "safeName|mcpServerSchema"   # 无输出

# core 未被本包改动
git diff --name-only 88d3bcc -- src/core                                                      # 空
```

## 6. 去重前后对比

| 契约片段 | 改前定义处 | 改后 |
|---|---|---|
| MCP 配置 schema（含凭证/URL superRefine） | `client-manager.ts:27-63`、`panel/server.ts:70-89`（2 份） | `contracts/agent-settings.ts:24-59`（1 份） |
| 自定义 skill schema | `skills.ts:33-39`、`panel/server.ts:90-95`（2 份） | `contracts/agent-settings.ts:62-72`（1 份） |
| skill 节点枚举 | `skills.ts:32`、`panel/server.ts:68`、`ui/api.ts:80`（3 份） | `contracts/agent-settings.ts:62` + `ui/api.ts` 派生类型 |
| 内置 skill 名单 | `skills.ts:22-27`、`panel/server.ts:67`（2 份） | `contracts/agent-settings.ts:74-80`（1 份，`SKILL_NAMES` 为同一引用） |
| 文件级跨字段 superRefine | `index.ts:173-189`、`panel/server.ts:96-128`（2 份） | `contracts/agent-settings.ts:86-103`（1 份） |

**行数变化**（`Get-Content` 口径；基线取自 `git show 88d3bcc:<file>`）：

| 文件 | 改前 | 改后 | 变化 |
|---|---|---|---|
| `src/panel/server.ts` | 603 | 549 | **-54** |
| `src/mcp/client-manager.ts` | 293 | 257 | **-36** |
| `src/pipelines/rihua/skills.ts` | 160 | 154 | -6 |
| `src/index.ts` | 654 | 635 | -19 |
| `src/panel/ui/api.ts` | 204 | 205 | +1 |
| `src/contracts/agent-settings.ts` | — | 103 | 新增（唯一真源） |
| `tests/settings-contract.test.ts` | — | 89 | 新增 |

`server.ts + client-manager.ts` 合计净减 **90 行**（任务包预期 70–90）。

## 7. 提交与合并

| 提交 | 内容 |
|---|---|
| `7cf4bc8` | `refactor(contracts): single source of truth for agent settings schema`（生产代码 + 测试） |
| 本记录所在提交 | `docs(contracts): record settings contract layer`（ADR 0013 + 本文件 + 纪律/白名单同步） |
| 合并 | `git merge --ff-only refactor/settings-contract` → `main` HEAD 即 C2（提交无法包含自身 SHA，实际值见交付汇报的 `git rev-parse HEAD`） |

两个提交各自可过：C1 内容上跑过 `typecheck/lint/test/panel:build` 全绿；C2 只改 `docs/`（不参与 typecheck/test），提交后复跑验证同结论。未 push。
