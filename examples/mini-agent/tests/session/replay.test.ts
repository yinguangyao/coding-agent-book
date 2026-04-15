import { describe, expect, test } from "bun:test";
import { replay } from "../../src/session/replay";
import type { SessionEntry } from "../../src/types";

function msg(id: string, role: "user" | "assistant", content: string, ts = 0): SessionEntry {
	return { kind: "message", ts, msg: { id, role, content, ts } };
}

describe("replay", () => {
	test("message entries survive; custom/model_change do not enter history", () => {
		const entries: SessionEntry[] = [
			msg("m1", "user", "hi"),
			{ kind: "model_change", ts: 1, from: "a", to: "b" },
			msg("m2", "assistant", "hello"),
			{ kind: "custom", ts: 2, name: "hook/log", data: {} },
		];
		const r = replay(entries);
		expect(r.messages.map((m) => m.id)).toEqual(["m1", "m2"]);
		expect(r.last_model).toBe("b");
	});

	test("compaction replaces dropped range with summary system message", () => {
		const entries: SessionEntry[] = [
			msg("m1", "user", "q1"),
			msg("m2", "assistant", "a1"),
			msg("m3", "user", "q2"),
			msg("m4", "assistant", "a2"),
			{
				kind: "compaction",
				ts: 100,
				summary: "summary of m1..m3",
				read_files: ["/x.ts"],
				edited_files: [],
				dropped_range: ["m1", "m3"],
			},
			msg("m5", "user", "q3"),
		];
		const r = replay(entries);
		// m1..m3 去掉，替换为一条 system 摘要；m4 保留；m5 保留
		expect(r.messages.map((m) => m.id)).toEqual(["m1_compact", "m4", "m5"]);
		expect(r.messages[0]!.role).toBe("system");
		expect(r.messages[0]!.content).toContain("summary of m1..m3");
		expect(r.messages[0]!.content).toContain("/x.ts");
	});

	test("unknown kind is ignored without throwing", () => {
		const entries = [
			msg("m1", "user", "hi"),
			{ kind: "future_event", ts: 1 } as unknown as SessionEntry,
			msg("m2", "assistant", "hello"),
		];
		const r = replay(entries);
		expect(r.messages.length).toBe(2);
	});

	test("single-message compaction (from === to) replaces exactly one", () => {
		const entries: SessionEntry[] = [
			msg("m1", "user", "q"),
			msg("m2", "assistant", "a"),
			{
				kind: "compaction",
				ts: 100,
				summary: "s",
				read_files: [],
				edited_files: [],
				dropped_range: ["m1", "m1"],
			},
		];
		const r = replay(entries);
		expect(r.messages.map((m) => m.id)).toEqual(["m1_compact", "m2"]);
	});
});
