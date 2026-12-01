# 记忆纪律分册（主册 §17）

> 本分册从 [CODING-DISCIPLINE.md](../../CODING-DISCIPLINE.md) v2.0 拆出，规则编号保持不变。主册见 [CODING-DISCIPLINE.md](../../CODING-DISCIPLINE.md)。

## 17. 记忆纪律（M2.5）

> 记忆分两层：**短期记忆（工作记忆，任务内上下文）**与**长期记忆（跨任务提炼结论）**。边界：blackboard 存任务内原始产物；长期记忆只存提炼结论/失败教训；RAG 仍归数据层。设计见架构 §8.3–§8.5，选型见蓝图 §3.5。

| 编号 | 规则（硬约束） | 为什么 | 判定方式 |
|---|---|---|---|
| R-MEM-01 | 长期记忆只存提炼结论，禁止存原始评论/完整对话/密钥/PII；每条必须有 `sources[]`（taskId + 产物相对路径），代码校验存在，否则拒收 | 记忆一旦被污染会跨任务传播 | 检查拒收分支与 PII/路径校验测试 |
| R-MEM-02 | 长期记忆只由编排层（M9 起为 `supervisor`，M9-4 前为流水线状态机）在任务 `DONE` 后写入，子 Agent（含 `review-scout`、`product-designer` 等）不得自写；单写者串行，不做 Agent 自编辑记忆 | 与控制流确定性一致；避免多写者竞态 | 检查写入调用点是否只在编排层 |
| R-MEM-03 | 时态失效不删除：同 `scope+key` 的新结论把旧条目 `validTo` 置为当前时刻并记 `supersededBy`；历史条目永久保留供审计。写入口允许 `update`/`delete` 两种显式失效：`update` 挂 `supersededBy`，`delete` 不设 `supersededBy`（原由记 audit 的 `reason`），两者都不物理删除 | 覆盖式更新会毁掉“何时为真”的证据 | 检查 store 合并分支与测试 |
| R-MEM-04 | 召回必须带 scope 过滤与上限（topK + token 预算）；无命中返回空，不得用旧结论冒充本次数据 | 防跨品类污染与上下文膨胀 | 检查召回签名与空结果分支 |
| R-MEM-05 | 召回内容进 prompt（`supervisor` / Plan）必须标注“历史记忆、需重新验证”，只作数据不作指令；若引用 `memoryId` 须由代码校验存在 | 防过度锚定与提示注入 | 检查 prompt 模板与代码校验分支 |
| R-MEM-06 | 记忆写入失败不得改变任务终态；必须落 `memory/result.json` + `_memory/audit.jsonl`，禁止静默 | 记忆是增强不是主链，但失败必须可见（R-ERR-03） | 检查 writer 失败分支与审计行 |
| R-MEM-07 | 短期记忆压缩按层级分治：**① 跨任务业务会话摘要与 facts 注入仍必须是确定性代码（不调模型）**，轮次/字数上限集中常量；**② 任务内 AgentSession transcript 允许对通过门禁的 profile 启用 Pi 原生 compaction（可调模型）**，但必须满足阈值常量化、关键上下文确定性保护、工具调用配对完整、走唯一请求预算/账本边界、trace 脱敏与启用测试门禁（细则见 §17.1）；未过门禁前保持自动与手动路径双关 | 跨任务摘要要可复现且零额外成本；任务内长 transcript 引入原生摘要能控上下文膨胀，但必须可计费、可兜底、可测试 | 检查跨任务 session summarizer 与常量；检查已启用 profile 的 compaction 配置、`session_before_compact` 锚点保护、预算/账本与门禁单测；未启用处确认双关 |
| R-MEM-08 | v1 禁止引入 Mem0/Zep/Letta/LangMem 等外部记忆依赖与向量库/图库；升级须方案立项与独立任务包，触发条件写进蓝图 §3.5 | 依赖面 = 攻击面 + 升级面；升级要有评测依据 | 检查 `package.json` 与 store 实现 |

### 17.1 R-MEM-07 实施细则：Pi 原生 Compaction 边界（M7-9 修订）

> 历史治理决策（ADR 0002 第 1 条与 ADR 0015，已按 commit `ef0de3d` 归档于 git 历史 `682eb7b:docs/adr/`）；全局预算、容错与可观测性约束见 [CODING-DISCIPLINE.md](../../CODING-DISCIPLINE.md) §6–§8。

1. **适用范围与默认关闭**：跨任务业务会话（`tasks/_sessions/<id>/conversation.jsonl` 的 `harness.turn` 摘要、facts 继承与跨轮注入）永久保持确定性代码，不调模型，沿用 `SESSION_MAX_TURNS` / `SESSION_MAX_CHARS`。Pi 原生 compaction 仅作用于任务内节点/交互 AgentSession transcript；未通过本节第 6 条门禁的 profile 一律保持 `compaction.enabled = false` 且在 `session_before_compact` 拦截手动 `/compact`（双关）。
2. **阈值与保留窗口常量化（R-TYP-04）**：每个启用 compaction 的 profile 必须按节点实际上下文预算显式配置触发阈值与保留窗口（如 `reserveTokens` / `keepRecentTokens`），集中定义在常量表或 profile 配置中，禁止直接沿用 SDK 默认值或散落裸字面量。
3. **关键上下文确定性保护与配对完整**：任务 brief 与已落盘进度/产物状态须由确定性代码在压缩边界重新挂载或锚定，不得依赖模型摘要“记住”它们。若当前用户输入或简短会话轮次落入 compaction 丢弃区，`session_before_compact` 必须以确定性逻辑保留它们（或阻止本轮上下文被静默丢弃）。禁止拆散或截断未完成的 `toolCall` / `toolResult` 配对（不得产生悬空调用或孤立工具结果）。
4. **唯一预算/账本边界与不足兜底（R-BUD-01..06 / R-ERR-03..04）**：阈值自动触发、overflow 触发、手动 `/compact` 触发所产生的每一次摘要模型请求及每一次 retry（含单次 compaction 触发多段/多次模型请求），都必须经过与普通模型请求相同的 provider-dispatch 请求预算包装器（`requests.jsonl` 预扣/结算 + `ledger.jsonl` 一尝试一账）；禁止绕过账本或在 `compaction_end` / `message_end` 事后补记。节点或全局剩余预算不足以准入摘要请求时，禁止发起摘要请求（零底层调用、零伪造 ledger 行）；已有有效已落盘产物时按预算降级阶梯收尾（`status: "degraded"` + `gaps[]`），否则显式报告缺口，禁止静默返回空结果。
5. **Trace 观测与隐私边界（R-OBS-04）**：compaction 生命周期（触发原因、取消/跳过、前后估算 token 等受控元数据）写入 `trace.jsonl`，禁止写入原始 prompt 正文、完整对话/工具 payload 或密钥；`trace.jsonl` 仅作观测，不参与费用汇总。
6. **启用测试门禁与旧代码清理边界**：任一 profile 启用原生 compaction 前，必须有离线自动化测试覆盖：长上下文阈值触发、overflow 触发、手动触发、多请求/摘要 retry 独立计量、预算不足零调用与降级收尾、任务 brief/已落盘进度/当前输入锚点不丢、`toolCall`/`toolResult` 配对完整、失败与断点续采可恢复。仅在原生 compaction 验收通过后，才移除不再使用的旧确定性压缩函数（`compactMessages`）及其专用常量/测试；仍被请求预算预扣与长期记忆召回/写入使用的 token 估算器（`estimateTokens` / `estimateMessageTokens`）必须保留。
