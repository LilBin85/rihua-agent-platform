# M7 真实模型跑批报告（2026-11-28）

> 状态：**已执行（2026-11-28，用户当轮明确授权「允许执行真实跑批」）**。本报告记录 M3/M4 遗留的「真实模型跑批」首次执行：A/C 两档对比、ChatBI 50 题、route/chatbi canary，含过程中修掉的两处评测侧缺陷、暴露的真实质量与治理问题，以及成本。
>
> 口径：模型 `glm-5.3-flash`（reasoning low，M3 定案）；数据全部为固定种子模拟数据；费用为本地账本求和，实际以平台账单为准。

## 1. 结论摘要

| 实验 | 结果 | 成本（账本） |
|---|---|---|
| A 档（单 agent，Pi AgentSession） | **DONE**：6 条洞察、引用覆盖率 100.0%、PRD checklist 12/12、无缺口 | ¥0.0539 |
| C 档（workflow + Scout，最终轮） | DONE 但 **0 洞察 / 0.0% / 11-12**（模型 JSON 连续 3 次不合法 + 断连 → 降级链） | ¥0.1756 |
| C 档（第 2 轮，同代码） | **DONE：6 条洞察、100.0%、11/12** | ¥0.1780 |
| ChatBI 50 题 | **46/50 = 92%**（answer 28/31、clarify 9/9、deny 4/5、empty 5/5） | ¥0.1612 |
| route canary（3 题） | **3/3** | ¥0.0017 |
| chatbi canary（3 题） | **2/3**（rc01 失败，见 F1） | ¥0.0200 |
| 合计 | — | **≈ ¥0.84** |

**三件真事实**：

1. **A 档真实可用**：迁移到 Pi AgentSession 后的真实分支跑出了 6 条带真实 sourceId 的洞察、100% 引用覆盖率、12/12 checklist，成本 ¥0.054，与历史 legacy 口径（¥0.057）同量级。
2. **C 档方差极大**：同一份代码 3 次真实跑批得到 0 / 6 / 0 条洞察。根因是 `glm-5.3-flash` 的 JSON 输出偶发不合法（`Expected ',' or '}'`）叠加 `UND_ERR_SOCKET` 断连，触发「连续 3 次 schema 失败 → 降级」链，随后 designer/critic 全部降级、wallclock 15min 触顶。
3. **ChatBI 的 4 个失败同源**：模型把**品类名填进了 `product` 维度**（`洗衣凝珠`/`洗衣液`/`柔顺剂`），而 `product` 维度的取值是具体商品名，过滤后 0 行 → 降级。其中 q43 期望 DENIED（柔顺剂越权），因绕过 `category` 维度连治理都没触发（见 F2）。

## 2. 方法与隔离

```text
EVAL_RUN_ID 隔离：tasks/evals/real/<runId>/ 与 evals/results/real/<runId>/
canary 走 tasks/evals/real-smoke/<runId>/（自带隔离）
模型：glm-5.3-flash（TIER_CONFIG 全档同款，reasoning low），.env 的 ZHIPU_API_KEY / ZHIPU_BASE_URL
真实模型调用只有显式 --real 才发生；dry-run 路径未受影响
```

命令：

```text
CONFIRM_REAL_MODEL_EVAL=yes REAL_MODEL_EVAL_RUN_ID=approved-canary \
  pnpm eval:real-smoke --real --confirm-real-api --suite chatbi|route
EVAL_RUN_ID=m7-real-compare-final pnpm eval:compare --real
EVAL_RUN_ID=m7-real-chatbi-final   pnpm eval:chatbi --real
```

## 3. 逐轮记录（含被作废的轮次）

