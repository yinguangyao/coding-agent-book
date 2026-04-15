/**
 * FakeLlmClient — 测试专用的确定性 LLM 客户端。
 *
 * 使用方式：用 `scripted` 工厂按顺序排一串响应，每次 `chat()` / `chatStream()`
 * 弹出一条返回。超出脚本长度时抛错，帮你在测试中快速定位漏测。
 *
 * 不做 HTTP 层 mock（无 nock / msw），直接按协议形状返回数据。
 */

import type { AgentMessage, ToolCall } from "../../src/types";

export interface FakeChatResponse {
	content?: string | null;
	tool_calls?: ToolCall[];
	finish_reason?: "stop" | "tool_calls" | "length";
}

export interface FakeStreamChunk {
	/** 文本增量 */
	content_delta?: string;
	/** 工具调用增量（最简，一次性给出，不测试 delta 聚合） */
	tool_calls?: ToolCall[];
	/** 若给了，代表 stream 结束 */
	finish_reason?: "stop" | "tool_calls" | "length";
}

export interface FakeLlmClient {
	chat: (messages: AgentMessage[]) => Promise<FakeChatResponse>;
	chatStream: (messages: AgentMessage[]) => AsyncIterable<FakeStreamChunk>;
	calls: AgentMessage[][];
}

export function scripted(responses: FakeChatResponse[]): FakeLlmClient {
	let index = 0;
	const calls: AgentMessage[][] = [];

	const pop = (): FakeChatResponse => {
		if (index >= responses.length) {
			throw new Error(
				`FakeLlmClient: script exhausted after ${index} calls; expected at most ${responses.length}`,
			);
		}
		return responses[index++]!;
	};

	return {
		calls,
		async chat(messages) {
			calls.push(messages);
			return pop();
		},
		async *chatStream(messages) {
			calls.push(messages);
			const r = pop();
			if (r.content) {
				yield { content_delta: r.content };
			}
			if (r.tool_calls) {
				yield { tool_calls: r.tool_calls };
			}
			yield { finish_reason: r.finish_reason ?? "stop" };
		},
	};
}
