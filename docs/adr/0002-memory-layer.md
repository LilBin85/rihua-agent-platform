# ADR 0002：记忆层采用自写分层记忆，而不是引入外部记忆框架

- 状态：已采纳（2026-11-18）
- 编号说明：0001 预留给 M2-9 的 blackboard 自写 ADR（见 `docs/M2-kickoff-prompt.md` 包 M2-9）；本 ADR 记录 M2.5 记忆层决策
- 决策者：人工门禁验收者；执行：编码 agent
- 相关文档：[platform-blueprint.md](../platform-blueprint.md) §3.5、[rihua-agent-architecture.md](../rihua-agent-architecture.md) §8.3–§8.5、[CODING-DISCIPLINE.md](../../CODING-DISCIPLINE.md) 第 17 章

## 背景

M1–M2 的 blackboard 只解决**单任务内**的产物落盘与续跑，跨任务没有记忆：同品类第二次调研仍从零推导，Scout 的 16 轮 loop 还会无上限累积工具结果。2026 年主流方案（Mem0、Zep/Graphiti、Letta/MemGPT、LangMem、Anthropic memory tool）已证明“分层 + 抽取 + 检索”有效，但它们的部署形态与本项目约束不同：

- 运行时：TS/Node 单进程，本地 Windows，CLI 驱动；`--dry-run` 必须不联网、零成本、可复现；
- 模型：智谱 GLM（OpenAI 兼容端点），没有 OpenAI embedding 默认依赖；
- 纪律：零新增运行时依赖优先（R-SIM-07），记忆必须可审计、可溯源、可时态失效（R-OBS-04、R-DAT-01）；
- 阶段：M2 在做，不能为记忆提前建 `core/` 或引入外部服务（R-LAY-07、R-SIM-04）。

## 选项

| 选项 | 优点 | 代价 | 结论 |
|---|---|---|---|
| A. Mem0 OSS（`mem0ai`） | 抽取/合并成熟；TS SDK 可用；论文有 LLM-as-Judge 提升 26%、p95 延迟 -91% 的数据 | 需 embedder（默认 OpenAI）与持久化向量库；记忆内容/来源审计不在本仓库；dry-run 与确定性单测复杂 | 不采用；列为生产首选备选 |
| B. Zep / Graphiti | 时序知识图谱，`valid_at/invalid_at` 语义最完整；LongMemEval 报告提升 | 自托管需 Python + Neo4j/FalkorDB；图查询对本项目过重 | 不采用；只借“时态失效” |
| C. Letta / MemGPT | OS 式分层上下文，agent 自编辑 memory blocks | 引入 agent runtime；记忆质量依赖模型判断，多花 tool 轮次 | 不采用；只借“分层” |
| D. 自写文件式分层记忆 | 零新增依赖；与 blackboard 同构；来源/时态/审计可控；可单测、可 dry-run | 抽取质量与召回调优需自己维护；v1 无向量召回 | **采用** |
| E. 不做记忆 | 零成本 | 跨任务重复劳动；无法讲“长期记忆”能力 | 不采用（用户明确要求加入） |

参考：[Mem0 论文](https://arxiv.org/abs/2504.19413)、[Zep 论文](https://arxiv.org/abs/2501.13956)、[MemGPT 论文](https://arxiv.org/abs/2310.08560)、[LongMemEval](https://arxiv.org/abs/2410.10813)、[Anthropic context engineering](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)、[Claude memory tool](https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool)、[Mem0 vs Zep vs Letta](https://coworker.ai/blog/mem0-vs-zep-vs-letta)。

## 决定

采用 **D：自写两层记忆**，模式来源明确标注：

1. **工作记忆**：`context-budget.ts` 做 token 估算、工具结果清理、节点输入截断；压缩是确定性代码，不额外调模型（Anthropic compaction/tool-result clearing 思路）；
2. **长期记忆**：`tasks/_memory/<pipeline>/entries.jsonl` 存 `episode/insight/failure`，LLM 只产出候选，代码做来源/ PII 校验、同 key 合并与时态失效（Mem0 抽取 + Zep 时效 + LangMem 分类）；
3. **检索**：v1 用 CJK 二元 BM25 + scope 过滤 + 时间衰减，topK=6、token 预算 1200，无词重叠弃答；不引向量库/图库；
4. **写入时机**：仅任务 `DONE` 后由编排层写，节点不得自写；失败不改变任务终态，但必须落 `memory/result.json` 与 audit；
5. **升级路径**：`recall@6 < 0.6` 或有效条目 >1000 时，另立任务包 + ADR 评估 embedding（智谱 embedding-3）/ FTS5 / 图存储；不提前加配置开关。

## 后果

**正面**：

- 零新增运行时依赖，`--dry-run` 仍零成本；记忆可像产物一样被逐行审计；
- 来源校验 + 时态失效 + 置信阈值把“记忆污染”限制在可控范围；冷/热对比可被 M3 评测附页量化；
- 与 blackboard、RAG 的边界清晰，M4 chatbi 需要时可按第二个用例把通用部分搬到 `core/`。

**负面**：

- v1 只有词法召回，同义改写/跨语言查询会漏；抽取质量取决于 `MemoryWriter` prompt，需要评测迭代；
- 有效条目超过约 1000 后需要升级检索；后台 consolidation / 遗忘机制未实现，旧条目会持续累积；
- 多进程并发写 store 不支持（与架构 §9.6 一致）。

**后续动作**：M2.5-1/2/3 落地代码与测试；M2.5-4 产出 `docs/M2.5-gate-report.md`；M3 报告加记忆冷/热附页（不改 golden 集）。

## 修订（M8-1 / 2026-11-29）

本 ADR 的「自写文件式两层记忆」选型不变；第 1 条（工作记忆）与第 3 条（检索）按 [ADR 0017](0017-memory-consolidation.md) 局部演进：

- 写入从「只 add」改为「先召回同品类已有记忆，再由模型对每条候选做 add/update/delete 决策，代码校验后落库」——原文的「同 key 合并」只在模型复现同一 key 时生效，跨任务实际从未触发；
- 检索增加「品类词剔除 + 残差词门槛」：原文「无词重叠弃答」在实现里被品类名本身污染，等于任何同品类查询都命中；
- 删除 `priorFindings`：全仓无下游消费者，R-MEM-05 的 id 校验保护的是一个没人读的字段。
