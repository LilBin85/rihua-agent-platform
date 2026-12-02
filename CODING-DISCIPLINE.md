# rihua-agent-platform 全流程编码纪律

> 本文件是**开发期唯一编码纪律**：把 [platform-blueprint.md](docs/platform-blueprint.md) 与 [rihua-agent-architecture.md](docs/rihua-agent-architecture.md) 里的红线、预算、降级、溯源、阶段门禁，固化为可执行、可评审、可引用的规则。
> 读者：编码 agent（执行者）与人工门禁验收者（唯一批准人）。**开工前必读第 1、12 章。**

| 项 | 内容 |
|---|---|
| 文档状态 | v4.1（M1–M7 已关闭；M8 记忆重构待签字，见 [docs/MEM-refactor-delivery.md](docs/MEM-refactor-delivery.md)；M9 统一 Supervisor-Subagent 与纯 Web 化已通过总门禁并关闭（2026-12-02，见 [docs/M9-gate-report.md](docs/M9-gate-report.md)）；2026-12-01 移除 `docs/adr/`（commit `ef0de3d`），决策理由由评审文档与 Git Commit 承担） |
| 适用范围 | 全仓库、全阶段（M1–M9）；脚本口径见附录 B |
| 上位文档 | `docs/platform-blueprint.md`（平台级）、`docs/rihua-agent-architecture.md`（应用一） |
| 规则编号 | `R-<域>-<序号>`；域：ENV/FLOW/LAY/TYP/NOD/BUD/ERR/OBS/TST/DAT/DOC/EXC/SIM/CHG |

---

## 0. 权威顺序与适用范围

冲突时按下列顺序裁决，上位否决下位：

| # | 层级 | 说明 |
|---|---|---|
| A1 | 用户当轮明确指令 | 可以覆盖本文件任一条，但必须走第 13 章登记 |
| A2 | **本文件（编码纪律）** | 开发期唯一纪律来源；与实现冲突时回改实现 |
| A3 | 根 `AGENTS.md` | 只放指针与三条红线，不得与本文件矛盾 |
| A4 | `docs/platform-blueprint.md` / `docs/rihua-agent-architecture.md` | 设计与选型依据；口径冲突见第 14 章裁决表 |
| A5 | 模型默认行为与个人偏好 | 一律不成立 |

**A-1**：本文件与两份设计文档之间若有未列出的新冲突，**先停下来提问**，不许自行选一个解释继续写代码。
**A-2**：本文件不管"做什么、为什么这样做"（那是设计文档的事），只管"怎么写、怎么验、什么不许做"。
**A-3**：第 16 章（简洁纪律）约束的是实现方式：复杂度是本项目的头号敌人，过度设计与过度防御按第 13 章破例流程同样对待。

---

## 1. 角色与任务包协议

| 角色 | 职责 | 不许做的事 |
|---|---|---|
| 人工（唯一验收者） | 发任务包、做门禁验收、批准破例 | 不写实现细节让 agent 猜 |
| 编码 agent（执行者） | 按任务包实现 + 自测 + 附证据交付 | 不扩范围、不跨包改动、不自行放宽验收 |

### 1.1 任务包四段式（缺一段就不开工）

每个任务包必须包含，缺任意一段先向人工要，不许自行补全：

1. **目标**：一句话可验收的结果（不是"优化一下 X"）；
2. **涉及目录**：本包允许改动的路径白名单（文件级或目录级）；
3. **验收命令 / 判据**：跑什么、看什么（现阶段无命令的，写"人工核对哪几项"）；
4. **禁止项**：本包明确不碰的东西（例如"不许动 `core/`""不许改 golden 集"）。

### 1.2 规则表

| 编号 | 规则（硬约束） | 为什么 | 判定方式 |
|---|---|---|---|
| R-FLOW-01 | 一个任务包 = 一次交付 = 一次验收；验收未过不得开下一包 | 无人审查的连续大改无法定位问题 | 交付说明里列"本包涉及文件清单"，与白名单逐项对齐 |
| R-FLOW-02 | 只改"涉及目录"白名单内的文件；发现白名单外必须改，先申请扩包 | 外科式改动，控制回归面 | 交付时给出文件清单；超出一项即返工 |
| R-FLOW-03 | 顺带发现的问题（邻近 bug、死代码、旧风格）**只报告不修** | 修无关代码会污染评审与回滚 | 交付说明分"已改"与"发现但未改"两栏 |
| R-FLOW-04 | 每个任务包开工前回读第 1、12 章，并在首条消息列出"涉及目录 + 验收命令 + 禁止项" | 让越界在动手前暴露 | 首条消息是否含这三段 |
| R-FLOW-05 | 阶段门禁全绿才进下一阶段；卡住就做减法（见蓝图 §6 减法红线），不是延期 | 阶段制门禁是本项目唯一的进度机制 | 第 12 章勾选齐 + 人工签字 |
| R-FLOW-06 | 交付必须附证据：命令 + 关键输出，或文件路径 + 行号；无证据的"已完成"不接受 | 结论必须有可核对的依据 | 交付说明每条结论后是否带证据块 |
| R-FLOW-07 | 交付说明三栏：**已改 / 发现未改 / 砍过什么**（第三栏 = 主动放弃的通用性/防御/抽象及理由，细则见 R-SIM-09） | 把"做减法"变成显式动作 | 三栏是否齐 |

---

## 2. 环境与版本

| 编号 | 规则（硬约束） | 为什么 | 判定方式 |
|---|---|---|---|
| R-ENV-01 | Node **≥ 22.19**，`package.json` 的 `engines` 必须声明 | pi 官方要求；低于此版本 SDK 行为不可预期 | 读 `package.json`；`node -v`（M1 后） |
| R-ENV-02 | 依赖锁精确版本 + 提交 lockfile；升级须单独任务包，附变更理由 | pi 处于快速演进期，浮动版本会毁掉可复现性 | lockfile 是否在版本控制内；diff 中出现非预期版本跳动即返工 |
| R-ENV-03 | 密钥、token、API base URL 只从环境变量读取，禁止硬编码进源码/测试/提交记录 | 泄漏即事故 | `grep` 源码中的 `sk-`、`Bearer`、`http(s)://` 字面量 |
| R-ENV-04 | `.env*`、`tasks/`、本地数据集大文件不入库；提供 `.env.example` 说明键名 | 仓库要能公开给面试官 | `.gitignore` 是否覆盖；`.env.example` 是否只含键名 |
| R-ENV-05 | 包管理器统一 **pnpm**（可在 M1 开工时一次性改定，之后不许混用 npm/yarn 锁文件） | 混用会产生双 lockfile 与不一致的依赖树 | 仓库根只允许一种 lockfile |
| R-ENV-06 | 只依赖 pi 的公开面（`createAgentSession` / 自定义 tools / 扩展工厂 / MCP 配置）；禁止 import 内部路径与非导出符号 | 内部 API 随版本变化，作品要能长期跑 | 检查 import 路径是否落在包导出映射内 |

