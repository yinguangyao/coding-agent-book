/**
 * Hook / Extension 接口。
 *
 * 契约：`specs/001-coding-agent-booklet/contracts/hook-api.md`
 *
 * 两个事件，刻意最小：
 *   before_tool_call → 可改 args，可 reject
 *   after_tool_call  → 可改 result
 *
 * pi-mono 的 extension 系统有 25+ 事件。mini-agent 只取这俩，够读者理解"扩展点"的心智，
 * 其余事件留给读者自己按同一套 runner 模型加。
 */

import type { SessionEntry, ToolResult } from "../types";

export interface BeforeToolCallEvent {
	tool_name: string;
	args: unknown;
	session_id: string;
	call_id: string;
	/** 让 hook 写 kind:"custom" entry（审计 / 跨 hook 通信）*/
	session: HookSessionApi;
}

export interface AfterToolCallEvent extends BeforeToolCallEvent {
	result: ToolResult;
}

export interface HookSessionApi {
	emit_custom: (name: string, data: unknown) => void;
}

export type BeforeToolCallReturn = void | undefined | { args?: unknown; reject?: string };
export type AfterToolCallReturn = void | undefined | { result?: ToolResult };

export interface Hook {
	name: string;
	before_tool_call?: (event: BeforeToolCallEvent) => BeforeToolCallReturn | Promise<BeforeToolCallReturn>;
	after_tool_call?: (event: AfterToolCallEvent) => AfterToolCallReturn | Promise<AfterToolCallReturn>;
}

/**
 * Hook runner —— 串联多个 hook，保持契约：
 *   before：顺序执行；任一 reject 立即短路；args 改写累积
 *   after ：顺序执行；result 替换累积；无短路
 */
export class HookRunner {
	constructor(private readonly hooks: Hook[]) {}

	get count(): number {
		return this.hooks.length;
	}

	names(): string[] {
		return this.hooks.map((h) => h.name);
	}

	async runBefore(
		base: Omit<BeforeToolCallEvent, "session">,
		session: HookSessionApi,
	): Promise<{ args: unknown } | { reject: string }> {
		let args = base.args;
		for (const h of this.hooks) {
			if (!h.before_tool_call) continue;
			const out = (await h.before_tool_call({ ...base, args, session })) ?? undefined;
			if (!out) continue;
			if (out.reject !== undefined) return { reject: out.reject };
			if (out.args !== undefined) args = out.args;
		}
		return { args };
	}

	async runAfter(
		base: Omit<AfterToolCallEvent, "session">,
		session: HookSessionApi,
	): Promise<{ result: ToolResult }> {
		let result = base.result;
		for (const h of this.hooks) {
			if (!h.after_tool_call) continue;
			const out = (await h.after_tool_call({ ...base, result, session })) ?? undefined;
			if (!out) continue;
			if (out.result !== undefined) result = out.result;
		}
		return { result };
	}
}

/** 产生一个把每次 emit_custom 都 append 到 store 的 HookSessionApi */
export function makeHookSessionApi(
	session_id: string,
	emit: (entry: Extract<SessionEntry, { kind: "custom" }>) => void,
): HookSessionApi {
	return {
		emit_custom(name, data) {
			emit({ kind: "custom", ts: Date.now(), name, data });
		},
	};
}
