/**
 * 扫描 ~/.mini-agent/hooks/*.ts 并动态 import，收集默认导出的 Hook 对象。
 *
 * 约定：
 *   - 非递归（只扫一级目录）
 *   - 加载失败打印 warn，继续处理别的 hook
 *   - 校验默认导出具备 `name: string` 且至少有一个 before/after 方法
 */

import { existsSync, readdirSync } from "fs";
import { join } from "path";
import { getHooksDir } from "../config/paths";
import type { Hook } from "./hooks";

export interface LoadHooksOptions {
	/** 覆盖默认 hooks 目录（测试用）*/
	dir?: string;
	warn?: (msg: string) => void;
}

export async function loadHooks(opts: LoadHooksOptions = {}): Promise<Hook[]> {
	const dir = opts.dir ?? getHooksDir();
	const warn = opts.warn ?? console.warn;
	if (!existsSync(dir)) return [];

	const out: Hook[] = [];
	for (const f of readdirSync(dir)) {
		if (!(f.endsWith(".ts") || f.endsWith(".js") || f.endsWith(".mjs"))) continue;
		const file = join(dir, f);
		try {
			const mod = (await import(file)) as { default?: unknown };
			const hook = validateHook(mod.default, file);
			if (hook) out.push(hook);
			else warn(`[hooks] ${file} 的 default export 不符合 Hook 形状，已跳过`);
		} catch (err) {
			warn(`[hooks] 加载 ${file} 失败：${(err as Error).message}`);
		}
	}
	return out;
}

function validateHook(raw: unknown, source: string): Hook | null {
	if (!raw || typeof raw !== "object") return null;
	const h = raw as Record<string, unknown>;
	if (typeof h.name !== "string" || !h.name) return null;
	const hasBefore = typeof h.before_tool_call === "function";
	const hasAfter = typeof h.after_tool_call === "function";
	if (!hasBefore && !hasAfter) return null;
	return {
		name: h.name,
		before_tool_call: hasBefore ? (h.before_tool_call as Hook["before_tool_call"]) : undefined,
		after_tool_call: hasAfter ? (h.after_tool_call as Hook["after_tool_call"]) : undefined,
	};
}
