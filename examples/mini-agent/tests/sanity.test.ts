import { describe, expect, test } from "bun:test";

describe("sanity", () => {
	test("math still works", () => {
		expect(1 + 1).toBe(2);
	});

	test("bun runtime is available", () => {
		expect(typeof Bun).toBe("object");
		expect(typeof Bun.version).toBe("string");
	});
});
