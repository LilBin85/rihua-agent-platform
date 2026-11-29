# ADR 0017：长期记忆写入闭环（写时合并 + 相关性门槛）

- 状态：已采纳（2026-11-29，M8-1/M8-2 实施）
- 决策者：人工门禁验收者；执行：编码 agent
- 相关：[ADR 0002](0002-memory-layer.md)（记忆层选型）、[ADR 0015](0015-r-mem-07-native-compaction-governance.md)（R-MEM-07）、`docs/rihua-agent-architecture.md` §8.3–§8.5、`docs/discipline/memory.md` §17
- 背景证据：2026-11-29 代码审查（`tasks/_probe/recall-probe.ts` 实测 + `tasks/_memory/rihua/entries.jsonl` 20 条）

## 背景

ADR 0002 定的「自写文件式两层记忆」选型不变，但实现只完成了形式，缺三个让机制生效的环节：

1. **写路径看不见已有记忆**：`MemoryWriter` 的 prompt 只有「命题 + 本次产物」，合并只按 `normalizeKey(key)` 精确相等失效旧条目；key 是模型自由生成，跨任务不可能稳定复现 → 20 条条目覆盖约 9 个主题，`validTo` 全为 `null`、`supersedes` 全为 `[]`，R-MEM-03 上线以来从未触发。
2. **召回无绝对门槛**：`recall` 只要词法分 > 0 就注入，且分数除以批内最大值 → 品类名（洗衣凝珠 → 洗衣/衣凝/凝珠）让所有同品类条目共享重叠，排序退化为「importance + 时间」；实测「洗衣凝珠的香味持久度和留香表现」Top1 是「安全优先需求排序」0.943。
3. **scope 用子串匹配**：`query.includes(category)` → 用户说「凝珠」时召回 0 条（20 条全是洗衣凝珠）。
4. **`priorFindings` 死字段**：全仓唯一消费者是评测脚本，R-MEM-05 的 id 校验保护的是没人读的数据。

## 选项

| 选项 | 做法 | 代价 | 结论 |
|---|---|---|---|
| A. 维持现状，只补测试 | 不动机制 | 记忆越写越重复，召回越用越噪声 | 不采用 |
| B. 引入 Mem0/Zep/向量库 | 语义合并 + 向量召回 | 破坏 R-MEM-08（零依赖、dry-run 零成本确定性）、需 embedder 与外部存储 | 不采用 |
| C. 写时合并 + 残差门槛 + 删除死字段 | 模型对同品类已有记忆做 add/update/delete 决策，代码校验后落库；召回剔除品类词后看残差词重合；删 `priorFindings` | 多一个 prompt 块（约 1.6k token，memory 节点 20k 预算内）；真实模型判断不稳时只会多一条拒收 audit | **采用** |

参考 TencentDB Agent Memory（[仓库](https://github.com/TencentCloud/TencentDB-Agent-Memory)、[技术内核](https://developer.cloud.tencent.com/article/2709192)）：其 L0 原始对话 → L1 原子记忆 → L2 场景块 → L3 画像的分层、**写时合并**、**按需检索 + 条数/字符/token 三重上限**、**白盒溯源**与本 ADR 同向；但 L3 画像、向量/RRF、团队 ACL、Wiki/CodeGraph 属本仓无触发路径的能力，不提前实现（R-SIM-04）。另注：腾讯该版本自述「记忆冲突无智能合并，仅依赖时间戳」，本仓的 add/update/delete 决策反而更进一步。

## 决定

1. **写入口（`memory/writer.ts` + `memory/store.ts`）**：
   - 先 `listConsolidationCandidates` 取同品类有效条目（importance + 新鲜度，≤8 条）；
   - 模型对每条候选输出 `op ∈ {add, update, delete}`：`update` 必须带 `memoryId` + 新证据 `sourcePath`，`delete` 必须带 `memoryId` + `reason`；
   - 代码校验（R-MEM-01 不放宽）：`memoryId` 必须在本轮候选集内且同品类、同批去重、PII/路径/来源照旧；
   - store 一次原子写完成「旧条目 `validTo=now` + `supersededBy` / 新条目 `supersedes`」；`delete` 不设 `supersededBy`，原由写 `audit.jsonl`（`op=delete` 的 `reason`，命中 PII 直接拒收）。
2. **候选 schema 保持扁平**（`op` 必填、其余字段可选，按 op 由代码校验必填）：`discriminatedUnion` 生成的 `anyOf` 会拖累 glm 的 JSON 稳定性（C 档已实测 JSON 失败是既有风险）。
3. **召回（`memory/recall.ts` + `memory/bm25.ts`）**：
   - 品类识别走 `clarify.ts` 的 `detectCategory`（含口语别名「凝珠」「柔顺剂」）；命题没提品类时用会话已定品类兜底；都没有则空；
   - 品类词从 query 与条目文本双向剔除后算 BM25；残差词零重合直接弃答（`MEMORY_RECALL_MIN_OVERLAP = 1`，取 2 会挡掉计划自己的示例）；
   - CJK 切词按「连续汉字 run」取二元组，不再跨标点粘字。
4. **删除 `priorFindings`**（`ResearchPlanSchema` / `PlanModelResearchSchema` / prompt 规则 / 校验 / 测试 / 评测列）：Zod 默认剥离未知字段，历史 `plan.json` 仍可解析。
5. **不引入**：向量库、embedder、L2 场景块、L3 画像、团队 ACL、记忆工具化。触发条件：同品类有效条目 > 30 或 `pnpm eval:memory` 显示召回仍噪声大时，另立 ADR。

## 后果

**正面**：

- 同主题重复不再累积（写时合并 + 幂等），R-MEM-03 的时态失效第一次真正生效；
- 召回从「同品类常量 6 条」变成「有残差词才注入」，无关查询不再烧 1200 token 并污染 Plan；
- 删掉一个无消费者的契约字段与一条 R-MEM-05 校验链（净减代码）；
- `pnpm eval:memory` 的召回条数改以 `audit.jsonl` 为准，不再依赖被删字段。

**负面 / 已知边界**：

- 品类级新命题（如「洗衣凝珠在年轻家庭市场的产品机会」）在做不到残差词重合时**不会**注入记忆——这是有意的保守：没有相关性信号时，宁可不注入也不锚定；同类追问（会话品类兜底）仍会按品类概览注入；
- 真实模型对 op 的判断质量未做人工评分（M3 报告同样未测），只能靠 `pnpm eval:memory` 的召回条数/写入分布与人工抽查；
- 存量 20 条重复条目不做批量迁移，由下一次同主题任务按 `update` 自然收口；
- 跨进程写 store 仍无锁（R-MEM-02 单写者口径不变）。

**后续动作**：M8-1/M8-2 代码与测试；M8-3 装配预算；M8-4 冷/热评测与文档收口（见 `docs/MEM-refactor-delivery.md`）。
