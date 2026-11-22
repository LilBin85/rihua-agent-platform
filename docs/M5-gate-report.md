# M5 阶段门禁报告（澄清 / 自纠错 / 口径裁决 + panel）

> 状态：**已通过（2026-11-20，用户会话内确认签字）**。门禁 checkbox 已同步 `CODING-DISCIPLINE.md` v1.15（M5 五项）。
> 依据：CODING-DISCIPLINE.md §12「M5」、docs/platform-blueprint.md §1 / §4.1 / §5、docs/rihua-agent-architecture.md §8.1。
> 任务包四段式与执行结果见 [M5-task-packages.md](M5-task-packages.md)；面板架构取舍见 [ADR 0003](adr/0003-panel-read-only-sse.md)。

## 0. 一句话结论

两条流水线共用同一套澄清契约（**出选项而非瞎猜**）；chatbi 的结果校验由代码判定并可在 **≤3 轮**内带着结构化问题自纠错；**同一业务词对应多个指标口径时输出裁决建议 + 审计记录**；新增只读观测面板（React 19 + Vite + SSE），只消费任务事件流与账本，**不 import 任何流水线**。`pnpm test` **206 全绿**，`pnpm eval:chatbi --dry-run` 仍 **50/50**，A/C 评测打分无回归。

## 后续勘误（2026-11-21，ADR 0007）

本报告 §1 第 2 项、§2 中 2026 年查询示例及 §3 的历史说明，记录的是 M5 签字时的实现：未来日期查询曾自动收紧到最近可查区间。该行为会改变用户指定的统计口径，现已由 [ADR 0007](adr/0007-chatbi-date-scope.md) 取代：当前实现保留原请求区间，返回无数据与数据截止日；对明确的整年问题，面板提供由用户主动触发的改查入口。原验收记录保留作历史，不代表当前行为。

当前行为的回归证据：`tests/chatbi-self-correct.test.ts`、`tests/panel-story.test.ts`；运行命令见 ADR 0007。此变更修正用户语义边界，不改变 M5 已通过的历史门禁结论。

## 1. 门禁清单逐项证据

| # | 门禁项 | 证据 |
|---|---|---|
| 1 | CLARIFYING 在两条流水线共用（`core/clarify.ts`），出选项而非瞎猜 | 契约与渲染 `src/core/clarify.ts`；rihua：`pipelines/rihua/clarify.ts` 用代码判定命题缺品类 → `plan.json` 澄清形态 → 状态机 `CLARIFYING`（终态），`pnpm dev --dry-run --topic "帮我做个市场调研"` 输出 3 个候选品类；chatbi：`buildClarification` 改用 core 契约，多口径词低置信时 `CLARIFYING` 且选项为候选指标。测试 `tests/clarify.test.ts`、`tests/rihua-clarify.test.ts`、`tests/chatbi-arbitrate.test.ts` |
| 2 | SELF_CORRECT ≤3 轮，校验项（行数/量纲/同环比突变）由代码判定 | `validateQueryResult` 输出结构化 `issues[{code,location,suggestion,correctable}]`（empty_result / null_values / unit_mismatch / growth_jump，阈值集中在 `CHATBI_GROWTH_JUMP_RATIO`）；状态机 `VALIDATING → SELF_CORRECT → QUERYING`，≤3 轮、同类问题重复即停、不可纠正直接降级；`pnpm chatbi --ask "2026年洗衣凝珠销量是多少" --dry-run` 1 轮纠正后 `DONE/ok` 且答案含「自纠错记录」；测试 `tests/chatbi-self-correct.test.ts`（4 用例，含 3 轮上限与提前停止） |
| 3 | 口径裁决输出裁决建议 + 审计记录 | 指标 YAML 增 `aliases`（口径真源仍在 YAML，不进 prompt）；代码算候选（命中 ≥2 个认证指标）→ 单次 LLM 裁决（schema 用候选名做 enum，模型不能发明指标）→ 落 `tasks/<id>/arbitration/arbitration.json`（候选/选择/置信度/理由/备选/时间/档位）并发 `caliber.arbitrated` 事件；答案新增「口径与裁决」段。`pnpm chatbi --ask "2025年洗衣凝珠卖了多少钱" --dry-run` → 选 `gmv`（0.85）并 DONE；`--ask "2025年洗衣凝珠卖了多少"` → 建议澄清。测试 `tests/chatbi-arbitrate.test.ts`（6 用例） |
| 4 | panel 只消费事件流（SSE），不依赖 `pipelines/`（R-LAY-03） | 读模型 `src/core/inspect.ts`（state/events/ledger 只读、坏行计数）；`src/panel/server.ts` 仅 `node:http`（`/api/tasks`、`/api/tasks/:id`、`/api/tasks/:id/stream` SSE、`/api/tasks/:id/artifact`、静态 dist）。`grep` 面板 import 仅 `core/` + node/react：无 `pipelines/`、`mcp/`、`evals/`；测试 `tests/panel-server.test.ts`（6 用例，含 SSE 追加事件后推新帧、路径穿越拒绝）；ADR 0003 记录"单包 + 文件尾随 SSE"取舍 |
| 5 | 面板可见：节点输入输出、预算余量、当前轮次、路由决策理由 | 快照字段：`pipeline/input/state/round/degraded/gaps/events/nodes/usage/globalUsage/globalBudget/artifacts`；节点卡片显示输入（任务输入 + 上游产物）与输出（产物预览 + usage）；预算条用 `state.budgets`（上限）+ `ledger.jsonl`（用量）；转移时间线显示 `from → to` + `reason` + `guards`（未过守卫高亮）= 面板上的决策理由，口径裁决另有 `caliber.arbitrated` 事件。`pnpm panel:build` 成功；`curl /api/tasks`、`/api/tasks/<id>`、SSE 首帧均返回真实数据 |

