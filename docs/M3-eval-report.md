# M3 评测报告：A/C 两档架构对比 + 记忆附页（应用一 rihua）

> 口径：架构 §10「评测方案（三档对比）」、纪律 R-TST-05（数字必须可指回 ledger 或复算脚本）、R-TST-06（固定命题/数据集/种子）。
> **偏差登记**：架构 §10 原定 A/B/C 三档，B 档（纯 workflow 固定脚本采集）经验收人确认移除，此后不再运行。
> 理由见本文「为什么移除 B 档」一节，偏差按纪律 §13 R-EXC-02 登记于 `docs/exceptions.md`。
> 数据文件：`evals/results/compare-real.md`（汇总）、`evals/results/insights-side-by-side-real.md`（洞察并排对比）、`evals/results/memory-cold-hot-real.md`（记忆附页）。
> 历史数据：`evals/results/compare-glm53-low.md` + `ledger-glm53-low.txt`（含已移除的 B 档，仅作存档）。
> 复算入口：`pnpm eval:compare` / `pnpm eval:memory` / `pnpm eval:compare --score-only`（用已有产物重新打分，零成本）。

## 一、实验设置（R-TST-06 固定项）

| 项 | 取值 | 固化位置 |
|---|---|---|
| 命题 | 洗衣凝珠在年轻家庭市场的产品机会 | `evals/config.json` |
| 数据集 | `data/reviews.jsonl` 200 条手写模拟评论（`isSynthetic: true`，裁决 #16） | `data/dataset-manifest.json` |
| 随机种子 | 20261118 | `evals/config.json` |
| 模型档位 | 全部 glm-5.3（reasoning=low）；采集类节点为 cheap 档 | `src/pipelines/rihua/models.ts` `TIER_CONFIG` |
| 任务目录 | `tasks/evals/eval-{A,B,C}-20261118`（运行期产物，gitignore） | `evals/runners/harness.ts` |

两档定义（架构 §10 三档中的 A 与 C；B 档已移除）：

- **A 纯单 agent**：一个强模型 agent 自主完成采集到 PRD，只有 `list_reviews` 与 `deliver_report` 两个工具，无编排骨架（`evals/runners/tier-a.ts`）。
- **C 混合（本作品）**：固定管线 plan→scout→analyst→designer→critic，其中采集环节为 Scout agent loop（`evals/runners/tier-c.ts`）。

### 为什么移除 B 档（纯 workflow 固定脚本采集）

B 档的设计目的是回答「不用 agent loop、纯脚本采集是否更好」。两轮实测下来结论已经明确，继续保留不再产生新信息：

1. **它没有独立价值**：B 档与 C 档只差采集节点（脚本 vs agent loop），其余四个节点代码完全相同。
   结论在第一次跑批就已得出——C 档的 Scout 三次调用合计 ¥0.019，比脚本采集只是多花约 2 分钱，
   但换来了「数据不足时自我判断停止」和「边际收益闸」两个能力。
2. **它拖慢主链**：B 档在 glm-5.3 口径下 wallclock 1099s、成本 ¥2.34，是三档里最慢最贵的，
   每次跑批都要为它付 40% 的时间与成本。
3. **它引入了不稳定因素**：在 flash 口径下 B 档两次触发全局 wallclock 超限降级，导致产物不完整，
   需要人工判别是否可信。

保留历史数据的价值：`evals/results/compare-glm53-low.md` 与 `ledger-glm53-low.txt` 完整保存了
B 档的原始数字，报告与答辩都可以引用「曾经跑过三档、B 档的结论是什么、为什么砍掉」。

## 二、主表（A/C 两档对比）

**当前口径**（全 glm-5.3-flash，成本 ¥0.2 量级，用于日常验证与人工评分）：

| 档 | 终态 | 洞察数 | 引用覆盖率 | PRD checklist | tokens | 成本 ¥ | LLM 调用 | tool 调用 | wallclock |
|---|---|---|---|---|---|---|---|---|---|
| A 单 agent | DONE | 6 | 100.0% | 12/12 | 35,963 | **0.0570** | 3 | 3 | 225s |
| C 混合（本作品） | DONE | 6 | 100.0% | 12/12 | 80,158 | **0.1668** | 9 | 2 | 973s |

> A 档本次多花了一轮：第 2 轮 `deliver_report` 未通过 Zod 校验（prd 字段缺失），
> harness 把校验错误回填给模型，第 3 轮才交付成功。该失败记录保留在
> `tasks/evals/eval-A-<seed>/analysis/insights.md` 的「缺口清单」段（已删除运行期目录，结论以本表为准）。
> 这说明单 agent 档的**交付失败率高于编排档**——但样本仅 1 次，不作统计结论。

**历史口径**（glm-5.3 reasoning=low，三档原始数据，B 档已移除但数字存档）：

