# 真实模型跑批后续修复交付记录（F1/F2/F3 + 评测链路重试 + 跑批纪律）

> 状态：**实现完成，dry-run 与真实复跑证据均已归档（2026-11-29 用户当轮授权真实复跑）**。
> 依据：[M7 真实模型跑批报告](M7-real-model-eval-report.md) §5 的 F1–F4 与 §6 的优先级建议。
> 口径：模型 `glm-5.3-flash`（未改）；数据为固定种子模拟数据；dry-run 结果不代表模型质量。

## 1. 交付包

| 包 | 内容 | 主要文件 |
|---|---|---|
| P1（F1+F2） | 维度取值域进语义层 + 提示词/工具面注入 + 编译期值域/越权校验 | `data/dw/semantic-model.yaml`、`src/mcp/dw/semantic/{schema,model,compile}.ts`、`src/mcp/dw/data-source.ts`、`src/mcp/dw/server.ts`、`src/pipelines/chatbi/{types,constants,query-tools}.ts`、`src/pipelines/chatbi/nodes/understand.ts` |
| P2（F3） | 结构化输出上限 4k→16k；JSON 双引号规则；按“截断/解析失败”给重试提示 | `src/core/harness/structured-turn.ts`、`src/tui.ts` |
| P3（F4/③） | 评测入口瞬态失败重试（只重试链路抖动，换 attempt 任务目录，账本合并） | `evals/runners/retry.ts`、`evals/runners/{harness,tier-a,tier-c}.ts`、`evals/compare.ts`、`evals/chatbi/run.ts`、`src/pipelines/chatbi/nodes/query.ts` |
| P4（纪律） | R-TST-08 A/C 跑批触发条件；纪律 v3.4 | `docs/discipline/evaluation.md`、`CODING-DISCIPLINE.md` |

设计口径见 [ADR 0016](adr/0016-dimension-value-domains.md)。

## 2. 已改（实现要点）

- **F1**：YAML 为 product/category/region/channel 声明 canonical `values`；理解提示词新增“维度取值域”块并明确“品类是 category 不是 product”；`search_metrics`/`describe_metric` 返回 `dimensionValues`。
- **F2**：`assertFilterValues` 治理优先——越权值即使填到别的维度也 `governance_scope`；错维值返回 `invalid_query` 并给出正确维度；未知值列出可用取值。角色 scope 值必须在维度取值域内（装配期校验）。
- **F1 的自纠错通道**：`query_metric` 的 `block.reason` 带 `invalid_query` 原文，模型可在 6 轮内改正维度重查；`governance_scope` 仍直接 DENIED。
- **F3**：依据真实 session 证据（5/6 次 `stopReason=length`、visible text=0），默认输出上限从 4096 提到 16384；系统提示禁止 JSON 字符串值内用英文双引号；重试提示区分“长度截断”和“JSON 解析失败”；最终失败 gap 在 length 时显式写“输出达到长度上限”。TUI 保持 4096 本地常量（避免交互会话每轮预留变大）。
- **F4/③**：`runEvalAttempts` 只重试瞬态文本/可重试状态；`evalTaskId(tier, attempt)` 用 `-rN` 新目录（终态任务不能原地重跑）；`readTierArtifact` 自动读最高 attempt 并合并所有 attempt 的账本；compare/chatbi 入口 `--real` 最多 2 次尝试，重试记录进报告；A 档与 chatbi 查询节点把 provider 错误原文写进 gap，让瞬态可判定。
- **附带修复**：dry-run ChatBI 关键词顺序把 `gmv` 放在 `units_sold` 之前（`卖了多少钱` 不再被 `卖了多少` 抢先匹配），修复 `eval:real-smoke --dry-run` 的 rc08 既有差异；不影响生产链路。
- **P4**：`docs/discipline/evaluation.md` 新增 R-TST-08；`CODING-DISCIPLINE.md` 状态行 v3.4、§9 指针 `R-TST-01..08`、变更记录追加（行数仍 400）。

## 3. 验证证据（本轮实测）

| 命令 | 结果 |
|---|---|
| `pnpm typecheck` | 通过（无输出） |
| `pnpm lint` | 通过（无输出） |
| `pnpm test` | **64 文件 / 535 tests 全绿**（原 517 + 新增 18） |
| `EVAL_RUN_ID=followup-dry-20261129 pnpm eval:chatbi --dry-run` | **50/50**（answer 31/31、clarify 9/9、deny 5/5、empty 5/5）；报告 `evals/results/dry-run/followup-dry-20261129/chatbi-dry-run.md` |
| `EVAL_RUN_ID=followup-compare-dry-20261129 pnpm eval:compare --dry-run` | A/C 均 `DONE`（A 3 洞察/100%/12-12；C 3 洞察/100%/12-12）；报告 `evals/results/dry-run/followup-compare-dry-20261129/` |
| `pnpm eval:real-smoke -- --dry-run` | **28/28**（runId `20261128163715-rymjz8`；修复前 rc08 为既有 1 处差异） |
| `(Get-Content CODING-DISCIPLINE.md).Count` | 400 |

