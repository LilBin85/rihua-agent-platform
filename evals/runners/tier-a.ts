import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  DefaultResourceLoader,
  SessionManager,
  createAgentSession,
  defineTool,
} from '@earendil-works/pi-coding-agent';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { TSchema } from 'typebox';
import { Type } from 'typebox';
import { z } from 'zod';
import { Blackboard, systemClock } from '../../src/core/blackboard.js';
import { BudgetExceededError, Ledger, type AttemptReservation } from '../../src/core/ledger.js';
import { GLOBAL_BUDGET, LLM_RETRY_DELAYS_MS } from '../../src/core/constants.js';
import { createCompactionDisabledExtension } from '../../src/core/harness/compaction.js';
import { wrapAgentStreamWithBudget } from '../../src/core/harness/request-budget.js';
import { createHarnessSettingsManager } from '../../src/core/harness/structured-turn.js';
import {
  attachSessionTraceRecorder,
  type PolicyBlockedInput,
} from '../../src/core/harness/trace-recorder.js';
import { withTaskRunLock, type TaskLockOptions } from '../../src/core/harness/task-lock.js';
import { INSIGHTS_FILE } from '../../src/agents/product-designer/constants.js';
import {
  InsightsSchema,
  PrdSchema,
  type Feature,
} from '../../src/agents/product-designer/types.js';
import type { Review } from '../../src/agents/review-scout/types.js';
import type { NodeBudgets, PipelineLayout } from '../../src/core/pipeline.js';
import type { LlmProvider, TaskState } from '../../src/core/types.js';
import { listReviews } from '../../src/mcp/rihua-data/data-source.js';
import { EVAL_CONFIG, evalTaskId } from './harness.js';

/** A 档单 agent 评测布局：使用标准任务目录，脱离旧流水线常量。 */
const TIER_A_LAYOUT: PipelineLayout = {
  taskSubdirs: ['raw', 'analysis', 'design'],
  nodeWriteDir: {
    scout: 'raw',
    analyst: 'analysis',
    designer: 'design',
  },
  initialState: 'INIT',
  terminalStates: ['DONE', 'FAILED'],
};

/** A 档是 15 轮单 agent loop，直接使用全局预算档作为 analyst 上限（R-TYP-04）。 */
const TIER_A_BUDGETS: NodeBudgets = {
  analyst: GLOBAL_BUDGET,
};

/**
 * A 档（架构 §10 对照基线）：一个强模型 agent 自主完成采集到 PRD，无编排骨架。
 * 工具只有 list_reviews 与 deliver_report 两个；deliver_report 即交付动作。
 * 产物落 tasks/evals/<taskId>/（与 B/C 同一目录契约），ledger 记录每次调用（R-BUD-01）。
 *
 * M7-11：真实分支从 legacy `provider.chat` 手写 loop 迁到 Pi AgentSession，
 * 与 `nodes/scout.ts` 共用同一套 M7 通道（VirtualModel → 请求预算包装器 → 账本尝试状态机 → trace）。
 * `--dry-run` 仍是确定性产物，不经 provider、不落账本行（只验证 harness 产物契约）。
 */

const A_MAX_ROUNDS = 15;
/**
 * 单次请求最大输出 token：不显式给会按物理上限 131320 预扣，15 轮直接吃穿预算（M7-7c 实测教训）。
 * 真实跑批实测 8192 会在 `deliver_report` 的 PRD JSON 上截断（输出顶满 → 实际总量比预扣多 11 token
 * → 触发 M7-1 的 node overrun 硬阻断）；中文 JSON 交付物需要更大余量，故取 16k。
 */
const A_MAX_OUTPUT_TOKENS = 16_384;
const A_TOOLS = ['list_reviews', 'deliver_report'] as const;

const DeliverableSchema = z.object({
  summary: z.string().min(1),
  insights: InsightsSchema.shape.insights,
  prd: PrdSchema,
});
type ADeliverable = z.infer<typeof DeliverableSchema>;

const LIST_REVIEWS_TOOL = {
  name: 'list_reviews',
  description: '按品类分页读取评论数据集，只读。返回 items 与 total；每条含 sourceId。',
  parameters: {
    type: 'object',
    properties: {
      category: { type: 'string', description: '品类，如「洗衣凝珠」' },
      limit: { type: 'number', description: '每页条数，默认 50，最大 200' },
      offset: { type: 'number', description: '分页偏移，默认 0' },
    },
    required: ['category'],
  },
} as const;