## 3. 仓库布局红线

目录权威定义见蓝图 §2，此处只定"什么不许出现"。

| 编号 | 规则（硬约束） | 为什么 | 判定方式 |
|---|---|---|---|
| R-LAY-01 | `core/` 内**零业务逻辑**：不出现品类、评论、指标、PRD、广告法等业务词 | `core/` 是两条流水线的共同底座，掺业务即无法复用 | 评审 `core/` diff，出现业务名词即返工 |
| R-LAY-02 | `src/agents/*` 专职子 Agent 之间（M9-4 清理前的旧 `pipelines/rihua` 与 `pipelines/chatbi` 同样如此）**互不 import**，只经 `core/` 与 `supervisor/` 协调 | 领域子能力必须保持独立上下文与可替换性 | `grep` 跨子 Agent / 跨流水线 import 路径 |
| R-LAY-03/09 | 规则正文见 [docs/discipline/panel.md](docs/discipline/panel.md)（前端 `panel/ui` 白名单与 Node 宿主边界），编号不变 | — | — |
| R-LAY-04 | `mcp/*` 只读数据源，不回写任何外部平台；数据文件与 server 同目录 | 合规与可复现 | 评审 MCP server 的写操作 |
| R-LAY-05 | `data/` 只放数据集、DuckDB 文件、指标字典 YAML；**运行期产物一律进 `tasks/`** | 数据集要被版本化，运行产物不该进库 | 检查运行后 `data/` 是否出现新文件 |
| R-LAY-06 | 依赖方向单向：`supervisor → agents / core`、`agents → core`、`core → 无业务依赖`；`evals → src` | 反向依赖会让实现为了测试变形 | 检查 import 方向 |
| R-LAY-07 | `core/` 的抽取节奏固定：**M3 机械搬运（不改设计）、M4 修正接口**；M3 期间不许"顺便优化接口" | 接口要由第二个用例逼出来，不提前抽象 | M3 的包 diff 是否只含路径搬迁 |
| R-LAY-08 | **`src/agents/` 下任意两个专职子 Agent 之间互不 import**（与原 `pipelines/` 下零跨流水线 import 同源）：跨领域协调一律经 `supervisor/` 与 `core/` | 锁死各子 Agent 边界，防止业务耦合蔓延 | `grep` 任一 `agents/<a>` 是否 import `agents/<b>`（a≠b） |

---

## 4. 类型与契约

| 编号 | 规则（硬约束） | 为什么 | 判定方式 |
|---|---|---|---|
| R-TYP-01 | TypeScript `strict: true`，禁止 `any`（含 `as any`）；外部数据一律 `unknown` + Zod 解析 | 类型是唯一在编译期就能抓错的手段 | `pnpm typecheck`（M1 后）；评审搜索 `any` |
| R-TYP-02 | **Zod schema 是契约唯一真源**，TS 类型由 `z.infer` 派生；禁止手写 interface 与 schema 双份维护 | 双份定义必然漂移 | 检查同一结构是否存在重复声明 |
| R-TYP-03 | 节点输出统一走 `NodeOutput<T>` 信封（`node/status/data/usage/gaps`），不许自定义返回形状 | 状态机、账本、面板都按同一信封消费 | 检查节点返回类型 |
| R-TYP-04 | 状态枚举、预算常量、模型标识、超时与重试次数**各自集中一处**（`core/` 内的单一模块）；禁止散落字面量 | 散落常量是后期改不动的根源 | 评审 diff 中是否出现新的裸字面量 |
| R-TYP-05 | 模型标识只允许出现在集中表里，业务代码只引用**档位抽象**（`strong` / `cheap`） | 分层的成本策略要能整体切换 provider | `grep` 具体模型 id 的位置 |
| R-TYP-06 | 对外契约（MCP tool 名/参数、事件名、`tasks/` 下的文件名）一旦确定即视为 API：改名必须同轮更新文档与消费方 | 契约改名是最隐蔽的破坏 | 检查 `tasks/` 目录树与工具签名 diff |

## 5. 节点实现

三类节点的边界（分类依据：架构 §4.2）。

| 编号 | 规则（硬约束） | 为什么 | 判定方式 |
|---|---|---|---|
| R-NOD-01 | **Supervisor 与结构化/工具契约**：M9 起 `supervisor` 与专职子 Agent 为受控 Pi `AgentSession`，强制 **`Depth = 1` 防递归委托**（仅 `supervisor` 持有 `delegate_subagent`）；M9-4 前旧流水线单轮 LLM 节点仍遵守单次调用+Zod校验 | 控制流收敛到主控调度与硬编码轮次/预算守卫，防止子 Agent 套娃失控 | 检查工具注册白名单与 `subagent-runner` 深度约束 |
| R-NOD-02 | **死循环与轮次守卫**：`supervisor` 与各子 Agent 必须显式配置集中常量 `maxTurns` / `maxOutputTokens` 与工具白名单；`review-scout`（及旧 Scout）四道闸落在 `tool_call` 拦截点并给优雅收尾信号 | 优雅收尾才能产出可用降级产物 | 检查 `finishTurn` / `tool_call` 守卫位置与常量引用 |
| R-NOD-03 | **代码节点**（聚类/评分/引用覆盖率/预算核算）：纯函数、无 IO、无时间依赖（时间由参数注入） | 可单测、可复现 | 函数签名是否含 `Date.now()`、`fs`、`fetch` |
| R-NOD-04 | 节点内禁止直接读 `process.env`、禁止直接发网络请求、禁止直接写文件，一律经注入的 client/工具 | 让节点可测、让预算与权限有唯一挂载点 | `grep` 节点目录内的 `process.env`/`fetch`/`fs` |
| R-NOD-05 | 返工指令必须结构化 `issues[]`（`severity / location / suggestion`），禁止把自然语言"再改改"当输入 | 结构化才能被代码消费与统计 | 检查 REWORK 输入 schema |
| R-NOD-06 | 返工上限 2 轮、自纠错上限 3 轮、Scout 15 轮、全局 15 分钟：**数值由常量表提供，逻辑里不出现字面量** | 参数要能一次性调 | 见 R-TYP-04 判定 |
| R-NOD-07 | 引用覆盖率检查、Critic 评分阈值（3.5/5，覆盖率 80%）必须由代码计算，不得由模型自报 | 模型自评会失真 | 检查这些数值的来源是计算函数还是 LLM 输出 |

