/**
 * Session 索引。
 *
 * `<MINI_AGENT_HOME>/sessions/index.json` 记录每个 session 的元信息，
 * 用来快速给 `--list` / `/resume` 用——不想每次都扫 JSONL 的第一条消息。
 *
 * 设计：索引是**派生数据**；如果丢了可以从所有 .jsonl 重建（本章不写重建工具，
 * 作为作业留给读者）。因此不加锁、不走 advisory——读时容忍字段不全。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "fs";
import { basename, dirname, join } from "path";
import { getSessionIndexPath, getSessionsDir } from "../config/paths";
import type { SessionEntry } from "../types";
import { sessionFilePath } from "./store";

export interface SessionIndexEntry {
	id: string;
	created_at: number;
	updated_at: number;
	model?: string;
	/** 第一条 user 消息前 80 字符，方便 --list 直观 */
	title?: string;
	parent_session_id?: string;
}

interface IndexFile {
	version: 1;
	sessions: Record<string, SessionIndexEntry>;
}

function emptyIndex(): IndexFile {
	return { version: 1, sessions: {} };
}

export function loadIndex(path: string = getSessionIndexPath()): IndexFile {
	if (!existsSync(path)) return emptyIndex();
	try {
		const raw = JSON.parse(readFileSync(path, "utf-8"));
		if (raw && raw.version === 1 && raw.sessions) return raw as IndexFile;
	} catch {}
	return emptyIndex();
}

export function saveIndex(idx: IndexFile, path: string = getSessionIndexPath()): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, JSON.stringify(idx, null, 2), "utf-8");
}

export function upsertIndex(
	session_id: string,
	patch: Partial<Omit<SessionIndexEntry, "id">>,
	path: string = getSessionIndexPath(),
): void {
	const idx = loadIndex(path);
	const prev = idx.sessions[session_id];
	idx.sessions[session_id] = {
		...(prev ?? { id: session_id, created_at: Date.now(), updated_at: Date.now() }),
		...patch,
		id: session_id,
		updated_at: Date.now(),
	};
	saveIndex(idx, path);
}

export function listSessions(path: string = getSessionIndexPath()): SessionIndexEntry[] {
	const idx = loadIndex(path);
	return Object.values(idx.sessions).sort((a, b) => b.updated_at - a.updated_at);
}

/**
 * 从单个 session 文件派生出索引条目（用于重建索引 / 首次写入时刷一条）。
 * 不改文件本身。
 */
export function deriveEntryFromFile(session_id: string, dir: string = getSessionsDir()): SessionIndexEntry | null {
	const file = sessionFilePath(session_id, dir);
	if (!existsSync(file)) return null;
	const entries = parseJsonl(readFileSync(file, "utf-8"));
	if (entries.length === 0) return null;
	const first = entries[0];
	let title: string | undefined;
	let parent: string | undefined;
	for (const e of entries) {
		if (e.kind === "message" && e.msg.role === "user" && typeof e.msg.content === "string" && !title) {
			title = e.msg.content.slice(0, 80);
		}
		if (e.kind === "fork") parent = e.parent_session_id;
	}
	return {
		id: session_id,
		created_at: first!.ts,
		updated_at: entries[entries.length - 1]!.ts,
		title,
		parent_session_id: parent,
	};
}

function parseJsonl(text: string): SessionEntry[] {
	const out: SessionEntry[] = [];
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line) as SessionEntry);
		} catch {}
	}
	return out;
}

/**
 * 扫描 sessions 目录，把所有 .jsonl 文件重建到索引（丢失/损坏恢复用）。
 */
export function rebuildIndex(dir: string = getSessionsDir(), index_path: string = getSessionIndexPath()): number {
	if (!existsSync(dir)) return 0;
	const idx = emptyIndex();
	let count = 0;
	for (const f of readdirSync(dir)) {
		if (!f.endsWith(".jsonl")) continue;
		const id = basename(f, ".jsonl");
		const entry = deriveEntryFromFile(id, dir);
		if (entry) {
			idx.sessions[id] = entry;
			count++;
		}
	}
	saveIndex(idx, index_path);
	return count;
}
