# 代码审查与整改交付记录（M7-12，2026-11-29）

审查口径：`ocr_preview` 返回 `total_files: 0`（工作树干净、无 diff），所以做的是**全仓审查**而不是 diff 审查。
四个只读通道分别覆盖 `src/core`、`src/pipelines`、`src/panel`（前后端分开）、`src/mcp` + 入口层。

## 0. 门禁证据（本轮实跑）

```
npx tsc --noEmit            → TSC_EXIT=0（无输出）
npx eslint .                → LINT_EXIT=0（0 error / 0 warning）
npx vitest run              → Test Files 66 passed (66) / Tests 556 passed (556)
npx vite build --config src/panel/vite.config.ts
                            → 118 modules，353.82 kB；产物中 node:* 0 命中
npx tsx src/index.ts --topic "洗衣凝珠市场洞察" --dry-run
                            → taskId=洗衣凝珠市场洞察-f7392968 state=DONE  exit=0
npx tsx src/index.ts --ask "2025年洗衣凝珠的销量是多少" --dry-run
                            → taskId=2025年洗衣凝珠的销量是多少-1a30aee5 state=DONE status=ok  exit=0
npx tsx src/index.ts --input "洗衣凝珠的销售额是多少" --dry-run
                            → kind=chatbi intent=chatbi confidence=0.95 method=keyword  exit=0
```

拆分后的面板真机冒烟（Edge headless + playwright-cli，本地 `pnpm panel` 起服务）：

```
GET /                      → 200（436 B）
GET /api/tasks             → 200（12,723 B）
首页截图                    → 侧栏 + 示例 + 输入框正常
点「数据中台」              → 雷达图 + 折线图 + 口径说明正常
点一条问数对话              → 轨迹时间线双事实源 + Pi session 元数据表 + 答案卡 ¥58,244,280 正常
```

基线对比：上次提交 `cf8f9e0` 记录 535 tests；本轮 556（+21 条回归用例）。

## 1. 已改

### P0（安全 / 数据完整性）

| 项 | 改动 | 证据 |
|---|---|---|
| 面板任意文件读取 | `core/inspect.ts` 新增 `resolveTaskDirectory()`（空串/保留目录/路径分隔符/`..`/符号链接/必须直系子级），`readArtifact`、`readTaskSnapshot`、`readTaskSessions` 统一走它；`readArtifact` 追加 `realpath` 包含性校验 | `GET /api/tasks/..%5C/artifact?path=secret.txt` → 400（改前可读出任务目录上一级文件） |
| 面板进程可被打崩 | `panel/server.ts` 的 `decodeURIComponent` 包 try → 400 | `GET /%` → 400，随后正常请求仍 200 |
| dispatch CSRF | 非同源且非 `application/json` 的 dispatch 请求回 415（跨站简单请求无法伪造该 content-type） | 新增用例 |
| 运行中任务被删 | `panel/workbench.ts` 删除前探 `.run.lock`，被存活进程持有即抛 `TaskLockError`，服务端回 409 | 新增用例「运行中的任务拒绝删除（409），释放锁后可删」 |
| LLM 预扣被误回收 | `types.ts` 的 LLM 预扣补 `ownerPid`/`ownerHostname`（可选，历史记录兼容）；`ledger.ts` 抽出 `isRecoverableReservation()`：只有「同机 + 进程确证已退出」才回收，字段缺失一律不回收；`ownerIdentity()` 允许注入 pid/hostname（测试用死 pid 模拟崩溃） | 新增用例「同机存活的在途 LLM 预扣不被第二个 Ledger 回收」「同机已退出进程的 LLM 预扣被回收为保守失败行」 |
| 品类名跨源漂移 | `rihua/clarify.ts` 新增 `canonicalCategory()`（`衣物柔顺剂`→`柔顺剂`），`market.ts` 的 DW 过滤值走归一；`detectTopicAmbiguity` 也接受 canonical 写法 | 新增 `tests/rihua-category-canonical.test.ts`：逐项比对 `data/dw/semantic-model.yaml` 的 `dimensions[category].values`，漂移即红 |

### P1（正确性）

