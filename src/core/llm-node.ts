import { z } from 'zod';
import type { AssistantMessage, Message } from '@earendil-works/pi-ai';
import { applyBudgetLadder, describeDegradation, evaluateBudget } from './budget-guard.js';
import type { Clock } from './blackboard.js';
import { BudgetExceededError, type Ledger } from './ledger.js';
import { retryWithBackoff } from './retry.js';
import type { LlmProvider, ModelTier, ScoutCompletion } from './types.js';
import type { NodeName, NodeOutput } from './types.js';

/**
 * 通用 LLM 节点骨架（架构 §4.2 的 LLM 节点 / §9.3 的校验重试 / §9.2 的预算降级阶梯）。
 *
 * 校验重试固定三步，不写成循环（R-NOD-01：控制流归状态机，节点内不自建循环）：
 *   1. 用首选档位调用一次；
 *   2. 输出未通过 Zod 校验 → 把校验错误带回，用同一档位再调用一次；
 *   3. 仍未通过 → 换强档再调用一次；首选已是强档时原地重试。
 * 三次都失败返回 status: "failed" + gap，不抛裸异常（R-ERR-03）。
 *
 * M2-7：调用前先过预算四步阶梯（80% 预警 → 模型降档/上下文截断；100% → 立即收尾），
 * 降级结果写进 gaps 并让 status 变 degraded，下游可见（R-BUD-05）。
 *
 * 每次调用前预扣、后提交，记账口径与 Scout 一致（R-BUD-01/03）：
 * 账本行数严格等于 provider 调用次数。
 *
 * 本模块不碰 process.env / fetch / fs（R-NOD-04）：provider、账本、时钟全部注入。
 */

export interface LlmNodeRunOptions<T> {
  node: NodeName;
  provider: LlmProvider;
  ledger: Ledger;
  clock: Clock;
  /** 首选档位；第 3 次尝试会换到 strong（架构 §9.3「仍失败换强模型」）。 */
  tier: ModelTier;
  /** 角色与判断依据（skill 正文也拼在这里）。 */
  system: string;
  /** 本次任务的具体输入，如「任务输入：…」。 */
  prompt: string;
  /** 唯一真源（R-TYP-02）：输出 JSON 用它校验，同时由它生成给模型的字段约束。 */
  schema: z.ZodType<T>;
  /** 可收缩的输入条目数（M2-7 阶梯第 3 步用；无范围概念时省略）。 */
  scopeSize?: number;
}

type AttemptResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string }
  | { ok: false; error: string; exhausted: true }
  | { ok: false; error: string; callFailed: true; retryGaps: string[] };

/** 输出约束由 schema 生成，避免提示词里的字段说明与契约漂移。 */
function buildSystemPrompt(system: string, schema: z.ZodType<unknown>): string {
  return [
    system,
    '',
    '输出格式：只输出一个 JSON 对象，不要 Markdown 代码块，不要任何解释文字。',
    '字段约束（JSON Schema）：',
    JSON.stringify(z.toJSONSchema(schema)),
  ].join('\n');
}

/** 从 AssistantMessage 里取文本块；toolCall 块对 LLM 节点无意义，忽略即可。 */
function textOf(message: AssistantMessage): string {
  return message.content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('')
    .trim();
}

type JsonParseResult = { ok: true; value: unknown } | { ok: false; error: string };

