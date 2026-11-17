import type { AssistantMessage } from '@earendil-works/pi-ai';
import type {
  LlmProvider,
  ScoutChatRequest,
  ScoutCompletion,
} from '../../src/pipelines/rihua/models.js';
import { CLOCK_BASE } from './clock.js';

/**
 * 测试用脚本化 provider：按第 n 次调用返回文本，让重试/校验路径可断言。
 * 与 scout.test.ts 的 FakeProvider 分开：那个只服务 agent loop，这个服务 LLM 节点。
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

export interface ScriptedProvider extends LlmProvider {
  readonly calls: number;
  readonly requests: readonly ScoutChatRequest[];
}

/** 脚本返回文本；返回 Error 表示让 provider.chat 抛错（模拟网络失败）。 */
export function createScriptedProvider(
  script: (call: number, request: ScoutChatRequest) => string | Error,
): ScriptedProvider {
  const requests: ScoutChatRequest[] = [];
  return {
    name: 'scripted',
    get calls(): number {
      return requests.length;
    },
    get requests(): readonly ScoutChatRequest[] {
      return requests;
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
