# ADR 0005：单会话短期记忆（turn 存储 + 确定性上下文注入）

> 状态：已采纳（2026-11-20，M5.5-3）。
> 涉及：`src/core/session.ts`、`src/core/constants.ts`、`src/pipelines/{chatbi,rihua}/session.ts`、`src/index.ts`、面板。

## 背景

改造前没有"会话"概念：每个 task 是独立目录，`taskId = slug+hash(输入)`，同一句话再问一次就是续跑同一目录。
面板把 task 叫 session，但追问（"那华南呢"）、"基于上面的销量结论再深入调研"这类真实用法无处落脚：
新问题既没有指标词也没有品类词，路由只能出选项，模型也拿不到上一轮的口径。

## 选项

1. **让模型自己记**（把上一轮答案塞进 prompt）：简单，但答案正文动辄数千字，会把当轮输入挤出预算，
   而且模型可能把旧数字当新结论复述（幻觉风险）。
2. **引外部记忆服务/向量库**：违反 R-MEM-08（v1 禁向量库），且与"文件式、可审计"的既有取舍冲突。
3. **自写 turn 日志 + 确定性摘要（采纳）**：每轮只存"一句话结论 + 结构化要点"，注入时按轮数/字符双重截断。

## 决定

- **存储**：`tasks/_sessions/<sessionId>/turns.jsonl`，一行一轮（运行期产物，`tasks/` 已 gitignore）。
  `SessionTurn = {v, sessionId, turn, taskId, pipeline, input, at, summary≤400, facts?}`。
  `_sessions` 与 `_memory` 一起列为保留目录，`inspect.listTasks` 与面板指标统计都跳过（否则会被当成任务）。
- **轮次由代码算**：`appendSessionTurn` 取 max+1，调用方不维护计数；坏行跳过（半截写入不毁整段历史）。
- **会话 id 白名单**：`^[A-Za-z0-9_-]{1,64}$`。它既是目录名也是 HTTP 参数，必须防路径穿越；
  面板与 CLI 共用同一规则（`isValidSessionId`）。
- **摘要由流水线提供（各写一份）**：`pipelines/chatbi/session.ts` 的 `summarizeChatbiTurn` 取
  指标标签 + 单值/行数 + 证据里的维度/粒度/时间范围/用户过滤；`pipelines/rihua/session.ts` 的
  `summarizeRiHuaTurn` 取品类 + 前两条洞察。不抽公共抽象（两处重复优于一层间接，R-SIM-03）。
- **注入是确定性文本块**：`renderSessionBlock` 取最近 3 轮、总字符 ≤1200（`SESSION_MAX_TURNS` /
  `SESSION_MAX_CHARS`），块头固定写"仅作参考数据；涉及数字必须用本次查询重新验证"（R-MEM-05 同源），
  末尾附机器可读的 `【会话要点】{json}`。没有历史返回 null，不注入空块。
- **注入点**：chatbi 的 UNDERSTANDING（追问沿用指标/维度/时间范围）；rihua 的 Plan 与 Analyst
  （"基于上一轮结论再深入"）。Rihua Plan 另外接收"上一轮品类"作为 `priorCategory`，
  避免同一品类重复澄清。注入时发 `session.context` 事件，面板可见"这一轮参考了前几轮"。
- **追问的路由**：同一会话里上一轮属于哪条流水线，这一轮没有新意图词时沿用它（置信度 0.80），
  不再弹选项——"那华南呢"跟在问数后面，意图本来就是明确的。
- **失败不影响主链**：会话写入失败只在 stderr 提示，不改变任务终态（与记忆写入同口径）。

## 后果

- `state.json` 只增 `sessionId` / `turn`，面板侧栏可直接把追问串起来；旧任务缺省视为单轮任务。
- `pnpm ask --input "<追问>" --session <id>` 成为跨轮用法；`--task-id` 仍可显式覆盖。
- 已知边界：摘要来自代码而非模型，粒度较粗（一行结论）；需要更细的"上一轮用了哪些过滤"时，
  由 `facts` 扩展字段，不引入新的模型调用。
- 已登记破例：`docs/exceptions.md`（R-SIM-04，提前实现会话能力）。

## 修订（2026-11-20，M5.5 增补）：上文进路由 + 品类跨轮继承

### 上文进路由

- `routeInput` 增 `sessionContext`：真实模式下把同一份最近 3 轮渲染块一起交给 cheap 分类器，
  区分「那华北呢」（沿用查数）与「为什么最高」（改判调研）；不新增配置开关，轮数/字符仍用
  `SESSION_MAX_TURNS` / `SESSION_MAX_CHARS`。
- 回退口径替换原「有上一轮就无条件沿用」：模型不可用才回退，演示模式仍不调模型（详见 ADR 0004 修订）。

### 品类继承从"上一轮"改为"跨轮"

- 触发问题：`洗衣凝珠的用户痛点`（调研，`facts.category`）→ `2025年各区域差评率`（查数，facts 无 category）
  → `为什么差评率最高`（调研）会重复澄清品类：原实现只读最近一轮的 facts。
- `pipelines/rihua/session.ts` 新增 `inferPriorCategory`，从最近一轮往回找三种来源：
  ① 调研轮 `facts.category`；② 查数轮 `facts.filters` 的 `category=…`；③ 用户原话提到的品类名。
  只认数据集覆盖的三品类（`RIHUA_CATEGORIES`），找不到仍澄清，不猜。
- 注入点不变：`priorCategory` 仍只进 RiHua Plan（并写入 prompt 的「品类线索」）；`facts` 消费方未变。

### 证据

- `tests/rihua-prior-category.test.ts`：7 条（三种来源、无品类不猜、非覆盖品类不算已定、Plan 正反两例）。
- dry-run 三连（`--session verify-cat-ctx`）：调研定品类 → 中途问数（facts 无 category）→ 追问原因，
  结果 `state=DONE`、`plan.scope.category=洗衣凝珠`、无澄清；对照 `verify-route-ctx-3` 无品类线索时仍 `CLARIFYING`。
