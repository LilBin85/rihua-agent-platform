import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DefaultResourceLoader,
  SessionManager,
  createAgentSession,
  createCodemodeExtension,
  defineTool,
} from '@earendil-works/pi-coding-agent';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type ToolCall,
} from '@earendil-works/pi-ai';
import { Type } from 'typebox';
import { createDeterministicHarnessRuntime } from '../../src/core/harness/model-runtime.js';
import { createHarnessSettingsManager } from '../../src/core/harness/structured-turn.js';

/**
 * M7-7b S0 硬门：Pi Codemode（QuickJS WASM + worker）在 Windows + Node 24 + vitest 下真实可执行，
 * 且脚本内的嵌套工具调用带 `parentToolCallId` 走同一条 tool_call 管线。
 *
 * 只用公开导出（R-ENV-06）；不联网、不写真模型产物。
 */

const CODEMODE_SCRIPT = [
  "const [first, second] = await Promise.all([",
  "  tools.list_reviews({ category: '洗衣凝珠', limit: 2, offset: 0 }),",
  "  tools.list_reviews({ category: '洗衣凝珠', limit: 2, offset: 2 }),",
  "]);",
  'const items = [...JSON.parse(first).items, ...JSON.parse(second).items];',
  'const saved = await tools.save_batch({ sourceIds: items.map((item) => item.sourceId) });',
  'return `${items.length} read, ${saved}`;',
].join('\n');

function assistantWithToolCall(model: Model<Api>, call: ToolCall): AssistantMessage {
  return {
    role: 'assistant',
    content: [call],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 100,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 120,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'toolUse',
    timestamp: Date.now(),
  };
}

function streamOf(model: Model<Api>, message: AssistantMessage): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  const partial: AssistantMessage = { ...message, content: [], stopReason: 'pending' };
  queueMicrotask(() => {
    stream.push({ type: 'start', partial });
    for (const [contentIndex, block] of message.content.entries()) {
      if (block.type === 'toolCall') {
        stream.push({ type: 'toolcall_start', contentIndex, partial: message });
        stream.push({ type: 'toolcall_end', contentIndex, toolCall: block, partial: message });
      } else if (block.type === 'text') {
        stream.push({ type: 'text_start', contentIndex, partial: message });
        stream.push({ type: 'text_end', contentIndex, content: block.text, partial: message });
      }
    }
    stream.push({
      type: 'done',
      reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop',
      message,
    });
    stream.end(message);
  });
  return stream;
}

interface CapturedToolCall {
  readonly toolName: string;
  readonly toolCallId: string;
  readonly parentToolCallId?: string;
}

