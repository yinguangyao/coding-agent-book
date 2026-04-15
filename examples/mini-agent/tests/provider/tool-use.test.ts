/**
 * 流式 tool_calls 聚合测试。
 */

import { describe, expect, test } from "bun:test";
import { aggregateStream } from "../../src/provider/aggregate";
import type { ChatStreamDelta } from "../../src/provider/stream";

async function* iter(deltas: ChatStreamDelta[]): AsyncIterable<ChatStreamDelta> {
	for (const d of deltas) yield d;
}

describe("aggregateStream", () => {
	test("reconstructs a single tool_call from streamed argument chunks", async () => {
		const result = await aggregateStream(
			iter([
				{
					tool_calls: [
						{ index: 0, id: "call_1", type: "function", function: { name: "get_weather" } },
					],
				},
				{ tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] },
				{ tool_calls: [{ index: 0, function: { arguments: ' "北京"}' } }] },
			]),
		);
		expect(result.content).toBeNull();
		expect(result.tool_calls).toEqual([
			{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city": "北京"}' } },
		]);
	});

	test("handles multiple parallel tool_calls by index", async () => {
		const result = await aggregateStream(
			iter([
				{
					tool_calls: [
						{ index: 0, id: "a", type: "function", function: { name: "f1" } },
						{ index: 1, id: "b", type: "function", function: { name: "f2" } },
					],
				},
				{
					tool_calls: [
						{ index: 0, function: { arguments: '{"x":1}' } },
						{ index: 1, function: { arguments: '{"y":2}' } },
					],
				},
			]),
		);
		expect(result.tool_calls).toEqual([
			{ id: "a", type: "function", function: { name: "f1", arguments: '{"x":1}' } },
			{ id: "b", type: "function", function: { name: "f2", arguments: '{"y":2}' } },
		]);
	});

	test("aggregates content when no tool_calls present", async () => {
		const chunks: string[] = [];
		const result = await aggregateStream(
			iter([{ content: "你" }, { content: "好" }, { content: "！" }]),
			(c) => chunks.push(c),
		);
		expect(result.content).toBe("你好！");
		expect(result.tool_calls).toBeUndefined();
		expect(chunks).toEqual(["你", "好", "！"]);
	});

	test("empty stream → null content, undefined tool_calls", async () => {
		const result = await aggregateStream(iter([]));
		expect(result.content).toBeNull();
		expect(result.tool_calls).toBeUndefined();
	});
});
