/**
 * Docker 后端。
 *
 * 跨平台兜底：只要机器上有 docker daemon 就能用。代价是启动慢（秒级）、
 * 文件挂载语义要理清（cwd → /workspace）。
 *
 * 默认策略：
 *   - 镜像：`alpine:3.20`（读者可改）—— 小、快、带 sh/coreutils
 *   - 挂载：cwd → /workspace（rw），workdir = /workspace
 *   - 网络：`--network=none` 默认断网
 *   - 资源：`--memory=512m --pids-limit=128` 防 fork 炸弹
 *   - `--rm` 用完即删；`-i` 关闭 tty 以免交互挂起
 */

import { spawn_collect, command_exists } from "../sandbox";
import type { SandboxRunner, SandboxRunOptions, SandboxRunResult } from "../sandbox";

export interface DockerOptions {
	image?: string;
	allow_network?: boolean;
	memory?: string;
	pids_limit?: number;
}

export class DockerRunner implements SandboxRunner {
	readonly backend = "docker";

	constructor(private readonly opts: DockerOptions = {}) {}

	async isAvailable(): Promise<boolean> {
		if (!(await command_exists("docker"))) return false;
		// docker 存在不代表 daemon 跑着。快速 ping。
		try {
			const proc = Bun.spawn({
				cmd: ["docker", "info"],
				stdout: "ignore",
				stderr: "ignore",
			});
			const exit = await proc.exited;
			return exit === 0;
		} catch {
			return false;
		}
	}

	async run(opts: SandboxRunOptions): Promise<SandboxRunResult> {
		const image = this.opts.image ?? "alpine:3.20";
		const argv: string[] = [
			"docker",
			"run",
			"--rm",
			"-i",
			"--memory", this.opts.memory ?? "512m",
			"--pids-limit", String(this.opts.pids_limit ?? 128),
			"-v", `${opts.cwd}:/workspace`,
			"-w", "/workspace",
		];
		if (!this.opts.allow_network) argv.push("--network", "none");

		// 传过滤过的 env（filter_env 已在调用方做过）
		for (const [k, v] of Object.entries(opts.env)) {
			// docker -e 只复制键名，值从宿主当前进程环境读——但我们已经过滤过，
			// 直接 -e KEY=VALUE 更稳。
			argv.push("-e", `${k}=${v}`);
		}

		argv.push(image, "sh", "-c", opts.command);
		// Docker 进程自己的 cwd 无所谓，工作目录在容器内。
		return spawn_collect(argv, { ...opts, cwd: process.cwd() }, this.backend);
	}
}
