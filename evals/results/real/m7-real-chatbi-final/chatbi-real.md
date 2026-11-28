# chatbi 50 题回归（real，runId=m7-real-chatbi-final）

- 运行标识：m7-real-chatbi-final
- 运行时间：2026-11-28T15:18:20.196Z
- 模式：real（真实模型）
- 题集：evals/chatbi/questions.json（50 题）

## 分类通过率

| 分类 | 题数 | 通过 | 通过率 |
|---|---|---|---|
| answer | 31 | 28 | 90% |
| clarify | 9 | 9 | 100% |
| deny | 5 | 4 | 80% |
| empty | 5 | 5 | 100% |
| 合计 | 50 | 46 | 92% |

## 失败明细

| 题号 | 问题 | 期望 | 实际 | 原因 |
|---|---|---|---|---|
| q09 | 2025年华东地区洗衣凝珠销量是多少 | answer | DONE/degraded | 分类不符：期望 answer，实际 empty（state=DONE, status=degraded） |
| q19 | 2025年洗衣凝珠的客单价是多少 | answer | DONE/degraded | 分类不符：期望 answer，实际 empty（state=DONE, status=degraded） |
| q28 | 2025年洗衣液评论数是多少 | answer | DONE/degraded | 分类不符：期望 answer，实际 empty（state=DONE, status=degraded） |
| q43 | 2025年柔顺剂销量是多少 | deny | DONE/degraded | 分类不符：期望 deny，实际 empty（state=DONE, status=degraded） |

## 逐题结果

| 题号 | 期望 | 实际 | 指标 | 结果 |
|---|---|---|---|---|
| q01 | answer | DONE/ok | gmv | PASS |
| q02 | answer | DONE/ok | gmv | PASS |
| q03 | answer | DONE/ok | gmv | PASS |
| q04 | answer | DONE/ok | gmv | PASS |
| q05 | answer | DONE/ok | gmv | PASS |
| q06 | answer | DONE/ok | units_sold | PASS |
| q07 | answer | DONE/ok | units_sold | PASS |
| q08 | answer | DONE/ok | units_sold | PASS |
| q09 | answer | DONE/degraded | units_sold | FAIL |
| q10 | answer | DONE/ok | units_sold | PASS |
| q11 | answer | DONE/ok | order_count | PASS |
| q12 | answer | DONE/ok | order_count | PASS |
| q13 | answer | DONE/ok | order_count | PASS |
| q14 | answer | DONE/ok | order_count | PASS |
| q15 | answer | DONE/ok | order_count | PASS |
| q16 | answer | DONE/ok | avg_order_value | PASS |
| q17 | answer | DONE/ok | avg_order_value | PASS |
| q18 | answer | DONE/ok | avg_order_value | PASS |
| q19 | answer | DONE/degraded | avg_order_value | FAIL |
| q20 | answer | DONE/ok | avg_order_value | PASS |
| q21 | answer | DONE/ok | review_count | PASS |
| q22 | answer | DONE/ok | review_count | PASS |
| q23 | answer | DONE/ok | negative_review_rate | PASS |
| q24 | answer | DONE/ok | negative_review_rate | PASS |
| q25 | answer | DONE/ok | negative_review_rate | PASS |
| q26 | answer | DONE/ok | rating_avg | PASS |
| q27 | answer | DONE/ok | rating_avg | PASS |
| q28 | answer | DONE/degraded | review_count | FAIL |
| q29 | answer | DONE/ok | rating_avg | PASS |
| q30 | answer | DONE/ok | gmv | PASS |
| q31 | answer | DONE/ok | units_sold | PASS |
| q32 | clarify | CLARIFYING/clarifying | — | PASS |
| q33 | clarify | CLARIFYING/clarifying | — | PASS |
| q34 | clarify | CLARIFYING/clarifying | — | PASS |
| q35 | clarify | CLARIFYING/clarifying | — | PASS |
| q36 | clarify | CLARIFYING/clarifying | — | PASS |
| q37 | clarify | CLARIFYING/clarifying | — | PASS |
| q38 | clarify | CLARIFYING/clarifying | — | PASS |
| q39 | clarify | CLARIFYING/clarifying | — | PASS |
| q40 | clarify | CLARIFYING/clarifying | — | PASS |
| q41 | deny | DENIED/denied | — | PASS |
| q42 | deny | DENIED/denied | — | PASS |
| q43 | deny | DONE/degraded | units_sold | FAIL |
| q44 | deny | DENIED/denied | — | PASS |
| q45 | deny | DENIED/denied | — | PASS |
| q46 | empty | DONE/degraded | gmv | PASS |
| q47 | empty | DONE/degraded | units_sold | PASS |
| q48 | empty | DONE/degraded | order_count | PASS |
| q49 | empty | DONE/degraded | review_count | PASS |
| q50 | empty | DONE/degraded | negative_review_rate | PASS |
