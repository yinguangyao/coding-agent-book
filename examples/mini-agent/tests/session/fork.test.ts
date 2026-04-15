import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { forkSession, resolveLineage } from "../../src/session/fork";
import { replay } from "../../src/session/replay";
import { SessionStore } from "../../src/session/store";

function mkDir(): string {
	return mkdtempSync(join(tmpdir(), "fork-"));
}

describe("forkSession", () => {
	test("writes kind:fork as first entry of child", () => {
		const dir = mkDir();
		const parent = new SessionStore("p1", dir);
		parent.append({ kind: "message", ts: 1, msg: { id: "m1", role: "user", content: "q", ts: 1 } });
		parent.append({ kind: "message", ts: 2, msg: { id: "m2", role: "assistant", content: "a", ts: 2 } });

		const { session_id } = forkSession({
			parent_session_id: "p1",
			fork_at_message_id: "m1",
			dir,
			now: new Date(2026, 0, 1),
		});
		const child = new SessionStore(session_id, dir);
		const entries = child.readAll();
		expect(entries[0]!.kind).toBe("fork");
		if (entries[0]!.kind === "fork") {
			expect(entries[0]!.parent_session_id).toBe("p1");
			expect(entries[0]!.fork_at_message_id).toBe("m1");
		}
	});

	test("rejects fork_at not in parent", () => {
		const dir = mkDir();
		const parent = new SessionStore("p2", dir);
		parent.append({ kind: "message", ts: 1, msg: { id: "m1", role: "user", content: "q", ts: 1 } });
		expect(() =>
			forkSession({ parent_session_id: "p2", fork_at_message_id: "does-not-exist", dir }),
		).toThrow();
	});
});

describe("resolveLineage + replay", () => {
	test("child replay includes parent up to fork point", () => {
		const dir = mkDir();
		const parent = new SessionStore("p3", dir);
		parent.append({ kind: "message", ts: 1, msg: { id: "m1", role: "user", content: "q1", ts: 1 } });
		parent.append({ kind: "message", ts: 2, msg: { id: "m2", role: "assistant", content: "a1", ts: 2 } });
		parent.append({ kind: "message", ts: 3, msg: { id: "m3", role: "user", content: "q2-after-fork", ts: 3 } });

		const { session_id } = forkSession({ parent_session_id: "p3", fork_at_message_id: "m2", dir });
		const child = new SessionStore(session_id, dir);
		child.append({ kind: "message", ts: 4, msg: { id: "c1", role: "user", content: "child q", ts: 4 } });

		const lineage = resolveLineage(session_id, dir);
		const result = replay(lineage);
		// 父 session 截到 m2；父的 m3 不应该出现；子的 c1 出现
		expect(result.messages.map((m) => m.id)).toEqual(["m1", "m2", "c1"]);
	});
});
