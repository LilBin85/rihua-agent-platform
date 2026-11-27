# 本地演示指南

本演示使用仓库内的模拟数据和确定性 dry-run provider，不访问模型 API、不产生 API 费用。目标是验证代码路径与观测产物，不评估真实模型的理解质量。

## 环境

- Windows PowerShell 7
- Node.js `>=22.19`
- pnpm `12.21.0`
- 首次运行前已执行 `pnpm install`

## 一键演示

在仓库根目录执行：

```powershell
./scripts/demo.ps1
```

脚本会构建 DuckDB 模拟数仓，并顺序运行统一入口路由、歧义澄清、ChatBI 查询、越权拒绝、未来年份无数据、会话追问。每次运行使用新的 ASCII task/session id，避免覆盖已有任务数据。演示数据都位于 `tasks/`，便于重复打开面板查看。

完成后启动面板：

```powershell
pnpm panel
```

浏览器访问 <http://127.0.0.1:4321>。在任务列表中检查路由、问数成功、越权拒绝、未来日期无数据与多轮会话；打开任务详情查看状态事件、ledger 和答案产物。

## 分场景手动运行

每条命令均可独立执行，`--dry-run` 不使用真实模型：

```powershell
pnpm ask --dry-run --input "2025年各品类销量是多少" --task-id demo-chatbi-route
pnpm ask --dry-run --input "帮我看看这个" --task-id demo-clarify
pnpm chatbi --ask "2025年洗衣凝珠卖了多少钱" --dry-run --task-id demo-chatbi-answer
pnpm chatbi --ask "2025年西南地区洗衣凝珠销量是多少" --dry-run --task-id demo-chatbi-denied
pnpm chatbi --ask "2026年洗衣凝珠销量是多少" --dry-run --task-id demo-chatbi-out-of-range
pnpm ask --dry-run --input "2025年销量是多少" --session demo-follow-up
pnpm ask --dry-run --input "那华南呢" --session demo-follow-up
```

任务 ID 如已存在，可在命令中改为新的 ASCII 字符串。CLI 输出会打印 task id 与终态；文件产物在 `tasks/<task-id>/`。

## 预期观察点

| 场景 | 预期行为 | 证据位置 |
|---|---|---|
| 明确的问数输入 | 路由到 ChatBI，最终答案包含指标口径、统计区间与 query id | `tasks/<task-id>/route/decision.json`、`answer/answer.md`、`answer/result.json` |
| 模糊输入 | 进入 `CLARIFYING`，返回“查数据 / 做调研”选项，不猜意图 | `tasks/<task-id>/state.json`、`route/decision.json` |
| 有效问数 | 通过语义层执行受控 SQL；结果只代表模拟数仓 | `tasks/<task-id>/answer/`、`ledger.jsonl` |
| 越权区域 | 返回 `DENIED`，保留治理错误，不通过更改用户过滤条件绕过 | `tasks/<task-id>/state.json`、`events.jsonl` |
| 超出覆盖的 2026 整年 | 保留原统计区间，返回无数据及模拟数仓截止日；UI 可由用户主动点选“改查 2025 年”另开一轮 | `tasks/<task-id>/answer/result.json`、`answer/answer.md`、事件文件 |
| 会话追问 | 第二轮继承上一轮的指标/时间范围，并应用用户新增的区域筛选 | `tasks/_sessions/<session-id>/conversation.jsonl`、对应任务产物 |

## 验证与清理

演示后可运行：

```powershell
pnpm typecheck
pnpm lint
pnpm vitest run --pool=threads tests/chatbi.test.ts tests/chatbi-self-correct.test.ts tests/panel-story.test.ts
pnpm panel:build
```

`tasks/` 是运行期产物且被 git 忽略。可以在项目面板的对话菜单中删除本次演示会话；也可在确认路径后自行清除本次脚本打印的 task/session id 对应目录。不要清除其他任务数据。DuckDB 文件可用 `pnpm dw:build` 重建。
