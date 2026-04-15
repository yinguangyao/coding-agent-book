/**
 * Session fork —— 从父 session 的某条消息之后分叉出子 session。
 *
 * 约定（contracts/session-jsonl.md §fork）：
 *   - 子 session 文件第一条 entry 必为 `kind: "fork"`
 *   - 重放子 session 时：先重放父 session 到 fork_at_message_id（含），再重放子 session 余下
 *
 * 本函数只负责：
 *   1. 校验父 session / fork_at 存在
 *   2. 建子 session 文件并写入 fork entry
 *   3. 写索引
 *
 * **不复制消息**——replay.ts 靠 fork entry 里的 parent_session_id 自己串起来。
 */

import { existsSync } from "fs";
import { getSessionsDir } from "../config/paths";
import type { SessionEntry } from "../types";
import { upsertIndex } from "./index";
import { newSessionId, SessionStore, sessionFilePath, parseSessionText } from "./store";
import { readFileSync } from "fs";

export interface ForkOptions {
	parent_session_id: string;
	fork_at_message_id: string;
	new_session_id?: string;
	dir?: string;
	now?: Date;
}

export function forkSession(opts: ForkOptions): { session_id: string } {
	const dir = opts.dir ?? getSessionsDir();
	const parent_path = sessionFilePath(opts.parent_session_id, dir);
	if (!existsSync(parent_path)) {
		throw new Error(`parent session not found: ${opts.parent_session_id}`);
	}

	// 校验 fork 点确实在父 session 里
	const parent_entries = parseSessionText(readFileSync(parent_path, "utf-8"));
	const hit = parent_entries.some(
		(e): e is Extract<SessionEntry, { kind: "message" }> =>
			e.kind === "message" && e.msg.id === opts.fork_at_message_id,
	);
	if (!hit) {
		throw new Error(`fork_at_message_id ${opts.fork_at_message_id} not in ${opts.parent_session_id}`);
	}

	const new_id = opts.new_session_id ?? newSessionId(opts.now);
	const store = new SessionStore(new_id, dir);
	store.append({
		kind: "fork",
		ts: (opts.now ?? new Date()).getTime(),
		parent_session_id: opts.parent_session_id,
		fork_at_message_id: opts.fork_at_message_id,
	});

	// 索引只在使用默认目录时写（测试隔离）
	if (!opts.dir) upsertIndex(new_id, { parent_session_id: opts.parent_session_id });
	return { session_id: new_id };
}

/**
 * 收集某 fork 子 session 的完整 entry 流：父链 + 自身。
 * 供 replay 用；递归向上直到根 session。
 */
export function resolveLineage(session_id: string, dir: string = getSessionsDir()): SessionEntry[] {
	const file = sessionFilePath(session_id, dir);
	if (!existsSync(file)) throw new Error(`session not found: ${session_id}`);
	const own = parseSessionText(readFileSync(file, "utf-8"));
	const first = own[0];
	if (!first || first.kind !== "fork") return own;

	const parent_entries = resolveLineage(first.parent_session_id, dir);
	// 父 session 重放到 fork_at_message_id（含），再接上子
	const cut: SessionEntry[] = [];
	for (const e of parent_entries) {
		cut.push(e);
		if (e.kind === "message" && e.msg.id === first.fork_at_message_id) break;
	}
	// 子 session 的 fork entry 本身不进 replay（replay 已忽略）
	return [...cut, ...own.slice(1)];
}
