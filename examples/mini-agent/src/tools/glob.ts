/**
 * `glob` 工具 —— 按 glob 模式列文件。
 *
 * 用 Bun.Glob，无需依赖。
 */

import { Glob } from "bun";
import { isAbsolute, join, relative, resolve } from "path";
import { z } from "zod";
import type { ToolDefinition } from "./registry";

export const GlobArgs = z.object({
	pattern: z.string().describe("Glob 模式，例如 'src/**/*.ts'"),
	cwd: z.string().optional().describe("可选搜索根，默认 agent cwd"),
});

export const glob_tool: ToolDefinition<z.infer<typeof GlobArgs>> = {
	name: "glob",
	description: "按 glob 模式列出匹配的文件路径（相对路径），最多返回 200 条。",
	parameters: GlobArgs,
	needs_permission: false,
	async execute(args, ctx) {
		const root = args.cwd
			? isAbsolute(args.cwd)
				? args.cwd
				: resolve(ctx.cwd, args.cwd)
			: ctx.cwd;
		const glob = new Glob(args.pattern);
		const matches: string[] = [];
		for await (const f of glob.scan({ cwd: root, onlyFiles: true })) {
			matches.push(f);
			if (matches.length >= 200) break;
		}
		matches.sort();
		const out =
			matches.length === 0
				? "(无匹配)"
				: matches.map((m) => relative(ctx.cwd, join(root, m))).join("\n");
		return {
			ok: true,
			content: `glob ${args.pattern} in ${root}:\n${out}`,
			metadata: { bytes: out.length, truncated: matches.length >= 200 },
		};
	},
};
