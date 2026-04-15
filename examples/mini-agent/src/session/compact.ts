/**
 * 上下文压缩 —— 把一段老消息揉成一条 system 摘要。
 *
 * 何时触发（research.md §6）：
 *   当前 history token ≥ context_window × threshold（默认 0.7）
 *
 * 做什么：
 *   1. 保留最近 keep_tail 条消息（默认 8）
 *   2. 把前面的 head 让模型生成一段 summary
 *   3. 扫 head 里的 tool_result.metadata，攒出 read_files / edited_files（更结构化，模型比自由文本更会用）
 *   4. 向 SessionStore append `kind:"compaction"` entry
 *   5. 原地把 history 改成 `[summary_msg, ...tail]`
 *
 * **不删** jsonl 里的老消息 —— 那是永久记录。下一次 replay 走的是
 * compaction 协议：遇到 compaction entry 就把 dropped_range 里的
 * message 替换成摘要消息。
 */

import type { LlmClient } from "../provider/types";
import type { AgentMessage, SessionEntry } from "../types";
import type { SessionStore } from "./store";
import { estimateHistoryTokens } from "./tokens";

export interface CompactOptions {
	/** 估算上下文窗口（token 单位）—— 不同模型不同，cli 层传 */
	context_window: number;
	/** 触发阈值，默认 0.7 */
	threshold?: number;
	/** 保留尾部多少条消息不压，默认 8 */
	keep_tail?: number;
	/** 强制压缩（/compact 手动触发用）*/
	force?: boolean;
}

export interface CompactionHints {
	read_files: string[];
	edited_files: string[];
}

export function shouldCompact(history: AgentMessage[], opts: CompactOptions): boolean {
	if (opts.force) return true;
	const threshold = opts.threshold ?? 0.7;
	const budget = opts.context_window * threshold;
	return estimateHistoryTokens(history) >= budget;
}

/**
 * 扫 assistant 触发的 tool_calls + 紧随的 tool 消息（带 metadata）攒文件集合。
 * 我们把元数据写在 tool 消息的 `name`/`content` 里是不够的 —— metadata 来自
 * ToolResult，不进 AgentMessage。这里扫的是 "name + content hint"，
 * 保守启发式：第 6 章 read/write/edit 的 content 里都会有原文路径 / "wrote to <path>"。
 *
 * 更强的实现是在 agentLoop 里把 metadata 存到 AgentMessage 上——本章不改 schema，
 * 留作业。
 */
export function collectFileHints(history: AgentMessage[]): CompactionHints {
	const read = new Set<string>();
	const edited = new Set<string>();
	for (const m of history) {
		if (m.role !== "tool") continue;
		const name = m.name ?? "";
		const content = m.content ?? "";
		// 粗提取：content 第一行通常是 `$ cmd` 或 `<path>` 风格
		const path = extractPath(content);
		if (!path) continue;
		if (name === "read" || name === "grep" || name === "glob" || name === "ls") read.add(path);
		if (name === "write" || name === "edit") edited.add(path);
	}
	return { read_files: [...read], edited_files: [...edited] };
}

function extractPath(content: string): string | null {
	// 匹配第一个形似 /abs/path 或 relative/path.ext 的字符串
	const m = content.match(/(^|\s)((?:\/|\.{0,2}\/)[\w./-]+\.[A-Za-z0-9]+)/);
	return m ? m[2]! : null;
}

export interface CompactResult {
	/** 替换后的新 history（调用方覆盖自己的数组）*/
	new_history: AgentMessage[];
	/** 落盘的 compaction entry，供 caller 写入 store */
	entry: Extract<SessionEntry, { kind: "compaction" }>;
}

export async function compact(
	history: AgentMessage[],
	client: LlmClient,
	model: string,
	opts: CompactOptions & { store?: SessionStore },
): Promise<CompactResult> {
	const keep = opts.keep_tail ?? 8;
	if (history.length <= keep) {
		throw new Error(`nothing to compact: history length ${history.length} ≤ keep_tail ${keep}`);
	}

	const head = history.slice(0, history.length - keep);
	const tail = history.slice(history.length - keep);

	const summary = await summarize(head, client, model);
	const hints = collectFileHints(head);

	const first_id = head[0]!.id;
	const last_id = head[head.length - 1]!.id;

	const entry: Extract<SessionEntry, { kind: "compaction" }> = {
		kind: "compaction",
		ts: Date.now(),
		summary,
		read_files: hints.read_files,
		edited_files: hints.edited_files,
		dropped_range: [first_id, last_id],
	};

	if (opts.store) opts.store.append(entry);

	const summary_msg: AgentMessage = {
		id: `${first_id}_compact`,
		role: "system",
		content: formatSummary(summary, hints),
		ts: entry.ts,
	};
	return { new_history: [summary_msg, ...tail], entry };
}

function formatSummary(summary: string, hints: CompactionHints): string {
	const parts = ["<compacted_context>", summary.trim()];
	if (hints.read_files.length) parts.push(`recent_read: ${hints.read_files.join(", ")}`);
	if (hints.edited_files.length) parts.push(`recent_edited: ${hints.edited_files.join(", ")}`);
	parts.push("</compacted_context>");
	return parts.join("\n");
}

async function summarize(head: AgentMessage[], client: LlmClient, model: string): Promise<string> {
	const transcript = head
		.map((m) => `${m.role.toUpperCase()}: ${(m.content ?? "").slice(0, 2000)}`)
		.join("\n\n");
	const res = await client.chat({
		model,
		messages: [
			{
				role: "system",
				content:
					"你是一个会话压缩助手。用中文、不超过 300 字，把下面的对话摘要成：用户的目标、已做的决定、已读/已改的关键文件、遗留待办。直接产出摘要，不要前言。",
			},
			{ role: "user", content: transcript },
		],
	});
	return res.content ?? "(empty summary)";
}