新增测试：`tests/semantic-compiler.test.ts`（值域/越权/未知值/合法值）、`tests/dw-schema.test.ts`（取值域完整性 + YAML/维表漂移）、`tests/dw-mcp.test.ts`（工具面取值域 + 错维错误）、`tests/chatbi.test.ts`（注入渲染）、`tests/chatbi-query-pi.test.ts`（invalid_query 重试通道）、`tests/llm-node.test.ts`（16k + 两类重试提示）、`tests/eval-retry.test.ts`（6 例）、`tests/eval-tier-a.test.ts`（错误原文进 gap）。

## 4. 真实模型复跑（2026-11-29，用户当轮授权）

| 实验 | runId | 结果 | 账本成本 |
|---|---|---|---|
| ChatBI 50 题 | `followup-real-chatbi-20261129` | **50/50**（answer 31/31、clarify 9/9、deny 5/5、empty 5/5）；q09/q19/q28 为 answer 且 understanding filters 落 `category`；q43 `DENIED`；无重试 | 121 LLM + 63 tool，170,174 tokens，**¥0.1954** |
| A/C 对照 | `followup-real-compare-20261129` | A `DONE`：6 洞察/100%/12-12，3 LLM+2 tool，132.9s；C `DONE`：6 洞察/100%/12-12，9 LLM+5 tool，479.5s；无重试 | A ¥0.0368 + C ¥0.1074 = **¥0.1442** |
| canary chatbi | `20261128202848-hq1u42` | **3/3**（rc01/rc07/rc09 全 PASS） | 7 LLM，9,878 tokens，**¥0.0129** |
| 合计 | — | — | **≈¥0.3525** |

关键证据：

- `tasks/evals/real/followup-real-chatbi-20261129/chatbi/chatbi-eval-q09/understanding/understanding.json`：filters `region=华东 + category=洗衣凝珠`；q19/q28 分别为 `category=洗衣凝珠/洗衣液`；q43 为 `category=柔顺剂` → `DENIED`。
- C 档 analyst 单次 `stop=stop, output=7454, textlen=1416`；designer 单次 `stop=stop, output=12530, textlen=2627`——不再出现上一轮 `stop=length` + visible text=0。
- 三组真实跑批均无 `-r2` 重试目录、报告无“重试记录”，说明本轮没有触发瞬态重试；重试策略由单测覆盖。
- 报告：`evals/results/real/followup-real-chatbi-20261129/chatbi-real.md`、`evals/results/real/followup-real-compare-20261129/compare-real.md`、`tasks/evals/real-smoke/20261128202848-hq1u42/report.md`。

真实结论以 `evals/results/real/<runId>/` 与任务目录为准；本轮 C 档 6 洞察属于单次观测，模型方差仍存在，不用单次结果替代长期质量结论。

## 5. 发现未改

- **real-smoke 不加重试**：canary 的 fail-fast（一次错误即停、成本/护栏停止）是刻意设计；per-case 重试会与成本闸冲突，留待 canary 假阴性成为常态再单独立包。
- **`strong === cheap`**：`TIER_CONFIG` 两档同模型（M3 已签字），结构化节点第 3 次“换强档”实际是 no-op；改它需要模型档位决策，不在本包。
- **`SCOUT_MAX_OUTPUT_TOKENS = 4096`** 有同类 thinking 顶满风险（本轮 Scout 未触发）；留观察。
- **README 评测命令缺 `EVAL_RUN_ID`**（M7-8 起已强制）：白名单外，只报告不修。
- **product→category 层级不建模**：真实商品名过滤得到空/degraded 而非 DENIED（无泄数），见 ADR 0016 §后果。

## 6. 砍过什么

- **不做分字段输出**：真实 session 证据表明 5/6 次失败是 thinking 吃满 4096、可见文本为 0，不是 JSON 太长；拆字段不解决主因且把 C 档调用数再抬一档。若 16k+重试提示后仍 ≥2/3 失败，再单独立包拆 analyst 输出。
- **不做错维值自动重映射**：真实 50 题已 50/50（q09/q19/q28 落 category），没有残留证据；若后续回归再出现错维，再加确定性归一（带 gap 记录）。
- **不做 JSON 自动修复/清洗**：可能改坏内容，收益不确定。
- **不接 temperature、不关 thinking、不改 `TIER_CONFIG`**。
- **不把重试下沉到生产 `runResearch`/`runChatbi`**：任务目录/终态缓存/幂等键决定了整任务重试必须在评测入口换目录，生产编排不引入本策略。
- **不新增评测 CLI**：单跑 A 仍按 R-TST-08 直接调 `evals/runners/tier-a.ts` 的 `runTierA`，不另造入口。