| 档 | 洞察数 | 引用覆盖率 | checklist | tokens | 成本 ¥ | LLM 调用 | wallclock |
|---|---|---|---|---|---|---|---|
| A 单 agent | 6 | 100.0% | 12/12 | 17,382 | 0.2834 | 6 | 345s |
| ~~B 纯 workflow~~ | 6 | 100.0% | 12/12 | 95,525 | 2.3428 | 8 | 1099s |
| C 混合（本作品） | 6 | 100.0% | 12/12 | 96,475 | 1.9625 | 10 | 961s |

数字来源：每格均来自各档 `ledger.jsonl` 聚合（`evals/score.ts` `summarizeLedger`）或代码复算
（`coverageOfInsights` / `checkPrdSections` / `checkFeatureRules`），无手工填写（R-TST-05）。

### 主表给出的三个结论

1. **代码可判定的质量维度两档持平**：洞察数 6/6、引用覆盖率均 100%、PRD checklist 均 12/12。
   在「固定命题 + 小数据集 + 短链路」下，编排的价值**不体现在这些指标上**，而体现在可控性与可审计。
2. **成本 A 约为 C 的 1/2.9**（flash：¥0.057 vs ¥0.167；glm-5.3 口径：¥0.283 vs ¥1.963，约 1/6.9）。
   A 只有 3 次 LLM 调用、上下文短；C 有 9 次（含 Scout 三轮采集与返工）。
3. **耗时 C 是 A 的约 4.3 倍**（973s vs 225s），差值主要来自 C 的节点串行与返工轮。

> **必须声明的口径限制**：A 档在本次命题下能一次成型，是因为数据集小、命题清晰。
> 一旦换成品类模糊或数据源多的命题，A 档缺少代码侧的数据缺口声明与引用覆盖率校验，
> 质量会从「持平」变为「不可控」——这正是 C 档的价值所在，但本次实验**没有量化这一面**，
> 对比结论仅在「本命题 + 本数据集」范围内成立。

### 洞察质量人工评分（1–5 分，一轮）

| 档 | 覆盖 golden 要点（20 条中） | 质量分 | 判定理由 |
|---|---|---|---|
| A | **11** | **5** | 覆盖面最广：命中 G-01 冷水溶解、G-02 胶残留、G-03 克重/负荷、G-04 单次成本、G-05 香型两极、G-06 深色白斑、G-07 儿童安全、G-08 取用黏连、G-13 囤货受潮、G-14 漏液破损、G-17 用量认知；每条都带真实 sourceId 引用，且有具体细节（白点污染洗衣机内筒、四腔珠溶解更慢、单价比洗衣液贵约三成） |
| C | **6** | **4** | 归因质量最好：明确判定「一颗洗不了几件」是期望错配而非质量缺陷，给出 P0/P1/P2 排序，并区分「安全假设」与「已证实事实」；但覆盖面窄，未涉及深色残留、除菌诉求、手洗场景、渠道差异、囤货、低泡易漂、品牌迁移、热水偏好、快送适配 |

**这个反直觉结果的架构解释**（重要发现）：A 档直接读**原始评论文本**（3 轮共 3 次 `list_reviews` 拿到全量 120 条），
C 档的 Analyst 只读**代码聚类摘要**（5 个聚类 × 关键词 + 代表样本）。
聚类压缩换来上下文与成本可控（C 的 analyst 单次约 ¥0.03–0.05），代价是**信息损失**：
个别但真实的痛点（低频高严重度类）在聚类阶段就被丢弃，没进模型视野。

**这意味着一个明确的改进方向**（尚未实施，记为 M4 待办）：
Analyst 的聚类摘要不应只按 size 取 top N，应增加「低频高严重度」通道
（安全类、深色残留、儿童误食等），在同等上下文预算下提高覆盖面。
实施后需重跑 C 档验证覆盖面能否追到 10 条以上。

## 三、返工与上下文缓存（实测发现）

### 返工轮次（glm-5.3 口径，含已移除的 B 档存档）

| 档 | designer 调用次数 | critic 调用次数 | 是否触发返工 |
|---|---|---|---|
| A | —（无独立 designer） | — | 否 |
| ~~B~~ | 4 | 2 | 是（2 轮返工，最终 review 通过） |
| C | 2 | 3 | 是（1 轮返工） |

C 档两轮 designer 合计 ¥0.98，占该轮总成本 50%；（存档）B 档 designer 4 次合计 ¥1.23，占 53%。
**返工是成本与耗时的第一大头**，优于任何 provider 层优化。

### 上下文缓存实测（新增 `cacheRead` 字段后可见）

| 调用 | cacheRead | 占该次总量 |
|---|---|---|
| （存档）B designer 第 2 次 | 1,280 | ~6% |
| （存档）B designer 第 3 次 | 2,176 | ~11% |
| （存档）B critic 第 2 次 | 640 | ~4% |
| C critic 第 2 次 | 640 | ~5% |
| C designer 返工 | 2,048 | ~8% |
| **所有首轮调用** | **0** | 0% |

