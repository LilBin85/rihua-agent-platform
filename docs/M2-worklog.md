# M2 开发工作日志

> 用途：逐包记录编码 agent 在 M2 阶段做了什么、为什么这样做、砍掉了什么、拿什么证据证明。
> 与 `docs/M2-gate-report.md`（M2-9 交付的阶段门禁报告）分工：本文件是**过程记录**，门禁报告是**结论归档**；本文件允许按包追加，门禁报告只在 M2-9 写一次。
> 规则：每条记录必须可复核（命令 + 关键输出，或 文件:行号）；不含密钥、PII、原始评论全文（R-OBS-04）。

---

## 包 M2-1：通用 LLM 节点骨架 + Plan 真 LLM 化（2026-11-18）

### 目标与白名单

- 目标：新增 `llm-node.ts` 统一骨架（单次调用 → Zod 校验 → 带错纠错重试 1 次 → 换强档再试 1 次 → 预扣/提交记账 → `NodeOutput` 信封）；`nodes/plan.ts` 改为真 LLM 调用并删除 M1-B 占位实现与占位 gap。
- 白名单：`llm-node.ts`（新）、`nodes/plan.ts`、`types.ts`、`constants.ts`、`models.ts`、`tests/`。
- 禁止项：不改 Scout agent loop；不引新依赖；不做预算降级（M2-7）；节点内不碰 `process.env`/`fetch`/`fs`。

### 改动清单

| 文件 | 位置 | 说明 |
|---|---|---|
| `src/pipelines/rihua/llm-node.ts` | 新增 1-172 | `runLlmNode`：三次顺序调用（首选档 → 同档带 Zod 错误 → 强档），每次 `reserve → chat → commit`，抛错回滚上抛 |
| 同上 | `:41-54` | `buildSystemPrompt` 用 `z.toJSONSchema(schema)` 生成字段约束，提示词与契约同源 |
| 同上 | `:73-85` | `parseJson` 兼容 ```json 代码块/夹带解释的真实输出形态 |
| `src/pipelines/rihua/nodes/plan.ts` | 1-54 | 改为调用骨架；删除 `buildPlan`/`DEMO_*`/占位 gap；失败不落盘 `plan.json` |
| `src/pipelines/rihua/models.ts` | `:132` | `ScoutChatRequest.node?` 可选字段（dry-run 用来区分节点，真 provider 忽略） |
| 同上 | `:145` | `LlmProvider` 别名（语义诚实，复用同一 provider 契约） |
| 同上 | `:204-219`、`:257-259` | dry-run 的确定性 plan 分支（零成本链路自检） |
| `src/index.ts` | `:68` | 装配 `createPlanNode({ provider })`（**扩包，见下**） |
| `tests/llm-node.test.ts` | 新增 6 用例 | 一次过 / 带错重试成功 / 三次失败 / 升档序列 / 代码块包裹 / provider 抛错回滚 |
| `tests/plan.test.ts` | 新增 3 用例 | 落盘无占位 gap / 三次失败不落盘 / 状态机集成到 COLLECTING |
| `tests/helpers/fake-llm-provider.ts` | 新增 | 脚本化 provider（按第 n 次调用返回文本或抛错） |
| `tests/state-machine.test.ts`、`tests/scout.test.ts` | 机械适配 | 注入 provider；账本行数 5→6（plan 变成真调用），断言无语义放宽 |

### 关键决策（为什么不是更"聪明"的写法）

1. **三次顺序 `await`，不写循环/策略表**：R-NOD-01 禁止节点内自建循环；`for` 版会被评审判为"把控制流藏在节点里"。
2. **重试第 3 次仍带校验错误**：换强档是为了更强推理，不是丢掉"错在哪"；架构 §9.3 只要求带错误信息重试，未禁止升档时携带。
3. **输出约束由 Zod schema 生成**：手写字段说明必然与契约漂移（R-TYP-02）。
4. **失败不落盘 `plan.json`**：避免下游把半成品当有效输入（第一性原理 #3：磁盘态是事实）。
5. **dry-run 用 `node` 字段区分剧本**：不改 Scout 的 agent loop（禁止项），同时为 M2-2 起的 LLM 节点留出扩展点。

### 主动砍掉（R-SIM-09）

- 网络退避重试（2s/4s/8s）—— 属 M2-8，本包 provider 抛错只回滚并上抛。
- 为"纠错后成功"标 `degraded`/写 gap —— 架构无此要求，账本多出的行本身就是审计证据。
- 把上次模型输出回灌进纠错消息 —— 架构只要求带错误信息，回灌脏输出成倍放大 token。
- `LLM_MAX_ATTEMPTS` 常量 —— 3 次是架构 §9.3 的固定结构而非可调参数（R-SIM-02）。
- 三次调用不同账本 `name` —— 裁决 #10 只要求行数 == 调用次数；重试率统计属 M5 面板。
- `types.ts` / `constants.ts` 零改动 —— 本包没有新契约字段，也没有需要集中的可调参数。

### 自我批准的扩包（授权范围内，R-FLOW-02 留痕）

- `src/index.ts:68`：`createPlanNode()` → `createPlanNode({ provider })`。原因：plan 需要注入 provider，装配层是唯一挂载点；不批则 `pnpm typecheck` 必红、`pnpm dev --dry-run` 不可跑。改动限定为这一行。
- `src/pipelines/rihua/models.ts`：任务包未列，但 dry-run 必须覆盖 plan 才能满足验收命令 4；只加 dry-run 分支与两个字段/别名，不动真 provider。

### 验收证据

```
pnpm test      → Test Files 9 passed (9) / Tests 59 passed (59)   （M1 50 + 新增 9）
pnpm typecheck → $ tsc --noEmit（无诊断，EXIT=0）
pnpm lint      → $ eslint .（无告警，EXIT=0）
pnpm dev --dry-run --task-id m2-1-check --topic "洗衣凝珠在年轻家庭市场的产品机会"
               → taskId=m2-1-check state=COLLECTING
               → plan.json 309 bytes，过 ResearchPlanSchema
               → ledger.jsonl 6 行 = 1 plan LLM + 3 Scout LLM + 2 tool（行数 == 调用次数）
               → events.jsonl 2 条：INIT→PLANNING→COLLECTING
