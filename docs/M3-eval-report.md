# M3 评测报告：三档架构对比 + 记忆附页（应用一 rihua）

> 口径：架构 §10「评测方案（三档对比）」、纪律 R-TST-05（数字必须可指回 ledger 或复算脚本）、R-TST-06（固定命题/数据集/种子）。
> 数据文件：`evals/results/compare-glm53-low.md`（汇总）、`evals/results/ledger-glm53-low.txt`（逐行明细）、`evals/results/memory-cold-hot-real.md`（记忆附页）、`evals/results/golden-scoring-sheet-glm53-low.md`（人工评分表）。
> 复算入口：`pnpm eval:compare` / `pnpm eval:memory` / `pnpm eval:compare --score-only`（用已有产物重新打分，零成本）。

## 一、实验设置（R-TST-06 固定项）

| 项 | 取值 | 固化位置 |
|---|---|---|
| 命题 | 洗衣凝珠在年轻家庭市场的产品机会 | `evals/config.json` |
| 数据集 | `data/reviews.jsonl` 200 条手写模拟评论（`isSynthetic: true`，裁决 #16） | `data/dataset-manifest.json` |
| 随机种子 | 20261118 | `evals/config.json` |
| 模型档位 | 全部 glm-5.3（reasoning=low）；采集类节点为 cheap 档 | `src/pipelines/rihua/models.ts` `TIER_CONFIG` |
| 任务目录 | `tasks/evals/eval-{A,B,C}-20261118`（运行期产物，gitignore） | `evals/runners/harness.ts` |

三档定义（架构 §10）：

- **A 纯单 agent**：一个强模型 agent 自主完成采集到 PRD，只有 `list_reviews` 与 `deliver_report` 两个工具，无编排骨架（`evals/runners/tier-a.ts`）。
- **B 纯 workflow**：固定管线 plan→scout→analyst→designer→critic；采集由固定脚本顺序分页拉取，无 agent loop（`evals/runners/workflow-tiers.ts` `createScriptedScoutNode`）。
- **C 混合（本作品）**：同一 workflow 骨架 + Scout agent loop 采集（`runTierC`）。

## 二、主表（三档对比）

| 档 | 终态 | 洞察数 | 引用覆盖率 | PRD checklist | tokens | 成本 ¥ | LLM 调用 | tool 调用 | wallclock |
|---|---|---|---|---|---|---|---|---|---|
| A 单 agent | DONE | 6 | 100.0% | 12/12 | 17,382 | **0.2834** | 6 | 3 | 345s |
| B 纯 workflow | DONE | 6 | 100.0% | 12/12 | 95,525 | **2.3428** | 8 | 0 | 1099s |
| C 混合（本作品） | DONE | 6 | 100.0% | 12/12 | 96,475 | **1.9625** | 10 | 2 | 961s |

数字来源：每格均来自各档 `ledger.jsonl` 聚合（`evals/score.ts` `summarizeLedger`）或代码复算
（`coverageOfInsights` / `checkPrdSections` / `checkFeatureRules`），无手工填写（R-TST-05）。

### 主表给出的三个结论

1. **质量三档持平**：洞察数 6/6/6、引用覆盖率均 100%、PRD checklist 均 12/12。
   在「固定命题 + 小数据集 + 短链路」下，编排的价值**不体现在质量上限**，而体现在成本与可控性。
2. **成本 A 最低（¥0.28）、C 比 B 低 16%**：A 只有 6 次 LLM 调用且上下文短；
   B 与 C 的差距来自 Scout 采集方式——B 用脚本一次拉满（analyst 输入更大、单次 ¥0.46），
   C 用 agent loop 分轮采集（scout 三次合计仅 ¥0.019，但 analyst 仍是 ¥0.44）。
3. **耗时为三档里 C 居中（961s）**：A 最快（345s）因为调用次数最少；B 最慢（1099s）因为
   designer 触发了两轮返工（见下「返工与缓存」）。

