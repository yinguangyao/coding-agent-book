/**
 * SSE 解析工具 —— Server-Sent Events 是 OpenAI 兼容流式端点的传输格式。
 *
 * 协议要点（简化版 SSE）：
 *   - 按行传输，UTF-8
 *   - 空行表示一个 event 边界
 *   - `data: xxx` 行携带数据；多行 data 会被协议拼接（我们这里不需要）
 *   - OpenAI 约定：流末尾会发一行 `data: [DONE]`
 *
 * 我们不做完整 SSE 规范的实现（`event:` / `id:` / `retry:` 都不用到），
 * 只把"收到一个 ReadableStream<Uint8Array> → 吐一串 已解析 JSON 对象"做出来。
 */

export interface SseFrame {
	data: string;
}

/**
 * 把 `ReadableStream<Uint8Array>` 变成异步产出 SseFrame 的迭代器。
 * 负责：按行切分 + 跨 chunk 粘合 + 过滤空行 + 去掉 `data:` 前缀。
 */
export async function* parseSse(stream: ReadableStream<Uint8Array>): AsyncIterable<SseFrame> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = "";

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });

			let nl: number;
			while ((nl = buffer.indexOf("\n")) !== -1) {
				const line = buffer.slice(0, nl).replace(/\r$/, "");
				buffer = buffer.slice(nl + 1);
				if (!line) continue; // 空行（event 边界），此协议下可忽略
				if (line.startsWith(":")) continue; // 注释/心跳
				if (line.startsWith("data:")) {
					yield { data: line.slice(5).trim() };
				}
			}
		}
		// 处理流末尾可能没有换行符的最后一行
		const tail = buffer.replace(/\r$/, "");
		if (tail.startsWith("data:")) {
			yield { data: tail.slice(5).trim() };
		}
	} finally {
		reader.releaseLock();
	}
}

/**
 * 流式 chat delta 的形状（OpenAI 兼容）。字段都可选，因为它们是"增量"。
 */
export interface ChatStreamDelta {
	role?: "assistant";
	content?: string;
	tool_calls?: Array<{
		index: number;
		id?: string;
		type?: "function";
		function?: { name?: string; arguments?: string };
	}>;
}

export interface ChatStreamChunk {
	model?: string;
	choices: Array<{
		delta: ChatStreamDelta;
		finish_reason: string | null;
	}>;
}