const DELIVER_REPORT_TOOL = {
  name: 'deliver_report',
  description:
    '提交最终调研交付物（只能调用一次，调用后任务结束）：summary 摘要、insights 洞察数组（每条含 statement 与支撑它的 sourceIds）、prd 完整 PRD 结构。字段约束见 parameters 里的 JSON Schema，必须逐字段满足。',
  parameters: z.toJSONSchema(DeliverableSchema),
} as const;

/**
 * Pi 工具声明要求 typebox `TSchema`，但这只是编译期形状：pi-ai 会把 `parameters` 原样作为
 * JSON Schema 序列化给模型（`getJsonSchemaToolParameters` 直传）。因此这里把 Zod 产出的
 * JSON Schema 直接交给 Pi，避免同一份契约在 Zod 与 TypeBox 里各写一遍导致漂移。
 */
function asToolParameters(schema: object): TSchema {
  return schema as unknown as TSchema;
}

const A_SYSTEM_PROMPT = [
  '你是一名独立产品调研分析师，需要自主完成一次产品调研并交付成果。',
  `调研命题：${EVAL_CONFIG.topic}。品类：${EVAL_CONFIG.category}；目标材料条数：${EVAL_CONFIG.targetReviewCount}。`,
  '流程要求：',
  '1. 用 list_reviews 分页读取评论，优先覆盖差评（rating ≤ 2）与中评；',
  '2. 材料足够后，提炼洞察：每条洞察的 sourceIds 必须来自真实读到的评论 sourceId；',
  '3. 完成后调用 deliver_report 一次性提交 summary、insights（含 sourceIds）与 prd；',
  '4. prd 需含：背景、目标、非目标、需求清单（3-6 条，P0 ≤2，每条有验收标准与来源洞察 id）、风险（含合规）、指标、原型要点；全部内容精简，洞察 ≤6 条且每条 ≤100 字。',
].join('\n');

const ListArgsSchema = z.object({
  category: z.string().min(1),
  limit: z.number().int().min(1).max(200).default(50),
  offset: z.number().int().min(0).default(0),
});

/** dry-run 的确定性交付物：从已读评论构造，不调 provider，零成本（只验证 harness 管线）。 */
function dryRunDeliverable(reviews: readonly Review[]): ADeliverable {
  const ids = reviews.slice(0, 5).map((r) => r.sourceId);
  const feature = (n: number, name: string, insightId: string): Feature => ({
    id: `F-${n}`,
    name,
    description: `[dry-run] ${name}`,
    priority: n === 1 ? 'P0' : 'P1',
    userStory: `作为用户，我希望 ${name}`,
    acceptanceCriteria: [`Given 交付物，When 验收，Then ${name}可被测量`],
    insightIds: [insightId],
  });
  return {
    summary: '[dry-run] A 档确定性交付物，不代表真实模型结论。',
    insights: [
      { id: 'I-1', kind: 'negative_attribution', statement: '[dry-run] 冷水溶解与胶残留是最高频差评归因。', sourceIds: ids.slice(0, 2) },
      { id: 'I-2', kind: 'priority', statement: '[dry-run] 单次成本与囤货结块影响复购决策。', sourceIds: ids.slice(2, 4) },
      { id: 'I-3', kind: 'opportunity', statement: '[dry-run] 儿童误食风险是安全类首要顾虑。', sourceIds: ids.slice(4, 5) },
    ],
    prd: {
      title: `[dry-run] ${EVAL_CONFIG.topic}`,
      background: '[dry-run] A 档 dry-run 交付物。',
      goals: ['验证三档评测 harness 管线'],
      nonGoals: ['不追求内容质量'],
      features: [
        feature(1, '低温速溶膜配方', 'I-1'),
        feature(2, '成本透明定价页', 'I-2'),
        feature(3, '儿童安全锁包装', 'I-3'),
      ],
      risks: ['合规风险：功效宣称需广告法审核'],
      metrics: ['差评率', '复购率'],
      prototypeBrief: ['dry-run 原型要点'],
    },
  };
}

function renderInsightsMarkdown(topic: string, deliverable: ADeliverable, gaps: readonly string[]): string {
  const lines = [`# 洞察报告：${topic}`, '', `> 状态：A 档单 agent ｜ 洞察 ${deliverable.insights.length} 条`, '', '## 摘要', '', deliverable.summary, ''];
  for (const insight of deliverable.insights) {
    lines.push(`- **${insight.id}** ${insight.statement} —— 引用：${insight.sourceIds.join('、')}`);
  }
  lines.push('');
  if (gaps.length > 0) lines.push('## 缺口清单', '', ...gaps.map((g) => `- ${g}`), '');
  return lines.join('\n');
}

