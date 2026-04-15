/**
 * 自动挑一个可用沙箱后端。
 *
 * 顺序（先平台原生、后跨平台、再裸跑）：
 *   macOS   → sandbox-exec → docker → passthrough
 *   Linux   → bwrap        → docker → passthrough
 *   其他    → docker → passthrough
 *
 * 未命中任何隔离后端时，`pickSandbox()` 会打一条 warn，并返回 passthrough。
 * 上层应据此决定是否坚持启用 `--unsafe-bash`（本章 bash.ts 的默认）。
 */

import { PassthroughSandbox } from "../sandbox";
import type { SandboxRunner } from "../sandbox";
import { BwrapRunner } from "./bwrap";
import { DockerRunner } from "./docker";
import { SandboxExecRunner } from "./sandbox-exec";

export interface PickSandboxOptions {
	/** 显式选一个，跳过探测 */
	force?: "sandbox-exec" | "bwrap" | "docker" | "passthrough";
	/** 默认走 console.warn；测试里可塞静默 */
	warn?: (msg: string) => void;
}

export async function pickSandbox(opts: PickSandboxOptions = {}): Promise<SandboxRunner> {
	const warn = opts.warn ?? console.warn;

	if (opts.force) {
		const r = buildForced(opts.force);
		if (!(await r.isAvailable()) && opts.force !== "passthrough") {
			warn(`[sandbox] force=${opts.force} 不可用，退回 passthrough（无隔离）`);
			return new PassthroughSandbox();
		}
		return r;
	}

	const candidates = orderForPlatform();
	for (const r of candidates) {
		if (await r.isAvailable()) return r;
	}

	warn(
		"[sandbox] 未检测到 sandbox-exec / bwrap / docker；退回 passthrough（无隔离）。建议装一个或加 --unsafe-bash 显式放行。",
	);
	return new PassthroughSandbox();
}

function orderForPlatform(): SandboxRunner[] {
	switch (process.platform) {
		case "darwin":
			return [new SandboxExecRunner(), new DockerRunner()];
		case "linux":
			return [new BwrapRunner(), new DockerRunner()];
		default:
			return [new DockerRunner()];
	}
}

function buildForced(name: NonNullable<PickSandboxOptions["force"]>): SandboxRunner {
	switch (name) {
		case "sandbox-exec":
			return new SandboxExecRunner();
		case "bwrap":
			return new BwrapRunner();
		case "docker":
			return new DockerRunner();
		case "passthrough":
			return new PassthroughSandbox();
	}
}
