/**
 * `grep` 工具 —— 在文件树里搜正则。
 *
 * 优先用 ripgrep（`rg`）；不可用则 fallback 到 `grep -r`。
 */

import { z } from "zod";
import type { ToolDefinition } from "./registry";

export const GrepArgs = z.object({
	pattern: z.string().describe("正则表达式（支持 PCRE 风格）"),
	path: z.string().optional().describe("搜索路径，默认 cwd"),
	include: z.string().optional().describe("文件 glob，例如 '*.ts'"),
});

export const grep_tool: ToolDefinition<z.infer<typeof GrepArgs>> = {
	name: "grep",
	description: "在文件树中搜索匹配正则的行。优先使用 ripgrep；返回最多 100 个匹配。",
	parameters: GrepArgs,
	needs_permission: false,
	async execute(args, ctx) {
		const path = args.path ?? ctx.cwd;
		const have_rg = await commandExists("rg");

		const cmd = have_rg
			? buildRgCommand(args.pattern, path, args.include)
			: buildGrepCommand(args.pattern, path, args.include);

		const proc = Bun.spawn({
			cmd,
			stdout: "pipe",
			stderr: "pipe",
		});
		const stdout = await new Response(proc.stdout).text();
		const exit = await proc.exited;

		// rg/grep 没匹配返回 1，是正常情况
		if (exit !== 0 && exit !== 1) {
			const stderr = await new Response(proc.stderr).text();
			return { ok: false, content: `搜索失败 (exit=${exit}): ${stderr}` };
		}

		const lines = stdout.trim() ? stdout.trim().split("\n") : [];
		const truncated = lines.length > 100;
		const shown = lines.slice(0, 100);
		const summary =
			lines.length === 0
				? "(无匹配)"
				: truncated
					? `${shown.join("\n")}\n[...另外还有 ${lines.length - 100} 条匹配未显示]`
					: shown.join("\n");
		return {
			ok: true,
			content: `${have_rg ? "[rg]" : "[grep]"} ${args.pattern} in ${path}\n${summary}`,
			metadata: { truncated, bytes: summary.length },
		};
	},
};

function buildRgCommand(pattern: string, path: string, include?: string): string[] {
	const cmd = ["rg", "--no-heading", "--line-number", "--color=never"];
	if (include) cmd.push("--glob", include);
	cmd.push(pattern, path);
	return cmd;
}

function buildGrepCommand(pattern: string, path: string, include?: string): string[] {
	const cmd = ["grep", "-rEn", "--color=never"];
	if (include) cmd.push("--include", include);
	cmd.push(pattern, path);
	return cmd;
}

async function commandExists(cmd: string): Promise<boolean> {
	try {
		const proc = Bun.spawn({ cmd: ["which", cmd], stdout: "pipe", stderr: "pipe" });
		return (await proc.exited) === 0;
	} catch {
		return false;
	}
}
