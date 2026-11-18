# M3 门禁报告：A/C 两档评测 + core 机械搬运

> 口径：`CODING-DISCIPLINE.md` 第 12 章 **M3 七项**。纪律 §1（任务包四段式）、R-LAY-07（M3 只搬不改）、
> R-TST-02/04/05/06、§16（简洁纪律）。设计依据架构 §10–11、蓝图 §6。
> 任务包清单：`docs/M3-task-packages.md`（M3-1 → M3-4）。**状态：已通过（2026-11-19 用户签字），纪律 v1.12。**
> 评测数据与结论：`docs/M3-eval-report.md`。

## 命令基线

```
pnpm typecheck   → 0 错误（无输出）
pnpm test        → Test Files 23 passed (23), Tests 153 passed (153)
pnpm lint        → 0 告警（无输出）
pnpm eval:compare --dry-run   → A/C 两档 DONE，零成本（harness 自检）
pnpm eval:compare             → A/C 全 DONE，输出 compare-real.md
pnpm eval:compare --score-only → 用已有产物重新打分，零成本
pnpm eval:memory              → 冷/热两轮 DONE，预热 priorFindings=1
```

## M3 清单逐项证据

### 1. 两档（A/C）固定命题+数据集+种子跑完，评测表成型

- 入口：`evals/compare.ts`（`pnpm eval:compare`）
- 固定项固化在 `evals/config.json`（命题 / 品类 / 种子 20261118 / 目标条数 50），两档共用
- 两档实现：`evals/runners/tier-a.ts`（单 agent loop）、`tier-c.ts`（workflow 骨架 + Scout loop）、`harness.ts`（统一产物读取）
- 跑批结果：`evals/results/compare-real.md`，A/C 均 DONE、洞察 6/6、覆盖率 100%、checklist 12/12
- 评测表与结论：`docs/M3-eval-report.md` 第二节
- **偏差**：架构 §10 原定 A/B/C 三档，B 档（纯 workflow 固定脚本采集）经验收人确认移除，
  此后不再运行；历史数据存档于 `compare-glm53-low.md`。破例登记见 `docs/exceptions.md`

### 2. 报告数字全部可指回 ledger 或复算脚本（R-TST-05）

- 成本/tokens/调用次数：`evals/score.ts` `summarizeLedger()` 聚合各档 `ledger.jsonl`，无手工数字
- 引用覆盖率：`coverageOfInsights()`（代码算，R-NOD-07 口径），非模型自报
- checklist：`checkPrdSections()` + `checkFeatureRules()`（代码判定 12 项）
- 逐行明细快照：`evals/results/ledger-glm53-low.txt`
- 报告中的每个 %、¥、次数都能在上述两文件中定位到对应行

### 3. golden 集 20 条洞察 + 12 项 PRD checklist 打分完成，人工只评一轮

- golden 洞察：`evals/golden/golden-insights.json`（20 条，按数据集真实痛点分布撰写，v1 冻结）
- PRD checklist：`evals/golden/prd-checklist.json`（8 项章节 + 4 项需求规则）
- **12 项 checklist 已由代码打分完成**（两档均 12/12，见 `compare-real.md`）
- **20 条 golden 的人工 1–5 分已完成**（验收人授权按实现方判断填写）：
  A 档覆盖 11/20 得 5 分、C 档覆盖 6/20 得 4 分，判定理由与架构解释见 `docs/M3-eval-report.md` 第二节
- 人工评分入口：`evals/results/insights-side-by-side-real.md`（洞察原文并排 + 参考要点 + 评分栏）
- 本轮只评一次，不复评；golden 集未做任何为实现让路的修改（R-TST-04）

### 4. 记忆专项冷/热对比作为报告附页，不改 golden 集

