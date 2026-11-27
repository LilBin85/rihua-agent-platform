# M7-7a 交付记录：rihua Skills 迁移到 SKILL.md + Pi Skill loader

> 状态：已签字通过（2026-11-27）。实现与本地自动化验收已完成；未调用真实模型、远端 API、`eval:*`；smoke 使用 `--dry-run` 并已清理临时任务/会话目录。最终合并 `main` 的提交以 `git rev-parse HEAD` 为准。
> 本包范围经 ADR 0011 裁决收窄：**只做 Skills**；MCP Extension 顺延 M7-7b（与 Codemode/Tool Search 同包）。

## 1. 基线与范围

- 前置基线：`main` @ `1a0e333990f020582985c88a004e421e8f647cdc`（`1a0e333`，M7-6 签字同步提交，干净工作树）。
- 门禁签字：用户已于 2026-11-27 在会话内确认签字通过 M7-7a（本记录为其交付证据）。
- 线性工作分支：`m7-7a-skills`（从 `1a0e333` 建出，未创建 worktree）。
- 治理前置：M7-6 已签字；本包按 `CODING-DISCIPLINE.md` §1.1 四段式、§16 简洁纪律与三条红线执行；包序与注入形态依据 [ADR 0011](adr/0011-m7-7-resequence-and-skill-injection.md)，分包依据 `docs/agh-pi-sdk-refactor-plan.md` §5.4/§8.6。
- Pi SDK 锁定 `1.5.2`；未新增/升级依赖，未改 `package.json` / `pnpm-lock.yaml`。

### 文件级白名单与基线 SHA-256

全部 16 项白名单文件（`6 A + 4 D + 6 M`）及既有文件在基线 `1a0e333` 的 SHA-256（`Get-FileHash -Algorithm SHA256`）：

| 切片 | # | 文件 | 状态 | 基线 `1a0e333` SHA-256 |
|---|---|---|---|---|
| S1 | 1 | `src/pipelines/rihua/skills/rihua-category-knowledge/SKILL.md` | A | —（新建） |
| S1 | 2 | `src/pipelines/rihua/skills/review-analysis-method/SKILL.md` | A | —（新建） |
| S1 | 3 | `src/pipelines/rihua/skills/prd-writing-standard/SKILL.md` | A | —（新建） |
| S1 | 4 | `src/pipelines/rihua/skills/ad-law-compliance/SKILL.md` | A | —（新建） |
| S1 | 5 | `src/pipelines/rihua/skills/rihua-category-knowledge.ts` | D | `C6B171BC42426E33E2491AB62A31C92219DB2C6238D70E545B885725BFABE750` |
| S1 | 6 | `src/pipelines/rihua/skills/review-analysis-method.ts` | D | `BAAF89A723A4C8A5CB420384D61DA06FA1C14C40405321365FFEBD6A91B8C03D` |
| S1 | 7 | `src/pipelines/rihua/skills/prd-writing-standard.ts` | D | `CD56A28EDE32CD7983C267FDA1211F671FDCB02DC063EB2C120AAF10AD3A9D9E` |
| S1 | 8 | `src/pipelines/rihua/skills/ad-law-compliance.ts` | D | `63B96AA36BE54168FA72C9BCB4EB8A7B29BB7370EE4774B4C87EDA2CE488D488` |
| S1 | 9 | `src/pipelines/rihua/skills.ts` | M | `E63AECC90195A466CB740A45A8EC4A00185C10395459FE4171E7DACF0884B123` |
| S1 | 10 | `src/index.ts` | M | `B145BEB2FFB100C99C9F68F38E21B4035D48C0BB0C644B2189A6A7F520F06D02` |
| S1 | 11 | `tests/skills.test.ts` | M | `4147C7126783D471CCB82FB450E95B950A4F791D3A1D577F0320C09809499A51` |
| S2 | 12 | `docs/M7-7a-delivery-record.md` | A | —（新建） |
| S2 | 13 | `docs/adr/0011-m7-7-resequence-and-skill-injection.md` | A | —（新建） |
| S2 | 14 | `AGENTS.md` | M | `0662D499F4F42AEC9599D052339E5D80D2763FEF1F65995B8C88F20AF36446CD` |
| S2 | 15 | `CODING-DISCIPLINE.md` | M | `31B021C5CF37B05F99DDBC51099DDBC9AD7E1961029768644F89390F2CCB2B3D` |
| S2 | 16 | `docs/agh-pi-sdk-refactor-plan.md` | M | `383F3BACC4588F34CB518DDF482BD52CA686A45BA4B90011CF2FAA55AA51993B`（被 `.gitignore:15` 忽略，本地文档） |

## 2. 已改

### (1) S1：Skills 载体迁移与 Pi loader（11 文件，Commit C1 `3155294`）

