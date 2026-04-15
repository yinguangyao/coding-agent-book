/**
 * 数据目录与配置文件路径解析。
 *
 * 优先级：
 *   1. `MINI_AGENT_CONFIG` 环境变量（指向单个 config 文件）
 *   2. `MINI_AGENT_HOME` 环境变量（指向整个数据目录；config.json 在其中）
 *   3. 默认 `~/.mini-agent/`
 */

import { homedir } from "os";
import { join } from "path";

export function getHomeDir(): string {
	return process.env.MINI_AGENT_HOME ?? join(homedir(), ".mini-agent");
}

export function getConfigPath(): string {
	return process.env.MINI_AGENT_CONFIG ?? join(getHomeDir(), "config.json");
}

export function getSessionsDir(): string {
	return join(getHomeDir(), "sessions");
}

export function getSessionIndexPath(): string {
	return join(getSessionsDir(), "index.json");
}

export function getSkillsDir(): string {
	return join(getHomeDir(), "skills");
}

export function getHooksDir(): string {
	return join(getHomeDir(), "hooks");
}