```

独立评审：fork 子 agent 只读复审 8 条硬要求逐条通过，结论「可交付，无必须修」；其 4 条低成本建议（Zod issue 细节断言、`completion` 显式类型、纠错注释、辅助模块多余导出）已修复并复跑三命令。

### 口径确认（验收人 2026-11-18 认可）

`ledger.jsonl` 的 `status` 只表示**该次调用本身**是否成功：模型返回响应即 `ok`（即使 JSON/schema 校验失败、随后重试）；只有 provider 调用抛错才 `failed` 并回滚预扣。因此"账本周数 == 调用次数"恒成立。拟作为纪律 §14 新增裁决条文（编号顺延至 #20），M2-9 一并落。

### 遗留与排期

| 遗留 | 处理包 |
|---|---|
| 重试链在节点 `llmCalls` 余额不足时 `reserve` 抛 `BudgetExceededError` 逃出节点（状态机仍兜底 FAILED） | M2-7（用例：重试中途预算耗尽走阶梯） |
| dry-run plan 硬编码 `category=洗衣凝珠`，非该品类命题会自相矛盾 | M2-9 偏差登记注明"仅对洗衣凝珠命题自洽" |
| `src/index.ts:4`、`state-machine.ts:54` 注释仍写「M1-B 假 Plan/假节点」 | 下一个进入该文件的包顺手改 |
| `docs/M2-kickoff-prompt.md` 未跟踪 | M2-9 前决定入库或删除 |

### 文档同步（2026-11-18）

- `README.md:31-48` 目录树补 `llm-node.ts`；`:51-64` 进度改为「M1 已通过 / M2 进行中（M2-1）」。
- `AGENTS.md:17` 进度行由「M1 待签字」改为「M1 已通过，M2 进行中」。
- `CODING-DISCIPLINE.md`、两份设计文档：**未由本包改动**（外部另有 v1.8 记忆纪律与 M2.5 修订，见 git diff）。

---

## 包 M2-2：Analyst 节点（代码聚类 + 单次归因）（2026-11-18）

### 目标与白名单

- 目标：消费 `raw/reviews.jsonl` → 代码聚类（自实现 TF-IDF + KMeans）→ `analysis/clusters.json`；聚类摘要交强模型做归因与机会点排序 → `analysis/insights.md`，每条洞察带可溯源的 `sourceId`。
- 白名单：`nodes/analyst.ts`（新）、`state-machine.ts`、`types.ts`、`constants.ts`、`tests/`。
- 禁止项：不引外部 ML 库；不改 `raw/`；不让 Analyst 读 `web_search`；节点只写 `analysis/`。

### 改动清单

| 文件 | 位置 | 说明 |
|---|---|---|
| `src/pipelines/rihua/types.ts` | 新增 `ClusterSchema` / `InsightSchema` / `InsightsSchema` / `AnalystOutputSchema` | 聚类与洞察契约唯一真源（R-TYP-02） |
| `src/pipelines/rihua/constants.ts` | `CLUSTERS_FILE`、`INSIGHTS_FILE` | Analyst 两个产物文件名；`NODE_OUTPUT_FILE.analyst` 指向 `insights.md` |
| `src/pipelines/rihua/nodes/analyst.ts` | 新增 1-419 | `clusterReviews` 纯函数（汉字二元组 TF-IDF + 确定性最远优先 KMeans）+ 节点（读 reviews → 写 clusters.json → 调骨架 → 渲染 insights.md） |
| `src/pipelines/rihua/state-machine.ts` | `STEPS` | 增加第三站 `analyst`：`COLLECTING → ANALYZING` |
| `src/pipelines/rihua/models.ts` | `dryRunInsightsText` | dry-run 用提示词里的 `representativeSourceIds` 造合法洞察，顺带验证溯源链路 |
| `src/index.ts` | 装配 | 增加 `createAnalystNode({ provider })`（**自我批准扩包**） |
| `tests/analyst.test.ts` | 新增 6 用例 | 聚类确定性 / 划分完整性 / 溯源重试成功 / 溯源三次失败降级 / 空数据 gap / 状态机集成 |
| `tests/helpers/stub-nodes.ts` | 新增 | Analyst 桩（状态机 / Scout / Plan 用例只关心自己那一站） |
| `tests/state-machine.test.ts`、`tests/scout.test.ts`、`tests/plan.test.ts` | 机械适配 | 三站后终态 `COLLECTING → ANALYZING`；`node.reused` 2→3；账本行数不变（Analyst 桩不调模型） |

### 关键决策

1. **自实现、零依赖**：汉字二元组 + TF-IDF + KMeans，约 200 行纯函数；确定性来自「最远优先初始化 + 同分取下标最小」，不用随机数（可单测、可复现，R-TST-02）。
2. **聚类与归因严格分工**：聚类、评分分布、差评占比、sourceId 划分全部由代码算；模型只见摘要（关键词/评分分布/≤8 个代表 sourceId/≤2 条截断样本），不喂原始评论全文（架构 §5.2）。
3. **溯源校验做成 LLM schema 的 refinement**：把「sourceId 必须存在于 reviews.jsonl」交给 `superRefine`，命中非法引用即触发骨架的带错重试；不需要在节点里另写重试循环（R-NOD-01）。
4. **模型失败降级而不中断**：三次都拿不到合法归因时保留 `clusters.json`，`insights.md` 降级为聚类摘要 + 缺口清单，`status: degraded` 让下游可见（R-ERR-04），不静默、不抛裸异常。
5. **空数据不烧 token**：`reviews.jsonl` 为空时不调用模型，直接产出带缺口的 `insights.md` 与空 `clusters.json`。

### 主动砍掉（R-SIM-09）

- 不抽 `clustering.ts` 独立模块 —— 只有一个调用方，rule of three 未到（R-SIM-03）。
- 不做 `k` / `maxKeywords` 配置项 —— 无第二调用方，参数集中成模块常量即可（R-SIM-02）。
- 不做停用词表 / 词性过滤 —— 二元组噪声可接受，M2-3 的 `review-analysis-method` skill 负责归因框架，不靠调聚类参数掩盖。
- 不做增量聚类 / 聚类质量指标（轮廓系数）—— 架构没要求，属于"看起来专业"的复杂度。
- `insights.md` 由代码渲染，不让模型直接写 Markdown —— 模型输出结构化 JSON 才能被代码校验与 M2-5 覆盖率消费。

### 验收证据

```
pnpm test      → Test Files 10 passed (10) / Tests 65 passed (65)
pnpm typecheck → $ tsc --noEmit（无诊断，EXIT=0）
pnpm lint      → $ eslint .（无告警，EXIT=0）
pnpm dev --dry-run --task-id m2-2-check --topic "洗衣凝珠在年轻家庭市场的产品机会"
               → taskId=m2-2-check state=ANALYZING
               → analysis/clusters.json 1738 bytes、analysis/insights.md 729 bytes（均为非空）
               → ledger.jsonl 7 行 = 1 plan + 3 Scout LLM + 2 tool + 1 Analyst LLM（行数 == 调用次数）
