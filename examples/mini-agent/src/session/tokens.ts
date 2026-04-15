/**
 * 粗粒度 token 估算 —— 不引 tiktoken 依赖，按字符特征直接估。
 *
 * 公式（research.md §6）：
 *   CJK  字符 / 1.5  （平均每 CJK 字符 ≈ 0.67 token，偏保守上取）
 *   其他 字符 / 3    （英文/代码大致 1 token ≈ 3~4 char）
 *
 * 误差范围：与 tiktoken 对比通常 ±15%。用来**触发压缩**够用——
 * 触发阈值本身就是 0.7，就是为了给误差留空间。
 */

const CJK_REGEX = /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF]/;

export function estimateTokens(text: string | null | undefined): number {
	if (!text) return 0;
	let cjk = 0;
	let other = 0;
	for (const ch of text) {
		if (CJK_REGEX.test(ch)) cjk++;
		else other++;
	}
	return Math.ceil(cjk / 1.5 + other / 3);
}

export interface TokenizableMessage {
	content: string | null;
	tool_calls?: Array<{ function: { name: string; arguments: string } }>;
}

/** 估一条消息的 token（content + tool_calls 里的 name/arguments）*/
export function estimateMessageTokens(m: TokenizableMessage): number {
	let n = estimateTokens(m.content);
	for (const c of m.tool_calls ?? []) {
		n += estimateTokens(c.function.name);
		n += estimateTokens(c.function.arguments);
		n += 4; // 结构税：tool_call 本身的 JSON 包装
	}
	return n + 3; // 每条消息的 role/meta 税
}

export function estimateHistoryTokens(messages: TokenizableMessage[]): number {
	let n = 0;
	for (const m of messages) n += estimateMessageTokens(m);
	return n;
}
