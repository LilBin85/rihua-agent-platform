import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import type { DataAnalystToolset } from '../agents/data-analyst/index.js';
import type {
  ReviewScoutMcpBinding,
  ReviewScoutToolset,
} from '../agents/review-scout/index.js';
import type { CustomSkillInjection } from '../contracts/agent-settings.js';
import type { Clock } from '../core/blackboard.js';
import { ClarificationSchema } from '../core/clarify.js';
import type { HarnessRetrySettingsOverride } from '../core/harness/structured-turn.js';
import type { SessionScope } from '../core/session.js';
import {
  NodeNameSchema,
  NodeStatusSchema,
  type LlmProvider,
  type NodeOutput,
} from '../core/types.js';
import type { DwDataSource } from '../mcp/dw/data-source.js';
import type { MemoryStore, MemoryWriteResult } from '../memory/index.js';
import {
  SUPERVISOR_RESULT_VERSION,
  SUPERVISOR_STATES,
} from './constants.js';

/**
 * Supervisor 主控契约与运行期类型定义（R-TYP-01 / R-TYP-02）：
 * 所有持久化与工具入参类型均由 Zod Schema 作为唯一真源派生，零 any。
 */

export const SupervisorStateSchema = z.enum(SUPERVISOR_STATES);
export type SupervisorState = z.infer<typeof SupervisorStateSchema>;

export const SupervisorTerminalStateSchema = z.enum(['DONE', 'CLARIFYING', 'FAILED']);
export type SupervisorTerminalState = z.infer<typeof SupervisorTerminalStateSchema>;

export const RequestClarificationInputSchema = ClarificationSchema;
export type RequestClarificationInput = z.infer<typeof RequestClarificationInputSchema>;

export const DeliverFinalResponseInputSchema = z.object({
  title: z.string().min(1),
  answer: z.string().min(1),
  category: z.string().min(1).optional(),
  highlights: z.array(z.string().min(1)).optional(),
  gaps: z.array(z.string().min(1)).optional(),
  outOfScope: z.boolean().optional(),
});
export type DeliverFinalResponseInput = z.infer<typeof DeliverFinalResponseInputSchema>;

export const SupervisorSubagentSummarySchema = z.object({
  agent: NodeNameSchema,
  runId: z.string(),
  status: NodeStatusSchema,
  turns: z.number().int().nonnegative(),
  truncated: z.boolean(),
  gaps: z.array(z.string()),
  errorMessage: z.string().optional(),
});
export type SupervisorSubagentSummary = z.infer<typeof SupervisorSubagentSummarySchema>;

export const SupervisorResultFileSchema = z.object({
  v: z.literal(SUPERVISOR_RESULT_VERSION),
  taskId: z.string().min(1),
  input: z.string().min(1),
  state: SupervisorTerminalStateSchema,
  degraded: z.boolean(),
  title: z.string().min(1),
  answer: z.string().min(1),
  /** 相对于 `taskDir` 的产物路径（例如 `final-response.md` 或 `clarification.md`）。 */
  finalResponsePath: z.string().min(1),
  clarification: RequestClarificationInputSchema.optional(),
  category: z.string().min(1).optional(),
  outOfScope: z.boolean(),
  subagents: z.array(SupervisorSubagentSummarySchema),
  gaps: z.array(z.string()),
});
export type SupervisorResultFile = z.infer<typeof SupervisorResultFileSchema>;

export interface SupervisorRunOptions {
  readonly input: string;
  readonly tasksDir?: string;
  readonly taskId?: string;
  readonly sessionId?: string;
  readonly sessionScope?: SessionScope;
  readonly provider?: LlmProvider;
  readonly dryRun?: boolean;
  readonly clock?: Clock;
  readonly cwd?: string;
  readonly signal?: AbortSignal;
  readonly dwDataSource?: DwDataSource;
  readonly dwRole?: string;
  readonly dataAnalystToolset?: DataAnalystToolset;
  readonly reviewScoutToolset?: ReviewScoutToolset;
  readonly reviewScoutMcp?: ReviewScoutMcpBinding;
  readonly reviewTargetCount?: number;
  readonly customSkills?: readonly CustomSkillInjection[];
  readonly memoryStore?: MemoryStore;
  readonly enableMemory?: boolean;
  readonly retrySettings?: HarnessRetrySettingsOverride;
}

export interface SupervisorRunResult {
  readonly taskId: string;
  readonly taskDir: string;
  readonly state: SupervisorTerminalState;
  readonly degraded: boolean;
  readonly title: string;
  readonly answer: string;
  /** 最终交付 Markdown 文件的绝对路径（`final-response.md` 或澄清态下的 `clarification.md`）。 */
  readonly finalResponsePath: string;
  readonly clarification?: RequestClarificationInput;
  readonly category?: string;
  readonly outOfScope: boolean;
  readonly subagents: SupervisorSubagentSummary[];
  readonly gaps: string[];
  readonly memoryResult?: NodeOutput<MemoryWriteResult>;
  readonly sessionTurn?: {
    readonly written: boolean;
    readonly turn: number;
  };
}

/** 供主控运行环境装配的底层扩展类型再导出（仅用 Pi 公开类型）。 */
export type SupervisorExtensionFactory = ExtensionFactory;