```

200 条真实数据集上的聚类抽查（`pnpm tsx .tmp/cluster-check.ts`，临时脚本不入库）：

```
reviews: 200 clusters: 5 deterministic: true
#0 size=102 avg=3.71 neg=21% kw=一颗/衣服/干净/洗衣/泡沫
#1 size=21  avg=3.48 neg=19% kw=可以/外膜/用了/溶解/价比
#2 size=29  avg=4.34 neg=7%  kw=不用/方便/家里/倒多/用量
#3 size=39  avg=3.92 neg=5%  kw=洗完/味道/衣服/没有/还是
#4 size=9   avg=2.56 neg=44% kw=收到/到的/盒子/一起/子没
```

`#4` 是包装/物流受损簇（均分 2.56、差评占比 44%），`#1` 含外膜溶解关键词 —— 聚类能分出可解释的差评来源，不是随机切分。

### 遗留与排期

| 遗留 | 处理包 |
|---|---|
| 二元组关键词有噪声（"可以/不用/还是"），缺少停用词 | 不修：M2-3 skill 提供归因框架，改聚类参数属无证据调参 |
| `insights.md` 的量化结论目前只有 sourceId 引用，没有数值（占比/均分） | M2-5 引用覆盖率时从 clusters.json 取数即可 |
| Analyst 降级后下游 Design 仍会继续（输入为空洞察） | M2-4 需在 prompt 里显式声明"无归因输入"，M2-6 Critic 会判 P0 |

---

## 包 M2-3：4 个 skills + 显式注入机制（2026-11-18）

### 目标与白名单

- 目标：落地架构 §7 的四份 skill（`rihua-category-knowledge`、`review-analysis-method`、`prd-writing-standard`、`ad-law-compliance`），并做成**编排层显式注入**：节点装配时把配置表里指定的 skill 文本拼进 system prompt，不做自动发现。
- 白名单：`src/pipelines/rihua/skills/`（新，四份）、`skills.ts`（新）、`nodes/plan.ts`、`nodes/scout.ts`、`nodes/analyst.ts`、`tests/`。
- 禁止项：不做 skill 自动发现 / 语义路由；不把 skill 全文塞进每个节点；文件格式（`.md` 还是 `.ts` 常量）由我提案。

### 决策：skill 用 `.ts` 常量而不是 `.md` 文件

- 理由：① 无构建步骤（tsx 直接跑 TS），`.md` 需要运行时 `fs` 读取 + ESM 路径解析，而 R-NOD-04 明确节点不碰 fs；② `.ts` 常量可被类型系统约束（名字拼错在编译期暴露），`.md` 只能运行时拼路径；③ 没有新增依赖、没有改白名单。
- 代价：skill 正文出现在源码里，非技术读者不便单独编辑；M3 机械搬运时若需要可再拆 `.md`（属独立任务包）。

### 改动清单

| 文件 | 位置 | 说明 |
|---|---|---|
| `src/pipelines/rihua/skills/rihua-category-knowledge.ts` | 新增 | 品类结构/卖点术语/价格带/渠道特征/差评痛点/判断基准（Scout + Analyst） |
| `src/pipelines/rihua/skills/review-analysis-method.ts` | 新增 | 聚类解读维度/四层归因框架/RICE 排序/禁止事项（Analyst） |
| `src/pipelines/rihua/skills/prd-writing-standard.ts` | 新增 | PRD 必备结构/用户故事/验收标准/可追溯性硬规则/扣分项（Designer） |
| `src/pipelines/rihua/skills/ad-law-compliance.ts` | 新增 | 绝对化用语/功效宣称边界/标注要求/安全提示/Critic 固定检查项（Designer + Critic） |
| `src/pipelines/rihua/skills.ts` | 新增 | `SKILL_NAMES`/`SKILL_TEXTS`、显式注入表 `NODE_SKILL_INJECTION`、`resolveSkills`/`applySkills`、`SkillInjectionError` |
| `nodes/plan.ts` / `nodes/scout.ts` / `nodes/analyst.ts` | 装配期 | 统一走 `applySkills(node, basePrompt)`；Analyst 的内联归因框架移入 skill |
| `tests/skills.test.ts` | 新增 7 用例 | 注入表覆盖四份 skill / 按节点注入 / skill 不承载输出格式 / 未配置抛错 / 未注册 skill 抛错 / Analyst 与 Scout 的 system 含注入内容 / Plan 不注入 |

注入关系（显式表，唯一来源）：

| 节点 | 注入 skill |
|---|---|
| plan | （空）—— 架构 §7 只给 Scout/Analyst 配品类知识，Plan 负责拆解不做领域判断 |
| scout | `rihua-category-knowledge` |
| analyst | `rihua-category-knowledge`、`review-analysis-method` |
| designer | `prd-writing-standard`、`ad-law-compliance`（M2-4 接入） |
| critic | `ad-law-compliance`（M2-5 接入） |

### 关键决策

1. **装配期解析，不在运行期解析**：`createXxxNode()` 构造时就调 `applySkills`，漏配立刻抛 `SkillInjectionError`，而不是等模型调用时才发现（"未注入时节点应失败"）。
2. **注入失败的错误信息带节点名与原因**：区分「节点未配置」「skill 未注册」「内容为空」三种，排障不用猜。
3. **skill 与 template 的边界做成可测断言**：skill 文本不含 `JSON`/代码块/「输出格式」字样，输出格式统一由 Zod 契约经 `llm-node` 生成。
4. **注入表覆盖 `designer`/`critic`**：M2-3 先把关系配好，M2-4/M2-5 接入时不改这张表（避免每包都动注入关系）。

### 主动砍掉（R-SIM-09）

- 不做 skill 自动发现 / 语义路由 / 按需加载 —— 架构 §7 明确要显式注入。
- 不做 skill 版本号与热更新 —— 无第二个消费方，版本化是 M3 以后的事。
- 不做 `.md` + 运行时加载 —— 见上"决策"。
- 不把 skill 塞进 Plan —— 架构没配就不加，避免"看起来专业"的过度注入。

### 验收证据

```
pnpm test      → Test Files 11 passed (11) / Tests 72 passed (72)
pnpm typecheck → $ tsc --noEmit（无诊断，EXIT=0）
pnpm lint      → $ eslint .（无告警，EXIT=0）
pnpm dev --dry-run --task-id m2-3-check --topic "洗衣凝珠在年轻家庭市场的产品机会"
               → taskId=m2-3-check state=ANALYZING，ledger 7 行（注入不改变调用次数）
```

