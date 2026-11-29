# 记忆与上下文系统重构交付记录（M8-1…M8-4）

- 状态：**实现完成，待门禁签字**（2026-11-29）
- 依据：[ADR 0017](adr/0017-memory-consolidation.md)、[ADR 0002](adr/0002-memory-layer.md)（修订注记）、`docs/rihua-agent-architecture.md` §8.3、`docs/discipline/memory.md` §17
- 起因：2026-11-29 代码审查（记忆系统「写时不合、召回无门槛、死字段」）
- 交付方式：4 个维护包（MR-1…MR-4），不占 M 阶段编号、不改 M7 签字状态

## 一、目标与判据结果

| # | 判据 | 结果 | 证据 |
|---|---|---|---|
| S1 | 无关查询不再注入 `<memory>` | ✅ | `tests/memory-recall.test.ts`「抗噪」：同品类、无残差词重合 → `block === null` |
| S2 | 别名/追问能召回 | ✅ | 同文件「别名」（凝珠 → 命中）、「会话品类兜底」（再深入看看 + hint → 4 条） |
| S3 | 同主题重复不再增长 | ✅ | dry-run 连跑两次：`entries` 行数 20 → 20 → 20，`memory/result.json` `skipped=2`、`added/updated=0`（幂等） |
| S4 | 排序符合预期 | ✅ | 「儿童安全包装问题」Top1 = `儿童误食防护包装`（0.990）；「衣物柔顺剂…」无命中 |
| S5 | 死字段清零 | ✅ | `grep -r priorFindings src/` 无输出；`pnpm test` 574 例全绿 |
| S6 | 装配不静默丢产物 | ✅ | `tests/memory-writer.test.ts`「装配均分预算」：5 个产物全部进入 prompt，5 条截断 gap |
| S7 | 评测可复算 | ✅ | `EVAL_RUN_ID=m8mem-20261129 pnpm eval:memory --dry-run` 报告含「召回条数（audit） / add·update·delete / audit 行数」 |

## 二、已改

### MR-1 召回正确性
- `src/pipelines/rihua/memory/bm25.ts`：`tokenize` 改「连续汉字 run 内取二元组」，消除跨标点假 token（`膜溶/慢盒/损粘`）；`bm25Scores` 返回 `{score, overlap}`（绝对门槛可用）。
- `src/pipelines/rihua/memory/recall.ts`：品类识别（`detectCategory` + 会话 `categoryHint`）+ 同品类过滤 + **品类词双向剔除后的残差 BM25** + `overlap ≥ 1` 门槛；无品类/无残差词返回空块；删除 `byId`。
- `src/pipelines/rihua/clarify.ts`：新增 `RIHUA_CATEGORY_ALIASES`（凝珠/柔顺剂）、`categoryMentions`、`detectCategory`；`detectTopicAmbiguity` 复用。
- `src/pipelines/rihua/nodes/plan.ts`：传 `categoryHint`；删除 `validatePriorFindings` 与 reject/gap 分支。
- `src/pipelines/rihua/types.ts`：删除 `PriorFindingSchema` 与两处 `priorFindings`。
- `src/pipelines/rihua/constants.ts`：删 `MEMORY_PRIOR_FINDINGS_MAX`，增 `MEMORY_RECALL_MIN_OVERLAP`。
- `evals/memory-compare.ts`：召回条数改读 `audit.jsonl`（不再依赖被删字段）。