> **必须声明的口径限制**：A 档单 agent 在本次命题下能一次成型，是因为数据集小、命题清晰。
> 一旦换成品类模糊或数据源多的命题，A 档缺少代码侧的数据缺口声明与引用覆盖率校验，
> 质量会从「持平」变为「不可控」——这正是 C 档的价值所在，但本次实验**没有量化这一面**，
> 对比结论仅在「本命题 + 本数据集」范围内成立。

## 三、返工与上下文缓存（实测发现）

### 返工轮次

| 档 | designer 调用次数 | critic 调用次数 | 是否触发返工 |
|---|---|---|---|
| A | —（无独立 designer） | — | 否 |
| B | 4 | 2 | 是（2 轮返工，最终 review 通过） |
| C | 2 | 3 | 是（1 轮返工） |

B 档 designer 4 次调用合计 ¥1.23，占 B 档总成本 53%；C 档两轮 designer 合计 ¥0.98，占 50%。
**返工是成本与耗时的第一大头**，优于任何 provider 层优化。

### 上下文缓存实测（新增 `cacheRead` 字段后可见）

| 调用 | cacheRead | 占该次总量 |
|---|---|---|
| B designer 第 2 次 | 1,280 | ~6% |
| B designer 第 3 次 | 2,176 | ~11% |
| B critic 第 2 次 | 640 | ~4% |
| C critic 第 2 次 | 640 | ~5% |
| C designer 返工 | 2,048 | ~8% |
| **所有首轮调用** | **0** | 0% |

结论：智谱隐式上下文缓存**只在返工轮命中**（重复发送相同 system prompt + skills 前缀），
首轮调用一律不命中——因为隐式缓存要求同一前缀被第二次请求。
独立探针实测（16k token 逐字相同前缀连发两次）命中率 99.6%（16,128/16,190），
而我们的节点前缀仅 1–3k，低于稳定命中所需的量级，故首轮命中率为 0。

**工程结论**：缓存对本链路是「返工轮的意外小收益」，不是可依赖的提速手段。
真要提速只能减少输出 tokens 与调用轮次（已在 M3 落地：analyst/designer 输出长度硬约束、
A 档工具结果增量+截断回传、三档并行）。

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
- 人工评分表：`evals/results/golden-scoring-sheet-glm53-low.md`（每档列出关键词粗配命中的洞察 id + 一行「人工评分：____」）
- **本轮只评一次，不复评**；改 golden 集须单独任务包（R-TST-04）

## 六、复算与重跑

| 目的 | 命令 | 成本 |
|---|---|---|
| 用已有产物重新打分（零成本） | `pnpm eval:compare --score-only` | ¥0 |
| 完整重跑三档 | `pnpm eval:compare` | 当前档位（flash）约 ¥0.5；glm-5.3 约 ¥4.6 |
| 重跑记忆冷/热 | `pnpm eval:memory` | flash 约 ¥0.4；glm-5.3 约 ¥2 |
| 零成本链路自检 | `pnpm eval:compare --dry-run` / `pnpm eval:memory --dry-run` | ¥0 |

## 七、数据局限（必须随报告一起读）

1. **数据集为 200 条手写模拟评论**（`data/dataset-manifest.json` `isSynthetic: true`），
   不是真实采集，不得描述为真实市场调研（裁决 #16 + R-DAT-02）。
2. 单命题、单种子、单次跑批，**没有多轮重复取均值**，因此成本/耗时的个位数百分比差异不可靠；
   可解读的只有量级差异（A 比 B/C 便宜一个数量级；designer 占 B/C 成本一半）。
3. 三档的「质量」维度目前只有代码可判定的覆盖率与 checklist；
   **洞察质量本身依赖人工 1–5 分**，未填完前本报告不构成质量结论。
4. 模型推理无固定随机种子（provider 不提供该参数），同题重跑的文本会有波动；
   `seed` 只固化评测 harness 侧的抽样与排序行为。