## 6. 预算与降级

预算表与降级阶梯见架构 §9.2，此处定纪律。

| 编号 | 规则（硬约束） | 为什么 | 判定方式 |
|---|---|---|---|
| R-BUD-01 | 每次 LLM 调用与 tool 调用必须写 `ledger.jsonl` 一行（`ts/node/type/name/tokens/costCNY/latencyMs/status`） | 账本是成本、评测、面板的唯一数据源 | 跑一次任务后核对 ledger 行数与调用次数 |
| R-BUD-02 | 无 ledger 记录的调用**视为未发生**：既不计预算，也不许写进报告数字 | 防止"凭感觉"报成本 | 报告里的每个成本/耗时数字都要能指回 ledger 行 |
| R-BUD-03 | 预扣式核算：**先检查后执行**，调用失败必须回滚预扣 | 事后扣减会出现超支窗口 | 检查核算函数的前后顺序与回滚分支 |
| R-BUD-04 | 降级阶梯四步（模型降档 → 上下文截断 → 范围收缩 → 立即收尾）必须有**代码路径**，不许只写注释或文档 | 只写在文档里的降级等于没有 | 每步能指到一个函数与一条测试 |
| R-BUD-05 | 80% 预警、100% 触发；任何降级必须落 `status: "degraded"` 并写 `gaps[]` | 降级必须对下游可见 | 检查降级分支的返回信封 |
| R-BUD-06 | 全局上限硬编码、不可被 `plan.json` 覆盖；节点上限可被覆盖但不得超过全局 | 预算的最外层防线要不可协商 | 检查计划合并逻辑 |

## 7. 错误与容错

| 编号 | 规则（硬约束） | 为什么 | 判定方式 |
|---|---|---|---|
| R-ERR-01 | 错误必须归入三分类之一：`Retryable`（重试）/ `Degradable`（降级继续）/ `Fatal`（终止）；分类函数集中一处 | 分类散落会导致同一错误两种处置 | 检查错误处理入口 |
| R-ERR-02 | 禁止空 `catch`；捕获后必须"重试 / 降级 / 上抛并记事件"三选一 | 静默吞错是最贵的 bug | `grep` 空 catch 块 |
| R-ERR-03 | 禁止用"返回空数组 / 空字符串 / 0"冒充成功；空结果必须显式表达为 `gaps[]` 或 `degraded` | 让失败可见 | 检查各失败路径的返回值 |
| R-ERR-04 | 任何异常路径都必须产出**带降级标注与缺口清单的可用产物**，绝不静默返回空 | 架构 §9.1 兜底原则 | 故障注入演示：断网/空数据/超时各跑一次 |
| R-ERR-05 | 重试次数与退避参数集中配置（超时 10s、LLM 重试 ≤3、工具重试 1、限流遵循 Retry-After） | 参数可调、可测 | 见 R-TYP-04 判定 |
| R-ERR-06 | 故障处置必须与架构 §9.3–§9.5 的三张表一致；如需偏离，走第 13 章登记 | 三张表是设计评审过的结论 | 逐条对照表项与实现分支 |

---

## 8. 可观测性

| 编号 | 规则（硬约束） | 为什么 | 判定方式 |
|---|---|---|---|
| R-OBS-01 | 每次状态转移必发事件，含 `from/to/guard结果/node/round/ts`；无事件的转移视为缺陷 | 面板与排障都靠它 | 跑一次任务，事件条数 ≥ 转移次数 |
| R-OBS-02 | 事件 schema 带 `v` 版本号，字段只增不改；破坏性变更必须升版本并同轮改消费方 | 面板与评测共用同一事件流 | 检查 event 类型定义 |
| R-OBS-03 | 日志字段统一（`ts/level/node/taskId/msg/…`），禁止自由文本埋点 | 可被 grep 与聚合 | 抽样检查日志行格式 |
| R-OBS-04 | 日志与事件中禁止出现密钥、完整 PII、原始评论全文；只允许 id 与统计量 | 合规红线 | 抽样 grep 日志文件 |

---

## 9. 测试与评测

> 规则正文见 [docs/discipline/evaluation.md](docs/discipline/evaluation.md)（R-TST-01..08），编号不变。

---

## 10. 数据与合规

| 编号 | 规则（硬约束） | 为什么 | 判定方式 |
|---|---|---|---|
| R-DAT-01 | PII 在**入库前**正则脱敏，原文不落盘 | 数据边界红线 | 检查 `save_batch` 前的处理链 |
| R-DAT-02 | 数据集来源、规模、采集时间在 README 与报告中透明声明；模拟数据必须显式标注"模拟" | 作品可信度 | 检查报告与 README 声明段 |
| R-DAT-03 | 非中文内容默认过滤但保留计数，供报告声明覆盖范围 | 可解释的取舍 | 检查过滤逻辑是否同时输出计数 |
| R-DAT-04 | 报告固定附免责声明（AI 生成 / 演示用途 / 功效宣称需合规审核） | 日化行业真实合规要求 | 检查最终产物模板 |
| R-DAT-05 | 广告法合规检查是 Critic 的固定 rubric 项，不可跳过 | 行业真实场景的体现 | 检查 Critic 输入是否恒含该 rubric |

---

## 11. 提交与文档同步

| 编号 | 规则（硬约束） | 为什么 | 判定方式 |
|---|---|---|---|
| R-DOC-01 | 提交粒度 = 一个可运行单元；提交信息 `type(scope): 说明`（`feat/fix/refactor/test/docs/chore`） | 历史可读、可回滚 | `git log --oneline` |
| R-DOC-02 | 改了契约（接口/工具签名/事件/目录布局）必须同轮更新对应文档，否则提交不完整 | 文档与代码漂移是本项目最大隐性成本 | 检查 diff 是否同时含文档改动 |
| R-DOC-03 | 重大取舍（换实现路线、加/砍能力、偏离设计文档）记录在 Git Commit 说明与阶段规划/交付文档（如 `docs/M9-plan.md`、`docs/M*-gate-report.md`）；自 `ef0de3d` 起不再维护 `docs/adr/` 目录 | 避免早期假设过度固化，保持决策可追溯与可演进 | 检查对应 commit 与阶段文档是否含「背景 / 取舍 / 后果」 |
| R-DOC-04 | 新建文档一律进 `docs/`；根目录只保留 `AGENTS.md`、`CODING-DISCIPLINE.md`、README；设计文档与分册在 `docs/` | 根目录是入口不是仓库 | 检查根目录条目 |
| R-DOC-05 | 禁止提交注释掉的代码块、调试 `console.log`、临时开关 | 作品要被逐行读 | 评审 diff |

