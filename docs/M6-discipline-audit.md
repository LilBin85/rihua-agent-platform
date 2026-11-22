# M6 纪律整册复审与证据审计

## 审计范围

- 对象：主册 [CODING-DISCIPLINE.md](../CODING-DISCIPLINE.md)（v2.0，398 行）与三份分册（[evaluation.md](discipline/evaluation.md)、[panel.md](discipline/panel.md)、[memory.md](discipline/memory.md)），以及全部版本化 `docs/**/*.md`、`AGENTS.md`、`README.md`、`src/`、`tests/`、`evals/`、`scripts/`。
- 时间点：M6 文档收口与纪律 v2.0 拆分阶段（2026-11-23）。
- 不审计：`tasks/` 运行期目录中的历史产物不作为版本化交付物；只在“运行期边界”下记录核验情况。

## 已完成检查

- 设计文档已从根目录迁移到 `docs/platform-blueprint.md` 与 `docs/rihua-agent-architecture.md`；根入口、纪律、README、ADR、门禁报告链接已更新，根目录 `.md` 仅余 `AGENTS.md`、`CODING-DISCIPLINE.md`、`README.md`。
- 纪律文件已完成 v2.0 拆分（经用户 2026-11-23 批准）：`CODING-DISCIPLINE.md` 收敛至 **398 行**（≤ 400），评测（`R-TST-01..07` 与评测命令）、面板（`R-LAY-03/09` 与面板命令）、记忆（`R-MEM-01..08`）迁入 `docs/discipline/`，并修订 `R-DOC-04` 与 `R-CHG-04`、新增 `R-TST-07`。
- 版本化 Markdown 全仓相对链接扫描通过（共 50 个文件，154 条本地相对链接全部解析成功），输出 `missing: []`。
- 全部 `docs/**/*.md`（30 份版本化文档）事实结论与证据链审计已完成（只读、未改历史报告原文），汇总与勘误归档见 [M6 全量证据审计](M6-evidence-audit.md)：579 条事实结论中 363 已指证、63 属运行期证据、153 为历史演进/局部笔误/未落地项勘误，全部已签字门禁报告的核心数字与通过判定均未被推翻。
- `pnpm typecheck` 与 `pnpm lint` 通过。
- 引用覆盖率解析修复（commit `467ed7d`）与 `glm-5.3-flash` 真实调研 PRD 归档（`m6-prd-real-20261123` / commit `029065c`）已完成：`tests/citations.test.ts` 7/7 通过，全库 `pnpm test` **49 个测试文件 / 345 个用例**全部通过（含 stdio 集成测试，无 `spawn EPERM`），`m6-prd-real-20261123` 终态 `DONE / ok`、覆盖率 `6/6 = 100.0%`、评审 `4.5/5 pass`、费用 `¥0.109631`（归档见 [真实模型 PRD 样例](examples/prd-real-glm53flash-20261123.md)）。
- `src/panel/workbench.ts:95` `deleteTask` 保留目录漏洞已按 `R-TST-03` 先红后绿修复（改用 `RESERVED_DIRS.has(taskId)` 同时拦截 `_memory` 与 `_sessions`，`tests/panel-server.test.ts` 23/23 通过）；非历史文档笔误（`real-model-evaluation-plan.md:49`、`adr/0007:13`、两份设计文档的模型映射路径/M5.5 签字状态/`sources.json` 口径/四道闸状态表）已同步更新。
- 本地演示入口 `docs/demo.md` + `scripts/demo.ps1` 已于 2026-11-23 复跑通过（`--dry-run` 模式，零 API 费用，生成会话 ID `demo-08a72b8bde33`，未改动已跟踪文件）；面板端到端路径未做浏览器复跑。route 真实 canary 的证据与边界见 [M6-evidence-index](M6-evidence-index.md)。
- 视频演示计划取消已按用户决定登记到 `docs/exceptions.md`，并在 M6 清单中改为“不适用”。

---

## 逐条复审表（主册 v2.0 + 三分册）

> 说明：逐章核验规则的可机械判定部分，明确区分 `PASS`、`漂移`（只登记不擅改白名单外文件）与 `仅人工可判`（流程/评审类主观判断）。

