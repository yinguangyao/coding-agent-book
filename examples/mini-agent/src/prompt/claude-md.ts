/**
 * 项目级 `CLAUDE.md` 加载器。
 *
 * 策略：从 cwd 往上走，第一个碰到 `CLAUDE.md` 的目录即认作项目根，返回文件内容。
 * 若走到文件系统根（或 $HOME 之上）都没找到，返回 null。
 *
 * 为什么只找一个：
 *   - 简单，读者最容易理解
 *   - 真实 pi-mono 里会同时读全局（~/.claude/CLAUDE.md）和项目级，第 13 章
 *     说到 Config 时再补全局那一层
 */

import { existsSync, readFileSync, statSync } from "fs";
import { dirname, join, resolve } from "path";

const FILE_NAME = "CLAUDE.md";

export interface ClaudeMd {
	file_path: string;
	content: string;
}

export function loadClaudeMd(start_dir: string, opts: { stop_at?: string } = {}): ClaudeMd | null {
	let dir = resolve(start_dir);
	const stop = opts.stop_at ? resolve(opts.stop_at) : null;

	while (true) {
		const candidate = join(dir, FILE_NAME);
		if (existsSync(candidate) && statSync(candidate).isFile()) {
			return { file_path: candidate, content: readFileSync(candidate, "utf-8") };
		}
		const parent = dirname(dir);
		if (parent === dir) return null; // reached filesystem root
		if (stop && dir === stop) return null;
		dir = parent;
	}
}
