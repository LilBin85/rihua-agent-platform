# rihua-agent-platform

基于 [pi](https://pi.dev) 的企业智能体平台：一个自写编排底座（状态机 + blackboard + 成本账本），两条业务流水线（产品调研 / 智能问数）。

| 文档 | 内容 |
|---|---|
| [platform-blueprint.md](platform-blueprint.md) | 平台级设计与技术选型 |
| [rihua-agent-architecture.md](rihua-agent-architecture.md) | 应用一（调研流水线）详细设计 |
| [CODING-DISCIPLINE.md](CODING-DISCIPLINE.md) | 编码纪律，开发期唯一权威 |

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

## 当前进度

M1-A：工程骨架与门禁基线（上述四条命令全绿）。业务代码自 M1-B 起进入 `src/pipelines/rihua/`。
