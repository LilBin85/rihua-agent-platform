# rihua-agent-platform 总体蓝图与技术选型 v2.2

> 基于 pi 的企业智能体平台：一个编排底座、两个业务应用（产品调研 / 智能问数）
> 本文是平台级顶层文档；应用一的详细设计见 [rihua-agent-architecture.md](rihua-agent-architecture.md)。
>
> **M9 架构演进口径（2026-12-01 定案，详见 [M9-plan.md](M9-plan.md)）**：M1–M7 期间的双状态机（`pipelines/rihua` + `pipelines/chatbi`）与硬编码路由，已在 M9 演进为**基于 Pi SDK 进程内构建的统一 `supervisor` + 三个互不 import 的专职子 Agent（`data-analyst` / `review-scout` / `product-designer`）**，并全面收敛为 **`pnpm panel` 纯 Web 工作台唯一宿主**（移除 TUI 与冗余 CLI）。本文保留 M1–M7 历史选型对比与语义层/记忆层核心原则作为基线参考。

| 项 | 内容 |
|---|---|
| 文档状态 | v2.2（含 React 定案、意图路由设计、命名定稿、记忆层选型与 M2.5 排期） |
| 技术底座 | pi 1.0+（TypeScript/Node 22.19+） |
| 调研依据 | 文中各选型均附 2026 年市场证据链接 |
| 配套文档 | rihua-agent-architecture.md（应用一详细设计） |

---

## 1. 产品定位与最终形态

**一句话**：一个本地 Web 工作台（唯一应用入口），两条业务流水线跑在同一套 agent 编排底座上，用数据证明每一项架构决策。

用户视角 = **一个应用、三个页面**：

| 页面 | 用户操作 | 系统产出 |
|---|---|---|
| 产品调研 | 输入调研命题 | 机会点报告 + PRD + 评审记录，结论可溯源 |
| 智能问数 | 自然语言提问 | 带口径解释与证据的分析答案；歧义时反问澄清 |
| 运行观测 | 查看 trace/账本/预算 | 每次任务的评测数据、降级事件、引用覆盖率 |

## 2. 仓库布局（简化版：单仓库、单入口、双流水线）

```
rihua-agent-platform/
├── src/
│   ├── index.ts          # 唯一应用入口：注册两条流水线到同一引擎
│   ├── core/             # 编排底座（M1–M2 内联在 rihua，M3 机械搬运至此，M4 接口修正）
│   │   ├── state-machine.ts    # 状态机 + 转移守卫
│   │   ├── blackboard.ts       # 任务目录 / 单写者 / 幂等 / 续跑
│   │   ├── budget.ts           # 三层预算 + 四级降级阶梯 + 死循环四道闸
│   │   ├── ledger.ts           # 成本账本 + 事件日志
│   │   └── clarify.ts          # 人工澄清 checkpoint（通用）
│   ├── pipelines/
│   │   ├── rihua/        # 应用一：调研流水线（节点+skills+工具注册）
│   │   └── chatbi/       # 应用二：问数流水线（同上 + 语义层客户端）
│   ├── mcp/
│   │   ├── rihua-data/   # MCP server：评论/竞品/销量
│   │   └── dw/           # MCP server：指标字典/血缘/受控查询/质量
│   └── panel/            # 观测面板（React 19 + Vite，SSE ← core 事件总线）
├── data/                 # 评论数据集 / DuckDB 数仓 / 指标字典 YAML
├── evals/                # golden 集 + A/C 两档对比 + 问数 50 题回归 + 路由 30 题
└── docs/                 # 本蓝图 + 应用详细设计 + PRD + 评测报告
```

**红线**：`core/` 不得出现任何业务逻辑；两条流水线之间不共享业务代码，只共享底座。core 的节奏是"**M3 机械搬运、M4 修正接口**"——M3 只把内联在 rihua 里的编排代码原样搬进 core 目录（不改设计），接口留到 M4 chatbi 接入时由第二个用例修正，不做提前抽象。

---

## 3. 技术选型（2026-11 市场调研后定稿）

