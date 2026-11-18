# M2 阶段门禁报告

> 口径：`CODING-DISCIPLINE.md` 第 12 章 **M2 七项**（M2.5 记忆层为独立子阶段，不在本报告范围）。
> 本报告只列**可复核证据**，不写结论性形容词。每条都可按下述命令复跑。
> 证据生成环境：Windows + PowerShell 7、node `v24.13.0`、pnpm `12.21.0`、提交 `d7bb543` 之后的工作树。
> 报告由编码 agent 按用户授权自检生成；**签字栏留空**，最终签字是人工动作。

## 一、逐条证据（纪律 §12 M2 七项）

| # | 标准 | 证据（命令 → 关键输出） | 结论 |
|---|---|---|---|
| 1 | 命题 → 完整报告链路一次跑通（insights → prd → review-report → final-report） | `pnpm dev --dry-run --task-id m2-gate-check --topic "洗衣凝珠在年轻家庭市场的产品机会"` → `taskId=m2-gate-check state=DONE`；`tasks/m2-gate-check/` 含 `plan.json`、`raw/reviews.jsonl`、`analysis/clusters.json`、`analysis/insights.md`、`design/prd.md`、`design/features.json`、`design/prototype-brief.md`、`review/review-r1.md`、`final-report.md`；`events.jsonl` 7 条转移 `INIT→PLANNING→COLLECTING→ANALYZING→DESIGNING→REVIEWING→FINALIZING→DONE`；`ledger.jsonl` 9 行 = 1 plan + 3 Scout LLM + 2 tool + 1 Analyst + 1 Designer + 1 Critic（FINALIZING 是代码节点，不产生调用） | 达成 |
| 2 | 4 个 skills 由编排层显式注入，未依赖模型自主触发 | `src/pipelines/rihua/skills.ts:38-48` 为唯一注入表（plan `[]`、scout/analyst/designer/critic 各按架构 §7 配置，finalize `[]`）；`nodes/*.ts` 在**装配期**调 `applySkills`，漏配抛 `SkillInjectionError`；`pnpm test tests/skills.test.ts` → 7 passed：注入内容出现在 FakeProvider 的 `system` 里、未配置抛错、四份文件都被引用、skill 不含输出格式字样 | 达成 |
| 3 | 返工循环：`issues[]` 结构化，上限 2 轮，第 2 轮不过产出 `degraded` + 评审附录 | `nodes/critic.ts` 输出 `issues[{severity,location,suggestion}]` 并由代码算 `verdict`；`state-machine.ts` 决策分支：`round-1 < MAX_REWORK_ROUNDS(2)` 才回 Designer；`tests/rework.test.ts` → 4 passed：① 一次通过无 REWORK；② 两轮返工后通过（round=3，`prd-r2/r3`、`review-r1/r2/r3` 齐备，第 2 轮 Designer prompt 含 `[P0]`+location+suggestion）；③ 两轮都不过 → `degraded=true`、REWORK 仅 2 次、`final-report.md` 含「评审意见附录」；④ 返工中间态续跑：Designer r2 复用、只补跑 Critic r2、账本只 +1 行 | 达成 |
| 4 | 引用覆盖率由代码计算，< 80% 的表述被标注"未经数据验证" | `citations.ts`：`features[].insightIds` → `insights.md` 的「引用：sourceId」→ 与 `raw/reviews.jsonl` 的 sourceId 比对；`tests/citations.test.ts` → 6 passed（全引用 100% / 半引用 50% / 零引用 0% / 幻觉 sourceId 不算溯源 / 无需求不除零）；`tests/critic.test.ts` → 9 passed（verdict 三条件、半引用时报告含「未经数据验证」与 `features.json#F-n` 定位）；`review/review-r1.md` 头部有代码算出的覆盖率，模型的评分与 issues 与覆盖率分开呈现 | 达成 |
| 5 | 预算降级可演示：预算调到 80% / 100% 各跑一次，四步阶梯有可见行为（R-BUD-04/05） | 四步各有函数与测试：`budget-guard.ts` 的 `applyModelDowngrade` / `truncateContext` / `shrinkScope` / `shouldFinishEarly`，`tests/budget-guard.test.ts` → 13 passed（含 79%/80%/100% 阈值与 plan 覆盖钳制）；演示①`tasks/m2-7-budget-80`（预置 designer 已用 120k/150k）→ `events.jsonl` 出现 `budget.warning`、designer checkpoint `status=degraded`、`final-report.md` 状态头 `degraded` 且缺口含「预算水位 80%（warning）」「降级阶梯 1：模型降档（strong → cheap）」；演示②`tasks/m2-7-budget-100`（160k=107%）→ `budget.warning`(budget=false) → `DESIGNING→FINALIZING`，state `DONE` + `degraded:true`，缺口含「降级阶梯第 4 步立即收尾」 | 达成 |
| 6 | 故障注入三项通过：断网、空数据源、工具超时——均产出带缺口声明的产物（R-ERR-04） | `tests/fault-injection.test.ts` → 4 passed：断网（FakeProvider 每次抛错）→ 4 次调用、`Clock.sleep` 记录 `[2000,4000,8000]`、`degraded` + 缺口、ledger 4 行全 failed；Analyst 断网仍产出 `clusters.json` 与降级 `insights.md`；空 `reviews.jsonl` → 不调用模型、`degraded`、`insights.md` 含「缺口清单」；工具超时（FakeTool 永不返回 + `vi.useFakeTimers` 推进 20s）→ 缺口含「list_reviews … 不可用」、`reviews.jsonl` 仍落盘 | 达成 |
| 7 | ADR 目录启用，至少 1 条记录 | `docs/adr/0001-blackboard-self-built.md`（背景/选项/决定/后果，对应裁决 #1）；`docs/adr/0002-memory-layer.md`（M2.5 记忆层，本阶段规划产物） | 达成 |

