/**
 * 流式 delta → 最终 assistant 消息的聚合器。
 *
 * OpenAI 兼容协议里 `tool_calls` 的 delta 非常别扭：
 *   - 第一帧带 `index: 0, id: "...", function.name: "get_weather"`
 *   - 之后帧带 `index: 0, function.arguments: "{\"city\":"`、`function.arguments: " \"北京\"}"` 等
 *   - 同一轮可能有多个 tool_call，靠 `index` 区分
 * 我们按 index 累加，最后吐出完整的 `ToolCall[]`。
 */

import type { ToolCall } from "../types";
import type { ChatStreamDelta } from "./stream";

export interface AggregatedMessage {
	content: string | null;
	tool_calls: ToolCall[] | undefined;
}

export async function aggregateStream(
	stream: AsyncIterable<ChatStreamDelta>,
	onContent?: (chunk: string) => void,
): Promise<AggregatedMessage> {
	let contentParts: string[] = [];
	const toolCalls = new Map<number, { id: string; name: string; args_parts: string[] }>();

	for await (const delta of stream) {
		if (delta.content) {
			contentParts.push(delta.content);
			onContent?.(delta.content);
		}
		if (delta.tool_calls) {
			for (const t of delta.tool_calls) {
				const idx = t.index;
				const entry = toolCalls.get(idx) ?? { id: "", name: "", args_parts: [] };
				if (t.id) entry.id = t.id;
				if (t.function?.name) entry.name = t.function.name;
				if (t.function?.arguments) entry.args_parts.push(t.function.arguments);
				toolCalls.set(idx, entry);
			}
		}
	}

	const content = contentParts.length ? contentParts.join("") : null;
	const tool_calls: ToolCall[] | undefined = toolCalls.size
		? [...toolCalls.entries()]
				.sort(([a], [b]) => a - b)
				.map(([, v]) => ({
					id: v.id,
					type: "function" as const,
					function: { name: v.name, arguments: v.args_parts.join("") },
				}))
		: undefined;

	return { content, tool_calls };
}
