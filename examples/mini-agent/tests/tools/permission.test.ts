import { describe, expect, test } from "bun:test";
import {
	InMemoryPermissionState,
	StaticPermissionChecker,
	StdinPermissionChecker,
} from "../../src/tools/permission";

describe("StaticPermissionChecker", () => {
	test("returns the configured decision", async () => {
		const c = new StaticPermissionChecker("allow_once");
		expect(await c.check("anything", {})).toBe("allow_once");
	});
});

describe("StdinPermissionChecker", () => {
	test("auto_allow short-circuits to allow_once", async () => {
		const state = new InMemoryPermissionState();
		const c = new StdinPermissionChecker(
			state,
			new Set(["read"]),
			new Set(),
			async () => "n",
		);
		expect(await c.check("read", {})).toBe("allow_once");
	});

	test("auto_deny short-circuits to deny", async () => {
		const state = new InMemoryPermissionState();
		const c = new StdinPermissionChecker(
			state,
			new Set(),
			new Set(["bash"]),
			async () => "y",
		);
		expect(await c.check("bash", {})).toBe("deny");
	});

	test("'a' grants always-allow within session", async () => {
		const state = new InMemoryPermissionState();
		let prompt_count = 0;
		const c = new StdinPermissionChecker(
			state,
			new Set(),
			new Set(),
			async () => {
				prompt_count++;
				return "a";
			},
		);
		expect(await c.check("write", {})).toBe("allow_always");
		expect(await c.check("write", {})).toBe("allow_once"); // 不再 prompt
		expect(prompt_count).toBe(1);
	});

	test("non-y/a answer denies", async () => {
		const c = new StdinPermissionChecker(
			new InMemoryPermissionState(),
			new Set(),
			new Set(),
			async () => "no thanks",
		);
		expect(await c.check("write", {})).toBe("deny");
	});

	test("timeout denies", async () => {
		const c = new StdinPermissionChecker(
			new InMemoryPermissionState(),
			new Set(),
			new Set(),
			() => new Promise(() => {}), // 永不 resolve
			50, // 50ms timeout for test
		);
		expect(await c.check("write", {})).toBe("deny");
	});
});
