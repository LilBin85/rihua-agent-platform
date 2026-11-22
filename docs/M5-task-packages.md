# M5 阶段任务包清单（澄清 / 自纠错 / 口径裁决 + panel）

> 依据：CODING-DISCIPLINE.md §12「M5」门禁清单、docs/platform-blueprint.md §1 / §4.1 / §5、docs/rihua-agent-architecture.md §8.1。
> 每包四段式（纪律 §1.1：目标 / 涉及目录 / 验收命令 / 禁止项），缺段不开工；一包一验收（R-FLOW-01）。
> 本阶段的核心叙事：**候选、校验、轮次都由代码算；模型只在候选内选并给理由；面板只读事件流、零反向依赖。**

## 0. 第一性原理与减法边界

四条原理决定实现形状，不是口号：

1. **确定性归代码，模型只做选择**。澄清选项、结果校验项（行数 / 空值 / 量纲 / 同环比突变）、口径候选集、自纠错轮次全部由代码计算；模型只在"已算好的候选"里选一个并给理由（对齐 R-NOD-07、纪律 §14 裁决 #18）。
2. **共用澄清的价值是契约复用，不是抽象框架**。`core/clarify.ts` 只放 schema + Markdown 渲染；两条流水线各自算业务选项。
3. **面板是只读观测者**。唯一事实源已经是 `tasks/<id>/{state.json,events.jsonl,ledger.jsonl}`；面板 = HTTP + SSE 读模型，零反向依赖（R-LAY-03 / R-LAY-09）。不引事件总线、数据库、后端框架，任务进程与面板进程可分离。
4. **减法优先**。门禁五项之外不做应用级意图路由、不做 workspace 拆分、不做评测数据可视化，理由见 §5「不做清单」。

## M5-1 core 契约扩展 + 共用澄清模块

**目标**：`core/` 具备两条流水线共用的澄清契约与只读观测读模型，其余编排语义不变：新增 `Clarification`（`{question, options[{id,label,description}], reason}`，选项 2–4 个）；`TaskState` 只增 `pipeline` / `input` / `budgets`（面板据此分栏、显示节点输入与预算余量）；事件名只增 `caliber.arbitrated`；`Blackboard` 支持初始化时标注流水线与输入、落一次预算表；新增 `core/inspect.ts`（任务列表 / 快照 / 产物读取，纯读、零业务词）。

**涉及目录**：
- 新增 `src/core/clarify.ts`：`ClarificationOptionSchema` / `ClarificationSchema` / `renderClarificationMarkdown()`；
- 新增 `src/core/inspect.ts`：`listTasks` / `readTaskSnapshot` / `readArtifact`（坏行跳过并计数，不抛）；
- `src/core/types.ts`：`TaskStateSchema` 增 `pipeline` / `input` / `budgets`（optional，只增不改）；`EventNameSchema` 增 `caliber.arbitrated`；
- `src/core/blackboard.ts`：`initState(taskId, {pipeline, input})`、`saveBudgets(budgets)`；
- `tests/clarify.test.ts`、`tests/inspect.test.ts`。

**验收命令 / 判据**：
- `pnpm typecheck && pnpm test && pnpm lint` 全绿（既有 178 用例不减）；
- `tests/clarify.test.ts`：选项 1 个 / 5 个被 schema 拒收；渲染包含每个选项的 label；
- `tests/inspect.test.ts`：无 `state.json` 的目录不出现在列表；events/ledger 各含一行坏数据时快照仍能出、`skippedLines=1`；`budgets` 与 ledger 用量能算余量；
- `grep -r "洗衣\|评论\|PRD\|指标\|GMV" src/core` 为空（R-LAY-01）。

**禁止项**：改状态机 / 账本语义；新增应用级路由（core/routing.ts）；在 core 出现业务词；为面板预判 UI 形状加参数（R-SIM-02）。

## M5-2 rihua CLARIFYING（共用澄清第 1 个消费方）

**目标**：命题缺少可用品类时，rihua 不再让 Plan 猜，而是进入 `CLARIFYING` 并给出候选选项。歧义由**代码**判定（命题未命中数据集三个品类关键词之一即歧义），Plan 节点此时不调用模型，`plan.json` 承载两种形态（plan / clarification，union schema，路径与 checkpoint 不变），状态机识别后转 `CLARIFYING`（终态）并返回，CLI 打印选项。

**涉及目录**：`src/pipelines/rihua/clarify.ts`（新增：品类常量 + `detectTopicAmbiguity` + 选项构造）、`src/pipelines/rihua/{types,constants,nodes/plan,state-machine}.ts`、`src/pipelines/rihua/models.ts`（dry-run 剧本）、`src/index.ts`（CLI 打印澄清选项）、`tests/rihua-clarify.test.ts`。