---

## 12. 阶段门禁清单

口径：**M1–M9**（M1–M7 已关闭；M2.5/M5.5 为子阶段；M8 为记忆维护重构；M9 为 Supervisor-Subagent 架构与纯 Web 化）。全绿且验收人签字才进下一阶段；每项完成后在交付说明中标注证据位置。

> **M1 证据归档**：逐条证据与偏差登记见 `docs/M1-gate-report.md`。下列 checkbox 由验收人签字时勾选；未经签字不提前勾。

### M1 — rihua 主线（编排内联）+ mcp-rihua-data + Scout

> **状态：已通过（2026-11-18）**。证据归档 `docs/M1-gate-report.md`；本清单 8 项经验收人确认后勾选。
- [x] `node -v` ≥ 22.19，`package.json` 声明 engines，单一 lockfile 已提交（R-ENV-01/02/05）
- [x] 状态机骨架跑通：命题 → plan.json → COLLECTING → `tasks/{task_id}/raw/reviews.jsonl` 落库
- [x] 断点续跑演示：中断后重入，已完成节点不重跑，Scout 从已保存 batch 续采
- [x] ledger 已工作：一次任务的 LLM/tool 调用数与 ledger 行数一致（R-BUD-01）
- [x] 幂等键 `task_id+node+round` 生效：重复执行同一节点直接复用产出
- [x] mcp-rihua-data 三个工具可调用，返回带 `sourceId`，server 只读
- [x] Scout 四道闸至少 2 道可用（15 轮上限 + 边际收益），并有对应单测
- [x] `core/` 尚无业务词，跨流水线 import 为零（R-LAY-01/02）

### M2 — rihua 全链路 + skills + 返工循环

> **状态：已通过（2026-11-18，用户会话内确认签字）。逐项证据见 `docs/M2-gate-report.md`；M2.5 记忆层暂缓，进 M3 时间由用户决定。**
- [x] 命题 → 完整报告链路一次跑通（insights → prd → review-report → final-report）
- [x] 4 个 skills 由编排层显式注入，未依赖模型自主触发
- [x] 返工循环：`issues[]` 结构化，上限 2 轮，第 2 轮不过产出 `degraded` + 评审附录
- [x] 引用覆盖率由代码计算，< 80% 的表述被标注"未经数据验证"
- [x] 预算降级可演示：把预算调到 80%/100% 各跑一次，四步阶梯有可见行为（R-BUD-04/05）
- [x] 故障注入三项通过：断网、空数据源、工具超时——均产出带缺口声明的产物（R-ERR-04）
- [x] ADR 目录启用，至少 1 条记录（如 blackboard 自写决策）

### M2.5 — 记忆层（M2 与 M3 之间的子阶段）

> **状态：已通过（2026-11-18，用户会话内确认签字）。逐项证据见 `docs/M2.5-gate-report.md`；下一步 M3。**
- [x] 工作记忆：Scout 超阈值压缩有单测，任务 brief / 最近轮次 / 已落库产物不丢（确定性，不额外调模型）
- [x] 长期记忆：DONE 后写入 `entries.jsonl` + `audit.jsonl`；二次同品类任务 Plan 召回并回填 `priorFindings`
- [x] 时态失效：同 `scope+key` 新结论使旧条目 `validTo` 失效，历史条目保留可查
- [x] 安全隔离：无来源 / PII / 路径穿越候选被拒；`--dry-run` 不读不写；跨品类不召回
- [x] 记忆失败不改变任务终态且审计可见；三命令全绿；`docs/adr/0002-memory-layer.md`（2026-12-01 已随 `docs/adr/` 移除，历史见 git `682eb7b`）；文档同步

### M3 — 两档评测 + core 机械搬运

> **状态：已通过（2026-11-19，用户会话内确认签字）。逐项证据见 `docs/M3-gate-report.md`，评测数据见 `docs/M3-eval-report.md`；B 档移除登记见 `docs/exceptions.md`；档位保持全 glm-5.3-flash（用户确认不恢复 glm-5.3）。下一步 M4。**
- [x] 两档（A/C）固定命题+数据集+种子跑完，评测表成型（原三档，B 档已移除见 `docs/exceptions.md`）
- [x] 报告数字全部可指回 ledger 或复算脚本（R-TST-05）
- [x] golden 集 20 条洞察 + 12 项 PRD checklist 打分完成，人工只评一轮
- [x] 记忆专项冷/热对比作为报告附页，不改 golden 集（R-TST-04）
- [x] `core/` 抽取为**机械搬运**：只搬路径不改设计，diff 中无接口重构（R-LAY-07）
- [x] 状态机 / 预算闸 / 编译器三类必测齐备且通过（R-TST-02；编译器属 M4，本阶段不提前建，见门禁报告第 6 项）
- [x] 减法判定：若 rihua 未达标，按蓝图 §6 砍 panel 保评测并记录决定（判定达标，panel 保留至 M5）

### M4 — chatbi（DuckDB + 语义层 + mcp-dw + 问数 Agent）
> **状态：已通过（2026-11-19 用户会话内确认签字）**。逐项证据见 `docs/M4-gate-report.md`，任务包与执行结果见 `docs/M4-task-packages.md`；验收人决定暂不跑真实模型 50 题跑批，dry-run 50/50 作为 50 题首跑证据（真实跑批入口 `pnpm eval:chatbi --real` 已接好，后续可单独立项）。
- [x] DuckDB 星型模型可构建，指标字典 YAML 通过 schema 校验
- [x] YAML → DSL → SQL 编译器有 join/聚合/时间行为三类单测
- [x] mcp-dw 暴露 `search_metrics` 等工具，问数 Agent **不写裸 SQL**
- [x] 编译期治理：角色/范围约束在编译期注入，非事后过滤
- [x] 50 题首跑完成，歧义题进 CLARIFYING、越权题被拒
- [x] `core/` 接口在此阶段被第二个用例修正（M4 才允许改接口，R-LAY-07）

### M5 — 澄清/自纠错/口径裁决 + panel（React 19, SSE）

