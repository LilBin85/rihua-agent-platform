import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { AgentSettingsFileSchema, type AgentSettingsFile } from '../contracts/agent-settings.js';
import { DEFAULT_SETTINGS_FILE, readJsonDocument } from '../core/agent-settings.js';
import { SESSIONS_DIR } from '../core/constants.js';
import { acquireTaskRunLockSync, TaskLockError } from '../core/harness/task-lock.js';
import { RESERVED_DIRS } from '../core/inspect.js';
import { createZhipuProvider, loadZhipuConfig } from '../core/llm-provider.js';
import { sessionDirectoryOf } from '../core/session.js';
import { deriveTaskId } from '../core/task-id.js';
import { MCP_RESOURCE_TOOL_NAMES, createRihuaMcpExtension } from '../mcp/client-manager.js';
import { DwDataSource } from '../mcp/dw/data-source.js';
import {
  createSupervisorDryRunProvider,
  runSupervisorTask,
  type SupervisorRunOptions,
} from '../supervisor/index.js';
import {
  parseSemanticDoc,
  type DataOverview,
  type DimensionDoc,
  type MetricDoc,
  type MetricUsage,
  type OverviewSeries,
  type SemanticDoc,
  type TableStat,
  type WarehouseStats,
} from '../contracts/data-platform.js';

/**
 * 工作台读模型与进程内任务调度（M5 / M9-4）：
 *
 * - 发起 = 面板进程内直调 `runSupervisorTask` 并注入懒加载常驻只读 `DwDataSource`，
 *   消除 Windows 下子进程冷启动延迟（R-LAY-09：Node 宿主直调 `supervisor/`）；
 * - 删除 = lstat/readdir/unlink/rmdir 手写递归 + 拒绝符号链接（见 removePathWithin 注释）；
 * - 数据中台 = 只读解析语义层 YAML 与 DuckDB 统计/概览聚合。
 */

export const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const SEMANTIC_YAML = path.join(REPO_ROOT, 'data/dw/semantic-model.yaml');
const DB_FILE = path.join(REPO_ROOT, 'data/dw/rihua.duckdb');

/** 分发模式：保留兼容历史调用，M9 起统一由主控 Supervisor 自动识别并调度。 */
export type DispatchMode = 'chatbi' | 'rihua' | 'auto';

export interface DispatchRequest {
  /** 兼容历史入参，默认 `'auto'`。 */
  mode?: DispatchMode;
  input: string;
  /** true = 确定性 provider（零成本自检），需要显式开启。 */
  dryRun: boolean;
  /** M5.5-3：会话 id（面板为"同一段对话"生成，追问靠它继承上文）。 */
  sessionId?: string;
}

export interface DispatchRuntimeOptions {
  /** 任务根目录，默认 `<REPO_ROOT>/tasks`。 */
  tasksDir?: string;
  /** 运行时扩展配置文件路径，默认 `.panel-data/agent-settings.json`。 */
  settingsFile?: string;
}

export interface DispatchHandle {
  taskId: string;
}

let sharedDwDataSource: DwDataSource | null = null;
let sharedDwPending: Promise<DwDataSource | undefined> | null = null;
let sharedDwEpoch = 0;

/** 懒加载常驻只读数仓连接；数仓未构建或初始化失败时不阻塞启动，交由 Supervisor 降级记缺口。 */
async function getSharedDwDataSource(): Promise<DwDataSource | undefined> {
  if (sharedDwDataSource !== null) return sharedDwDataSource;
  if (sharedDwPending !== null) return sharedDwPending;
  const epoch = sharedDwEpoch;
  const pending = DwDataSource.create()
    .then((source) => {
      if (epoch !== sharedDwEpoch) {
        source.close();
        return undefined;
      }
      sharedDwDataSource = source;
      return source;
    })
    .catch(() => undefined)
    .finally(() => {
      if (sharedDwPending === pending) sharedDwPending = null;
    });
  sharedDwPending = pending;
  return pending;
}

/** 释放面板持有的常驻只读数仓连接（供 HTTP 服务关闭时调用）。 */
export function closeSharedDwDataSource(): void {
  sharedDwEpoch += 1;
  sharedDwPending = null;
  if (sharedDwDataSource !== null) {
    try {
      sharedDwDataSource.close();
    } finally {
      sharedDwDataSource = null;
    }
  }
}

