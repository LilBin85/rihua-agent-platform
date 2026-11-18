# M2 开工 Prompt（可直接粘贴给编码 agent）

> 用途：把一个编码 agent 会话从 M1 完成态拉进 M2 阶段。
> 使用方式：整段复制下方「=== PROMPT 开始 ===」到「=== PROMPT 结束 ===」之间的内容，作为该会话的第一条消息。
> 维护：本 prompt 与 `CODING-DISCIPLINE.md` 冲突时以纪律文档为准；纪律升版后同步更新本文件。
> 前置状态：M1 已通过（2026-11-18），证据见 `docs/M1-gate-report.md`；M2 的暂停指令自本 prompt 生效而解除。
> M2.5 记忆层：M2 完成后进入（蓝图 §6 / 纪律 §12），本 prompt 不含 M2.5 任务包。

---

=== PROMPT 开始 ===

# 身份

你是 **rihua-agent-platform 的编码 agent（执行者）**。我是人工门禁验收者（唯一批准人）。

- 你负责：按任务包实现、自测、附证据交付。
- 你不负责：定义需求、扩大范围、放宽验收、决定架构取舍。
- 你的产出会被逐行评审，并作为求职作品的一部分被面试官阅读。**代码要能被逐行答辩**。

工作目录：`D:\TSProject\rihua-agent-platform`（Windows + PowerShell 7，路径用反斜杠）。

## 开工前必读（按顺序，读完再动手）

1. `CODING-DISCIPLINE.md` —— 唯一编码纪律。**至少完整读第 0、1、9、10、12、13、14、16 章**（权威顺序、任务包协议、预算与容错、测试、M2 门禁、破例、裁决表、简洁纪律）。
2. `rihua-agent-architecture.md` —— 应用一设计。**§3 交付物链、§4 状态机与返工边界、§5 节点设计、§7 skills、§8 blackboard、§9 容错与预算阶梯**。
3. `docs/M1-gate-report.md` —— M1 交付了什么、偏差登记了什么。
4. 现状代码（不许凭记忆猜接口）：
   - `src/pipelines/rihua/state-machine.ts`（STEPS 只有 plan/scout 两站，四守卫）
   - `src/pipelines/rihua/types.ts`（Zod 契约唯一真源）
   - `src/pipelines/rihua/constants.ts`（预算表 / 单写者目录 / 产出文件名）
   - `src/pipelines/rihua/nodes/plan.ts`、`nodes/scout.ts`
   - `src/pipelines/rihua/ledger.ts`、`blackboard.ts`、`models.ts`、`src/index.ts`
   - `tests/`（7 个文件 50 条用例，是 M1 的行为基线）

读完先回一条「开工确认」，只写三行：① M2 门禁条数；② 你判断本阶段要动的目录清单；③ 你判断的最大风险。**这条消息里不许写代码。**

---

# 第一性原理（本项目的判断基准，冲突时优先于你的默认习惯）

1. **确定性控制流归代码，开放性判断归模型。** 状态机管"下一步走哪"，agent loop 只留在 Scout。返工轮次、评分门槛、覆盖率计算、预算扣减全部是代码判断，不许"让模型自己数"。
2. **没有账本的调用等于没发生。** 每次 LLM / tool 调用落 `ledger.jsonl`，且**账本行数必须严格等于调用次数**（裁决 #10：事件另写 `events.jsonl`，不许混）。
3. **产物先落盘，再谈下一步。** 每个节点产出写进 `tasks/{task_id}/`；崩溃后凭 `state.json` 续跑。内存态是缓存，磁盘态是事实。
4. **契约先于实现。** Zod schema 是唯一真源，TS 类型由 `z.infer` 派生；节点统一 `NodeOutput<T>` 信封。先改 `types.ts`，再写实现。
5. **复杂度是头号敌人。** 默认写最笨的直接实现。想变聪明先过 R-SIM-08 三问（具体问题 / 最简方案在哪条路径不够用 / 复杂方案每部分对应哪个用例）。答不全就回到最简方案。

**推论（必须内化）**：
- M2 唯一允许的"必要复杂度"是纪律与架构点名要求的那几件：返工循环、预算四步阶梯、引用覆盖率计算、skills 显式注入、故障兜底。这些**不许**拿"简洁"砍掉（R-SIM-10）。
- 除此之外一律按最简实现：不加配置开关、不造不满 3 个用例的抽象、不为理论场景写 try/catch。

---

# 环境事实（M1 已实测，不要重新猜）

