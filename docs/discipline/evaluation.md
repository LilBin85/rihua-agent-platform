# 评测纪律分册（主册 §9 与附录 B 评测部分）

> 本分册从 [CODING-DISCIPLINE.md](../../CODING-DISCIPLINE.md) v2.0 拆出，规则编号保持不变。主册见 [CODING-DISCIPLINE.md](../../CODING-DISCIPLINE.md)。

## 9. 测试与评测

| 编号 | 规则（硬约束） | 为什么 | 判定方式 |
|---|---|---|---|
| R-TST-01 | 每个任务包随包交付单元测试；测试文件名与被测模块对应 | 无测试的交付等于不可验收 | 交付说明列出新增测试文件 |
| R-TST-02 | 三块**必测**：状态机（含守卫与返工上限）、预算闸（预扣/回滚/降级）、语义层编译器（join/聚合/时间行为三类用例） | 这三块错了整个作品的核心叙事就塌 | 测试目录中存在对应文件且覆盖上述用例 |
| R-TST-03 | 修 bug 先写能复现的失败测试，再改到通过 | 否则无法证明修的是同一个问题 | 交付说明里的"红灯→绿灯"输出 |
| R-TST-04 | **禁止修改 golden 集 / 标注集来迁就实现**；确需修正标注，单独任务包 + 说明理由 | 评测可信度是作品的核心卖点 | 检查 `evals/` diff 是否出现在实现包里 |
| R-TST-05 | 评测报告中的每个数字必须来自 ledger 或可复算脚本，禁止手填 | 数据背书是面试话术的地基 | 抽查报告数字 → 脚本 → ledger 行 |
| R-TST-06 | 两档对比（A 单 agent / C 混合）必须固定命题、固定数据集、固定随机种子；原 B 档（纯 workflow）已按验收人要求移除，见 `docs/exceptions.md` | 否则对比不成立 | 检查评测入口的参数固化 |
| R-TST-07 | **真实模型/API 调用须用户当轮明确授权**，限定题数/次数；须走隔离 runner 或独立 task id；ledger 费用如实记录；dry-run 结果不得表述为模型质量 | 控制 API 成本并保证评测声明可信 | 检查用户当轮授权、taskId/runner 隔离及 ledger 费用归档 |

## 附录 B（评测命令）

| 用途 | 命令 | 状态 |
|---|---|---|
| 两档评测（A/C） | `EVAL_RUN_ID=<id> pnpm eval:compare <--dry-run\|--real>` | 可用（M3；M7-8 起强制 `EVAL_RUN_ID` 隔离与显式模式） |
| 记忆冷/热对比 | `EVAL_RUN_ID=<id> pnpm eval:memory <--dry-run\|--real>` | 可用（M3；M7-8 起强制 `EVAL_RUN_ID` 隔离与显式模式） |
| 问数回归（50 题） | `EVAL_RUN_ID=<id> pnpm eval:chatbi [--dry-run\|--real]` | 可用（M4；M7-8 起强制 `EVAL_RUN_ID` 隔离，`--real` 暂不执行） |
| 小样本 smoke 检查（零成本） | `pnpm eval:real-smoke -- --dry-run` | 可用（M6；自带 `runId` 隔离，`--real` 须用户当轮明确授权与确认标记） |
