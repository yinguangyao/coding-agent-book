import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { loadHooks } from "../../src/agent/hook-loader";
import { HookRunner, makeHookSessionApi, type Hook } from "../../src/agent/hooks";
import type { ToolResult } from "../../src/types";

const BASE_BEFORE = { tool_name: "bash", args: { command: "ls" }, session_id: "s", call_id: "c1" };
const BASE_AFTER = {
	...BASE_BEFORE,
	result: { ok: true, content: "out" } as ToolResult,
};

function nullSession() {
	return makeHookSessionApi("s", () => {});
}

describe("HookRunner.runBefore", () => {
	test("no-op when no hooks", async () => {
		const r = await new HookRunner([]).runBefore(BASE_BEFORE, nullSession());
		expect(r).toEqual({ args: BASE_BEFORE.args });
	});

	test("reject short-circuits subsequent hooks", async () => {
		const seen: string[] = [];
		const h1: Hook = {
			name: "h1",
			before_tool_call: () => {
				seen.push("h1");
				return { reject: "no bash" };
			},
		};
		const h2: Hook = {
			name: "h2",
			before_tool_call: () => {
				seen.push("h2");
			},
		};
		const r = await new HookRunner([h1, h2]).runBefore(BASE_BEFORE, nullSession());
		expect(r).toEqual({ reject: "no bash" });
		expect(seen).toEqual(["h1"]);
	});

	test("args rewrite accumulates through hooks", async () => {
		const h1: Hook = {
			name: "h1",
			before_tool_call: ({ args }) => ({ args: { ...(args as object), x: 1 } }),
		};
		const h2: Hook = {
			name: "h2",
			before_tool_call: ({ args }) => ({ args: { ...(args as object), y: 2 } }),
		};
		const r = await new HookRunner([h1, h2]).runBefore(BASE_BEFORE, nullSession());
		expect(r).toEqual({ args: { command: "ls", x: 1, y: 2 } });
	});

	test("undefined return is passthrough", async () => {
		const h: Hook = { name: "noop", before_tool_call: () => undefined };
		const r = await new HookRunner([h]).runBefore(BASE_BEFORE, nullSession());
		expect(r).toEqual({ args: BASE_BEFORE.args });
	});
});

describe("HookRunner.runAfter", () => {
	test("result replacement chains", async () => {
		const h1: Hook = {
			name: "h1",
			after_tool_call: ({ result }) => ({
				result: { ...result, content: result.content + " [h1]" },
			}),
		};
		const h2: Hook = {
			name: "h2",
			after_tool_call: ({ result }) => ({
				result: { ...result, content: result.content + " [h2]" },
			}),
		};
		const r = await new HookRunner([h1, h2]).runAfter(BASE_AFTER, nullSession());
		expect(r.result.content).toBe("out [h1] [h2]");
	});

	test("no after hooks → passthrough", async () => {
		const r = await new HookRunner([]).runAfter(BASE_AFTER, nullSession());
		expect(r.result).toBe(BASE_AFTER.result);
	});
});

describe("makeHookSessionApi", () => {
	test("emit_custom appends kind:custom entry", () => {
		const captured: any[] = [];
		const api = makeHookSessionApi("s1", (e) => captured.push(e));
		api.emit_custom("audit", { ok: true });
		expect(captured.length).toBe(1);
		expect(captured[0].kind).toBe("custom");
		expect(captured[0].name).toBe("audit");
		expect(captured[0].data).toEqual({ ok: true });
	});
});

describe("loadHooks", () => {
	test("missing dir returns []", async () => {
		const hooks = await loadHooks({ dir: join(tmpdir(), "no-such-dir-xxx"), warn: () => {} });
		expect(hooks).toEqual([]);
	});

	test("loads valid hook and skips malformed", async () => {
		const dir = mkdtempSync(join(tmpdir(), "hooks-"));
		writeFileSync(
			join(dir, "valid.mjs"),
			`export default { name: "v", before_tool_call: () => ({ args: { x: 1 } }) };`,
		);
		writeFileSync(join(dir, "malformed.mjs"), `export default { foo: "bar" };`);
		writeFileSync(join(dir, "ignore.txt"), `not a module`);

		const warns: string[] = [];
		const hooks = await loadHooks({ dir, warn: (m) => warns.push(m) });
		expect(hooks.map((h) => h.name)).toEqual(["v"]);
		expect(warns.some((w) => w.includes("malformed"))).toBe(true);
	});
});