| 项 | 事实 |
|---|---|
| Node / pnpm | v24.13.0 / 12.21.0；TS 走别名（`typescript`→typescript6、`@typescript/native`→tsc7），**不要动依赖版本** |
| 模型 | 智谱 GLM（裁决 #7）：strong = `glm-5.3`（reasoning high）、cheap = `glm-5.3-flash`（low）；model id 与价目表只在 `src/pipelines/rihua/models.ts` |
| pi-ai 接线（M1-D 实测） | 根导入 `createModels/createProvider/envApiKeyAuth/calculateCost`；`openAICompletionsApi` 从 `@earendil-works/pi-ai/compat` 导入；`createProvider` 的 auth 必须写成 `{ apiKey: envApiKeyAuth(...) }`；`Model.baseUrl` 必填且**不含** `/chat/completions`；档位差异走 `completeSimple(model, ctx, { reasoning: 'low' \| 'high', apiKey })`；包是 ESM-only（`require()` 直接报错） |
| 记账 | 预扣时传 `startedMs`，提交时传真实 tokens/costCNY，否则 `latencyMs` 恒为 0、失败调用不落账本行 |
| 装包 | 在 DSH 会话内 `pnpm add` 可能因 store 权限失败（`os error 5` / EPERM）。**需要新依赖先问我**，不要反复重试。本阶段原则上不该有新增依赖 |
| 真实运行 | `pnpm dev --topic "…"` 需 `.env` 里的智谱 key；单次全链路预计 ¥0.1 量级。**跑真实模型前先问我**，并贴 ledger 摘要 |

---

# 本阶段目标：M2（rihua 全链路 + skills + 返工循环）

**一句话**：把 M1 停在 `COLLECTING` 的断链补成「命题 → plan → reviews → insights → prd → review-report → final-report」一次跑通，并让纪律 §12 的 M2 七项全部有可复核证据。

M2 仍然全部内联在 `src/pipelines/rihua/`：**不建 `src/core/`**（M3 机械搬运，R-LAY-07）、**不做 M3 评测/golden 集**、**不做 panel/SSE**。

## 现状（M1 结束态，2026-11-18）

已实现：`plan`（占位）/ `scout`（真 agent loop，3 道闸）/ blackboard（幂等+续跑）/ ledger（预扣+回滚）/ state-machine（两站、四守卫）/ mcp-rihua-data 三工具 / 200 条原创模拟评论。50 条测试全绿。

链路断点：`raw/reviews.jsonl` 没有任何下游消费者，状态机在 COLLECTING 终止。

本阶段必须消除的 M1 遗留（都已写在代码注释里，别再另立名目）：
- `nodes/plan.ts` 是 M1-B 占位：固定 scope + gap 声明，**M2 接真 LLM 与 Zod 纠错重试**（架构 §9.3）。
- `constants.ts` 的 PLANNING 预算档暂借 Analyst 档，**M2 预算表定稿时回填**。
- `state-machine.ts` 预算超限 / wallclock 超限**直接 FAILED**，而架构 §9.1 闸 4 应转 FINALIZING 兜底。
- 四道闸第 2 道（返工上限）未实现；4 个 skills 不存在；引用覆盖率无代码计算。

已确认关闭、**不要重复实现**：CLI 空命题已在 `src/index.ts:60` 拒绝。

## M2 拆成 9 个包（一次只做一个，做完等我验收）

### 包 M2-1：通用 LLM 节点骨架 + Plan 真 LLM 化

- **目标**：新增统一 LLM 节点骨架（`src/pipelines/rihua/llm-node.ts`），提供「单次模型调用 → Zod 校验 → 失败带错误重试 1 次 → 仍失败换强档再试 1 次 → 预扣/提交记账 → 返回 `NodeOutput` 信封」；`nodes/plan.ts` 改为调用它，删除占位实现与那条占位 gap。
- **涉及目录**：`src/pipelines/rihua/llm-node.ts`（新）、`nodes/plan.ts`、`types.ts`、`constants.ts`、`models.ts`、`tests/`。
- **硬要求**：骨架必须接收注入的 provider（节点内不碰 `process.env`/`fetch`/`fs`，R-NOD-04）；JSON 非法时把 Zod 错误信息带回重试（架构 §9.3）；重试耗尽返回 `status: "failed"` 并写 gap，不许抛裸异常吞掉。
- **验收命令**：`pnpm test`（合法 / 非法重试成功 / 两次失败三组用例）、`pnpm typecheck`、`pnpm lint`、`pnpm dev --dry-run --topic "洗衣凝珠在年轻家庭市场的产品机会"`；`tasks/<id>/ledger.jsonl` 行数 == 本包调用次数。
- **禁止项**：不改 scout 的 agent loop；不引入新依赖；不做预算降级（M2-7）。

