/**
 * `ls` 工具 —— 列举目录内容。
 */

import { readdirSync, statSync } from "fs";
import { isAbsolute, join, resolve } from "path";
import { z } from "zod";
import type { ToolDefinition } from "./registry";

export const LsArgs = z.object({
	path: z.string().optional().describe("目录路径；默认 cwd"),
});

export const ls_tool: ToolDefinition<z.infer<typeof LsArgs>> = {
	name: "ls",
	description: "列举目录中的文件和子目录（不递归）。",
	parameters: LsArgs,
	needs_permission: false,
	async execute(args, ctx) {
		const path = args.path
			? isAbsolute(args.path)
				? args.path
				: resolve(ctx.cwd, args.path)
			: ctx.cwd;
		let entries: string[];
		try {
			entries = readdirSync(path);
		} catch (err) {
			return { ok: false, content: `无法列举 ${path}: ${err instanceof Error ? err.message : String(err)}` };
		}
		entries.sort();
		const lines = entries.map((name) => {
			try {
				const s = statSync(join(path, name));
				return s.isDirectory() ? `${name}/` : name;
			} catch {
				return `${name} (?)`;
			}
		});
		return {
			ok: true,
			content: `${path}:\n${lines.join("\n")}`,
			metadata: { bytes: lines.join("\n").length },
		};
	},
};
