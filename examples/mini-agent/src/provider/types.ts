/**
 * Provider 层的消息格式（OpenAI 兼容协议）。
 *
 * 注意：这里的 `LlmMessage` 只是给 provider 发请求 / 收响应用的数据形状，
 * 与 `src/types.ts` 里 agent 内部的 `AgentMessage` 字段相似但不相同——
 * agent 侧多了 `id` / `ts` / session 级别元数据，不该透给 provider。
 *
 * 分层动机：provider 层只关心"和 LLM 说什么"，不关心会话、工具注册、hook。
 */

import type { ToolCall } from "../types";

export type LlmRole = "user" | "assistant" | "tool" | "system";

/** 发给 provider 的消息（按 OpenAI chat/completions 形状） */
export interface LlmMessage {
	role: LlmRole;
	content: string | null;
	tool_calls?: ToolCall[];
	tool_call_id?: string;
	name?: string;
}

/** 工具定义在 provider 请求里的形状（OpenAI 约定） */
export interface LlmToolSpec {
	type: "function";
	function: {
		name: string;
		description: string;
		/** JSON Schema。parameters 必须是 object 类型（OpenAI 硬性要求） */
		parameters: Record<string, unknown>;
	};
}

export interface ChatRequest {
	model: string;
	messages: LlmMessage[];
	tools?: LlmToolSpec[];
	temperature?: number;
	max_tokens?: number;
}

export interface ChatResponse {
	model: string;
	content: string | null;
	tool_calls?: ToolCall[];
	finish_reason: "stop" | "tool_calls" | "length" | "content_filter" | string;
	usage?: {
		prompt_tokens: number;
		completion_tokens: number;
		total_tokens: number;
	};
}

/** 最小 provider 接口，方便测试用 FakeLlmClient 注入 */
export interface LlmClient {
	chat(req: ChatRequest): Promise<ChatResponse>;
}