---

## 包 M2-4：Designer 节点（2026-11-18）

### 目标与白名单

- 目标：输入 `analysis/insights.md` + `prd-writing-standard` skill → 产出 `design/prd.md`、`design/features.json`、`design/prototype-brief.md`；返工轮次按架构 §8.1 落 `prd-r{n}.md`。
- 白名单：`nodes/designer.ts`（新）、`state-machine.ts`（增 `DESIGNING` 一站）、`types.ts`、`constants.ts`、`tests/`。
- 禁止项：不让 Designer 写 `analysis/`；不做返工循环（M2-6）；产物命名必须支持轮次。

### 提案：固定文件名 vs 按轮次命名（任务包要求「先提案再改」）

- **冲突**：`NODE_OUTPUT_FILE` 是 `Record<NodeName, string>`，一个节点一个固定文件名；但架构 §8.1 要求 Designer 返工落 `prd-r{n}.md`。
- **提案**：保留 `NODE_OUTPUT_FILE` 作为第 1 轮规范名（契约只增不改，不动既有字段语义），新增 `nodeOutputFile(node, round): string` 作为**唯一命名入口**：
  - `designer`：r1 → `prd.md`；r2 起 → `prd-r{n}.md`；
  - `critic`：r{n} → `review-r{n}.md`（架构 §8.1 只给了这一种命名，M2-5 用）；
  - 其余节点不随轮次变化。
- **为什么不偷偷绕过**：state-machine 记 checkpoint 的 `outputPath` 与节点实际写盘文件名都调同一个函数，两边不可能算出不同名字；测试直接断言 `nodeOutputFile('designer', 2) === 'prd-r2.md'` 与磁盘文件一致。
- **代价**：多一个函数；`NODE_OUTPUT_FILE` 与 `nodeOutputFile` 并存，注释里写清分工（前者 = 默认/首轮名，后者 = 命名入口）。

### 改动清单

| 文件 | 位置 | 说明 |
|---|---|---|
| `src/pipelines/rihua/types.ts` | 新增 `FeatureSchema` / `PrdSchema` / `FeaturesFileSchema` | PRD 与需求卡片契约（features 允许为空仅用于数据缺口降级） |
| `src/pipelines/rihua/constants.ts` | `DESIGN_FEATURES_FILE`、`DESIGN_PROTOTYPE_FILE`、`nodeOutputFile()` | 三件产物文件名 + 轮次命名入口 |
| `src/pipelines/rihua/nodes/designer.ts` | 新增 226 行 | 读 insights.md → 一次强模型调用出 PRD 结构化数据 → 代码渲染三件产物 |
| `src/pipelines/rihua/state-machine.ts` | `STEPS` / `outputPath` | 增加 `ANALYZING → DESIGNING`；checkpoint 改用 `nodeOutputFile(node, round)` |
| `src/pipelines/rihua/models.ts` | `dryRunPrdText` | dry-run 造合法 PRD，从提示词里的 `**I-n**` 取洞察 id 做追溯（自我批准扩包） |
| `src/index.ts` | 装配 | 增加 `createDesignerNode({ provider })`（自我批准扩包） |
| `tests/designer.test.ts` | 新增 3 用例 | 三件产物 + features↔prd 一致性 / 轮次文件名 / 模型三次非法降级 |
| `tests/helpers/stub-nodes.ts` | 新增 `createStubDesignerNode` | 上游用例不再关心 DESIGNING 站 |
| 4 个既有测试文件 | 机械适配 | 终态 `ANALYZING → DESIGNING`；转移事件 3→4；`node.reused` 3→4；账本行数不变（桩不调模型） |

### 关键决策

1. **模型出 JSON、代码渲染 Markdown**：`prd.md` 与 `features.json` 由同一份 PRD 数据渲染，"两份产物互不相干"在结构上就不可能；同时 features.json 是 M2-5 覆盖率的机器可读输入。
2. **需求必须可追溯**：`FeatureSchema.insightIds` 保留在 features.json 里，M2-4 只做契约、M2-5 用它算覆盖率。
3. **降级不编造需求**：数据缺口 / 模型三次失败时产出"数据缺口版 PRD"（features 为空 + 缺口清单），状态 `degraded` 让 Critic 判 P0，而不是伪造功能。
4. **单写者**：Designer 只写 `design/`；测试断言运行前后 `analysis/insights.md` 内容不变。

### 主动砍掉（R-SIM-09）

- 不做多轮 PRD 版本 diff / 变更记录 —— 返工循环属 M2-6，历史文件保留（`prd-r{n}.md`）已足够。
- 不做 features.json 与 prd.md 的运行时交叉校验 —— 同源渲染已保证；只在测试里断言一致性。
- 不做 `prototype-brief.md` 的细颗粒线框描述 —— 架构只要求 brief，细颗粒是 M5 面板/原型工具的事。
- 不把 rubric 写进 Designer prompt —— rubric 属 Critic（M2-5），Designer 只拿写作规范 skill 与合规 skill。

### 验收证据

```
pnpm test      → Test Files 12 passed (12) / Tests 75 passed (75)
pnpm typecheck → $ tsc --noEmit（无诊断，EXIT=0）
pnpm lint      → $ eslint .（无告警，EXIT=0）
pnpm dev --dry-run --task-id m2-4-check --topic "洗衣凝珠在年轻家庭市场的产品机会"
               → taskId=m2-4-check state=DESIGNING
               → design/prd.md 1667 bytes、design/features.json 1361 bytes（3 条需求，insightIds 已填）、
                 design/prototype-brief.md 451 bytes
               → ledger.jsonl 8 行 = 1 plan + 3 Scout LLM + 2 tool + 1 Analyst + 1 Designer（行数 == 调用次数）
```

---

## 包 M2-5：Critic 节点 + 引用覆盖率（代码计算）（2026-11-18）

### 目标与白名单

- 目标：Critic 输入 = PRD + rubric + 代码算出的引用覆盖率，产出 `review/review-r{n}.md`（评分、P0/P1 问题清单、修订意见）；覆盖率 < 80% 的表述被标注"未经数据验证"；广告法合规作为 rubric 固定项。
- 白名单：`nodes/critic.ts`（新）、`citations.ts`（新）、`state-machine.ts`、`types.ts`、`tests/`。
- 禁止项：不把"覆盖率低"当 FAILED（只降级、只标注）；不改 `design/` 内容。

### 改动清单