> **状态：已通过（2026-11-20，用户会话内确认签字）**。证据见 `docs/M5-gate-report.md`（§1–§8，含 §7 七轮整改）；取舍见 ADR 0003（2026-12-01 已随 `docs/adr/` 移除，历史见 git `682eb7b`）。
- [x] CLARIFYING 在两条流水线共用（`core/clarify.ts`），出选项而非瞎猜
- [x] SELF_CORRECT ≤3 轮，校验项（行数/量纲/同环比突变）由代码判定
- [x] 口径裁决输出裁决建议 + 审计记录
- [x] panel 只消费事件流（SSE），不依赖 `pipelines/`（R-LAY-03）
- [x] 面板可见：节点输入输出、预算余量、当前轮次、路由决策理由

### M5.5 — 调研接数据中台 / 统一入口意图路由 / 单会话短期记忆

> **状态：已通过（2026-11-20，用户会话内确认签字）**。证据见 `docs/M5.5-gate-report.md`（§1–§4、§7），取舍见 ADR 0004–0006（2026-12-01 已随 `docs/adr/` 移除，历史见 git `682eb7b`）。
- [x] 调研接数据中台：Analyst 经 mcp-dw 语义层认证口径取数（计算由代码/SQL 完成，模型不参与），DW 不可用时降级为缺口并在报告声明
- [x] 统一入口意图路由：关键词 → 单次 cheap 分类 → 澄清（不猜）；路由事实落 `state.route` / `route/decision.json` / 事件 / 账本，面板可见理由
- [x] 单会话短期记忆：`_sessions/<id>/turns.jsonl` + 确定性摘要注入（最近 3 轮 / ≤1200 字），写入失败不改变任务终态
- [x] 增补（2026-11-20 同轮验收）：对话级用量统计（`pnpm usage`）、多轮会话面板、追问带上文判断与跨轮品类继承

### M6 — 求职项目展示与文档收口

> **状态：已通过（2026-11-23，用户会话内确认签字）**。证据见 [docs/M6-gate-report.md](docs/M6-gate-report.md) 与 [docs/M6-project-showcase.md](docs/M6-project-showcase.md)；视频演示计划按用户 2026-11-22 决定取消（不适用）。
- [x] 评测报告与 README 齐备；存在 dry-run / 真实模型 / 模拟数据限制声明
- [x] 至少一个非降级、引用覆盖率达标的版本化 PRD 展示样例（见 docs/examples/prd-real-glm53flash-20261123.md）
- [x] 本地演示指南与可重复演示脚本齐备（视频脚本不适用）
- [x] 每份面向展示的文档结论均指到代码、测试或评测数据；全仓证据链审计完成（全部 `docs/**/*.md` 审计见 docs/M6-evidence-audit.md）
- [x] 根目录整洁（R-DOC-04），两份设计文档迁入 `docs/` 并修正全仓链接（链接扫描 missing [] 见 docs/M6-discipline-audit.md）
- [x] 本纪律完成整册复审，规则与仓库漂移项登记（见 docs/M6-discipline-audit.md）

---

### M7 — Pi SDK 生态迁移（M7-0…M7-11 已签字通过，2026-11-28 收口）
> **状态：已通过（2026-11-28，用户验收签字）**。M7-0…M7-11 全部执行包签字通过；总门禁逐条证据见 [M7 门禁报告](docs/M7-gate-report.md)；历史治理口径见 ADR 0010–0015（已归档于 git `682eb7b`）。
- [x] M7-0…M7-11 全部执行包签字通过；全量回归 63 文件 / 517 用例、离线 CLI 与隔离 dry-run 评测全绿，三条红线与 R-ENV-06 零违规，破例清零，M7 总门禁 2026-11-28 收口（见 [docs/M7-gate-report.md](docs/M7-gate-report.md)）。

### M8 — 记忆与上下文系统重构（维护包 MR-1…MR-4）
> **状态：实现完成，待门禁签字（2026-11-29）**。写时合并 + 残差 BM25 + 删除 `priorFindings`，证据见 [docs/MEM-refactor-delivery.md](docs/MEM-refactor-delivery.md)。

### M9 — 统一 Supervisor-Subagent 架构与纯 Web 化（已通过）
> **状态：已通过（2026-12-02，用户授权自主验收）**。M9-0..M9-5 全部执行包签字通过；总门禁证据见 [docs/M9-gate-report.md](docs/M9-gate-report.md)，方案与 6 包计划见 [docs/M9-plan.md](docs/M9-plan.md)。
- [x] M9-0 治理立项与编码纪律 v4.0 修订完成（含 `docs/M9-plan.md` 与文档零断链）
- [x] M9-1 进程内 Subagent 委托底座与父子 Trace 完成（`core/` 零业务词）
- [x] M9-2 三个专职子 Agent 与共享 `src/memory/` 落地（`agents/*` 互不 import）
- [x] M9-3 `supervisor` 主控编排与全场景确定性 dry-run 通过
- [x] M9-4 Web 工作台进程内直连、评测切流（A vs S）及 CLI/TUI/双状态机清理完成
- [x] M9-5 M9 总门禁全量实测全绿与文档收口（`docs/M9-gate-report.md` 归档）

## 13. 破例流程

| 编号 | 规则（硬约束） | 为什么 | 判定方式 |
|---|---|---|---|
| R-EXC-01 | 破例必须**事前**登记，不允许事后补 | 事后补等于没有纪律 | 反查交付说明的时间顺序：登记条目是否早于实现 |
| R-EXC-02 | 登记格式：`日期 / 违反规则编号 / 原因 / 影响范围 / 消化期限`，写入交付说明或 `docs/exceptions.md`，一行一条 | 可 grep、可汇总 | 条目缺任一字段即不合规 |
| R-EXC-03 | 破例只能在**本阶段内**消化，不得累积到下一阶段门禁 | 阶段门禁是硬边界 | 门禁前检查未关闭条目数必须为 0 |
| R-EXC-04 | 规则本身不合理时：提出修改建议 + 理由 → 人工批准 → 改本文件并升版；**不许"这次先这样"** | 避免纪律被口头侵蚀 | 本文件版本号是否变化 / 第 15 章是否留有记录 |

**破例的高频对象**：实践中最多被申请破例的是 R-SIM-01（防御三问）、R-SIM-03（三处才抽象）、R-SIM-04（二期禁提前）——这本身是健康信号，说明规则在真实拦截过度设计；但**破例通过率超过 50% 说明规则定错了，按 R-EXC-04 修规则而不是继续破例**。

---

## 14. 权威裁决表