function renderPrdMarkdown(deliverable: ADeliverable): string {
  const prd = deliverable.prd;
  return [
    `# ${prd.title}`,
    '',
    '## 一、背景',
    '',
    prd.background,
    '',
    '## 二、目标',
    '',
    ...prd.goals.map((g) => `- ${g}`),
    '',
    '## 三、非目标',
    '',
    ...prd.nonGoals.map((g) => `- ${g}`),
    '',
    '## 四、需求清单',
    '',
    ...prd.features.map((f) => `- ${f.id} ${f.name}（${f.priority}）：${f.description}`),
    '',
    '## 五、风险与合规',
    '',
    ...prd.risks.map((r) => `- ${r}`),
    '',
    '## 六、指标',
    '',
    ...prd.metrics.map((m) => `- ${m}`),
    '',
    '## 七、原型要点',
    '',
    ...prd.prototypeBrief.map((p) => `- ${p}`),
    '',
  ].join('\n');
}

export interface TierARunOptions {
  /** M7-11：执行级互斥锁参数（测试用短超时注入；生产缺省 5s）。 */
  lockOptions?: TaskLockOptions;
  /** 评测入口重试时使用的任务目录标识；缺省 evalTaskId('A')。 */
  taskId?: string;
}

/** 入口（M7-11）：整段评测任务持 `.run.lock`，同 taskId 第二个进程 fail-fast。 */
export async function runTierA(
  provider: LlmProvider,
  dryRun: boolean,
  tasksRoot: string,
  options: TierARunOptions = {},
): Promise<TaskState> {
  const taskId = options.taskId ?? evalTaskId('A');
  return await withTaskRunLock(
    path.join(tasksRoot, taskId),
    () => runTierAExclusive(provider, dryRun, tasksRoot, taskId),
    options.lockOptions ?? {},
  );
}

