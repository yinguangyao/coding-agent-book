/**
 * 权限确认 —— 当工具的 `needs_permission: true` 时，loop 调 PermissionChecker 决定放行还是拒绝。
 *
 * 三态返回：allow_once / allow_always / deny
 * 超时 60s → 视为 deny
 *
 * 默认实现：CLI 走 readline 问 y/n/a；测试可注入静默策略。
 */

export type PermissionDecision = "allow_once" | "allow_always" | "deny";

export interface PermissionChecker {
	check(tool_name: string, args: unknown): Promise<PermissionDecision>;
}

/** 程序内进程级缓存：同一次 mini-agent 启动期间内 "always" 不再问 */
export class InMemoryPermissionState {
	private readonly always = new Set<string>();
	private readonly denied = new Set<string>();

	is_always_allowed(tool: string): boolean {
		return this.always.has(tool);
	}
	is_always_denied(tool: string): boolean {
		return this.denied.has(tool);
	}
	mark_always_allowed(tool: string): void {
		this.always.add(tool);
	}
	mark_always_denied(tool: string): void {
		this.denied.add(tool);
	}
}

/** 静默策略：用于测试 / 非交互场景 */
export class StaticPermissionChecker implements PermissionChecker {
	constructor(private readonly decision: PermissionDecision) {}
	async check(_tool_name: string, _args: unknown): Promise<PermissionDecision> {
		return this.decision;
	}
}

/** 基于 readline 的 stdin 询问 */
export class StdinPermissionChecker implements PermissionChecker {
	constructor(
		private readonly state: InMemoryPermissionState,
		private readonly auto_allow: ReadonlySet<string>,
		private readonly auto_deny: ReadonlySet<string>,
		private readonly prompt: (question: string) => Promise<string>,
		private readonly timeout_ms = 60_000,
	) {}

	async check(tool_name: string, args: unknown): Promise<PermissionDecision> {
		if (this.auto_allow.has(tool_name) || this.state.is_always_allowed(tool_name)) {
			return "allow_once";
		}
		if (this.auto_deny.has(tool_name) || this.state.is_always_denied(tool_name)) {
			return "deny";
		}

		const args_str = truncate(JSON.stringify(args), 200);
		const question = `\n[权限] 调用 ${tool_name}(${args_str})？(y/n/a=本次启动后续放行) `;

		const answer = await Promise.race([
			this.prompt(question),
			new Promise<string>((resolve) => setTimeout(() => resolve("n"), this.timeout_ms)),
		]);

		const trimmed = answer.trim().toLowerCase();
		if (trimmed === "y" || trimmed === "yes") return "allow_once";
		if (trimmed === "a" || trimmed === "always") {
			this.state.mark_always_allowed(tool_name);
			return "allow_always";
		}
		return "deny";
	}
}

function truncate(s: string, max: number): string {
	return s.length <= max ? s : `${s.slice(0, max - 3)}...`;
}