## 二、总门禁

```
pnpm test      → Test Files 17 passed (17) / Tests 112 passed (112)
pnpm typecheck → $ tsc --noEmit（无诊断，EXIT=0）
pnpm lint      → $ eslint .（无告警，EXIT=0）
pnpm dev --dry-run --task-id m2-gate-check --topic "洗衣凝珠在年轻家庭市场的产品机会"
               → taskId=m2-gate-check state=DONE
git status     → 干净（含本报告与 ADR 的提交）
```

## 三、契约变更登记（R-DOC-02，全部只增不改）

| 位置 | 变更 | 消费方 |
|---|---|---|
| `NodeNameSchema` | 新增 `finalize`（代码节点，写 `final-report.md`） | `NODE_WRITE_DIR` / `NODE_OUTPUT_FILE` / `NODE_BUDGETS` / `NODE_SKILL_INJECTION` |
| `NodeCheckpointSchema` | 新增可选 `verdict`、`issues` | 状态机 REVIEWING 决策、返工指令、续跑 |
| `TaskStateSchema` | 新增可选 `round`、`degraded`、`gaps`、`issues` | 状态机/返工/final-report |
| `ResearchPlanSchema` | 新增可选 `budget`（节点预算覆盖，全局上限不可覆盖） | `budget-guard.resolveBudgets` |
| `EventNameSchema` | 新增 `budget.warning` | 80% 预警观测 |
| `ScoutChatRequest` | 新增可选 `node` | dry-run provider 按节点返回确定性结果 |
| `Clock` | 新增 `sleep(ms)` | 退避重试（M2-8） |
| `LlmNodeRunOptions` | 新增可选 `scopeSize` | 阶梯第 3 步范围收缩 |
| `NodeContext` | 新增可选 `state` | Designer 读取结构化返工指令 |
| `constants.nodeOutputFile(node, round)` | 新增函数（`NODE_OUTPUT_FILE` 保留为首轮规范名） | 状态机 checkpoint、Designer/Critic 按轮次命名 |

## 四、偏差登记（纪律 §14 裁决回填）

