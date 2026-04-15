/**
 * 会话持久化 —— append-only JSONL。
 *
 * 契约：`specs/001-coding-agent-booklet/contracts/session-jsonl.md`
 *   - 路径：<MINI_AGENT_HOME>/sessions/<session-id>.jsonl
 *   - 每 entry 独占一行，不含裸换行
 *   - 写时持 `.lock` 文件（advisory）——mtime > 10 分钟视为残留并清理
 *   - 最后一行可能不完整（崩溃），读者丢弃
 *
 * 本章只提供 append 能力；第 11 章压缩、第 12 章 hook `custom` entry 会复用。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { getSessionsDir } from "../config/paths";
import type { SessionEntry } from "../types";

const LOCK_STALE_MS = 10 * 60 * 1000;

export function sessionFilePath(session_id: string, dir = getSessionsDir()): string {
	return join(dir, `${session_id}.jsonl`);
}

function lockPath(file: string): string {
	return `${file}.lock`;
}

/** advisory lock —— 多进程场景下尽力而为，够教学用；生产可换真 flock */
function acquireLock(file: string): void {
	const lock = lockPath(file);
	if (existsSync(lock)) {
		const age = Date.now() - statSync(lock).mtimeMs;
		if (age > LOCK_STALE_MS) {
			try {
				unlinkSync(lock);
			} catch {}
		} else {
			throw new Error(`session file busy: lock held at ${lock}`);
		}
	}
	writeFileSync(lock, String(process.pid));
}

function releaseLock(file: string): void {
	try {
		unlinkSync(lockPath(file));
	} catch {}
}

export class SessionStore {
	private readonly file: string;

	constructor(
		public readonly session_id: string,
		dir: string = getSessionsDir(),
	) {
		mkdirSync(dir, { recursive: true });
		this.file = sessionFilePath(session_id, dir);
	}

	get filePath(): string {
		return this.file;
	}

	/** 单条追加。JSON.stringify 默认不含裸换行（字符串内 `\n` 被转义）*/
	append(entry: SessionEntry): void {
		acquireLock(this.file);
		try {
			// 同步 append 保证顺序；JSON.stringify 里的 `\n` 已被转义为 "\\n"，不会破行
			appendFileSync(this.file, JSON.stringify(entry) + "\n", "utf-8");
		} finally {
			releaseLock(this.file);
		}
	}

	/** 读取并解析；按契约丢弃最后一行不完整 entry */
	readAll(): SessionEntry[] {
		if (!existsSync(this.file)) return [];
		const raw = readFileSync(this.file, "utf-8");
		return parseSessionText(raw);
	}
}

export function parseSessionText(text: string): SessionEntry[] {
	const lines = text.split("\n");
	const out: SessionEntry[] = [];
	for (const line of lines) {
		if (!line.trim()) continue;
		try {
			out.push(JSON.parse(line) as SessionEntry);
		} catch {
			// 不完整行（例如崩溃时写入一半）：按契约丢弃
		}
	}
	return out;
}

/** 产出新 session id：时间戳 + 随机后缀，sort 即按时间序 */
export function newSessionId(now: Date = new Date()): string {
	const ts = now.toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
	const rnd = Math.random().toString(36).slice(2, 6);
	return `s_${ts}_${rnd}`;
}
