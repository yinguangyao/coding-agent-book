/**
 * 共享类型定义 — 全书贯穿。
 *
 * 设计原则：字段名与磁盘 JSON 保持一致（snake_case），避免运行时/持久化两套命名。
 * 对应 spec 产物：`specs/001-coding-agent-booklet/data-model.md`
 */

// ----- Agent 消息 -----

export type MessageRole = "user" | "assistant" | "tool" | "system";

export interface ToolCall {
	id: string;
	type: "function";
	function: {
		name: string;
		/** JSON 字符串；由工具层解析并 zod 校验 */
		arguments: string;
	};
}

export interface AgentMessage {
	id: string;
	role: MessageRole;
	content: string | null;
	tool_calls?: ToolCall[];
	tool_call_id?: string;
	name?: string;
	ts: number;
}

// ----- 会话持久化 entry -----

export type SessionEntry =
	| { kind: "message"; ts: number; msg: AgentMessage }
	| { kind: "model_change"; ts: number; from: string; to: string }
	| {
			kind: "compaction";
			ts: number;
			summary: string;
			read_files: string[];
			edited_files: string[];
			dropped_range: [string, string];
	  }
	| {
			kind: "fork";
			ts: number;
			parent_session_id: string;
			fork_at_message_id: string;
	  }
	| { kind: "custom"; ts: number; name: string; data: unknown };

// ----- 工具 -----

export interface ToolMetadata {
	file_read?: string;
	file_written?: string;
	truncated?: boolean;
	bytes?: number;
}

export interface ToolResult {
	ok: boolean;
	content: string;
	display?: string;
	metadata?: ToolMetadata;
}

export interface ToolContext {
	cwd: string;
	session_id: string;
	abort_signal: AbortSignal;
	logger: {
		info: (msg: string) => void;
		warn: (msg: string) => void;
		error: (msg: string) => void;
	};
	on_progress: (chunk: string) => void;
	/** 第 8 章引入：bash 工具的执行后端。未提供则 bash 会走 passthrough + warn。*/
	sandbox?: import("./tools/sandbox").SandboxRunner;
}

// `ToolDefinition` 使用 zod schema，在 tools/registry.ts 中定义，避免在此引入 zod 循环依赖。

// ----- Skill -----

export interface Skill {
	name: string;
	description: string;
	file_path: string;
	base_dir: string;
	disabled: boolean;
}

// ----- Hook 事件 -----

export interface BeforeToolCallEvent {
	kind: "before_tool_call";
	tool_name: string;
	args: unknown;
	session_id: string;
	call_id: string;
}

export interface AfterToolCallEvent {
	kind: "after_tool_call";
	tool_name: string;
	args: unknown;
	result: ToolResult;
	session_id: string;
	call_id: string;
}

export type HookEvent = BeforeToolCallEvent | AfterToolCallEvent;
