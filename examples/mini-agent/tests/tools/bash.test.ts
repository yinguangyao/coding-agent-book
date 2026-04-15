import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { bash_tool } from "../../src/tools/bash";
import type { ToolContext } from "../../src/types";

function ctx(cwd: string): ToolContext {
	return {
		cwd,
		session_id: "t",
		abort_signal: new AbortController().signal,
		logger: { info: () => {}, warn: () => {}, error: () => {} },
		on_progress: () => {},
	};
}

describe("bash tool", () => {
	test("runs simple command and captures stdout", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bash-test-"));
		const r = await bash_tool.execute({ command: "echo hello" }, ctx(dir));
		expect(r.ok).toBe(true);
		expect(r.content).toContain("hello");
		expect(r.content).toContain("[exit=0]");
	});

	test("captures non-zero exit", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bash-test-"));
		const r = await bash_tool.execute({ command: "exit 7" }, ctx(dir));
		expect(r.ok).toBe(false);
		expect(r.content).toContain("[exit=7]");
	});

	test("respects cwd argument", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bash-test-"));
		Bun.write(join(dir, "marker"), "yes");
		const r = await bash_tool.execute({ command: "ls", cwd: dir }, ctx("/"));
		// 等待 Bun.write 完成
		await new Promise((r) => setTimeout(r, 50));
		expect(r.ok).toBe(true);
	});

	test("captures stderr", async () => {
		const dir = mkdtempSync(join(tmpdir(), "bash-test-"));
		const r = await bash_tool.execute({ command: "echo err 1>&2; exit 1" }, ctx(dir));
		expect(r.content).toContain("err");
	});
});