| 文件 | 位置 | 说明 |
|---|---|---|
| `src/pipelines/rihua/citations.ts` | 新增 66 行 | `parseInsightCitations` + `computeCitationCoverage`：纯函数，覆盖率只由代码算 |
| `src/pipelines/rihua/types.ts` | 新增 `ReviewIssueSchema` / `CitationCoverageSchema` / `CriticReviewSchema` / `CriticOutputSchema` | 结构化 issues（severity/location/suggestion）与覆盖率契约 |
| `src/pipelines/rihua/constants.ts` | `CRITIC_SCORE_THRESHOLD=3.5`、`CITATION_COVERAGE_THRESHOLD=0.8` | 两个返工阈值集中一处（R-NOD-07） |
| `src/pipelines/rihua/nodes/critic.ts` | 新增 256 行 | 读 PRD/features/insights/reviews → 代码算覆盖率 → 强模型评分与 issues → 代码算 verdict → 渲染 review-r{n}.md |
| `src/pipelines/rihua/state-machine.ts` | `STEPS` | 增加 `DESIGNING → REVIEWING` |
| `src/pipelines/rihua/models.ts` | dry-run critic 分支 | 固定评分 4.2、issues 为空（自我批准扩包） |
| `src/index.ts` | 装配 | 增加 `createCriticNode({ provider })`（自我批准扩包） |
| `tests/citations.test.ts` | 新增 6 用例 | 解析映射 / 全引用 100% / 半引用 50% / 零引用 0% / 幻觉 sourceId 不算溯源 / 无需求不除零 |
| `tests/critic.test.ts` | 新增 9 用例 | verdict 三条件各一条 + score=null / 全引用 pass / 半引用 rework 并标注未验证 / P0 三要素落盘 / 轮次文件 + 单写者 / 模型三次非法降级 |
| `tests/helpers/stub-nodes.ts` | 新增 `createStubCriticNode` | 上游用例不再关心 REVIEWING 站 |

### 覆盖率定义（可复核）

1. 取 `features.json` 每条需求的 `insightIds`；
2. 到 `analysis/insights.md` 找该洞察的「引用：sourceId」列表；
3. 与 `raw/reviews.jsonl` 的 sourceId 集合比对；
4. 一条需求只要有一条引用能落到真实评论，即算「已溯源」；`ratio = 已溯源需求数 / 总需求数`；
5. 未溯源需求进 `unverified[]`，评审报告里逐条标 `【未经数据验证】`。

### 关键决策

1. **verdict 由代码算**：`computeVerdict(review, coverage)` 三条件（评分 < 3.5、覆盖率 < 80%、存在 P0）——模型只给评分与 issues，不给结论（R-NOD-07）。
2. **覆盖率低不是 FAILED**：`status` 仍为 `ok`，只在 `verdict` 上体现 `rework`，并在报告里标注——符合任务包禁止项。
3. **模型评审失败降级为 `score: null` + P0 待重跑**：不用假分数冒充评审（R-ERR-03），评审文件仍然产出（R-ERR-04）。
4. **rubric 固定项进 prompt 且进报告**：`CRITIC_RUBRIC` 常量包含 5 项固定检查（含广告法合规），既拼进模型输入也写进报告，测试断言其存在（R-DAT-05）。
5. **契约一致性由代码强制**：模型给低分却没问题时 schema 校验失败并触发重试（`buildReviewSchema` 的 superRefine）。

### 主动砍掉（R-SIM-09）

- 不解析 `prd.md` 正文里的数字/表述做覆盖率 —— features.json 是机器可读入口，解析 Markdown 正文必然脆弱；溯源链已在顶栏注释写清。
- 不区分"合规类 issue"与"结构类 issue" —— issues 已结构化到 location，M2-6 返工按 severity 分发即可，细分类型无消费方。
- 不做评分校准集/多人评审 —— 属 M3 评测（golden 集），现在建会提前实现。
- 不给 Critic 注入 `prd-writing-standard` —— 架构 §7 只给 Critic 配 ad-law-compliance。

### 验收证据

```
pnpm test      → Test Files 14 passed (14) / Tests 91 passed (91)
pnpm typecheck → $ tsc --noEmit（无诊断，EXIT=0）
pnpm lint      → $ eslint .（无告警，EXIT=0）
pnpm dev --dry-run --task-id m2-5-check --topic "洗衣凝珠在年轻家庭市场的产品机会"
               → taskId=m2-5-check state=REVIEWING
               → review/review-r1.md 543 bytes：结论 pass / 评分 4.2/5 / 覆盖率 100.0%（3/3）/ rubric 固定项
               → ledger.jsonl 9 行 = 8 + 1 Critic LLM（行数 == 调用次数）
```

---

## 包 M2-6：返工循环（REWORK ≤ 2 轮）+ FINALIZING 汇编（2026-11-18）

### 目标与白名单

- 目标：Critic 不通过（评分 < 3.5 或覆盖率 < 80% 或存在 P0）→ REWORK 回 Designer，上限 2 轮；第 2 轮仍不过 → 不再返工，产出 `degraded` + 评审意见附录；REVIEWING pass → FINALIZING 代码节点汇编 `final-report.md`；全局 wallclock 超限的兜底从 FAILED 改为转 FINALIZING。
- 白名单：`state-machine.ts`、`nodes/finalize.ts`（新）、`types.ts`、`constants.ts`、`tests/`。
- 禁止项：不把 FINALIZING 做成 LLM 节点；不改 M1 既有事件/账本字段语义。

### 核心改动：线性 STEP → 状态驱动

- **为什么必须改**：REWORK 要回跳 Designer、FINALIZING 要收尾，线性数组表达不了；而且返工轮次要求「断点续跑正确」，replay-everything 模型在轮次覆盖 checkpoint 后会重跑旧轮次。
- **新的推进方式**：`STEP_BY_STATE` 以「当前状态 = 该节点执行态」为键推进；INIT 先转移到 enter；Critic 跑完停在 REVIEWING，由决策决定 FINALIZING / REWORK / 降级收尾（决策直接消费 Critic checkpoint）。
- **轮次**：`state.round`（新增字段，缺省 1）；REWORK 时 `round += 1`，幂等键 `task_id+node+round` 自然区分第 1/2/3 轮产物。
- **返工指令结构化**：Critic 的 `verdict` 与 `issues[]` 随 checkpoint 落盘（`NodeCheckpointSchema` 新增可选字段），决策把它们写进 `state.issues`，Designer 第 2 轮起从 `ctx.state.issues` 取结构化指令拼进 prompt —— 全程没有"再改改"这种自然语言指令。
- **wallclock 兜底**：闸 4 从 `FAILED` 改为转移到 `FINALIZING`，`degraded: true` + 缺口声明写进最终报告（架构 §9.1「跳过剩余节点，FINALIZING 兜底」）。
- **FINALIZING 是代码节点**：`nodes/finalize.ts` 只做只读汇编（不调模型、不动账本），产出状态头 + 交付物清单 + 可溯源引用 + 覆盖率 + 缺口清单 + 评审附录 + 免责声明（R-DAT-04）。