| # | runId | 结果 | 作废/失败原因 |
|---|---|---|---|
| 1 | `20261128135724-x2m9lx`（canary chatbi） | 0/3 | `evals/real-smoke.ts` 的计量包装器丢了 `createHarnessRuntime` → chatbi query 报「provider 未提供 Query harness runtime」（**评测侧缺陷 D1**） |
| 2 | `m7-real-compare-1128` | A FAILED / C DONE 0 洞察 | A 第 2 次请求 `Connection error: other side closed (UND_ERR_SOCKET)`，当时无 Agent 重试（**缺陷 D2a**）；C 同样多次断连 + 预算耗尽 |
| 3 | `20261128140033-dh29ux`（canary chatbi，修 D1 后） | 2/3 | rc01 见 F1 |
| 4 | `20261128140416-dk4ddb`（canary route） | 3/3 | — |
| 5 | `m7-real-compare-1128b` | A FAILED / **C DONE 6 洞察 100%** | A 输出顶满 8192 → 实际 13723 > 预扣 13712（超 11 token）→ 触发 M7-1 node overrun 硬阻断（**缺陷 D2b**） |
| 6 | `m7-real-A-solo` | A DONE | 验证 D2b 修复（输出上限 16k） |
| 7 | `m7-real-compare-final` | **A DONE 6 洞察 100%** / C DONE 0 洞察 | C 的失败属模型侧（F3），非代码回归 |
| 8 | `m7-real-chatbi-final` | **46/50 = 92%** | 4 题失败同源 F1/F2 |

## 4. 本次修掉的两处评测侧缺陷

### D1：canary 计量包装器丢弃 harness runtime（`evals/real-smoke.ts`）

M7-2 起 ChatBI `query` 节点走 Pi AgentSession，必须由 provider 提供 `createHarnessRuntime`。`meterProvider` 只转发了 `chat()`，于是 `runChatbi` 直接失败并落 `result.json` 的 `provider 未提供 Query harness runtime`。dry-run 用的是未包装的确定性 provider，所以这条路径从 M7-2 起一直没被真实跑批覆盖过。

修法：转发 `createHarnessRuntime`；harness 路径的用量不经过 chat 计数器，改为从任务 `ledger.jsonl` 汇总（新增 `ledgerUsage()`），并按账本金额执行原有 `STOP_CNY = 1.5` 停止条件。

### D2：A 档真实分支的两个鲁棒性缺口（`evals/runners/tier-a.ts`）

- **D2a 无重试**：真实网络一次 `UND_ERR_SOCKET` 就让整档 FAILED。改为与 Scout 同口径的 **1 次 Agent 级重试**（provider 内建 retry 仍锁死 0）。
- **D2b 输出上限过小**：`requestedMaxOutputTokens = 8192` 装不下 `deliver_report` 的中文 PRD JSON，输出顶满时实际总量比预扣多 11 token，命中 M7-1「node overrun 即硬阻断后续调用」。改为 **16384**。

两处改动都只影响 `--real` 分支语义，`--dry-run` 与既有单测不变；`tests/eval-tier-a.test.ts` 4 例仍全绿。

## 5. 真实模型暴露的问题（未改代码，只记录）

### F1：维度取值域未暴露 → 模型把品类当产品（影响 4/50 + canary rc01）

`search_metrics` / `describe_metric` 只给指标名、表达式、维度**名**，不给维度**取值样例**。模型于是把 `洗衣凝珠`、`洗衣液`、`柔顺剂` 这些**品类**名填进 `product` 维度，SQL 过滤 0 行：

- q09「华东地区洗衣凝珠销量」→ `product = 洗衣凝珠` → 空 → degraded；
- q19「洗衣凝珠客单价」、q28「洗衣液评论数」同因；
- canary rc01 同因（`product = 洗衣凝珠`）。

若把品类落到 `category` 维度，这 4 题应为 answer/deny。

### F2：越权治理依赖 `category` 维度，可被维度选择绕过

q43「2025年柔顺剂销量是多少」期望 **DENIED**（柔顺剂不在 cn_analyst 的 `category ∈ {洗衣凝珠, 洗衣液}` 范围内）。模型改填 `product = 柔顺剂`，治理规则没有命中任何 scope 维度 → 查询放行 → 空结果 → `DONE/degraded`。

即：**治理只在模型自愿使用受限维度时生效**。当前后果是「空结果而非泄数」，但这是可绕过的护栏，应记为治理缺口（正确做法是编译期按语义层 canonical 取值校验，或在 prompt/tool 里暴露维度取值域并做值域校验）。

### F3：C 档对「JSON 不合法」过于脆弱

