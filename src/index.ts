/**
 * 唯一应用入口（架构 / 蓝图 §2）。
 *
 * 三个入口共用同一装配层：
 *   `pnpm ask --input "<任意输入>"` → 统一入口：先识别意图，再分到下面两条流水线（M5.5-2）
 *   `pnpm dev --topic "<命题>"`    → rihua 调研流水线（M1–M3）
 *   `pnpm chatbi --ask "<问题>"`   → chatbi 问数流水线（M4）
 * 装配层职责：把 mcp 工具/语义层数据源注入流水线，节点本身不 import mcp（架构 §5.1 口径）。
 */
import fs from 'node:fs';
import { z } from 'zod';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Blackboard, systemClock } from './core/blackboard.js';
import { DEFAULT_SETTINGS_FILE, readJsonDocument } from './core/agent-settings.js';
import { ROUTE_NODE_BUDGET, STATE_FILE } from './core/constants.js';
import { Ledger } from './core/ledger.js';
import { createRihuaMcpExtension, MCP_RESOURCE_TOOL_NAMES } from './mcp/client-manager.js';
import { AgentSettingsFileSchema, type AgentSettingsFile } from './contracts/agent-settings.js';
import { ClarificationSchema, renderClarificationMarkdown, type Clarification } from './core/clarify.js';
import {
  ROUTE_DECISION_FILE,
  ROUTE_LAYOUT,
  RouteDecisionSchema,
  RouteRefusalSchema,
  buildRouteClarification,
  type RouteDecision,
  type RouteIntent,
  type RouteRefusal,
} from './core/routing.js';
import {
  SessionBusyError,
  beginSessionTurn,
  commitSessionTurn,
  isValidSessionId,
  readSessionTurns,
  releaseSessionScope,
  renderSessionBlock,
  resolveSessionScopeSync,
  type ResolvedSessionScope,
  type SessionScope,
  type SessionTurn,
  type SessionTurnDraft,
} from './core/session.js';
import { TaskLockError } from './core/harness/task-lock.js';
import { deriveTaskId } from './core/task-id.js';
import { buildRouteRefusal, writeRouteClarification, writeRouteRefusal, recordRoute, routeInput } from './ask.js';
import { listReviews as queryReviews } from './mcp/rihua-data/data-source.js';
import { DwDataSource } from './mcp/dw/data-source.js';
import { GovernanceError } from './mcp/dw/semantic/schema.js';
import type { MarketQuery } from './pipelines/rihua/market.js';
import { ChatbiToolError, type ChatbiResult, type ChatbiToolset } from './pipelines/chatbi/types.js';
import { CHATBI_LAYOUT } from './pipelines/chatbi/constants.js';
import { createChatbiDryRunProvider } from './pipelines/chatbi/dry-run.js';
import { summarizeChatbiTurn } from './pipelines/chatbi/session.js';
import { runChatbi } from './pipelines/chatbi/state-machine.js';
import { MemoryStore } from './pipelines/rihua/memory/store.js';
import { createMemoryWriter } from './pipelines/rihua/memory/writer.js';
import { inferPriorCategory, summarizeRiHuaTurn } from './pipelines/rihua/session.js';
import { PLAN_FILE, RIHUA_LAYOUT } from './pipelines/rihua/constants.js';
import {
  createDryRunProvider,
  createZhipuProvider,
  loadZhipuConfig,
  ProviderNotConfiguredError,
} from './pipelines/rihua/models.js';
import { createAnalystNode } from './pipelines/rihua/nodes/analyst.js';
import { createCriticNode } from './pipelines/rihua/nodes/critic.js';
import { createDesignerNode } from './pipelines/rihua/nodes/designer.js';
import { createPlanNode } from './pipelines/rihua/nodes/plan.js';
import { createScoutNode, type ScoutToolset } from './pipelines/rihua/nodes/scout.js';
import { runResearch, type NodeDefinition } from './pipelines/rihua/state-machine.js';
import { PlanNodeOutputSchema, isClarification, type TaskState } from './pipelines/rihua/types.js';

