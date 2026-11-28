# ADR 0015：R-MEM-07 修订与 Pi 原生 Compaction 治理边界

> 状态：M7-9 交付时提交，已随 M7-9 门禁签字确认（2026-11-28）。本 ADR 局部演进取代 [ADR 0002](0002-memory-layer.md) 第 1 条工作记忆压缩路线（不回改历史 ADR 0002 文件），并与 [ADR 0010](0010-m7-phase-governance.md)、[ADR 0014](0014-tui-profiles-and-budget.md) 对齐；本包仅修订纪律与治理边界，不修改业务源码/测试，不放宽其他 `R-BUD` / `R-DAT` / `R-OBS` / `R-ERR` 红线，也不构成 M7-10 的开工授权。

- 相关文档：[记忆纪律分册](../discipline/memory.md) §17 / §17.1、[CODING-DISCIPLINE.md](../../CODING-DISCIPLINE.md) §12 / §14 / §15、[ADR 0002](0002-memory-layer.md)、[ADR 0005](0005-session-short-term-memory.md)、[ADR 0010](0010-m7-phase-governance.md)、[ADR 0014](0014-tui-profiles-and-budget.md)

## 背景

[ADR 0002](0002-memory-layer.md) 第 1 条与 M2.5 版 `R-MEM-07` 约定“短期记忆压缩必须是确定性代码（不额外调模型）”，目前落地在 `src/core/context-budget.ts` 的 `compactMessages()`（超限后保留首条 brief 与最近 `SCOUT_COMPACT_KEEP_TURNS` 轮，将更早 `toolResult` 替换为执行时记录的一行摘要）。M5.5 又通过 [ADR 0005](0005-session-short-term-memory.md) 引入跨任务业务会话短期记忆（M7-5 迁至 `tasks/_sessions/<id>/conversation.jsonl` 的 `harness.turn` custom entry），由确定性代码生成摘要、继承 `facts` 并按 `SESSION_MAX_TURNS` / `SESSION_MAX_CHARS` 注入。

进入 M7 Pi SDK（1.5.2）生态迁移后，任务内节点循环与交互终端（`AgentSession` / `AgentSessionRuntime`）具备了 Pi 原生 compaction 能力（`threshold` 阈值触发、`overflow` 溢出触发、手动 `/compact` 触发），可对长 transcript 进行语义摘要。但直接启用存在五个硬约束冲突与工程风险：

1. **现行纪律阻断**：原 `R-MEM-07` 一刀切禁止压缩调用模型，必须先走纪律修订才能在 M7-10 启用。
2. **双层短期记忆语义不同**：跨任务业务会话（`conversation.jsonl`）要求零额外模型成本、可复现与精确继承结构化 `facts`，不能用自由模型摘要替代。
3. **默认配置与手动路径风险**：[ADR 0014](0014-tui-profiles-and-budget.md) 已核实手动 `/compact` 直接调用 `session.compact()`、不读 settings 开关；若直接沿用 SDK 默认阈值或未在 `session_before_compact` 拦截未过门禁的 profile，会导致非预期压缩。
4. **计费与完整性边界**：compaction 摘要（含 `threshold` / `overflow` / `/compact` 触发及单次压缩产生的多段请求或 summary retry）属于真实模型请求，若只在 `compaction_end` / `message_end` 补记会绕过 `wrapAgentStreamWithBudget` 准入与预扣；压缩若拆散未完成的 `toolCall` / `toolResult` 配对或吞掉任务 brief、已落盘进度及当前用户输入，会破坏续跑与对话正确性。
5. **估算器复用耦合**：`src/core/context-budget.ts` 中的 `estimateTokens` / `estimateMessageTokens` 仍被 `request-budget.ts` 预扣准入与长期记忆召回/写入使用，不能随旧 `compactMessages()` 一并删除。

按 [ADR 0010](0010-m7-phase-governance.md) 决定，M7-9 专门负责先修订 `R-MEM-07` 并沉淀本 ADR；M7-1…M7-8 期间全部 profile 保持关闭原生 compaction。

## 选项

| 选项 | 做法 | 代价 | 结论 |
|---|---|---|---|
| A. 维持原 `R-MEM-07`，永久禁用 Pi 原生 compaction | 全仓长期仅使用 `compactMessages()` 对 `toolResult` 做确定性文本替换，放弃 M7-10 | 无法处理多轮纯对话或非 `toolResult` 主导的长 transcript 膨胀，也未能接入 Pi 原生 `AgentSession` compaction 生态 | 不采用 |
| B. 无条件全面放开 Pi 原生 compaction | 对任务内 `AgentSession` 与跨任务会话统一开放模型摘要，不设门禁与双关要求 | 破坏跨任务业务摘要的零成本与可复现性；未加预算包装、锚点保护与离线门禁单测即放开，会引发超预算、上下文丢失或 `toolCall`/`toolResult` 断裂 | 不采用 |
| **C. 按层级分治 + 门禁准入（局部演进取代 ADR 0002 第 1 条）** | 跨任务业务会话永久保持确定性代码；仅任务内 `AgentSession` transcript 允许对通过门禁的 profile 启用 Pi 原生 compaction，并落地 6 项硬约束；未过门禁前保持自动与手动双关 | 启用前需按 profile 常量化阈值、实现锚点与配对保护并补齐 8 类场景门禁测试，工程与验证门槛高于直接开启 | **采用** |

## 决定

