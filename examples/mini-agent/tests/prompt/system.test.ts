import { describe, expect, test } from "bun:test";
import { buildSystemPrompt } from "../../src/prompt/system";
import type { Skill } from "../../src/types";

const NOW = new Date("2026-04-14T00:00:00Z");

describe("buildSystemPrompt", () => {
	test("includes cwd, time, tools, and guidelines", () => {
		const p = buildSystemPrompt({
			cwd: "/work",
			now: NOW,
			tool_names: ["read", "bash"],
			sandbox_mode: "sandbox-exec",
		});
		expect(p).toContain("cwd: /work");
		expect(p).toContain("2026-04-14T00:00:00.000Z");
		expect(p).toContain("registered_tools: read, bash");
		expect(p).toContain("<tool_use_guidelines>");
	});

	test("injects project CLAUDE.md when present", () => {
		const p = buildSystemPrompt({
			cwd: "/w",
			now: NOW,
			tool_names: [],
			claude_md: { file_path: "/w/CLAUDE.md", content: "only use bun" },
			sandbox_mode: "bwrap",
		});
		expect(p).toContain('<project_context path="/w/CLAUDE.md">');
		expect(p).toContain("only use bun");
	});

	test("injects <available_skills> when skills provided and omits block when empty", () => {
		const skill: Skill = {
			name: "lint",
			description: "lint helper",
			file_path: "/s/lint/SKILL.md",
			base_dir: "/s",
			disabled: false,
		};
		const with_skill = buildSystemPrompt({
			cwd: "/w",
			now: NOW,
			tool_names: [],
			skills: [skill],
			sandbox_mode: "bwrap",
		});
		expect(with_skill).toContain("<available_skills>");
		expect(with_skill).toContain('name="lint"');

		const empty = buildSystemPrompt({
			cwd: "/w",
			now: NOW,
			tool_names: [],
			skills: [],
			sandbox_mode: "bwrap",
		});
		expect(empty).not.toContain("<available_skills>");
	});

	test("warns when sandbox is passthrough", () => {
		const p = buildSystemPrompt({
			cwd: "/w",
			now: NOW,
			tool_names: [],
			sandbox_mode: "passthrough",
		});
		expect(p).toContain("未启用沙箱");
	});

	test("no warning when sandbox is real", () => {
		const p = buildSystemPrompt({
			cwd: "/w",
			now: NOW,
			tool_names: [],
			sandbox_mode: "docker",
		});
		expect(p).not.toContain("未启用沙箱");
	});
});
