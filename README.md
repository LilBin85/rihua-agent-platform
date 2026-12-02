# rihua-agent-platform

面向 LLM 应用 / Agent 工程的本地演示项目：一个 **Supervisor-Subagent 多智能体平台**，用统一的主控编排调度「数据问数 / 评论采集 / 产品方案」三个专职子 Agent，覆盖工具调用、上下文隔离、预算与成本记录、受控查询、失败降级与可观测性。

> **项目边界**：这是本地工程演示，不是生产系统。仓库中的评论、销售与数仓数据均为模拟数据；dry-run 使用确定性 provider，不调用模型、不产生 API 费用。真实模型模式需单独配置智谱 API 凭据。

## 能看什么

- **统一主控编排**：`supervisor` 是进程内受控 Pi `AgentSession`，只持有 `delegate_subagent` / `request_clarification` / `deliver_final_response` 三个工具，按需单派或并发派发子 Agent（Depth=1，禁止递归委托）。
- **三个专职子 Agent**：`data-analyst` 只走语义层受控查询；`review-scout` 负责只读采集、脱敏、四道闸与聚类；`product-designer` 显式注入 4 份内置 SKILL.md，产出洞察与 PRD 并在未过校验时同会话自修。
- **确定性护栏**：预扣式人民币账本、编译期角色/值域治理、行数/量纲/同环比代码校验、引用覆盖率与 PRD checklist、广告法扫描；模型只解释数字，数字由代码从查询产物直接渲染。
- **纯 Web 工作台**：React 19 + SSE，单输入框自动识别意图，发起任务走面板进程内直调（无子进程冷启动）；可查看轮次、父子 Trace、预算用量、产物与数据中台。
- **记忆与多轮**：M8 写时合并的长期记忆（来源校验 + 时态失效 + 残差 BM25）与单会话短期继承。

## 架构

```text
浏览器（React 19 工作台，HTTP + SSE）
        │
        ▼
src/panel/{server,workbench}.ts（唯一应用入口，进程内直调）
        │
        ▼
src/supervisor/（主控 AgentSession：理解 / 澄清 / 调度 / 汇总交付）
        │  delegate_subagent（single / parallel ≤3，Depth=1）
        ├──────────────┬──────────────┐
        ▼              ▼              ▼
src/agents/       src/agents/      src/agents/
data-analyst      review-scout     product-designer
语义层问数        评论采集+聚类     洞察+PRD+Skills
        │              │              │
        └──────────────┴──────────────┘
                       │
        src/core/（blackboard / ledger / 预算 / 事件 / Trace / harness）
        src/mcp/（只读评论数据、DuckDB 语义层）
        src/memory/（长期记忆读写）
                       │
        tasks/<task-id>/：state、events、ledger、trace、各节点产物
```

设计依据见 [platform-blueprint.md](docs/platform-blueprint.md)、[rihua-agent-architecture.md](docs/rihua-agent-architecture.md) 与 [M9 施工计划](docs/M9-plan.md)；各阶段取舍由阶段门禁报告与 Git Commit 承担（2026-12-01 起不再维护 `docs/adr/`）。

## 快速开始

环境：Node.js `>=22.19`、pnpm `12.21.0`。

```powershell
pnpm install
pnpm dw:build        # 生成固定种子的模拟 DuckDB 数仓
pnpm panel:build     # 构建工作台前端
pnpm typecheck
pnpm lint
pnpm test
pnpm panel           # http://127.0.0.1:4321
```

打开工作台后，勾选输入框旁的 **dry-run（确定性）**，直接输入问题即可零成本演示；不勾选则读取本地 `.env` 调用真实模型。

## 演示

确定性演示有两种方式，均不需要 `.env`、网络或模型 API：

1. **工作台点击**：`pnpm panel` 后勾选 dry-run，依次试「问数据 / 做调研」示例，观察答案卡、澄清选项、产物侧栏与执行轨迹。
2. **脚本批量派发**：面板已启动时，在另一个终端运行：

```powershell
./scripts/demo.ps1
```

