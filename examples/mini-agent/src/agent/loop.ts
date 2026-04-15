/**
 * Agent loop 骨架 —— turn-based：
 *
 *   1. 把 user 消息塞进历史
 *   2. 向 provider 发请求，流式收 delta
 *   3. 聚合成 assistant 消息
 *   4. 如果没有 tool_calls → turn 结束
 *   5. 否则执行每个 tool_call，把 tool result 追加进历史
 *   6. 回到步骤 2，最多 MAX_STEPS 轮
 *
 * loop 本身**不渲染**，产出事件流给调用方（见 events.ts）。
 * 也**不做权限检查 / 沙箱**——那些通过 ToolDefinition.execute 内部或 hook（第 12 章）实现。
 */

import { aggregateStream } from "../provider/aggregate";
import type { LlmClient, LlmMessage } from "../provider/types";
import type { AgentMessage, ToolContext, ToolResult } from "../types";
import type { PermissionChecker } from "../tools/permission";
import type { ToolRegistry } from "../tools/registry";
import type { AgentEvent } from "./events";
import type { HookRunner, HookSessionApi } from "./hooks";

const MAX_STEPS = 20;

export interface AgentLoopOptions {
	client: LlmClient & {
		chatStream: (req: Parameters<LlmClient["chat"]>[0]) => AsyncIterable<import("../provider/stream").ChatStreamDelta>;
	};
	model: string;
	tools: ToolRegistry;
	/** 预设历史（例如系统 prompt、之前的对话）。loop 会往这里 push 新消息 */
	history: AgentMessage[];
	/** 当前用户输入 */
	user_input: string;
	/** 每个工具 execute 时共享的 ctx */
	tool_ctx_factory: (call_id: string) => ToolContext;
	/** 可选权限检查器；当工具 needs_permission 时调用 */
	permission?: PermissionChecker;
	/**
	 * 第 9 章引入：每轮 provider 请求前重新拼 system prompt。
	 * 返回 null 表示不注入 system 消息（老路径兼容）。
	 */
	build_system_prompt?: () => string | null;
	/**
	 * 第 11 章引入：每轮 provider 请求前调一次，让 caller 有机会压缩 history。
	 * caller 应当**原地**修改 history 数组（或通过 mutation 同等效果）。
	 * 返回 true 表示发生了压缩，loop 不需要额外动作但会触发一个 compaction_applied 事件。
	 */
	maybe_compact?: () => Promise<boolean>;
	/**
	 * 第 12 章引入：tool_call 前后插入的 HookRunner。
	 * 未提供时不走 hook 路径（老测试兼容）。
	 */
	hooks?: HookRunner;
	/** 提供给 hook 的 session api；hooks 非空时必须一并传 */
	hook_session?: HookSessionApi;
}

export async function* agentLoop(opts: AgentLoopOptions): AsyncIterable<AgentEvent> {
	const { client, model, tools, history, tool_ctx_factory } = opts;
	const user_msg: AgentMessage = {
		id: newId(),
		role: "user",
		content: opts.user_input,
		ts: Date.now(),
	};
	history.push(user_msg);
	yield { kind: "turn_start", user_message: user_msg };

	for (let step = 0; step < MAX_STEPS; step++) {
		if (opts.maybe_compact) {
			const did = await opts.maybe_compact();
			if (did) yield { kind: "compaction_applied" };
		}
		const specs = tools.to_llm_specs();
		const llm_messages: LlmMessage[] = [];
		const system_text = opts.build_system_prompt?.() ?? null;
		if (system_text) llm_messages.push({ role: "system", content: system_text });
		for (const m of history) llm_messages.push(toLlmMessage(m));

		let delta_buf = "";
		const stream = client.chatStream({ model, messages: llm_messages, tools: specs });
		const aggregated = await aggregateStream(stream, (chunk) => {
			delta_buf += chunk;
		});
		// 一次性 yield 聚合好的 content deltas，避免每个小 chunk 一 yield 堵塞
		if (delta_buf) yield { kind: "message_delta", text: delta_buf };

		const assistant_msg: AgentMessage = {
			id: newId(),
			role: "assistant",
			content: aggregated.content,
			tool_calls: aggregated.tool_calls,
			ts: Date.now(),
		};
		history.push(assistant_msg);
		yield { kind: "message_complete", message: assistant_msg };

		if (!aggregated.tool_calls || aggregated.tool_calls.length === 0) {
			yield { kind: "turn_end", reason: "stop" };
			return;
		}

		for (const call of aggregated.tool_calls) {
			yield { kind: "tool_call_start", call };
			const tool = tools.get(call.function.name);
			let result: ToolResult;
			if (!tool) {
				result = {
					ok: false,
					content: `未注册的工具: ${call.function.name}`,
				};
			} else {
				try {
					const args_raw = call.function.arguments ? JSON.parse(call.function.arguments) : {};
					let args = tool.parameters.parse(args_raw);

					// before_tool_call hook（可改 args / reject）
					if (opts.hooks && opts.hook_session) {
						const base = {
							tool_name: tool.name,
							args,
							session_id: tool_ctx_factory(call.id).session_id,
							call_id: call.id,
						};
						const decision = await opts.hooks.runBefore(base, opts.hook_session);
						if ("reject" in decision) {
							result = { ok: false, content: `[hook rejected] ${decision.reject}` };
							yield { kind: "tool_result", call, result };
							history.push({
								id: newId(),
								role: "tool",
								tool_call_id: call.id,
								name: call.function.name,
								content: result.content,
								ts: Date.now(),
							});
							continue;
						}
						// 重新校验被 hook 改写的 args
						args = tool.parameters.parse(decision.args);
					}

					// 权限检查（needs_permission 的工具）
					if (tool.needs_permission && opts.permission) {
						const decision = await opts.permission.check(tool.name, args);
						if (decision === "deny") {
							result = { ok: false, content: "用户拒绝了该工具调用" };
							yield { kind: "tool_result", call, result };
							history.push({
								id: newId(),
								role: "tool",
								tool_call_id: call.id,
								name: call.function.name,
								content: result.content,
								ts: Date.now(),
							});
							continue;
						}
					}

					const ctx = tool_ctx_factory(call.id);
					result = await tool.execute(args, ctx);

					// after_tool_call hook（可改 result）
					if (opts.hooks && opts.hook_session) {
						const base = {
							tool_name: tool.name,
							args,
							result,
							session_id: ctx.session_id,
							call_id: call.id,
						};
						const out = await opts.hooks.runAfter(base, opts.hook_session);
						result = out.result;
					}
				} catch (err) {
					result = {
						ok: false,
						content: err instanceof Error ? err.message : String(err),
					};
				}
			}

			yield { kind: "tool_result", call, result };

			history.push({
				id: newId(),
				role: "tool",
				tool_call_id: call.id,
				name: call.function.name,
				content: result.content,
				ts: Date.now(),
			});
		}
	}

	yield { kind: "turn_end", reason: "max_steps" };
}

function toLlmMessage(m: AgentMessage): LlmMessage {
	return {
		role: m.role,
		content: m.content,
		tool_calls: m.tool_calls,
		tool_call_id: m.tool_call_id,
		name: m.name,
	};
}

let _id = 0;
function newId(): string {
	return `m_${Date.now().toString(36)}_${(_id++).toString(36)}`;
}