- 入口：`evals/memory-compare.ts`（`pnpm eval:memory`），运行戳隔离冷/热目录
- 结果：`evals/results/memory-cold-hot-real.md` — 冷启动 DONE / 预热 DONE，预热 `priorFindings=1`（召回生效）
- 附页写法：`docs/M3-eval-report.md` 第四节，明确标注「两轮档位不同，不作成本结论」
- golden 集零改动：`git log -- evals/golden/` 只有初版提交

### 5. `core/` 抽取为机械搬运：只搬路径不改设计（R-LAY-07）

- 六个整文件 `git mv`：`blackboard.ts` / `retry.ts` / `context-budget.ts` / `ledger.ts` / `budget-guard.ts` / `llm-node.ts`
  → `src/core/`（提交 `6829982`，git 记录为 rename，非删除+新增）
- 两个混合文件切片：`src/core/types.ts`（通用契约）+ `src/core/constants.ts`（通用常量）；
  业务契约与业务产物文件名留在 `src/pipelines/rihua/` 并 re-export 保持既有 import 路径（R-TYP-06）
- **零接口改动**：函数签名、schema 字段、行为均未变；`pnpm test` 153 项在搬运前后同为 153 全绿
- `core/` 零业务词：`grep 品类|评论|洞察|PRD|广告|洗衣|调研 src/core/*.ts` 无命中（仅注释提及路径）
- `core/` 不反向依赖 pipelines：`grep pipelines src/core/*.ts` 仅两处注释

### 6. 状态机 / 预算闸必测齐备且通过（R-TST-02）

- 状态机：`tests/state-machine.test.ts`（9 用例：守卫、返工上限、幂等复用、wallclock、记忆钩子）
- 预算闸：`tests/budget-guard.test.ts`（13 用例：预扣/回滚/80% 预警/100% 降级四步）
- 返工循环：`tests/rework.test.ts`（4 用例：issues 结构化、上限 2 轮、降级收尾附评审附录）
- 故障注入：`tests/fault-injection.test.ts`（4 用例：断网、空数据源、工具超时、坏行）
- **编译器三类必测不在本阶段**：语义层编译器属 M4 chatbi（纪律 §12 M4 清单），
  M3 不提前建（R-SIM-04），此项由 M4 承担

### 7. 减法判定：rihua 未达标则砍 panel 保评测

- 判定依据：A/C 两档全 DONE、覆盖率 100%、checklist 12/12、记忆链路生效；
  成本可接受（单次两档 flash 档 ¥0.2 量级，glm-5.3 档 ¥2.3）
- **结论：rihua 达标，M5 的 panel 保留**（panel 仍在 M5，属可砍项，本次不提前开工）
- 无「未达标」分支需要记录；若后续换真实数据集后质量不达预期，减法顺序为 panel → 演示视频，评测数据优先

## 交付三栏（R-FLOW-07 / R-SIM-09）

**已改**：

- 新增目录 `src/core/`（6 个搬迁文件 + types/constants 切片）、`evals/`（config / score / compare / memory-compare / runners×3 / golden×2）
- 新增测试 `tests/eval-score.test.ts`（9 用例：PRD 章节、需求规则、覆盖率、ledger 汇总、golden 粗配）
- 修改 `src/pipelines/rihua/{types,constants,models}.ts`（切片 re-export）、`nodes/{analyst,designer,plan,scout}.ts`（输出长度约束 / Plan 禁输出 budget / cacheRead 记账）
- 修改 `src/core/{types,ledger,llm-node}.ts`（`LedgerLine.cacheRead` 只增字段，R-OBS-02）
- 修改 `package.json`（`eval:compare` / `eval:memory`）、`tests/scout.test.ts`（档位断言改结构性判据）
- 新增文档 `docs/M3-task-packages.md`、`docs/M3-eval-report.md`、本报告

**发现未改**：

