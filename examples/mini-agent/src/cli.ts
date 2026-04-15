#!/usr/bin/env bun
/**
 * mini-agent CLI 入口。
 *
 * 第 5 章引入：agent loop + tool registry。
 * 第 7 章引入：权限确认（y/n/a）。
 * 第 8 章引入：bash 沙箱（sandbox-exec / bwrap / docker），`--unsafe-bash` 显式禁用。
 * 第 9 章引入：system prompt 组装 + CLAUDE.md / Skill 加载。
 * 第 10 章引入：会话 JSONL 持久化 + --resume / --list。
 */

import { createInterface } from "readline";
import { join } from "path";
import { agentLoop } from "./agent/loop";
import { loadHooks } from "./agent/hook-loader";
import { HookRunner, makeHookSessionApi } from "./agent/hooks";
import { ArkClient, ArkError } from "./provider/ark-client";
import { getSkillsDir } from "./config/paths";
import {
	contextWindowFor,
	loadConfig,
	resolveModel,
} from "./commands/config";
import {
	defaultHelpOutput,
	dispatchSlash,
	type SlashHandlers,
} from "./commands/slash";
import { loadClaudeMd } from "./prompt/claude-md";
import { loadSkills } from "./prompt/skill";
import { buildSystemPrompt } from "./prompt/system";
import { compact, shouldCompact } from "./session/compact";
import { listSessions, upsertIndex } from "./session/index";
import { replay } from "./session/replay";
import { resolveLineage } from "./session/fork";
import { newSessionId, SessionStore } from "./session/store";
import { bash_tool } from "./tools/bash";
import { edit_tool } from "./tools/edit";
import { glob_tool } from "./tools/glob";
import { grep_tool } from "./tools/grep";
import { ls_tool } from "./tools/ls";
import {
	InMemoryPermissionState,
	StdinPermissionChecker,
} from "./tools/permission";
import { read_tool } from "./tools/read";
import { ToolRegistry } from "./tools/registry";
import { PassthroughSandbox, type SandboxRunner } from "./tools/sandbox";
import { pickSandbox } from "./tools/sandbox/auto";
import { write_tool } from "./tools/write";
import { forkSession } from "./session/fork";
import type { AgentMessage } from "./types";

const VERSION = "0.1.0-ch13";
/** 豆包 seed-1-6 大致 128k；别的模型读者自己改 */
const DEFAULT_CONTEXT_WINDOW = 128_000;
const HELP_TEXT = `mini-agent ${VERSION}

用法: mini-agent [OPTIONS]

选项:
  -p, --print <prompt>      Print 模式：跑一次输出后退出
  --resume <session-id>     恢复指定 session
  --session <session-id>    指定新 session id
  --model <alias-or-id>     覆盖模型（先查 config.models，再透传）
  --cwd <path>              覆盖工作目录
  --unsafe-bash             关闭沙箱（默认开启）
  --list                    列出历史 session 并退出
  --no-skills               本次启动不加载 skill
  --no-hooks                本次启动不加载 hook
  -h, --help                显示本帮助
  -v, --version             显示版本

环境变量: ARK_API_KEY, MINI_AGENT_HOME, MINI_AGENT_CONFIG`;

function makeRegistry(): ToolRegistry {
	const reg = new ToolRegistry();
	reg.register(read_tool);
	reg.register(write_tool);
	reg.register(edit_tool);
	reg.register(bash_tool);
	reg.register(grep_tool);
	reg.register(glob_tool);
	reg.register(ls_tool);
	return reg;
}

interface CliFlags {
	unsafe_bash: boolean;
	no_skills: boolean;
	no_hooks: boolean;
	list: boolean;
	help: boolean;
	version: boolean;
	resume?: string;
	session?: string;
	model?: string;
	cwd?: string;
	print?: string;
}

function parseFlags(argv: string[]): CliFlags {
	const out: CliFlags = {
		unsafe_bash: argv.includes("--unsafe-bash"),
		no_skills: argv.includes("--no-skills"),
		no_hooks: argv.includes("--no-hooks"),
		list: argv.includes("--list"),
		help: argv.includes("-h") || argv.includes("--help"),
		version: argv.includes("-v") || argv.includes("--version"),
	};
	const pick = (...names: string[]): string | undefined => {
		for (const n of names) {
			const i = argv.indexOf(n);
			if (i >= 0) return argv[i + 1];
		}
		return undefined;
	};
	out.resume = pick("--resume");
	out.session = pick("--session");
	out.model = pick("--model");
	out.cwd = pick("--cwd");
	out.print = pick("-p", "--print");
	return out;
}

