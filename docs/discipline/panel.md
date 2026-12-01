# 面板纪律分册（主册 §3 面板条与附录 B 面板部分）

> 本分册从 [CODING-DISCIPLINE.md](../../CODING-DISCIPLINE.md) v2.0 拆出，规则编号保持不变。主册见 [CODING-DISCIPLINE.md](../../CODING-DISCIPLINE.md)。

## 3. 仓库布局红线（面板条）

| 编号 | 规则（硬约束） | 为什么 | 判定方式 |
|---|---|---|---|
| R-LAY-03 | `panel/ui/` 只经 HTTP/SSE 消费任务产物与事件流，**不得反向依赖**业务流水线、子 Agent 或主控编排 | 前端视图层必须与后端执行完全解耦 | 检查 `panel/ui/` 的 import 来源 |
| R-LAY-09 | **面板 import 边界**：`src/panel/ui/` 的 import 白名单只有 `core/` 与 `contracts/`，禁止直接 import `pipelines/*`、`agents/*`、`supervisor/*`、`mcp/*`、`evals/*`；Node 宿主 `src/panel/{server,workbench}.ts` 在 M9-4 纯 Web 化后可作为唯一应用入口直调 `src/supervisor/` 与共享只读数据源（M9-4 前保持现状） | 保持前端与业务解耦，同时消除子进程冷启动延迟并复用常驻 DuckDB 连接（裁决 #15） | 静态扫描 `src/panel/ui/` import 全部落在 `core/` 或 `contracts/` 内；M9-4 前全 `src/panel/` 维持白名单 |

## 附录 B（面板命令）

| 用途 | 命令 | 状态 |
|---|---|---|
| 构建面板前端 | `pnpm panel:build` | 可用（M5） |
| 启动智能工作台 | `pnpm panel` → http://127.0.0.1:4321 | 可用（M5；M5.5 起单输入框自动路由；M9 起作为唯一应用入口） |
