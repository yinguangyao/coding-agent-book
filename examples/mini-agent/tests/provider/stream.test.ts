/**
 * SSE 解析 + ArkClient.chatStream 单元测试。
 *
 * 测试覆盖：
 *  - parseSse：跨 chunk 粘合、空行、注释行、`data:` 前缀、尾部无换行
 *  - chatStream：DONE 结束、多段 content delta、非 JSON frame 容错
 */

import { describe, expect, test } from "bun:test";
import { ArkClient } from "../../src/provider/ark-client";
import { parseSse } from "../../src/provider/stream";

function stringStream(chunks: string[]): ReadableStream<Uint8Array> {
	const enc = new TextEncoder();
	let i = 0;
	return new ReadableStream({
		pull(controller) {
			if (i >= chunks.length) return controller.close();
			controller.enqueue(enc.encode(chunks[i++]));
		},
	});
}

async function collect<T>(iter: AsyncIterable<T>): Promise<T[]> {
	const out: T[] = [];
	for await (const v of iter) out.push(v);
	return out;
}

describe("parseSse", () => {
	test("splits by newline and strips data: prefix", async () => {
		const stream = stringStream(["data: a\n\ndata: b\n\n"]);
		const frames = await collect(parseSse(stream));
		expect(frames.map((f) => f.data)).toEqual(["a", "b"]);
	});

	test("handles chunks that split inside a line", async () => {
		const stream = stringStream(["data: hel", "lo\n\ndata: wor", "ld\n\n"]);
		const frames = await collect(parseSse(stream));
		expect(frames.map((f) => f.data)).toEqual(["hello", "world"]);
	});

	test("ignores comment lines starting with colon", async () => {
		const stream = stringStream([": heartbeat\ndata: payload\n\n"]);
		const frames = await collect(parseSse(stream));
		expect(frames.map((f) => f.data)).toEqual(["payload"]);
	});

	test("handles CRLF line endings", async () => {
		const stream = stringStream(["data: x\r\n\r\ndata: y\r\n\r\n"]);
		const frames = await collect(parseSse(stream));
		expect(frames.map((f) => f.data)).toEqual(["x", "y"]);
	});

	test("emits trailing line without final newline", async () => {
		const stream = stringStream(["data: last"]);
		const frames = await collect(parseSse(stream));
		expect(frames.map((f) => f.data)).toEqual(["last"]);
	});
});

function fakeStreamingFetch(body: string, status = 200): typeof fetch {
	return (async () => new Response(stringStream([body]), { status })) as unknown as typeof fetch;
}

describe("ArkClient.chatStream", () => {
	test("yields content deltas in order and stops on [DONE]", async () => {
		const body = [
			`data: ${JSON.stringify({ choices: [{ delta: { role: "assistant" }, finish_reason: null }] })}\n\n`,
			`data: ${JSON.stringify({ choices: [{ delta: { content: "你好" }, finish_reason: null }] })}\n\n`,
			`data: ${JSON.stringify({ choices: [{ delta: { content: "！" }, finish_reason: null }] })}\n\n`,
			`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
			"data: [DONE]\n\n",
		].join("");

		const client = new ArkClient({ api_key: "k", fetch: fakeStreamingFetch(body) });
		const deltas = await collect(
			client.chatStream({ model: "m", messages: [{ role: "user", content: "hi" }] }),
		);

		const text = deltas.map((d) => d.content ?? "").join("");
		expect(text).toBe("你好！");
	});

	test("tolerates non-JSON frames mid-stream", async () => {
		const body = [
			`data: ${JSON.stringify({ choices: [{ delta: { content: "a" }, finish_reason: null }] })}\n\n`,
			"data: {not json\n\n",
			`data: ${JSON.stringify({ choices: [{ delta: { content: "b" }, finish_reason: null }] })}\n\n`,
			"data: [DONE]\n\n",
		].join("");

		const client = new ArkClient({ api_key: "k", fetch: fakeStreamingFetch(body) });
		const deltas = await collect(
			client.chatStream({ model: "m", messages: [{ role: "user", content: "hi" }] }),
		);
		const text = deltas.map((d) => d.content ?? "").join("");
		expect(text).toBe("ab");
	});

	test("sends stream: true and accept: text/event-stream", async () => {
		let captured: RequestInit | undefined;
		const capturingFetch = (async (_u: string, init: RequestInit) => {
			captured = init;
			return new Response(stringStream(["data: [DONE]\n\n"]), { status: 200 });
		}) as unknown as typeof fetch;
		const client = new ArkClient({ api_key: "k", fetch: capturingFetch });
		await collect(
			client.chatStream({ model: "m", messages: [{ role: "user", content: "x" }] }),
		);
		const headers = captured?.headers as Record<string, string>;
		expect(headers.accept).toBe("text/event-stream");
		const body = JSON.parse(captured?.body as string) as { stream: boolean };
		expect(body.stream).toBe(true);
	});
});
