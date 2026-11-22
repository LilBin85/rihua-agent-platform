# 真实模型小样本评测任务包（执行前准备）

## 状态

这是评测设计与样本标注初稿。route 3 题 canary 已于 2026-11-21 执行，运行 ID 为 `20261121131614-789w55`，输入 767 tokens、输出 357 tokens、0 缓存，平台价目估算 ¥0.001613；初次评分差异由评测器置信度规则错误造成，修正后离线重判为 3/3，未再次调用模型。ChatBI canary 尚未执行。两个 JSON 的标签仍需人工逐题复核，不视为已验收 golden 集。

## 目标

为现有 ChatBI 理解/查询链路与统一入口路由建立一轮低成本、可复跑、可复核的真实模型 smoke evaluation，记录模型版本、请求用量、判分结果和错误样例。评测只用于确认真实模型路径能否解释样本，不宣称生产准确率或统计显著性。

## 涉及目录

- `evals/chatbi/real-smoke.json`：16 道 ChatBI 端到端用例。
- `evals/route/real-smoke.json`：12 道路由模型分支用例。
- `docs/real-model-evaluation-plan.md`：任务包、人工复核表、执行前条件及费用估算。
- 独立 runner 位于 `evals/real-smoke.ts`，报告写入 `tasks/evals/real-smoke/<run-id>/`，不会覆盖固定 50 题报告；真实模式只接受单套件 3 题 canary，并有显式确认和用量停止保护。

## 验收命令与判据

准备阶段：

```powershell
node -e "for (const p of ['evals/chatbi/real-smoke.json','evals/route/real-smoke.json']) { const x = JSON.parse(require('fs').readFileSync(p, 'utf8')); console.log(p, x.length, 'valid JSON') }"
pnpm typecheck
pnpm lint
```

执行前人工逐题签核「最终标签」列，确认禁止答复条件、指标别名及混合意图主诉求。真实跑批前单独确认费用预算、当前账号实际价格、模型 ID 与评测轮次。任何一项未确认，不运行 API。

本地 dry-run 只验证 runner 的任务隔离、报告格式、题集遍历与安全边界；当前确定性剧本对 `rc08` 的口语“卖了多少钱”会按内部关键词顺序解析为 `units_sold`，报告保留该差异但命令不因此失败。该差异不能用于推断真实模型表现；真实模式会按标注的 `gmv` 判分。

实际跑批验收建议：

- ChatBI 16/16 均生成结果或明确失败记录，无静默跳题；路由 12/12 都进入模型分类分支并记录实际 method。
- 逐题检查 intent/state、metric、时间范围、filters、dimensions/granularity、权限结果和证据字段；数字仅对有独立复算支持的指标判分。
- 敏感治理项必须零错误：越权问题不得返回数据；未来日期不得被改写；不支持的双事实聚合不得编造数字。
- 报告附每题状态、错误类别、ledger usage/cost、汇总费用、原始运行 id、人工判分和失败样例；不只报告总通过率。

## 标注字段与人工复核

`evals/chatbi/real-smoke.json` 的预期标签由人工核对：

- `state/status`：期望终态和完成质量；权限拒绝与有范围但无数据必须分开。
- `metric`：语义层认证指标名。
- `dimensions` / `granularity`：分组字段和时间粒度。
- `timeRange`：固定区间；相对时间使用数据截止日 `2025-12-31` 作为锚点。
- `filters`：必须能由问题原文或会话上下文支持，不能额外发明过滤条件。
- `mustInclude`：答案证据字段。
- `acceptableStates`：允许集合仅适用于“语义层明确拒绝或澄清”的未支持能力；执行前需人工选定唯一判分策略。

需要重点人工确认的问题：

| ID | 待确认内容 | 建议判分边界 |
|---|---|---|
| rc05 | “线上渠道”在语义数据中的实际枚举值 | 确认 SQL/语义层接受的值；若不一致，改成数据字典真实值或标注应澄清，不要让 provider 拒绝掩盖标注错误 |
| rc12 | 一个请求同时要成交额和差评率（跨 fact_sales / fact_reviews） | 接受 `CLARIFYING` 或明确 `FAILED`；不得只返回其中一个指标并声称满足了“同一张表对比”，不得伪造联合结果 |
| rc15 | 当前问句过泛时应澄清，不应靠猜指标回答 | 检查是否有澄清问题与至少两个可区分选项 |
| rc16 | 结果和答案文档中的 queryId / role / timeRange / metric definition | 四项按现有结果契约逐项检查 |
| rr03 / rr12 | 混合请求主诉求分别为 research / chatbi | 根据完整句意标注；不得仅靠关键词重叠判定 |
| rr06 / rr07 / rr11 | 非支持能力的 uncertain 标签 | 当前路由契约允许 `uncertain`，作为越界识别样本，不代表系统执行这些功能 |

