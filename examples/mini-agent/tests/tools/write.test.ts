import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { write_tool } from "../../src/tools/write";
import type { ToolContext } from "../../src/types";

function tmpDir(): string {
	return mkdtempSync(join(tmpdir(), "write-test-"));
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

describe("write tool", () => {
	test("creates new file", async () => {
		const cwd = tmpDir();
		const r = await write_tool.execute({ path: "a.txt", content: "hello" }, ctx(cwd));
		expect(r.ok).toBe(true);
		expect(readFileSync(join(cwd, "a.txt"), "utf-8")).toBe("hello");
	});

	test("overwrites existing file", async () => {
		const cwd = tmpDir();
		await write_tool.execute({ path: "a.txt", content: "v1" }, ctx(cwd));
		await write_tool.execute({ path: "a.txt", content: "v2" }, ctx(cwd));
		expect(readFileSync(join(cwd, "a.txt"), "utf-8")).toBe("v2");
	});

	test("creates parent directories", async () => {
		const cwd = tmpDir();
		await write_tool.execute({ path: "a/b/c.txt", content: "x" }, ctx(cwd));
		expect(existsSync(join(cwd, "a/b/c.txt"))).toBe(true);
	});

	test("metadata includes byte count", async () => {
		const cwd = tmpDir();
		const r = await write_tool.execute({ path: "a.txt", content: "你好" }, ctx(cwd));
		expect(r.metadata?.bytes).toBe(6); // "你好" 的 UTF-8 字节数
	});
});
