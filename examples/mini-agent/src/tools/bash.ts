/**
 * `bash` 工具 —— 通过 sandbox 执行 shell 命令。
 *
 * 第 7 章：直接 `Bun.spawn`（无沙箱）+ 权限确认。
 * 第 8 章（当前）：改成调 `ctx.sandbox.run(...)`。若 ctx 没提供 sandbox，
 *   fallback 到 PassthroughSandbox 并打一条 warn——这样既保留第 7 章测试
 *   的可运行性，也确保真实使用时看得到"你在裸跑"的提示。
 *
 * 安全约定：
 *   - needs_permission: true（沙箱 ≠ 不问人，两层都要）
 *   - 输出截断到 32k 字符
 *   - 默认 60s 超时
 *   - 敏感环境变量（*_KEY / *_TOKEN / *_SECRET …）默认过滤，不喂给子进程
 */

import { z } from "zod";
import type { ToolDefinition } from "./registry";
import { filter_env, PassthroughSandbox } from "./sandbox";

const MAX_OUTPUT = 32_000;
const DEFAULT_TIMEOUT = 60_000;

export const BashArgs = z.object({
	command: z.string().describe("要执行的 shell 命令；通过 sh -c 运行，可以使用管道、重定向"),
	cwd: z.string().optional().describe("可选：工作目录，默认为 agent 的 cwd"),
	timeout_ms: z.number().int().positive().optional().describe("可选：超时毫秒，默认 60s"),
});

export const bash_tool: ToolDefinition<z.infer<typeof BashArgs>> = {
	name: "bash",
	description:
		"通过 sh -c 执行 shell 命令并返回 stdout+stderr。默认跑在沙箱内。每次调用都会请求用户权限。",
	parameters: BashArgs,
	needs_permission: true,
	async execute(args, ctx) {
		const cwd = args.cwd ?? ctx.cwd;
		const timeout = args.timeout_ms ?? DEFAULT_TIMEOUT;
		const env = filter_env(process.env);

		let sandbox = ctx.sandbox;
		if (!sandbox) {
			ctx.logger.warn("[bash] ctx.sandbox 未提供，退回 passthrough（无隔离）。上层应传 sandbox。");
			sandbox = new PassthroughSandbox();
		}

		const result = await sandbox.run({
			command: args.command,
			cwd,
			timeout_ms: timeout,
			env,
			abort_signal: ctx.abort_signal,
		});

		const combined = combine(result.stdout, result.stderr);
		const truncated = combined.length > MAX_OUTPUT;
		const out = truncated ? combined.slice(0, MAX_OUTPUT) + "\n[...truncated]" : combined;

		const ok = result.exit_code === 0 && !result.timed_out;
		const header = result.timed_out
			? `$ ${args.command}\n[sandbox=${result.backend}] [timed out after ${timeout}ms]\n`
			: `$ ${args.command}\n[sandbox=${result.backend}] [exit=${result.exit_code}]\n`;
		return {
			ok,
			content: header + out,
			metadata: { truncated, bytes: out.length },
		};
	},
};

function combine(stdout: string, stderr: string): string {
	if (!stderr) return stdout;
	if (!stdout) return `[stderr]\n${stderr}`;
	return `${stdout}\n[stderr]\n${stderr}`;
}