/** 运行期产物统一落在仓库根的 tasks/（R-LAY-05）；长期记忆也在其下 _memory/（裁决 #17）。 */
const TASKS_ROOT = path.resolve(process.cwd(), 'tasks');

const USAGE =
  '用法：\n' +
  '  pnpm ask --input "<问题或命题>" [--session <id>] [--task-id <id>] [--dry-run]   # 统一入口，自动识别意图\n' +
  '  pnpm dev --topic "<调研命题>" [--session <id>] [--task-id <id>] [--dry-run]\n' +
  '  pnpm chatbi --ask "<问数问题>" [--session <id>] [--task-id <id>] [--dry-run]\n' +
  '  --session  同一会话内追问（自动带上最近 3 轮上文）\n' +
  '  --dry-run  用确定性 provider 跑通链路，不调用真实模型、零成本';

function readFlag(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index === -1) return undefined;
  return argv[index + 1];
}

/** 装配层：mcp-rihua-data 的查询结果与 Scout 工具集结构一致，直接透传（节点不依赖 mcp）。 */
function createDatasetToolset(): ScoutToolset {
  return { listReviews: queryReviews };
}

/**
 * 装配层：把 mcp-dw 适配成调研用的数据中台取数入口（M5.5-1）。
 *
 * 懒建只读连接：调研不一定都会用到指标；DW 未构建时让 Analyst 的快照降级成缺口
 * （R-ERR-04），而不是让整条调研流水线启动失败（R-SIM-01：这是真实会发生的路径）。
 */
function createMarketQuery(): { query: MarketQuery; close: () => void } {
  let source: DwDataSource | undefined;
  let failure: Error | undefined;
  const connect = async (): Promise<DwDataSource> => {
    if (failure !== undefined) throw failure;
    if (source === undefined) {
      try {
        source = await DwDataSource.create();
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
        throw failure;
      }
    }
    return source;
  };
  return {
    query: { queryMetric: async (input) => (await connect()).queryMetric(input) },
    close: () => source?.close(),
  };
}

/**
 * 装配层：把 mcp-dw 数据源适配成 chatbi 的工具集。
 * 语义层 GovernanceError 转成流水线内 ChatbiToolError，节点据此区分"越权拒绝"与普通失败。
 */
function createDwToolset(dataSource: DwDataSource): ChatbiToolset {  const guard = (error: unknown): never => {
    if (error instanceof GovernanceError) {
      throw new ChatbiToolError(error.code, error.message);
    }
    throw error;
  };
  return {
    searchMetrics: (input) => dataSource.searchMetrics(input.keyword),
    prepareDescribeMetric: (input) => {
      try {
        return dataSource.prepareDescribeMetric(input.name);
      } catch (error) {
        return guard(error);
      }
    },
    prepareQueryMetric: (input) => {
      try {
        return dataSource.prepareQueryMetric(input);
      } catch (error) {
        return guard(error);
      }
    },
    describeMetric: (input) => {
      try {
        return dataSource.describeMetric(input.name);
      } catch (error) {
        return guard(error);
      }
    },
    queryMetric: async (input) => {
      try {
        return await dataSource.queryMetric(input);
      } catch (error) {
        return guard(error);
      }
    },
  };
}

/** 本地 .env 只在存在时加载；键值由 Node 读进 process.env，不经过仓库（R-ENV-03）。TUI 入口复用同一口径。 */
export function loadLocalEnv(): void {
  const envPath = path.resolve(process.cwd(), '.env');
  if (fs.existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }
}

function readRuntimeAgentSettings(): AgentSettingsFile {
  const raw = readJsonDocument(DEFAULT_SETTINGS_FILE);
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).length === 0) {
    return { mcpServers: [], skills: [] };
  }
  return AgentSettingsFileSchema.parse(raw);
}

/** M7-5：一次运行持有的会话上下文（锁 + 历史投影）。 */
interface OpenSession {
  sessionId: string;
  turns: SessionTurn[];
  resolved: ResolvedSessionScope;
}

/**
 * 会话锁与历史的唯一入口：有 `--session` 时先取锁再读历史。
 * 下游收到 existingScope 时复用同一锁上下文（owned=false，不二次加锁、也不释放）。
 */