## 2. 命令证据

```
$ pnpm typecheck && pnpm test && pnpm lint
Test Files  34 passed (34)
     Tests  206 passed (206)

$ pnpm dev --dry-run --topic "帮我做个市场调研"
taskId=帮我做个市场调研-52ddc22f state=CLARIFYING
1. **洗衣凝珠**（category-1）… 2. **洗衣液**（category-2）… 3. **衣物柔顺剂**（category-3）…

$ pnpm dev --dry-run --topic "洗衣凝珠在年轻家庭市场的产品机会" --task-id m5-demo-rihua
taskId=m5-demo-rihua state=DONE
（state.json：pipeline=rihua、input=命题、budgets 已落盘，面板可算预算余量）

$ pnpm chatbi --ask "2025年洗衣凝珠卖了多少钱" --dry-run --task-id m5-demo-chatbi-arb
taskId=m5-demo-chatbi-arb state=DONE status=ok
（answer.md 含「口径与裁决」；arbitration/arbitration.json：decision=proceed、chosen=gmv、alternatives=[units_sold]）

$ pnpm chatbi --ask "2025年洗衣凝珠卖了多少" --dry-run --task-id m5-demo-chatbi-clarify
taskId=m5-demo-chatbi-clarify state=CLARIFYING status=clarifying
（clarification.options = 【gmv 成交总额 / units_sold 销量】，reason=口径裁决建议澄清）

$ pnpm chatbi --ask "2026年洗衣凝珠销量是多少" --dry-run --task-id m5-demo-chatbi-sc
taskId=m5-demo-chatbi-sc state=DONE status=ok
（events：VALIDATING→SELF_CORRECT→QUERYING；validation.json attempt=2；answer.md 含「自纠错记录 1/3」）

$ pnpm chatbi --ask "2025年西南地区洗衣凝珠销量是多少" --dry-run --task-id m5-demo-chatbi-deny
taskId=m5-demo-chatbi-deny state=DENIED status=denied

$ pnpm eval:chatbi --dry-run
| answer | 31 | 31 | 100% |
| clarify | 9 | 9 | 100% |
| deny | 5 | 5 | 100% |
| empty | 5 | 5 | 100% |
| 合计 | 50 | 50 | 100% |

$ pnpm eval:compare --score-only
| A | DONE | 6 | 100.0% | 12/12 | 35963 | 0.0570 | 3 | 3 | 224895 | 0 |
| C | DONE | 6 | 100.0% | 12/12 | 80158 | 0.1668 | 9 | 2 | 973489 | 0 |

$ pnpm panel:build
src/panel/dist/index.html                   0.41 kB
src/panel/dist/assets/index-*.css           3.05 kB
src/panel/dist/assets/index-*.js          226.07 kB

$ pnpm panel   # http://127.0.0.1:4321
$ curl -s http://127.0.0.1:4321/api/tasks
[{"taskId":"m5-demo-chatbi-deny","pipeline":"chatbi","input":"2025年西南地区洗衣凝珠销量是多少","state":"DENIED",
  "round":null,"degraded":false,...}]
$ curl -s -N --max-time 2 http://127.0.0.1:4321/api/tasks/m5-demo-chatbi-arb/stream
data: {"taskId":"m5-demo-chatbi-arb","pipeline":"chatbi","input":"2025年洗衣凝珠卖了多少钱","state":"DONE",
  "events":[{"v":1,"ts":...}]}   ← 1 帧快照

$ # 依赖方向（R-LAY-09）
$ grep -E "^import .*(pipelines|mcp|evals)" src/panel/*.ts src/panel/ui/*.ts src/panel/ui/*.tsx
（空）
$ # core 零业务词（R-LAY-01）
$ grep -E "洗衣|评论|PRD|指标|GMV|品类" src/core/*.ts
（空）
```

