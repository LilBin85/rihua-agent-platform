import { z } from 'zod';
import type { AssistantMessage, Message } from '@earendil-works/pi-ai';
import type { Clock } from './blackboard.js';
import type { Ledger } from './ledger.js';
import type { LlmProvider, ModelTier, ScoutCompletion } from './models.js';
import type { NodeName, NodeOutput } from './types.js';

/**
 * 通用 LLM 节点骨架（架构 §4.2 的 LLM 节点 / §9.3 的校验重试）。
 *
 * 固定三步，不写成循环（R-NOD-01：控制流归状态机，节点内不自建循环）：
 *   1. 用首选档位调用一次；
 *   2. 输出未通过 Zod 校验 → 把校验错误带回，用同一档位再调用一次；
 *   3. 仍未通过 → 换强档（strong）再调用一次；首选已是强档时原地重试。
 * 三次都失败返回 status: "failed" + gap，不抛裸异常（R-ERR-03）。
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
  /** 角色与判断依据（skill 正文将来也拼在这里，M2-3）。 */
  system: string;
  /** 本次任务的具体输入，如「调研命题：…」。 */
  prompt: string;
  /** 唯一真源（R-TYP-02）：输出 JSON 用它校验，同时由它生成给模型的字段约束。 */
  schema: z.ZodType<T>;
}

type AttemptResult<T> = { ok: true; data: T } | { ok: false; error: string };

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
  if (!parsed.success) return { ok: false, error: `JSON 未通过 schema 校验：${parsed.error.message}` };
  return { ok: true, data: parsed.data };
}

export async function runLlmNode<T>(options: LlmNodeRunOptions<T>): Promise<NodeOutput<T>> {
  const { node, provider, ledger, clock, schema } = options;
  const startedMs = clock.now();
  const system = buildSystemPrompt(options.system, schema);
  const baseMessages: Message[] = [
    { role: 'user', content: options.prompt, timestamp: clock.now() },
  ];

  const usage = (): NodeOutput<T>['usage'] => ledger.usageOf(node, clock.now() - startedMs);

  /** 一次真实调用 = 预扣 → provider → 提交；调用抛错则回滚并上抛（不吞错，R-ERR-02）。 */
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

    const reservation = ledger.reserve({
      node,
      type: 'llm',
      name: `${node}.complete`,
      tokens: 0,
      costCNY: 0,
      startedMs: clock.now(),
    });

    let completion: ScoutCompletion;
    try {
      completion = await provider.chat({ tier, system, messages, tools: [], node });
    } catch (error) {
      // 预扣必须回滚（R-BUD-03）；失败原因交给状态机守卫 1 处置，M2-8 再补退避重试
      ledger.rollback(reservation);
      throw error;
    }

    ledger.commit(reservation, { tokens: completion.tokens, costCNY: completion.costCNY });
    return validate(completion.message, schema);
  };

  const first = await attempt(options.tier);
  if (first.ok) {
    return { node, status: 'ok', data: first.data, usage: usage() };
  }

  const second = await attempt(options.tier, first.error);
  if (second.ok) {
    return { node, status: 'ok', data: second.data, usage: usage() };
  }

  // 第 3 次：换强档（首选已是 strong 时原地重试）。仍带上一次的校验错误：
  // 换档是为了更强的推理，不是为了丢掉"错在哪"这一信息。
  const third = await attempt('strong', second.error);
  if (third.ok) {
    return { node, status: 'ok', data: third.data, usage: usage() };
  }

  return {
    node,
    status: 'failed',
    usage: usage(),
    gaps: [`LLM 输出连续 3 次未通过 schema 校验（最后一次：${third.error}）`],
  };
}
