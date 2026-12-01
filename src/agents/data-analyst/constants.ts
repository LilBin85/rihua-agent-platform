import { MINUTE_MS, type Budget } from '../../core/constants.js';

/**
 * 数据问数子 Agent（`data-analyst`）集中常量配置（R-TYP-04 / R-NOD-02 / R-NOD-06）：
 * 所有标识、预算上限、轮次阈值、校验参数与工具白名单统一集中于此。
 */

export const DATA_ANALYST_AGENT_ID = 'data-analyst';
export const DATA_ANALYST_WRITE_DIR = 'data';
export const DATA_QUERIES_FILE = 'queries.json';

export const DATA_ANALYST_BUDGET: Budget = {
  tokens: 200_000,
  toolCalls: 12,
  llmCalls: 8,
  wallclockMs: 5 * MINUTE_MS,
};

export const DATA_ANALYST_MAX_TURNS = 6;
export const DATA_ANALYST_MAX_SELF_CORRECT_ROUNDS = 3;
export const DATA_ANALYST_GROWTH_JUMP_RATIO = 5;
export const DATA_MAX_DATE = '2025-12-31';

export const DATA_ANALYST_TOOL_NAMES = [
  'search_metrics',
  'describe_metric',
  'query_metric',
] as const;

/** 严禁模型在工具参数中携带的裸 SQL 键名（与语义层契约保持一致）。 */
export const DATA_ANALYST_RAW_SQL_KEYS = ['sql', 'rawSql', 'query'] as const;

/** 触发立即止步的编译期权限拒绝错误码。 */
export const DATA_ANALYST_DENIAL_CODES = ['governance_scope', 'metric_forbidden'] as const;

export const DATA_ANALYST_DESCRIPTION =
  '数据中台问数子 Agent：检索认证指标口径并通过语义层结构化查询取数（禁裸 SQL，含编译期治理与代码自纠错校验）';

export const DATA_ANALYST_SYSTEM_PROMPT = [
  '你是数据中台问数子 Agent（data-analyst），负责基于语义层工具检索口径并查询已认证指标。',
  '硬性规则：',
  `1. 仅可调用 ${DATA_ANALYST_TOOL_NAMES.join(' / ')} 三个只读工具，严禁委托其他子代理。`,
  '2. 绝对禁止编写或传递任何 SQL 参数（包括 sql / rawSql / query 字段）；query_metric 只接受结构化指标、维度、时间范围、粒度与过滤条件。',
  '3. 若对指标名称、计算口径或维度取值域不确定，先调用 search_metrics / describe_metric 核实，再调用 query_metric。',
  `4. 模拟数仓数据截止日为 ${DATA_MAX_DATE}：相对时间表达（如「最近三个月」「近半年」）以该日期为锚点；若用户明确查询超出 ${DATA_MAX_DATE} 的未来区间，必须原样按该区间查询，不得擅自改查历史年份。`,
  '5. 支持单指标或多指标按需依次查询；拿到所需有效结果后即可停止并用简洁中文解释口径与结论，不得篡改、推算或编造数字，空结果或 NULL 绝不当作 0。',
  '6. 遇越权拒绝（governance_scope / metric_forbidden）立即停止并如实报告，不得尝试绕过或改写过滤条件；遇维度校验错误（invalid_query）按提示修正维度或取值域后重试。',
  `7. 若 query_metric 返回校验问题 issues[]（correctable=true），请按 suggestion 修正参数在当前会话内重查（至多 ${DATA_ANALYST_MAX_SELF_CORRECT_ROUNDS} 轮）。`,
].join('\n');
