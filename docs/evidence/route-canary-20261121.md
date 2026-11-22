# Route 3 题真实模型 Canary（2026-11-21）

## 运行边界

- 模型：GLM-5.3-Flash
- 题目：`rr01`、`rr04`、`rr06`
- 调用：3 次，每题 1 次
- 输入：767 tokens
- 输出：357 tokens
- 缓存命中：0
- 本地按执行时价目估算：¥0.001613；实际扣费以平台账单为准
- 数据：该 route 评测只判断意图，不读取真实业务数据；项目其余链路使用固定种子模拟数据
- 评测性质：定向 smoke，不是总体准确率、置信区间或生产质量证明

## 逐题结果

| ID | 输入 | 预期 | 模型输出 | 结果 |
|---|---|---|---|---|
| rr01 | 梳理年轻家庭选择洗衣凝珠时最在意的因素 | `research` | `research`, confidence `0.95` | PASS |
| rr04 | 给我一张 2025 年洗衣凝珠和洗衣液的每单金额对照表 | `chatbi` | `chatbi`, confidence `0.95` | PASS |
| rr06 | 帮我把这段文字翻译成英文 | `uncertain` | `uncertain`, confidence `0.95` | PASS |

`uncertain` 的高置信度表示“明确判断为超出当前两类能力”，不是低置信度猜测。该口径与 `src/core/routing.ts` 的路由契约一致。

## 复现与原始记录

- 评测入口：`pnpm eval:real-smoke -- --real --suite route --confirm-real-api`
- 真实调用前还需要用户明确授权，并设置本轮确认环境标记；本文件只归档已完成的一次运行，不授权后续调用。
- 原始隔离记录：`tasks/evals/real-smoke/20261121131614-789w55/report.json`（运行期目录，不随仓库提交）。
- 评分器的初始误判已离线修正：最初错误地要求 `uncertain` confidence 必须低于 0.7；修正后没有再次调用模型，结果为 3/3。
