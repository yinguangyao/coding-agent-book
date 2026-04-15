/**
 * 配置加载与首次启动 bootstrap。
 *
 * 对应契约：`specs/001-coding-agent-booklet/contracts/config.md`
 *
 * 职责：
 *   - 首次启动：写入最小默认 config 并返回它
 *   - 常规启动：读 JSON → zod 校验 → merge 默认值
 *   - 校验失败：格式化错误信息，调用方负责退出
 */

import { mkdirSync, readFileSync, writeFileSync, existsSync } from "fs";
import { dirname } from "path";
import { z } from "zod";
import { ConfigSchema, DEFAULT_CONFIG, type Config } from "../config/schema";
import { getConfigPath } from "../config/paths";

export interface LoadResult {
	config: Config;
	path: string;
	created: boolean;
}

/**
 * 按优先级读取 config；不存在则写默认并返回 created=true。
 * 解析错误会 throw（调用方决定是否退出）。
 */
export function loadConfig(path: string = getConfigPath()): LoadResult {
	if (!existsSync(path)) {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, JSON.stringify(DEFAULT_CONFIG, null, 2));
		return { config: DEFAULT_CONFIG, path, created: true };
	}

	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(path, "utf-8"));
	} catch (err) {
		throw new Error(`config 解析失败 (${path}): ${(err as Error).message}`);
	}

	const parsed = ConfigSchema.safeParse(raw);
	if (!parsed.success) {
		throw new Error(formatZodError(parsed.error, path));
	}
	return { config: parsed.data, path, created: false };
}

function formatZodError(err: z.ZodError, path: string): string {
	const issues = err.issues
		.map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`)
		.join("\n");
	return `config 校验失败 (${path}):\n${issues}`;
}

/**
 * 解析 --model 参数：先查 config.models 别名，再退回 provider.default_model。
 * 未知别名时返回 null，调用方决定报错或透传。
 */
export function resolveModel(config: Config, alias_or_id: string | undefined): string {
	if (!alias_or_id) return config.provider.default_model;
	const entry = config.models[alias_or_id];
	if (entry) return entry.model_id;
	return alias_or_id;
}

export function contextWindowFor(config: Config, model_id: string, fallback: number): number {
	for (const entry of Object.values(config.models)) {
		if (entry.model_id === model_id) return entry.context_window;
	}
	return fallback;
}