## 3. 交付说明三栏（R-FLOW-07 / R-SIM-09）

### 已改

- **core（M5-1）**：`core/clarify.ts`（共用澄清契约 + 渲染）；`core/inspect.ts`（任务列表/快照/产物读模型，坏行跳过并计数、路径穿越拒绝）；`TaskState` 只增 `pipeline` / `input` / `budgets`；`EventName` 只增 `caliber.arbitrated`；`Blackboard.initState(taskId, {pipeline,input})`、`saveBudgets()`。
- **rihua（M5-2）**：`clarify.ts` 代码判定命题缺品类；Plan 节点命中歧义时不调模型、`plan.json` 承载澄清形态；状态机识别后转 `CLARIFYING`（终态）；CLI 打印候选选项。
- **chatbi 口径裁决（M5-3）**：语义层指标增 `aliases`（schema/model/data-source 贯通）；`arbitrate.ts` 候选集与规则、`nodes/arbitrate.ts` 单次 LLM 裁决 + 审计落盘 + `caliber.arbitrated` 事件；答案增「口径与裁决」段；CLARIFYING 改用 core 共用契约。
- **chatbi 自纠错（M5-4）**：`validateQueryResult` 结构化 issues（行数/空值/量纲/同环比突变，correctable 由代码判定）；`runQueryAgent` 支持注入纠正指令；状态机 `SELF_CORRECT` 循环（≤3 轮、同类提前停止、达上限降级）；`result.selfCorrection` 与答案「自纠错记录」。
- **面板（M5-5/6）**：`src/panel/server.ts`（node:http + SSE + 静态托管 + 产物接口）；`src/panel/ui/**`（React 19 + Vite，任务列表 / 状态头 / 预算条 / 转移时间线 / 节点卡片 / 产物预览）；`package.json` 增 `panel` / `panel:build`；tsconfig / eslint / .gitignore 适配。
- **测试与文档**：新增 `tests/{clarify,inspect,rihua-clarify,chatbi-arbitrate,chatbi-self-correct,panel-server}.test.ts`；`docs/M5-task-packages.md`、本报告、ADR 0003、README 进度与命令、蓝图 §5 的 M5 落地口径。

### 发现未改（只报告）

- **M3 遗留**：Analyst 聚类摘要的低频高严重度通道仍未做（不属 M5 包，按 R-FLOW-03 只报告）。
- **50 题题集未覆盖"多口径裁决"题**：R-TST-04 禁止为迁就实现改题集；裁决能力目前由 6 个单测 + CLI 场景证明。若验收人要求把裁决题纳入 50 题，需批准后单独立项。
- **真实模型跑批仍未执行**：沿用 M4 验收人决定（dry-run 50/50 作为首跑证据，`--real` 入口保留）。
- **`src/index.ts` 的 `createDwToolset` 仍在装配层入口**：M5 面板不 import pipelines，确实只有 1 个调用方，按 R-SIM-03 不抽。
- **旧任务无 `pipeline`/`input`/`budgets`**：只增不改导致历史任务面板显示"未标注 / 无上限记录"；不回填历史 state.json（写历史运行产物属篡改）。

### 砍过什么（主动放弃）