async function runTierAExclusive(
  provider: LlmProvider,
  dryRun: boolean,
  tasksRoot: string,
  taskId: string,
): Promise<TaskState> {
  const clock = systemClock;
  const blackboard = Blackboard.open(tasksRoot, taskId, TIER_A_LAYOUT, clock);
  const ledger = new Ledger(blackboard, clock, TIER_A_BUDGETS);
  const gaps: string[] = [];
  const reviews: Review[] = [];

  const startedMs = clock.now();
  let deliverable: ADeliverable | null = null;

  if (dryRun) {
    // 确定性冒烟：直接从数据集构造交付物，不经 provider（只验证 harness 管线）
    const page = listReviews({ category: EVAL_CONFIG.category, limit: 50, offset: 0 });
    reviews.push(...page.items);
    deliverable = dryRunDeliverable(reviews);
  } else {
    const runId = randomUUID();
    const binding = await provider.createHarnessRuntime?.({ node: 'analyst' });
    if (binding === undefined) throw new Error(`Provider "${provider.name}" 未配置 A 档 harness runtime`);
    const cwd = process.cwd();
    // Agent 级重试 1 次（与 Scout 同口径）：真实跑批实测到 `UND_ERR_SOCKET` 这类瞬态断连，
    // 一次重试足以跨过；provider 内建 retry 仍锁死为 0，重试由 Pi 的 Agent 层统一计数。
    const settingsManager = createHarnessSettingsManager({
      enabled: true,
      maxRetries: 1,
      baseDelayMs: LLM_RETRY_DELAYS_MS[0],
      provider: { maxRetries: 0 },
    });
    const admitted = new Map<string, AttemptReservation>();
    const policyHook: { record?: (input: PolicyBlockedInput) => void } = {};
    const turnsRef = { count: 0 };
    let fatalError: unknown;

    /** 账本自身失败不是业务失败：记录致命错误并终止本次运行，避免留下账目不完整的成功。 */
    const settleTool = async (reservation: AttemptReservation, status: 'ok' | 'failed'): Promise<void> => {
      try {
        await ledger.settleAttempt(reservation, {
          status,
          latencyMs: clock.now() - reservation.reservedAtMs,
        });
      } catch (error) {
        fatalError ??= error;
        throw error;
      }
    };

    const runTool = async (
      name: string,
      callId: string,
      rawArgs: unknown,
    ): Promise<{ text: string; isError: boolean }> => {
      const reservation = admitted.get(callId);
      if (reservation === undefined) return { text: '工具调用未通过准入。', isError: true };
      admitted.delete(callId);
      try {
        await ledger.markAttemptDispatching(reservation);
      } catch (error) {
        fatalError ??= error;
        await ledger.releaseAttempt(reservation, 'tool dispatch transition failed');
        throw error;
      }

      if (name === 'list_reviews') {
        try {
          const args = ListArgsSchema.parse(rawArgs);
          const page = listReviews(args);
          // 增量 + 截断回传：只给新条目、文本截 80 字，避免 loop 上下文线性膨胀（全量回传实测单档烧 30 万 tokens）
          const seen = new Set(reviews.map((r) => r.sourceId));
          const fresh = page.items
            .filter((r) => !seen.has(r.sourceId))
            .map((r) => ({ sourceId: r.sourceId, rating: r.rating, text: r.text.slice(0, 80) }));
          reviews.push(...page.items);
          await settleTool(reservation, 'ok');
          return { text: JSON.stringify({ total: page.total, newItems: fresh }), isError: false };
        } catch (error) {
          await settleTool(reservation, 'failed');
          const message = error instanceof Error ? error.message : String(error);
          gaps.push(`list_reviews 执行失败：${message}`);
          return { text: `工具执行失败：${message}`, isError: true };
        }
      }

      // 准入钩子已按同一 schema 校验过，这里只做类型收窄（不重复记缺口）。
      deliverable = DeliverableSchema.parse(rawArgs);
      await settleTool(reservation, 'ok');
      return { text: '交付物已接收。', isError: false };
    };

    const tools = [
      defineTool({
        name: 'list_reviews',
        label: 'list_reviews',
        description: LIST_REVIEWS_TOOL.description,
        parameters: Type.Object(
          {
            category: Type.String({ minLength: 1 }),
            limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
            offset: Type.Optional(Type.Integer({ minimum: 0 })),
          },
          { additionalProperties: false },
        ),
        annotations: { readOnlyHint: true },
        execute: async (id, args) => {
          const result = await runTool('list_reviews', id, args);
          return {
            content: [{ type: 'text', text: result.text }],
            details: {},
            ...(result.isError ? { isError: true } : {}),
          };
        },
      }),
      defineTool({
        name: 'deliver_report',
        label: 'deliver_report',
        description: DELIVER_REPORT_TOOL.description,
        parameters: asToolParameters(DELIVER_REPORT_TOOL.parameters),
        execute: async (id, args) => {
          const result = await runTool('deliver_report', id, args);
          return {
            content: [{ type: 'text', text: result.text }],
            details: {},
            ...(result.isError ? { isError: true } : {}),
          };
        },
      }),
    ];

    /**
     * 工具准入：白名单 → 预扣 → 交由 execute 执行后结算（与 Scout 同一套尝试状态机）。
     *
     * 参数 schema 校验由 Pi 在 `beforeToolCall` 之前用同一份 JSON Schema 完成（失败直接作为
     * 工具错误回给模型，钩子不会触发，也不占预扣额度），因此这里只管白名单与额度。
     */
    const policy: ExtensionFactory = (pi) => {
      pi.on('tool_call', async ({ toolName, toolCallId }) => {
        if (!(A_TOOLS as readonly string[]).includes(toolName)) {
          gaps.push(`未知工具 ${toolName}`);
          policyHook.record?.({
            target: 'tool',
            toolName,
            toolCallId,
            code: 'tool_not_allowed',
            reason: 'A 档只允许 list_reviews 与 deliver_report',
          });
          return { block: true, reason: '工具不在白名单中。' };
        }
        try {
          const reservation = await ledger.reserveToolAttempt({
            node: 'analyst',
            runId,
            toolCallId,
            name: toolName,
          });
          admitted.set(toolCallId, reservation);
          return undefined;
        } catch (error) {
          if (error instanceof BudgetExceededError) {
            gaps.push(`工具额度已耗尽（${error.dimension}）`);
            policyHook.record?.({
              target: 'tool',
              toolName,
              toolCallId,
              code: 'tool_budget_exhausted',
              reason: `工具额度已耗尽（${error.dimension}）`,
            });
            return { block: true, reason: `工具额度已耗尽（${error.dimension}）。` };
          }
          fatalError = error;
          policyHook.record?.({
            target: 'tool',
            toolName,
            toolCallId,
            code: 'tool_admission_failed',
            reason: '工具准入失败',
          });
          return { block: true, reason: '工具准入失败。' };
        }
      });
    };

    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir: cwd,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPromptOverride: () => A_SYSTEM_PROMPT,
      appendSystemPromptOverride: () => [],
      // A 档无交互、无压缩（Legacy 语义）：settings 关自动压缩 + 钩子兜住手动路径。
      extensionFactories: [createCompactionDisabledExtension(), policy],
    });
    await resourceLoader.reload();
    const initial = binding.getModelForTier('strong');
    const { sessionDir, sessionFile } = blackboard.sessionFileFor('analyst', 1, runId);
    const { session } = await createAgentSession({
      cwd,
      modelRuntime: binding.modelRuntime,
      model: initial.model,
      thinkingLevel: initial.thinkingLevel,
      tools: tools.map((tool) => tool.name),
      customTools: tools,
      resourceLoader,
      settingsManager,
      sessionManager: SessionManager.open(sessionFile, sessionDir, cwd),
    });
    const trace = attachSessionTraceRecorder(session, {
      blackboard,
      clock,
      taskId: blackboard.taskId,
      node: 'analyst',
      runId,
      round: 1,
      getRequestId: () => `${runId}-turn-${turnsRef.count + 1}`,
    });
    policyHook.record = trace.recordPolicyBlocked;

    try {
      await session.bindExtensions({});
      session.agent.toolExecution = 'sequential';
      session.agent.streamFunction = wrapAgentStreamWithBudget(session.agent.streamFunction, {
        ledger,
        clock,
        node: 'analyst',
        runId,
        round: 1,
        requestedMaxOutputTokens: A_MAX_OUTPUT_TOKENS,
        getRequestId: () => `${runId}-turn-${turnsRef.count + 1}`,
        onBudgetRejected: (error) => {
          gaps.push(`模型预算耗尽（${error.dimension}）`);
        },
      });
      const previousFinishTurn = session.agent.finishTurn;
      session.agent.finishTurn = async (turn, signal) => {
        const previousDecision = await previousFinishTurn?.(turn, signal);
        turnsRef.count += 1;
        if (fatalError !== undefined) return { action: 'end' };
        if (deliverable !== null) return { action: 'end' };
        if (turn.message.stopReason === 'error' || turn.message.stopReason === 'aborted') {
          if (!gaps.some((gap) => gap.includes('模型预算耗尽'))) {
            const detail = turn.message.errorMessage;
            gaps.push(
              detail === undefined
                ? 'A 档模型请求失败或已取消'
                : `A 档模型请求失败或已取消（${detail}）`,
            );
          }
          return { action: 'end' };
        }
        if (turnsRef.count >= A_MAX_ROUNDS) {
          gaps.push(`A 档 ${A_MAX_ROUNDS} 轮内未提交 deliver_report`);
          return { action: 'end' };
        }
        if (previousDecision?.action === 'end') {
          gaps.push('A 档模型提前结束且未提交 deliver_report');
          return { action: 'end' };
        }
        return { action: 'continue' };
      };

      await session.prompt(`请开始调研并交付。命题：${EVAL_CONFIG.topic}`, {
        expandPromptTemplates: false,
      });
      if (fatalError !== undefined) throw fatalError;
    } finally {
      trace.unsubscribe();
      session.dispose();
      for (const [id, reservation] of admitted) {
        await ledger.releaseAttempt(reservation, `tool ${id} did not dispatch`);
      }
    }
  }

  if (deliverable !== null) {
    blackboard.writeJsonl('scout', 'reviews.jsonl', reviews);
    blackboard.writeFile('analyst', INSIGHTS_FILE, renderInsightsMarkdown(EVAL_CONFIG.topic, deliverable, gaps));
    blackboard.writeFile('designer', 'prd.md', renderPrdMarkdown(deliverable));
    blackboard.writeJson('designer', 'features.json', { features: deliverable.prd.features });
  }

  const state: TaskState = {
    taskId,
    state: deliverable === null ? 'FAILED' : 'DONE',
    startedAt: new Date(startedMs).toISOString(),
    updatedAt: new Date(clock.now()).toISOString(),
    checkpoints: {},
    ...(gaps.length > 0 ? { gaps } : {}),
  };
  blackboard.saveState(state);
  return state;
}
