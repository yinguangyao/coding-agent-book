import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { read_tool } from "../../src/tools/read";
import type { ToolContext } from "../../src/types";

function tmpFile(content: string): { path: string; cwd: string } {
	const dir = mkdtempSync(join(tmpdir(), "read-test-"));
	const path = join(dir, "f.txt");
	writeFileSync(path, content, "utf-8");
	return { path, cwd: dir };
}

function ctx(cwd: string): ToolContext {
	return {
		cwd,
		session_id: "t",
		abort_signal: new AbortController().signal,
		logger: { info: () => {}, warn: () => {}, error: () => {} },
		on_progress: () => {},
	};
}

describe("read tool", () => {
	test("reads text file", async () => {
		const { path, cwd } = tmpFile("hello\nworld\n");
		const r = await read_tool.execute({ path: "f.txt" }, ctx(cwd));
		expect(r.ok).toBe(true);
		expect(r.content).toContain("hello");
		expect(r.content).toContain("world");
		expect(r.metadata?.file_read).toBe(path);
	});

	test("reads line range", async () => {
		const { cwd } = tmpFile("a\nb\nc\nd\ne\n");
		const r = await read_tool.execute({ path: "f.txt", start_line: 2, end_line: 4 }, ctx(cwd));
		expect(r.content).toContain("b");
		expect(r.content).toContain("c");
		expect(r.content).toContain("d");
		expect(r.content).not.toContain("\na\n");
		expect(r.content).not.toContain("\ne\n");
	});

	test("reports missing file", async () => {
		const { cwd } = tmpFile("x");
		const r = await read_tool.execute({ path: "nope.txt" }, ctx(cwd));
		expect(r.ok).toBe(false);
		expect(r.content).toContain("不存在");
	});

	test("rejects binary file", async () => {
		const { cwd } = tmpFile("text\x00binary");
		const r = await read_tool.execute({ path: "f.txt" }, ctx(cwd));
		expect(r.ok).toBe(false);
		expect(r.content).toContain("二进制");
	});
});