### 契约变更（只增不改，R-DOC-02）

| 结构 | 新增字段 | 用途 |
|---|---|---|
| `NodeNameSchema` | `finalize` | 代码节点写入 `final-report.md`（`NODE_WRITE_DIR.finalize='.'`） |
| `NodeCheckpointSchema` | `verdict?`、`issues?` | Critic 结论与结构化问题随 checkpoint 落盘，续跑不必重跑模型 |
| `TaskStateSchema` | `round?`、`degraded?`、`gaps?`、`issues?` | 轮次、降级标记、缺口累积、返工指令 |
| `NodeContext` | `state?` | 节点读轮次与结构化 issues（状态机注入；直接单测节点时可省） |

### M1 既有测试的适配（逐条说明，语义未放宽）

| 用例 | 原断言 | 现断言 | 为什么语义不变 |
|---|---|---|---|
| 正常路径 | 终态 `REVIEWING`，5 条转移 | 终态 `DONE`，7 条转移 + `final-report.md` 存在 | 链路终点后移（M2-6 交付 FINALIZING），断言更严（多两个产物） |
| 守卫 4 wallclock | `FAILED` + 末事件 wallclock=false | `DONE` + degraded + 缺口 + 报告降级头 | 任务包 M2-6 明确要求「从 FAILED 改为转 FINALIZING」 |
| 幂等重入 | 第二次运行发 5 条复用事件 | ① 终态重入：0 执行 0 事件 0 账本；② 状态回退到 COLLECTING：3 条复用事件（scout/analyst/designer），critic 由决策直接消费 checkpoint | 「已完成节点不重跑、账本不增行」判据不变且更完整（补了终态短路） |
| 删 checkpoint 重跑 | 直接删 `plan` checkpoint 后重跑 | 同时把状态回退到 INIT（终态会短路） | 「删掉产出的节点重跑、其余复用」判据不变 |

### 主动砍掉（R-SIM-09）

- 不给 finalize 建 checkpoint —— 终态 `DONE` 已表达完成；final-report 重跑会整份覆盖，天然幂等。
- 不把 FINALIZING 做成 NodeDefinition —— 代码节点没有 LLM/tool 调用，走预算守卫与节点装配是多余抽象。
- 不做返工轮次的产物 diff / 版本对比 —— 历史文件（`prd-r{n}.md`、`review-r{n}.md`）已保留，diff 属 M3 评测需求。
- 不给 state 加"reworkCount" —— `round - 1` 就是返工次数，不存冗余状态。

### 验收证据

```
pnpm test      → Test Files 15 passed (15) / Tests 95 passed (95)
pnpm typecheck → $ tsc --noEmit（无诊断，EXIT=0）
pnpm lint      → $ eslint .（无告警，EXIT=0）
pnpm dev --dry-run --task-id m2-6-check --topic "洗衣凝珠在年轻家庭市场的产品机会"
               → taskId=m2-6-check state=DONE
               → final-report.md：状态 ok / 交付物清单 8 项全部"已产出" / 覆盖率 100.0% / 免责声明
               → ledger.jsonl 9 行（finalize 是代码节点，不产生账本行：账本行数 == 调用次数仍成立）
```

返工四组用例（`tests/rework.test.ts`）：

| 组 | 场景 | 断言 |
|---|---|---|
| ① | 评审一次通过 | round=1、无 REWORK 转移、designer/critic 各调 1 次、报告 ok |
| ② | 两轮返工后通过 | round=3、prd-r2/r3 与 review-r2/r3 齐备、REWORK 转移 2 次、第 2 轮 prompt 含 `[P0]`/location/suggestion |
| ③ | 两轮返工仍不过 | degraded=true、round=3、REWORK 仅 2 次、报告含"评审意见附录"与降级原因 |
| ④ | 返工中间态续跑 | Designer r2 复用（0 次调用）、Critic r2 补跑 1 次、账本只 +1 行、prd-r2.md 未被改写 |

---

## 包 M2-7：预算四步降级阶梯 + 演示（2026-11-18）

### 目标与白名单

- 目标：把「预算超限直接 FAILED」替换成架构 §9.2 的四步阶梯（模型降档 → 上下文截断 → 范围收缩 → 立即收尾），每步有函数与测试；80% 预警、100% 触发；任何降级落 `status: "degraded"` + `gaps[]`；plan.json 可覆盖节点预算但不得超全局硬上限（R-BUD-06）；回填 PLANNING 预算档。
- 白名单：`budget-guard.ts`（新）、`ledger.ts`、`constants.ts`、`types.ts`、`state-machine.ts`、`tests/`。
- 禁止项：不加生产环境开关制造"降级演示专用路径"；不改全局上限常量。

### 改动清单

| 文件 | 位置 | 说明 |
|---|---|---|
| `src/pipelines/rihua/budget-guard.ts` | 新增 200 行 | `evaluateBudget`（水位/等级）、四步各有函数：`applyModelDowngrade` / `truncateContext` / `shrinkScope` / `shouldFinishEarly`，外加编排函数 `applyBudgetLadder`、`describeDegradation`、`resolveBudgets`（plan 覆盖 + 全局钳制） |
| `src/pipelines/rihua/ledger.ts` | `budgets` 注入、`limitOf`/`usedOf`/`updateBudgets`、`isExhausted` 重写 | 节点预算可被 plan.json 覆盖；0 额度维度不参与水位，避免 0>=0 假超限 |
| `src/pipelines/rihua/constants.ts` | `BUDGET_WARNING_RATIO=0.8`、`CONTEXT_MAX_CHARS`、`SCOPE_MAX_ITEMS`；`plan` 预算档回填 | PLANNING 档定稿为 60k tokens / 1 tool / 3 LLM / 2min |
| `src/pipelines/rihua/types.ts` | `BudgetSchema`、`PlanBudgetSchema`、`ResearchPlan.budget?`；`EventName` 增 `budget.warning` | 契约只增不改；事件新类型用于 80% 预警 |
| `src/pipelines/rihua/state-machine.ts` | 预检守卫 2 重写 | 80% → 发 `budget.warning` 事件 + 记 gap 后继续；100% → 不再 FAILED，转 FINALIZING 降级收尾；每次迭代从 plan.json 刷新预算 |
| `src/pipelines/rihua/llm-node.ts` | 调用前过阶梯 | warning 时降档到 cheap（且不再为纠错重试升回 strong）、超长截断、给出 scopeLimit；预算耗尽返回 `degraded` 信封而不是抛错 |
| `nodes/{designer,analyst,critic}.ts` | 状态透传 | llm-node 返回 degraded 时节点状态同步 degraded，gaps 透传（R-BUD-05） |
| `tests/budget-guard.test.ts` | 新增 13 用例 | 四步各一条 + 80%/100% 阈值 + 水位维度 + 0 额度 + plan 覆盖钳制 + 80% 端到端（Designer 降档 cheap） |

