import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { edit_tool } from "../../src/tools/edit";
import type { ToolContext } from "../../src/types";

function tmpFile(content: string): { path: string; cwd: string } {
	const dir = mkdtempSync(join(tmpdir(), "edit-test-"));
	const path = join(dir, "f.ts");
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

describe("edit tool", () => {
	test("replaces unique occurrence", async () => {
		const { path, cwd } = tmpFile("const x = 1;\nconst y = 2;\n");
		const r = await edit_tool.execute(
			{ path: "f.ts", old_string: "x = 1", new_string: "x = 42" },
			ctx(cwd),
		);
		expect(r.ok).toBe(true);
		expect(readFileSync(path, "utf-8")).toBe("const x = 42;\nconst y = 2;\n");
	});

	test("fails when old_string not found", async () => {
		const { cwd } = tmpFile("a = 1");
		const r = await edit_tool.execute(
			{ path: "f.ts", old_string: "not here", new_string: "x" },
			ctx(cwd),
		);
		expect(r.ok).toBe(false);
		expect(r.content).toContain("未找到");
	});

	test("fails when old_string is ambiguous", async () => {
		const { cwd } = tmpFile("x\nx\nx\n");
		const r = await edit_tool.execute(
			{ path: "f.ts", old_string: "x", new_string: "y" },
			ctx(cwd),
		);
		expect(r.ok).toBe(false);
		expect(r.content).toContain("3 次");
	});

	test("fails on nonexistent file", async () => {
		const { cwd } = tmpFile("x");
		const r = await edit_tool.execute(
			{ path: "nope.ts", old_string: "x", new_string: "y" },
			ctx(cwd),
		);
		expect(r.ok).toBe(false);
		expect(r.content).toContain("不存在");
	});

	test("fails when old == new", async () => {
		const { cwd } = tmpFile("x");
		const r = await edit_tool.execute(
			{ path: "f.ts", old_string: "x", new_string: "x" },
			ctx(cwd),
		);
		expect(r.ok).toBe(false);
	});
});
