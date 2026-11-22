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

## 未关闭项

| 项 | 规则/依据 | 当前状态 | 下一步 |
|---|---|---|---|
| 代表性 PRD | M6 第一项 / R-NOD-07 | 已归档 `docs/examples/prd-dry-run.md`，但仅 5 条模拟评论、确定性 provider、模板化验收标准；它是结构样例，不是正向质量样例 | 独立任务包重跑完整调研，要求非 degraded、机器引用覆盖率 ≥80%，再决定是否将其升级为展示样例 |
| 全仓结论证据链 | M6 第二项 | 主要展示材料已有 [M6-evidence-index](M6-evidence-index.md)；尚未逐句审计所有历史门禁报告 | 以展示材料为边界完成逐句索引；历史报告保留原始验收事实，不静默改写 |
| R-DOC-04 根目录白名单措辞漂移（只登记，需人工批准） | R-DOC-04 / 裁决 #9 | R-DOC-04 正文仍写根目录保留“两份设计文档”；两份设计文档已迁入 `docs/`，迁移后不构成违规，但规则正文措辞已过时，且禁止未批准直接修改纪律正文 | 提议人工批准后，将 R-DOC-04 正文改为指向 `docs/` 并升版本 |
| R-CHG-04 纪律文件宽度超阈值与行数漂移（只登记，需人工批准） | R-CHG-04 | R-CHG-04 判定列写“当前 386 行”，实际 `CODING-DISCIPLINE.md` 为 **418 行**，已超过 400 行拆分阈值；本轮不自行拆分，避免无人工批准的纪律结构变更 | 拆分提案：将评测分册、前端/面板分册另立，共性纪律保留在主册；须人工批准后执行并升版本 |
| `llm-provider.ts` 注释与实际映射不一致（只登记，需人工批准） | R-DOC-02 / 裁决 #7 | `src/core/llm-provider.ts:16` 注释仍写 `strong = glm-5.3（思考 high）`，而第 42–43 行实际将 `strong` / `cheap` 均映射为 `glm-5.3-flash`（思考 low）；该文件在 M6 文档白名单之外，本轮未修改 | 后续代码清理包中修正注释或按需恢复档位映射 |
| 历史文件名纯文本提及保留 | R-DOC-02 / 历史保真 | `src/pipelines/rihua/types.ts:7` 与 `docs/M2.5-gate-report.md:64` 仅以纯文本提及 `rihua-agent-architecture.md` 文件名而非 Markdown 链接，属于历史文字 | 保留历史文字不改，不影响链接完整性 |
| 历史破例路径文字同步登记 | R-DOC-02 / R-EXC-02 | `docs/exceptions.md` 中 2026-11-18 条目将设计文档路径文字同步更新为 `docs/rihua-agent-architecture.md`，原结论与日期均未改变 | 如实登记于此，不改写原破例裁决与生效时间 |

## M6 当前判定

M6 **部分完成，不能勾全绿**。设计文档迁移与全仓相对链接检查项已关闭；本地演示与展示证据索引已完成；**整册复审未完成**（本轮仅完成上述漂移识别与登记，未逐条复审全册规则），代表性 PRD、全仓逐句证据链审计以及超 400 行纪律拆分提案仍待关闭。