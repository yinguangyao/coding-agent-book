import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { collectFileHints, compact, shouldCompact } from "../../src/session/compact";
import { SessionStore } from "../../src/session/store";
import type { ChatRequest, ChatResponse, LlmClient } from "../../src/provider/types";
import type { AgentMessage } from "../../src/types";
import { replay } from "../../src/session/replay";

function fakeLlm(summary_text: string): LlmClient & { calls: ChatRequest[] } {
	const calls: ChatRequest[] = [];
	return {
		calls,
		async chat(req: ChatRequest): Promise<ChatResponse> {
			calls.push(req);
			return { model: req.model, content: summary_text, finish_reason: "stop" };
		},
	};
}

function m(id: string, role: AgentMessage["role"], content: string, name?: string): AgentMessage {
	return { id, role, content, ts: 0, ...(name ? { name } : {}) };
}

describe("shouldCompact", () => {
	test("returns false when below threshold", () => {
		const hist = [m("m1", "user", "a".repeat(30))];
		expect(shouldCompact(hist, { context_window: 10_000 })).toBe(false);
	});

	test("returns true when above threshold", () => {
		// threshold 0.7 × 100 = 70 tokens needed. 30 msgs × ~13 tok each = ~390
		const hist = Array.from({ length: 30 }, (_, i) => m(`m${i}`, "user", "a".repeat(30)));
		expect(shouldCompact(hist, { context_window: 100 })).toBe(true);
	});

	test("force bypasses threshold", () => {
		expect(shouldCompact([], { context_window: 1_000_000, force: true })).toBe(true);
	});
});

describe("collectFileHints", () => {
	test("extracts read vs edited via tool name + content path", () => {
		const hist: AgentMessage[] = [
			m("t1", "tool", "/abs/a.ts\n---\n...content...", "read"),
			m("t2", "tool", "wrote /abs/b.ts", "write"),
			m("t3", "tool", "edited /abs/c.ts", "edit"),
			m("t4", "tool", "grep hit at /abs/d.ts:12", "grep"),
		];
		const h = collectFileHints(hist);
		expect(h.read_files).toContain("/abs/a.ts");
		expect(h.read_files).toContain("/abs/d.ts");
		expect(h.edited_files).toContain("/abs/b.ts");
		expect(h.edited_files).toContain("/abs/c.ts");
	});
});

describe("compact", () => {
	test("keeps tail, summarizes head, appends compaction entry", async () => {
		const dir = mkdtempSync(join(tmpdir(), "compact-"));
		const store = new SessionStore("s1", dir);
		const history: AgentMessage[] = [
			m("m1", "user", "目标：给 bash 加重试"),
			m("m2", "assistant", "好"),
			m("m3", "tool", "/work/bash.ts\n...", "read"),
			m("m4", "assistant", "完成"),
			m("m5", "user", "继续下一步"),
			m("m6", "assistant", "ok"),
		];
		const client = fakeLlm("summary text");
		const r = await compact(history, client, "m", { context_window: 1000, keep_tail: 2, store });
		// tail=2 → m5, m6；summary replaces m1..m4 with one system msg
		expect(r.new_history.length).toBe(3);
		expect(r.new_history[0]!.role).toBe("system");
		expect(r.new_history[0]!.content).toContain("summary text");
		expect(r.new_history[0]!.content).toContain("/work/bash.ts");
		expect(r.new_history[1]!.id).toBe("m5");
		expect(r.new_history[2]!.id).toBe("m6");
		// entry 写进 store
		const entries = store.readAll();
		const compaction = entries.find((e) => e.kind === "compaction");
		expect(compaction).toBeDefined();
		if (compaction && compaction.kind === "compaction") {
			expect(compaction.dropped_range).toEqual(["m1", "m4"]);
		}
	});

	test("replay after compact reproduces the compacted history shape", async () => {
		const dir = mkdtempSync(join(tmpdir(), "compact-"));
		const store = new SessionStore("s2", dir);
		const history: AgentMessage[] = [
			m("m1", "user", "q1"),
			m("m2", "assistant", "a1"),
			m("m3", "user", "q2"),
			m("m4", "assistant", "a2"),
		];
		// 写原始消息
		for (const msg of history) store.append({ kind: "message", ts: 0, msg });
		const client = fakeLlm("sum");
		await compact(history, client, "m", { context_window: 1000, keep_tail: 1, store });
		// 再写尾消息（模拟 compact 后继续对话）
		store.append({ kind: "message", ts: 1, msg: m("m5", "user", "q3") });

		const replayed = replay(store.readAll());
		// m1..m3 压成一条 system；m4 保留；m5 追加
		expect(replayed.messages.map((x) => x.id)).toEqual(["m1_compact", "m4", "m5"]);
		expect(replayed.messages[0]!.role).toBe("system");
	});

	test("throws when nothing to compact", async () => {
		const client = fakeLlm("sum");
		await expect(
			compact([m("m1", "user", "x")], client, "m", { context_window: 1000, keep_tail: 8 }),
		).rejects.toThrow();
	});
});