- **不做应用级意图路由（`core/routing.ts`）**：面板三个页面是显式入口、不经过路由（蓝图 §4.1 原文）；提前做要同时改状态机入口、事件语义与 30 题 route 集。门禁的"路由决策理由"由状态转移 `reason`/`guards` 与口径裁决理由满足；真有需求时独立任务包。
- **不做 pnpm workspace 拆分**：裁决 #15 第二句"先出现 HTTP 接口需求就先加接口、不先拆目录"；拆分的真实收益（独立进程/发布）当前不存在，理由记入 ADR 0003。
- **不做 CLARIFYING 的交互式回填/续跑**：门禁只要求"出选项而非瞎猜"；回填需要 CLI 交互与重入语义，无真实消费方（R-SIM-01）。
- **不给 chatbi 加 `ARBITRATING` 状态**：裁决发生在 `METRIC_MATCHING` 内，用事件 + reason 表达即可；多一个状态就多一条转移与一套测试（R-SIM-05）。
- **规则裁决只服务 dry-run**：生产路径一律走 LLM 裁决；不把"关键词排他"当生产口径判断，也不加"规则/LLM 可切换"开关（R-SIM-02）。
- **自纠错不改写用户语义**：只纠正"未来时间窗 / 量纲异常 / 同环比突变"等可确定问题；历史区间确实无数据（如 2023 年）不重查、直接降级作答。
- **面板不做引用覆盖率 / 评测数据 / 成本曲线可视化**：非 M5 门禁项，先保证门禁四项可见（列表见任务包"不做清单"）。

## 4. 偏差与已知限制

| 项 | 说明 | 影响 |
|---|---|---|
| 澄清选项契约破坏性变更 | chatbi `result.json` 的 `clarification.options` 从 `string[]` 改为 core 共用契约的对象数组 | 同轮更新测试、评测与文档（R-TYP-06）；50 题分类通过率不变（clarify 9/9） |
| `plan.json` 双形态 | rihua 的 `plan.json` 可为 plan 或 clarification（union schema） | checkpoint 路径与续跑语义不变；下游按 union 解析（当前只有状态机与 CLI/面板读取） |
| dry-run 与真实模型差异 | dry-run 的裁决用规则、自纠错只修时间窗；真实模型走 LLM 裁决与提示词纠正 | 门禁证据为确定性链路；真实语义质量仍需一轮真实跑批（沿用 M4 决定） |
| 面板实时性 | SSE 1 秒轮询文件变化（Windows 上 fs.watch 不可靠） | 不是亚秒级；演示与排障足够 |
| 面板无鉴权 | 绑定 `127.0.0.1`，本地单用户 | 不暴露到局域网；远程访问需另立项（含鉴权） |
| 新增依赖 | react 19.3.1 / react-dom 19.3.1 / vite 8.3.8 / @vitejs/plugin-react 6.3.0 + @types | 属蓝图 §3.1 定案技术栈；精确锁版本，lockfile 已提交 |

## 7. 验收整改轮（2026-11-19，用户验收反馈驱动）

> 门禁签字前，验收人对首版面板提出三点：① 很多地方看不懂；② 无法发起新任务；③ 数据中台无处查看。整改依据见 [ADR 0003 修订](adr/0003-panel-read-only-sse.md)（调研：观远/网易 ChatBI、Databricks Genie、Langfuse trace 最佳实践、dbt/Cube 指标目录）。

| 反馈 | 整改 | 证据 |
|---|---|---|
| 无法发起任务 | 面板升级为工作台：智能问数/产品调研两页为对话主入口（示例问法一键发送、演示模式默认勾选零成本）；后端 `POST /api/dispatch` spawn CLI 子进程（参数数组传参无注入面，仍不 import pipelines） | E2E：HTTP 发起 `"2025年各区域销量是多少"` → `taskId=…-a35fe1c8`，SSE 跟踪至 `DONE`（events=6）；`tests/panel-server.test.ts` 发起用例（空输入 400） |
| 看不懂 | 时间线改中文叙事（"理解问题 → 匹配口径 → 口径裁决 → 查询数据 → 自我纠错 → 生成答案"）；节点卡片显示人类可读摘要与开销，原始 JSON 收进点击展开；chatbi 答案 = 结论数字 + 结果表 + "这个数字怎么算的？"折叠口径说明 + "查看完整执行过程"入口 | `src/panel/ui/story.ts`（契约→叙事翻译层）；构建产物 `index-CUSI11Ek.js` |
| 数据中台无处查看 | 新增"数据中台"视图：认证指标卡片（定义/表达式/单位/别名/认证状态）、角色数据权限（含"编译期拒绝"说明）、数仓六表行数与数据时间范围、模拟数据声明 | E2E：`/api/data-platform` 返回 `metrics=7, roles=1, synthetic=true, fact_sales=40936, range=2024-01-01~2025-12-31` |
| 澄清交互是死胡同 | CLARIFYING 时在对话里出**可点选项按钮**，点击即按该口径重新发起新问题 | `Clarify` 组件 + `dispatchTask` 重发；`pnpm chatbi --ask "2025年洗衣凝珠卖了多少"` 场景对应 |

