/**
 * 交互式终端入口（M7-7c）：`pnpm tui --profile chatbi|rihua [--dry-run] [--print "<文本>"]`。
 *
 * 形态与边界（ADR 0014）：
 * - 宿主是 Pi 原生 `InteractiveMode` / `runPrintMode`，它们吃 `AgentSessionRuntime`；
 *   `/new`、`/fork`、`/resume` 复用同一 runtime factory，因此"每会话套预算包装器 + trace"
 *   必须写在 factory 里，而不是只对首个会话做一次。
 * - 每次运行 = 一个任务目录 `tasks/_tui/<stamp>`：账本 / 请求日志 / trace / Pi transcript
 *   都留在其中（R-LAY-05）。不写 `state.json`、不写 `events.jsonl`（没有状态机转移）。
 * - 唯一计量边界仍是 `wrapAgentStreamWithBudget`（provider dispatch）；工具调用走
 *   `Ledger.reserveToolAttempt → markAttemptDispatching → settleAttempt`（R-BUD-01/03）。
 * - M7-10 起按 R-MEM-07 §17.1 对 TUI 启用 Pi 原生 compaction：集中常量阈值，通过
 *   `createCompactionGuardExtension` 保护最新用户输入/简短轮次、工具配对与预算准入，
 *   所有摘要与重试请求走同一 `wrapAgentStreamWithBudget` 账本边界。
 * - 两个 profile 都只读：chatbi = 语义层三件套，rihua = 评论数据集分页。
 *   不挂 skills / MCP / Codemode / tool_search，也不暴露 `read` 工具（可读仓库 `.env`，
 *   需要先有路径逃逸守卫，另立包）。
 */
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  InteractiveMode,
  SessionManager,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  defineTool,
  runPrintMode,
  type AgentSession,
  type AgentSessionRuntime,
  type ExtensionFactory,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { Blackboard, systemClock } from './core/blackboard.js';
import { FIRST_ROUND, GLOBAL_BUDGET, SESSIONS_DIR } from './core/constants.js';
import {
  createCompactionGuardExtension,
  resolveCompactionSettings,
  type HarnessCompactionPolicy,
} from './core/harness/compaction.js';
import {
  createDeterministicHarnessRuntime,
  createZhipuHarnessRuntime,
} from './core/harness/model-runtime.js';
import { wrapAgentStreamWithBudget } from './core/harness/request-budget.js';
import {
  createHarnessSettingsManager,
} from './core/harness/structured-turn.js';
import {
  attachSessionTraceRecorder,
  type PolicyBlockedInput,
} from './core/harness/trace-recorder.js';
import { BudgetExceededError, Ledger, type AttemptReservation } from './core/ledger.js';
import { loadZhipuConfig } from './core/llm-provider.js';
import type { PipelineLayout } from './core/pipeline.js';
import type { HarnessRuntimeBinding, ModelTier, NodeName } from './core/types.js';
import { createDwToolset, loadLocalEnv } from './index.js';
import { DwDataSource, type DwOptions } from './mcp/dw/data-source.js';
import { listReviews } from './mcp/rihua-data/data-source.js';
import { QUERY_AGENT_SYSTEM_PROMPT } from './pipelines/chatbi/constants.js';
import { CHATBI_TOOL_NAMES, createQueryTools } from './pipelines/chatbi/query-tools.js';
import type { ChatbiToolset } from './pipelines/chatbi/types.js';

export const TUI_PROFILES = ['chatbi', 'rihua'] as const;
export type TuiProfile = (typeof TUI_PROFILES)[number];

/** TUI 复用的节点身份：它就是被托管 agent 的账本 / trace 身份，不新增节点预算。 */
const PROFILE_NODE: Readonly<Record<TuiProfile, NodeName>> = { chatbi: 'query', rihua: 'scout' };
const TUI_TIER: ModelTier = 'cheap';
/** M7-10（R-MEM-07 §17.1）：TUI 交互会话 Pi 原生 compaction 阈值与保留窗口常量。 */
const TUI_COMPACT_TRIGGER_TOKENS = 64_000;
const TUI_COMPACT_KEEP_RECENT_TOKENS = 16_000;
/**
 * TUI 每轮输出上限（M7-7c 实测口径）：交互式会话会连续多轮，必须显式钳制单次预扣，
 * 但不复用结构化节点的 16k 默认值，避免每轮预留从 4k 涨到 16k。
 */
