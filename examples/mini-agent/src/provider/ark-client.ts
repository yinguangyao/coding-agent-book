/**
 * Ark（火山引擎）provider 客户端。
 *
 * 第 1 章：非流式 `chat()`。
 * 第 2 章：新增流式 `chatStream()` 返回异步迭代器。
 * 第 3 章（未来）：会在流式里聚合 tool_calls 增量。
 *
 * 我们**故意不用 openai SDK**，直接 fetch + 手写 SSE 解析，让读者看清协议本身。
 */

import { parseSse, type ChatStreamChunk, type ChatStreamDelta } from "./stream";
import type { ChatRequest, ChatResponse, LlmClient } from "./types";

export interface ArkClientOptions {
	base_url?: string;
	api_key: string;
	fetch?: typeof globalThis.fetch;
}

export class ArkClient implements LlmClient {
	private readonly base_url: string;
	private readonly api_key: string;
	private readonly fetchImpl: typeof globalThis.fetch;

	constructor(opts: ArkClientOptions) {
		this.base_url = opts.base_url ?? "https://ark.cn-beijing.volces.com/api/v3";
		this.api_key = opts.api_key;
		this.fetchImpl = opts.fetch ?? globalThis.fetch;
	}

	async chat(req: ChatRequest): Promise<ChatResponse> {
		const res = await this.fetchImpl(`${this.base_url}/chat/completions`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${this.api_key}`,
			},
			body: JSON.stringify({
				model: req.model,
				messages: req.messages,
				tools: req.tools,
				temperature: req.temperature,
				max_tokens: req.max_tokens,
				stream: false,
			}),
		});

		if (!res.ok) {
			const body = await res.text();
			throw new ArkError(`Ark ${res.status}: ${body}`, res.status);
		}

		const json = (await res.json()) as ArkChatRaw;
		const choice = json.choices?.[0];
		if (!choice) {
			throw new ArkError("Ark response missing choices", 0);
		}
		return {
			model: json.model,
			content: choice.message.content ?? null,
			tool_calls: choice.message.tool_calls,
			finish_reason: choice.finish_reason,
			usage: json.usage,
		};
	}

	/**
	 * 流式 chat：返回一个异步迭代器，按到达顺序吐 `ChatStreamDelta`。
	 * 不负责把 delta 聚合成最终消息——那是调用方（第 4 章 agent loop）的事。
	 */
	async *chatStream(req: ChatRequest): AsyncIterable<ChatStreamDelta> {
		const res = await this.fetchImpl(`${this.base_url}/chat/completions`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${this.api_key}`,
				accept: "text/event-stream",
			},
			body: JSON.stringify({
				model: req.model,
				messages: req.messages,
				tools: req.tools,
				temperature: req.temperature,
				max_tokens: req.max_tokens,
				stream: true,
			}),
		});

		if (!res.ok) {
			const body = await res.text();
			throw new ArkError(`Ark ${res.status}: ${body}`, res.status);
		}
		if (!res.body) {
			throw new ArkError("Ark streaming response has no body", 0);
		}

		for await (const frame of parseSse(res.body)) {
			if (frame.data === "[DONE]") return;
			let chunk: ChatStreamChunk;
			try {
				chunk = JSON.parse(frame.data) as ChatStreamChunk;
			} catch {
				// 忽略解析失败的 frame（心跳、异常空数据）
				continue;
			}
			const delta = chunk.choices?.[0]?.delta;
			if (delta) yield delta;
		}
	}
}

export class ArkError extends Error {
	constructor(
		message: string,
		public readonly status: number,
	) {
		super(message);
		this.name = "ArkError";
	}
}

// --------------- 原始协议形状（只在解码时用） ---------------

interface ArkChatRaw {
	model: string;
	choices: Array<{
		message: {
			role: "assistant";
			content: string | null;
			tool_calls?: ChatResponse["tool_calls"];
		};
		finish_reason: string;
	}>;
	usage?: ChatResponse["usage"];
}