function loadLocalEnv(): void {
  const envPath = path.resolve(process.cwd(), '.env');
  if (fs.existsSync(envPath)) {
    process.loadEnvFile(envPath);
  }
}

function readRuntimeAgentSettings(settingsFile: string): AgentSettingsFile {
  const raw = readJsonDocument(settingsFile);
  if (
    raw !== null &&
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    Object.keys(raw).length === 0
  ) {
    return { mcpServers: [], skills: [] };
  }
  return AgentSettingsFileSchema.parse(raw);
}

/**
 * 发起一个 Supervisor 任务：同步校验模型配置并加载扩展设置，随后异步在进程内直调 `runSupervisorTask`。
 * 同一会话中的每次发送都有独立 taskId；无会话的请求保留同命题续跑语义。
 */
export function dispatchTask(
  request: DispatchRequest,
  runtimeOptions: DispatchRuntimeOptions = {},
): DispatchHandle {
  const input = request.input.trim();
  if (input.length === 0) throw new Error('输入为空');

  const tasksDir = runtimeOptions.tasksDir ?? path.resolve(REPO_ROOT, 'tasks');
  const settingsFile = runtimeOptions.settingsFile ?? DEFAULT_SETTINGS_FILE;
  // 每次发送都是一轮；即使原文相同，也不能覆盖此前的问答。
  const taskId =
    request.sessionId === undefined
      ? deriveTaskId(input)
      : deriveTaskId(input, `${request.sessionId}:${randomUUID()}`);

  if (!request.dryRun) loadLocalEnv();
  // 非 dryRun 时在返回前同步校验密钥并构造 provider，缺密钥立即抛错，不让前端空等 SSE。
  const provider = request.dryRun
    ? createSupervisorDryRunProvider()
    : createZhipuProvider(loadZhipuConfig(process.env));

  const settings = readRuntimeAgentSettings(settingsFile);
  const customSkills = settings.skills;
  const mcp =
    !request.dryRun && settings.mcpServers.some((server) => server.enabled)
      ? createRihuaMcpExtension({
          servers: settings.mcpServers,
          logPath: path.join(tasksDir, taskId, 'mcp.log'),
        })
      : undefined;
  const reviewScoutMcp: SupervisorRunOptions['reviewScoutMcp'] =
    mcp === undefined
      ? undefined
      : {
          extension: mcp.extension,
          gaps: mcp.gaps,
          serverNamespaces: mcp.serverNamespaces,
          resourceToolNames: MCP_RESOURCE_TOOL_NAMES,
        };

  void (async () => {
    const dwDataSource = await getSharedDwDataSource();
    await runSupervisorTask({
      input,
      tasksDir,
      taskId,
      ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
      provider,
      dryRun: request.dryRun,
      cwd: REPO_ROOT,
      ...(dwDataSource === undefined ? {} : { dwDataSource }),
      ...(customSkills.length > 0 ? { customSkills } : {}),
      ...(reviewScoutMcp === undefined ? {} : { reviewScoutMcp }),
    });
  })().catch((error: unknown) => {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`[panel] 任务 ${taskId} 执行失败：${message}\n`);
  });

  return { taskId };
}

// ---------------------------------------------------------------------------
// 删除任务 / 会话（硬化：边界校验 + 拒符号链接 + 手写递归）
// ---------------------------------------------------------------------------

/** 任务目录边界校验：面板是 HTTP 面，taskId 是外部输入，必须落在任务根目录的直接子级。 */
function resolveTaskDirectory(rootDir: string, taskId: string): { root: string; taskDir: string } {
  if (taskId.length === 0 || RESERVED_DIRS.has(taskId) || /[/\\]/.test(taskId) || taskId.includes('..')) {
    throw new Error(`非法的任务标识：${taskId}`);
  }
  const root = path.resolve(rootDir);
  const taskDir = path.resolve(root, taskId);
  if (path.dirname(taskDir) !== root) throw new Error(`任务不在任务根目录下：${taskId}`);
  return { root, taskDir };
}

/** 获取已通过边界校验的任务目录绝对路径。 */
export function taskDirectoryOf(rootDir: string, taskId: string): string {
  return resolveTaskDirectory(rootDir, taskId).taskDir;
}