两份设计文档的历史口径冲突，在此一次性定案。**开发一律以本表为准**；后续文档更新若与此表矛盾，先改本表再改代码。

| # | 冲突点 | 裁决 | 依据 |
|---|---|---|---|
| 1 | `blackboard` 由谁托管（蓝图 §2 列 `core/blackboard.ts`；架构 §2/§8 写 "pi-durable 托管"） | **自写 `core/blackboard.ts` 承担落盘语义**（目录布局、单写者、幂等键、续跑）；pi-durable 不作强制依赖。架构 §8 的目录结构与续跑语义原样保留，pi-durable 若选用只做 checkpoint 适配层 | 蓝图红线把 blackboard 划进 `core/`；外部 durable 会与 M3"机械搬运"节奏冲突。M2 记 ADR |
| 2 | 路线图阶段编号 | **M1–M9**：M1–M7 已关闭；M2.5/M5.5 为子阶段；M8 为记忆维护重构（见 `docs/MEM-refactor-delivery.md`）；M9 为 Supervisor-Subagent 与纯 Web 化（见 `docs/M9-plan.md`） | 蓝图演进与用户 2026-12-01 裁决 |
| 3 | Node 版本（蓝图 22.19+；架构 22+） | **≥ 22.19** | pi 官方要求 |
| 4 | 面板技术栈（蓝图 React 19；架构旧稿 Vue3） | **React 19 + Vite + TS**，SSE 消费 core 事件总线；属 M5 可砍项 | 蓝图 v2.1 已定案 |
| 5 | `core/routing.ts` 是否违反"core 零业务逻辑" | **不违反**：路由只依赖关键词表（数据）+ LLM 分类器接口；业务语义理解留在各流水线节点内 | 蓝图 §4.1 的两层划分 |
| 6 | 运行期产物位置 | **`tasks/` 在仓库根并 gitignore**；`data/` 只存数据集、DuckDB、指标字典 | 架构 §8 目录树 + R-LAY-05 |
| 7 | 模型档位的具体 provider（架构写 DeepSeek-V3 级 / lite） | 纪律层只约束"档位抽象 + 集中表"。**M1 已回填：provider = 智谱 GLM（按量计费、OpenAI 兼容端点）；当前 strong / cheap 均映射 `glm-5.3-flash`（思考 low）**；映射与人民币价目表集中在 `src/core/llm-provider.ts` | 用户选定智谱；两档对应架构 §2 的成本分层。个人开发期如需降本可只改该表一处 |
| 8 | 包管理器 | **pnpm**（M1 开工时可一次性改定，之后不许混用） | 避免双 lockfile；见 R-ENV-05 |
| 9 | 文档落点（蓝图要求文档进 `docs/`；现有两份在根目录） | 新增文档进 `docs/`；两份设计文档已在 M6 迁移到 `docs/` 并修正链接 | 原批准口径已在 M6 收口时执行，迁移证据见 `git diff --summary` 与文档链接审计 |
| 10 | 事件写哪里（架构 §8.1 目录布局无事件文件；蓝图 §2 说 `ledger.ts` = 成本账本 + 事件日志；但 M1 验收要求 `ledger.jsonl` 行数 == 调用次数） | **新增 `tasks/{id}/events.jsonl`**，与账本分文件。状态转移事件写 events，LLM/tool 调用写 ledger，两者严格分离 | 混写会让账本行数 ≠ 调用次数，直接破坏 R-BUD-01/02 的判据；架构 §8.1 已同步补该文件 |
| 11 | 守卫"节点预算超限"在无降级阶梯阶段的行为（架构 §4.4 要求超限触发降级阶梯并二次超限转 FAILED，但降级阶梯排期在 M2） | **M1 实现为直接 `FAILED` 并在 `gaps` 声明"降级阶梯 M2 启用"**；M2 落地阶梯时只替换该分支，守卫位置与判据不变 | 守卫必须存在（任务包要求四条守卫）；阶梯是 M2 交付物，提前实现违反 R-SIM-04 |
| 12 | `PLANNING` 节点的预算档（架构 §9.2 预算表只列 Scout/Analyst/Designer/Critic + 全局，无 PLANNING 行） | **暂借 Analyst 档**（100k tokens / 10 tool calls / 3 次 LLM / 3 min），并在 `constants.ts` 的 `NODE_BUDGETS` 注释与本表同时标注"M2 预算表定稿时回填"。不自造新数字 | 该档能覆盖 R-NOD-01「单次调用 + 至多一次纠错重试」的实际上限；自造数字会在 M2 定稿时被推翻，制造一次无意义变更；不设限则守卫 2 对 plan 节点失效 |
| 13 | `taskId` 的生成规则（架构未规定；M1-B 初版用命题截断 40 字） | **命题 slug（≤40 字）+ `-` + 命题 SHA-1 前 8 位**。同一命题恒得同一 id（续跑语义不变），不同命题即使前 40 字相同也必得不同 id | 截断会产生真实目录覆盖：`state.json` 的 checkpoint 与 `ledger.jsonl` 被另一命题污染后，幂等判断直接错路。M1-C/D 会大量重跑，此修复必须在 M1 内完成 |
| 14 | `raw/sources.json` 是否并入 `reviews.jsonl` 的 `sourceId` | **保留为独立文件**，M1-D 随真 Scout 落地。`sourceId` 是单条评论粒度，无法表达"某数据源整体不可用"；`sources.json` 承载源粒度的可用性、条数、采集时间与过滤计数 | R-DAT-02（来源/规模/采集时间透明）、R-DAT-03（过滤需保留计数）、架构 §9.4（MCP 故障需标记源 unavailable 并记 gap）三条都要求源粒度落盘 |
| 15 | 前后端分离与面板接入边界 | **M9-4 起纯 Web 化**：前端 `src/panel/ui/` 严格只 import `core/` 与 `contracts/` 并经 HTTP/SSE 消费；Node 宿主 `src/panel/{server,workbench}.ts` 可作为唯一入口直调 `src/supervisor/` 与常驻只读数据源（M9-4 前维持进程边界，见 `docs/discipline/panel.md`） | 保持视图层解耦并消除 Windows 下 `spawn` 冷启动延迟 |
| 16 | 数据集来源口径（架构 §12 写"手工补采 200+ 条真实评论"；实际交付为手写模拟数据） | **M1 交付 200 条手写模拟评论**：原创撰写、未复制任何平台原文，参考公开痛点分布撰写。来源与规模在 `data/dataset-manifest.json`（`isSynthetic: true`）与 README 声明；**不写爬虫、不接真实电商 API** | 避免版权/隐私风险；R-DAT-02 要求模拟数据显式标注 |
| 17 | 长期记忆存放位置（`data/` 还是 `tasks/`） | **放 `tasks/_memory/<pipeline>/`**（运行期、gitignore），不进 `data/`；`_memory` 为保留目录名 | 记忆是运行产物不是数据集（R-LAY-05 + 裁决 #6） |
| 18 | 长期记忆由谁写、怎么写（agent 自编辑 vs 代码合并） | **LLM 只产出候选，校验/合并/失效由代码执行；只写 `DONE` 任务；不接受 agent 自编辑记忆** | 确定性控制流归代码；M8 升级为写时合并（add/update/delete） |
| 19 | 长期记忆检索方案（v1 是否引向量库/图库） | **v1 = BM25（CJK 二元）+ 残差词门槛 + scope 过滤 + 时间衰减，不引向量库/图库**；触发条件（`recall@6 < 0.6` 或有效条目 >1000）再立项评估 embedding / FTS5 | 词法 + 元数据足够；新增向量库违反 R-SIM-07 且破坏 dry-run 零成本确定性 |
| 20 | `ledger.jsonl` 的 `status` 语义（架构 §9.8 未区分「调用成功但输出校验失败」） | **`status` 只表示该次调用本身是否成功**：模型返回响应即记 `ok`（即使 JSON/schema 校验失败、随后触发重试）；只有 provider 调用抛错才记 `failed` 并回滚预扣。校验失败的重试每次独立占一行，因此「账本行数 == 调用次数」恒成立 | 若把校验失败记 `failed`，同一调用会出现「失败行 + 重试行」两行，直接破坏裁决 #10；M2-1 起实现与用例按此口径，M2-8 断网场景 4 次调用对应 4 行 failed 亦依此 |
| 21 | 返工计数与轮次口径 | **`round` 从 1 起，`round-1` 即已返工次数**；最多 2 次返工（r1 初稿 + r2/r3 返工），第 3 轮仍不过即降级收尾 | 轮次进入幂等键与历史产物编号 |
| 22 | Pi 生态迁移的阶段编号与包顺序 | **M7 历史裁决（已收口）**：M1–M6 不变，M7 为 Pi SDK 迁移阶段；M7-9/M7-10/M7-11 均已收口见 `docs/M7-gate-report.md` | 用户 2026-11-25 裁决（原 ADR 0010 已归档） |
| 23 | M9 架构转向与纯 Web 化 | **进程内 Pi SDK Supervisor-Subagent 替代双状态机**（不引 LangGraph.js、不 spawn CLI 子进程）；砍掉 TUI 与任务执行/统计 CLI，Web 工作台服务端直调 `supervisor`；取消 `docs/adr/`，决策理由由 commit 与 `docs/M9-plan.md` / 交付记录承担 | 消除状态机重复与冷启动，保留全部工程护栏；用户 2026-12-01 决定（含 commit `ef0de3d`） |
---