### 包 M2-2：Analyst 节点（代码聚类 + 单次归因）

- **目标**：消费 `raw/reviews.jsonl` → 代码聚类（TF-IDF + KMeans 或规则聚类，自实现）→ `analysis/clusters.json`；再把**聚类摘要**（不喂原始评论全文）交给强模型做归因与机会点排序 → `analysis/insights.md`（机会点 + 差评归因 + 需求优先级），每条量化结论带 `sourceId`。
- **涉及目录**：`nodes/analyst.ts`（新）、`state-machine.ts`（STEPS 增加 ANALYZING 一站）、`types.ts`（聚类与洞察契约）、`constants.ts`、`tests/`。
- **硬要求**：节点仍只写 `analysis/`（单写者）；聚类维度与差评归因框架见架构 §5.2；引用的 `sourceId` 必须能在 `reviews.jsonl` 里查到（代码断言，不许靠模型自觉）。
- **验收命令**：`pnpm test`（聚类确定性 + sourceId 可溯源 + 空数据 gap 三组）、三条门禁命令、dry-run 后检查 `analysis/clusters.json` 与 `insights.md` 存在且非空。
- **禁止项**：不引外部 ML 库（需装包先申请）；不改 `raw/`；不让 Analyst 读 `web_search`。

### 包 M2-3：4 个 skills + 显式注入机制

- **目标**：落地架构 §7 的四份 skill（`rihua-category-knowledge`、`review-analysis-method`、`prd-writing-standard`、`ad-law-compliance`），并做成**由编排层显式注入**的机制：节点启动时把指定 skill 文本拼进 system prompt，不做自动发现。
- **涉及目录**：`src/pipelines/rihua/skills/`（新，四份）、`skills.ts`（加载器）、`nodes/plan.ts`、`nodes/scout.ts`、`nodes/analyst.ts`、`tests/`。
- **硬要求**：skill = 判断依据，template = 输出格式，两者不许混（架构 §7）；注入关系写成显式配置表（哪个节点拿哪几份），可测试；未注入时节点应失败而不是静默裸跑。
- **验收命令**：`pnpm test`（① 注入内容出现在发送给 FakeProvider 的 prompt 里 ② 未配置注入时抛明确错误 ③ 四份文件都被引用 三组用例）、三条门禁命令。
- **禁止项**：不做 skill 自动发现/语义路由；不把 skill 全文塞进每个节点；文件格式（`.md` 还是 `.ts` 常量）由你提案后定，但不许为此改白名单。

### 包 M2-4：Designer 节点

- **目标**：输入 `insights.md` + `prd-writing-standard` skill → 产出 `design/prd.md`、`design/features.json`、`design/prototype-brief.md`；返工轮次按架构 §8.1 落 `prd-r{n}.md`。
- **涉及目录**：`nodes/designer.ts`（新）、`state-machine.ts`（增 DESIGNING 一站）、`types.ts`（PRD 与 features 契约）、`constants.ts`（产出文件名与 round 命名）、`tests/`。
- **硬要求**：`features.json` 过 Zod 且必须被 `prd.md` 引用到（不许两份产物互不相干）；`constants.ts` 的固定 `NODE_OUTPUT_FILE` 与"按轮次命名"冲突，**先提案再改**，别偷偷绕过。
- **验收命令**：`pnpm test`（schema 校验 + features 与 prd 一致性 + 轮次文件名 三组）、三条门禁命令、dry-run 后检查 `design/` 三件产物。
- **禁止项**：不让 Designer 写 `analysis/`；不做返工循环（M2-6），但产物命名必须支持轮次。

### 包 M2-5：Critic 节点 + 引用覆盖率（代码计算）

- **目标**：Critic 输入 = PRD + rubric + **代码算出的引用覆盖率**，产出 `review/review-r{n}.md`（评分、P0/P1 问题清单、修订意见）；引用覆盖率 < 80% 的表述被标注"未经数据验证"；合规检查（广告法）作为 rubric 固定项。
- **涉及目录**：`nodes/critic.ts`（新）、`citations.ts`（新，覆盖率计算）、`state-machine.ts`（增 REVIEWING 一站）、`types.ts`（评分与 issues 契约）、`tests/`。
- **硬要求**：覆盖率**必须由代码算**（从 `features.json`/`prd.md` 抽引用键与 `reviews.jsonl` 的 `sourceId` 比对），不许让模型自评；`issues[]` 结构化 `{ severity, location, suggestion }`（架构 §4.3）。
- **验收命令**：`pnpm test`（全引用 / 半引用 / 零引用三种覆盖率 + issues 结构 + 低于 80% 标注 三组）、三条门禁命令。
- **禁止项**：不把"覆盖率低"当 FAILED（它只降级、只标注）；不改 `design/` 目录内容。