结论：智谱隐式上下文缓存**只在返工轮命中**（重复发送相同 system prompt + skills 前缀），
首轮调用一律不命中——因为隐式缓存要求同一前缀被第二次请求。
独立探针实测（16k token 逐字相同前缀连发两次）命中率 99.6%（16,128/16,190），
而我们的节点前缀仅 1–3k，低于稳定命中所需的量级，故首轮命中率为 0。

**工程结论**：缓存对本链路是「返工轮的意外小收益」，不是可依赖的提速手段。
真要提速只能减少输出 tokens 与调用轮次（已在 M3 落地：analyst/designer 输出长度硬约束、
A 档工具结果增量+截断回传、A/C 两档并行）。

## 四、记忆专项附页（冷/热对比，不改 golden 集）

协议（架构 §10）：同品类两个 held-out 命题，冷启动（空 store）与预热（store 已含冷启动 DONE 写入的记忆）各跑一次；固定数据集与模型。

| 轮 | 命题 | 终态 | priorFindings（召回命中） | tokens | 成本 ¥ | LLM 调用 |
|---|---|---|---|---|---|---|
| 冷启动 | 洗衣凝珠旅行便携装的使用场景与产品机会 | DONE | 0 | 98,439 | 0.2069 | 12 |
| 预热 | 洗衣凝珠母婴细分市场的产品机会 | DONE | 1 | 111,490 | 0.2412 | 10 |

- 记忆审计 `audit.jsonl` 5 行（2 次 recall + write/reject 记录），路径 `tasks/_memory/rihua-eval-mem-<seed>-<stamp>/audit.jsonl`
- **召回生效**：预热跑 Plan 输出的 `priorFindings` 有 1 条通过代码校验并回填（R-MEM-05）
- **本次两轮模型档位不同**（记忆专项在档位临时全 flash 期间跑的）：token 差主要来自输出长度波动，
  不能解读为「记忆让任务变便宜/变贵」。此项作为链路生效证据，不作成本结论
- 洞察质量人工评分与记忆污染数：留空待人工填写（`evals/results/memory-cold-hot-real.md`）

## 五、golden 打分（人工一轮）

- 20 条 golden 洞察：`evals/golden/golden-insights.json`（由作者按数据集真实痛点分布撰写，v1 冻结）
- 12 项 PRD checklist：`evals/golden/prd-checklist.json`（前 8 项判 prd.md 章节结构，后 4 项判 features.json 规则，全部代码判定）
- 人工评分入口：`evals/results/insights-side-by-side-real.md`（A/C 两档洞察原文并排 + 20 条参考要点 + 3 行评分栏）
- 评分结论已回填至本文「洞察质量人工评分」表；历史口径评分表 `golden-scoring-sheet-glm53-low.md` 仅作存档
- **本轮只评一次，不复评**；改 golden 集须单独任务包（R-TST-04）

## 六、复算与重跑

| 目的 | 命令 | 成本 |
|---|---|---|
| 用已有产物重新打分（零成本） | `pnpm eval:compare --score-only` | ¥0 |
| 完整重跑 A/C 两档 | `pnpm eval:compare` | 当前档位（flash）约 ¥0.2；glm-5.3 约 ¥2.3 |
| 重跑记忆冷/热 | `pnpm eval:memory` | flash 约 ¥0.4；glm-5.3 约 ¥2 |
| 零成本链路自检 | `pnpm eval:compare --dry-run` / `pnpm eval:memory --dry-run` | ¥0 |

## 七、数据局限（必须随报告一起读）

1. **数据集为 200 条手写模拟评论**（`data/dataset-manifest.json` `isSynthetic: true`），
   不是真实采集，不得描述为真实市场调研（裁决 #16 + R-DAT-02）。
2. 单命题、单种子、单次跑批，**没有多轮重复取均值**，因此成本/耗时的个位数百分比差异不可靠；
   可解读的只有量级差异（A 比 C 便宜约 4.6 倍；designer 与返工占 C 成本一半）。
3. 「质量」维度分两层：代码可判定的覆盖率与 checklist（两档持平）+ 人工 1–5 分
   （A 5 分 / C 4 分，差异来自覆盖面）。人工分只评一轮、单人对单次产出，**不是统计结论**。
4. 模型推理无固定随机种子（provider 不提供该参数），同题重跑的文本会有波动；
   `seed` 只固化评测 harness 侧的抽样与排序行为。
5. **B 档（纯 workflow）已移除**，架构 §10 的三档对比在 M3 之后为 A/C 两档；
   B 档原始数据存档于 `compare-glm53-low.md`，移除理由见本文第一节。