describe('M7-7b S0：Codemode 批量脚本可用性门禁', () => {
  let rootDir: string;
  const listed: string[][] = [];
  const saved: string[][] = [];
  const toolCalls: CapturedToolCall[] = [];

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm7-7b-codemode-'));
    listed.length = 0;
    saved.length = 0;
    toolCalls.length = 0;
  });

  afterEach(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it(
    '脚本内 Promise.all 批量调用两个只读工具并串联写工具',
    async () => {
      const runtime = await createDeterministicHarnessRuntime({
        providerId: 'codemode-spike',
        zeroCostModels: true,
        responder: ({ model, callIndex }) => {
          if (callIndex > 1) {
            return streamOf(model, {
              ...assistantWithToolCall(model, { type: 'toolCall', id: 'unused', name: 'codemode', arguments: {} }),
              content: [{ type: 'text', text: '采集完成' }],
              stopReason: 'stop',
            });
          }
          return streamOf(
            model,
            assistantWithToolCall(model, {
              type: 'toolCall',
              id: 'call-codemode',
              name: 'codemode',
              arguments: { code: CODEMODE_SCRIPT },
            }),
          );
        },
      });

      const tools = [
        defineTool({
          name: 'list_reviews',
          label: 'list_reviews',
          description: '按品类分页读取评论，只读。',
          parameters: Type.Object({
            category: Type.String({ minLength: 1 }),
            limit: Type.Integer({ minimum: 1 }),
            offset: Type.Integer({ minimum: 0 }),
          }),
          annotations: { readOnlyHint: true },
          execute: async (_id, args) => {
            const input = args as { category: string; limit: number; offset: number };
            const items = [
              { sourceId: `jd-${input.offset + 1}` },
              { sourceId: `jd-${input.offset + 2}` },
            ];
            listed.push(items.map((item) => item.sourceId));
            return {
              content: [{ type: 'text', text: JSON.stringify({ total: 4, items }) }],
              details: {},
            };
          },
        }),
        defineTool({
          name: 'save_batch',
          label: 'save_batch',
          description: '按 sourceId 去重入库。',
          parameters: Type.Object({ sourceIds: Type.Array(Type.String(), { minItems: 1 }) }),
          execute: async (_id, args) => {
            const input = args as { sourceIds: string[] };
            saved.push(input.sourceIds);
            return {
              content: [{ type: 'text', text: `已入库 ${input.sourceIds.length} 条` }],
              details: {},
            };
          },
        }),
      ];

      const capture: ExtensionFactory = (pi) => {
        pi.on('tool_call', (event) => {
          toolCalls.push({
            toolName: event.toolName,
            toolCallId: event.toolCallId,
            ...(event.parentToolCallId === undefined ? {} : { parentToolCallId: event.parentToolCallId }),
          });
          return undefined;
        });
      };

      const settingsManager = createHarnessSettingsManager();
      const resourceLoader = new DefaultResourceLoader({
        cwd: rootDir,
        agentDir: rootDir,
        settingsManager,
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPromptOverride: () => '你是采集 agent，可以用 codemode 脚本批量调用工具。',
        appendSystemPromptOverride: () => [],
        extensionFactories: [capture, createCodemodeExtension({ models: false, mode: 'on' })],
      });
      await resourceLoader.reload();

      const sessionDir = path.join(rootDir, 'sessions');
      fs.mkdirSync(sessionDir, { recursive: true });
      const { session } = await createAgentSession({
        cwd: rootDir,
        modelRuntime: runtime.modelRuntime,
        ...runtime.getModelForTier('cheap'),
        tools: ['list_reviews', 'save_batch', 'codemode'],
        customTools: tools,
        resourceLoader,
        settingsManager,
        sessionManager: SessionManager.open(path.join(sessionDir, 'codemode.jsonl'), sessionDir, rootDir),
      });

      try {
        session.agent.toolExecution = 'sequential';
        session.setAutoCompactionEnabled(false);
        await session.bindExtensions({});
        // codemode 是 defaultActive:false 的工具，命名在 tools 里才激活；确认它真的对模型声明。
        expect(session.getActiveToolNames()).toContain('codemode');
        await session.prompt('请用 codemode 批量采集。', { expandPromptTemplates: false });
      } finally {
        session.dispose();
      }

      // 1) 脚本真的被执行了（QuickJS WASM + worker 在 Windows 下可用）
      const codemodeResult = session.messages
        .filter((message) => message.role === 'toolResult')
        .map((message) => (Array.isArray(message.content) ? message.content : []))
        .flat()
        .map((block) => (typeof block === 'object' && block !== null && 'text' in block ? String(block.text) : ''))
        .join('\n');
      expect(codemodeResult).toContain('Script completed');
      expect(codemodeResult).toContain('4 read');
      expect(codemodeResult).toContain('已入库 4 条');

      // 2) 批量：两次只读调用都在脚本内真实执行，写工具串在其后
      expect(listed).toHaveLength(2);
      expect(saved).toEqual([['jd-1', 'jd-2', 'jd-3', 'jd-4']]);

      // 3) 父调用 + 3 次嵌套调用都走同一条 tool_call 管线，嵌套带 parentToolCallId
      expect(toolCalls.map((call) => call.toolName).sort()).toEqual([
        'codemode',
        'list_reviews',
        'list_reviews',
        'save_batch',
      ]);
      const nested = toolCalls.filter((call) => call.toolName !== 'codemode');
      expect(nested).toHaveLength(3);
      for (const call of nested) {
        expect(call.parentToolCallId).toBe('call-codemode');
      }
    },
    60_000,
  );
});