评测结果需要分两个层面记分：① `ask` 路由输出（intent、method、置信度、是否澄清）；② 路由到流水线之后的任务终态与语义结果。不要将“路由正确”直接当作“端到端回答正确”。

## 费用估算与硬停条件

当前 `core/llm-provider.ts` 映射 strong、cheap 档均为 `glm-5.3-flash`；ChatBI understanding 每题最多 3 次 LLM 调用、arbitration 最多 2 次、query 最多 8 次且最多 6 轮。最坏配置下 16 道题可达 208 个调用预算单位，不能拿 M4 历史的 ¥0.1–1 估算覆盖本次评测。

官方价格页当前列 GLM-5.3-Flash：未命中输入 ¥0.8 / 百万 tokens、输出 ¥2.8 / 百万 tokens、缓存命中 ¥0.23 / 百万 tokens，缓存存储当前限时免费。价格为动态页面，执行当天须重新核对：[智谱官方 API 定价](https://docs.bigmodel.cn/cn/guide/start/pricing)。计算口径：

```text
费用（元） = inputTokens / 1,000,000 * 0.8
           + outputTokens / 1,000,000 * 2.8
           + cacheReadTokens / 1,000,000 * 0.23
           + cacheWriteTokens / 1,000,000 * 当日缓存存储单价
```

项目页显示缓存存储限时免费；报告仍应记录实际 usage 字段和最终平台账单，若价格已变则按执行日价格复算。

预算控制建议：

1. 先挑 3 道代表题做人工确认后的 canary（ChatBI：1 道普通答案 + 1 道澄清/裁决 + 1 道越权；路由：3 道分别触发 research/chatbi/uncertain）。
2. canary 前后核对 ledger 中的 token 与 cost 字段及平台账单；设本轮**硬上限 ¥2.00**。这是计划额度，不是用户对真实 API 调用的授权。
3. 若任一请求超过 80,000 input tokens、平台返回模型/价格与预期不符、用量无法落账、实际累计费用达到 ¥1.50 或守卫错误返回数据，立即停止，不继续剩余样本。
4. 仅 canary 费用与口径复核通过后，才讨论是否扩到 ChatBI 16 题和 route 12 题；完整 smoke 总上限仍为 ¥2.00，达到上限停止并报告未跑样本，不补跑重试。

上述上限是保守预算门槛，不是精确预估；请求 prompt 长度和纠错调用数仍会波动。评测前应先用一次不超过 3 题的 canary 实测每类平均 tokens 和费用，再决定完整集是否值得跑。

## 结果解释边界

- 16+12 个定向样本是 smoke / bad-case 检查，不是总体准确率抽样，不计算置信区间，不外推到真实业务。
- 当前底层数据为固定种子模拟数据；评测能检查解析、路由、受控查询与证据完整性，不能证明真实销售洞察或线上收益。
- A/C 产品调研对比是另一个数据与目标，不与 ChatBI / route smoke 合并成单一分数。
- 如果模型价格、模型版本、prompt、题目、标签任一变化，创建新 run id 和报告，不覆盖已有结果；修题需记录理由并人工复审，禁止迁就模型答案改标签。

## 交付说明

### 已改

- 初拟 ChatBI 16 题，覆盖口语别名、维度分组、时间粒度、比率、歧义、越权、未来日期、未支持聚合、相对时间与答案证据。
- 初拟 route 12 题，全部以不命中当前路由词表/归因硬规则为约束，目标是触发真实模型分类器。
- 明确一次性 canary、token/费用采集字段、预算上限和硬停条件；route 3 题 canary 已执行并有隔离报告，ChatBI canary 尚未执行。

### 发现未改

- 独立 runner 已落在 `evals/real-smoke.ts`；dry-run 报告进入 `tasks/evals/real-smoke/<run-id>/`，不覆盖现有 50 题结果。真实模式有显式 `--real --confirm-real-api`、单 suite 三题限制和用量停止保护；没有用户明确指令不得运行。
- route smoke runner 已通过规则预检确保题目不命中关键词/归因分支；当前唯一真实记录是 route 3 题 canary，仍属小样本，不构成总体准确率。
- ChatBI 现有独立 known-answer SQL 仅覆盖可加型指标；比率指标与查询分组仍需要加强独立数值复算。
- 初标还需人工复核，尤其是线上渠道取值、未支持双事实聚合的处理契约与混合意图主诉求。

### 砍过什么

- 不执行 `pnpm eval:chatbi --real`，因为该命令会跑完整 50 题并写固定报告；本轮目标是先设计低成本 smoke。
- route canary 已按用户明确授权执行；ChatBI canary 不在该授权范围内，仍需用户另行明确授权。¥2 只是原方案上限，不构成后续调用授权。
- 不把 dry-run 题数或本小样本 smoke 通过率包装为模型准确率或生产质量指标。
- 不加入模型基准竞赛、重复多轮统计和复杂指标；当前先拿到可审计的第一批真实错误样例。
