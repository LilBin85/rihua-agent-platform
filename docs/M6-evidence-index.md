# 求职展示主张与证据索引

本索引只收录仓库内可核验的项目能力事实。个人贡献范围需要作者确认；dry-run、模拟数据与小样本结果均按其真实边界表述。

| 主张 | 级别/边界 | 实现证据 | 验证证据 | 建议表述 |
|---|---|---|---|---|
| 双流水线复用可注入的编排底座 | 项目实现事实；个人归属待作者确认 | [core](../src/core/)、[RiHua](../src/pipelines/rihua/)、[ChatBI](../src/pipelines/chatbi/) | [M3 门禁](M3-gate-report.md)、[状态机测试](../tests/state-machine.test.ts) | 项目包含共用任务状态、blackboard、ledger 与预算守卫；简历只列本人实际负责模块 |
| ChatBI 不暴露裸 SQL，并在编译期注入角色范围 | 可写工程机制 | [语义编译器](../src/mcp/dw/semantic/compile.ts)、[语义模型](../data/dw/semantic-model.yaml) | [M4 报告](M4-gate-report.md)、[编译器测试](../tests/semantic-compiler.test.ts)、[权限测试](../tests/dw-mcp.test.ts) | 以结构化 DSL 编译受控 SQL，并在编译期应用角色范围；演示数据与角色范围有限 |
| 请求日期不被静默改写 | 可写工程边界 | [ChatBI 校验/作答](../src/pipelines/chatbi/nodes/answer.ts)、[状态机](../src/pipelines/chatbi/state-machine.ts) | [ADR 0007](adr/0007-chatbi-date-scope.md)、[自纠错测试](../tests/chatbi-self-correct.test.ts) | 数据窗口外请求保留原区间，返回缺口；改查必须由用户明确发起 |
| 任务面板能展示执行状态与事件 | 可写本地 demo 范围 | [Panel server](../src/panel/server.ts)、[React UI](../src/panel/ui/App.tsx) | [M5 报告](M5-gate-report.md)、[Panel server 测试](../tests/panel-server.test.ts) | 本地工作台展示任务状态、事件、证据及用量；不是已部署生产服务 |
| route 真实模型 canary 3/3 | 谨慎写；只为定向 smoke | [route runner](../evals/real-smoke.ts)、[route cases](../evals/route/real-smoke.json) | [版本化 canary 证据](evidence/route-canary-20261121.md)、原始隔离报告（运行期） | 固定项目边界中的 3 道 route 样例均符合预先标签；非总体准确率、无置信区间 |
| ChatBI 50/50 | 仅确定性回归证据 | [ChatBI 题集](../evals/chatbi/questions.json)、[dry-run provider](../src/pipelines/chatbi/dry-run.ts) | [dry-run 结果](../evals/results/chatbi-dry-run.md)、[M4 报告](M4-gate-report.md) | 50 道确定性 dry-run 回归样例通过；不是 GLM 真实模型准确率 |
| PRD 自动生成可追溯 | 可写工程链路与真实模型非降级样例（输入为模拟数据） | [PRD 节点](../src/pipelines/rihua/nodes/designer.ts)、[引用校验](../src/pipelines/rihua/citations.ts) | [真实模型 PRD 样例](examples/prd-real-glm53flash-20261123.md)、[引用校验测试](../tests/citations.test.ts)、[dry-run PRD 示例](examples/prd-dry-run.md) | 实现 PRD 生成与代码级引用覆盖校验；`glm-5.3-flash` 在 120 条模拟评论输入下一次通过评审（4.5/5）且覆盖率 6/6（100%），不主张真实市场成果 |

## 明确不能据当前证据声称

- 已上线生产、存在真实业务用户或产生真实营收/转化提升。
- ChatBI 真实模型 50 题通过或 route 总体准确率 100%。
- 模拟评论/销售数据来自真实电商平台。
- “项目完成”代表个人独立负责全部模块；个人贡献边界须由本人提供并确认。

## 后续升级

获得新的真实模型执行授权后，可按评测计划运行 ChatBI canary 或扩样，并在明确接入真实业务脱敏数据后重新验证产品洞察效果（现有 PRD 代表性样例基于模拟数据生成）。