function openSessionForRun(
  argv: readonly string[],
  existing?: SessionScope,
): OpenSession | undefined {
  const sessionId = readFlag(argv, '--session');
  if (sessionId === undefined || sessionId.length === 0) return undefined;
  if (!isValidSessionId(sessionId)) throw new Error(`非法的会话标识：${sessionId}`);
  const resolved = resolveSessionScopeSync(TASKS_ROOT, sessionId, existing);
  try {
    const turns = readSessionTurns(TASKS_ROOT, sessionId);
    return { sessionId, turns, resolved };
  } catch (error) {
    // 历史不可读时不能把锁留在原地（owned=false 时 releaseSessionScope 是空操作）
    releaseSessionScope(resolved);
    throw error;
  }
}

/**
 * 终态后提交业务轮次。会话是增强不是主链：写入失败只提示，不改变任务终态（R-MEM-06 同源）；
 * 摘要缺失时落可见的 `summary_unavailable`，说明重跑同一 taskId 可重试。
 */
function commitSessionTurnSafely(
  sessionId: string,
  taskId: string,
  draft: SessionTurnDraft,
): void {
  try {
    commitSessionTurn(TASKS_ROOT, sessionId, { taskId, draft });
    // 续跑已提交过 final 轮次时，即使当前产物缺失也不该重复告警（commit 已幂等忽略）。
    const alreadyCommitted = hasCommittedTurn(sessionId, taskId);
    if (draft.status === 'summary_unavailable' && !alreadyCommitted) {
      process.stderr.write(
        `会话摘要未生成（summary_unavailable，重跑同一 taskId 可重试）：${draft.gaps.join('；')}\n`,
      );
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`会话记录写入失败（不影响本次结果）：${message}\n`);
  }
}

function hasCommittedTurn(sessionId: string, taskId: string): boolean {
  try {
    return readSessionTurns(TASKS_ROOT, sessionId).some((turn) => turn.taskId === taskId);
  } catch {
    return false;
  }
}