- **新增 4 份标准 Skill 目录**（`27–32` 行 / `1.4–1.9 KB`）：`src/pipelines/rihua/skills/<name>/SKILL.md`，含 YAML frontmatter `name`（= 目录名，符合 Agent Skills 规范的小写连字符约束）与 `description`（"做什么 + 何时用"，38–65 字符），正文逐字沿用旧 TS 常量的 `text`。删除原 4 个 `skills/*.ts`（`33–38` 行/个）。
- **`src/pipelines/rihua/skills.ts`**：
  - 新增契约常量 `SKILL_NAMES`（4 项 `as const`）与 `SkillName`，用 Pi 公开导出 `loadSkillsFromDir()` 加载目录、`stripFrontmatter()` 取正文；
  - 新增 `loadSkillCatalog(dir = path.join(import.meta.dirname, 'skills'))`：加载器**任何诊断**、目录名不在 `SKILL_NAMES`、名单项缺失、正文为空，一律抛 `SkillInjectionError`（R-ERR-03：不静默跳过）；`dir` 仅为测试注入点（R-SIM-02）；
  - `SKILL_TEXTS` 改由 `loadSkillCatalog()` 在模块加载期生成（4 次小文件读，cwd 无关）；
  - `NODE_SKILL_INJECTION`、`resolveSkills()`、`applySkills()`、`CustomSkillInjectionSchema` 的注入关系、段标题、拼接顺序与正文全部不变；删除 `resolveSkills` 中已被加载器覆盖的"正文为空"死分支（R-SIM-01 第三问：现有守卫已覆盖）。
- **`src/index.ts`**：内置 skill 名单由 `SKILL_NAMES` 派生（`new Set<string>(SKILL_NAMES)`），消除同一 4 个名字的第二份硬编码来源。
- **测试**：`tests/skills.test.ts` 由 8 例扩到 11 例——新增 (a) 四份 SKILL.md 的 frontmatter 合规且"注入正文 == 文件正文"逐字相等；(b) 目录缺失 / 正文为空 / 缺 `description` / 未注册目录四条漂移路径均显式报错；(c) 注入段标题与顺序仍为 M2 口径。

### (2) S2：交付记录、ADR 与状态同步（5 文件，Commit C2）

- `docs/adr/0011-m7-7-resequence-and-skill-injection.md`：记录包序修订（7a Skills / 7b Codemode+Tool Search+MCP）、Skill 注入形态裁决，并固化 **12 项 MCP 行为对照矩阵**（现有 `client-manager.ts` / Pi MCP Extension / 7b 落地方式 / 证据）。
- `docs/M7-7a-delivery-record.md`（本文件）、`AGENTS.md`（阶段状态）、`CODING-DISCIPLINE.md`（v2.9，仅状态行与变更记录，严格 400 行）、`docs/agh-pi-sdk-refactor-plan.md` §5.4/§8.6（本地忽略文件，与 ADR 保持一致）。

## 3. 发现未改 / 砍过什么

### 发现未改

- `src/panel/server.ts` 仍自带一份 `BUILTIN_SKILL_NAMES` 副本（第 67 行）与 MCP/Skill 设置 schema 副本。R-LAY-09 禁止 `panel/` import `pipelines/`，本轮只把 `src/index.ts` 收成单一来源，未动面板（R-FLOW-03）。
- `docs/rihua-agent-architecture.md` §3 第 24/49 行"按需加载（progressive disclosure）"与 §7 第 251 行"编排层显式注入"的措辞冲突仍在文档层；ADR 0011 只裁决优先级（以 §7 为准），不改架构正文；M7-7c 引入 `read` 工具后需回看。
- `tests/scout.test.ts` 在本机全量并行跑时偶发 5s 默认超时（M7-5/M7-6 记录过的同现象），本包复跑未复现，未改超时配置。
- `SKILL_TEXTS` 在模块加载期读文件：4 份 SKILL.md 任一损坏会让 CLI/测试启动即失败。这是刻意的 fail-fast（R-ERR-03），不是遗留。

### 砍过什么（§16 / R-SIM-09）

- **不用 `formatSkillsForPrompt()`**：该函数只输出 name/description/path，不含正文；结构化节点 `noTools:'all'`、Scout 无 `read` 工具，Pi 只在声明 reader 时注入 skills 段（`dist/core/system-prompt.js:100-107`），用它会丢掉判断依据正文。全文注入保留，格式与 M2 一致。
- **不用 `createSyntheticSourceInfo()` / 不给面板自定义 Skill 造 synthetic `Skill`**：自定义 Skill 只有内联正文、没有文件，造出 `Skill` 后仍要凭空补正文，属无消费方的接线（R-SIM-02）。
- **不把 skills 挂进 `DefaultResourceLoader` / `HarnessProfile.skills`**：`systemPromptOverride` 下 Pi 不会用它们，是死接线。
- **不在本包迁 MCP**：见 ADR 0011；`direct` 曝光会让非只读工具对模型可见，违反 ADR 0008 §4；正确形态是 7b 的 codemode 曝光。
- **不导出 `SKILL_DESCRIPTIONS`**：当前无消费方；M7-7c TUI 需要时再加。
- **不改面板 `BUILTIN_SKILL_NAMES` 副本**：跨边界 import 被 R-LAY-09 禁止，改法应是"面板从 API 读内置名单"，属独立任务包。
- **不迁移、不回填历史任务的 prompt 或 `tasks/` 产物**；无数据迁移、无 schema 变更。

