import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { zodToJsonSchema } from "../../src/tools/schema";

describe("zodToJsonSchema", () => {
	test("object with required string", () => {
		const s = zodToJsonSchema(z.object({ city: z.string().describe("城市名") }));
		expect(s.type).toBe("object");
		expect(s.properties?.city?.type).toBe("string");
		expect(s.properties?.city?.description).toBe("城市名");
		expect(s.required).toEqual(["city"]);
		expect(s.additionalProperties).toBe(false);
	});

	test("optional fields are not required", () => {
		const s = zodToJsonSchema(
			z.object({ a: z.string(), b: z.number().optional() }),
		);
		expect(s.required).toEqual(["a"]);
	});

	test("enum becomes string + enum list", () => {
		const s = zodToJsonSchema(z.object({ level: z.enum(["low", "mid", "high"]) }));
		expect(s.properties?.level?.type).toBe("string");
		expect(s.properties?.level?.enum).toEqual(["low", "mid", "high"]);
	});

	test("array of objects", () => {
		const s = zodToJsonSchema(
			z.object({ items: z.array(z.object({ name: z.string() })) }),
		);
		expect(s.properties?.items?.type).toBe("array");
		expect(s.properties?.items?.items?.type).toBe("object");
	});
});