### 关键决策

1. **阶梯是"预防"不是"事后补救"**：预算按累计用量算，100% 之后再降档没有意义（调用已被预扣拦下）。因此 80% 预警时就执行第 1/2/3 步以**避免**触顶；100% 只走第 4 步收尾。这条口径写进 `budget-guard.ts` 顶部注释与本文档。
2. **阈值来自常量**：0.8 / 上限 / 范围上限都在 `constants.ts`，逻辑里无裸数字（R-TYP-04）。
3. **plan.json 覆盖的钳制点只有一个**：`resolveBudgets` 把每个维度 `Math.min(覆盖值, 全局上限)`，全局常量本身从不参与合并（R-BUD-06）。
4. **降级可见性三层**：账本（调用照记）、事件（`budget.warning`）、产物（节点 status=degraded + final-report 状态头 degraded + 缺口清单）。
5. **演示不用开关**：用 plan 覆盖 / 预置账本行（"上次运行已消耗预算"的续跑场景）触发，不改生产代码路径。

### 主动砍掉（R-SIM-09）

- 不做阶梯第 3 步在 Analyst 的完整接线 —— 目前只有 Scout/Analyst 有"范围"概念，`scopeLimit` 已由 llm-node 返回，接线属 M3 评测优化时按需补；四步本身都有函数与测试，不缺代码路径。
- 不给 `wallclock` 加水位 —— 闸 4 已由状态机单独守卫（M2-6），重复计算只增加不一致风险。
- 不做预算历史曲线 / 预警阈值可配 —— 无消费方（面板属 M5）。

### 验收证据

```
pnpm test      → Test Files 16 passed (16) / Tests 108 passed (108)
pnpm typecheck → $ tsc --noEmit（无诊断，EXIT=0）
pnpm lint      → $ eslint .（无告警，EXIT=0）
```

**84%→100% 演示**（预置账本行模拟"上次运行已消耗"，非生产开关）：

| 演示 | 夹具 | 可见行为 |
|---|---|---|
| 80% 预警 | `tasks/m2-7-budget-80/ledger.jsonl` 预置 designer 用掉 120k/150k tokens | `events.jsonl` 出现 `budget.warning`（budget=true）+ `节点 designer 预算已用 80%（≥80% 预警）`；designer checkpoint `status=degraded`；`final-report.md` 状态头 `degraded`，缺口清单含「预算水位 80%（warning）」「降级阶梯 1：模型降档（strong → cheap）」 |
| 100% 耗尽 | `tasks/m2-7-budget-100/ledger.jsonl` 预置 designer 用掉 160k（107%） | `budget.warning`（budget=false）→ 转移 `DESIGNING→FINALIZING`；state `DONE` + `degraded:true`；报告缺口含「降级阶梯第 4 步立即收尾，跳过剩余节点」 |

（两次演示的 `pnpm dev --dry-run` 均在 1 秒内结束，未发起真实模型调用。）

---

## 包 M2-8：故障注入三项（2026-11-18）

### 目标与白名单

- 目标：断网（provider 请求失败）、空数据源（reviews.jsonl 为空）、工具超时（10s）——三者都产出带缺口声明的可用产物，绝不静默空返回（R-ERR-04）；LLM 失败按架构 §9.3 退避重试 ≤ 3 次（2s/4s/8s）。
- 白名单：`retry.ts`（新）、`models.ts`、`nodes/scout.ts`、`nodes/analyst.ts`、`tests/`。
- 禁止项：故障注入只走测试注入的 FakeProvider / FakeTool，不许为演示加环境变量开关；重试次数与退避序列必须可断言（用注入的 clock，不许 sleep 真等）。

### 改动清单

| 文件 | 位置 | 说明 |
|---|---|---|
| `src/pipelines/rihua/blackboard.ts` | `Clock.sleep(ms)` | 等待通过注入的时钟（生产 = setTimeout，测试 = 假时钟推进并记录退避序列） |
| `src/pipelines/rihua/retry.ts` | 新增 85 行 | `retryWithBackoff`（2s/4s/8s ≤3 次）、`withTimeout`、`callToolWithTimeout`（10s + 重试 1 次）、`TimeoutError` |
| `src/pipelines/rihua/constants.ts` | `LLM_RETRY_DELAYS_MS`、`TOOL_TIMEOUT_MS=10s`、`TOOL_RETRY_LIMIT=1` | 重试与超时参数集中一处（R-ERR-05） |
| `src/pipelines/rihua/llm-node.ts` | `callOnce` + `attempt` 拆分 | 每次调用各自预扣/回滚 → 每次重试独立落账本行（账本行数 == 调用次数）；重试耗尽返回 `degraded` 信封而非抛错 |
| `src/pipelines/rihua/nodes/scout.ts` | `executeListReviews` 异步化 + 超时兜底 | 工具超时 10s → 重试 1 次 → 仍失败记 gap（数据源标记不可用）并继续对话，不中断采集 |
| `tests/fault-injection.test.ts` | 新增 4 用例 | 断网退避序列与降级 / Analyst 断网仍出产物 / 空数据源 / 工具超时（vi.useFakeTimers 推进 20s，不真等） |
| `tests/helpers/clock.ts` | `sleep` 注入 | 记录退避序列（断言 `[2000,4000,8000]`） |
| `tests/llm-node.test.ts` | 1 条既有用例适配 | provider 抛错从「异常上抛」改为「退避 3 次后 degraded + 4 行 failed 审计」——这是 M2-8 的明确要求（R-ERR-04 不再抛裸异常） |

### 关键决策