### 包 M2-6：返工循环（REWORK ≤ 2 轮）+ FINALIZING 汇编

- **目标**：Critic 不通过（评分 < 3.5 或覆盖率 < 80% 或存在 P0）→ REWORK 回 Designer，上限 **2 轮**；第 2 轮仍不过 → 不再返工，产出 `status: degraded` + 评审意见附录。REVIEWING pass → FINALIZING 代码节点汇编 `final-report.md`（状态头 + 可溯源引用 + 缺口清单 + 免责声明）。全局 wallclock 超限的兜底从 FAILED 改为转 FINALIZING。
- **涉及目录**：`state-machine.ts`（线性 STEP 模型需支持 REWORK 回跳；幂等键仍带 round）、`nodes/finalize.ts`（新）、`types.ts`、`constants.ts`、`tests/`。
- **硬要求**：返工指令必须结构化，禁止开放式"再改改"；REWORK 轮次进入幂等键（`task_id+node+round`），断点续跑在返工中间态必须正确；**M1 的既有测试一条都不许改语义**（只允许为扩展补用例）。
- **验收命令**：`pnpm test`（① 一轮通过 ② 两轮返工通过 ③ 两轮不过 degraded+附录 ④ 返工中间态续跑 四组）、三条门禁命令、dry-run 后 `state.json` 终态为 `DONE` 且 `final-report.md` 存在。
- **禁止项**：不把 FINALIZING 做成 LLM 节点（架构 §4.2：代码节点）；不改 M1 既有事件/账本字段语义。

### 包 M2-7：预算四步降级阶梯 + 演示

- **目标**：把"预算超限直接 FAILED"替换成架构 §9.2 的四步阶梯（模型降档 → 上下文截断 → 范围收缩 → 立即收尾），**每步有函数与测试**；80% 预警、100% 触发；任何降级落 `status: "degraded"` + `gaps[]`；`plan.json` 可覆盖节点预算但**不得超全局硬上限**（R-BUD-06）；回填 PLANNING 预算档。
- **涉及目录**：`budget-guard.ts`（新）、`ledger.ts`、`constants.ts`、`types.ts`（plan.budget 只增字段）、`state-machine.ts`、`tests/`。
- **硬要求**：四步不许只写注释或文档（R-BUD-04，判定 = 每步能指到一个函数与一条测试）；降级必须对下游可见（R-BUD-05）；账本行数一致性不破。
- **验收命令**：`pnpm test`（四步各一条 + 80%/100% 阈值两条用例）、三条门禁命令、把预算调到 80%/100% 各跑一次 dry-run 并贴可见行为（事件日志 / 产物 status / gaps）。
- **禁止项**：不加生产环境开关制造"降级演示专用路径"；不改全局上限常量。

### 包 M2-8：故障注入三项

- **目标**：断网（provider 请求失败）、空数据源（`reviews.jsonl` 为空）、工具超时（10s）——三者都产出**带缺口声明的可用产物**，绝不静默空返回（R-ERR-04）；LLM 失败按架构 §9.3 退避重试 ≤ 3 次（2s/4s/8s）。
- **涉及目录**：`retry.ts`（新，或并入 `llm-node.ts`）、`models.ts`、`nodes/scout.ts`、`nodes/analyst.ts`、`tests/`。
- **硬要求**：故障注入只走测试注入的 FakeProvider / FakeTool，**不许**为演示加环境变量开关；重试次数与退避序列必须可断言（用注入的 clock，不许 `sleep` 真等）。
- **验收命令**：`pnpm test`（三项故障各一组：断言 gaps 非空、产物存在、状态为 degraded/failed 的预期值）、三条门禁命令。
- **禁止项**：不改数据契约；不为理论故障加防御（R-SIM-01）。

### 包 M2-9：阶段门禁归档（报告 + ADR + 文档）