export async function bootstrap(
  argv: readonly string[],
  existingScope?: SessionScope,
): Promise<TaskState | null> {
  const topic = readFlag(argv, '--topic');
  // 空命题在 CLI 层直接拒绝：不再让下游 Zod 校验兜底后留下空任务目录
  if (topic === undefined || topic.trim().length === 0) return null;

  // M7-5：有 --session 时从读历史开始持锁，直到本轮业务轮次提交
  const session = openSessionForRun(argv, existingScope);
  // M5.5-1：调研接数据中台（Analyst 取固定指标集；DW 不可用时降级为缺口）
  const market = createMarketQuery();
  try {
    // --dry-run：用确定性 provider 跑通链路，不联网、零成本（门禁演示与自检用）
    const dryRun = argv.includes('--dry-run');
    if (!dryRun) loadLocalEnv();
    const provider = dryRun ? createDryRunProvider() : createZhipuProvider(loadZhipuConfig(process.env));

    // M5.5-3：会话上文（确定性文本块 + 跨轮推断出的品类线索）
    const sessionContext = session === undefined ? undefined : renderSessionBlock(session.turns) ?? undefined;
    // 品类线索跨轮、跨流水线找：调研定过品类、或查数按品类筛过、或原话提过，都算已知
    const priorCategory = session === undefined ? undefined : inferPriorCategory(session.turns);

    const settings = readRuntimeAgentSettings();
    // M2.5：Plan 召回与 DONE 后写入共用同一个 store（tasks/_memory/rihua/，运行期目录，缺省为空）
    const memoryStore = new MemoryStore(TASKS_ROOT, 'rihua');
    const taskId = readFlag(argv, '--task-id') ?? deriveTaskId(topic, session?.sessionId);
    // M7-7b：MCP 连接由 Scout 的 AgentSession 托管（dry-run 不启动外部进程，ADR 0008 §2）
    const mcp = !dryRun && settings.mcpServers.some((server) => server.enabled)
      ? createRihuaMcpExtension({ servers: settings.mcpServers, logPath: path.join(TASKS_ROOT, taskId, 'mcp.log') })
      : undefined;
    const customFor = (node: (typeof settings.skills)[number]['nodes'][number]) => settings.skills.filter((skill) => skill.nodes.includes(node));
    const datasetToolset = createDatasetToolset();
    const nodes: NodeDefinition[] = [
      createPlanNode({
        provider,
        memoryStore,
        customSkills: customFor('plan'),
        ...(priorCategory === undefined ? {} : { priorCategory }),
      }),
      createScoutNode({
        provider,
        toolset: datasetToolset,
        ...(mcp === undefined ? {} : {
          mcp: {
            extension: mcp.extension,
            gaps: mcp.gaps,
            serverNamespaces: mcp.serverNamespaces,
            resourceToolNames: MCP_RESOURCE_TOOL_NAMES,
          },
        }),
        customSkills: customFor('scout'),
      }),
      createAnalystNode({ provider, market: market.query, customSkills: customFor('analyst') }),
      createDesignerNode({ provider, customSkills: customFor('designer') }),
      createCriticNode({ provider, customSkills: customFor('critic') }),
    ];

    // M7-5：执行前先落 pending（同 taskId 续跑复用原轮次，不重分配）
    const sessionMeta =
      session === undefined
        ? {}
        : (() => {
            const { turn } = beginSessionTurn(TASKS_ROOT, session.sessionId, {
              taskId,
              pipeline: 'rihua',
              input: topic,
            });
            return { sessionId: session.sessionId, turn };
          })();

    const state = await runResearch({
      rootDir: TASKS_ROOT,
      taskId,
      topic,
      nodes,
      memoryWriter: createMemoryWriter({ provider, store: memoryStore }),
      ...(sessionContext === undefined ? {} : { sessionContext }),
      ...sessionMeta,
    });
    // M7-5：终态后按校验过的产物提交业务轮次；缺产物只落可见的 summary_unavailable
    if (session !== undefined) {
      const blackboard = Blackboard.open(TASKS_ROOT, taskId, RIHUA_LAYOUT);
      commitSessionTurnSafely(session.sessionId, taskId, summarizeRiHuaTurn(blackboard, state));
    }
    return state;
  } finally {
    market.close();
    if (session !== undefined) releaseSessionScope(session.resolved);
  }
}

/**
 * chatbi 入口（M4-5）：`pnpm chatbi --ask "<问题>" [--dry-run]`。
 * 数据源在装配层打开并注入，流水线节点只依赖 ChatbiToolset 接口。
 */
export async function bootstrapChatbi(
  argv: readonly string[],
  existingScope?: SessionScope,
): Promise<ChatbiResult | null> {
  const question = readFlag(argv, '--ask');
  if (question === undefined || question.trim().length === 0) return null;

  // M7-5：与 bootstrap 同一把会话锁；下游收到 existingScope 时不二次加锁
  const session = openSessionForRun(argv, existingScope);
  let dataSource: DwDataSource | undefined;
  try {
    const dryRun = argv.includes('--dry-run');
    if (!dryRun) loadLocalEnv();

    // M5.5-3：追问（如「那华南呢」）靠这份上文继承上一轮的口径
    const sessionContext = session === undefined ? undefined : renderSessionBlock(session.turns) ?? undefined;

    const source = await DwDataSource.create();
    dataSource = source;
    const catalog = source.searchMetrics().metrics;
    const provider = dryRun
      ? createChatbiDryRunProvider(catalog)
      : createZhipuProvider(loadZhipuConfig(process.env));
    const taskId = readFlag(argv, '--task-id') ?? deriveTaskId(question, session?.sessionId);
    // M7-5：执行前先落 pending（同 taskId 续跑复用原轮次，不重分配）
    const sessionMeta =
      session === undefined
        ? {}
        : (() => {
            const { turn } = beginSessionTurn(TASKS_ROOT, session.sessionId, {
              taskId,
              pipeline: 'chatbi',
              input: question,
            });
            return { sessionId: session.sessionId, turn };
          })();

    const result = await runChatbi({
      rootDir: TASKS_ROOT,
      taskId,
      question,
      provider,
      toolset: createDwToolset(source),
      catalog,
      ...(sessionContext === undefined ? {} : { sessionContext }),
      ...sessionMeta,
    });
    // M7-5：终态后只接受校验过的 answer/result.json 作为摘要来源
    if (session !== undefined) {
      const blackboard = Blackboard.open(TASKS_ROOT, taskId, CHATBI_LAYOUT);
      commitSessionTurnSafely(session.sessionId, taskId, summarizeChatbiTurn(blackboard));
    }
    return result;
  } finally {
    dataSource?.close();
    if (session !== undefined) releaseSessionScope(session.resolved);
  }
}