## 15. 变更与维护

| 编号 | 规则（硬约束） | 为什么 | 判定方式 |
|---|---|---|---|
| R-CHG-01 | 本文件由人工批准修改；agent 只能提出"加哪一条、为什么"，不得直接改（与全局约定一致） | 纪律若可被执行者私自放宽就失效 | 修改记录是否先有提议再有批准 |
| R-CHG-02 | 每次修改升版本号并在文首更新状态行；破坏性改动（删规则/改判据）升大版本 | 让评审知道依据哪一版 | 文首状态行与最新改动是否对应 |
| R-CHG-03 | 每个阶段门禁时做一次"纪律 vs 仓库现状"对齐，漂移项按第 13 章登记 | 防止纪律腐化成装饰 | 门禁清单末项是否含对齐动作 |
| R-CHG-04 | 主册超过 400 行时拆分：共性纪律留主册，评测/面板/记忆分册在 `docs/discipline/` | 单文件超过一屏半即不可读 | `(Get-Content CODING-DISCIPLINE.md).Count` ≤ 400 |

> 变更记录：2026-11-23 / v2.0 完成 M6 与纪律分册拆分；2026-11-28 / v3.3 完成 M7-0…M7-11 Pi SDK 迁移并收口 M7 总门禁（`docs/M7-gate-report.md`）；2026-11-29 / v3.4–v3.5 新增 R-TST-08（`evaluation.md`）与 M8 记忆写时合并（`docs/MEM-refactor-delivery.md`）；2026-12-01 / v4.0 移除 `docs/adr/`（`ef0de3d`），立项 M9 Supervisor-Subagent 与纯 Web 化（`docs/M9-plan.md`），更新布局/节点/面板/评测规则与裁决 #2/#15/#23；2026-12-02 / v4.1 收口 M9 总门禁（`docs/M9-gate-report.md`），同步纯 Web 命令口径与阶段状态。

## 16. 简洁纪律（防过度设计与过度防御）