| 规则 | 判定命令 / 方法 | 结果 | 实测证据 / 关键输出 |
|---|---|---|---|
| R-ENV-01 / 02 / 05 | `node -v`; 查 `package.json`; `git ls-files "*lock*"` | PASS | `v24.13.0` ≥ `22.19.0`；`package.json` 含 `engines.node` 与精确版本；仓库仅含唯一 `pnpm-lock.yaml` |
| R-ENV-03 | `git grep -nE "\bsk-[A-Za-z0-9]{8,}\|Bearer [A-Za-z0-9_-]{8,}" -- src tests`; `git grep -n "http://" -- src` | PASS | 凭证仅在 `tests/mcp-runtime.test.ts:28` 作 mock 测试；`http://` 仅 `src/panel/server.ts` 本机 `127.0.0.1` 提示与 Origin 校验；无硬编码密钥 |
| R-ENV-04 | 查 `.gitignore` 与 `git ls-files tasks .env*` | PASS | `.gitignore` 覆盖 `tasks/`、`.env*`（`!.env.example`）、`.panel-data/`；无运行时或真实 `.env` 入库 |
| R-ENV-06 | `git grep -n "@earendil-works/pi-" -- src tests` | PASS | 均从 `@earendil-works/pi-ai`、`@earendil-works/pi-ai/compat`、`@earendil-works/pi-mcp` 公开面导入，无内部路径 |
| R-FLOW-01..07 | 人工核查任务包四段式、白名单与三栏交付 | 仅人工可判 | M1–M6 任务包与交付说明持续执行四段式、只改白名单、附证据及三栏结构 |
| R-LAY-01 | `git grep -nE "品类\|评论\|指标\|PRD\|广告法" -- src/core`；补充 `调研\|查数据\|口径` | PASS（注记豁免） | `品类/评论/指标/PRD/广告法` 在 `src/core/` **0 命中**；`core/routing.ts:60,202,204-205` 与 `core/clarify.ts:29` 含应用交互文案「调研/查数据/口径」，依 §14 裁决 #5 豁免，登记观察 |
| R-LAY-02 / 08 | `git grep -n "pipelines/chatbi" -- src/pipelines/rihua`；反向 grep | PASS | `rihua` 与 `chatbi` 互不 import，均为 0 命中 |
| R-LAY-03 / 09（面板分册） | `git grep -n "from '" -- src/panel` | PASS | `src/panel/` 全部 import 仅落 `node:*`、第三方库（`react`/`zod`/`yaml`/`vite`）、相对路径及 `core/`；`0` 个 import 指向 `pipelines/`、`mcp/`、`evals/`（另 `workbench.ts:322` 仅字符串过滤 `tasks/evals` 目录） |
| R-LAY-04 / 05 / 07 | 审阅 `src/mcp/`、`data/` 与 git 历史 | PASS | `src/mcp/` 只读；`data/` 仅含清单/评论/竞品/销售/数仓产物；M3 机械搬运与 M4 接口修正节奏已验 |
| R-LAY-06 | `git grep -n "evals" -- src` | PASS | `src/` 不调用任何 `evals/` 模块（仅 `workbench.ts:322` 目录名过滤） |
| R-TYP-01 | `git grep -nE "\bany\b\|as any" -- src`; `pnpm typecheck` | PASS | `src/` 下 `\bany\b\|as any` **0 命中**，`pnpm typecheck` 零错误通过 |
| R-TYP-02 / 03 / 04 / 06 | 人工/代码抽查契约与常量模块 | 仅人工可判（PASS） | Zod + `z.infer`、`NodeOutput<T>`、`core/constants.ts` 与各流水线常量模块集中维护 |
| R-TYP-05 | `git grep -nE "glm-5\.3" -- src` | PASS（用户确认） | 模型 ID 仅出现在 `src/core/llm-provider.ts`；用户确认 `strong = glm-5.3` 为设计定案、开发期主动暂映射 `glm-5.3-flash` 降本并在全项目完成后换回，故 `:16` 注释保留 |
| R-NOD-01 / 02 / 05 / 06 | `git grep -n "MAX_REWORK_ROUNDS\|MAX_SELF_CORRECT\|GLOBAL_BUDGET" -- src` | PASS | 上限与超时均走常量表；返工 `issues[]` 结构化；Scout 四闸落于 extension 拦截点 |
| R-NOD-03 / 07 | `git grep -n "Date\.now(" -- src/pipelines/rihua/citations.ts src/pipelines/rihua/nodes/{analyst,finalize}.ts`；查 `computeCitationCoverage` | PASS（`467ed7d` 已修） | 纯函数无 `Date.now()`；`src/pipelines/rihua/citations.ts:18` 正则已改为支持任意洞察 ID（`/^-\s+\*\*([^*\s]+)\*\*.*?引用：([^\n]+)/gm`），`tests/citations.test.ts` 7/7 通过，历史降级产物离线回放由 0/5 恢复至 5/5 |
| R-NOD-04 | `git grep -nE "process\.env\|fetch\(\|from 'node:fs'" -- src/pipelines/rihua/nodes src/pipelines/chatbi/nodes` | PASS | 两流水线 `nodes/` 目录均 **0 命中** |
| R-BUD-01..06 | 代码审查与单测 `tests/{ledger,budget-guard}.test.ts` | PASS | `ledger.jsonl` 预扣/提交/回滚与 `GLOBAL_BUDGET` 硬钳位有单测覆盖；降级四阶梯走代码分支 |
| R-ERR-01 / 03 / 04 / 05 / 06 | 代码审查与 `tests/fault-injection.test.ts` | PASS | 三分类、重试退避常量与断网/空数据/超时降级声明测试通过 |
| R-ERR-02 | `git grep -nE "catch\s*(\([^)]*\))?\s*\{\s*\}" -- src` | PASS | 空 `catch` 块 **0 命中** |
| R-OBS-01..04 | 代码审查 `src/core/{types,blackboard,inspect}.ts` | PASS | 事件带 `v` 版本号；转移发事件；不落密钥或完整 PII |
| R-TST-01..06（评测分册） | 查 `tests/` 目录与 `evals/` | PASS | 49 个测试文件 / 345 个用例全绿（覆盖 `state-machine` / `budget-guard` / `semantic-compiler` 必测项）；`evals/golden/` 保持原始基线；A/C 固定参数 |
| R-TST-07（评测分册，新增） | 查 `evals/real-smoke.ts` 与报告隔离 | PASS | 真实 API 必须由用户当轮明确授权并走 `--confirm-real-api` 与独立 `run-id` 目录；route 3 题 canary 已按此隔离归档 |
| R-DAT-01..05 | 查 `data/dataset-manifest.json` 与 `src/pipelines/rihua/` | PASS | PII 脱敏；`isSynthetic: true` 在 manifest 与 README 声明；功效宣称边界与广告法 rubric 固定注入 |
| R-DOC-01 / 02 / 03 | 查 `git log --oneline` 与 `docs/adr/` | 漂移（历史同步） | 提交规范与 ADR 0001–0008 齐备；`docs/platform-blueprint.md` 与 `docs/rihua-agent-architecture.md` 的历史演进滞后已于 `docs/M6-evidence-audit.md` 逐条勘误登记 |
| R-DOC-04 | `Get-ChildItem -Name *.md`（根目录） | PASS（v2.0 已修） | 根目录仅余 `AGENTS.md`、`CODING-DISCIPLINE.md`、`README.md`；R-DOC-04 正文已随 v2.0 同步指向 `docs/` |
| R-DOC-05 | `git grep -nE "console\.(log\|debug)" -- src` | PASS | `src/` 下调试 `console.log`/`console.debug` **0 命中** |
| R-EXC-01..04 | 查 `docs/exceptions.md` | PASS | 未关闭破例条数为 `0`；4 条历史破例均已关闭并附验证证据 |
| R-CHG-01..04 | `(Get-Content CODING-DISCIPLINE.md).Count` | PASS（v2.0 已修） | 经用户 2026-11-23 批准拆分为主册 + 三分册并升 v2.0；主册实测 **398 行 ≤ 400**，R-CHG-04 行数判据已更新 |
| R-SIM-01..10 | 人工评审每次提交 diff 与三栏说明 | 仅人工可判 | 保持最简直接实现，M6 全包保持三栏输出与白名单约束 |
| R-MEM-01..08（记忆分册） | 查 `src/pipelines/rihua/memory/` 与 `tests/memory-*.test.ts` | PASS | 校验拒收、仅编排层 `DONE` 后单写、时态失效、scope 过滤、失败不改终态、无外部向量/图库依赖均已测试覆盖 |