**验收命令 / 判据**：
- `pnpm dev --dry-run --topic "帮我做个市场调研"` 输出 `state=CLARIFYING` 且产物含 ≥2 个候选选项；
- `pnpm dev --dry-run --topic "洗衣凝珠在年轻家庭市场的产品机会"` 仍 `state=DONE`（既有行为不变）；
- `pnpm eval:compare --score-only` 不回归（固定命题含品类词，不触发澄清）；
- 单测：歧义命题不出 LLM 调用（ledger 无 plan 行）；非歧义命题正常 plan；CLARIFYING 是终态，续跑直接返回。

**禁止项**：让模型自评"命题是否歧义"；改 golden / 评测集；给澄清造类层次或插件机制；改既有 plan 字段（只加 union 分支）。

## M5-3 chatbi 澄清统一 + 口径裁决

**目标**：同一业务词对应多个指标口径时，chatbi 输出**裁决建议 + 审计记录**而不是瞎猜：语义层指标增加 `aliases`；METRIC_MATCHING 由代码算候选（label / alias 命中 ≥2 个认证指标）；多候选时单次 LLM 裁决节点（Zod 校验，至多一次纠错重试）输出 `{metric, confidence, reasoning, alternatives}`，落 `arbitration/arbitration.json` 并发 `caliber.arbitrated` 事件；置信度 ≥0.7 继续查询并在答案中给裁决说明，否则转 `CLARIFYING`（选项即候选口径）。chatbi 的 CLARIFYING 改用 core 契约（`options` 由字符串数组改为对象数组，本阶段唯一破坏性契约变更，同轮改评测与文档）。

**涉及目录**：`data/dw/semantic-model.yaml`（`aliases`）、`src/mcp/dw/semantic/{schema,model}.ts`、`src/mcp/dw/data-source.ts`、`src/pipelines/chatbi/{types,constants,arbitrate,nodes/arbitrate,nodes/answer,state-machine,dry-run}.ts`、`evals/chatbi/run.ts`（options 形态）、`tests/chatbi-arbitrate.test.ts`。

**验收命令 / 判据**：
- `pnpm chatbi --ask "2025年洗衣凝珠卖了多少钱" --dry-run` → 裁决选 `gmv`、`state=DONE`，答案含"口径与裁决"段，`tasks/<id>/arbitration/arbitration.json` 含候选 / 选择 / 理由 / 时间戳；
- `pnpm chatbi --ask "2025年洗衣凝珠卖了多少" --dry-run` → 裁决建议"需澄清"，`state=CLARIFYING`，选项 ≥2 且为候选指标；
- `pnpm eval:chatbi --dry-run` 仍 50/50；`tests/chatbi-arbitrate.test.ts` 覆盖：单候选不触发裁决、多候选高置信直通、低置信转澄清、裁决失败降级且有 gaps；
- `caliber.arbitrated` 事件 from/to 均为 `METRIC_MATCHING`，面板时间线可见。

**禁止项**：模型自报候选集；把口径写进 prompt 而绕过 YAML；改 50 题题集迁就实现（R-TST-04）；裁决无审计记录；为"多事实表混查"提前设计。

## M5-4 chatbi SELF_CORRECT（≤3 轮，校验项由代码判定）

**目标**：查询结果不合理时由代码判定并自纠错：`validateQueryResult` 输出结构化 `issues[{code, location, suggestion, correctable}]`（行数 / 空值 / 量纲范围 / 同环比突变，阈值集中常量）；`runQueryAgent` 支持注入上一轮 issues；状态机在存在可纠正项时 `VALIDATING → SELF_CORRECT → QUERYING`（`state.round` 递增，最多 3 轮；同类问题重复出现即提前停止），不可纠正或达上限则进入 ANSWERING 并在答案中声明降级原因；`answer/result.json` 的 `selfCorrection` 记录轮次与 issues。

**涉及目录**：`src/pipelines/chatbi/{constants,types,nodes/answer,nodes/query,state-machine,dry-run}.ts`、`tests/chatbi-self-correct.test.ts`。

**验收命令 / 判据**：
- `pnpm chatbi --ask "2026年洗衣凝珠销量是多少" --dry-run`：事件流含 `SELF_CORRECT → QUERYING`，最终答案显式说明"时间范围按数据截止日修正"；
- 单测覆盖：① 第 1 轮可纠正 → 第 2 轮通过；② 连续 3 轮不通过 → 降级作答（轮次=3，不越界）；③ 同类 issue 重复 → 提前停止；④ 不可纠正（历史无数据）→ 直接降级、不重查；⑤ 量纲 / 同环比突变由代码判定（模型不参与）；
- `pnpm eval:chatbi --dry-run` 仍 50/50（2023 类空结果为不可纠正，分类不变）。