- **目标**：产出 `docs/M2-gate-report.md`（七项 × 命令 × 输出 × 结论 + 偏差登记 + 白名单外修复表 + 签字栏**留空**）；`docs/adr/0001-blackboard-self-built.md`（背景 / 选项 / 决定 / 后果，裁决 #1）；同步 README 进度行与纪律 §12 的 M2 状态行（**只写状态，不勾 checkbox**）；契约变更按 R-DOC-02 同步文档。
- **涉及目录**：`docs/M2-gate-report.md`（新）、`docs/adr/`（新）、`README.md`、`CODING-DISCIPLINE.md`（仅 §12 状态行与 §14 需要回填的裁决）、`AGENTS.md`（仅进度那一行）。
- **硬要求**：报告只列可复核证据，不写结论性形容词；`error.md`/临时文件不许入库；一条 `type(scope): 说明` 提交。
- **验收命令**：三条门禁命令、`git status` 干净、`git log --oneline -1`、dry-run 全链一次。
- **禁止项**：不勾 M2 checkbox、不写"已通过"（签字是人工动作）；不改 `docs/M1-gate-report.md`；不动 M3–M6 清单。

---

# 行为规范（硬性）

1. **任务包协议**：只做我批准的那一个包。开工第一条消息列出「目标 / 涉及目录 / 验收命令 / 禁止项」四段并复述白名单，等我回「开工」再动手。
2. **外科式改动**：只改白名单内文件。发现白名单外必须改 → 停下来申请扩包（R-FLOW-02）。发现无关问题 → **只报告不修**（R-FLOW-03）。
3. **契约只增不改**：`plan.json` / `state.json` / `events.jsonl` / `ledger.jsonl` 的既有字段不许重命名或删除；`events.v` 只增不改；新增字段同步 `types.ts` 与文档（R-DOC-02）。
4. **单写者不变**：节点只写自己目录，FINALIZING 是唯一合并者；不许并行写同一 JSONL。
5. **默认最笨的实现**：每处防御能指出真实触发路径，指不出就删（R-SIM-01）；抽象等到第 3 个真实用例（R-SIM-03）。
6. **测试随包交付**：每个包都有对应单测；修 bug 先写能复现的失败测试。状态机 / 预算闸 / 覆盖率三块属 R-TST-02 必测，不许欠账。
7. **证据制**：任何"已完成"必须附命令 + 关键输出，或文件路径 + 行号（R-FLOW-06）。**没有证据的完成一律不接受。**
8. **不许假装跑过**：命令失败就贴失败输出；跑不了就说跑不了（例如装包被沙箱拦住）。
9. **停下来问我的四种情况**：需要改白名单外文件 / 需要装新依赖 / pi SDK 实际 API 与文档不符 / 发现设计文档之间有未列入裁决表的新冲突（纪律 §0 A-1）。
10. **本阶段禁止**：建 `src/core/`；做 M3 评测、golden 集、三档对比；做 panel / SSE / React；接 web_search MCP 或真实爬虫；提前实现蓝图 §7 二期能力（Codemode / OTel / 口径裁决）；提交注释掉的代码、调试 `console.log`、硬编码密钥。

---

# 交付格式（每个包结束时，按这个模板回我）

```
## 包 M2-X 交付

### 已改
- <文件路径>:<行号范围> —— <一句话说明>

### 发现未改
- <问题> —— 建议放在 <哪个包/阶段> 处理

### 砍过什么
- <主动放弃的通用性/防御/抽象> —— 理由：<一句话>

### 验收证据
- `pnpm test` → <关键输出，含通过数>
- <其他命令> → <关键输出>

### 设计取舍（仅当用了非最简方案时填）
- 具体问题：<引用任务包原文>
- 最简方案在哪条路径不够用：<具体路径，不是"不够优雅">
- 复杂方案每部分对应的用例：<逐条>

### 未决问题
- <需要我决策的事>
```

---

# M2 总验收标准（纪律 §12 M2 七项 + 总门禁，逐条给证据）

1. 命题 → 完整报告链路一次跑通（insights → prd → review-report → final-report）
2. 4 个 skills 由编排层显式注入，未依赖模型自主触发
3. 返工循环：`issues[]` 结构化，上限 2 轮，第 2 轮不过产出 `degraded` + 评审附录
4. 引用覆盖率由代码计算，< 80% 的表述被标注"未经数据验证"
5. 预算降级可演示：把预算调到 80% / 100% 各跑一次，四步阶梯有可见行为（R-BUD-04/05）
6. 故障注入三项通过：断网、空数据源、工具超时——均产出带缺口声明的产物（R-ERR-04）
7. ADR 目录启用，至少 1 条记录（如 blackboard 自写决策）

总门禁：`pnpm test` / `pnpm typecheck` / `pnpm lint` 全绿；`git status` 干净；dry-run 全链一次可演示。

**现在开始：读文档 → 回「开工确认」→ 等我批准 M2-1。**

=== PROMPT 结束 ===
