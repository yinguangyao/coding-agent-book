/**
 * ArkClient 单元测试 —— 通过注入 fake fetch，不走网络。
 */

import { describe, expect, test } from "bun:test";
import { ArkClient, ArkError } from "../../src/provider/ark-client";

function fakeFetch(responses: Array<{ status: number; body: unknown }>): typeof fetch {
	let i = 0;
	return (async (_url: string, _init: RequestInit) => {
		const r = responses[i++];
		if (!r) throw new Error("fakeFetch: script exhausted");
		const body = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
		return new Response(body, { status: r.status });
	}) as unknown as typeof fetch;
}

describe("ArkClient.chat", () => {
	test("parses a happy-path response", async () => {
		const client = new ArkClient({
			api_key: "test-key",
			fetch: fakeFetch([
				{
					status: 200,
					body: {
						model: "doubao-seed-1-6-250615",
						choices: [
							{
								message: { role: "assistant", content: "你好！" },
								finish_reason: "stop",
							},
						],
						usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
					},
				},
			]),
		});

		const res = await client.chat({
			model: "doubao-seed-1-6-250615",
			messages: [{ role: "user", content: "hi" }],
		});

		expect(res.content).toBe("你好！");
		expect(res.finish_reason).toBe("stop");
		expect(res.usage?.total_tokens).toBe(15);
	});

	test("throws ArkError on non-2xx", async () => {
		const client = new ArkClient({
			api_key: "bad-key",
			fetch: fakeFetch([{ status: 401, body: "unauthorized" }]),
		});

		expect(
			client.chat({
				model: "doubao-seed-1-6-250615",
				messages: [{ role: "user", content: "hi" }],
			}),
		).rejects.toThrow(ArkError);
	});

	test("throws when choices array is empty", async () => {
		const client = new ArkClient({
			api_key: "test-key",
			fetch: fakeFetch([
				{
					status: 200,
					body: { model: "doubao-seed-1-6-250615", choices: [] },
				},
			]),
		});

		expect(
			client.chat({
				model: "doubao-seed-1-6-250615",
				messages: [{ role: "user", content: "hi" }],
			}),
		).rejects.toThrow("missing choices");
	});

	test("sends Bearer auth header and JSON body", async () => {
		let captured: RequestInit | undefined;
		const capturingFetch = (async (_url: string, init: RequestInit) => {
			captured = init;
			return new Response(
				JSON.stringify({
					model: "m",
					choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
				}),
				{ status: 200 },
			);
		}) as unknown as typeof fetch;

		const client = new ArkClient({ api_key: "secret", fetch: capturingFetch });
		await client.chat({ model: "m", messages: [{ role: "user", content: "x" }] });

		expect(captured?.method).toBe("POST");
		const headers = captured?.headers as Record<string, string>;
		expect(headers.authorization).toBe("Bearer secret");
		expect(headers["content-type"]).toBe("application/json");
		const body = JSON.parse(captured?.body as string) as { model: string; stream: boolean };
		expect(body.model).toBe("m");
		expect(body.stream).toBe(false);
	});
});
