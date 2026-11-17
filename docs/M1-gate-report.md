# M1 阶段门禁验收报告

> 口径：`CODING-DISCIPLINE.md` 第 12 章 M1 清单（8 条）。本报告只列**可复核证据**，不写结论性形容词。
> 验收方式：任一条可按下述命令复跑。

## 一、逐条证据

| # | 标准 | 证据（命令 → 关键输出） | 结论 |
|---|---|---|---|
| 1 | Node ≥ 22.19、`engines` 声明、单一 lockfile | `node -v` → `v24.13.0`；`package.json` → `{"node":">=22.19.0"}`；仓库仅 `pnpm-lock.yaml`（已 `git ls-files` 确认入库） | ✅ |
| 2 | 命题 → `plan.json` → COLLECTING → `raw/reviews.jsonl` 落库 | `pnpm dev --dry-run --topic "…"` → `state=COLLECTING`；目录含 `plan.json` / `state.json` / `raw/reviews.jsonl` / `ledger.jsonl` / `events.jsonl`。真实运行另产出 120 条评论 | ✅ |
| 3 | 断点续跑：已完成节点不重跑，Scout 从已保存 batch 续采 | ① 重入 → `ledger` 行数不变、新增 `node.reused` ×2；② 预置 `raw/reviews.jsonl` 20 条 + 删除 `scout` checkpoint → 重跑后仍为 20 条（续采失效会退化为 5 条） | ✅ |
| 4 | ledger 已工作：调用数与行数一致 | dry-run：5 行 = 3 llm + 2 tool；真实运行：5 行 = 3 llm + 2 tool（每次调用恰好一行，`status` 全 `ok`） | ✅ |
| 5 | 幂等键 `task_id+node+round` 生效 | 同一任务重跑：`ledger` 5 → 5（零新增），`events` +2 条 `node.reused`，`reason` 写明复用的产出路径 | ✅ |
| 6 | `mcp-rihua-data` 三工具可调用、带 `sourceId`、只读 | `tools = list_reviews, get_competitor_specs, query_sales_trend`；`list_reviews` 首条 `sourceId=jd-2024-0001`；源码无任何写文件调用；跑完全部测试后 `data/` 时间戳不变 | ✅ |
| 7 | Scout 四道闸至少 2 道可用 + 单测 | 闸 1（15 轮 + 1 收尾回合）、闸 3（连续 3 轮新增 <5%）有单测断言调用次数与「系统信号」消息；闸 4（全局 wallclock）由状态机守卫实现并有单测 | ✅ |
| 8 | 无 `src/core/` 或零业务词；跨流水线 import 为零 | `Test-Path src/core` → `False`；`src` 下唯一提到 `chatbi` 的是 `index.ts` 注释；`pipelines` 不 import `mcp` 或其它流水线 | ✅ |

## 二、总门禁

```
pnpm test      → Test Files 7 passed (7) / Tests 50 passed (50)
pnpm typecheck → EXIT=0
pnpm lint      → EXIT=0
git status     → 干净；tasks/ 与 .env 均未入库
```

## 三、已登记的偏差（纪律第 14 章）

| 裁决 | 内容 |
|---|---|
| #7 | provider = 智谱 GLM；strong = `glm-5.3`（high）、cheap = `glm-5.3-flash`（low） |
| #10 | 事件写 `tasks/{id}/events.jsonl`，与账本分文件，保证账本行数 == 调用次数 |
| #11 | M1 无降级阶梯：预算超限直接 `FAILED` 并写 gap，M2 替换该分支 |
| #12 | `PLANNING` 预算档暂借 Analyst 档，M2 预算表定稿时回填 |
| #13 | `taskId` = 命题 slug + SHA-1 前 8 位 |
| #14 | `raw/sources.json` 保留独立文件，M1-D 随真 Scout 落地 |
| #16 | 数据集为手写模拟数据（200 条，原创），非真实采集；M3 报告须沿用此口径 |

## 四、M1-D 期间的白名单外修复（已获批准）

| 文件 | 改动 | 原因 |
|---|---|---|
| `src/pipelines/rihua/state-machine.ts` | `runResearch` 返回磁盘态 | 末节点不触发转移，旧实现返回缺最后一条 checkpoint 的快照 |
| `src/pipelines/rihua/ledger.ts` | 新增 `startedMs` 与 `commit(actual)` | 真实运行中 `latencyMs` 恒为 0（预扣建在调用之后），且失败调用不留账本行 |
| `eslint.config.js` | ignores 增加 `.tmp/` | `.tmp/` 为 gitignore 的一次性暂存区，不属仓库代码 |

## 五、签字

- [x] 验收人确认以上 8 条通过
- [x] 确认第三节偏差与第四节修复入档
- [ ] 准予进入 M2 —— **暂缓**：验收人 2026-11-18 指示暂停 M2 开发，恢复时间待定

**结论：M1 通过。** 验收日期 2026-11-18，验收人：项目作者（人工门禁验收者）。

> M2 恢复时的起点：`src/pipelines/rihua/` 现有 plan/scout 两节点，Scout 产出的 `raw/reviews.jsonl` 目前**没有任何下游消费者**，链路在 COLLECTING 处断开。M2 第一个包建议从 Analyst 节点（聚类 → 归因 → `analysis/insights.md`）开始。