脚本会通过面板 HTTP 接口派发 5 个 dry-run 场景（纯问数、模糊澄清、越权拒绝、未来区间、数据+评论混合调研），逐个等待终态并打印 taskId。完整步骤、预期观察点与清理说明见 [docs/demo.md](docs/demo.md)。

## 评测

两档对比为 **A（单 agent 基线）vs S（Supervisor-Subagent）**，固定命题、数据集与随机种子；所有运行必须显式指定模式与 `EVAL_RUN_ID`（隔离目录，拒绝覆盖历史结果）：

```powershell
$env:EVAL_RUN_ID='my-run-001'
pnpm eval:compare --dry-run      # A/S 两档
pnpm eval:memory --dry-run       # 记忆冷/热
pnpm eval:chatbi --dry-run       # 50 题问数回归
pnpm eval:real-smoke -- --dry-run
```

`--real` 会调用真实模型并产生费用，须用户当轮明确授权。dry-run 结果只证明代码路径，不代表模型质量。

## 技术栈与工程验证

- TypeScript / Node.js / pnpm；Pi AgentSession（`@earendil-works/pi-*`）；Zod 契约校验。
- React 19 / Vite 工作台；SSE 任务观测；MCP 只读工具服务；DuckDB 与自建轻量语义层。
- Vitest 全仓回归；固定题集与 golden 打分；预扣式账本与父子 Trace。

阶段验收材料：

- [M9 门禁报告](docs/M9-gate-report.md)：Supervisor-Subagent 架构与纯 Web 化的总门禁实测（2026-12-02）。
- [M7 门禁报告](docs/M7-gate-report.md)：Pi SDK 生态迁移（M7-0…M7-11）签字状态与全量回归。
- [M7 真实模型跑批报告](docs/M7-real-model-eval-report.md)：A/C 档与 ChatBI 50 题真实模型结果与成本。
- [M8 记忆重构交付](docs/MEM-refactor-delivery.md)：写时合并、残差召回与删除 `priorFindings`。
- [代码精简交付记录](docs/code-slim-delivery.md)：等价精简 -1411 行（用例 419→394），门禁与 dry-run 评测复现 M9 基线（2026-12-02）。
- [设置文件契约层交付](docs/panel-settings-contract-delivery.md)：`agent-settings.json` 字段形状单一真源与面板侧契约派生。
- [真实模型 PRD 样例](docs/examples/prd-real-glm53flash-20261123.md)：基于模拟评论与模拟数仓产出的非降级 PRD。

### 评测口径与限制

- dry-run 数字来自确定性 provider，不能当作模型准确率；真实模型历史结果见上述报告，且受小样本与单次跑批限制。
- 评论数据是 200 条原创手写模拟文本；销售 / 数仓数据由固定种子生成。不得描述为真实电商采集、真实销售或生产效果。
- 真实模型边界与扩展题集计划见 [评测计划](docs/real-model-evaluation-plan.md)。

## 运行配置

真实模型模式需要在本地 `.env` 设置 `ZHIPU_API_KEY` 与 `ZHIPU_BASE_URL`，变量名见 `.env.example`。不要提交密钥。没有配置时请使用 dry-run。

常用命令：

| 用途 | 命令 |
|---|---|
| 启动智能工作台 | `pnpm panel` |
| 构建前端 | `pnpm panel:build` |
| 构建模拟数仓 | `pnpm dw:build` |
| 启动只读 MCP server | `pnpm mcp:rihua-data` / `pnpm mcp:dw` |
| A/S 两档评测 | `EVAL_RUN_ID=<id> pnpm eval:compare <--dry-run\|--real>` |
| 记忆冷/热对比 | `EVAL_RUN_ID=<id> pnpm eval:memory <--dry-run\|--real>` |
| 问数 50 题回归 | `EVAL_RUN_ID=<id> pnpm eval:chatbi [--dry-run\|--real]` |
| 类型检查 / lint / 测试 | `pnpm typecheck` / `pnpm lint` / `pnpm test` |

## 数据声明

`data/` 全部是模拟数据，仅用于演示与自测，不代表真实采集或真实销售。数据集来源、记录数和覆盖范围见 [data/dataset-manifest.json](data/dataset-manifest.json)。项目不包含爬虫，也不接真实电商 API。
