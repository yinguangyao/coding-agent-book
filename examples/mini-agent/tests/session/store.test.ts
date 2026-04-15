import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { newSessionId, parseSessionText, SessionStore } from "../../src/session/store";

function mkDir(): string {
	return mkdtempSync(join(tmpdir(), "sess-"));
}

describe("SessionStore", () => {
	test("append writes one JSON object per line", () => {
		const dir = mkDir();
		const store = new SessionStore("s1", dir);
		store.append({ kind: "message", ts: 1, msg: { id: "m1", role: "user", content: "hi\nthere", ts: 1 } });
		store.append({ kind: "custom", ts: 2, name: "x", data: { a: 1 } });
		const raw = readFileSync(store.filePath, "utf-8");
		const lines = raw.split("\n").filter(Boolean);
		expect(lines.length).toBe(2);
		// content 里的 \n 应被转义，不会破行
		expect(lines[0]).toContain("hi\\nthere");
	});

	test("readAll drops trailing incomplete line (crash recovery)", () => {
		const dir = mkDir();
		const store = new SessionStore("s2", dir);
		store.append({ kind: "message", ts: 1, msg: { id: "m1", role: "user", content: "x", ts: 1 } });
		// 模拟崩溃：手写一段不完整 JSON
		appendFileSync(store.filePath, `{"kind":"message","ts":2,"msg":{"id":"m2"`);
		const entries = store.readAll();
		expect(entries.length).toBe(1);
	});

	test("unknown kind passes through on parse (forward-compat)", () => {
		const dir = mkDir();
		const file = join(dir, "s3.jsonl");
		writeFileSync(file, `{"kind":"future_kind","ts":1}\n`);
		const entries = parseSessionText(readFileSync(file, "utf-8"));
		expect(entries.length).toBe(1);
		expect((entries[0] as any).kind).toBe("future_kind");
	});

	test("newSessionId produces sortable timestamp-prefixed id", () => {
		const a = newSessionId(new Date("2026-01-01T00:00:00Z"));
		const b = newSessionId(new Date("2026-01-02T00:00:00Z"));
		expect(a < b).toBe(true);
		expect(a.startsWith("s_")).toBe(true);
	});
});