/** 任务内节点 transcript 目录（tasks/<taskId>/sessions，core/constants.ts 的 SESSIONS_DIR）。 */
export function taskTranscriptsDirOf(rootDir: string, taskId: string): string {
  return path.join(resolveTaskDirectory(rootDir, taskId).taskDir, SESSIONS_DIR);
}

/**
 * 删除路径预检（只读）：目标必须 resolve 在 rootDir 内，整棵树逐项 lstat，
 * 遇到符号链接一律抛错（fail closed）。目标不存在返回 false。
 */
export function assertRemovablePath(rootDir: string, target: string): boolean {
  const root = path.resolve(rootDir);
  const resolved = path.resolve(target);
  if (!resolved.startsWith(root + path.sep)) throw new Error(`删除路径越界：${target}`);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolved);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (stat.isSymbolicLink()) throw new Error(`拒绝删除符号链接：${target}`);
  if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(resolved)) assertRemovablePath(root, path.join(resolved, entry));
  }
  return true;
}

/**
 * 递归删除 rootDir 内的路径：先整树预检（symlink/越界一律拒绝，不删任何东西），
 * 再逐项 lstat → readdir 递归 → unlink/rmdir。
 *
 * 为什么不用 Node 的 rmSync 递归模式：本机 Node 24 + Windows 对**含中文的路径**
 * 执行 rmSync 会静默失败——不抛错，目录仍在（实测：`tasks\测试中文删除_xxx` 删除后
 * exists 仍为 true；加 maxRetries 同样无效）。taskId 由命题派生、几乎必含中文，
 * 因此这里必须逐个文件删：lstat 判断类型 → readdir 递归 → unlink/rmdir。
 */
export function removePathWithin(rootDir: string, target: string): void {
  const root = path.resolve(rootDir);
  assertRemovablePath(root, target);
  const walk = (current: string): void => {
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) throw new Error(`拒绝删除符号链接：${current}`);
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(current)) walk(path.join(current, entry));
      fs.rmdirSync(current);
      return;
    }
    fs.unlinkSync(current);
  };
  walk(path.resolve(target));
}

/**
 * 删除前确认任务没有在跑：探一次 `.run.lock`（timeoutMs 0 = 不等待，死进程的锁会被回收）。
 * 拿不到锁就抛 `TaskLockError`，服务端据此回 409（与删会话同口径，不删运行中的任务）。
 */
export function assertTaskNotRunning(taskDir: string): void {
  let handle;
  try {
    handle = acquireTaskRunLockSync(taskDir, { timeoutMs: 0 });
  } catch (error) {
    if (error instanceof TaskLockError) {
      throw new TaskLockError('LOCK_TIMEOUT', `任务正在执行，拒绝删除：${path.basename(taskDir)}`, {
        cause: error,
      });
    }
    throw error;
  }
  handle.release();
}

/** 删除一个任务目录（含产物与 transcript）。 */
export function deleteTask(rootDir: string, taskId: string): void {
  const { root, taskDir } = resolveTaskDirectory(rootDir, taskId);
  if (!fs.existsSync(taskDir) || !fs.statSync(taskDir).isDirectory()) {
    throw new Error(`任务不存在：${taskId}`);
  }
  assertTaskNotRunning(taskDir);
  removePathWithin(root, taskDir);
  if (fs.existsSync(taskDir)) throw new Error(`删除未生效（目录仍存在）：${taskId}`);
}

/** 只删除任务的节点 transcript 子树（tasks/<taskId>/sessions）；不存在/不是目录返回 false。 */
export function deleteTaskTranscripts(rootDir: string, taskId: string): boolean {
  const { root, taskDir } = resolveTaskDirectory(rootDir, taskId);
  const target = path.join(taskDir, SESSIONS_DIR);
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) return false;
  removePathWithin(root, target);
  return true;
}

/**
 * 删除整段业务会话存储（tasks/_sessions/<sessionId>，含 conversation.jsonl / turns.jsonl /
 * 临时文件 / .session.lock）；不存在返回 false。删除时锁文件可能正被本进程持有——
 * 锁文件句柄已关闭，删除允许；随后 release 因文件不存在而无操作。
 */
export function deleteConversationStore(rootDir: string, sessionId: string): boolean {
  const dir = sessionDirectoryOf(rootDir, sessionId);
  if (!fs.existsSync(dir)) return false;
  removePathWithin(path.resolve(rootDir), dir);
  return true;
}