const TUI_MAX_OUTPUT_TOKENS = 4_096;
/** dry-run 的确定性回答（不联网、零成本；只用来看链路是否通）。 */
const TUI_DRY_RUN_REPLY = '（dry-run）TUI 链路已连通；未调用真实模型。';
const LIST_REVIEWS_TOOL = 'list_reviews';
/** 与 Scout 的 `SCOUT_TOOLS[0]` 同文（第 2 处实现：TUI 只读浏览，R-SIM-03）。 */
const LIST_REVIEWS_DESCRIPTION =
  '按品类（可选平台）分页读取评论数据集，只读。返回 items 与 total；每条含 sourceId。';
const LIST_REVIEWS_PAGE_SIZE = 20;
const READONLY_EXPLORER_PROMPT = [
  '你是终端里的评论数据集浏览助手。',
  '规则：',
  '1. 只用 list_reviews 读取数据集，不要臆造评论。',
  '2. 需要多页时显式调整 offset；拿到足够材料就停止调用工具并直接回答。',
  '3. 工具返回空结果时如实说明该品类 / 平台没有数据，不要编造。',
].join('\n');

const TUI_LAYOUT: PipelineLayout = {
  taskSubdirs: [SESSIONS_DIR],
  nodeWriteDir: { query: '.', scout: '.' },
  initialState: 'READY',
  terminalStates: [],
};

const USAGE = [
  '用法：',
  '  pnpm tui --profile chatbi|rihua [--dry-run] [--print "<文本>"] [--task-id <id>]',
  '  --profile   chatbi = 语义层问数会话（需先 pnpm dw:build）；rihua = 评论数据集只读浏览',
  '  --dry-run   确定性 provider，不联网、零成本',
  '  --print     非交互：发一段文本，打印最终回答后退出（脚本 / 无 TTY 环境用）',
  '  --task-id   任务目录标识（缺省 _tui-<戳>，产物在 tasks/<task-id>/）',
].join('\n');

type TuiTool = ReturnType<typeof defineTool>;

interface SessionTools {
  readonly tools: readonly TuiTool[];
  readonly toolNames: readonly string[];
  readonly extensions: readonly ExtensionFactory[];
  /** 释放本会话未执行的工具预扣（幂等，调用方保证只调一次）。 */
  readonly release: () => Promise<void>;
}

interface PreparedProfile {
  readonly systemPrompt: string;
  readonly makeTools: (
    runId: string,
    onPolicyBlocked: (input: PolicyBlockedInput) => void,
  ) => SessionTools;
  readonly close: () => void;
}

export interface TuiRuntimeOptions {
  readonly profile: TuiProfile;
  readonly taskId: string;
  readonly rootDir: string;
  readonly dryRun: boolean;
  /** 测试注入：确定性 / 桩 runtime 绑定；缺省按 dry-run 与真实 provider 装配。 */
  readonly binding?: HarnessRuntimeBinding;
  /** 测试注入：语义层连接参数（缺省 data/dw/rihua.duckdb）。 */
  readonly dw?: DwOptions;
  /** 测试注入：语义层工具集（缺省从 DuckDB 打开；单测避免拉起 DuckDB 线程）。 */
  readonly chatbiToolset?: ChatbiToolset;
  /** 测试注入：覆盖默认 compaction 阈值（默认走 TUI_COMPACT_* 集中常量）。 */
  readonly compactionPolicy?: HarnessCompactionPolicy;
}

export interface TuiRuntime {
  readonly host: AgentSessionRuntime;
  readonly ledger: Ledger;
  readonly blackboard: Blackboard;
  readonly taskDir: string;
  readonly node: NodeName;
  /** 关闭数据源并释放残余工具预扣（print 模式由 finally 调用；交互模式靠 session_shutdown）。 */
  readonly release: () => Promise<void>;
}

/** 会话被替换（/new、/fork）或进程退出时释放本会话未执行的工具预扣。 */
const createShutdownRelease = (
  release: () => Promise<void>,
): ExtensionFactory => (pi) => {
  pi.on('session_shutdown', async () => {
    await release();
  });
};

