import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { contextWindowFor, loadConfig, resolveModel } from "../../src/commands/config";
import { DEFAULT_CONFIG } from "../../src/config/schema";

let tmp: string;

beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "mini-agent-cfg-"));
});

afterEach(() => {
	rmSync(tmp, { recursive: true, force: true });
});

describe("loadConfig", () => {
	test("文件不存在时写入默认 config 并返回 created=true", () => {
		const path = join(tmp, "config.json");
		const r = loadConfig(path);
		expect(r.created).toBe(true);
		expect(r.config.provider.api_key_env).toBe("ARK_API_KEY");
	});

	test("已存在合法 config 正常解析", () => {
		const path = join(tmp, "config.json");
		writeFileSync(path, JSON.stringify(DEFAULT_CONFIG));
		const r = loadConfig(path);
		expect(r.created).toBe(false);
		expect(r.config.sandbox.mode).toBe("auto");
	});

	test("非法 JSON 抛错", () => {
		const path = join(tmp, "config.json");
		writeFileSync(path, "{ not json");
		expect(() => loadConfig(path)).toThrow(/解析失败/);
	});

	test("schema 校验失败抛带字段路径的错", () => {
		const path = join(tmp, "config.json");
		writeFileSync(path, JSON.stringify({ provider: { base_url: "http://x", api_key_env: "lower", default_model: "" }, sandbox: { mode: "auto" } }));
		expect(() => loadConfig(path)).toThrow(/provider/);
	});
});

describe("resolveModel / contextWindowFor", () => {
	test("无别名时回退到 default_model", () => {
		expect(resolveModel(DEFAULT_CONFIG, undefined)).toBe(DEFAULT_CONFIG.provider.default_model);
	});

	test("命中别名返回 model_id", () => {
		const cfg = {
			...DEFAULT_CONFIG,
			models: {
				fast: { model_id: "x-1", context_window: 1000, supports_tools: true },
			},
		};
		expect(resolveModel(cfg, "fast")).toBe("x-1");
	});

	test("未命中别名透传原值", () => {
		expect(resolveModel(DEFAULT_CONFIG, "weird-model")).toBe("weird-model");
	});

	test("contextWindowFor 命中 models 表", () => {
		const cfg = {
			...DEFAULT_CONFIG,
			models: { fast: { model_id: "x-1", context_window: 4242, supports_tools: true } },
		};
		expect(contextWindowFor(cfg, "x-1", 100)).toBe(4242);
		expect(contextWindowFor(cfg, "unknown", 100)).toBe(100);
	});
});
