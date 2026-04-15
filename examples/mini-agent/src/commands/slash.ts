/**
 * Slash 命令解析与分发。
 *
 * 对应契约：`specs/001-coding-agent-booklet/contracts/cli.md` §Slash 命令
 *
 * 设计：
 *   - 解析层（parseSlash）纯函数，无副作用，便于测试
 *   - 分发层（SlashDispatcher）持有可变状态闭包，注入 cli.ts 真实操作
 */

export interface ParsedSlash {
	name: string;
	args: string[];
}

/** 行首必须是 `/`。返回 null 表示不是 slash 命令。 */
export function parseSlash(line: string): ParsedSlash | null {
	const trimmed = line.trimStart();
	if (!trimmed.startsWith("/")) return null;
	const tokens = trimmed.slice(1).split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return { name: "", args: [] };
	return { name: tokens[0]!.toLowerCase(), args: tokens.slice(1) };
}

export interface SlashOutput {
	/** 一行行打印给用户的内容（带换行已附加） */
	lines: string[];
	/** true 时调用方应退出 REPL */
	exit?: boolean;
	/** true 时调用方应清屏（控制权回到 cli） */
	clear?: boolean;
}

export interface SlashHandlers {
	help: () => Promise<SlashOutput>;
	model: (alias_or_id?: string) => Promise<SlashOutput>;
	compact: () => Promise<SlashOutput>;
	fork: (message_id?: string) => Promise<SlashOutput>;
	resume: (session_id: string) => Promise<SlashOutput>;
	skills: () => Promise<SlashOutput>;
}

export const SLASH_COMMANDS = [
	{ name: "help", desc: "列出所有 slash 命令" },
	{ name: "model", desc: "[alias|id] 切换或列出模型" },
	{ name: "compact", desc: "手动触发上下文压缩" },
	{ name: "fork", desc: "[message-id] 从当前/指定消息分叉新 session" },
	{ name: "resume", desc: "<session-id> 切换到指定 session" },
	{ name: "clear", desc: "清屏" },
	{ name: "skills", desc: "列出已加载 skill" },
	{ name: "exit", desc: "退出（同 /quit / Ctrl-D）" },
] as const;

/**
 * 分发；返回 null 表示输入不是 slash 命令（调用方继续走 LLM 流程）。
 * 抛错则调用方负责打印。
 */
export async function dispatchSlash(
	line: string,
	handlers: SlashHandlers,
): Promise<SlashOutput | null> {
	const parsed = parseSlash(line);
	if (!parsed) return null;

	switch (parsed.name) {
		case "":
			return { lines: ["(空 slash 命令)"] };
		case "exit":
		case "quit":
			return { lines: [], exit: true };
		case "clear":
			return { lines: [], clear: true };
		case "help":
			return handlers.help();
		case "model":
			return handlers.model(parsed.args[0]);
		case "compact":
			return handlers.compact();
		case "fork":
			return handlers.fork(parsed.args[0]);
		case "resume":
			if (!parsed.args[0]) {
				return { lines: ["用法: /resume <session-id>"] };
			}
			return handlers.resume(parsed.args[0]);
		case "skills":
			return handlers.skills();
		default:
			return { lines: [`未知命令: /${parsed.name}（输入 /help 查看可用命令）`] };
	}
}

export function defaultHelpOutput(): SlashOutput {
	const lines = ["可用 slash 命令："];
	for (const c of SLASH_COMMANDS) {
		lines.push(`  /${c.name.padEnd(8)}  ${c.desc}`);
	}
	lines.push("快捷键：Ctrl-C 中断当前请求；再次按下退出；Ctrl-D 等同 /exit");
	return { lines };
}