// ---------------------------------------------------------------------------
// 数据中台：指标字典（YAML，含血缘）+ 数仓统计（DuckDB 只读）
// ---------------------------------------------------------------------------

/**
 * 面板自行解析语义层 YAML（不 import mcp/*）：字段形状的唯一来源是
 * `contracts/data-platform.ts` 的 `SemanticDocSchema`，映射（含 `columns` 血缘派生）
 * 也在那里，这里只做"读文件 + 解析"。
 */
export function readSemanticDoc(): SemanticDoc {
  return parseSemanticDoc(parse(fs.readFileSync(SEMANTIC_YAML, 'utf8')));
}

/**
 * DuckDB 返回值可能含 BigInt（JSON 不能序列化），统一转成普通值。
 *
 * 日期列走的是 DuckDBDateValue 这类**对象**包装（`{days: 19723}`），
 * 直接交给前端会渲染成 `[object Object]`（第七轮看截图才发现）——
 * 这类包装的 toString 已是 ISO 日期，因此统一取字符串。
 */
function plain(value: unknown): unknown {
  if (typeof value === 'bigint') return Number(value);
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === 'object' && value !== null) {
    const text = String(value);
    if (!text.startsWith('[object')) return text;
  }
  return value;
}

function plainRow(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, plain(value)]));
}

const WAREHOUSE_TABLES = [
  'fact_sales',
  'fact_reviews',
  'dim_product',
  'dim_region',
  'dim_channel',
  'dim_date',
] as const;

/** 每张事实表挑一个关键度量列做空值率（数据质量的最小可信指标）。 */
const QUALITY_COLUMN: Record<string, string> = {
  fact_sales: 'revenue',
  fact_reviews: 'rating_sum',
};

/** 统计结果缓存：数据只在 pnpm dw:build 时变化，一次请求要跑 ~20 条查询（实测 4.5s）。 */
const STATS_TTL_MS = 30_000;
let cachedStats: { at: number; value: WarehouseStats } | null = null;