采用 **C**：局部演进取代 [ADR 0002](0002-memory-layer.md)「决定」第 1 条的工作记忆压缩路线（明确声明**不回改**历史文件 `docs/adr/0002-memory-layer.md`），在 [docs/discipline/memory.md](../discipline/memory.md) 中保持 `R-MEM-01..08` 编号不变，修订 `R-MEM-07` 表项并新增 `§17.1`，将全部约束固化为以下边界：

1. **适用范围与默认双关**：
   - 跨任务业务会话（`tasks/_sessions/<id>/conversation.jsonl` 的 `harness.turn` 摘要、`facts` 继承与跨轮注入）永久保持确定性代码，不调模型，继续使用 `SESSION_MAX_TURNS` / `SESSION_MAX_CHARS`。
   - Pi 原生 compaction 仅作用于任务内节点或交互式 `AgentSession` transcript。未通过 `§17.1` 第 6 条测试门禁的 profile，必须同时保持 `compaction.enabled = false` 并在 `session_before_compact` 拦截手动 `/compact`（双关，对齐 [ADR 0014](0014-tui-profiles-and-budget.md) §7）。
2. **阈值与保留窗口常量化（`R-TYP-04`）**：
   - 每个启用 compaction 的 profile 必须依据节点实际上下文预算显式配置触发阈值与保留窗口（如 `reserveTokens` / `keepRecentTokens`），集中定义在常量表或 profile 配置中，禁止沿用 SDK 默认值或散落裸字面量。
3. **关键上下文确定性保护与配对完整**：
   - 任务 brief 与已落盘进度/产物状态必须由确定性代码在压缩边界重新挂载或锚定，不得依赖模型摘要“记住”。
   - 若当前用户输入或简短会话轮次落入 compaction 丢弃区，`session_before_compact` 必须通过确定性逻辑保留它们（或阻止本轮上下文被静默丢弃）。
   - 禁止拆散或截断未完成的 `toolCall` / `toolResult` 配对，不得产生悬空调用或孤立工具结果。
4. **唯一预算/账本边界与不足兜底（`R-BUD-01..06` / `R-ERR-03..04`）**：
   - `threshold` 自动触发、`overflow` 触发、手动 `/compact` 触发产生的每一次摘要模型请求及每一次 retry（含单次 compaction 触发多段/多次模型请求），都必须经过与普通模型请求相同的 provider-dispatch 请求预算包装器（`wrapAgentStreamWithBudget`：`requests.jsonl` 预扣/结算 + `ledger.jsonl` 一尝试一账）；禁止绕过账本或在 `compaction_end` / `message_end` 事后补记。
   - 节点或全局剩余预算不足以准入摘要请求时，禁止发起摘要请求（零底层调用、零伪造 ledger 行）；已有有效已落盘产物时按预算降级阶梯收尾（`status: "degraded"` + `gaps[]`），否则显式报告缺口，禁止静默返回空结果。
5. **Trace 观测与隐私边界（`R-OBS-04`）**：
   - compaction 生命周期（触发原因、取消/跳过、前后估算 token 等受控元数据，映射为 `trace.jsonl` 的 `compaction.start` / `compaction.end` / `request.retry`）写入 `trace.jsonl`，禁止写入原始 prompt 正文、完整对话/工具 payload 或密钥；`trace.jsonl` 仅作观测，不参与费用汇总。
6. **启用门禁与旧代码清理边界**：
   - 任一 profile 启用原生 compaction 前，必须具备覆盖以下场景的离线自动化测试：长上下文阈值触发、`overflow` 触发、手动触发、多请求/摘要 retry 独立计量、预算不足零调用与降级收尾、任务 brief/已落盘进度/当前输入锚点不丢、`toolCall`/`toolResult` 配对完整、失败与断点续采可恢复。
   - 仅在原生 compaction 验收通过后，才移除不再使用的旧确定性压缩函数（`compactMessages`）及其专用常量/测试；仍被请求预算预扣与长期记忆召回/写入使用的 `estimateTokens` / `estimateMessageTokens` 必须保留。
7. **治理与阶段边界（对齐 ADR 0010）**：
   - 本 ADR 仅服务 M7-9 纪律修订包验收；M7-9 签字通过**不自动授权 M7-10 开工**。M7-10 仍须在 M7-9 签字通过后独立制定四段式任务包、冻结文件级白名单并单独验收。

## 后果

- **正向**：为 M7-10 引入 Pi 原生 compaction 提供清晰、可审计的纪律依据，同时守住跨任务会话零额外模型成本、单任务预算/账本唯一计量边界、trace 隐私脱敏与异常降级兜底四条红线。
- **正向**：通过本 ADR 局部演进取代 [ADR 0002](0002-memory-layer.md) 第 1 条，历史 ADR 0002 与 M2.5/M6/M7-8 既成记录保持原样不变；并显式防止未来清理旧压缩实现时误删 `estimateTokens` / `estimateMessageTokens`。
- **负向**：每个拟启用原生 compaction 的 profile 都必须承担更高的工程与测试门槛（常量阈值、确定性锚点保护、`toolCall`/`toolResult` 配对校验与 8 类离线门禁测试）。
- **限制**：M7-9 本身不改源码与测试，全仓所有 profile 仍保持 compaction 双关；`docs/rihua-agent-architecture.md` §8.4 的正文更新留待 M7-10 实际代码切换时同轮同步（见 `docs/agh-pi-sdk-refactor-plan.md` §8.6、§8.8）。`R-MEM-01..06`、`R-MEM-08` 以及既有 `R-BUD` / `R-DAT` / `R-OBS` / `R-ERR` / `R-LAY` 红线均未放宽。