function tryParseJson(text: string): JsonParseResult {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 真实触发路径：模型常把 JSON 包在 ```json 代码块或一句解释里。
 * 先按原文解析，失败再从首个 { 到末个 } 截取重试一次。
 */
function parseJson(text: string): JsonParseResult {
  const direct = tryParseJson(text);
  if (direct.ok) return direct;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return direct;
  return tryParseJson(text.slice(start, end + 1));
}

function validate<T>(message: AssistantMessage, schema: z.ZodType<T>): AttemptResult<T> {
  const text = textOf(message);
  if (text.length === 0) return { ok: false, error: '模型未返回任何文本内容' };

  const json = parseJson(text);
  if (!json.ok) return { ok: false, error: `输出不是合法 JSON：${json.error}` };

  const parsed = schema.safeParse(json.value);
  if (!parsed.success) {
    return { ok: false, error: `JSON 未通过 schema 校验：${parsed.error.message}` };
  }
  return { ok: true, data: parsed.data };
}

export async function runLlmNode<T>(options: LlmNodeRunOptions<T>): Promise<NodeOutput<T>> {
  const { node, provider, ledger, clock, schema } = options;
  const startedMs = clock.now();
  const usage = (): NodeOutput<T>['usage'] => ledger.usageOf(node, clock.now() - startedMs);

  // 预算四步阶梯：warning 降档/截断/收缩，exceeded 直接收尾（R-BUD-04/05）
  const budgetStatus = evaluateBudget(ledger.usedOf(node), ledger.limitOf(node));
  const ladder = applyBudgetLadder({
    status: budgetStatus,
    tier: options.tier,
    prompt: options.prompt,
    scopeSize: options.scopeSize,
  });
  const degradationGaps =
    ladder.steps.length === 0
      ? []
      : [
          `预算水位 ${(budgetStatus.ratio * 100).toFixed(0)}%（${budgetStatus.level}）`,
          ...ladder.steps.map(describeDegradation),
        ];
  const degradedByBudget = ladder.steps.length > 0;

  if (ladder.finish) {
    return {
      node,
      status: 'degraded',
      usage: usage(),
      gaps: [...degradationGaps, '预算已耗尽：本次未发起模型调用，直接以部分结果收尾'],
    };
  }

  const system = buildSystemPrompt(options.system, schema);
  const baseMessages: Message[] = [
    { role: 'user', content: ladder.prompt, timestamp: clock.now() },
  ];
  // 降级后不再为纠错重试升回强档（那会把省下的预算再花掉）
  const escalationTier: ModelTier = degradedByBudget ? ladder.tier : 'strong';

  const envelope = (status: 'ok' | 'degraded' | 'failed', data?: T, gaps: string[] = []): NodeOutput<T> => ({
    node,
    status,
    ...(data === undefined ? {} : { data }),
    usage: usage(),
    ...(gaps.length > 0 || degradationGaps.length > 0 ? { gaps: [...degradationGaps, ...gaps] } : {}),
  });

  /** 一次真实调用 = 预扣 → provider → 提交；provider 抛错则回滚后上抛（由退避重试接手）。 */
  const callOnce = async (tier: ModelTier, messages: Message[]): Promise<AttemptResult<T>> => {
    let reservation;
    try {
      reservation = ledger.reserve({
        node,
        type: 'llm',
        name: `${node}.complete`,
        tokens: 0,
        costCNY: 0,
        startedMs: clock.now(),
      });
    } catch (error) {
      // 阶梯第 4 步：预算已不允许新调用 → 返回降级信封，而不是抛错逃出节点
      if (error instanceof BudgetExceededError) {
        return { ok: false, error: `预算耗尽（${error.dimension}）`, exhausted: true };
      }
      throw error;
    }

    let completion: ScoutCompletion;
    try {
      completion = await provider.chat({ tier, system, messages, tools: [], node });
    } catch (error) {
      // 预扣必须回滚（R-BUD-03）；错误上抛给退避重试（R-ERR-02：不吞错）
      ledger.rollback(reservation);
      throw error;
    }

    ledger.commit(reservation, {
      tokens: completion.tokens,
      costCNY: completion.costCNY,
      cacheRead: completion.message.usage.cacheRead,
      inputTokens: completion.message.usage.input,
      outputTokens: completion.message.usage.output,
    });
    return validate(completion.message, schema);
  };

  /**
   * 一次"校验尝试"：内部含网络退避重试（2s/4s/8s ≤3 次）。
   * 每次重试都是一次真实调用，各自预扣/回滚、各自落一行账本（账本行数 == 调用次数）。
   */
  const attempt = async (tier: ModelTier, correction?: string): Promise<AttemptResult<T>> => {
    const messages: Message[] =
      correction === undefined
        ? baseMessages
        : [
            ...baseMessages,
            {
              role: 'user',
              content: `上一次输出未通过校验：${correction}\n请修正后重新输出，只输出一个 JSON 对象。`,
              timestamp: clock.now(),
            },
          ];

    const retryGaps: string[] = [];
    try {
      return await retryWithBackoff(() => callOnce(tier, messages), {
        clock,
        onRetry: (event) => {
          retryGaps.push(
            `模型调用失败（${event.error}）：${event.delayMs}ms 后第 ${event.attempt} 次重试`,
          );
        },
      });
    } catch (error) {
      // 退避重试耗尽：返回降级信封（R-ERR-04），不抛裸异常
      const message = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: `模型调用连续失败（已退避重试 ${retryGaps.length} 次）：${message}`,
        callFailed: true,
        retryGaps,
      };
    }
  };

  const stopForBudget = (reason: string): NodeOutput<T> =>
    envelope('degraded', undefined, [describeDegradation('immediate-finish'), reason]);

  /** 断网重试耗尽：返回降级信封 + 缺口，绝不抛裸异常（R-ERR-04）。 */
  const callFailedEnvelope = (result: { error: string; retryGaps: string[] }): NodeOutput<T> =>
    envelope('degraded', undefined, [...result.retryGaps, result.error]);

  const first = await attempt(ladder.tier);
  if (first.ok) return envelope(degradedByBudget ? 'degraded' : 'ok', first.data);
  if ('exhausted' in first) return stopForBudget(first.error);
  if ('callFailed' in first) return callFailedEnvelope(first);

  const second = await attempt(ladder.tier, first.error);
  if (second.ok) return envelope(degradedByBudget ? 'degraded' : 'ok', second.data);
  if ('exhausted' in second) return stopForBudget(second.error);
  if ('callFailed' in second) return callFailedEnvelope(second);

  // 第 3 次：换强档（首选已是 strong / 已降级时按 escalationTier 处理）
  const third = await attempt(escalationTier, second.error);
  if (third.ok) return envelope(degradedByBudget ? 'degraded' : 'ok', third.data);
  if ('exhausted' in third) return stopForBudget(third.error);
  if ('callFailed' in third) return callFailedEnvelope(third);

  return envelope('failed', undefined, [
    `LLM 输出连续 3 次未通过 schema 校验（最后一次：${third.error}）`,
  ]);
}