/** 数仓概览：六表行数/字段/样例/空值率 + 数据时间范围；未构建时给指引而非空数据（R-ERR-03）。 */
export async function readWarehouseStats(): Promise<WarehouseStats> {
  if (cachedStats !== null && Date.now() - cachedStats.at < STATS_TTL_MS) return cachedStats.value;
  if (!fs.existsSync(DB_FILE)) {
    return { available: false, note: '数仓未构建：请先运行 pnpm dw:build', tables: [] };
  }
  const { DuckDBInstance } = await import('@duckdb/node-api');
  const instance = await DuckDBInstance.create(DB_FILE, { access_mode: 'READ_ONLY' });
  const connection = await instance.connect();
  try {
    const tables: TableStat[] = [];
    for (const table of WAREHOUSE_TABLES) {
      const countReader = await connection.runAndReadAll(`SELECT COUNT(*) AS rows FROM ${table}`);
      const rows = Number(countReader.getRowObjects()[0]?.rows ?? 0);

      const describe = await connection.runAndReadAll(`DESCRIBE ${table}`);
      const columns = describe.getRowObjects().map((column) => ({
        name: String(column.column_name ?? ''),
        type: String(column.column_type ?? ''),
      }));

      const sampleReader = await connection.runAndReadAll(`SELECT * FROM ${table} LIMIT 3`);
      const sample = sampleReader.getRowObjects().map(plainRow);

      const qualityColumn = QUALITY_COLUMN[table];
      let nullRate: TableStat['nullRate'];
      if (qualityColumn !== undefined && rows > 0) {
        const quality = await connection.runAndReadAll(
          `SELECT COUNT(*) FILTER (WHERE ${qualityColumn} IS NULL) AS nulls FROM ${table}`,
        );
        const nulls = Number(quality.getRowObjects()[0]?.nulls ?? 0);
        nullRate = { column: qualityColumn, ratio: nulls / rows };
      }
      tables.push({ table, rows, columns, sample, ...(nullRate === undefined ? {} : { nullRate }) });
    }

    const range = await connection.runAndReadAll('SELECT MIN(date_key) AS min, MAX(date_key) AS max FROM dim_date');
    const first = range.getRowObjects()[0];
    const value: WarehouseStats = {
      available: true,
      tables,
      dateRange: { min: String(plain(first?.min) ?? ''), max: String(plain(first?.max) ?? '') },
    };
    cachedStats = { at: Date.now(), value };
    return value;
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}

const QueriesContainerSchema = z.object({
  queries: z.array(z.unknown()),
});

const QueryMetricUsageItemSchema = z.object({
  evidence: z.object({
    metric: z.object({
      name: z.string().min(1),
    }),
  }),
});

const LegacyResultMetricSchema = z.object({
  metric: z.string().min(1),
});

/**
 * 指标使用热度：优先从 M9 的 data/queries.json 统计 queries[].evidence.metric.name，
 * 同时保留对历史 answer/result.json 的只读兼容。
 * 这是真实使用数据（不是造出来的热度），也是"哪些口径最常被问"的答案。
 */
export function readMetricUsage(rootDir: string, maxTasks = 200): MetricUsage {
  if (!fs.existsSync(rootDir)) return { totalAnswers: 0, byMetric: [] };
  const counts = new Map<string, number>();
  let totalAnswers = 0;
  const entries = fs.readdirSync(rootDir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  for (const entry of entries.slice(0, maxTasks)) {
    if (RESERVED_DIRS.has(entry.name) || entry.name === 'evals' || entry.name === 'evals-dryrun') continue;

    const queriesFile = path.join(rootDir, entry.name, 'data', 'queries.json');
    if (fs.existsSync(queriesFile)) {
      try {
        const container = QueriesContainerSchema.safeParse(
          JSON.parse(fs.readFileSync(queriesFile, 'utf8')) as unknown,
        );
        if (container.success) {
          for (const query of container.data.queries) {
            const parsed = QueryMetricUsageItemSchema.safeParse(query);
            if (!parsed.success) continue;
            const metricName = parsed.data.evidence.metric.name;
            totalAnswers += 1;
            counts.set(metricName, (counts.get(metricName) ?? 0) + 1);
          }
        }
      } catch {
        // 半截写入的结果文件不影响热度统计（面板不因一行坏数据整页失败）
      }
      continue;
    }

    const resultFile = path.join(rootDir, entry.name, 'answer', 'result.json');
    if (!fs.existsSync(resultFile)) continue;
    try {
      const parsed = LegacyResultMetricSchema.safeParse(
        JSON.parse(fs.readFileSync(resultFile, 'utf8')) as unknown,
      );
      if (!parsed.success) continue;
      totalAnswers += 1;
      counts.set(parsed.data.metric, (counts.get(parsed.data.metric) ?? 0) + 1);
    } catch {
      // 半截写入的结果文件不影响热度统计（面板不因一行坏数据整页失败）
    }
  }
  return {
    totalAnswers,
    byMetric: [...counts.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8),
  };
}

// ---------------------------------------------------------------------------
// 数据中台：展示层聚合（雷达 6 维 + 12 个月折线）
// ---------------------------------------------------------------------------

/**
 * 展示层聚合的口径边界（重要，勿扩用）：
 *
 * - 只用**已认证 + 角色可用**的指标，过滤条件**原样取自语义层的角色范围**，
 *   因此这里的数字与问数答案同源同范围；
 * - 只做"给图看的聚合"（GROUP BY 一个维度），**不复刻**语义层编译器的
 *   join 推导 / 时间粒度 / 对比能力——问数仍只走 `mcp/dw` 的编译器，
 *   不存在第二条取数通道（R-LAY-09：panel 不 import mcp）；
 * - SQL 里的标识符全部来自 YAML（受 `IDENTIFIER` 白名单校验），不含用户输入。
 */
/**
 * 雷达的六个维度：金额 / 件数 / 单量 / 客单价 / 评论数 / 评分。
 * 差评率刻意不进雷达——它"越低越好"，和其它五项"越高越好"混在一张图里必然被读反。
 */
const OVERVIEW_RADAR_METRICS = [
  'gmv',
  'units_sold',
  'order_count',
  'avg_order_value',
  'review_count',
  'rating_avg',
] as const;

const OVERVIEW_TREND_METRIC = 'gmv';
const OVERVIEW_TREND_MONTHS = 12;
/** 对比维度：品类（数据集只有洗衣凝珠/洗衣液两个品类，正好两条线，可读）。 */
const OVERVIEW_SERIES_DIMENSION = 'category';
const OVERVIEW_COUNT_CACHE_MS = 30_000;
let cachedOverview: { at: number; value: DataOverview } | null = null;

const emptyOverview = (note: string): DataOverview => ({
  available: false,
  note,
  scopeNote: '',
  range: { start: '', end: '' },
  radar: { dimensions: [], series: [] },
  trend: { metric: OVERVIEW_TREND_METRIC, label: '', unit: '', periods: [], series: [] },
});

/**
 * 时间窗起点：回退 N 个月并**对齐到月初**（UTC，避免本地时区偏移一天）。
 * '2025-12-31', 11 → '2025-01-01'：如果保留原日号会得到 01-31，
 * 丢掉 1 月前 30 天的数据（这个 bug 是测试抓出来的）。
 */
function monthsAgoStart(date: string, months: number): string {
  const [year, month] = date.split('-').map(Number);
  const cursor = new Date(Date.UTC(year ?? 1970, (month ?? 1) - 1 - months, 1));
  return cursor.toISOString().slice(0, 10);
}

/** 维度 join 子句（路径来自 YAML 的 join 定义，与编译器读的是同一份）。 */
function joinFor(dimension: DimensionDoc): string {
  return `JOIN ${dimension.table} d_${dimension.table} ON f.${dimension.join.factKey} = d_${dimension.table}.${dimension.join.dimKey}`;
}

function columnOf(dimension: DimensionDoc): string {
  return `d_${dimension.table}.${dimension.identifier}`;
}

/**
 * 数据中台图表数据：一张雷达（品类结构对比）+ 一条 12 个月折线（成交额品类对比）。
 * 统计范围 = 演示角色的 scope（区域 + 品类）+ 最近 12 个月，两图同窗口，避免"图与图口径不同"。
 *
 * `dbFile` 只为测试注入（R-SIM-02 允许"测试证明需要的注入点"）：传了就不读缓存，
 * 免得测试之间互相污染；生产调用无参数，走 30s 缓存。
 */
export async function readDataOverview(options: { dbFile?: string } = {}): Promise<DataOverview> {
  const injected = options.dbFile;
  if (injected === undefined && cachedOverview !== null && Date.now() - cachedOverview.at < OVERVIEW_COUNT_CACHE_MS) {
    return cachedOverview.value;
  }
  const dbFile = injected ?? DB_FILE;
  if (!fs.existsSync(dbFile)) return emptyOverview('数仓未构建：请先运行 pnpm dw:build');

  const doc = readSemanticDoc();
  const role = doc.roles[0];
  if (role === undefined) return emptyOverview('语义层未定义角色：无法确定图表统计范围');
  const scopeValues = (dimensionName: string): string[] | undefined =>
    role.scope.find((scope) => scope.dimension === dimensionName)?.values;

  const regionValues = scopeValues('region');
  const categoryValues = scopeValues(OVERVIEW_SERIES_DIMENSION);
  if (regionValues === undefined || categoryValues === undefined) {
    return emptyOverview('角色范围缺少区域或品类限制：展示层聚合只支持这两类范围');
  }
  const regionDimension = doc.dimensions.find((item) => item.name === 'region');
  const categoryDimension = doc.dimensions.find((item) => item.name === OVERVIEW_SERIES_DIMENSION);
  if (regionDimension === undefined || categoryDimension === undefined) {
    return emptyOverview('语义层缺少区域/品类维度定义');
  }

  const allowed = new Set(role.metrics);
  const radarMetrics = OVERVIEW_RADAR_METRICS.map((name) =>
    doc.metrics.find((metric) => metric.name === name),
  ).filter(
    (metric): metric is MetricDoc =>
      metric !== undefined &&
      metric.certified &&
      allowed.has(metric.name) &&
      metric.dimensions.includes(OVERVIEW_SERIES_DIMENSION) &&
      metric.dimensions.includes('region'),
  );
  const trendMetric = doc.metrics.find((metric) => metric.name === OVERVIEW_TREND_METRIC);
  if (radarMetrics.length < 3 || trendMetric === undefined) {
    return emptyOverview('可按品类对比的认证指标不足 3 个：无法绘制雷达图');
  }

  const { DuckDBInstance } = await import('@duckdb/node-api');
  const instance = await DuckDBInstance.create(dbFile, { access_mode: 'READ_ONLY' });
  const connection = await instance.connect();
  try {
    const bounds = await connection.runAndReadAll('SELECT MIN(date_key) AS min, MAX(date_key) AS max FROM dim_date');
    const first = bounds.getRowObjects()[0];
    const end = String(plain(first?.max) ?? '');
    if (end.length === 0) return emptyOverview('日期维度为空：无法确定图表时间窗');
    const start = monthsAgoStart(end, OVERVIEW_TREND_MONTHS - 1);

    const regionFilter = `${columnOf(regionDimension)} IN (${regionValues.map(() => '?').join(', ')})`;
    const categoryFilter = `${columnOf(categoryDimension)} IN (${categoryValues.map(() => '?').join(', ')})`;
    const joins = [joinFor(categoryDimension), joinFor(regionDimension)];
    const where = `WHERE ${regionFilter} AND ${categoryFilter} AND f.<TIME> BETWEEN ? AND ?`;

    /** 按品类分组取一个指标；返回 品类 → 数值。 */
    const byCategory = async (metric: MetricDoc, timeColumn: string): Promise<Map<string, number>> => {
      const sql = [
        `SELECT ${columnOf(categoryDimension)} AS label, ${metric.expression} AS value`,
        `FROM ${metric.table} f`,
        ...joins,
        where.replace('<TIME>', timeColumn),
        'GROUP BY 1',
        'ORDER BY 1',
      ].join('\n');
      const reader = await connection.runAndReadAll(sql, [
        ...regionValues,
        ...categoryValues,
        start,
        end,
      ]);
      const values = new Map<string, number>();
      for (const row of reader.getRowObjects()) {
        values.set(String(plain(row.label) ?? ''), Number(plain(row.value) ?? 0));
      }
      return values;
    };

    const radarSeries: OverviewSeries[] = categoryValues.map((label) => ({ label, values: [] }));
    for (const metric of radarMetrics) {
      const values = await byCategory(metric, metric.time.column);
      for (const series of radarSeries) series.values.push(values.get(series.label) ?? 0);
    }

    // 折线：按月 × 品类；先取全部月份再在代码里截最近 12 个月（不在 SQL 里写死月份，数据期变了也不用改）。
    const trendSql = [
      `SELECT strftime(f.${trendMetric.time.column}, '%Y-%m') AS period, ${columnOf(categoryDimension)} AS label, ${trendMetric.expression} AS value`,
      `FROM ${trendMetric.table} f`,
      ...joins,
      `WHERE ${regionFilter} AND ${categoryFilter}`,
      'GROUP BY 1, 2',
      'ORDER BY 1',
    ].join('\n');
    const trendReader = await connection.runAndReadAll(trendSql, [...regionValues, ...categoryValues]);
    const periods = [
      ...new Set(trendReader.getRowObjects().map((row) => String(plain(row.period) ?? ''))),
    ]
      .filter((period) => period.length > 0)
      .sort()
      .slice(-OVERVIEW_TREND_MONTHS);
    const trendLookup = new Map<string, Map<string, number>>();
    for (const row of trendReader.getRowObjects()) {
      const period = String(plain(row.period) ?? '');
      const label = String(plain(row.label) ?? '');
      const bucket = trendLookup.get(label) ?? new Map<string, number>();
      bucket.set(period, Number(plain(row.value) ?? 0));
      trendLookup.set(label, bucket);
    }
    const trendSeries: OverviewSeries[] = categoryValues.map((label) => ({
      label,
      values: periods.map((period) => trendLookup.get(label)?.get(period) ?? 0),
    }));

    const value: DataOverview = {
      available: true,
      scopeNote: [
        `统计范围＝角色权限范围：区域 ${regionValues.join('/')}，品类 ${categoryValues.join('/')}`,
        `时间窗 ${start} 至 ${end}（最近 ${OVERVIEW_TREND_MONTHS} 个月，两图同窗口）`,
      ].join('；'),
      range: { start, end },
      radar: {
        dimensions: radarMetrics.map((metric) => ({
          metric: metric.name,
          label: metric.label,
          unit: metric.unit,
        })),
        series: radarSeries,
      },
      trend: {
        metric: trendMetric.name,
        label: trendMetric.label,
        unit: trendMetric.unit,
        periods,
        series: trendSeries,
      },
    };
    cachedOverview = { at: Date.now(), value };
    return value;
  } finally {
    connection.closeSync();
    instance.closeSync();
  }
}
