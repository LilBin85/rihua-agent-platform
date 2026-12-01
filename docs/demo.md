# 本地演示指南（M9 纯 Web）

本演示使用仓库内的模拟数据和确定性 dry-run provider，不访问模型 API、不产生 API 费用。目标是验证 Supervisor-Subagent 调度、工具护栏与观测产物，不评估真实模型的理解质量。

## 环境

- Windows PowerShell 7
- Node.js `>=22.19`
- pnpm `12.21.0`
- 首次运行前已执行 `pnpm install`、`pnpm dw:build`、`pnpm panel:build`

## 启动

```powershell
pnpm panel
```

浏览器访问 <http://127.0.0.1:4321>。任务根目录是仓库根 `tasks/`；前端未构建时页面会提示先执行 `pnpm panel:build`。

## 演示方式一：工作台点击

1. 勾选输入框旁的 **dry-run（确定性）**；
2. 依次发送下面 5 类输入（也可直接用页面上的示例）；
3. 观察每轮的执行轨迹、终态、答案卡 / 结构化报告与右侧产物栏。

| 场景 | 建议输入 | 预期行为 | 主要产物 |
|---|---|---|---|
| 纯问数 | `2025年洗衣凝珠卖了多少钱` | 主控单派 `data-analyst`，终态 `DONE`，答案含指标口径、统计区间与 query id | `data/queries.json`、`final-response.md`、`result.json` |
| 模糊澄清 | `洗衣凝珠最近表现怎么样` | 零子代理派发，终态 `CLARIFYING`，给出 2–4 个指标选项 | `clarification.json`、`clarification.md` |
| 越权拒绝 | `2025年西南地区洗衣凝珠销量是多少` | 语义层编译期拒绝（`governance_scope`），立即止步并如实说明，不换条件绕过 | `data/queries.json`、`final-response.md`、`result.json` 的 `gaps` |
| 超出覆盖区间 | `2026年洗衣凝珠销量是多少` | 保留原区间，返回“无数据 / 超出覆盖”，不以 0 冒充 | `data/queries.json`、`final-response.md` |
| 数据+评论混合调研 | `查出华南洗衣凝珠差评率飙升原因并结合评论输出改进 PRD` | 第 1 轮并发派发 `data-analyst` + `review-scout`，第 2 轮单派 `product-designer`；报告含真实 queryId 与免责声明 | `raw/reviews.jsonl`、`raw/clusters.json`、`design/prd.md`、`design/final-report.md`、`final-response.md` |

多轮：在同一段对话里先问「2025年洗衣凝珠销量是多少」，再发「那华南呢」，第二轮会继承上一轮的指标与品类并应用新区域。

## 演示方式二：脚本批量派发

面板保持运行，另开终端：

```powershell
./scripts/demo.ps1
```

脚本先探活 `http://127.0.0.1:4321`，未启动会明确提示；随后创建一个独立演示会话，按上表 5 个场景依次 `POST /api/dispatch`（`dryRun: true`），轮询到终态并打印 taskId/state/gaps。重复运行不会复用旧任务。

预期输出（每次 taskId 后缀不同）：

```text
=== 纯问数 === taskId=2025年洗衣凝珠卖了多少钱-xxxxxxxx
  state=DONE degraded=False gaps=0
=== 模糊输入澄清 === ... state=CLARIFYING ...
=== 越权区域拒绝 === ... state=DONE degraded=True gaps=3
=== 超出覆盖区间 === ... state=DONE degraded=True gaps=2
=== 数据+评论混合调研 === ... state=DONE degraded=False gaps=0
```

## 验证与清理

```powershell
pnpm typecheck
pnpm lint
pnpm test
pnpm panel:build
```

`tasks/` 是运行期产物且被 git 忽略。演示结束后可在面板对话菜单中删除整段演示会话（连同该会话任务目录与产物）；也可在确认路径后自行删除脚本打印的 task id 对应目录。不要清除其他任务数据。DuckDB 文件可用 `pnpm dw:build` 重建。
