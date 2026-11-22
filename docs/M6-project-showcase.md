# M6 求职项目展示与证据清单

## 当前结论

项目已具备可重复的本地演示、多阶段评测材料、PRD dry-run 工件样例、设计文档迁移（已入 `docs/` 且相对链接校验通过）、全量 `docs/` 证据链审计（见 [M6 全量证据审计](M6-evidence-audit.md)）和展示主张-证据索引，但 M6 尚未收口：未关闭项包括代表性 PRD、纪律整册复审与拆分。PRD 样例只证明模板与追溯格式，不能代表真实模型质量或市场研究结论。视频录制计划按用户决定取消，本项目不以视频作为交付门槛。

## 已有交付物

| 交付物 | 当前证据 | 状态与边界 |
|---|---|---|
| README 项目入口 | [README.md](../README.md) | 招聘方入口、启动方式、模拟数据和 dry-run 边界已说明 |
| 可重复本地演示 | [demo.md](demo.md)、[demo.ps1](../scripts/demo.ps1) | dry-run 路由、澄清、问数、越权、日期边界、会话追问；真实模型不在演示脚本中 |
| 阶段评测报告 | [M3](M3-eval-report.md)、[M4](M4-gate-report.md)、[M5](M5-gate-report.md)、[M5.5](M5.5-gate-report.md) | 保留历史口径；模型质量边界见各报告及本 README |
| ChatBI / route smoke 评测准备 | [评测计划](real-model-evaluation-plan.md)、[题集](../evals/chatbi/real-smoke.json)、[route题集](../evals/route/real-smoke.json) | ChatBI 初稿尚未运行真实模型；route 3 题真实 canary 单独存于 `tasks/evals/real-smoke/20261121131614-789w55/`，仅是定向 smoke，非准确率估计 |
| PRD 生成与校验链路 | [生成器实现](../src/pipelines/rihua/nodes/designer.ts)、[引用覆盖校验](../src/pipelines/rihua/citations.ts)、[评测报告](M3-eval-report.md)、[dry-run PRD 工件样例](examples/prd-dry-run.md) | 有可版本化的格式样例和 100% 小型 smoke 追溯证据；仅 5 条模拟评论、确定性 provider、模板化验收标准，不代表实际模型质量或合格市场 PRD |
| 视频演示 | 用户于 2026-11-22 明确取消 | **不适用，不作为 M6 未完成项**；以本地演示指南和脚本替代 |

## PRD 证据边界

检查过的候选运行工件均位于 git 忽略的 `tasks/` 运行目录，不会复制进 `docs/` 冒充交付：

- `tasks/m2-6-check/final-report.md` 显示 5 条模拟评论、3 条洞察、引用覆盖率 100%，但这是 M2 阶段的小型工程 smoke，不能代表完整产品调研质量。
- `tasks/evals/eval-C-20261118/final-report.md` 是 120 条模拟评论的降级产物，引用覆盖率 0.0%，明确列出 `degraded`，不适合作为正向 PRD 样例。
- `tasks/洗衣液的用户痛点与改进机会-88f059c9/final-report.md` 是 60 条模拟评论的降级产物；其 PRD/评审之间存在引用声明矛盾，也不适合作为正向样例。

因此 M6 的 PRD 展示材料仍未完成。需要在独立任务包中用已知模拟数据重跑完整调研，修复真实生成/引用链问题，使报告状态非 degraded、PRD 内引用可追溯且代码计算覆盖率达到项目 80% 门槛；最终归档时在产物头部显式标注数据模拟属性，并附 task id、命令、ledger 与评测脚本证据。不要为了让数字达标而改 golden 集或手工改产物。

## 贡献与简历主张边界

完整的主张、限制措辞和代码/测试证据索引见 [M6 evidence index](M6-evidence-index.md)。

当前仓库证据可以支持对代码能力的描述，不能单独证明特定个人贡献比例。正式写入简历前需由作者确认实际负责范围。

| 主张 | 状态 | 可核验证据 | 安全表述 |
|---|---|---|---|
| 实现双流水线共享的编排与观测机制 | 可写项目实现事实；个人归属待确认 | `src/core/`、`src/pipelines/`、M1–M5 门禁报告、测试 | “项目实现了……；我实际负责的模块为（由本人确认后填写）” |
| ChatBI 使用受控语义查询并在编译期加角色范围 | 可写项目实现事实 | `src/mcp/dw/semantic/compile.ts`、`docs/M4-gate-report.md`、越权测试 | “实现基于结构化 DSL 的受控 SQL 编译与编译期范围治理” |
| route 真实模型 canary 3/3 | 谨慎写 | `tasks/evals/real-smoke/20261121131614-789w55/report.json` | “固定模拟环境中的 3 个定向意图分类样例均符合人工标签；非总体准确率评估” |
| ChatBI 50/50 | 谨慎写 | `evals/results/chatbi-dry-run.md`、`docs/M4-gate-report.md` | “50 题确定性 dry-run 回归通过，不代表真实模型准确率” |
| 生产上线、真实业务收益、准确率提升 | 不能写 | 当前无生产部署/用户/对照实验记录 | 不作此类主张 |

## 剩余 M6 清单

- [x] README 面向读者说明项目范围、运行方式和模拟数据限制。
- [x] 有可重复的本地演示指南和 PowerShell 演示脚本。
- [x] 有 M3/M4/M5/M5.5 评测归档；ChatBI/route smoke runner 隔离写入独立 run 目录。
- [x] 归档一个明确标注为 dry-run / 模拟数据的 PRD 结构样例（不作为正向模型质量样例）。
- [ ] 产生一个非模板化、非降级且达到引用覆盖率门槛的代表性 PRD 样例。
- [x] 完成全部 `docs/**/*.md`（30 份文档）证据链审计与勘误登记（见 [M6 全量证据审计](M6-evidence-audit.md)）及版本化展示材料主张索引（见 [M6 证据索引](M6-evidence-index.md)）；历史门禁报告保留其原始验收口径，只登记勘误不改原文；`CODING-DISCIPLINE.md` 对应项将在纪律 v2.0 拆分包一并勾选。
- [x] 按裁决 #9 迁移两份设计文档，并验证全仓相对链接（`git status` 显示 R 重命名；链接扫描 44 个文件 / 94 条链接 / `missing: []`；根目录 `.md` 只剩三个）。
- [ ] 完成纪律整册复审和漂移登记。
- [x] 演示视频脚本：用户明确取消，状态为“不适用”，由本地可复现演示替代。

## 非目标与限制

- 不生成或修改个人简历；贡献归属需作者确认。
- 不把 dry-run、模拟数据或三个 route canary 样例描述为真实业务表现或总体模型准确率。
- 除非用户另行明确授权，本文件不触发新的真实模型/API 调用。