### MR-2 写入闭环
- `src/pipelines/rihua/types.ts`：`MemoryCandidateSchema` 增 `op/memoryId/reason`（扁平 schema + 代码校验必填）；`MemoryWriteResultSchema` 增 `added/updated/deleted/gaps`；audit 枚举增 `update/delete`。
- `src/pipelines/rihua/memory/store.ts`：`applyNewEntries` → `applyConsolidation({adds,updates,deletes})`，一次原子写完成 add/update/delete 与时态失效。
- `src/pipelines/rihua/memory/recall.ts`：新增 `listConsolidationCandidates`（同品类、importance + 新鲜度、≤8）。
- `src/pipelines/rihua/memory/writer.ts`：prompt 增加「已有记忆」块与 op 规则；op 级校验（memoryId 必须来自候选集且同品类、同批去重、delete 必须 reason 且 PII 拒收）；audit 记 `write/update/delete/reject`。
- `src/pipelines/rihua/memory/validate.ts`：`validateCandidates` 泛型化（携带 op 等额外字段）。
- `src/pipelines/rihua/models.ts`：dry-run 剧本按已有 memoryId 输出 `update`，零成本链路可验证写时合并。
- `src/pipelines/rihua/state-machine.ts`：`state.transition` reason 改记 add/update/delete 计数。
- `docs/adr/0017-memory-consolidation.md`（新增）、`docs/rihua-agent-architecture.md` §8.3、`docs/adr/0002-memory-layer.md`（修订注记）、`docs/discipline/memory.md` R-MEM-03 增补、`CODING-DISCIPLINE.md` v3.5 状态行。

### MR-3 写入装配
- `src/pipelines/rihua/memory/writer.ts`：先读全部产物，再按「每段均分 token 预算（预留截断标记）」装配；截断/跳过写 `result.json.gaps` 与 `NodeOutput.gaps`。
- `src/pipelines/rihua/constants.ts`：新增 `MEMORY_WRITER_SECTION_RESERVE_TOKENS`。
- `src/core/context-budget.ts`：导出 `TOKEN_INFLATION`（供 token 配额换算字符上限复用）。

### MR-4 测试与评测
- 新增 `tests/memory-recall.test.ts`（8 例）；改写 `tests/memory-bm25.test.ts`、`tests/memory-store.test.ts`、`tests/memory-validate.test.ts`、`tests/memory-writer.test.ts`（含写时合并 5 例）、`tests/plan.test.ts`、`tests/state-machine.test.ts`。
- `evals/memory-compare.ts` 报告列与口径更新。

## 三、发现未改（白名单外 / 本期不做）

- **跨进程写 store 无锁**：`MemoryStore` 仍是单写者串行口径（R-MEM-02 未变）；多进程跑批同时 DONE 会丢更新。触发条件：需要并行跑批时加 `.memory.lock`（复用 `core/harness/task-lock.ts`）。
- **FAILED 任务不沉淀 failure 记忆**：R-MEM-02 仍写「只写 DONE」；`failure` 类型目前只能从 DONE 任务的返工教训抽取。改动需把 R-MEM-02 从「只写 DONE」改为「终态可写、FAILED 仅 failure」，属判据变更（R-CHG-02 要升大版本），未在本期做。
- **读路径 audit 仍可能抛错打断 Plan**（P3-1）：`recallMemories` 每次 append 一行 audit，磁盘异常会向上抛；未做降级。
- **会话短期记忆仍是字符口径**（P3-3）：`renderSessionBlock` 用 `line.length` 限 1200 字，未统一到 `estimateTokens`。
- **存量 20 条重复条目未迁移**：不做批量脚本，由下一次同主题任务按 `update` 自然收口。

## 四、砍过什么（主动减法）

- **不引入向量库/embedder/RRF**：R-MEM-08 红线；先用「残差词门槛」把词法检索做对，recall 评测有数据后再议。
- **不实现 L2 场景块 / L3 画像**：本仓无用户画像；同品类有效条目 > 30 或评测显示召回仍噪声大时再评估（ADR 0017 已写触发条件）。
- **不做记忆工具化（`memory_search`）**：结构化节点无工具循环；TUI 暴露 `read` 时再做。
- **不做面板记忆页**：`pnpm memory:list` 够用，避免 R-LAY-09 与范围蔓延。
- **不保留 `applyNewEntries` 兼容层**：唯一调用方是 writer 与测试，直接替换，不留死 API（R-SIM-02）。
- **候选 schema 不用 `discriminatedUnion`**：`anyOf` 会拖累 glm 的 JSON 稳定性，改扁平 schema + 代码校验必填。