## 4. 验收命令与结果

| 命令 / 检查 | 结果 |
|---|---|
| `pnpm typecheck` | 退出码 `0`（`tsc --noEmit`） |
| `pnpm lint` | 退出码 `0`（`eslint .`） |
| `pnpm test` | 退出码 `0`：`Test Files 56 passed (56); Tests 457 passed (457)`，耗时 `39.71s`（基线 454 + 本包新增 3） |
| 定向 `pnpm test tests/skills.test.ts` | `11 passed (11)` |
| `git diff --check` | 退出码 `0` |
| `(Get-Content CODING-DISCIPLINE.md).Count` | `400`（严格 `<= 400`） |
| 旧 skill 模块引用扫描 | `0` 命中（`skills/(rihua-category-knowledge\|review-analysis-method\|prd-writing-standard\|ad-law-compliance)\.js`） |
| `src/core/` 改动 | `0` 文件（`git diff --name-only 1a0e333 -- src/core` 为空） |
| 跨流水线 import / `panel/` import 白名单 | `0` 违规（本包未改 `panel/`） |

### 零漂移证据（正文逐字节等于基线常量）

```text
> pnpm exec tsx .tmp/m7-7a-zero-drift.ts
IDENTICAL rihua-category-knowledge (646 chars)
IDENTICAL review-analysis-method (692 chars)
IDENTICAL prd-writing-standard (550 chars)
IDENTICAL ad-law-compliance (524 chars)
ZERO-DRIFT 4/4
```

（脚本从 `git show 1a0e333:src/pipelines/rihua/skills/<name>.ts` 还原基线模块后动态导入比对；`.tmp/` 已清理。）

### cwd 无关性（`import.meta.dirname` 解析 SKILL.md，不依赖 `process.cwd()`）

```text
> & node_modules\.bin\tsx.cmd .tmp\m7-7a-cwd.ts        # workdir = C:\
{"cwd":"C:\\","names":["rihua-category-knowledge","review-analysis-method","prd-writing-standard","ad-law-compliance"],"analystHasRice":true,"header":true}
```

### 离线端到端 Smoke（`--dry-run`，runId `7a3f5c21`，已清理）

```text
pnpm dev --topic "调研洗衣凝珠机会点" --task-id m7-7a-rihua-7a3f5c21 --session m7-7a-7a3f5c21 --dry-run
  → taskId=m7-7a-rihua-7a3f5c21 state=DONE
  → events=8, trace=64, ledger=14（与 M7-6 同口径：events 8 / trace 64）
  → 产物：analysis / design / memory / raw / review / route / sessions / events.jsonl / trace.jsonl / ledger.jsonl / requests.jsonl / plan.json / final-report.md

CLEANED { taskExists: false, sessionExists: false }
```

## 5. 提交记录

| 顺序 | 提交 | SHA | 说明 |
|---|---|---|---|
| 1 | `m7-7a-skills` C1 | `3155294813c22aee6ccedf912773060f18e8c240` | `feat(m7-7a): load rihua skills from SKILL.md via pi skill loader`（11 文件，+273/−177） |
| 2 | `m7-7a-skills` C2 | `e65f608dbddb76b27d300fc44f1bd82e3916a8c6` | `docs(m7-7a): archive delivery record and resequence mcp to m7-7b`（5 文件） |
| 3 | `main` | `31bf3fe47f7533dc615d41398bd01b0e4bc53537` | 快进合并 `m7-7a-skills`（合并基准 `e65f608`）并回填交付提交元数据（未 push） |
| 4 | `main` | 签字状态同步提交（本提交，`docs(m7-7a): record gate signature`） | 记录 2026-11-27 用户签字通过 M7-7a；纪律 v2.10（未 push） |

## 6. 遗留与下一步

- 本包未完成 M7-7 的全部内容：**7b = Codemode/Tool Search + MCP Extension（codemode 曝光）**，入口条件与 12 项对照矩阵见 ADR 0011；**7c = TUI**，依赖本包的 SKILL.md（有 `read` 工具时可走 Pi 原生 skills 段）。
- 开 7b 前须按纪律 §1 重新冻结文件级白名单，并复跑 `git status`/哈希核对基线。