| 项 | 改动 | 证据 |
|---|---|---|
| 会话末尾半行导致会话永久不可读 | `core/session.ts` 新增 `repairTrailingPartialLine()`，在写路径（`ensureConversation`，调用方持会话锁）里：半行截到上一个换行，完整缺换行则补 `\n` | 新增 2 条用例 |
| `structured-turn` 异常上抛打成 FAILED | 循环外 `catch` 返回失败信封 + gap（兑现 `runLlmNode` 契约） | 类型/契约层改动，未补用例（需 stub `createAgentSession`，未为此建测试基建）——**已知薄弱点** |
| 路由分类异常无诊断 | `core/routing.ts` 的 `catch` 落 stderr（含原因），不再无声返回 null | 代码路径，无独立用例 |
| `features.json` 损坏把任务打成 FAILED | `rihua/nodes/critic.ts`、`finalize.ts` 改 `safeParse` + 「0 需求 + 文件级 gap」降级（与"文件缺失"同口径） | `tests/critic.test.ts` 2 条、`tests/rihua-market.test.ts` 1 条 |
| memory writer 在 round>1 取错产物 | `rihua/memory/writer.ts`：只有 `roundVaries` 的产物（prd/review）按轮次拼名，其余按自身文件名 | `tests/memory-writer.test.ts` 1 条 |
| chatbi 终态缺 `result.json` 静默重跑 | `chatbi/state-machine.ts` 新增 `readTerminalResult()`：缺失/非法 JSON/不合契约显式报错；首个状态转移的 `from` 改取持久化 `state.state` | `tests/chatbi.test.ts` 3 条 |
| 面板前端 6 处缺陷 | `App.tsx`：轨迹列表稳定 `key=story.id`（`story.ts` 输出 `event-<序号>`）、SSE `JSON.parse` 包 try、`ReportCard`/`DataView` 加 cancelled + 失败文案 + `Error.message`、`RuntimeTracePanel` 依赖去掉每秒变的 `snapshot.updatedAt`、`dateRange` 条件渲染、`rows/gaps/dimensions/filters` 用 `Array.isArray` 兜底、删不可达分支 | `tests/panel-server.test.ts` + panel 系列 8 文件 75 例全绿 |
| 面板语义层解析无校验 | `workbench.readSemanticDoc()` 改用 `contracts/data-platform.ts` 的 zod 契约（`parseSemanticDoc`），缺字段给字段级可读错误而非 `undefined` 500 | `tests/panel-overview.test.ts` 走真实 YAML |

### 简化（净删除重复/死代码）

| 项 | 变化 |
|---|---|
| 面板 DTO 双写 | 新建 `src/contracts/data-platform.ts`（136 行 zod，唯一真源）；`workbench.ts` 708→546（-162）、`ui/api.ts` 205→128（-77） |
| `story.ts` 模板重复 | 678→587（-91）：抽 `pushTrace` 闭包，15 个分支只留 label/detail/tone |
| `panel/server.ts` 每帧 5 次 `statSync` 的 changeToken | 567→542（-25），改为 1Hz 直推 |
| `core/retry.ts` 死函数 | 95→18（-72）：删 `retryWithBackoff`/`callToolWithTimeout` 及 3 个类型（全仓零调用） |
| 零碎 | `labels.ts` 的 `trimZero` → 复用 `chart-math.round`；`App.tsx` 的 `MANAGED_NODES` 标签从 `NODE_LABEL` 派生；`settingsSchema`/`PanelAgentSettings` 别名删除；`ManagedSkill`/`AgentSettings` 由契约派生 |

### App.tsx 拆分（第二轮，纯机械搬移）

`App.tsx` 1250 → 345 行，按「一轮对话 / 一张答案卡 / 一条轨迹 / 一页数据 / 一页设置」切开：

| 文件 | 装什么 | 行数 |
|---|---|---|
| `turn.tsx` | `StepLine` / `StepFlow` / `UsageStrip` / `ReportCard` / `Clarify` / `TaskTurn` | 225 |
| `answer-card.tsx` | `AnswerCard`（产物拉取与数字渲染的集中点） | 205 |
| `data-view.tsx` | `DataView`（数仓概览 + 雷达/折线） | 211 |
| `runtime-trace.tsx` | `RuntimeTracePanel`（轨迹与节点 session 元数据） | 110 |
| `settings-view.tsx` | `MANAGED_NODES` + `AgentSettingsView` | 92 |
| `App.tsx` | 壳：`EXAMPLES` / `newSessionId` / `PIPELINE_LABEL` / `StateDot` / `Workspace` / `App` | 345 |

零逻辑、零样式、零重命名：`git diff --stat src/panel/ui/App.tsx` = `8 insertions(+), 853 deletions(-)`（删除全是搬走的组件体）。
`StateDot` 因被 Workspace 的会话列表使用而留在 `App.tsx`；`MANAGED_NODES` 只被 `AgentSettingsView` 使用，随其搬走。