整改后回归：`pnpm typecheck / test / lint` 全绿（**208 用例 / 34 文件**），`panel:build` 成功。

## 7.1 交互整改第二轮（2026-11-19，用户验收反馈驱动）

> 反馈：① 历史问答应做成侧边栏（Claude Code 式）；② 问数与调研应合并为一个工作区；③ 执行步骤应像成熟 agent 一样"小子浅浅"地内嵌在聊天内容上。风格按极简编辑式规范（暖白底 / 1px 边框 / 低饱和语义色 / 无重阴影）重做。

| 反馈 | 整改 |
|---|---|
| 历史问答做成侧边栏 | 左侧会话栏：全部/问数/调研过滤，会话项=类型标记+问题+状态徽章；"+ 新对话"按钮回空态 |
| 问数与调研合并 | 单一对话工作区：输入框自动按选中会话的类型（或新对话默认问数）发对应流水线；示例问法随类型切换 |
| 步骤"小子浅浅"显示 | `StepFlow/StepLine`：事件翻译为 12px 灰字步骤行（阶段+一句话+时间）嵌在聊天下方，进行中的步骤带动画省略号；产物可点"查看"展开；答案/报告/澄清卡片仍是大块内容 |

交互层证据：构建产物 `index-BtdyBM4B.js`；E2E 复测 HTTP 发起 `"2025年华北销量是多少"` → SSE 跟踪 → `DONE`（events=6）；`pnpm test` 208 全绿、lint/typecheck 全绿。

## 7.2 视觉与文案整改（2026-11-19，第三轮）

> 反馈：「感觉不对但说不出来」。用选择题收敛成 5 个可执行项 + 1 条关键线报：**"页面里有很多英文，看起来像是数据库字段"**。定位：`event.reason` 是给开发看的（`按指标 units_sold 查询`、`校验未通过（empty_result）`），而 UI 直接把 reason 原文上屏；答案又只有一张小表格，没有"结论"的分量。

| 反馈 | 整改 |
|---|---|
| 页面里很多英文/像数据库字段 | 新增展示层翻译：`labels.ts`（指标/维度/单位/表名词表）+ `story.ts` 的 `humanize()`（工程短语→日常说法、校验错误码→人话、未知标识→中性词）。**12 个用例**把"英文不上屏"变成回归断言（`tests/panel-labels.test.ts`） |
| 答案卡不够像「结论」 | 结论块去卡片化：衬线体大数字（46px）+ 小字号 eyebrow（指标·区间）+ 环比趋势色 + 无竖线数据表；技术细节（表达式、原始 JSON、字段名）全部收进「这个数字怎么来的」折叠 |
| 配色不舒服 | 换暖纸色板（`#faf9f5` 底 / 墨黑三阶 / **唯一强调色赭红 `#b0563c`**，替换掉原来的蓝色系 AI 感），语义色只做小面积（状态点、趋势、徽章） |
| 字号与层级 | 建立三级层级：衬线大标题（34/25/46px 数字）→ 正文 14.5px → 元信息 11.5–12.5px；`h1` 只在空态与数据中台出现，正文流里不再有抢戏的大标题 |
| 侧边栏 / 布局 | 侧栏收窄到 248px、暖灰底无卡片；导航合并为四个入口（全部对话 / 数据问答 / 产品调研 / 数据中台）；会话项改为「状态点 + 单行标题 + 类型」三列 |
| 整体像半成品 | 补空态（一句陈述 + 示例按钮）、加载态（步骤行呼吸点）、错误态（inline caution）、`@media` 移动端降级；用户提问改为衬线大标题而非气泡 |

实现证据：`src/panel/ui/labels.ts`（新增，词表 + 数值格式化）、`src/panel/ui/story.ts`（`humanize()` + 短语表）、`styles.css`（全量重写，暖纸色板 + 衬线数字）、`tests/panel-labels.test.ts`（12 用例全绿）；`pnpm test` **220 用例**全绿，`pnpm panel:build` 成功。

## 7.3 数据中台补全 + 会话删除 + 模式标识（2026-11-19，第四轮）

> 反馈：① 数据中台可见的东西少了；② 为什么没有删除会话；③ 演示模式与真实模式输出有什么区别。

