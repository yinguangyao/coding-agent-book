/**
 * macOS `sandbox-exec` 后端。
 *
 * 系统自带（`/usr/bin/sandbox-exec`），用 SBPL profile 限定子进程能做什么。
 * Apple 官方已在 man 上把 sandbox-exec 标为 deprecated，但到 macOS 14 仍然可用且
 * 没有官方替代物（Apple 建议走 App Sandbox / Seatbelt API），所以教学场景保留。
 *
 * profile 思路（默认"读写受限 + 禁网"）：
 *   - 默认 deny
 *   - 允许：进程基本操作、读系统路径、读写 cwd 及其子目录、读写 /tmp
 *   - 禁止：~/.ssh / ~/.aws / ~/.config（凭证）、network-outbound（先断网再说）
 *   - 读者要放宽由自己改 profile（第 8 章坑里提醒）
 */

import { spawn_collect, command_exists } from "../sandbox";
import type { SandboxRunner, SandboxRunOptions, SandboxRunResult } from "../sandbox";

const DEFAULT_PROFILE = (cwd: string): string => `
(version 1)
(deny default)
(allow process-fork)
(allow process-exec)
(allow signal (target self))
(allow sysctl-read)
(allow mach-lookup)

;; 系统只读路径
(allow file-read*
  (subpath "/usr")
  (subpath "/bin")
  (subpath "/sbin")
  (subpath "/System")
  (subpath "/Library")
  (subpath "/private/etc")
  (subpath "/private/var/db/timezone")
  (subpath "/dev")
  (literal "/"))

;; cwd 及 /tmp 允许读写
(allow file-read* file-write*
  (subpath "${cwd}")
  (subpath "/tmp")
  (subpath "/private/tmp")
  (subpath "/private/var/folders"))

;; 明确禁止敏感目录（即使父规则放开也拦住）
(deny file-read*
  (subpath (string-append (param "HOME") "/.ssh"))
  (subpath (string-append (param "HOME") "/.aws"))
  (subpath (string-append (param "HOME") "/.config"))
  (subpath (string-append (param "HOME") "/.gnupg")))

;; 默认不让联网。要放开读者自己改或用 --unsafe-bash
(deny network*)
`;

export class SandboxExecRunner implements SandboxRunner {
	readonly backend = "sandbox-exec";

	constructor(private readonly profile?: (cwd: string) => string) {}

	async isAvailable(): Promise<boolean> {
		if (process.platform !== "darwin") return false;
		return command_exists("sandbox-exec");
	}

	async run(opts: SandboxRunOptions): Promise<SandboxRunResult> {
		const profile = (this.profile ?? DEFAULT_PROFILE)(opts.cwd);
		// sandbox-exec -p <profile> sh -c <command>
		// -D HOME=... 让 profile 里的 (param "HOME") 能解析
		const argv = [
			"sandbox-exec",
			"-D",
			`HOME=${opts.env.HOME ?? ""}`,
			"-p",
			profile,
			"sh",
			"-c",
			opts.command,
		];
		return spawn_collect(argv, opts, this.backend);
	}
}
