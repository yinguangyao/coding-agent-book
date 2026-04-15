/**
 * Agent loop 单元测试 —— 用 FakeLlmClient 脚本化模型响应。
 */

import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { agentLoop } from "../../src/agent/loop";
import type { ChatStreamDelta } from "../../src/provider/stream";
import type { AgentEvent } from "../../src/agent/events";
import { ToolRegistry } from "../../src/tools/registry";
import type { AgentMessage, ToolContext } from "../../src/types";

interface Turn {
	content?: string;
	tool_calls?: Array<{ id: string; name: string; arguments: string }>;
}

function scriptedClient(turns: Turn[]): {
	chat: (req: unknown) => Promise<never>;
	chatStream: (req: unknown) => AsyncIterable<ChatStreamDelta>;
	calls: unknown[];
} {
	let i = 0;
	const calls: unknown[] = [];
	return {
		chat: async () => {
			throw new Error("chat() unused in tests");
		},
		async *chatStream(req: unknown) {
			calls.push(req);
			const turn = turns[i++];
			if (!turn) throw new Error("script exhausted");
			if (turn.content) yield { content: turn.content };
			if (turn.tool_calls) {
				yield {
					tool_calls: turn.tool_calls.map((t, idx) => ({
						index: idx,
						id: t.id,
						type: "function" as const,
						function: { name: t.name, arguments: t.arguments },
					})),
				};
			}
		},
		calls,
	};
}

function makeRegistry(): ToolRegistry {
	const reg = new ToolRegistry();
	reg.register({
		name: "echo",
		description: "echo back",
		parameters: z.object({ text: z.string() }),
		needs_permission: false,
		execute: async (args) => ({ ok: true, content: `echoed: ${args.text}` }),
	});
	return reg;
}

function makeCtx(): ToolContext {
	return {
		cwd: "/tmp",
		session_id: "test",
		abort_signal: new AbortController().signal,
		logger: { info: () => {}, warn: () => {}, error: () => {} },
		on_progress: () => {},
	};
}

async function collect(iter: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
	const out: AgentEvent[] = [];
	for await (const e of iter) out.push(e);
	return out;
}

describe("agentLoop", () => {
	test("single-turn text response ends on stop", async () => {
		const client = scriptedClient([{ content: "你好" }]);
		const history: AgentMessage[] = [];
		const events = await collect(
			agentLoop({
				client,
				model: "m",
				tools: makeRegistry(),
				history,
				user_input: "hi",
				tool_ctx_factory: () => makeCtx(),
			}),
		);
		const kinds = events.map((e) => e.kind);
		expect(kinds).toEqual(["turn_start", "message_delta", "message_complete", "turn_end"]);
		expect(history.map((m) => m.role)).toEqual(["user", "assistant"]);
	});

	test("tool call then final message", async () => {
		const client = scriptedClient([
			{
				tool_calls: [{ id: "c1", name: "echo", arguments: '{"text":"hi"}' }],
			},
			{ content: "done" },
		]);
		const history: AgentMessage[] = [];
		const events = await collect(
			agentLoop({
				client,
				model: "m",
				tools: makeRegistry(),
				history,
				user_input: "please echo",
				tool_ctx_factory: () => makeCtx(),
			}),
		);

		const kinds = events.map((e) => e.kind);
		expect(kinds).toContain("tool_call_start");
		expect(kinds).toContain("tool_result");
		expect(kinds[kinds.length - 1]).toBe("turn_end");

		expect(history.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
		const toolMsg = history[2]!;
		expect(toolMsg.tool_call_id).toBe("c1");
		expect(toolMsg.content).toBe("echoed: hi");
	});

	test("unknown tool → ok:false result, loop continues", async () => {
		const client = scriptedClient([
			{ tool_calls: [{ id: "x", name: "does_not_exist", arguments: "{}" }] },
			{ content: "let me try something else" },
		]);
		const history: AgentMessage[] = [];
		const events = await collect(
			agentLoop({
				client,
				model: "m",
				tools: makeRegistry(),
				history,
				user_input: "?",
				tool_ctx_factory: () => makeCtx(),
			}),
		);

		const result = events.find((e) => e.kind === "tool_result");
		expect(result).toBeDefined();
		if (result?.kind === "tool_result") {
			expect(result.result.ok).toBe(false);
			expect(result.result.content).toContain("未注册的工具");
		}
		expect(events.at(-1)?.kind).toBe("turn_end");
	});

	test("invalid JSON arguments → tool returns ok:false", async () => {
		const client = scriptedClient([
			{ tool_calls: [{ id: "y", name: "echo", arguments: "not json" }] },
			{ content: "recovered" },
		]);
		const history: AgentMessage[] = [];
		const events = await collect(
			agentLoop({
				client,
				model: "m",
				tools: makeRegistry(),
				history,
				user_input: "x",
				tool_ctx_factory: () => makeCtx(),
			}),
		);
		const result = events.find((e) => e.kind === "tool_result");
		if (result?.kind === "tool_result") {
			expect(result.result.ok).toBe(false);
		}
	});
});