function printSessionList(): void {
	const rows = listSessions();
	if (rows.length === 0) {
		console.log("(no sessions)");
		return;
	}
	for (const r of rows) {
		const when = new Date(r.updated_at).toISOString();
		const title = r.title ? `"${r.title}"` : "";
		const parent = r.parent_session_id ? ` ← ${r.parent_session_id}` : "";
		console.log(`${r.id}  ${when}  ${title}${parent}`);
	}
}

async function main(): Promise<void> {
	const flags = parseFlags(process.argv.slice(2));

	if (flags.help) {
		console.log(HELP_TEXT);
		return;
	}
	if (flags.version) {
		console.log(VERSION);
		return;
	}
	if (flags.list) {
		printSessionList();
		return;
	}
	if (flags.print && flags.resume) {
		console.error("--print 与 --resume 冲突");
		process.exit(1);
	}

	let config;
	try {
		const r = loadConfig();
		config = r.config;
		if (r.created) {
			console.log(`[config] 已写入默认配置: ${r.path}`);
		}
	} catch (err) {
		console.error((err as Error).message);
		process.exit(1);
	}

	const api_key = process.env[config.provider.api_key_env];
	if (!api_key) {
		console.error(`请先设置 ${config.provider.api_key_env} 环境变量（参考 .env.example）`);
		process.exit(1);
	}

	const model = resolveModel(config, flags.model ?? process.env.MINI_AGENT_MODEL);
	const context_window = contextWindowFor(config, model, DEFAULT_CONTEXT_WINDOW);
	const client = new ArkClient({ api_key, base_url: config.provider.base_url });
	const tools = makeRegistry();

	const sandbox: SandboxRunner =
		flags.unsafe_bash || config.sandbox.mode === "off"
			? new PassthroughSandbox()
			: await pickSandbox();
	if (flags.unsafe_bash) {
		console.warn("[sandbox] --unsafe-bash 已开启：bash 工具将裸跑，无隔离。");
	}

	const cwd = flags.cwd ?? process.cwd();
	const claude_md = loadClaudeMd(cwd);
	const skills = flags.no_skills
		? []
		: loadSkills({
				project_dir: join(cwd, ".mini-agent", "skills"),
				user_dir: getSkillsDir(),
			});

	// 会话初始化：resume 或新建
	const session_id = flags.resume ?? flags.session ?? newSessionId();
	const store = new SessionStore(session_id);
	const history: AgentMessage[] = [];

	if (flags.resume) {
		const lineage = resolveLineage(flags.resume);
		const result = replay(lineage);
		history.push(...result.messages);
		console.log(`resumed: ${flags.resume} (${history.length} messages)`);
	} else {
		upsertIndex(session_id, { model });
	}

	const hooks = flags.no_hooks ? new HookRunner([]) : new HookRunner(await loadHooks());
	const hook_session = makeHookSessionApi(session_id, (entry) => store.append(entry));

	if (!flags.print) {
		console.log(`mini-agent ${VERSION}`);
		console.log(`session: ${session_id}`);
		console.log(`model: ${model}`);
		console.log(`sandbox: ${sandbox.backend}`);
		console.log(`tools: ${tools.list().map((t) => t.name).join(", ")}`);
		if (claude_md) console.log(`claude_md: ${claude_md.file_path}`);
		if (skills.length > 0) console.log(`skills: ${skills.map((s) => s.name).join(", ")}`);
		if (hooks.count > 0) console.log(`hooks: ${hooks.names().join(", ")}`);
		console.log("写文件 / 跑命令前会问你 y/n/a。输入 /help 看命令，/exit 退出。");
	}

	const rl = createInterface({ input: process.stdin, output: process.stdout });

	const permission_state = new InMemoryPermissionState();
	const permission = new StdinPermissionChecker(
		permission_state,
		new Set(),
		new Set(),
		(q) => new Promise((resolve) => rl.question(q, resolve)),
	);

	let last_persisted = history.length;
	const persistNew = (): void => {
		for (let i = last_persisted; i < history.length; i++) {
			const msg = history[i]!;
			store.append({ kind: "message", ts: msg.ts, msg });
			if (msg.role === "user" && typeof msg.content === "string") {
				upsertIndex(session_id, { title: msg.content.slice(0, 80), model });
			} else {
				upsertIndex(session_id, { model });
			}
		}
		last_persisted = history.length;
	};

	let active_abort: AbortController | null = null;
	let last_sigint: number = 0;

	const slash_handlers: SlashHandlers = {
		help: async () => defaultHelpOutput(),
		model: async (alias) => {
			if (!alias) {
				const lines = ["当前模型: " + model, "config.models 别名:"];
				for (const [name, entry] of Object.entries(config.models)) {
					lines.push(`  ${name}  →  ${entry.model_id}  (ctx=${entry.context_window})`);
				}
				if (Object.keys(config.models).length === 0) lines.push("  (空)");
				return { lines };
			}
			return { lines: [`/model 切换尚未实现（在新进程用 --model ${alias} 启动）`] };
		},
		compact: async () => {
			const before = history.length;
			const r = await compact(history, client, model, {
				context_window,
				force: true,
				store,
			});
			history.length = 0;
			history.push(...r.new_history);
			last_persisted = history.length;
			return { lines: [`[compact] ${before} → ${history.length} messages`] };
		},
		fork: async (msg_id) => {
			const target =
				msg_id ??
				(() => {
					for (let i = history.length - 1; i >= 0; i--) {
						const m = history[i]!;
						if (m.id) return m.id;
					}
					return undefined;
				})();
			if (!target) return { lines: ["当前 session 无消息可作 fork 锚点"] };
			try {
				const r = forkSession({
					parent_session_id: session_id,
					fork_at_message_id: target,
				});
				return { lines: [`已 fork 到新 session: ${r.session_id}（重启 mini-agent --resume ${r.session_id} 切换）`] };
			} catch (err) {
				return { lines: [`/fork 失败: ${(err as Error).message}`] };
			}
		},
		resume: async (id) => {
			return { lines: [`/resume 切换尚未实现（在新进程用 --resume ${id} 启动）`] };
		},
		skills: async () => {
			if (skills.length === 0) return { lines: ["(无 skill)"] };
			return { lines: skills.map((s) => `  ${s.name}  ${s.file_path}`) };
		},
	};

	const runTurn = async (text: string): Promise<void> => {
		active_abort = new AbortController();
		try {
			const events = agentLoop({
				client,
				model,
				tools,
				history,
				user_input: text,
				permission,
				hooks,
				hook_session,
				maybe_compact: async () => {
					if (!shouldCompact(history, { context_window })) return false;
					const r = await compact(history, client, model, {
						context_window,
						store,
					});
					history.length = 0;
					history.push(...r.new_history);
					last_persisted = history.length;
					return true;
				},
				build_system_prompt: () =>
					buildSystemPrompt({
						cwd,
						tool_names: tools.list().map((t) => t.name),
						claude_md,
						skills,
						sandbox_mode: sandbox.backend,
					}),
				tool_ctx_factory: (_call_id) => ({
					cwd,
					session_id,
					abort_signal: active_abort!.signal,
					logger: {
						info: console.log,
						warn: console.warn,
						error: console.error,
					},
					on_progress: () => {},
					sandbox,
				}),
			});

			for await (const ev of events) {
				switch (ev.kind) {
					case "message_delta":
						process.stdout.write(ev.text);
						break;
					case "message_complete":
						if (ev.message.content) process.stdout.write("\n");
						break;
					case "tool_call_start":
						process.stdout.write(`\n[tool] ${ev.call.function.name}(${ev.call.function.arguments})...`);
						break;
					case "tool_result":
						process.stdout.write(` ${ev.result.ok ? "✓" : "✗"}\n`);
						break;
					case "turn_end":
						if (ev.reason !== "stop") {
							console.log(`(turn ended: ${ev.reason})`);
						}
						break;
					case "compaction_applied":
						console.log("[compact] 自动压缩已触发。");
						break;
				}
			}
			persistNew();
		} catch (err) {
			if (err instanceof ArkError) {
				console.error(`\nArk 请求失败 (${err.status}): ${err.message}`);
			} else {
				console.error("\n", err);
			}
		} finally {
			active_abort = null;
		}
	};

	if (flags.print) {
		await runTurn(flags.print);
		rl.close();
		return;
	}

	const ask = (): void => {
		rl.question("> ", async (line) => {
			const text = line.trim();
			if (!text) return ask();

			const slash_result = await dispatchSlash(text, slash_handlers);
			if (slash_result) {
				if (slash_result.exit) return rl.close();
				if (slash_result.clear) process.stdout.write("\x1b[2J\x1b[H");
				for (const l of slash_result.lines) console.log(l);
				return ask();
			}

			await runTurn(text);
			ask();
		});
	};

	rl.on("close", () => {
		persistNew();
		console.log("\n再见。");
		process.exit(0);
	});

	process.on("SIGINT", () => {
		if (active_abort) {
			active_abort.abort();
			console.log("\n[interrupt] 当前请求已中止。再次按 Ctrl-C 退出。");
			last_sigint = Date.now();
			return;
		}
		const now = Date.now();
		if (now - last_sigint < 2000) {
			rl.close();
			return;
		}
		last_sigint = now;
		console.log("\n再次按 Ctrl-C 退出，或 /exit。");
	});

	ask();
}

main().catch((err) => {
	console.error(err);
	process.exit(2);
});
