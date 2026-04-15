/**
 * Skill 发现 + 加载。
 *
 * 磁盘结构（与 pi-mono `skills.ts` 语义一致）：
 *   <base_dir>/<skill-name>/SKILL.md
 *
 * 每个 SKILL.md 顶部一段 YAML-ish frontmatter：
 *   ---
 *   name: code-review        # 可省，默认取目录名
 *   description: ...         # 必填
 *   disable_model_invocation: false
 *   ---
 *   # 正文（模型按需 Read 进来）
 *
 * 优先级（同名冲突时）：显式 extras > 项目 > 用户。高优先级先登记，低优先级静默丢弃。
 */

import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { basename, join, resolve } from "path";
import type { Skill } from "../types";

export interface SkillFrontmatter {
	name?: string;
	description: string;
	disable_model_invocation?: boolean;
}

export interface LoadSkillsOptions {
	/** 项目 .mini-agent/skills 目录（优先级最高的默认源）*/
	project_dir?: string;
	/** 用户 ~/.mini-agent/skills */
	user_dir?: string;
	/** 显式塞进来的目录，优先级最高 */
	extras?: string[];
}

export function loadSkills(opts: LoadSkillsOptions): Skill[] {
	const dirs: string[] = [];
	for (const d of opts.extras ?? []) dirs.push(d);
	if (opts.project_dir) dirs.push(opts.project_dir);
	if (opts.user_dir) dirs.push(opts.user_dir);

	const seen = new Set<string>();
	const out: Skill[] = [];
	for (const base of dirs) {
		for (const skill of scanDir(base)) {
			if (seen.has(skill.name)) continue;
			seen.add(skill.name);
			out.push(skill);
		}
	}
	return out;
}

function scanDir(base: string): Skill[] {
	const abs = resolve(base);
	if (!existsSync(abs)) return [];
	const out: Skill[] = [];
	for (const entry of readdirSync(abs)) {
		const sub = join(abs, entry);
		if (!statSync(sub).isDirectory()) continue;
		const file_path = join(sub, "SKILL.md");
		if (!existsSync(file_path)) continue;
		const parsed = parseSkillFile(file_path, entry);
		if (parsed) out.push({ ...parsed, base_dir: abs });
	}
	return out;
}

function parseSkillFile(file_path: string, dir_name: string): Omit<Skill, "base_dir"> | null {
	const raw = readFileSync(file_path, "utf-8");
	const fm = parseFrontmatter(raw);
	if (!fm || !fm.description) return null; // 没 description 就不是合法 skill，静默跳过
	return {
		name: fm.name ?? dir_name,
		description: fm.description,
		file_path,
		disabled: fm.disable_model_invocation === true,
	};
}

/**
 * 极简 frontmatter 解析——只认我们需要的字段，不引入 yaml 依赖。
 *
 * 支持：`key: value`（value 可带引号）；忽略其他行。
 * 不支持：嵌套、数组、折叠样式——skill frontmatter 用不到。
 */
export function parseFrontmatter(raw: string): SkillFrontmatter | null {
	const m = raw.match(/^---\s*\n([\s\S]*?)\n---\s*(?:\n|$)/);
	if (!m || !m[1]) return null;
	const body = m[1];
	const out: Record<string, string | boolean> = {};
	for (const line of body.split("\n")) {
		const kv = line.match(/^\s*([A-Za-z_][\w-]*)\s*:\s*(.*?)\s*$/);
		if (!kv) continue;
		const key = kv[1]!;
		let raw_val = kv[2] ?? "";
		if ((raw_val.startsWith('"') && raw_val.endsWith('"')) || (raw_val.startsWith("'") && raw_val.endsWith("'"))) {
			raw_val = raw_val.slice(1, -1);
		}
		if (raw_val === "true") out[key] = true;
		else if (raw_val === "false") out[key] = false;
		else out[key] = raw_val;
	}
	if (typeof out.description !== "string" || !out.description) return null;
	return {
		name: typeof out.name === "string" ? out.name : undefined,
		description: out.description,
		disable_model_invocation: out.disable_model_invocation === true,
	};
}

/** 生成 `<available_skills>` XML 块（FR-018），供 system prompt 拼接 */
export function renderSkillsBlock(skills: Skill[]): string {
	const enabled = skills.filter((s) => !s.disabled);
	if (enabled.length === 0) return "";
	const lines = enabled.map(
		(s) =>
			`  <skill name="${escapeXml(s.name)}" path="${escapeXml(s.file_path)}">${escapeXml(s.description)}</skill>`,
	);
	return `<available_skills>\n${lines.join("\n")}\n</available_skills>`;
}

function escapeXml(s: string): string {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}
