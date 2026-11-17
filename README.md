# rihua-agent-platform

基于 [pi](https://pi.dev) 的企业智能体平台：一个自写编排底座（状态机 + blackboard + 成本账本），两条业务流水线（产品调研 / 智能问数）。

| 文档 | 内容 |
|---|---|
| [platform-blueprint.md](platform-blueprint.md) | 平台级设计与技术选型 |
| [rihua-agent-architecture.md](rihua-agent-architecture.md) | 应用一（调研流水线）详细设计 |
| [CODING-DISCIPLINE.md](CODING-DISCIPLINE.md) | 编码纪律，开发期唯一权威（含第 14 章口径裁决表） |

## 环境

- Node ≥ 22.19（`package.json` 的 `engines` 已声明）
- pnpm（锁精确版本，单一 lockfile）

## 命令

| 用途 | 命令 |
|---|---|
| 安装依赖 | `pnpm install` |
| 类型检查 | `pnpm typecheck` |
| 单元测试 | `pnpm test` |
| 单文件测试 | `pnpm test tests/<file>.test.ts` |
| Lint | `pnpm lint` |
| 跑一轮调研（真实模型） | `pnpm dev --topic "<命题>"` |
| 跑一轮调研（零成本自检） | `pnpm dev --dry-run --topic "<命题>"` |
| 启动 mcp-rihua-data（stdio） | `pnpm mcp:rihua-data` |

跑真实调研前需在本地 `.env` 配置 `ZHIPU_API_KEY` 与 `ZHIPU_BASE_URL`（键名见 `.env.example`，取值不入库）；未配置时 CLI 会直接报缺少哪个变量。`--dry-run` 用确定性 provider，不联网、不消耗 token。

## 目录结构

```
src/
  index.ts                  # 唯一应用入口（CLI 装配）
  pipelines/rihua/          # 应用一：调研流水线（M1–M3 内联，M3 机械搬运到 core/）
    types.ts                # Zod 契约（唯一真源）
    constants.ts            # 预算表 / 单写者目录映射 / 文件名
    blackboard.ts           # 任务目录 / 幂等 / 续跑 / 事件
    ledger.ts               # 成本账本 + 预扣式预算
    state-machine.ts        # 编排 + 四条守卫
    models.ts               # 模型档位与 provider（智谱 GLM）
    nodes/                  # plan / scout 节点
  mcp/rihua-data/           # MCP server：评论 / 竞品 / 销量（只读）
data/                       # 数据集（模拟数据，见下方声明）
tasks/                      # 运行期产物（gitignore）
tests/                      # 单元测试与测试辅助
```

## 当前进度

M1 四个包已完成，8 条验收标准证据已齐，待人工门禁签字：

- **M1-A** 工程骨架与门禁基线：四条命令全绿、单一 lockfile
- **M1-B** blackboard + 状态机 + ledger：幂等复用、断点续跑、预扣回滚
- **M1-C** 数据集 + `mcp-rihua-data`：三工具只读可用、返回带 `sourceId`
- **M1-D** Scout agent loop：真模型两闸（15 轮上限 / 边际收益归零）+ 断点续采

下一步为 M2（Analyst / Designer / Critic + skills + 返工循环 + 预算降级阶梯）。

## 数据声明（R-DAT-02）

- `data/` 下全部为**模拟数据**，仅供演示与自测，不代表任何真实采集或真实销售
- 评论 200 条：**原创撰写**，未复制任何平台真实用户评论原文；撰写前参考公开报道中的常见痛点（外膜溶解、单颗克重、单次成本、留香强度、包装与儿童安全、深色衣物残留等）
- 竞品参数 6 个 SKU、销量 48 条（区域 × 月份），销量为模拟值
- 机器可读声明见 `data/dataset-manifest.json`（`isSynthetic: true`），口径依据见纪律第 14 章裁决 #16
- 本项目不包含爬虫，不接真实电商 API

## 成本口径

账本 `tasks/<task_id>/ledger.jsonl` 逐条记录每次 LLM 与 tool 调用（tokens / costCNY / latencyMs / status），所有成本数字均从账本派生。单次真实调研（Scout 采集 120 条评论）实测约 **¥0.018**、端到端约 **40 秒**。
