/**
 * 把 zod schema 转成 JSON Schema（只处理喂给 LLM 工具定义够用的子集）。
 *
 * 为什么手写：
 *   - `zod-to-json-schema` 这种包在 zod 4 / zod 3 之间经常 breaking
 *   - 我们实际用到的只有 object / string / number / boolean / array / enum / optional / description
 *   - 手写 150 行比依赖升级折腾少得多
 *
 * 输入必须是一个 `z.object({...})`（OpenAI 协议要求工具 parameters 根为 object）。
 */

import { z } from "zod";

export interface JsonSchema {
	type?: string;
	description?: string;
	properties?: Record<string, JsonSchema>;
	required?: string[];
	items?: JsonSchema;
	enum?: unknown[];
	additionalProperties?: boolean;
}

export function zodToJsonSchema(schema: z.ZodType<unknown>): JsonSchema {
	return convert(schema);
}

function convert(schema: z.ZodType<unknown>): JsonSchema {
	const def = (schema as unknown as { _def: { typeName?: string; description?: string } })._def;
	const description = def.description;
	const out = buildType(schema);
	if (description) out.description = description;
	return out;
}

function buildType(schema: z.ZodType<unknown>): JsonSchema {
	if (schema instanceof z.ZodString) return { type: "string" };
	if (schema instanceof z.ZodNumber) return { type: "number" };
	if (schema instanceof z.ZodBoolean) return { type: "boolean" };
	if (schema instanceof z.ZodEnum) {
		const options = (schema as unknown as { options: unknown[] }).options;
		return { type: "string", enum: options };
	}
	if (schema instanceof z.ZodOptional) {
		return convert((schema as unknown as { unwrap: () => z.ZodType<unknown> }).unwrap());
	}
	if (schema instanceof z.ZodNullable) {
		return convert((schema as unknown as { unwrap: () => z.ZodType<unknown> }).unwrap());
	}
	if (schema instanceof z.ZodDefault) {
		return convert(
			(schema as unknown as { removeDefault: () => z.ZodType<unknown> }).removeDefault(),
		);
	}
	if (schema instanceof z.ZodArray) {
		const element = (schema as unknown as { element: z.ZodType<unknown> }).element;
		return { type: "array", items: convert(element) };
	}
	if (schema instanceof z.ZodObject) {
		const shape = (schema as unknown as { shape: Record<string, z.ZodType<unknown>> }).shape;
		const properties: Record<string, JsonSchema> = {};
		const required: string[] = [];
		for (const [key, value] of Object.entries(shape)) {
			properties[key] = convert(value);
			if (!(value instanceof z.ZodOptional || value instanceof z.ZodDefault)) {
				required.push(key);
			}
		}
		return {
			type: "object",
			properties,
			required: required.length ? required : undefined,
			additionalProperties: false,
		};
	}
	// 兜底：未覆盖的类型当作通用 object，防止工具定义生成失败
	return { type: "object" };
}
