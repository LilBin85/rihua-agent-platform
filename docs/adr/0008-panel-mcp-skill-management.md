# ADR 0008：面板管理 MCP 与自定义 Skill

> 背景 / 选项 / 决定 / 后果。面板管理能力新增于 M5 面板之后，不改变既有任务产物契约。

## 背景

现有面板可以发起任务、查看数据中台和读取事件流，但 MCP 服务与 Skill 只能通过源码配置。用户需要在本地面板中自定义添加和删除两类资产，并让后续调研任务使用这些配置。

约束来自既有纪律：

- `panel/` 不得依赖流水线、MCP server 实现或评测；跨边界经 HTTP/API 与装配层完成。
- `core/` 不承载业务逻辑；本 ADR 新增的 `core/agent-settings.ts` 只提供通用 JSON 文档读写，不包含 MCP/Skill schema 或节点策略。
- ChatBI 的工具面必须继续是语义层三件套，不能因为面板配置而获得任意外部工具。
- MCP 注册为本机受信任服务；未声明 `readOnlyHint: true` 或声明破坏性的工具不进入 Scout 工具表。该注解由服务端自报，不构成安全沙箱或强只读保证。
- 凭证不能进仓库、API 响应或日志；配置只保存 `${ENV_VAR}` 引用，进程启动连接时才解析环境变量。

## 选项

| 选项 | 做法 | 代价 |
|---|---|---|
| A. 仅面板维护清单 | 保存/删除配置，不影响 Agent 运行 | 用户仍需改源码才能使用自定义能力，管理功能不完整 |
| B. 把配置直接写进 `pipelines/rihua` | Skill/MCP 由流水线自行读取配置 | 打破装配边界，面板与业务流水线耦合，难以测试 |
| C. **面板管理 + 装配层注入** | 面板 HTTP 写本地设置；`src/index.ts` 读取并注入 MCP manager 与 Skill 文本 | 需要增加一层运行时连接管理与配置校验 |

## 决定

选择 C：

1. 设置文件落在仓库根 `.panel-data/agent-settings.json`，加入 `.gitignore`。面板 API 提供 `GET /api/agent-settings`、`POST/DELETE /api/mcp`、`POST/DELETE /api/skills`。
2. stdio 与 Streamable HTTP 两类 MCP 配置均支持。服务只在真实 rihua 调研任务装配时连接；`--dry-run` 不启动外部进程。
3. MCP 工具只注入 Scout。工具名使用 `mcp__<server>__<tool>` 命名空间，避免覆盖 `list_reviews` / `save_batch`；工具调用沿用 Scout 账本和缺口记录。
4. MCP server 连接失败按单服务降级并写入 Scout 初始 `gaps`，不阻断已有本地数据采集。协议级错误正文不进入 task gaps；调用错误采用固定摘要。只有明确声明只读且未标记破坏性的工具进入模型工具集。`readOnlyHint` 是服务端自报信息，不是强安全保证；添加 MCP 即信任该服务及其进程。
5. 自定义 Skill 以 Markdown 正文保存，必须显式选择 `plan`、`scout`、`analyst`、`designer` 或 `critic` 节点；内置四份 Skill 不可覆盖/删除；不做自动语义发现。
6. `core/agent-settings.ts` 只做通用 JSON 读写；MCP schema/transport 位于 `src/mcp/client-manager.ts`，Skill schema/注入位于 `src/pipelines/rihua/skills.ts`，避免 core 业务词和反向依赖。

## 后果

- 正向：本地用户可以不改源码管理 MCP/Skill；运行时仍保持装配层注入，ChatBI 的治理边界不变；凭证引用与运行时解析分离。
- 正向：MCP 单服务故障、非只读工具和缺失环境变量均可见，不会静默伪装成成功。stdio 子进程关闭完整父环境继承，仅传入系统运行变量白名单和用户显式配置的变量；env/header/query 值必须使用环境变量引用，HTTP URL 禁止凭证嵌入 userinfo。MCP 响应错误正文不进入任务状态；stdout 文本会对已解析的凭证值和完整 Authorization 值脱敏。
- 负向：MCP 配置默认信任本机用户输入。stdio MCP 是以当前用户权限启动的本地进程；`readOnlyHint` 不能阻止恶意/错误服务执行副作用。面板没有多用户鉴权；这是本地单用户工作台边界，不支持远程部署。
- 负向：Skill 删除只影响后续任务；已运行的 CLI 任务已经拿到的 system prompt 不热更新。
- 限制：当前面板按服务管理 MCP，不提供逐工具勾选；工具是否可进入 Scout 由 MCP `readOnlyHint` 声明决定。需要更细的工具授权时，应另建任务包与 ADR。