### 3.1 技术雷达总览

| 环节 | **采纳** | 备选（为何不选） | 依据 |
|---|---|---|---|
| 语言/运行时 | **TypeScript + Node 22.19+** | Python（pi 是 TS 生态，跨语言状态同步得不偿失） | pi 官方要求 Node ≥ 22.19 |
| Agent 运行时 | **pi-agent-core**（turn 级运行时） | LangGraph.js（见 3.2 专项对比） | 企业实证：[Eleiris 用 pi-agent-core 做调度型 agent 平台](https://github.com/earendil-works/pi/discussions/3337) |
| 会话/资源层 | **@earendil-works/pi-coding-agent SDK**（`createAgentSession`） | CLI 子进程集成（SDK 进程内更可控） | [pi SDK 文档](https://docs.pi.dev/latest/sdk) |
| 记忆层 | **自写分层记忆**：工作记忆（上下文预算/压缩）+ 长期记忆（文件式 entries + 时态失效 + BM25/元数据检索） | Mem0 / Zep / Letta / LangMem（需额外服务或 embedder、记忆内容与审计不在本仓库；对比见 3.5） | 本地单进程 + 零新增依赖 + 可审计/可复现约束；生产环境建议 Mem0/Zep，同 3.3 语义层口径 |
| 编排层 | **自写状态机**（core/state-machine） | LangGraph.js / Mastra workflow（图 DSL 与上层编排重复，见 3.2） | 同上实证 + [Anthropic：生产系统多为 workflow](https://www.anthropic.com/research/building-effective-agents) |
| 工具协议 | **MCP**（pi 内置 `createMcpExtension`，stdio/HTTP） | 直连 SDK 硬编码工具（失去标准化与可替换性） | [pi MCP 文档](https://pi.dev/docs/latest/mcp)；MCP 已是 2026 事实标准 |
| 批量工具组合 | **Codemode**（pi 内置，JS 沙箱；二期启用，一期 Scout 逐个 tool call 已够） | 多轮逐个 tool call（token 与延迟浪费） | pi 1.0 内置 |
| 分析型数仓 | **DuckDB**（进程内 OLAP，MIT） | SQLite（OLTP 导向）/ Postgres（重部署） | 嵌入式分析事实标准；湖仓场景可讲 DuckLake |
| 语义层 | **自建轻量语义层**（YAML 指标字典 → DSL → SQL 编译）+ MCP 暴露 | 裸 NL2SQL（口径漂移、无治理，见 3.3）；Cube Core（Apache 2.0，生产级备选） | [Cube: Semantic Layer for AI Agents (2026)](https://cube.dev/articles/semantic-layer-for-ai-agents-2026) |
| Schema 校验 | **Zod**（TS 生态事实标准） | 手写校验 / JSON Schema 裸用 | LLM 输出校验的主力方案 |
| 前端面板 | **React 19 + Vite + TS**（用户选定；面板只消费 RPC/SSE，框架无耦合） | Vue 3（等价可行，弃用原因：用户偏好 React） | React 生态成熟，ChatBI/看板类组件丰富 |
| 测试/评测 | **Vitest** + 自建 golden-set 评测 harness | Promptfoo / Langfuse（优秀但集成成本大于校招作品收益；思路已吸收：known-answer evals） | [Cube 六项控制之 known-answer evals](https://cube.dev/articles/semantic-layer-for-ai-agents-2026) |
| 可观测性 | **自建 ledger.jsonl + 事件日志**；OTel 适配二期 | 全量 OpenTelemetry 接入（一期过重；pi 事件流可挂 OTel adapter，接口已预留） | 同上 Eleiris 实证中 OTel 为企业标配方向 |
| 模型接入 | **pi-ai 统一 API**，分层选型：采集用小模型、推理/写作用强模型。**M1 已定：智谱 GLM**——`cheap = glm-5.3-flash`、`strong = glm-5.3`（档位映射集中于 `src/core/llm-provider.ts`；开发期按用户决定暂以 `glm-5.3-flash` 运行降本，项目完成后换回 `glm-5.3`，见纪律第 14 章裁决 #7） | 全强模型（成本失控） | 成本分层是企业落地核心关切 |

### 3.2 专项对比：为什么编排层自写而不是 LangGraph.js / Mastra

这是本方案最重要的技术决策，有三重证据：

1. **企业实证**（[pi discussions #3337](https://github.com/earendil-works/pi/discussions/3337)，2026-04）：Eleiris AI 评估了 LangGraph.js 与 pi-agent-core，选择后者的决定性理由——"durable orchestration 层在 agent 之上，LangGraph 的 graph DSL + checkpointing 会与之重复/冲突；pi-agent-core 刻意只做 'agent turn'，恰好是 durable-orchestration activity 需要的"。同时认可其 `beforeToolCall/afterToolCall` 钩子（正是我们预算闸与权限矩阵的挂载点）、上下文为纯 JSON 可持久化、TS 小面积极易读。
2. **框架全景**（[2026 框架对比](https://mastra.ai/blog/best-ai-agent-frameworks)、[LangChain 对比文](https://www.langchain.com/resources/ai-agent-frameworks)）：LangGraph/Mastra/OpenAI Agents SDK/CrewAI 各有生态位，但共同点是**它们解决的是"agent turn 内部"与"托管部署"问题**；我们的编排需求（显式状态机 + blackboard + 预算闸）恰在其上，引入框架只会重复。
3. **Anthropic 官方建议**（[Building Effective Agents](https://www.anthropic.com/research/building-effective-agents)）：最成功的实现往往不用复杂框架，而是简单可组合的模式；用框架的前提是理解底层代码。我们的自写编排约 300–500 行，每一行可答辩。

> 面试话术："我评估过 LangGraph.js 和 Mastra，选了自写编排——不是因为它们不好，而是我的编排层在 agent 之上，图 DSL 的 checkpoint 语义会和我的 blackboard 续跑语义打架。这个取舍有企业团队在 pi 社区公开过同样的结论。"

### 3.3 专项设计：智能问数的语义层（对齐 2026 主流模式）

调研结论：**"语义层 + MCP + compile-time governance + known-answer evals" 是 2026 年 analytics agent 的事实标准模式**（[Cube 2026 指南](https://cube.dev/articles/semantic-layer-for-ai-agents-2026)，Brex 等企业生产验证）。本作品完整采纳该模式，用轻量自建实现：

1. **指标定义在 prompt 之外**：YAML 指标字典（指标/维度/join path/时间行为），数据"团队"（=作者本人）拥有并版本化；
2. **agent 只做选择不做发明**：问数 Agent 经 MCP `search_metrics` 发现 certified 指标，按名构造结构化查询请求，**不写裸 SQL**；
3. **编译期治理（compile-time governance）**：角色/范围约束在 DSL→SQL 编译期注入（演示用单角色，但机制真实实现），不走事后过滤——这是"能放进生产"与"聪明 demo"的分界线；
4. **答案必须带证据**：返回结果附指标定义、过滤条件、时间范围、query id，可复算；
5. **known-answer evals**：50 题标注集含歧义表述、空结果、越权题——对齐 Cube 提出的六项控制。

生产级备选：Cube Core（Apache 2.0 开源，自带 MCP server 与预聚合缓存）或 dbt Semantic Layer（MetricFlow）。文档中明确标注：本作品自建语义层是为了讲清原理，生产环境应采用上述成熟件——这句话本身就是面试加分项。

### 3.4 技术趋势对齐清单（这套选型为什么"不过时"）

- ✅ **MCP 作为工具协议**：2026 事实标准，pi 内置支持（含 Codemode / tool_search 延迟加载）
- ✅ **durable orchestration 在上、agent turn 在下**：与 Eleiris 等企业架构同构
- ✅ **语义层 + compile-time governance**：analytics agent 主流模式
- ✅ **workflow 为主、agent loop 按需**：Anthropic 生产经验
- ✅ **known-answer evals / 评测驱动**：业界共识（agent 工程化核心）
- ✅ **嵌入式 OLAP（DuckDB）**：AI 时代分析底座趋势（DuckLake 进一步补湖仓叙事）
- ⏸️ 暂缓观察（明确不入一期）：A2A/ACP 等 agent 间协议（[综述](https://arxiv.org/pdf/2505.02279)——单编排器场景 MCP 已足够）、多租户行级权限全量实现、全量 OTel 接入

### 3.5 专项设计：Agent 记忆层（2026-11 调研后定稿）

记忆分两层，边界必须和 blackboard、RAG 划清（详细设计见应用一架构 §8.3–§8.5）：

- **短期记忆（工作记忆）**：单任务内的上下文预算与压缩。Scout 的 agent loop 会累积工具结果，超过阈值后清掉旧工具结果、保留任务 brief 与最近轮次；Designer/Critic 的长文本输入有 token 上限。**不额外调模型做摘要**，压缩必须是确定性代码，才能单测与零成本复现。
- **长期记忆**：跨任务的提炼结论（`episode` / `insight` / `failure`），带来源（taskId + 产物路径）、置信度、重要度与有效期；同主题新结论**时态失效**旧结论而不删除。只存提炼结论，不存原始评论/完整对话/PII——原始数据仍归 blackboard 与数据层。

**2026 主流方案对比**（只借模式，不引产品）：

| 方案 | 核心机制 | 存储/依赖 | 本项目结论 |
|---|---|---|---|
| **Mem0** | 抽取式事实 + 向量（可选图）；ADD/UPDATE/DELETE | Node SDK 可用；默认 in-memory 向量 + SQLite history + OpenAI LLM/embedding，需换 provider 与持久化向量库 | 外部方案首选备选；v1 不引：多一层 embedder 依赖，记忆内容与来源审计不在本仓库，确定性测试变复杂 |
| **Zep / Graphiti** | 时序知识图谱，`valid_at/invalid_at` 事实失效 | Graphiti 为 Python + Neo4j/FalkorDB；Zep Cloud 有 TS SDK | 采用“时态失效”思想；不引图库 |
| **Letta / MemGPT** | OS 式分层上下文，agent 自编辑 memory blocks | Letta server + TS SDK | 采用“分层”思想；拒绝 agent 自编辑（记忆质量依赖模型判断、额外 tool 轮次） |
| **LangMem** | semantic / episodic / procedural（[概念指南](https://langchain-ai.github.io/langmem/concepts/conceptual_guide/)）；hot-path vs background formation | Python / LangGraph | 采用“抽取 + 后台合并 + 分类”框架；不引依赖 |
| **Anthropic memory tool + context editing** | 文件式 `/memories`（[memory tool](https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool)）+ compaction + structured notes + JIT retrieval | 客户端实现，无额外服务 | 直接采用文件式与压缩思想（与 blackboard 同构） |
| **Hindsight / Supermemory / Cognee** | retain/recall/reflect、记忆+文档、图本体 | Postgres / 二进制 / 图库 | 只借 consolidation 概念；不引 |

**证据与取舍**：Mem0 论文报告 LLM-as-Judge 相对 OpenAI memory 提升 26%、p95 延迟降低 91%、相对 full-context 节省 >90% token（[arXiv:2504.19413](https://arxiv.org/abs/2504.19413)）；Zep 报告 DMR 94.8% vs MemGPT 93.4%、LongMemEval 最高 +18.5%（[arXiv:2501.13956](https://arxiv.org/abs/2501.13956)）；LongMemEval 把长期记忆拆成抽取/多会话推理/时间推理/知识更新/弃答五项能力与 indexing/retrieval/reading 三阶段（[arXiv:2410.10813](https://arxiv.org/abs/2410.10813)）；Anthropic 指出上下文是有限注意力预算，长任务靠 compaction、结构化笔记与子 agent 摘要（[Effective context engineering](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)）。**基准多为厂商发布、且在对话负载上测得**，本项目必须在自己的任务上复测，因此选“可审计、可替换、零新增依赖”的自写实现。

**选型决定**：采纳**自写分层记忆**（详见应用一架构 §8.3/§8.4），零新增运行时依赖。生产环境建议直接采用 Mem0 OSS 或 Zep——与 §3.3 语义层同一口径：作品自建是为讲清原理并满足本地约束，不是宣称优于成熟件。

**升级触发（写进文档，不提前实现）**：召回评估（30 条查询）`recall@6 < 0.6`、有效条目 >1000、或同义改写查询明显增多时，立项评估 embedding 混合检索（如智谱 embedding-3）；需要多跳/实体关系时评估图存储；需要跨进程共享时评估 memory MCP server。任何升级都必须新任务包 + 方案记录，不提前加配置开关（R-SIM-02）。

**M5.5 补充：单会话短期记忆（2026-11-20 已签字通过）**：同一 `--session` 的追问由 `tasks/_sessions/<id>/turns.jsonl` 承载，
每轮只存"一句话结论 + 结构化要点"，注入时取最近 3 轮、总字符 ≤1200 并标注"仅作参考数据、需重新验证"；
不调模型做摘要、不引向量库（R-MEM-08），严格区分于本节长期记忆（跨任务）与 blackboard（任务内原始产物）。
取舍见 ADR 0005（历史归档于 git `682eb7b`）。

---

## 4. 架构总览（分层，两个应用共用）

```
┌────────────────────────────────────────────────────────────┐
│ ① 控制层 Workflow（自写状态机，core/state-machine）           │
│    rihua: Plan→Scout→Analyst→Designer→Critic(条件边≤2轮)     │
│    chatbi: 理解→口径匹配→[CLARIFYING]→查询→校验→作答          │
├────────────────────────────────────────────────────────────┤
│ ② 执行层（pi-agent-core / pi SDK AgentSession）              │
│    agent loop 仅用于开放式节点（Scout / 问数 Agent）           │
│    beforeToolCall/afterToolCall 钩子 = 预算闸 + 权限矩阵挂载点 │
│    function calling 统一协议：原生 tool / MCP tool / Codemode │
├────────────────────────────────────────────────────────────┤
│ ③ 知识层 Skills（编排层显式注入，progressive disclosure）      │
│    rihua: 品类/方法论/PRD规范/广告法                          │
│    chatbi: 指标口径知识/行业分析套路                          │
├────────────────────────────────────────────────────────────┤
│ ④ 数据/工具层                                                │
│    MCP: mcp-rihua-data / mcp-dw(语义层+治理) / web-search     │
│    数据: 评论 JSONL / DuckDB 星型模型 / 指标字典 YAML         │
├────────────────────────────────────────────────────────────┤
│ ⑤ 状态层 blackboard（任务目录/幂等/续跑/ledger/降级）          │
├────────────────────────────────────────────────────────────┤
│ ⑥ 记忆层（M2.5）：工作记忆（上下文预算/压缩）                 │
│    长期记忆（entries/audit，跨任务，时态失效，BM25+元数据）    │
└────────────────────────────────────────────────────────────┘
```

边界容错（死循环四道闸、预算降级阶梯、LLM/MCP 故障处置、数据边界、PII 脱敏）沿用 rihua-agent-architecture.md 第 9 章，两个应用通用，不再重复维护。

记忆层与其余各层的边界：**blackboard 存任务内原始产物与状态**（可续跑）；**工作记忆只管当前模型上下文**；**长期记忆只存跨任务提炼结论**（不存原文）；**RAG 仍归数据层**（M4 chatbi 的指标/文档检索），三者不互相替代。M2.5 先落地在应用一，M4 chatbi 需要时再按第二个用例把通用部分搬到 `core/`（不提前抽象，R-LAY-07/R-SIM-03）。

### 4.1 意图识别与应用级路由（core/routing.ts，harness 层）

意图识别分**两层**，放置原则："路由"是 pipeline 无关的基础设施 → harness；"语义理解"是业务判断 → 各流水线节点内。

**第一层：应用级路由（harness 的 ROUTING 状态）** —— 统一智能输入框用；三个标签页的显式入口**不走识别**（确定性优先，演示永远可靠）。

```
INPUT → ROUTING ─┬─ research → rihua 流水线
                 ├─ chatbi   → chatbi 流水线
                 ├─ uncertain → 通用 CLARIFYING（出选项反问）
                 └─ out_of_scope → 礼貌拒绝 + 能力说明
```

实现（三级递进，成本递增）：

1. **关键词预过滤**（零成本、确定性）：命中"调研/机会点/PRD"→ research；命中"多少/为什么/环比/趋势"→ chatbi；命中且唯一即直接分发；
2. **LLM 单次分类**（预过滤不唯一时触发）：cheap 快模型 + Zod 结构化输出 `{intent, confidence, reasoning}` + few-shot 示例；置信阈值 0.7；
3. **低置信 → CLARIFYING**：给用户两个选项而不是瞎猜——反问也是产品体验的一部分。

边界处理：混合命题（"调研一下华南销量下滑背后的产品机会"）→ 路由到 research，由其 Plan 节点声明需引用问数结论（二期打通跨流水线引用，一期仅声明 gap）；路由决策（含 confidence 与 reasoning）写事件总线，面板展示"为什么分发到这里"——路由可视化本身是演示亮点。

**评测**：30 条标注 route 集（含歧义/混合/越界题），路由准确率进评测报告。

**第二层：任务级语义理解（各流水线节点内，已在设计中）**——chatbi 的 UNDERSTANDING/METRIC_MATCHING（识别涉及哪些指标/维度/时间范围，置信度低进 CLARIFYING）；rihua 的 Plan 节点（命题范畴/品类/受众解析）。这一层不属于 harness，因为其判断标准是业务知识（指标字典、品类结构），换了业务就要换。

**M5.5 落地口径（2026-11-20 已签字通过）**：本章的三级递进按原设计实现——关键词表放在应用层
`src/ask.ts`（`core/` 只留算法与契约，避免业务词进 core），唯一命中置信度 0.95；两类都命中按本章
「混合命题归 research」处理（置信度 0.75，理由写明两侧命中词）；关键词不唯一时单次 cheap 分类（阈值 0.7），
仍不确定则落独立澄清任务并给两个可点选项。路由决策写 `state.route`、`route/decision.json`、`route.decided`
事件与一行账本（node `route`），面板可见"为什么分发到这里"。**混合命题的数据事实由调研流程自行从数据中台取**
（Analyst 固定 4 个认证指标），不再需要原计划的"二期跨流水线引用"。30 题标注集的准确率仍为缺口，
当前由 `tests/routing.test.ts` 覆盖同一批语义；历史取舍见 ADR 0004（归档于 git `682eb7b`；M9 起由 `supervisor` 主控意图理解与动态调度取代）。

## 5. 应用二（chatbi）流水线状态机

```
ASKED → UNDERSTANDING → METRIC_MATCHING ─┬─ 置信度高 → QUERYING → VALIDATING → ANSWERING → DONE
                                         └─ 置信度低 → CLARIFYING（出选项等用户）──┘
QUERYING ↔ SELF_CORRECT（结果合理性检查不过：量纲/空值/环比突变，≤3 轮）
任意态 → FAILED（预算/超时/不可恢复）→ 带 evidence 缺口声明的降级答案
```

- **VALIDATING（区别于裸 NL2SQL 的核心）**：代码检查结果合理性（行数、量纲、同环比突变阈值），不过则带结构化原因自纠错；
- **ANSWERING**：答案 = 数字 + 口径解释 + 证据链（指标定义/filters/query id）+ 归因仅标"假设"（无维度查询支撑时不给因果结论——Cube 六项控制之 6）；
- 口径裁决 Agent（LLM 节点）：同一指标多口径时输出裁决建议 + 审计记录。

**M5 落地口径（2026-11）**：① `SELF_CORRECT` 的判定项（行数/空值/量纲/同环比突变）全部由代码计算并结构化（`correctable` 标记），可纠正项带指令重查 ≤3 轮，同类问题重复即提前停止，不可纠正项直接降级作答；② 口径裁决的候选集由代码算（指标 `aliases` 命中 ≥2 个认证指标），模型只在候选内选择并给理由，结论落 `arbitration/arbitration.json` 并发 `caliber.arbitrated` 事件；③ 澄清统一到 `core/clarify.ts`（两条流水线共用契约），rihua 的命题歧义由代码按数据集品类判定；④ 运行观测面板只消费 `state.json` / `events.jsonl` / `ledger.jsonl`（SSE 尾随），不反向依赖流水线。

## 6. 路线图（阶段制 M1–M6，门禁=验收标准，非日历时间）

> 开发方式：全程由编码 agent 执行，人工只做阶段门禁验收。阶段顺序与依赖不变，时长弹性——**验收标准全绿才进下一阶段**，卡住就做减法而不是延期。每阶段对编码 agent 是一组可独立验收的任务包（目标 + 涉及目录 + 验收命令），做完一个包人工验收一次，避免无人审查的连续大改。

| 阶段 | 里程碑（编码 agent 任务包） | 门禁验收 |
|---|---|---|
| M1 | rihua 主线（编排内联）+ mcp-rihua-data + Scout | 命题→采集落库，续跑可用 |
| M2 | rihua 全链路 + skills + 返工循环 | 完整报告一次跑通 |
| M2.5 | **记忆层**：工作记忆压缩 + 长期记忆写入/召回 + `pnpm memory:list`（M2 与 M3 之间的子阶段，不改变 M3–M6 编号） | 二次同品类任务召回生效；记忆有来源、可失效、写入失败不改变任务终态 |
| M3 | A/C 两档评测（原三档，B 档已移除见 docs/exceptions.md）+ **core 机械搬运**（原样搬进 core 目录，不改接口；接口修正留给 M4 chatbi 接入时） | 评测表成型（含记忆冷/热附页，不改 golden 集） |
| M4 | chatbi：DuckDB 建模 + 语义层 YAML→SQL 编译 + mcp-dw + 问数 Agent（顺带修正 core 接口） | 50 题首跑 |
| M5 | 澄清/自纠错/口径裁决 + panel（React 19, SSE） | 双应用面板可跑 |
| M6 | 评测报告 + 达标 PRD 样例 + README / 本地演示 + 文档证据链与纪律复审（视频按用户决定取消） | 求职项目材料可复现、边界可信；逐项状态见 `docs/M6-project-showcase.md` |

**M2.5 依赖**：M2 门禁通过（M2-6 产出 `DONE`、M2-7 有上下文截断路径）后才开工；M2.5 复用 M2-7 的截断函数，不并行改 `types.ts`/`constants.ts`。

**减法红线**：M3 结束（评测完成时）rihua 未达标则砍 panel 保评测；评测数据 > 一切架构叙事。每个阶段完成即处于"可演示状态"（任何阶段停下都能拿去面试）。

## 7. 风险与备选

| 风险 | 应对 |
|---|---|
| pi 1.0+ API 快速演进（社区反馈文档滞后） | 开工锁版本；只依赖 SDK 公开面（createAgentSession/自定义 tools/扩展工厂）；订阅仓库 release notes |
| 自建语义层 SQL 编译出错 | 编译器单测覆盖 join/聚合/时间行为三类用例；保底路径：结构化请求失败时降级为"只答 certified 指标的预计算视图" |
| 问数准确率不达标 | 已内置三重手段（语义层约束/自纠错/澄清）；评测如实报告基线 vs 语义层对比 |
| 工期失控 | 二期清单已锁定：OTel、Codemode、A2A、多租户全量、跨流水线引用 |
| 记忆污染/过度锚定旧结论 | 每条记忆必须有来源与置信度；只写 `DONE` 任务；prompt 标注“历史记忆、需重新验证”；冷/热评测统计“矛盾条目数” |
| 召回噪声/成本 | topK=6 + token 预算 1200；BM25 无词重叠直接弃答；召回评估低于阈值再立项评估 embedding |
| 记忆跨项目/多进程泄漏 | 按 pipeline 独立存储目录 + scope 过滤；多进程并发明确不支持（与架构 §9.6 一致） |
