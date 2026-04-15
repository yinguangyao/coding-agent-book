import { describe, expect, test } from "bun:test";
import { estimateHistoryTokens, estimateMessageTokens, estimateTokens } from "../../src/session/tokens";

describe("estimateTokens", () => {
	test("empty / null returns 0", () => {
		expect(estimateTokens("")).toBe(0);
		expect(estimateTokens(null)).toBe(0);
		expect(estimateTokens(undefined)).toBe(0);
	});

	test("ASCII uses /3 ratio", () => {
		// 30 char ascii → 10 tokens
		expect(estimateTokens("a".repeat(30))).toBe(10);
	});

	test("CJK uses /1.5 ratio (denser)", () => {
		// 15 CJK 字 → 10 tokens
		expect(estimateTokens("字".repeat(15))).toBe(10);
	});

	test("mixed text sums both buckets", () => {
		// 15 CJK + 30 ascii → 10 + 10 = 20
		expect(estimateTokens("字".repeat(15) + "a".repeat(30))).toBe(20);
	});
});

describe("estimateMessageTokens", () => {
	test("includes tool_calls name + arguments", () => {
		const m = {
			content: "a".repeat(30),
			tool_calls: [{ function: { name: "bash", arguments: '{"command":"ls"}' } }],
		};
		// 10 (content) + 1 (name "bash" ~ 4 char / 3) + ~6 (arguments ~16 char / 3) + 4 税 + 3 msg 税
		const n = estimateMessageTokens(m);
		expect(n).toBeGreaterThan(15);
		expect(n).toBeLessThan(40);
	});

	test("null content is fine", () => {
		const n = estimateMessageTokens({ content: null });
		expect(n).toBe(3);
	});
});

describe("estimateHistoryTokens", () => {
	test("sums messages", () => {
		const m1 = { content: "a".repeat(30) };
		const m2 = { content: "a".repeat(30) };
		expect(estimateHistoryTokens([m1, m2])).toBe(
			estimateMessageTokens(m1) + estimateMessageTokens(m2),
		);
	});
});