**禁止项**：模型自报"校验通过"；无上限重试；把校验阈值做成配置开关（R-SIM-02）；扩大 M4 既有校验语义（只扩展）。

## M5-5 事件流接口 + panel 后端

**目标**：不新增依赖的只读观测接口：`node:http` 服务提供 `GET /api/tasks`（任务列表）、`GET /api/tasks/:id`（快照：状态 / 轮次 / 降级与缺口 / 事件 / 账本聚合 vs `state.budgets` / 产物清单）、`GET /api/tasks/:id/stream`（SSE：连接即推快照，事件或账本行数变化后再推）、`GET /api/tasks/:id/artifact?path=`（限任务目录内、512KB 上限、路径穿越拒绝）、`/`（静态 dist，未构建时给明确指引）。服务只 import `core/`。

**涉及目录**：`src/panel/server.ts`（新增）、`src/core/inspect.ts`（M5-1）、`package.json`（`panel` 脚本）、`tests/panel-server.test.ts`。

**验收命令 / 判据**：
- `tests/panel-server.test.ts`：临时端口启动，四类端点均可用；`/api/tasks/:id/artifact?path=../../package.json` 被拒；未构建 dist 时 `/` 返回 400/404 + 指引文案；SSE 首帧是快照、追加一条事件后再收到一帧；
- `grep -rn "pipelines/\|mcp/\|evals/" src/panel` 为空（R-LAY-09）；
- `pnpm panel` 启动后 `curl http://127.0.0.1:4321/api/tasks` 返回 JSON。

**禁止项**：写任务目录；引 express / ws / 数据库；直接 import `pipelines/`、`mcp/`；把端口做成配置开关（固定 4321，占用时明确报错）。

## M5-6 panel 前端（React 19 + Vite + SSE）

**目标**：`src/panel/ui/` 单页观测面板：任务列表 + 详情（状态头：流水线 / 状态 / 轮次 / 降级；转移时间线展示 `from → to`、`reason`、`guards`（即"路由决策理由"）；节点卡片：输入=命题或问题 + 轮次 + 上游产物，输出=产物预览 + usage；预算余量条：节点已用/上限 + 全局；缺口与降级事件）。前端只经 HTTP/SSE 取数，不读文件系统。

**涉及目录**：`src/panel/ui/**`（`index.html` / `main.tsx` / `App.tsx` / `api.ts` / `styles.css`）、`src/panel/vite.config.ts`、`tsconfig.json`（jsx / DOM / include tsx）、`eslint.config.js`（browser globals）、`.gitignore`（`src/panel/dist/`）、`package.json`（`panel:build` 与精确锁版本依赖）。

**验收命令 / 判据**：
- `pnpm panel:build` 成功产出 `src/panel/dist/`；
- `pnpm typecheck && pnpm test && pnpm lint` 全绿；
- `pnpm panel` 后浏览器打开 `http://127.0.0.1:4321` 可见任务列表与详情（本机有 Playwright 则补截图，否则以 `curl` 输出 + 构建产物为证据）；
- 面板展示项逐条可见：节点输入输出、预算余量、当前轮次、转移 reason/guards。

**禁止项**：前端直读 fs；引 UI 框架 / 图表库 / 状态管理库；改任务契约；workspace 拆分或独立包发布。

## M5-7 回归 + 门禁报告

**目标**：全量回归并归档证据：`docs/M5-gate-report.md`（门禁五项逐条命令 + 关键输出、交付三栏「已改 / 发现未改 / 砍过什么」、偏差与已知限制、签字栏留空）；`docs/M5-task-packages.md` 追加执行结果表；`docs/adr/0003-panel-read-only-sse.md`（面板留在单包 + 文件尾随 SSE 的取舍）；README 进度、纪律附录 B 命令同步。

**涉及目录**：`docs/M5-gate-report.md`、`docs/M5-task-packages.md`、`docs/adr/0003-panel-read-only-sse.md`、`README.md`、`CODING-DISCIPLINE.md`（仅附录 B 命令表与 M5 状态行；**不勾 checkbox**）。

**验收命令 / 判据**：
- `pnpm typecheck && pnpm test && pnpm lint` 全绿；
- `pnpm dev --dry-run` 两场景、`pnpm chatbi --dry-run` 五场景、`pnpm eval:chatbi --dry-run` 50/50、`pnpm eval:compare --score-only` 无回归；
- 报告中每个数字可指回命令输出或文件行号（R-TST-05）；三栏齐（R-FLOW-07 / R-SIM-09）。

