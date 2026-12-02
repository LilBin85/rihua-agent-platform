import type { JsonObject, ToolCall } from '@earendil-works/pi-ai';

/** 构造模型发起的工具调用：确定性脚本用它把「本轮要调哪个工具」喂给 Harness。 */
export function makeToolCall(id: string, name: string, args: JsonObject): ToolCall {
  return { type: 'toolCall', id, name, arguments: args };
}