> 背景：编码 agent 的典型失效模式不是写错，而是**写多**——为不存在的场景写防御、为未来的需求造抽象、为"显得专业"上重框架。复杂度是本项目的头号敌人（[The Grug Brained Developer](https://grugbrain.dev/)："complexity very, very bad"；Anthropic《Building Effective Agents》：最成功的实现往往不用复杂框架）。本章与 Karpathy 第 2/3 原则（Simplicity First / Surgical Changes）同源，将其落为可评审的规则。

**总原则（先于所有规则）**：默认写**最笨的直接实现**；只有当"更聪明的做法"能通过 R-SIM-08 的三问，才允许变聪明。

| 编号 | 规则（硬约束） | 为什么 | 判定方式 |
|---|---|---|---|
| R-SIM-01 | **防御性编码三问**（写每个 try/catch、默认值、null 检查、重试前自问，答不上来就不写）：① 这个异常在本系统的调用链里**真实存在吗**（有触发路径，不是理论存在）？② 发生了之后**调用方需要区别对待**吗（还是统一 Fatal 上抛即可）？③ 现有守卫（R-NOD-02 四道闸 / R-BUD 预算闸 / R-ERR-01 三分类）**是否已经覆盖**？ | 防御代码为不存在的场景买单，且每层防御都是新的失败模式（grug：防御性编程是复杂度恶灵的入口） | 评审 diff：每处防御性分支能指出触发路径或对应守卫，指不出即删 |
| R-SIM-02 | **禁止投机性参数与配置开关**：不加"以后可能会调"的 options、flags、策略模式插槽。配置项只允许来自两处：架构文档明确列为可调的参数表（如预算表），或测试证明需要的注入点 | 每个无人用的开关都是永久维护税 | 检查新代码里的可选参数与 config 字段是否有调用方 |
| R-SIM-03 | **抽象触发条件 = 3 个真实用例**（rule of three）：同一模式出现第 3 处才允许抽公共函数/基类；**2 处就允许重复**（重复但直观 > DRY 但间接，见 grug 论 DRY）；本项目唯一的例外是 core/（其抽象由蓝图红线显式授权） | 第一个用例到来之前抽象几乎必错；蓝图已定"接口由 chatbi 逼出来" | 评审：新抽象/接口/基类要列出它的 3 个调用方，列不出即返工 |
| R-SIM-04 | **禁止提前实现蓝图标为二期能力**（Codemode、OTel 适配、口径裁决、跨流水线引用等）：只允许留 TODO 注释 + `plan.gaps` 声明 | 二期清单就是防摊大饼的契约，提前做等于单方面撕毁 | 评审 diff 是否出现蓝图 §7 二期清单中的能力实现 |
| R-SIM-05 | **直接实现优先于模式**：能用一个函数解决的不造类；能用 if/else 分支的不上策略模式/工厂/依赖注入容器；能用查表/配置对象的不写规则引擎；接口/泛型仅在容器类或确有多实现处使用（grug：generics 限容器类） | AI 代码最常见的膨胀是"教科书模式堆砌"（grug：Visitor pattern = bad） | 评审每个新 class/interface：砍掉它系统还能跑吗？能就砍 |
| R-SIM-06 | **禁止误伤式重写**：不顺手"改进"能正常工作的代码（格式、命名、结构），哪怕更喜欢另一种写法；删任何既有代码前先确认它没有在保护的路径（Chesterton's Fence：先弄懂栅栏为什么在那，再动它） | "refactor 失控"是 grug 总结的翻车高发区；无关改动污染 diff 与回滚 | 对照 R-FLOW-03：交付 diff 与任务包白名单逐行对得上 |
| R-SIM-07 | **拒绝依赖膨胀**：为一个函数引一个 npm 包之前，自问"20 行内能自己写吗"；每新增依赖必须能答"它替我省了什么、代价是什么" | AI 常为一个工具函数拖进整个工具库；依赖面 = 攻击面 + 升级面 | 评审 `package.json` diff：每个新依赖在交付说明里有一行"为什么" |
| R-SIM-08 | **设计升级三问**（当 agent 认为任务"需要"复杂方案时，先在交付说明回答，答不全就回到最简方案）：① 要解决的**具体问题**是什么（引用任务包原文）？② 最简方案在哪一条具体路径上**不够用**（不是"不够优雅"）？③ 复杂方案多出来的每一部分，对应哪个用例？ | 把"为什么复杂"变成显式答辩，而不是默认复杂 | 交付说明里"设计取舍"段是否包含三问三答 |
| R-SIM-09 | **宽度自查（R-FLOW-06 的补充）**：交付说明增加第三栏"砍过什么"——列出本次实现中**主动放弃**的通用性/防御/抽象及放弃理由。写不出任何一栏，通常说明没认真考虑过最简方案 | 强制把"做减法"变成显式动作而非默认遗漏 | 交付说明三栏：已改 / 发现未改 / **砍过什么** |
| R-SIM-10 | **简洁的边界**：本章不适用于架构文档明确要求的复杂度（状态机守卫、预算闸、四道闸、Zod 契约、事件 schema 版本化——这些是设计好的必要复杂度，grug 所谓"困住复杂度恶灵的水晶"）。对这些模块做"简化"同样属于偏离设计，走第 13 章破例 | 防止有人拿"简洁"当借口砍掉容错与治理设计（与 R-BUD-04/R-ERR-04 冲突时，容错优先） | 门禁时对照蓝图 §4 架构图，必要复杂度部件是否完好 |

## 17. 记忆纪律（M2.5）

> 规则正文见 [docs/discipline/memory.md](docs/discipline/memory.md)（R-MEM-01..08），编号不变。

## 附录 A：命名规则

| 对象 | 规则 | 示例 |
|---|---|---|
| 文件（模块） | `kebab-case.ts` | `state-machine.ts`、`budget.ts` |
| 类型 / 接口 | `PascalCase` | `NodeOutput`、`ResearchPlan`、`MemoryEntry` |
| 函数 / 变量 | `camelCase` | `computeCitationCoverage` |
| 常量 | `SCREAMING_SNAKE_CASE` | `GLOBAL_WALLCLOCK_MS` |
| 状态枚举值 | `SCREAMING_SNAKE_CASE` | `COLLECTING`、`SELF_CORRECT` |
| MCP / 对外工具名 | `snake_case`（MCP 生态惯例） | `list_reviews`、`search_metrics` |
| 事件名 | `domain.action` 全小写点分 | `state.transition`、`context.compacted` |
| `tasks/` 子目录 | 固定六区 + 两个文件，见架构 §8.1 | `raw/`、`memory/`、`plan.json` |
| 长期记忆文件 | 运行期、gitignore，见裁决 #17 | `tasks/_memory/<pipeline>/entries.jsonl`、`audit.jsonl` |
| 测试文件 | `tests/<module>.test.ts`，与被测模块同名，集中放 `tests/` | `tests/state-machine.test.ts` |

## 附录 B：命令速查

> 状态：日常门禁维持 `install/typecheck/test/lint`、`dw:build`、`mcp:*`、`panel/panel:build` 与 `eval:*`；M9-4 起任务执行/统计 CLI 与 TUI 已删除，**唯一应用入口是 `pnpm panel`（纯 Web）**。

| 用途 | 命令 | 状态 |
|---|---|---|
| 安装/校验/测试 | `pnpm install` / `pnpm typecheck` / `pnpm lint` / `pnpm test [<path>]` | 长期保留（M1-A 起） |
| 启动 MCP server | `pnpm mcp:rihua-data` / `pnpm mcp:dw` | 长期保留，stdio 只读 |
| 构建问数数仓 | `pnpm dw:build` | 长期保留（M4，生成 `data/dw/rihua.duckdb`） |
| 启动纯 Web 工作台 | `pnpm panel` → <http://127.0.0.1:4321> | 长期保留（M9-4 起唯一应用入口） |

> 评测命令详见 [docs/discipline/evaluation.md](docs/discipline/evaluation.md)；面板命令详见 [docs/discipline/panel.md](docs/discipline/panel.md)。