1. **重试必须"每次调用一行账"**：把"预扣 + provider 调用"封装成 `callOnce`，退避重试重跑整个 `callOnce`；若在外层 reserve 一次再重试 provider，账本会少记 3 行，直接破坏裁决 #10 的判据。测试断言 4 次调用 → 4 行 ledger。
2. **超时用 `setTimeout` 而非 clock**：真实超时语义是"等待时长"，测试用 `vi.useFakeTimers` 接管，天然不真等；退避等待才走 `Clock.sleep`（架构 §9.3 要求可注入）。
3. **工具超时只作用于 MCP 类工具调用**：`save_batch` 是进程内纯函数，没有网络等待，加超时是防御过度（R-SIM-01）。
4. **降级去向统一**：断网重试耗尽 → 节点 `degraded`（有产物）而不是状态机 `FAILED`（无产物）；Analyst/Designer/Critic 已有降级分支直接复用。

### 主动砍掉（R-SIM-09）

- 不做"限流 429 的 Retry-After 解析" —— 当前 provider 只暴露异常消息，没有可读状态码；等真实出现 429 再按架构 §9.3 补，不预写解析。
- 不做工具超时的后台清理（AbortSignal）—— 工具是注入的纯函数，没有可取消的真实网络请求；等接入真实 MCP 时再加。
- 不加故障注入开关（禁止项）—— 全部通过测试注入的 FakeProvider / FakeTool 实现。

### 验收证据

```
pnpm test      → Test Files 17 passed (17) / Tests 112 passed (112)
pnpm typecheck → $ tsc --noEmit（无诊断，EXIT=0）
pnpm lint      → $ eslint .（无告警，EXIT=0）
```

三组故障用例（`tests/fault-injection.test.ts`）：

| 故障 | 注入方式 | 断言 |
|---|---|---|
| 断网 | FakeProvider 每次都抛 `网络不可达` | provider 被调 4 次；`clock.sleep` 记录 `[2000,4000,8000]`；状态 `degraded` + gaps 含「退避重试 3 次」；ledger 4 行全 failed；Analyst 场景下 `clusters.json` 与降级 `insights.md` 都存在 |
| 空数据源 | `reviews.jsonl` 为空 | provider 调用 0 次；状态 `degraded`；gaps 含「为空」；`clusters.json` 为 `[]`；`insights.md` 含「缺口清单」 |
| 工具超时 | FakeTool 返回永不 resolve 的 Promise + `vi.useFakeTimers` 推进 20s | gaps 含「list_reviews … 不可用」；状态 `degraded`；`reviews.jsonl` 仍落盘；全程无真实等待 |

---

## 包 M2-9：阶段门禁归档（2026-11-18）

### 目标与白名单

- 目标：产出 `docs/M2-gate-report.md`（七项 × 命令 × 输出 × 结论 + 偏差登记 + 白名单外修复表 + 签字栏留空）；`docs/adr/0001-blackboard-self-built.md`（背景 / 选项 / 决定 / 后果，裁决 #1）；同步 README 进度行与纪律 §12 的 M2 状态行（只写状态，不勾 checkbox）；契约变更按 R-DOC-02 同步文档。
- 白名单：`docs/M2-gate-report.md`（新）、`docs/adr/`（新）、`README.md`、`CODING-DISCIPLINE.md`（仅 §12 状态行与 §14 回填）、`AGENTS.md`（仅进度那一行）。
- 禁止项：不勾 M2 checkbox、不写"已通过"、不改 `docs/M1-gate-report.md`、不动 M3–M6 清单。

### 改动清单

| 文件 | 说明 |
|---|---|
| `docs/M2-gate-report.md` | 新：七项逐条证据（命令 → 关键输出）+ 总门禁 + 契约变更登记（10 项，全部只增不改）+ 偏差登记（#7/#10/#11/#12/#13/#14/#16 + 新增 #20/#21）+ 白名单外修复/自我批准扩包表 + M1 测试适配表 + 签字栏留空 |
| `docs/adr/0001-blackboard-self-built.md` | 新：背景（pi-durable 不存在）/ 三个选项 / 决定（自写 blackboard，pi-durable 只做薄适配）/ 后果 |
| `CODING-DISCIPLINE.md` | §12 M2 状态行（只写状态，未勾 checkbox）；§14 新增裁决 #20（账本 status 语义）、#21（返工轮次口径）；文首版本 v1.8 → v1.9 |
| `README.md` | 「当前进度」改为「M2 已完成七项自检（待人工签字）」，补 M2-7/8/9 三行，下一步指向 M2.5/M3 |
| `AGENTS.md` | 进度行同步为「M2 九包已完成七项自检、待签字」 |
| `docs/M2-worklog.md` | 本文件：补齐 M2-1～M2-9 全部过程记录 |

### 关键决策

1. **不写"已通过"、不勾 checkbox**：签字是人工动作（任务包禁止项）。报告只列可复核证据与"达成/未达成"的状态判断，签字栏留空。
2. **裁决 #20/#21 回填纪律**：M2-1 的账本 status 口径与 M2-6 的返工轮次口径是跨包影响的全局约定，写进 §14 而不是散落在 worklog 里，避免后续包各自解释。
3. **外部既有改动一并提交**：工作树里存在会话外产生的工作树（纪律 v1.8 记忆纪律、蓝图 §3.5、架构 §8.3–8.5、ADR 0002、M2-kickoff-prompt 存档），M2-9 的「git status 干净」门禁要求把它们一并入库；提交信息单独说明来源，不改其内容。

### 主动砍掉（R-SIM-09）

- 不做 M2.5 记忆层代码 —— 它是独立子阶段（纪律 §12 M2.5），本阶段只保留规划文档与 ADR。
- 不写评测/对比数字 —— 属 M3（R-TST-05：报告数字必须来自 ledger 或复算脚本）。
- 不迁移根目录两份设计文档 —— 裁决 #9：M6 统一迁移。

### 验收证据

```
pnpm test      → Test Files 17 passed (17) / Tests 112 passed (112)
pnpm typecheck → $ tsc --noEmit（无诊断，EXIT=0）
pnpm lint      → $ eslint .（无告警，EXIT=0）
pnpm dev --dry-run --task-id m2-gate-check --topic "洗衣凝珠在年轻家庭市场的产品机会"
               → taskId=m2-gate-check state=DONE
               → tasks/m2-gate-check/ 11 个产物 + final-report.md；ledger 9 行；events 7 条转移
git status     → 干净
```

### 遗留（进入 M2.5 / M3 前）

| 遗留 | 归属 |
|---|---|
| M2 七项 checkbox 与签字 | 人工 |
| M2.5 记忆层（工作记忆 + 长期记忆 + 审计） | M2.5 阶段五个包 |
| 真实模型全链跑一次（¥0.1 量级）与成本数字 | 需用户批准后执行，用于 M3 报告 |
| 三档评测（A/B/C）+ golden 集 | M3 |
