# ADR 0004：统一入口 + 应用级意图路由（`core/routing.ts`）

> 状态：已采纳（2026-11-20，M5.5-2）。
> 涉及：`src/core/routing.ts`、`src/ask.ts`、`src/index.ts`、`src/panel/{server,workbench,ui/*}`。

## 背景

M5 阶段明确把「应用级意图路由」列为不做项：当时面板三个页面是显式入口，不经路由（蓝图 §4.1 原文），
提前做要同时改状态机入口、事件语义与 30 题 route 集。M5.5 的需求变了：用户要求**数据问答与调研入口合并**，
一句话进来由系统判断该走哪条流水线。这正是蓝图 §4.1 描述的能力，纪律 §14 裁决 #5 也已授权
`core/routing.ts`（只依赖关键词表 + 分类器接口，不违反 core 零业务逻辑）。

## 选项

1. **只做关键词表**：零成本、确定性，但"帮我看看这个"这类输入只能出选项，覆盖率有限。
2. **只做 LLM 分类**：覆盖好，但每次输入都要一次模型调用，且演示模式（零成本）会退化。
3. **两级递进（采纳）**：关键词唯一命中直接分发 → 不唯一/未命中时单次 cheap 分类 → 仍不确定转澄清。

## 决定

- **契约与算法进 `core/`**：`RouteIntentSchema`（research / chatbi / uncertain）、`RouteDecisionSchema`
  （intent / confidence / method / reason / matched）、`classifyByKeywords`、`classifyByLlm`、`ROUTE_LAYOUT`、
  `buildRouteClarification`。core 不认识"调研""问数"这类业务词，只用 `research`/`chatbi` 两个中立标识。
- **业务词表进应用层**：`src/ask.ts` 的 `ROUTE_LEXICON`（研究类/查数类说法）与 `routeInput` 编排，
  因为"哪些词算研究"是业务判断（R-LAY-01）。
- **确定性优先**：关键词唯一命中置信度 0.95；两类都命中（混合命题）按蓝图 §4.1 归 research、置信度 0.75、
  reason 写清两侧命中词；模型分类阈值 0.7；模型调用失败/输出不合法一律转"不确定"（R-ERR-03，不猜）。
- **路由事实必须落盘**：`state.route` + `route/decision.json` + `route.decided` 事件 + 一条账本行
  （node `route`，name `route.classify`）。路由发生在任务目录建立之前，而唯一事实源是 `tasks/<id>/`（裁决 #10），
  因此由应用层先写事实再交给流水线；`recordRoute` 见到已有 state 直接返回（续跑不重复写）。
- **不确定就出选项**：落一个只含 `route/` 的独立任务目录（`ROUTE_LAYOUT`，终态 `CLARIFYING`），
  两个选项 id 直接是目标流水线（`chatbi` / `research`）。澄清任务用**独立 taskId**（`route:` 盐），
  否则用户点完选项带显式模式重发时会同名命中 CLARIFYING 终态、真正的流水线任务永远起不来（实测踩到）。
- **不给 `route` 加预算档**：加档要扩 `RiHuaNodeName` 与 `NODE_OUTPUT_FILE` 两处契约；
  当前只有一个调用点，按 R-SIM-02 不扩。账本行照记，面板 limit 显示 null 属预期。
- **dry-run 不调模型**：演示模式关键词不唯一即转澄清，保证零成本且可复现。

## 后果

- 面板去掉"问数据/做调研"选择器，单一输入框走 `mode=auto`；侧栏新增"意图确认"任务类型。
- 新增事件 `route.decided`（面板叙事：识别意图）。
- 混合命题交给调研流水线时，数据事实由 Analyst 从数据中台取（见 ADR 0006），不再需要二期"跨流水线引用"。
- 30 题 route 评测集仍未建：当前由 `tests/routing.test.ts` 的 17 个用例覆盖（含混合、越界、单关键词歧义），
  完整标注集登记为缺口，留给后续独立任务包。
- 已登记破例：`docs/exceptions.md`（R-SIM-04，二期能力提前实现）。

## 修订（2026-11-20，M5.5 增补）：追问带上文判断，不再盲从上一轮

### 触发问题

`2025年各区域差评率` 之后问 `为什么华东差评率最高`：关键词只命中「差评率」，被直接判成再查一次数字；
`为什么最高` 这类省略指标的追问还会无条件沿用上一轮查数——分类器根本没有机会看到上文、做出判断。

### 修订后的四级顺序（`src/ask.ts` 的 `routeInput`）

1. **归因提问 + 指标名 → 调研**（确定性规则：`CAUSAL_WORDS` × `CAUSAL_METRICS`，零成本）；
2. 关键词唯一命中 → 直接分发（不变）；
3. **真实模式**：`classifyByLlm` 带上 `sessionContext`（最近 3 轮渲染块，来自 `core/session.ts` 的 `renderSessionBlock`）
   判断最新一句；系统提示写明：换地区/时间/维度沿用上一轮类型，改问原因按新目标判定，上文只作参考数据；
4. **演示模式**不调模型：有上一轮就沿用，否则转澄清（保持零成本可复现）。

### 回退与账本

- 模型不可用（报错/输出不合法）时回退到上一轮意图（`inheritedDecision`），不再把追问丢成澄清；
  理由串写明是回退而非模型判定。
- 路由账本行数与模型调用次数仍严格相等：关键词/归因档位不写 `route.classify` 行，只有走了模型才写。

### 证据

- `tests/routing.test.ts`：新增「带会话上文的追问判断」5 条（上文进 prompt、改问原因改判、换地区沿用、
  模型失败回退、演示模式沿用）。
- 真实模型三连（`--session verify-route-ctx`）：`那华北呢` → chatbi 0.92（理由：沿用上轮差评率查询、切换地区）；
  `为什么最高` → research 0.85（理由：由取数转向追问原因）；route 账本行数 0/1/1，与调用次数一致。
