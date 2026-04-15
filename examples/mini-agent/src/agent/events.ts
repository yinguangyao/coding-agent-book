/**
 * Agent loop 产生的事件类型。
 *
 * 设计动机：loop 的消费方（CLI、TUI、JSON RPC）对"应该渲染什么"有不同偏好。
 * 我们不把渲染写死在 loop 里，而是把 loop 产出"事件流"，让消费方自行决定呈现。
 *
 * 事件体量刻意保持克制（比 pi-mono 的 25+ 事件小一半）。后续需要细粒度时可扩。
 */

import type { AgentMessage, ToolCall, ToolResult } from "../types";

export type AgentEvent =
	/** 一整轮 user→final assistant 的开始 */
	| { kind: "turn_start"; user_message: AgentMessage }
	/** 模型文本增量；UI 用于打字机渲染 */
	| { kind: "message_delta"; text: string }
	/** 模型完整消息（assistant，可能带 tool_calls） */
	| { kind: "message_complete"; message: AgentMessage }
	/** 工具开始执行 */
	| { kind: "tool_call_start"; call: ToolCall }
	/** 工具执行结束，带结果 */
	| { kind: "tool_result"; call: ToolCall; result: ToolResult }
	/** 一整轮结束 */
	| { kind: "turn_end"; reason: "stop" | "max_steps" | "error"; error?: Error }
	/** 第 11 章：一次自动压缩已发生（调用方已原地改了 history）*/
	| { kind: "compaction_applied" };