/** M5-2：CLARIFYING 时把候选选项打到 stdout（"为什么没继续"要能被看见，R-ERR-03 同源）。 */
function printRiHuaClarification(taskId: string): void {
  const blackboard = Blackboard.open(TASKS_ROOT, taskId, RIHUA_LAYOUT);
  const parsed = PlanNodeOutputSchema.safeParse(blackboard.readJsonOf('plan', PLAN_FILE));
  if (parsed.success && isClarification(parsed.data)) {
    process.stdout.write(`\n${renderClarificationMarkdown('需要澄清（rihua）', parsed.data)}\n`);
  }
}

/** 统一入口的结果：分发到哪条流水线，"需要澄清"，或"超出垂类范围引导"。 */
export interface RoutedOutcome {
  taskId: string;
  kind: 'chatbi' | 'research' | 'clarification' | 'out_of_scope';
  decision: RouteDecision;
  clarification?: Clarification;
  refusal?: RouteRefusal;
}

const StoredRouteFileSchema = z.object({
  route: RouteDecisionSchema,
  clarification: ClarificationSchema.optional(),
  refusal: RouteRefusalSchema.optional(),
});

/**
 * 统一入口（M5.5-2）：`pnpm ask --input "<输入>" [--dry-run]`。
 *
 * 路由事实先落盘（state.route + route/decision.json + route.decided 事件 + 一条账本行），
 * 再交给既有流水线跑；不确定时不猜，落一个只含两个选项的 CLARIFYING 任务。
 */
