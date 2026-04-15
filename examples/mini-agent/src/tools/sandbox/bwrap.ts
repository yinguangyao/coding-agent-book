/**
 * Linux `bwrap`（bubblewrap）后端。
 *
 * `bwrap` 用 Linux user namespace 包住子进程，在不要 root 的前提下做 chroot-like
 * 隔离。Ubuntu/Debian: `apt install bubblewrap`；Fedora: `dnf install bubblewrap`。
 *
 * 默认策略（与 sandbox-exec 对齐）：
 *   - 只读绑定系统路径：/usr /bin /lib /lib64 /etc
 *   - 读写绑定：cwd 本身、/tmp
 *   - 屏蔽：~/.ssh 等敏感目录（直接不 bind）
 *   - 禁网：--unshare-net（默认）
 *   - 独立 pid / uts，保留 user namespace
 */

import { spawn_collect, command_exists } from "../sandbox";
import type { SandboxRunner, SandboxRunOptions, SandboxRunResult } from "../sandbox";

export interface BwrapOptions {
	/** 允许网络（默认禁）*/
	allow_network?: boolean;
	/** 额外只读绑定 */
	extra_ro_binds?: string[];
	/** 额外读写绑定 */
	extra_rw_binds?: string[];
}

export class BwrapRunner implements SandboxRunner {
	readonly backend = "bwrap";

	constructor(private readonly opts: BwrapOptions = {}) {}

	async isAvailable(): Promise<boolean> {
		if (process.platform !== "linux") return false;
		return command_exists("bwrap");
	}

	async run(opts: SandboxRunOptions): Promise<SandboxRunResult> {
		const argv: string[] = [
			"bwrap",
			"--die-with-parent",
			"--unshare-user",
			"--unshare-pid",
			"--unshare-uts",
			"--unshare-ipc",
			"--ro-bind", "/usr", "/usr",
			"--ro-bind", "/bin", "/bin",
			"--ro-bind", "/lib", "/lib",
			"--ro-bind-try", "/lib64", "/lib64",
			"--ro-bind", "/etc", "/etc",
			"--dev", "/dev",
			"--proc", "/proc",
			"--tmpfs", "/tmp",
			"--bind", opts.cwd, opts.cwd,
			"--chdir", opts.cwd,
			"--setenv", "HOME", "/tmp",
		];

		if (!this.opts.allow_network) {
			argv.splice(1, 0, "--unshare-net");
		}

		for (const p of this.opts.extra_ro_binds ?? []) {
			argv.push("--ro-bind", p, p);
		}
		for (const p of this.opts.extra_rw_binds ?? []) {
			argv.push("--bind", p, p);
		}

		argv.push("sh", "-c", opts.command);
		return spawn_collect(argv, opts, this.backend);
	}
}