合计（含第二轮拆分包，按工作树统计）：源码改动 26 个文件 + 新增 7 个文件；面板侧净减约 224 行，`App.tsx` 单文件 1250→345；新增测试 431 行。业务代码净增主要来自 `contracts/data-platform.ts`（136 行 zod 契约）与三处降级/校验逻辑（≈150 行）。

## 2. 发现未改

1. **`request-budget` 结算顺序**（审计建议：先交付结果再结算）。实跑否决：3 条既有用例依赖「结算失败 ⇒ 该次调用记为 error」（`afterLedgerAppend` 抛错正是崩溃模拟），改成静默会在成功调用上吞掉账本失败。已在实施中完整回滚，保留现状并记录理由。
2. **`ledger.isExhausted` / `updateBudgets` 仅测试使用**（约 20 行）：删除要同步改 TUI 与状态机的预算口径，收益不足；`acquireTaskRunLockSync` 反而因面板删除守卫获得了生产调用，**不删**。
3. **`rihua/models.ts` 的 dry-run `chat()`/`complete()`**：审计称零调用，实际经 `core/harness/model-runtime.ts:598` 的桥接仍存活（dry-run 走的就是它），**不删**（审计结论有误）。
4. **`rihua/types.ts` 8 个、`constants.ts` 4 个 re-export**：R-TYP-06 明确要求保持既有 import 路径，删掉是违纪，不删。
5. **`SCOUT_TOOLS` 与 `defineTool` 参数 schema 重复**（~20 行）：属工具契约，改动风险大于收益。
6. `core/routing.ts` 的 `research|chatbi|uncertain` 业务词汇（M5.5 既有裁决）。
7. MCP 脱敏只覆盖配置里的 `${VAR}` 值，运行时下发的 token 原样透传（`mcp/client-manager.ts`）。
8. `DuckDBInstance` 从不 close（进程退出即释放；TUI/CLI 都是短生命周期）。
9. `readMetricUsage` 只取 readdir 前 200 条且无序：任务数 >200 时热度会随目录顺序静默漂移。
10. ~~`App.tsx` 仍 1213 行未拆~~ → 已按第二轮的拆分包落地（见上）。
11. `App.tsx` 仍硬编码 5 个节点 id：`CUSTOM_SKILL_NODE_NAMES` 是值导出，import 会把 zod 拉进前端 bundle。
12. 面板与语义层仍有两套形状：`contracts/data-platform.ts` 只承载「面板投影」（含 `columns` 派生），语义层校验真源仍在 `mcp/dw/semantic/schema.ts`（面板禁止 import `mcp/`）。

## 3. 砍过什么（显式做减法）

- 砍掉 `retryWithBackoff` / `callToolWithTimeout` 两条退避实现：LLM 退避已由 Pi 的 `retrySettings` 承接，工具重试由调用方按 `TOOL_RETRY_LIMIT` 显式写循环。
- 砍掉面板 10 个重复 DTO 与 4 个手写校验器（`requireText/requireObject/requireList/requireTextList`），由 zod 契约取代。
- 砍掉 `changeToken` 变更令牌：1Hz 单连接，每帧重新读快照的代价可忽略，令牌只是省了 5 次 `statSync` 却带来一整套状态。
- 砍掉「抽 `core/harness/tool-gate` 合并 `query-tools.ts` 与 `scout.ts` 两份工具准入门」：只有 2 个用例，R-SIM-02 允许重复；且要往 `core` 塞工具准入语义，风险 > 收益（≈60 行）。
- 砍掉「合并 `rihua/memory/` 6 个文件」「合并 `chatbi/arbitrate.ts` 与 `nodes/arbitrate.ts`」：职责正交，合并只增耦合。
- 砍掉「`workbench` 表清单改 `information_schema` 自动发现」：展示集是产品决定，不是数据决定。
- 砍掉 P1-6 的 `available:false + note` 降级形态：要加 DTO 字段 + UI 渲染路径，而语义层 YAML 坏掉应该立刻可见（字段级可读错误已经是 R-ERR-03 的可见失败）。

## 4. 分层与红线复核

- `src/core/` 仍未出现品类/评论/指标/PRD/广告法类业务词（新增的 `resolveTaskDirectory`、`isRecoverableReservation`、`repairTrailingPartialLine` 均为底座语义）。
- `pipelines/rihua` 与 `pipelines/chatbi` 仍互不 import。
- `panel/` 新增 import 只有 `contracts/data-platform.ts`（R-LAY-09 允许 core + contracts）；`contracts/` 只依赖 `zod`；`vite build` 通过且产物无 `node:*`。