export async function bootstrapAsk(argv: readonly string[]): Promise<RoutedOutcome | null> {
  const input = readFlag(argv, '--input');
  if (input === undefined || input.trim().length === 0) return null;

  const dryRun = argv.includes('--dry-run');
  const sessionId = readFlag(argv, '--session');
  if (sessionId !== undefined && !isValidSessionId(sessionId)) {
    throw new Error(`非法的会话标识：${sessionId}`);
  }
  // M7-5：从读历史开始持锁（含意图判断），下游复用同一锁上下文
  const session = openSessionForRun(argv);
  try {
    const taskId = readFlag(argv, '--task-id') ?? deriveTaskId(input, sessionId);
    const downstreamScope = session === undefined ? undefined : session.resolved.scope;

    // M7-4 断点续跑幂等检查：已有路由结论时直接按状态恢复或续跑，零额外模型分类调用
    if (fs.existsSync(path.join(TASKS_ROOT, taskId, STATE_FILE))) {
      const existingBoard = Blackboard.open(TASKS_ROOT, taskId, ROUTE_LAYOUT);
      const existingState = existingBoard.loadState();
      if (existingState?.route !== undefined) {
        const parsedDecision = RouteDecisionSchema.safeParse(existingState.route);
        if (existingState.pipeline === 'route' && existingState.state === 'CLARIFYING') {
          const storedFile = StoredRouteFileSchema.safeParse(
            existingBoard.readJsonOf('route', ROUTE_DECISION_FILE),
          );
          const decision = storedFile.success
            ? storedFile.data.route
            : parsedDecision.success
              ? parsedDecision.data
              : RouteDecisionSchema.parse(existingState.route);
          const clarification =
            storedFile.success && storedFile.data.clarification !== undefined
              ? storedFile.data.clarification
              : buildRouteClarification(input, decision.reason);
          return { taskId, kind: 'clarification', decision, clarification };
        }
        if (
          existingState.pipeline === 'route' &&
          existingState.state === 'DONE' &&
          parsedDecision.success &&
          parsedDecision.data.intent === 'out_of_scope'
        ) {
          const storedFile = StoredRouteFileSchema.safeParse(
            existingBoard.readJsonOf('route', ROUTE_DECISION_FILE),
          );
          const decision = storedFile.success ? storedFile.data.route : parsedDecision.data;
          const refusal =
            storedFile.success && storedFile.data.refusal !== undefined
              ? storedFile.data.refusal
              : buildRouteRefusal(decision.reason);
          return { taskId, kind: 'out_of_scope', decision, refusal };
        }
        if (
          parsedDecision.success &&
          (parsedDecision.data.intent === 'research' || parsedDecision.data.intent === 'chatbi')
        ) {
          const research = parsedDecision.data.intent === 'research';
          const forwarded = [research ? '--topic' : '--ask', input, '--task-id', taskId];
          if (dryRun) forwarded.push('--dry-run');
          if (sessionId !== undefined) forwarded.push('--session', sessionId);
          if (research) await bootstrap(forwarded, downstreamScope);
          else await bootstrapChatbi(forwarded, downstreamScope);
          return { taskId, kind: research ? 'research' : 'chatbi', decision: parsedDecision.data };
        }
      }
    }

    if (!dryRun) loadLocalEnv();
    // 路由分类只在真实模式下调模型：演示模式零成本、确定性（关键词不唯一即转澄清）。
    const provider = dryRun ? undefined : createZhipuProvider(loadZhipuConfig(process.env));

    // M5.5-3：同一会话的追问沿用它上一轮所属的流水线（"那华南呢"没有意图词，但意图明确）
    const hint: RouteIntent | undefined =
      session === undefined
        ? undefined
        : (() => {
            const last = session.turns.at(-1);
            return last === undefined
              ? undefined
              : last.pipeline === 'chatbi'
                ? 'chatbi'
                : last.pipeline === 'rihua'
                  ? 'research'
                  : undefined;
          })();
    // 路由用最近几轮上文判断追问的真实目标（"为什么最高"要从取数改判为归因）
    const sessionContext =
      session === undefined ? undefined : renderSessionBlock(session.turns) ?? undefined;

    // M7-4 按需开账：仅当真实模式且归因/关键词均未命中（确需 LLM 分类）时才在当前 taskId 建账
    const deterministicPreview =
      !dryRun && provider !== undefined ? await routeInput(input) : undefined;
    const needsLlmClassification =
      !dryRun &&
      provider !== undefined &&
      deterministicPreview !== undefined &&
      deterministicPreview.decision.intent === 'uncertain';

    const outcome =
      deterministicPreview !== undefined && !needsLlmClassification
        ? deterministicPreview
        : await routeInput(input, {
            ...(provider === undefined ? {} : { provider }),
            ...(hint === undefined ? {} : { sessionHint: hint }),
            ...(sessionContext === undefined ? {} : { sessionContext }),
            ...(needsLlmClassification
              ? (() => {
                  const routeBoard = Blackboard.open(TASKS_ROOT, taskId, ROUTE_LAYOUT);
                  const routeLedger = new Ledger(routeBoard, systemClock, { route: ROUTE_NODE_BUDGET });
                  return { accounting: { blackboard: routeBoard, ledger: routeLedger } };
                })()
              : {}),
          });

    const { decision, usage, settledInLedger } = outcome;

    if (decision.intent === 'uncertain') {
      // 真实模式在当前 taskId 保留已记录的模型账单；演示模式保留澄清专用 id
      const clarifyTaskId = dryRun
        ? (readFlag(argv, '--task-id') ?? deriveTaskId(input, `route:${sessionId ?? ''}`))
        : taskId;
      const clarification = writeRouteClarification({
        rootDir: TASKS_ROOT,
        taskId: clarifyTaskId,
        input,
        decision,
        ...(sessionId === undefined ? {} : { sessionId }),
      });
      return { taskId: clarifyTaskId, kind: 'clarification', decision, clarification };
    }

    if (decision.intent === 'out_of_scope') {
      const refusalTaskId = dryRun
        ? (readFlag(argv, '--task-id') ?? deriveTaskId(input, `route:${sessionId ?? ''}`))
        : taskId;
      const refusal = writeRouteRefusal({
        rootDir: TASKS_ROOT,
        taskId: refusalTaskId,
        input,
        decision,
        ...(sessionId === undefined ? {} : { sessionId }),
      });
      return { taskId: refusalTaskId, kind: 'out_of_scope', decision, refusal };
    }

    const research = decision.intent === 'research';
    // M7-5：确定 intent 后才分配业务轮次；意图澄清不生成任何业务 turn
    const turn =
      session === undefined
        ? undefined
        : beginSessionTurn(TASKS_ROOT, session.sessionId, {
            taskId,
            pipeline: research ? 'rihua' : 'chatbi',
            input,
          }).turn;

    recordRoute({
      rootDir: TASKS_ROOT,
      taskId,
      input,
      pipeline: research ? 'rihua' : 'chatbi',
      layout: research ? RIHUA_LAYOUT : CHATBI_LAYOUT,
      decision,
      usage,
      ...(settledInLedger === true ? { settledInLedger: true } : {}),
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(turn === undefined ? {} : { turn }),
    });

    const forwarded = [research ? '--topic' : '--ask', input, '--task-id', taskId];
    if (dryRun) forwarded.push('--dry-run');
    // M5.5-3：会话必须透传，否则统一入口自己读了上文又被下游丢掉
    if (sessionId !== undefined) forwarded.push('--session', sessionId);
    if (research) await bootstrap(forwarded, downstreamScope);
    else await bootstrapChatbi(forwarded, downstreamScope);

    return { taskId, kind: research ? 'research' : 'chatbi', decision };
  } finally {
    if (session !== undefined) releaseSessionScope(session.resolved);
  }
}