- **原始 ledger 被误删**：清理运行期目录时把 glm-5.3 那轮的 `tasks/evals/eval-{A,B,C}-20261118` 一并删除，
  原始 `ledger.jsonl` 已不存在，仅存汇总表与逐行快照（`evals/results/ledger-glm53-low.txt` 已声明）。
  重建需按该文件末尾命令重跑（约 ¥4.6 / 40 分钟）。这是运行期产物管理缺少「跑批产物归档」步骤，属流程缺陷
- `src/pipelines/rihua/citations.ts` 仍在 rihua 下未进 core：它含业务语义（洞察↔评论溯源），
  按 R-LAY-01 应留流水线，但未来 chatbi 若有同类需求需在 M4 重新评估归属
- `state-machine.ts` 仍硬接线 `finalizeTask`（rihua 的 finalize 节点）：通用化属 M4「接口修正」，
  M3 机械搬运阶段不动（R-LAY-07）
- `models.ts` 的 dry-run provider 内含业务夹具（洗衣凝珠文案），故整个文件留在 pipelines 未搬 core
- A 档 `deliver_report` 早期版本用宽松 schema 导致 15 轮未交付（已修为 `z.toJSONSchema(DeliverableSchema)`）；
  同类风险在其他工具定义上未逐一排查
- 应用内两档的归一化常量（`PAGE_SIZE=50`、循环上限 `1_000`）曾写在已移除的 B 档节点内；
  删除 B 档后该问题随之消失（相关代码已删）

**砍过什么**：

- **不做**语义层编译器与问数测试（M4 才存在，R-SIM-04）
- **不做**向量库/embedding 记忆召回（裁决 #19）；记忆专项只做冷/热对比，不做参数扫描
- **不做**多命题、多种子、多轮取均值的统计显著性（工作量失控风险，架构 §12 对策；报告中明写局限）
- **不做**上下文缓存的主动优化（实测只有返工轮命中 1–11%，为缓存增肥前缀不划算；
  已确认 pi-ai 自动解析 `cached_tokens`，服务端一旦命中零改动可见）
- **不做** streaming 输出（不省解码时间，且会打破现有「一次调用一个 usage」的记账口径）
- **不做** evals 的持久化数据库/可视化面板（M5 panel 才消费事件流，R-SIM-04）
- **不做** A 档的工具集扩展（只给 list_reviews + deliver_report，多工具会让 A 档偏离「单 agent 最小基线」定义）
- **不做** `--score-only` 之外的评测 CLI 开关（R-SIM-02 无调用方的 flag）

## 签字确认（2026-11-19）

- [x] §12 M3 七项 checkbox 勾选与签字 —— **用户 2026-11-19 会话内确认通过**，纪律升 v1.12
- [x] golden 20 条人工 1–5 分 —— 已完成（验收人授权按实现方判断填写）：A 覆盖 11/20 得 5 分、C 覆盖 6/20 得 4 分
- [x] 纪律附录 B `pnpm eval:compare` / `pnpm eval:memory` 更新为「可用（M3）」（R-CHG-01 已批准）
- [x] 档位决定 —— **保持全 glm-5.3-flash，不恢复 glm-5.3**（用户 2026-11-19 明确指令）。
      glm-5.3 口径的历史数据保留在 `evals/results/compare-glm53-low.md` 供成本对比引用，不重跑

## 遗留到 M4 的已知项

| 项 | 说明 | 处理 |
|---|---|---|
| Analyst 聚类摘要信息损失 | C 档只读聚类摘要，低严重度长尾痛点（深色残留、除菌、手洗、渠道差异等）未进模型视野，覆盖面低于 A 档 11/20 | M4 评估：聚类摘要增加「低频高严重度」通道 |
| B 档已移除 | 架构 §10 三档定义保留作设计依据，实际运行 A/C 两档 | 已登记 `docs/exceptions.md`，不恢复 |
| 运行期产物无归档步骤 | glm-5.3 那轮的原始 ledger 被误删，仅存快照 | 后续跑批前先归档 `tasks/evals/*` 关键产物到 `evals/results/` |
