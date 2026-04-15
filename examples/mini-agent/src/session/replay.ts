/**
 * Session 重放 —— 把一串 JSONL entries 还原成 agentLoop 需要的 history 数组。
 *
 * 协议要点（contracts/session-jsonl.md）：
 *   - message → 直接进 history
 *   - model_change → 记录当前 model；不进 history，但返回给调用方以便决定当前模型
 *   - compaction → 在重放到 dropped_range 时，把被删区间替换成一条 system 摘要消息
 *   - fork → 只出现在子 session 首条。外层在调用 replay 前要先 replay 父 session 到 fork_at
 *   - custom → 忽略（仅对 hook 可见）
 *   - 未知 kind → 忽略（前向兼容）
 */

import type { AgentMessage, SessionEntry } from "../types";

export interface ReplayResult {
	messages: AgentMessage[];
	/** 最后一次 model_change 的目标模型；无则 undefined */
	last_model?: string;
}

interface Compaction {
	summary: string;
	read_files: string[];
	edited_files: string[];
	from_id: string;
	to_id: string;
}

export function replay(entries: SessionEntry[]): ReplayResult {
	// 先扫一遍拿出所有 compaction，建立 {被替换的消息 id → 用哪个摘要替代}
	const compactions: Compaction[] = [];
	for (const e of entries) {
		if (e.kind === "compaction") {
			compactions.push({
				summary: e.summary,
				read_files: e.read_files,
				edited_files: e.edited_files,
				from_id: e.dropped_range[0],
				to_id: e.dropped_range[1],
			});
		}
	}

	const dropped_ids = new Set<string>();
	const insertion_points = new Map<string, Compaction>();
	// 预计算每个 compaction 的 dropped 区间——需要拿到顺序，但 compaction entry
	// 只存首尾 id。重放消息时按顺序推进，命中 from_id 前后插 system 摘要并跳过中间。
	for (const c of compactions) insertion_points.set(c.from_id, c);

	const out: AgentMessage[] = [];
	let last_model: string | undefined;
	let suppress_until: string | null = null;

	for (const e of entries) {
		if (e.kind === "message") {
			const id = e.msg.id;
			if (suppress_until) {
				dropped_ids.add(id);
				if (id === suppress_until) suppress_until = null;
				continue;
			}
			const c = insertion_points.get(id);
			if (c) {
				// 插入摘要并开始压制
				out.push({
					id: `${id}_compact`,
					role: "system",
					content: formatCompactionSummary(c),
					ts: e.ts,
				});
				dropped_ids.add(id);
				if (c.from_id !== c.to_id) suppress_until = c.to_id;
				continue;
			}
			out.push(e.msg);
		} else if (e.kind === "model_change") {
			last_model = e.to;
		}
		// compaction / fork / custom / unknown → 不进 history
	}

	return { messages: out, last_model };
}

function formatCompactionSummary(c: Compaction): string {
	const parts = [
		"<compacted_context>",
		c.summary.trim(),
	];
	if (c.read_files.length) parts.push(`recent_read: ${c.read_files.join(", ")}`);
	if (c.edited_files.length) parts.push(`recent_edited: ${c.edited_files.join(", ")}`);
	parts.push("</compacted_context>");
	return parts.join("\n");
}