/** 作为脚本直接执行时才跑（被测试 import 时保持无副作用）。 */
function isDirectRun(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && path.resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectRun()) {
  const argv = process.argv.slice(2);
  try {
    if (argv.includes('--input')) {
      const routed = await bootstrapAsk(argv);
      if (routed === null) {
        process.stderr.write(`${USAGE}\n`);
      } else {
        process.stdout.write(
          `taskId=${routed.taskId} kind=${routed.kind} intent=${routed.decision.intent} confidence=${routed.decision.confidence.toFixed(2)} method=${routed.decision.method}\n`,
        );
        process.stdout.write(`路由理由：${routed.decision.reason}\n`);
        if (routed.clarification !== undefined) {
          process.stdout.write(`\n${renderClarificationMarkdown('需要确认意图', routed.clarification)}\n`);
        }
        if (routed.refusal !== undefined) {
          process.stdout.write(`\n${routed.refusal.title}\n${routed.refusal.message}\n`);
          for (const item of routed.refusal.suggestions) {
            process.stdout.write(`- ${item.label}：${item.prompt}\n`);
          }
        }
      }
    } else if (argv.includes('--ask')) {
      const result = await bootstrapChatbi(argv);
      if (result === null) {
        process.stderr.write(`${USAGE}\n`);
      } else {
        process.stdout.write(`taskId=${result.taskId} state=${result.state} status=${result.status}\n`);
      }
    } else {
      const state = await bootstrap(argv);
      if (state === null) {
        process.stderr.write(`${USAGE}\n`);
      } else {
        process.stdout.write(`taskId=${state.taskId} state=${state.state}\n`);
        if (state.state === 'CLARIFYING') printRiHuaClarification(state.taskId);
      }
    }
  } catch (error) {
    if (error instanceof ProviderNotConfiguredError) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    } else if (error instanceof SessionBusyError || error instanceof TaskLockError) {
      process.stderr.write(`${error.message}\n`);
      process.exitCode = 1;
    } else {
      throw error;
    }
  }
}

export {
  runResearch,
  createPlanNode,
  createScoutNode,
  deriveTaskId,
  createDwToolset,
};