## 五、偏差登记（R-EXC-02）

| 日期 | 违反/偏离 | 原因 | 影响范围 | 消化 |
|---|---|---|---|---|
| 2026-11-29 | 计划写 `MEMORY_RECALL_MIN_OVERLAP = 2`，实现取 1 | 取 2 会挡掉计划自己的示例（`凝珠的差评集中在哪` 只与「差评」重合），等于记忆永不触发；词法检索没有其他相关性信号 | `recall.ts` | 已写进常量注释与 ADR 0017；后续有 recall 评测再调 |
| 2026-11-29 | 计划写 dry-run 验收要出现 `op=update`，实际是 `skipped` | dry-run 候选文本与存量条目完全一致 → 新 id 等于目标 id，按幂等跳过；update 路径由脚本化 provider 单测覆盖 | `evals/memory-compare` 报告 | dry-run 判据改为「有效条目数不变」，报告如实显示 add/update=0 |
| 2026-11-29 | 未跑真实模型冷/热跑批 | 需用户当轮单独授权（约 ¥0.4） | 评测 | 交付记录标注未执行，不用历史数字 |

## 六、验收命令与输出

```
pnpm typecheck
→ $ tsc --noEmit（0 错误，无输出）

pnpm lint
→ $ eslint .（0 告警，无输出）

pnpm test
→ Test Files 67 passed (67)
→ Tests 574 passed (574)

pnpm dev --dry-run --task-id mem-r2-a --topic "洗衣凝珠在年轻家庭市场的产品机会"
→ taskId=mem-r2-a state=DONE
pnpm dev --dry-run --task-id mem-r2-b --topic "洗衣凝珠在年轻家庭市场的产品机会"
→ taskId=mem-r2-b state=DONE
pnpm memory:list
→ store=tasks\_memory\rihua 条目=20（仅有效）
tasks/mem-r2-b/memory/result.json
→ {"status":"ok","writtenIds":[],"added":0,"updated":0,"deleted":0,"rejected":[],"skipped":2,"supersededCount":0}

EVAL_RUN_ID=m8mem-20261129 pnpm eval:memory --dry-run
→ 冷启动 DONE 召回 0；预热 DONE 召回 1；预热写入 add=0/update=0/delete=0/reject=0；audit 3 行
→ 报告：evals/results/dry-run/m8mem-20261129/memory-cold-hot-dry-run.md
```

定向回归（MR-1/MR-2 完成后）：

```
npx vitest run tests/memory-bm25.test.ts tests/memory-recall.test.ts tests/memory-store.test.ts \
  tests/memory-validate.test.ts tests/memory-writer.test.ts tests/plan.test.ts tests/state-machine.test.ts
→ 7 files / 61 tests passed
```

## 七、召回探针（真实 20 条语料）

`npx tsx tasks/_probe/recall-probe.ts`（`tasks/` gitignored）：

| 查询 | 结果 |
|---|---|
| `洗衣凝珠的香味持久度和留香表现` | 1 条（`安全优先需求排序`，其正文含「低香/留香分级」——属真实重合，非噪声；测试语料无该条目时为空） |
| `凝珠的差评集中在哪` | 6 条（别名生效；旧实现 0 条） |
| `洗衣凝珠` | 空（只有品类词，无残差查询词） |
| `洗衣凝珠的儿童安全包装问题` | Top1 `儿童误食防护包装` 0.990 |
| `衣物柔顺剂市场洞察` | 空（无该品类条目） |
| `洗衣凝珠外膜溶解速度` | Top1 `外膜溶解` 0.938 |

## 八、签字确认

- [ ] 用户确认 MR-1…MR-4（本记录 + ADR 0017）
- [ ] 确认 R-MEM-03 增补（update/delete 失效来源）与纪律 v3.5 状态行
- [ ] （可选）授权真实模型冷/热跑批
- [ ] 签字后：`AGENTS.md` 追加一行 M8 交付状态
