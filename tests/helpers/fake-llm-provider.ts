import type {
  Api,
  AssistantMessage,
  Message,
  Model,
  SimpleStreamOptions,
  Tool,
} from '@earendil-works/pi-ai';
import {
  createDeterministicHarnessRuntime,
  type DeterministicHarnessRuntimeOptions,
} from '../../src/core/harness/model-runtime.js';
import type {
  HarnessRuntimeBinding,
  LlmProvider,
  ModelTier,
  ScoutChatRequest,
  ScoutCompletion,
} from '../../src/pipelines/rihua/models.js';
import { CLOCK_BASE } from './clock.js';

/**
 * 测试用脚本化 provider：按第 n 次调用返回文本，让重试/校验路径可断言。
 * 同时挂载 Pi ModelRuntime 确定性捕获绑定，使 AgentSession 节点与 legacy 节点共用同一套断言入口。
 */

/** 构造只含文本的 AssistantMessage（确定性，零成本）。 */
function assistantText(text: string, totalTokens = 120): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: 'openai-completions',
    provider: 'scripted',
    model: 'scripted-model',
    usage: {
      input: totalTokens - 20,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: CLOCK_BASE,
  };
}

export interface CapturedHarnessDispatch {
  readonly callIndex: number;
  readonly tier: ModelTier;
  readonly model: Model<Api>;
  readonly options: SimpleStreamOptions | undefined;
  readonly system: string;
  readonly messages: readonly Message[];
  readonly tools: readonly Tool[];
}

export interface ScriptedProvider extends LlmProvider {
  readonly calls: number;
  readonly requests: readonly ScoutChatRequest[];
  readonly dispatches: readonly CapturedHarnessDispatch[];
}

export type ScriptedRuntimeOverrides = Omit<DeterministicHarnessRuntimeOptions, 'responder'>;

function normalizeRequestMessage(message: Message): Message {
  if (message.role === 'user' && Array.isArray(message.content)) {
    const textParts: string[] = [];
    let onlyText = true;
    for (const part of message.content) {
      if (part.type === 'text') {
        textParts.push(part.text);
      } else {
        onlyText = false;
        break;
      }
    }
    if (onlyText) {
      return { ...message, content: textParts.join('') };
    }
  }
  return message;
}

/** 脚本返回文本；返回 Error 表示让底层调用失败（模拟网络瞬态故障）。 */
export function createScriptedProvider(
  script: (call: number, request: ScoutChatRequest) => string | Error,
  runtimeOverrides?: ScriptedRuntimeOverrides,
): ScriptedProvider {
  const requests: ScoutChatRequest[] = [];
  const dispatches: CapturedHarnessDispatch[] = [];
  return {
    name: 'scripted',
    get calls(): number {
      return requests.length;
    },
    get requests(): readonly ScoutChatRequest[] {
      return requests;
    },
    get dispatches(): readonly CapturedHarnessDispatch[] {
      return dispatches;
    },
    createHarnessRuntime(context): Promise<HarnessRuntimeBinding> {
      return createDeterministicHarnessRuntime({
        providerId: 'scripted',
        ...runtimeOverrides,
        isBudgetWarning: runtimeOverrides?.isBudgetWarning ?? context?.isBudgetWarning,
        responder: (req) => {
          const chatRequest: ScoutChatRequest = {
            tier: req.tier,
            system: req.prompt.system,
            messages: req.prompt.messages.map(normalizeRequestMessage),
            tools: [...req.prompt.tools],
            ...(context?.node === undefined ? {} : { node: context.node }),
          };
          requests.push(chatRequest);
          dispatches.push({
            callIndex: req.callIndex,
            tier: req.tier,
            model: req.model,
            options: req.options,
            system: req.prompt.system,
            messages: req.prompt.messages,
            tools: req.prompt.tools,
          });
          const next = script(requests.length, chatRequest);
          if (next instanceof Error) return next;
          return {
            text: next,
            usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120 },
          };
        },
      });
    },
    async chat(request: ScoutChatRequest): Promise<ScoutCompletion> {
      requests.push(request);
      const next = script(requests.length, request);
      if (next instanceof Error) throw next;
      const message = assistantText(next);
      return { message, tokens: message.usage.totalTokens, costCNY: 0.01 };
    },
  };
}

/** 从请求里取命题（plan 节点的 prompt 固定写「调研命题：…」）。 */
function topicOf(request: ScoutChatRequest): string {
  const text = JSON.stringify(request.messages).replaceAll('\\"', '"');
  return /调研命题：([^"\\\n]+)/.exec(text)?.[1]?.trim() ?? '';
}

/** 一份合法的 ResearchPlan JSON（供 plan 节点与状态机用例复用）。 */
function planJson(request: ScoutChatRequest): string {
  return JSON.stringify({
    topic: topicOf(request),
    scope: { category: '洗衣凝珠', region: '全国', audience: '年轻家庭' },
    dataSources: ['dataset'],
    targetReviewCount: 200,
    deliverables: ['insights', 'prd', 'review-report'],
  });
}

/** 永远返回合法 plan 的 provider：让 M1 既有状态机用例无需关心 LLM 细节。 */
export function createPlanProvider(): LlmProvider {
  return createScriptedProvider((_call, request) => planJson(request));
}
