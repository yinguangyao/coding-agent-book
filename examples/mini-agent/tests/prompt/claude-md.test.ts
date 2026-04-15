import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { loadClaudeMd } from "../../src/prompt/claude-md";

describe("loadClaudeMd", () => {
	test("finds CLAUDE.md in starting dir", () => {
		const dir = mkdtempSync(join(tmpdir(), "cmd-"));
		writeFileSync(join(dir, "CLAUDE.md"), "hello");
		const r = loadClaudeMd(dir);
		expect(r?.content).toBe("hello");
		expect(r?.file_path).toBe(join(dir, "CLAUDE.md"));
	});

	test("walks upward when not in cwd", () => {
		const root = mkdtempSync(join(tmpdir(), "cmd-"));
		writeFileSync(join(root, "CLAUDE.md"), "outer");
		const sub = join(root, "a", "b");
		require("fs").mkdirSync(sub, { recursive: true });
		const r = loadClaudeMd(sub);
		expect(r?.content).toBe("outer");
	});

	test("returns null when no CLAUDE.md anywhere upward (respects stop_at)", () => {
		const root = mkdtempSync(join(tmpdir(), "cmd-"));
		const sub = join(root, "x");
		require("fs").mkdirSync(sub);
		const r = loadClaudeMd(sub, { stop_at: root });
		expect(r).toBeNull();
	});
});
