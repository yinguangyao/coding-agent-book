/**
 * SandboxRunner —— bash 工具执行 shell 命令的隔离层。
 *
 * 第 8 章：把 `Bun.spawn(["sh", "-c", cmd])` 从 bash.ts 里抽出来，换成可替换的
 * runner 接口。三个后端实现这个接口：sandbox-exec（macOS）/ bwrap（Linux）/
 * docker（跨平台）。`auto()` 按当前平台挑一个。
 *
 * 为什么要抽接口：
 *   1. 不同平台可用工具不同，没有"一招鲜"
 *   2. 测试场景下要能塞 FakeSandboxRunner（直接透传）
 *   3. 读者可以换上自己的后端（例如 firecracker / gVisor）而不动 bash.ts
 */

export interface SandboxRunOptions {
	command: string;
	cwd: string;
	timeout_ms: number;
	/** 要透传给子进程的环境变量（已过滤敏感键）*/
	env: Record<string, string>;
	abort_signal?: AbortSignal;
}

export interface SandboxRunResult {
	exit_code: number;
	stdout: string;
	stderr: string;
	timed_out: boolean;
	/** 实际使用的后端名，便于调试与日志 */
	backend: string;
}

export interface SandboxRunner {
	/** 后端名：sandbox-exec / bwrap / docker / passthrough */
	readonly backend: string;
	/** 检查后端是否在当前机器可用（不 throw；异步因为可能要调 `which`）*/
	isAvailable(): Promise<boolean>;
	run(opts: SandboxRunOptions): Promise<SandboxRunResult>;
}

/**
 * 过滤敏感环境变量（第 7 章坑 #4：env 会把 ARK_API_KEY 漏给子进程）。
 * 默认黑名单：任何带 KEY / TOKEN / SECRET / PASSWORD 的变量。
 */
export function filter_env(env: NodeJS.ProcessEnv): Record<string, string> {
	const DENY = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i;
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(env)) {
		if (v === undefined) continue;
		if (DENY.test(k)) continue;
		out[k] = v;
	}
	return out;
}

/**
 * PassthroughSandbox —— "无沙箱"后端。
 *
 * 直接 `Bun.spawn(["sh", "-c", cmd])`，只做超时与输出收集。
 * 用途：
 *   - `--unsafe-bash` 显式关闭沙箱时
 *   - 测试（不依赖系统工具）
 *   - auto 探测到所有后端都不可用时的最后回退（会打 warn）
 */
export class PassthroughSandbox implements SandboxRunner {
	readonly backend = "passthrough";

	async isAvailable(): Promise<boolean> {
		return true;
	}

	async run(opts: SandboxRunOptions): Promise<SandboxRunResult> {
		return spawn_collect(["sh", "-c", opts.command], opts, this.backend);
	}
}

/**
 * 共享的 spawn + 收集逻辑。所有后端都用它把 argv → SandboxRunResult。
 */
export async function spawn_collect(
	argv: string[],
	opts: SandboxRunOptions,
	backend: string,
): Promise<SandboxRunResult> {
	const proc = Bun.spawn({
		cmd: argv,
		cwd: opts.cwd,
		stdout: "pipe",
		stderr: "pipe",
		env: opts.env,
	});

	let timed_out = false;
	const timer = setTimeout(() => {
		timed_out = true;
		try {
			proc.kill("SIGTERM");
		} catch {}
	}, opts.timeout_ms);

	const on_abort = (): void => {
		try {
			proc.kill("SIGTERM");
		} catch {}
	};
	opts.abort_signal?.addEventListener("abort", on_abort);

	try {
		const [stdout, stderr] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		const exit_code = await proc.exited;
		return { exit_code, stdout, stderr, timed_out, backend };
	} finally {
		clearTimeout(timer);
		opts.abort_signal?.removeEventListener("abort", on_abort);
	}
}

/**
 * 小工具：命令是否在 PATH 上存在。后端用来判断自身可用性。
 */
export async function command_exists(name: string): Promise<boolean> {
	try {
		const proc = Bun.spawn({
			cmd: ["sh", "-c", `command -v ${name}`],
			stdout: "pipe",
			stderr: "ignore",
		});
		const exit = await proc.exited;
		return exit === 0;
	} catch {
		return false;
	}
}
