# rihua-agent-platform

面向 LLM 应用 / Agent 工程的本地演示项目：用一套可审计的编排底座支撑产品调研与智能问数两条流水线，重点展示工具调用、状态管理、预算与成本记录、受控查询、失败降级和可观测性。

> **项目边界**：这是本地工程演示，不是生产系统。仓库中的评论、销售与数仓数据均为模拟数据；`--dry-run` 使用确定性 provider，不调用模型、不产生 API 费用。真实模型模式需单独配置智谱 API 凭据。

## 能看什么

- **Agent 编排**：状态机、blackboard、节点检查点、预算闸、返工与降级；LLM 输出经过 schema 校验，任务产物和调用 ledger 落盘。
- **产品调研**：只读数据工具、Scout 采集循环、评论聚类与可追溯洞察、PRD 生成、引用覆盖检查、记忆召回。
- **智能问数**：语义指标 YAML → 结构化查询 → 受控 SQL；角色范围在编译期注入，模型没有裸 SQL 工具。
- **交互与审计**：统一入口、澄清/路由、会话上下文、React 工作台、SSE 任务观测、产物预览及 token / 成本统计。

## 架构

```text
CLI / React 工作台
        |
统一入口与装配层（意图识别、会话、工具注入）
        |
  +-----+----------------------+
  |                            |
rihua 调研流水线             ChatBI 问数流水线
Plan → Scout → Analyst       Understand → Query Agent
→ Designer → Critic          → Validate / Self-correct
→ Finalize                    → Answer
  |                            |
只读评论数据工具             语义层 → DSL-to-SQL → DuckDB
  +-------------+--------------+
                |
core：状态 / blackboard / ledger / 预算 / 事件 / 只读观测模型
                |
tasks/<task-id>/：state、events、ledger、节点产物
```

项目依赖与模块边界见 [platform-blueprint.md](docs/platform-blueprint.md)、[rihua-agent-architecture.md](docs/rihua-agent-architecture.md)；关键设计决策见 [docs/adr/](docs/adr/)。

## 快速开始

环境：Node.js `>=22.19`、pnpm `12.21.0`。

```powershell
pnpm install
pnpm dw:build
pnpm typecheck
pnpm lint
pnpm vitest run --pool=threads
```

在 Windows 沙箱或禁止创建子进程的环境中，stdio MCP 集成测试可能因 `spawn EPERM` 不能执行；可用下列命令验证其余测试，再在允许子进程的本机终端运行完整测试：

```powershell
pnpm vitest run --pool=threads --exclude tests/rihua-data-stdio.test.ts
```

具体限制与当前证据见 [docs/M5-gate-report.md](docs/M5-gate-report.md) 的环境说明。

## 演示

无需 `.env`、网络或模型 API 即可演示确定性链路：

```powershell
./scripts/demo.ps1
```

脚本按本次运行生成独立 ASCII task id，构建模拟数仓并演示：统一入口路由与澄清、ChatBI 查询、越权拒绝、未来日期无数据边界、会话追问。执行后可运行 `pnpm panel`，在浏览器打开 <http://127.0.0.1:4321> 查看任务和产物。完整步骤、预期观察点及清理说明见 [docs/demo.md](docs/demo.md)。

手动启动：

```powershell
pnpm ask --dry-run --input "2025年各品类销量是多少"
pnpm chatbi --ask "2025年洗衣凝珠卖了多少钱" --dry-run
pnpm chatbi --ask "2025年西南地区洗衣凝珠销量是多少" --dry-run
pnpm chatbi --ask "2026年洗衣凝珠销量是多少" --dry-run
pnpm panel
```

`--dry-run` 走确定性规则剧本，不代表真实模型的自然语言理解能力。问数结果带 query id、指标口径、统计区间和数据范围；无权访问的范围应返回拒绝，不应通过换时间窗或过滤条件绕过权限。

M6 阶段收尾状态与证据索引见 [M6-project-showcase](docs/M6-project-showcase.md) 与 [M6-evidence-index](docs/M6-evidence-index.md)。

## 技术栈与工程验证

- TypeScript / Node.js / pnpm；pi agent / AI SDK；Zod schema 校验。
- React 19 / Vite 工作台；MCP 工具服务；DuckDB 与自建轻量语义层。
- Vitest 回归测试；固定题集、golden 打分、调用 ledger 与 ADR 记录。

阶段验收材料集中在：

- [M3 评测报告](docs/M3-eval-report.md)：rihua A/C 对比与记忆链路证据。
- [M4 门禁报告](docs/M4-gate-report.md)：语义层、权限治理及 ChatBI 50 题 dry-run 首跑。
- [M5 门禁报告](docs/M5-gate-report.md)：澄清、自纠错、口径裁决与工作台；含 2026-11-21 后续勘误。
- [M5.5 门禁报告](docs/M5.5-gate-report.md)：统一路由、数据中台接入、会话记忆及用量统计。
- [M7 门禁报告](docs/M7-gate-report.md)：Pi SDK 生态迁移（M7-0 预备 + 13 个执行包）签字状态、7 项判据与全量回归实测（纪律 v3.3）。
- [真实模型 PRD 样例](docs/examples/prd-real-glm53flash-20261123.md)：`glm-5.3-flash` 基于模拟评论与模拟数仓产出的非降级 PRD 归档（覆盖率 6/6，评审 pass）。

### 评测口径与限制

- ChatBI 的 `50/50` 是 **dry-run 确定性回归题集**结果，不是模型准确率。真实模型 50 题跑批尚未执行。
- M3 A/C 数字来自固定模拟数据、单一命题和单次跑批；报告明确人工评分只做一轮，不能当作稳定统计结论。
- 评论数据是 200 条原创手写模拟文本；销售 / 数仓数据也由固定种子生成。不得描述为真实电商采集、真实销售或生产效果。
- 小样本题集与真实模型边界见 [评测计划](docs/real-model-evaluation-plan.md)：route 固定 3 题 canary 已运行并记录为 3/3（定向 smoke，不是总体准确率）；ChatBI canary 尚未运行。完整固定题集为计划初稿，需人工复核标签后再扩测。

## 运行配置

真实模型模式需要在本地 `.env` 设置 `ZHIPU_API_KEY` 与 `ZHIPU_BASE_URL`，变量名见 `.env.example`。不要提交密钥。没有配置时使用 `--dry-run` 跑本地演示。

常用命令：

| 用途 | 命令 |
|---|---|
| 全链路产品调研 | `pnpm dev --topic "<命题>"` |
| 产品调研 dry-run | `pnpm dev --dry-run --topic "<命题>"` |
| 统一入口 | `pnpm ask --input "<问题或命题>" [--dry-run]` |
| 同会话追问 | `pnpm ask --input "<追问>" --session <id> [--dry-run]` |
| ChatBI dry-run | `pnpm chatbi --ask "<问题>" --dry-run` |
| ChatBI 50 题 dry-run | `pnpm eval:chatbi --dry-run` |
| rihua A/C 评测 | `pnpm eval:compare` |
| 启动工作台 | `pnpm panel` |
| 用量统计 | `pnpm usage [--task <id> / --session <id>]` |
| 类型检查 / lint / 测试 | `pnpm typecheck` / `pnpm lint` / `pnpm vitest run --pool=threads` |

## 数据声明

`data/` 全部是模拟数据，仅用于演示与自测，不代表真实采集或真实销售。数据集来源、记录数和覆盖范围见 [data/dataset-manifest.json](data/dataset-manifest.json)。项目不包含爬虫，也不接真实电商 API。
