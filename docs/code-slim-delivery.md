# 代码精简交付记录（2026-12-02）

任务来源：`/open-code-review` 全仓精简审计 → 三阶段执行（P0 / P1 / P2）。基线 `0fc1da3`（M9 总门禁），
落地提交 `af60a2d`（P0）、`c076f59`（P1）、`d8fdf04`（P2）。

> OCR 说明：`ocr_preview` 在 workspace 模式下返回 0 个可审文件（工作树干净），本轮无 diff 可审，
> 因此按「完整代码」要求对 HEAD 全仓审计（src 83 文件 22967 行 + tests 54 文件 15776 行 + evals 12 文件 2301 行）。

## 一、结果

| 项 | 基线 | 交付后 | 变化 |
|---|---|---|---|
| src | 22967 行 | 22166 行 | **-801（-3.5%）** |
| evals | 2301 行 | 2201 行 | **-100** |
| tests | 15776 行 | 15266 行 | **-510（-3.2%）** |
| 合计 | 41044 行 | 39633 行 | **-1411 行**（86 文件，+989 / -2452） |
| 测试用例 | 419 | 394 | -25（全部为被测对象已删，无空转/跳过） |

计划预估源码 -1150~1250 行，实际 -901 行（达成率约 75%）。差额来自三处有意取舍（见第四节）：
P2 的「同构合并」在抽出 helper 后净收益远小于按重复块面积估算的值（harness 组 -37、agents 组 -87），
而 P3 会话装配去重（-120）与 attempt 跟踪器（-50）按风险被砍。

## 二、已改

**P0 死代码与恒等写法（`af60a2d`，-336 行）**
- core：删 `agentRuntime→streamFor→streamError→assistantError` 死链路（-46）、3 个零引用类型别名、
  `AgentRuntimeBinding`；ledger 4 处重复空文件守卫；`session` 两个同构函数合一 + `lstatOrNull` 单份；
  `Budget` 类型单一定义。
- agents/supervisor/contracts：13 个零引用类型别名、`SUPERVISOR_STATES`/`SupervisorState`/
  `SupervisorExtensionFactory`；`review-scout` 不可达内层 `safeParse`。
- panel：`deleteTaskTranscripts`/`taskTranscriptsDirOf`/`renderMiniMarkdown`/`Managed*` 别名、头像 SVG 与
  `removeMcp`/`removeSkill` 去重、`readSettings` 单份、`stateTone` 共享、`turn.tsx` 同构双分支、charts 死参数。
- evals/mcp：死导出与死参数表；`isDirectRun`/`loadLocalEnv`/`readQueriesFile` 各收一份。
- tests：6 份 `makeToolCall` 与 2 份 `readEvents`/`readState` 收进 `tests/helpers/`；删 `_tui` 死用例。

**P1 删「只被测试使用」的 legacy API（`c076f59`）**
- `ledger.reserve/commit/rollback/buildLine` + `updateBudgets`（-108）、`blackboard.saveBudgets`（-10）、
  `session.appendSessionTurn/readSessionPendings/latestSessionFacts` 与旧 `turns.jsonl` 懒迁移（-99）、
  `budget-guard.resolveBudgets/clampToGlobal` + `PlanBudget*`（-35）、`core/llm-node.ts` 外壳（-48）、
  `memory/writer` 旧 plan.json 回退链路（-100）、`evals/real-smoke` 死计量与 `safeCostCny`（-70）。
- 测试同批删改：`llm-node` 8 例、`session` 旧迁移 5 例、`budget-guard` 3 例、`agent-session-retry` 1 例；
  其余 fixture 迁到 `saveBudgetPolicy` / `begin+commitSessionTurn` / `reserveAttempt` 三态。
- **门禁未丢**：`DEFAULT_STRUCTURED_MAX_OUTPUT_TOKENS` 下发断言迁到活入口；2s/4s/8s 退避序列断言保留。

