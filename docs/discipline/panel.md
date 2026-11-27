# 面板纪律分册（主册 §3 面板条与附录 B 面板部分）

> 本分册从 [CODING-DISCIPLINE.md](../../CODING-DISCIPLINE.md) v2.0 拆出，规则编号保持不变。主册见 [CODING-DISCIPLINE.md](../../CODING-DISCIPLINE.md)。

## 3. 仓库布局红线（面板条）

| 编号 | 规则（硬约束） | 为什么 | 判定方式 |
|---|---|---|---|
| R-LAY-03 | `panel/` 只消费 core 事件总线（RPC/SSE），**不得反向依赖** `pipelines/` | 面板是可砍项（M5），不能成为主链依赖 | 检查 `panel/` 的 import 来源 |
| R-LAY-09 | **`panel/` 的 import 白名单只有 `core/` 与 `contracts/`**：禁止直接 import `pipelines/*`、`mcp/*`、`evals/*`；跨进程通信只走事件总线（RPC/SSE） | 面板是 M5 可砍项；若允许它直连 pipelines，将来拆分就变成动业务代码而非搬家（裁决 #15） | 检查 `panel/` 全部 import 来源是否落在 `core/` 或 `contracts/` 内 |

## 附录 B（面板命令）

| 用途 | 命令 | 状态 |
|---|---|---|
| 构建面板前端 | `pnpm panel:build` | 可用（M5） |
| 启动智能工作台 | `pnpm panel` → http://127.0.0.1:4321 | 可用（M5；M5.5 起单输入框自动识别意图） |