---

## 观察项与登记漂移（非阻塞，不擅改历史正文）

| 项 | 规则/依据 | 当前状态 | 下一步 |
|---|---|---|---|
| `llm-provider.ts` 注释与开发期临时映射 | R-TYP-05 / R-DOC-02 | 用户于 2026-11-23 确认 `strong = glm-5.3` 为设计定案、开发期主动暂以 `glm-5.3-flash` 降本并在项目开发完成后换回 `glm-5.3`；保留 `:16` 注释及设计文档定义不变 | 全项目开发完成后切换回 `glm-5.3` |
| `core/routing.ts` 路由交互文案（登记观察） | R-LAY-01 / 裁决 #5 | `src/core/routing.ts:60,202,204-205` 与 `src/core/clarify.ts:29` 含「调研/查数据/口径」中文引导词，依 §14 裁决 #5 豁免，业务词表 `ROUTE_LEXICON` 仍在 `src/ask.ts` | 维持裁决 #5 豁免；如后续增加第三条流水线再将文案模板外提为参数 |
| 历史文件名纯文本提及与旧报告路径保留 | R-DOC-02 / 历史保真 | `src/pipelines/rihua/types.ts:7` 与 `docs/M2.5-gate-report.md:64` 仅以纯文本提及 `rihua-agent-architecture.md`；历史签字报告正文保留原样，全量勘误已记入 [M6 全量证据审计](M6-evidence-audit.md) | 保留历史文字不改，不覆盖签字记录 |

## M6 当前判定

M6 门禁清单 **6 项均已具备版本化证据并完成自验**（视频演示不适用，见 `docs/exceptions.md`），当前进入**待用户签字**状态（见 [M6 门禁报告](M6-gate-report.md)）。上述登记漂移均属非阻塞观察项或历史保留项，不在无人工批准/扩包授权下越界改写白名单外代码。
