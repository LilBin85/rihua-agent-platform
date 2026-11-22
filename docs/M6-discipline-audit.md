# M6 纪律与证据审计

## 审计范围

- 对象：版本化 Markdown、`AGENTS.md`、`CODING-DISCIPLINE.md`、README、M3–M5.5 门禁报告、M6 展示清单/证据索引、可重复演示与 smoke 评测入口。
- 时间点：M6 文档收口阶段。
- 不审计：`tasks/` 运行期目录中的全部历史产物，不把它们自动当作版本化交付物。

## 已完成检查

- 设计文档已从根目录迁移到 `docs/platform-blueprint.md` 与 `docs/rihua-agent-architecture.md`；根入口、纪律、README、ADR、门禁报告链接已更新，根目录 `.md` 仅余 `AGENTS.md`、`CODING-DISCIPLINE.md`、`README.md`。
- 版本化 Markdown 共 44 个文件，94 条本地相对链接全部解析成功；检查命令为自建 Node 链接扫描脚本，输出 `missing: []`。
- `pnpm typecheck` 通过。
- `pnpm lint` 通过。
- M6 相关回归通过：`tests/agent-settings.test.ts`、`tests/real-smoke.test.ts`、`tests/mcp-runtime.test.ts`、`tests/panel-server.test.ts` 共 **41 tests passed**。
- 本地演示入口 `docs/demo.md` + `scripts/demo.ps1` 已于 2026-11-23 复跑通过（`--dry-run` 模式，零 API 费用，生成会话 ID `demo-08a72b8bde33`，未改动已跟踪文件）；面板端到端路径未做复跑。route 真实 canary 的证据与边界见 `docs/M6-evidence-index.md`。
- 视频演示计划取消已按用户决定登记到 `docs/exceptions.md`，并在 M6 清单中改为“不适用”。
- 全部 `docs/**/*.md`（30 份版本化文档）事实结论与证据链审计已完成（只读、未改历史报告原文），汇总与勘误归档见 [M6 全量证据审计](M6-evidence-audit.md)：579 条事实结论中 363 已指证、63 属运行期证据、153 为历史演进/局部笔误/未落地项勘误，全部已签字门禁报告的核心数字与通过判定均未被推翻。

## 未关闭项

| 项 | 规则/依据 | 当前状态 | 下一步 |
|---|---|---|---|
| 代表性 PRD | M6 第一项 / R-NOD-07 | 已归档 `docs/examples/prd-dry-run.md`，但仅 5 条模拟评论、确定性 provider、模板化验收标准；它是结构样例，不是正向质量样例 | 独立任务包修复洞察引用解析并重跑完整调研，要求非 degraded、机器引用覆盖率 ≥80%，再决定是否将其升级为展示样例 |
| R-DOC-04 根目录白名单措辞漂移（只登记，需人工批准） | R-DOC-04 / 裁决 #9 | R-DOC-04 正文仍写根目录保留“两份设计文档”；两份设计文档已迁入 `docs/`，迁移后不构成违规，但规则正文措辞已过时，且禁止未批准直接修改纪律正文 | 待下一包按人工批准更新 R-DOC-04 并升版本 |
| R-CHG-04 纪律文件宽度超阈值与行数漂移（只登记，需人工批准） | R-CHG-04 | R-CHG-04 判定列写“当前 386 行”，实际 `CODING-DISCIPLINE.md` 为 **418 行**，已超过 400 行拆分阈值；本轮不自行拆分，避免无人工批准的纪律结构变更 | 待下一包按人工批准拆出评测/面板/记忆分册并升版本 |
| `llm-provider.ts` 注释与实际映射不一致（只登记，需人工批准） | R-DOC-02 / 裁决 #7 | `src/core/llm-provider.ts:16` 注释仍写 `strong = glm-5.3（思考 high）`，而第 42–43 行实际将 `strong` / `cheap` 均映射为 `glm-5.3-flash`（思考 low）；该文件在 M6 文档白名单之外，本轮未修改 | 后续代码清理包中修正注释或按需恢复档位映射 |
| 历史文件名纯文本提及保留 | R-DOC-02 / 历史保真 | `src/pipelines/rihua/types.ts:7` 与 `docs/M2.5-gate-report.md:64` 仅以纯文本提及 `rihua-agent-architecture.md` 文件名而非 Markdown 链接，属于历史文字 | 保留历史文字不改，不影响链接完整性 |
| 历史破例路径文字同步登记 | R-DOC-02 / R-EXC-02 | `docs/exceptions.md` 中 2026-11-18 条目将设计文档路径文字同步更新为 `docs/rihua-agent-architecture.md`，原结论与日期均未改变 | 如实登记于此，不改写原破例裁决与生效时间 |

## M6 当前判定

M6 **部分完成，不能勾全绿**。设计文档迁移与全仓相对链接、全部 `docs/**/*.md` 证据链审计、本地演示与展示证据索引已完成；**整册复审与纪律拆分**及**代表性 PRD**仍待后续任务包关闭。