调研参照阿里云 Dataphin 的[指标资产详情页](https://help.aliyun.com/zh/dataphin/fullmanaged/user-guide/view-indicator-asset-details)（指标口径/业务属性/技术属性/血缘/质量概况/用数统计）与数据治理八项工作（[ThinkingAI](https://www.thinkingai.cn/blog/data-middle-platform-data-governance/)：元数据与血缘、数据标准、指标、质量、安全与权限、资产目录）。

| 反馈 | 整改 | 证据 |
|---|---|---|
| 数据中台太少 | 指标卡补**血缘**（所属事实表 + 表达式用到的物理列 + 分组维度及其维表）、时间行为（时间字段/粒度/默认粒度）；新增**指标使用情况**（从各任务 `answer/result.json` 真实统计口径被问次数，非手填）；数据仓库从"只有行数"升级为**可展开的表卡**：字段清单（`DESCRIBE`）、前 3 行样例、关键度量列空值率（数据质量） | E2E：`metrics=7 dims=5 tables=6`；gmv 血缘 `fact_sales / revenue / date_key`；fact_sales `rows=40936 cols=7 sample=3 nullRate=revenue:0`；热度 `units_sold=8, gmv=3` |
| 没有删除会话 | 侧栏会话行加 ×，两步确认（× → 行内"删除/取消"）；后端 `DELETE /api/tasks/:taskId`，边界校验（拒 `_memory`/分隔符/`..`/非直接子级），并**手写递归删除**而非 `fs.rmSync` | E2E：两个中文命名任务目录删除后 `existsAfter=False`；`tests/panel-server.test.ts` 新增 3 用例（真删除/越权拒绝/保留目录拒绝） |
| 演示 vs 真实模式 | UI 在结论上方加模式标识（`演示` / `模型`），依据账本 tokens 判定（演示 provider 零 token，账本是唯一事实源，无需新增字段）；文档写明两者**数字相同、只差在理解问题那一层** | `AnswerCard` 的 `isDemo`；答案卡渲染 `.mode-tag` |

**踩坑与修法（实测证据）**：本机 Node 24 + Windows 对含中文的路径执行 `fs.rmSync(path, {recursive:true})` **静默失败**——不抛错、目录仍在（`deleted: false`），加 `maxRetries` 仍无效；taskId 由命题派生几乎必含中文，因此删除改用 lstat + readdir + unlink/rmdir 手写递归（实测 `exists: false`）。注释已写进 `workbench.ts` 的 `removeDirRecursive`。

回归：`pnpm test` **223 用例 / 35 文件**全绿，`pnpm typecheck / lint` 全绿，`panel:build` 成功；数仓统计加 30s 缓存（此前单次请求约 4.5s）。

## 7.4 缺陷修复：chatbi 澄清/答案渲染不出来（2026-11-19，第五轮）

> 用户实测报告：问「洗衣凝珠在年轻家庭中的机会」后「卡住不动」，页面只有 3 行步骤、没有任何可操作内容。

**根因（面板缺陷，非流水线缺陷）**：`AnswerCard` 与澄清选项都通过 `snapshot.nodes.find(node === 'answer')` 定位产物，而 `snapshot.nodes` 来自 `state.checkpoints`——**chatbi 是线性流程，从不写 checkpoint**（`checkpoints = {}`）。于是：

- 澄清选项读不到 → 页面没有任何可点内容（表现为"卡住"）；
- DONE 状态的答案卡也读不到 → chatbi 所有回答都不显示答案卡。

实测该任务：`state=CLARIFYING pipeline=chatbi nodes=0 events=3`，但 `answer/result.json` 里有 4 个候选口径（gmv/units_sold/order_count/avg_order_value）——数据一直在，是面板找错了位置。

**修法**：新增 `answerCandidates(nodes)`（`src/panel/ui/story.ts`）返回候选路径数组——checkpoint 有 answer 节点时优先用它，否则回落到 chatbi 的固定位置 `answer/result.json` / `answer/answer.md`；`fetchFirstArtifact()`（`api.ts`）按序试探取第一个存在的产物。`tests/panel-artifact-path.test.ts`（3 用例）直接用同一个函数断言，规则若退回"只信 checkpoint"会立刻变红。

**同轮修正**：「新建对话」的默认类型是问数据，但空态**只列了问数示例、没有调研入口**（用户提问中确认）。现在空态分两组示例（问数据 / 做调研，点击即按对应流水线发起），输入区加类型选择器（默认「问数据」，可在发起前切换）。

回归：`pnpm test` **226 用例 / 36 文件**全绿，`pnpm typecheck / lint` 全绿，`panel:build` 成功。

## 7.5 缺陷修复：进度"一顿一顿"与"点了没反应"（2026-11-19，第六轮）

> 用户实测：① 点示例后等一会儿，侧栏突然多出会话框，然后结果**一次性全部砸出来**，没有平滑感；② 再次新建会话点击调研示例，**很久没反应**。

实测时序（`rihua` dry-run）：`dispatch` 55ms 返回 → 任务目录 **1133ms** 后才出现 → 约 3s 到 `DONE`。所以"慢"不是任务慢，而是**等待期间界面无任何信号 + 连接静默失败**。四处缺陷同时存在：

| # | 缺陷 | 后果 | 修法 |
|---|---|---|---|
| 1 | 任务目录未出现时 `/stream` 直接回 **404** | `EventSource` 收到错误**永久断开**，后续所有进度丢失，直到列表轮询触发重渲染才一次性补上全部结果 | 服务端挂起连接等目录出现（上限 30s，超时发 `timeout` 事件后断开）；任务不见了也不再用 404 打断连接 |
| 2 | `useEffect` 依赖 `[session]` 对象 | 列表每 4s 轮询产生新对象 → **SSE 被反复关闭重建**，进度看起来一跳一跳 | 依赖改为 `[sessionId]` 原始值 |
| 3 | SSE 无重连 | 服务端重启/连接被断后页面永久停在旧状态 | `onerror` → 1.5s 后自动重连（`closed` 标记防泄漏） |
| 4 | 服务端 `res.writeHead` 后不写任何字节 | 客户端连"连接已建立"都感知不到（`fetch` 卡在等响应头） | 立即写一条 SSE 注释帧 `: connected`（规范内的 heartbeat） |
| 5 | 点击后无即时反馈 | 55ms 的 `dispatch` 与 1.1s 的目录创建之间是空白，用户以为没反应 | 本地乐观占位 `pending`：「正在启动调研流水线：采集评论 → 分析洞察 → 设计方案 → 专家评审」；真实快照到达即撤除 |
| 6 | 侧栏只在 4s 轮询时刷新 | 新会话"突然冒出来" | `refreshTasks()`：发起/删除后立即刷新列表 |

顺带修掉一个服务端隐患：`stop()` 被 `req.close` 与 `res.close` 各触发一次，重复 `res.end()` 会抛 `ERR_STREAM_WRITE_AFTER_END`，已加 `stopped` 幂等标记。

E2E 验证：dispatch 后立刻挂 SSE，收到 **2 个 data 帧**（旧实现 0 帧——直接 404 断开），确认进度是增量推送而非一次性。`tests/panel-server.test.ts` 新增用例「任务目录还没出现时挂起等待，出现后推首帧（不能 404）」直接锁定该回归。

回归：`pnpm test` **227 用例 / 36 文件**全绿，`pnpm typecheck / lint` 全绿，`panel:build` 成功。

## 7.6 数据中台图表化与表格中文化（2026-11-19，第七轮）

> 反馈：① 数据中台的数据展示能不能用中文表格；② 再添加一点六维图或几维图或折线图对比。

| 反馈 | 整改 | 证据 |
|---|---|---|
| 中文表格 | 数仓样例表头由物理列名（`date_key/product_key/revenue…`）改为中文（日期/产品编号/成交额…），编号与日期原样、金额带 ¥、计数带千分位；「字段」清单改为"中文名 + 物理名（缩小淡化）+ 类型"；指标卡的「计算依据/可按…拆分」全部中文化；单位按口径描述取**真实单位**（`count` 只是类型：订单量显示"单"、评论数显示"条"，原实现一律显示"件"） | `src/panel/ui/labels.ts`（`COLUMN_NAMES`/`columnName`/`formatCell`/`unitOfMetric`）；E2E：表头「日期/产品编号/区域编号/渠道编号/销量/成交额/订单量」，订单量单位"单" |
| 六维图/折线对比 | 新增「数据概览」区块：**六维雷达**（成交总额/销量/订单量/客单价/评论数/平均评分 × 品类两序列）+ **12 个月成交额折线**（按品类对比）；驱动数据来自新只读聚合 `readDataOverview()`，口径取自语义层 YAML、范围取自角色 scope、窗口取 `dim_date` 最近 12 个月（两图同窗口） | `GET /api/data-platform` 新增 `overview`：`scopeNote=统计范围＝角色权限范围：区域 华东/华南/华北，品类 洗衣凝珠/洗衣液；时间窗 2025-01-01 至 2025-12-31`；`radar.dimensions=6`、`radar.series=2`、`trend.periods=12`（`2025-01`…`2025-12`）；雷达值 `洗衣凝珠=[58244280, 760567, 432000, 134.8, 41841, 4.12]`、`洗衣液=[17033540, 310074, 176890, 96.3, 17074, 4.44]` |
| 不引图表库 | 雷达/折线都是手写 SVG：几何放 `chart-math.ts`（纯函数、可单测），渲染放 `charts.tsx`；**未新增任何 npm 依赖**（R-SIM-07） | `package.json` diff 为空；`tests/panel-chart-math.test.ts`（9 用例） |

**几个刻意的取舍**

- **差评率不进雷达**：它"越低越好"，和其余五项"越高越好"混在一张雷达图里必然被读反，因此只用 6 项同向指标；差评率仍在指标字典与问数里照常可查。
- **归一化放前端、统计范围随图展示**：后端只回原始值与单位（不加工数字），前端按"每个指标在品类间的最大值"归一化到 0–100；图下两行脚注写明"只表示结构强弱，不是绝对值"与统计范围——图不能比数字更有说服力。
- **展示聚合不复刻编译器**：`readDataOverview()` 只做「按一个维度 GROUP BY 一个指标」，join/时间列/表达式全部读 YAML，且过滤条件原样取角色 scope；问数仍只走 `mcp/dw` 编译器，不存在第二条取数通道（R-LAY-09 未被打破，见 ADR 0003 修订 4）。

**本轮抓到的两个真 bug（都是截图才暴露的）**

1. **日期被渲染成 `[object Object]`**：`workbench.plain()` 只处理了 `Date` 与 `BigInt`，而 DuckDB 的 `DATE` 列是 `DuckDBDateValue` 包装对象（`{days: 19723}`），JSON 化后前端只能打印 `[object Object]`。修法：对象型返回值取 `String(value)`（已是 ISO 日期）。回归锚点：`tests/panel-server.test.ts` 断言样例 `date_key` 匹配 `^\d{4}-\d{2}-\d{2}$` 且序列化后不含 `[object`。
2. **12 个月时间窗起点算错**：`Date.UTC(年, 月-11, 日)` 保留原日号，`2025-12-31` 会得到 `2025-01-31`，静默丢掉 1 月前 30 天。修法：回退后**对齐到月初**。该 bug 由 `tests/panel-overview.test.ts` 的时间窗断言抓出（先红后绿）。

另修掉一个可读性问题：折线轴标签原用完整金额（`¥10,000,000`）在窄列被截断，改为 `formatAxis()` 的万/亿紧凑写法；雷达画布由正方形改为 380×300 横版，否则两侧中文轴标签被裁。

回归：`pnpm test` **243 用例 / 38 文件**全绿（新增 `panel-chart-math` 9 例、`panel-overview` 3 例、`panel-labels` +3 例、`panel-server` +2 条断言），`pnpm typecheck / lint` 全绿，`pnpm panel:build` 成功。

截图（Playwright + 本机 Edge，1440×950）：

| 截图 | 内容 |
|---|---|
| [m5-data-center-charts.png](images/m5-data-center-charts.png) | 六维雷达（成交总额/销量/订单量/客单价/评论数/平均评分 × 洗衣凝珠/洗衣液）+ 成交总额 12 个月折线（按品类），图下带归一化说明与统计范围 |
| [m5-data-center-table.png](images/m5-data-center-table.png) | 数仓表卡：中文表头样例（日期/产品编号/区域编号/渠道编号/销量/成交额/订单量）+ 字段清单（中文名 + 物理名 + 类型） |

> 沙箱说明：本会话的 DSH 沙箱禁止 `spawn` 管道，`pnpm test`（默认 forks pool）会 `EPERM`；用 `--pool=threads` 跑（`pnpm vitest run --pool=threads`）。`tests/rihua-data-stdio.test.ts` 需要真起子进程，只能在终端或 full-access 下跑。

## 8. 签字后同步（已完成，2026-11-20）

- `CODING-DISCIPLINE.md` §12 的 M5 五项 checkbox 已勾选并补状态行；
- 附录 B 已补 `pnpm panel` / `pnpm panel:build` 两条命令；
- 版本号已升 **v1.15**（文首状态行）。

## 6. 签字栏

| 项 | 结论 | 签字 / 日期 |
|---|---|---|
| M5 五项门禁 | 通过（含 §7 七轮整改） | 验收人（会话内确认） / 2026-11-20 |
| 是否补真实模型 50 题跑批 / 裁决题入题集 | 待验收人决定 | |