**P2 同构合并与契约单一真源（`d8fdf04`）**
- 契约：`submit_research_report`/`save_batch`/`request_clarification`/`deliver_final_response` 由 zod
  `z.toJSONSchema` 派生（描述元数据保留），删手写 TypeBox ~120 行；`list_reviews` 因 `.default()` 在
  input/output 两模式语义不等价，保留 TypeBox 并留注释。
- harness：错误/中止流三份合一、重试退避桥 `createRetryBackoffBridge`（subagent-runner/structured-turn/
  supervisor 三处）、消息提取三份合一、trace/settlement/runtime/锁等待/压缩边界各自合一。
- 原子写三份 → `core/atomic.ts`；JSONL 解析三份 → `core/jsonl.ts`；gap 去重与 PII 脱敏五份 →
  `core/diagnostics.ts`；记忆 DONE 双分支单次落盘；`toRunResult`；render 清单 `map` 化。

## 三、发现未改（只报告，不在本轮白名单）

- `src/core/session.ts` 的 `SESSIONS_DIR='_sessions'` 与 `constants.ts` 的 `SESSIONS_DIR='sessions'` 同名不同义。
- `agent-settings.ts` 的 `readJsonDocument` 与 blackboard/session 的 JSON 读取错误语义不同，未合并。
- `core/llm-provider.ts` 的 `completionStream` 错误流是「同步 push + 三态」，与新版 `queueMicrotask` 版不同构。
- `panel/server.ts` 与 `workbench.ts` 各有一份 `isDirectRun`/`loadLocalEnv`（面板进程与评测进程分属两层）。
- 历史文档（`docs/M5-*`、`docs/M7-5-delivery-record.md`、`docs/code-review-remediation-delivery.md`）
  仍描述已删的 `saveBudgets`/`appendSessionTurn`/`updateBudgets`。

## 四、砍过什么（有意不做）

1. **P3 会话装配去重**（`supervisor/index.ts` ↔ `core/harness/subagent-runner.ts`，约 -120 行）：
   共享函数需约 12 个入参，等于把重复换成耦合；两条路径都挂预算闸 + trace，回归成本高。
2. **attempt 准入/结算四份合一**（约 -50 行）：跨 4 个 agent 主体，属策略分支最多的热点，单独开包更稳。
3. **`panel-artifact-path.test.ts` 整文件删除**（29 行）：审计认为被 `panel-story` 覆盖，实测 `answer`
   节点分支零覆盖，保留。
4. **`dry-run.stripSupervisorContext` 的「恒等分支」**：审计判定为死码，实读为
   `min(header, marker)` 语义（header 以 marker 开头，两者索引不同），保留原实现。
5. **`aggregateUsage` 的展开式改写**：需 `void [...]` 占位才能过 lint，且改变 JSON 键序，保留显式字段。
6. **不改设计**：预算闸/四道闸/三态状态机/三把锁/trace 脱敏/原子写语义/语义层 YAML/记忆写时合并/SSE 尾随。

## 五、验证（证据）

```
npx tsc --noEmit      -> 0 errors
npx eslint .          -> 0 problems
pnpm test             -> Test Files 51 passed (51) / Tests 394 passed (394)
pnpm panel:build      -> built in 140ms, dist/index.html + assets
红线扫描 src/core       -> 品类|评论|洞察|PRD|广告法|柔顺剂|凝珠  0 命中

EVAL_RUN_ID=slimgate2-20261202
pnpm eval:compare  --dry-run -> A: DONE 3 洞察 100% 12/12 ; S: DONE 3 洞察 100% 12/12
pnpm eval:memory   --dry-run -> 冷启动 召回 0 / 预热 召回 1，写入 add=0 update=1 delete=0
pnpm eval:chatbi   --dry-run -> answer 31/31 100%
pnpm eval:real-smoke -- --dry-run -> cases=28 differences=0
```

与 `docs/M9-gate-report.md` 的 dry-run 基线逐项一致（A/S 3 洞察 100% 12-12、记忆冷 0 热 1、smoke 28 例 0 差异）。