| 裁决 | 内容 | M2 落地情况 |
|---|---|---|
| #7 | provider = 智谱 GLM；strong=`glm-5.3`(high)、cheap=`glm-5.3-flash`(low) | 未变，映射与价目表只在 `models.ts` |
| #10 | 事件与账本分文件，账本行数 == 调用次数 | 全程成立：dry-run 9 行 == 9 次调用；断网场景 4 行 == 4 次调用 |
| #11 | M1 预算超限直接 FAILED，M2 替换该分支 | **已替换**：80% 预警 + 100% 转 FINALIZING 降级收尾（M2-7），不再 FAILED |
| #12 | PLANNING 暂借 Analyst 预算档，M2 定稿回填 | **已回填**：60k tokens / 1 tool / 3 LLM / 2min（M2-7） |
| #13 | taskId = 命题 slug + SHA-1 前 8 位 | 未变 |
| #14 | `raw/sources.json` 保留独立文件 | M2 未改动采集层；sources.json 仍属 M1-D 落点 |
| #16 | 数据集为手写模拟评论 | 未变，`final-report.md` 与 README 均按模拟数据口径声明 |
| **#20（新增）** | `ledger.jsonl` 的 `status` 只表示**该次调用本身**是否成功：模型返回响应即 `ok`（即使 JSON/schema 校验失败、随后重试）；只有 provider 调用抛错才 `failed` 并回滚预扣 | 实现与用例一致：`tests/llm-node.test.ts`（4 次抛错 → 4 行 failed；校验失败的重试各自记 ok 行） |
| **#21（新增）** | 返工计数口径：`round` 从 1 起，`round-1` 即已返工次数；`MAX_REWORK_ROUNDS=2` 表示最多 2 次返工（设计轮次最多 3 轮），第 3 轮评审仍不过即降级收尾 | `state-machine.ts` 决策分支 + `tests/rework.test.ts` ②③ 断言 round=3 |

## 五、白名单外修复 / 自我批准扩包（授权范围内留痕）

| 文件 | 改动 | 原因 |
|---|---|---|
| `src/index.ts` | plan/analyst/designer/critic 装配；后续每包仅加一行 `createXxxNode({ provider })` | provider 注入的唯一挂载点，不批则 typecheck 必红、链路不可跑 |
| `src/pipelines/rihua/models.ts` | dry-run 的 plan / analyst / designer / critic 分支；`LlmProvider` 别名；`ScoutChatRequest.node` | 验收命令要求 `--dry-run` 全链零成本可跑 |
| `src/pipelines/rihua/nodes/designer.ts` | 返工轮次读 `ctx.state.issues` 并拼进 prompt | 返工指令必须结构化（M2-6 硬要求），issues 的生产方是 Critic，消费方是 Designer |
| `src/pipelines/rihua/nodes/{analyst,designer,critic}.ts` | 把 llm-node 的 `degraded` 状态透传到节点输出 | R-BUD-05 降级必须对下游可见 |
| `src/pipelines/rihua/skills.ts` | 注入表补 `finalize: []` | `NodeName` 新增值的类型完整性 |
| `tests/helpers/{fake-llm-provider,stub-nodes,clock}.ts` | 测试辅助（FakeProvider / 各站桩 / 可注入 sleep） | 测试注入点，非生产代码 |

## 六、M1 既有测试的适配（语义未放宽）

| 用例 | 适配 | 说明 |
|---|---|---|
| 正常路径 | 终态 `REVIEWING` → `DONE`，转移 5 → 7 条，多断言 `final-report.md` | 链路终点后移，断言更严 |
| 守卫 4 wallclock | `FAILED` → `DONE` + degraded + 缺口（M2-6 明确要求） | 任务包改写要求 |
| 守卫 2 预算超限 | `FAILED` → `DONE` + degraded + `budget.warning`（M2-7 明确要求） | 任务包改写要求 |
| 幂等重入 | 拆成「终态短路」+「状态回退后按 checkpoint 复用」两段 | 判据不变（不重跑、账本不增行），覆盖更完整 |
| 删 checkpoint 重跑 | 同时把状态回退到 INIT（终态会短路） | 判据不变 |
| Scout 端到端账本行数 | 5 → 6（plan 由占位变真调用） | 调用次数真实变化 |
| llm-node provider 抛错 | 「异常上抛」→「退避 3 次后 degraded + 4 行 failed」 | M2-8 禁止抛裸异常（R-ERR-04） |

## 七、签字（人工动作，留空）

- [x] 验收人确认以上 7 条通过
- [x] 确认第三节契约变更与第四节偏差登记入档
- [x] 确认第五节自我批准扩包
- [x] 准予进入 M2.5（记忆层）/ M3（用户 2026-11-18 会话内确认签字；M2.5 暂缓，直接 M3 由用户届时决定）

**验收日期：** 2026-11-18　**验收人：** 项目作者（人工门禁验收者，会话内确认）