最终轮 C 的 analyst 连续 3 次 `schema` 校验失败（最后一次报 `Expected ',' or '}' after property value in JSON at position 74`），直接走降级：`insights.md` 退化为聚类摘要 → designer 降级 → critic rework → 预算/时间耗尽。同一代码在 `m7-real-compare-1128b` 却拿到 6 条 100% 洞察。

这不是「C 档不行」，而是**小模型长 JSON 输出的稳定性**问题；现策略（3 次失败即降级、不重试不同温度/不裁短输出）在真实模型下成本与收益不匹配。建议后续单独立包（例如失败重试时降低 `maxTokens` 或改用分字段输出）。

### F4：本机到 provider 的链路存在频繁 `UND_ERR_SOCKET`

一次 A 档直接失败、C 档多处降级、canary 一次停止，错误原文一致：`Connection error.: other side closed (UND_ERR_SOCKET)`。单次请求 3–19s 不等，判断为链路/中转的 keep-alive 重置，不是鉴权或配额问题（同轮其他请求均 200）。评测结论需按「含网络抖动」口径解读。

### F5：成本结构（与历史一致）

| 档 | 账本 tokens | ¥ | LLM | tool | wallclock |
|---|---|---|---|---|---|
| A（最终轮） | 38,639 | 0.0539 | 4 | 4 | 180s |
| C（最终轮） | 99,770 | 0.1756 | 18 | 5 | 1046s |
| ChatBI 50 题 | 132,903 | 0.1612 | 106 | 46 | — |

A : C ≈ 1 : 3.3（历史 legacy 口径 1 : 2.9），A 档单次成本仍是 C 的三分之一。

> **后续修复（2026-11-29）**：F1/F2（维度取值域 + 编译期值域/越权校验，见 [ADR 0016](adr/0016-dimension-value-domains.md)）、F3（结构化输出上限 16k + JSON 重试提示）、F4（评测入口瞬态重试）已由 [修复交付记录](real-model-followups-delivery.md) 处理并完成真实复跑（ChatBI 50/50、A/C 均 6 洞察/100%/12-12、canary 3/3，账本合计 ≈¥0.35）；本报告的数字与结论保持为 2026-11-28 的历史事实。

## 6. 未做与建议

- **不改业务代码**：F1/F2 属语义层与治理设计，F3 属 C 档容错策略，均需独立任务包（含判据与回归），不在本次「跑批」范围内。
- **不做 A/C 数字替换**：历史归档 `evals/results/compare-glm53-low.md` 保持不动；本次真实验证结果落 `evals/results/real/m7-real-compare-final/`。
- **不清空证据**：`tasks/evals/real/*` 与 `tasks/evals/real-smoke/*` 为运行产物（gitignore），保留供复核；`evals/results/real/**` 为受版本控制的报告。
- **建议后续包优先级**：① 维度取值域注入 + 值域校验（同时解 F1/F2，收益最大）；② C 档 JSON 失败重试策略；③ 评测入口统一带上 N 次重试的链路容错（避免真实跑批被单次断连作废）。

## 7. 与 M7 门禁的关系

M7 门禁报告（[docs/M7-gate-report.md](M7-gate-report.md)）§4.3 与 §6.2 原写「A 档真实跑批未执行」，以本报告为准：**已执行**，结论见 §1。M7 的门禁判据本身只要求 dry-run 隔离评测（当时验收人决定），本次真实跑批是门禁后的补充验证，不改变 M7 已签字状态。

## 8. 证据索引

- canary：`tasks/evals/real-smoke/{20261128135724-x2m9lx,20261128140033-dh29ux,20261128140416-dk4ddb}/report.md`
- A/C 对比：`evals/results/real/m7-real-compare-final/{compare-real.md,insights-side-by-side-real.md,golden-scoring-sheet-real.md}`（另有两轮作废记录 `m7-real-compare-1128`、`m7-real-compare-1128b`）
- ChatBI 50 题：`evals/results/real/m7-real-chatbi-final/chatbi-real.md`
- 单题证据：`tasks/evals/real/m7-real-chatbi-final/chatbi/chatbi-eval-{q09,q19,q28,q43}/{understanding,answer}/`