**禁止项**：勾选 M5 门禁 checkbox（待用户签字）；改 golden / 评测数据；手填报告数字；把 M2.5/M3 遗留项顺手修掉（只报告）。

---

**执行顺序**：M5-1 → M5-2 → M5-5 → M5-6 → M5-3 → M5-4 → M5-7。先落 core 契约与面板接口，后续流水线改动可立即在面板上取证；后包依赖前包契约，每包自测通过才开下一包（R-FLOW-01）。
**成本预估**：全程 dry-run 零成本；真实模型仅用于人工抽查（单次 ≤¥0.01，执行前报数）。

## 不做清单（本期主动砍掉，R-SIM-04 / R-SIM-09）

| 项 | 理由 |
|---|---|
| 应用级意图路由 `core/routing.ts`（关键词 → LLM 分类 → CLARIFYING、30 题 route 集） | 面板三个页面是显式入口，不经过路由（蓝图 §4.1 原文）；提前做要同时改状态机入口、事件语义与评测集。门禁"路由决策理由"以状态转移 `reason`/`guards` 与口径裁决理由满足；若验收人要求，作为独立任务包追加 |
| pnpm workspace 前端/后端拆分 | 裁决 #15 第二句："先出现 HTTP 接口需求就先加接口、不先拆目录"。面板留在 `src/panel/`，靠 R-LAY-03/09 保证零反向依赖，理由记 ADR 0003 |
| 引用覆盖率、评测数据、成本曲线可视化 | 蓝图 §1 的措辞但非 M5 门禁项；面板先保证"节点输入输出 / 预算余量 / 轮次 / 决策理由"四项 |
| CLARIFYING 的交互式等待与回填（用户选完续跑） | 门禁只要求"出选项而非瞎猜"；回填需要 CLI 交互与状态重入语义，无真实消费方（R-SIM-01） |
| 面板鉴权、多用户、远程访问 | 本地单用户演示，无触发路径；引入即攻击面 |

## 执行结果（2026-11-19）

> **M5 开发完成，待门禁签字**。逐项门禁证据见 [M5-gate-report.md](M5-gate-report.md)；面板架构取舍见 [ADR 0003](adr/0003-panel-read-only-sse.md)。

| 包 | 状态 | 证据 |
|---|---|---|
| M5-1 core 契约扩展 + 共用澄清 | 完成 | `src/core/{clarify,inspect}.ts`；`TaskState` 增 `pipeline/input/budgets`；`caliber.arbitrated` 事件；`tests/{clarify,inspect}.test.ts`（7 用例） |
| M5-2 rihua CLARIFYING | 完成 | `pnpm dev --dry-run --topic "帮我做个市场调研"` → `CLARIFYING` + 3 个候选品类；常规命题仍 `DONE`；`tests/rihua-clarify.test.ts`（5 用例） |
| M5-3 chatbi 澄清统一 + 口径裁决 | 完成 | YAML `aliases`；`arbitration/arbitration.json` + `caliber.arbitrated`；"卖了多少钱" → 裁决 gmv DONE、"卖了多少" → 建议澄清；`tests/chatbi-arbitrate.test.ts`（6 用例）；50 题仍 50/50 |
| M5-4 chatbi SELF_CORRECT | 完成 | 结构化 issues（行数/空值/量纲/同环比突变）+ ≤3 轮；`pnpm chatbi --ask "2026年洗衣凝珠销量是多少" --dry-run` 1 轮纠正后 DONE/ok；`tests/chatbi-self-correct.test.ts`（4 用例） |
| M5-5 事件流接口 + panel 后端 | 完成 | `src/panel/server.ts` 四类端点 + SSE；`tests/panel-server.test.ts`（6 用例）；`grep` 面板 import 无 pipelines/mcp/evals |
| M5-6 panel 前端 | 完成 | `pnpm panel:build` 产出 `src/panel/dist`；React 19 + Vite；任务列表/状态头/预算条/时间线/节点卡片/产物预览 |
| M5-7 回归 + 门禁报告 | 完成（待签字） | `pnpm test` 206 用例 / 34 文件全绿；`eval:chatbi --dry-run` 50/50；`eval:compare --score-only` A/C 无回归；报告与 ADR 已归档 |

**与计划的偏差**：
- `clarification.options` 由 `string[]` 改为 core 共用契约的对象数组（破坏性变更，同轮更新评测与文档，R-TYP-06）。
- `state.json` 除 `pipeline`/`budgets` 外另增 `input`（面板"节点输入"需要，仍为只增不改）。
- M5-3 的裁决不新增状态：在 `METRIC_MATCHING` 内完成，用 `caliber.arbitrated` 事件与转移 reason 表达（R-SIM-05）。
