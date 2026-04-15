/**
 * 会话 JSONL 文件的测试辅助 —— 读、解析、按 kind 过滤。
 * 真实读写实现会在第 10 章写入 `src/session/store.ts`；此处先提供测试侧的纯工具。
 */

import { readFileSync } from "fs";
import type { SessionEntry } from "../../src/types";

export function parseSessionFile(path: string): SessionEntry[] {
	const raw = readFileSync(path, "utf-8");
	return parseSessionText(raw);
}

export function parseSessionText(text: string): SessionEntry[] {
	const lines = text.split("\n");
	const out: SessionEntry[] = [];
	for (const line of lines) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line) as SessionEntry);
		} catch {
			// 按契约：最后一行不完整 → 丢弃
		}
	}
	return out;
}

export function filterByKind<K extends SessionEntry["kind"]>(
	entries: SessionEntry[],
	kind: K,
): Extract<SessionEntry, { kind: K }>[] {
	return entries.filter((e): e is Extract<SessionEntry, { kind: K }> => e.kind === kind);
}

export function serializeEntry(entry: SessionEntry): string {
	return `${JSON.stringify(entry)}\n`;
}