function createListReviewsTool(options: {
  readonly ledger: Ledger;
  readonly node: NodeName;
  readonly runId: string;
  readonly deadlineMs: number;
}): TuiTool {
  const { ledger, node, runId, deadlineMs } = options;
  return defineTool({
    name: LIST_REVIEWS_TOOL,
    label: LIST_REVIEWS_TOOL,
    description: LIST_REVIEWS_DESCRIPTION,
    parameters: Type.Object(
      {
        category: Type.String({ minLength: 1 }),
        platform: Type.Optional(Type.String({ minLength: 1 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
        offset: Type.Optional(Type.Integer({ minimum: 0 })),
      },
      { additionalProperties: false },
    ),
    annotations: { readOnlyHint: true },
    execute: async (toolCallId, rawArgs) => {
      const input = rawArgs as {
        category: string;
        platform?: string;
        limit?: number;
        offset?: number;
      };
      let reservation: AttemptReservation;
      try {
        reservation = await ledger.reserveToolAttempt({
          node,
          runId,
          toolCallId,
          name: LIST_REVIEWS_TOOL,
          deadlineMs,
        });
      } catch (error) {
        const message =
          error instanceof BudgetExceededError
            ? `工具额度已耗尽（${error.dimension}）`
            : error instanceof Error
              ? error.message
              : String(error);
        return { content: [{ type: 'text' as const, text: message }], details: {}, isError: true };
      }
      try {
        await ledger.markAttemptDispatching(reservation);
      } catch (error) {
        await ledger.releaseAttempt(reservation, 'tool dispatch marker failed');
        throw error;
      }
      try {
        const page = listReviews({
          category: input.category,
          ...(input.platform === undefined ? {} : { platform: input.platform }),
          limit: input.limit ?? LIST_REVIEWS_PAGE_SIZE,
          offset: input.offset ?? 0,
        });
        await ledger.settleAttempt(reservation, { status: 'ok', name: LIST_REVIEWS_TOOL });
        return { content: [{ type: 'text' as const, text: JSON.stringify(page) }], details: {} };
      } catch (error) {
        await ledger.settleAttempt(reservation, { status: 'failed', name: LIST_REVIEWS_TOOL });
        const message = error instanceof Error ? error.message : String(error);
        return {
          content: [{ type: 'text' as const, text: `评论数据集读取失败：${message}` }],
          details: {},
          isError: true,
        };
      }
    },
  });
}

function buildChatbiTools(options: {
  readonly toolset: ChatbiToolset;
  readonly ledger: Ledger;
  readonly runId: string;
  readonly deadlineMs: number;
  readonly onPolicyBlocked: (input: PolicyBlockedInput) => void;
}): SessionTools {
  const query = createQueryTools(
    options.toolset,
    options.ledger,
    options.runId,
    options.deadlineMs,
    options.onPolicyBlocked,
  );
  return {
    tools: query.tools,
    toolNames: CHATBI_TOOL_NAMES,
    extensions: [query.policy],
    release: async () => {
      await query.releasePending();
      query.throwFatal();
    },
  };
}

function buildRihuaTools(options: {
  readonly ledger: Ledger;
  readonly node: NodeName;
  readonly runId: string;
  readonly deadlineMs: number;
}): SessionTools {
  return {
    tools: [createListReviewsTool(options)],
    toolNames: [LIST_REVIEWS_TOOL],
    extensions: [],
    release: async () => undefined,
  };
}

async function createBinding(
  dryRun: boolean,
): Promise<HarnessRuntimeBinding> {
  if (dryRun) {
    return await createDeterministicHarnessRuntime({
      providerId: 'tui-dry-run',
      zeroCostModels: true,
      responder: () => TUI_DRY_RUN_REPLY,
    });
  }
  // 与 pnpm dev / chatbi 同一口径：真实模式先读本地 .env（process.loadEnvFile 不覆盖已存在的变量，
  // 因此 shell 里显式设置的 ZHIPU_* 与测试桩仍然优先）。
  loadLocalEnv();
  return await createZhipuHarnessRuntime(loadZhipuConfig(process.env));
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function prepareProfile(
  profile: TuiProfile,
  ledger: Ledger,
  node: NodeName,
  deadlineMs: number,
  dw: DwOptions | undefined,
  injectedToolset: ChatbiToolset | undefined,
): Promise<PreparedProfile> {
  if (profile === 'rihua') {
    return {
      systemPrompt: READONLY_EXPLORER_PROMPT,
      makeTools: (runId) => buildRihuaTools({ ledger, node, runId, deadlineMs }),
      close: () => undefined,
    };
  }
  const toolset = await resolveChatbiToolset(dw, injectedToolset);
  return {
    systemPrompt: QUERY_AGENT_SYSTEM_PROMPT,
    makeTools: (runId, onPolicyBlocked) =>
      buildChatbiTools({ toolset: toolset.toolset, ledger, runId, deadlineMs, onPolicyBlocked }),
    close: toolset.close,
  };
}

async function resolveChatbiToolset(
  dw: DwOptions | undefined,
  injected: ChatbiToolset | undefined,
): Promise<{ toolset: ChatbiToolset; close: () => void }> {
  if (injected !== undefined) return { toolset: injected, close: () => undefined };
  let source: DwDataSource;
  try {
    source = await DwDataSource.create(dw ?? {});
  } catch (error) {
    throw new Error(`数据中台不可用（先运行 pnpm dw:build）：${errorMessageOf(error)}`, {
      cause: error,
    });
  }
  return { toolset: createDwToolset(source), close: () => source.close() };
}

function attachTuiSession(
  session: AgentSession,
  options: {
    readonly blackboard: Blackboard;
    readonly ledger: Ledger;
    readonly node: NodeName;
    readonly runId: string;
    readonly deadlineMs: number;
  },
): (input: PolicyBlockedInput) => void {
  const trace = attachSessionTraceRecorder(session, {
    blackboard: options.blackboard,
    clock: systemClock,
    node: options.node,
    runId: options.runId,
    round: FIRST_ROUND,
  });
  session.agent.streamFunction = wrapAgentStreamWithBudget(session.agent.streamFunction, {
    ledger: options.ledger,
    clock: systemClock,
    node: options.node,
    runId: options.runId,
    round: FIRST_ROUND,
    operationName: 'tui.chat',
    deadlineMs: options.deadlineMs,
    // 交互式会话会连续多轮：不设调用方输出上限时，单次预扣会按物理模型 128k 上限吃掉大半预算
    // （M7-7c 实测；与结构化节点 16k 默认值分开，避免交互会话每轮预留变大）。
    requestedMaxOutputTokens: TUI_MAX_OUTPUT_TOKENS,
    onBudgetRejected: (error) => {
      process.stderr.write(
        `\n预算拒绝：节点 ${error.node} 已用尽（${error.dimension}，上限 ${error.limit}），本次请求未发出\n`,
      );
    },
  });
  return trace.recordPolicyBlocked;
}

/**
 * 装配一次 TUI 运行的 Pi runtime（任务目录、账本、预算包装器、trace）。
 * 会话被 `/new` / `/fork` 替换时，factory 会重新装配预算包装器与 trace。
 */
export async function createTuiRuntime(options: TuiRuntimeOptions): Promise<TuiRuntime> {
  const node = PROFILE_NODE[options.profile];
  const blackboard = Blackboard.open(options.rootDir, options.taskId, TUI_LAYOUT, systemClock);
  const ledger = new Ledger(blackboard, systemClock, { [node]: GLOBAL_BUDGET });
  const deadlineMs = systemClock.now() + GLOBAL_BUDGET.wallclockMs;
  const binding = options.binding ?? (await createBinding(options.dryRun));
  const prepared = await prepareProfile(
    options.profile,
    ledger,
    node,
    deadlineMs,
    options.dw,
    options.chatbiToolset,
  );

  const sessionRunId = randomUUID();
  const { sessionDir, sessionFile } = blackboard.sessionFileFor(node, FIRST_ROUND, sessionRunId);
  const compactionSettings = resolveCompactionSettings(
    options.compactionPolicy ?? {
      triggerTokens: TUI_COMPACT_TRIGGER_TOKENS,
      keepRecentTokens: TUI_COMPACT_KEEP_RECENT_TOKENS,
    },
  );
  const settingsManager = createHarnessSettingsManager(undefined, false, compactionSettings);
  const cwd = process.cwd();

  const releases = new Set<() => Promise<void>>();
  let firstSession = true;

  const releaseAll = async (): Promise<void> => {
    const pending = [...releases];
    releases.clear();
    for (const release of pending) {
      try {
        await release();
      } catch (error) {
        process.stderr.write(`会话收尾释放预扣失败：${errorMessageOf(error)}\n`);
      }
    }
  };

  const factory: Parameters<typeof createAgentSessionRuntime>[0] = async ({
    cwd: sessionCwd,
    agentDir,
    sessionManager,
  }) => {
    const runId = firstSession ? sessionRunId : randomUUID();
    firstSession = false;

    // 工具定义按会话创建：每次 /new、/fork 都有独立的预扣表与 trace 身份。
    // 策略阻断的 sink 在会话建好后才存在，用可变对象承接（钩子只在调用期读）。
    const policySink: { current?: (input: PolicyBlockedInput) => void } = {};
    const sessionTools = prepared.makeTools(runId, (input) => policySink.current?.(input));
    releases.add(sessionTools.release);

    const services = await createAgentSessionServices({
      cwd: sessionCwd,
      agentDir,
      modelRuntime: binding.modelRuntime,
      settingsManager,
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPromptOverride: () => prepared.systemPrompt,
        appendSystemPromptOverride: () => [],
        extensionFactories: [
          createCompactionGuardExtension({
            ledger,
            node,
            clock: systemClock,
            deadlineMs,
            preserveLatestUserInput: true,
            buildAnchorBlock: () =>
              options.profile === 'chatbi'
                ? '会话只读约束：语义层问数会话（禁止裸 SQL，只用语义层工具）。'
                : '会话只读约束：评论数据集浏览助手（只用 list_reviews 读取，不臆造数据）。',
            onCancelled: (info) => {
              process.stderr.write(`\n已跳过上下文压缩（${info.reason}）：${info.detail}\n`);
            },
          }),
          ...sessionTools.extensions,
          createShutdownRelease(async () => {
            releases.delete(sessionTools.release);
            await sessionTools.release();
          }),
        ],
      },
    });

    const selection = binding.getModelForTier(TUI_TIER);
    const created = await createAgentSessionFromServices({
      services,
      sessionManager,
      model: selection.model,
      thinkingLevel: selection.thinkingLevel,
      tools: [...sessionTools.toolNames],
      customTools: [...sessionTools.tools],
    });
    policySink.current = attachTuiSession(created.session, {
      blackboard,
      ledger,
      node,
      runId,
      deadlineMs,
    });
    return { ...created, services, diagnostics: services.diagnostics };
  };

  const host = await createAgentSessionRuntime(factory, {
    cwd,
    agentDir: blackboard.taskDir,
    sessionManager: SessionManager.open(sessionFile, sessionDir, cwd),
  });

  return {
    host,
    ledger,
    blackboard,
    taskDir: blackboard.taskDir,
    node,
    release: async () => {
      await releaseAll();
      prepared.close();
    },
  };
}

function readFlag(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  if (index === -1) return undefined;
  return argv[index + 1];
}

function defaultTaskId(): string {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');
  // 单层 `_tui-<戳>`：账本 journal 的 taskId 取目录 basename，与 trace/taskDir 必须同一口径。
  return `_tui-${stamp}-${randomUUID().slice(0, 6)}`;
}

export interface RunTuiOptions {
  /** 任务根目录；缺省 <cwd>/tasks（测试注入临时目录，避免污染仓库运行数据）。 */
  readonly rootDir?: string;
}

/**
 * 唯一入口：`pnpm tui ...`。返回进程退出码（交互模式内部 `process.exit(0)`，不会返回）。
 */
export async function runTui(
  argv: readonly string[],
  options: RunTuiOptions = {},
): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const profile = readFlag(argv, '--profile');
  if (profile === undefined || !(TUI_PROFILES as readonly string[]).includes(profile)) {
    process.stderr.write(`${USAGE}\n`);
    return 1;
  }
  const printText = readFlag(argv, '--print');
  if (printText !== undefined && printText.trim().length === 0) {
    process.stderr.write('--print 需要一个非空文本\n');
    return 1;
  }
  const rootDir = options.rootDir ?? path.resolve(process.cwd(), 'tasks');
  const taskId = readFlag(argv, '--task-id') ?? defaultTaskId();

  let runtime: TuiRuntime;
  try {
    runtime = await createTuiRuntime({
      profile: profile as TuiProfile,
      taskId,
      rootDir,
      dryRun: argv.includes('--dry-run'),
    });
  } catch (error) {
    // 装配期失败都是环境问题（缺 key、DW 未构建、路径非法），给一行可读原因，不吞栈以外的信息。
    process.stderr.write(`${errorMessageOf(error)}\n`);
    return 1;
  }

  const displayTaskDir = path.relative(process.cwd(), runtime.taskDir);
  process.stderr.write(
    `任务目录：${displayTaskDir.startsWith('..') ? runtime.taskDir : displayTaskDir}（账本 / 请求日志 / trace 在此）\n`,
  );

  try {
    if (printText !== undefined) {
      return await runPrintMode(runtime.host, { mode: 'text', initialMessage: printText });
    }
    await new InteractiveMode(runtime.host).run();
    return 0;
  } finally {
    await runtime.release();
  }
}

/** 作为脚本直接执行时才跑（被测试 import 时保持无副作用）。 */
function isDirectRun(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && path.resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectRun()) {
  // Pi 的安装遥测 / 版本检查 / 扩展更新检查 / 模型目录刷新都在 PI_OFFLINE 下关闭；
  // 模型请求走本仓自己的 provider（pi-ai 不读该变量），因此不影响真实会话。
  process.env.PI_OFFLINE = '1';
  process.exitCode = await runTui(process.argv.slice(2));
}
