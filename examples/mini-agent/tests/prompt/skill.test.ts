import { describe, expect, test } from "bun:test";
import { join } from "path";
import { loadSkills, parseFrontmatter, renderSkillsBlock } from "../../src/prompt/skill";

const FIXTURES = join(import.meta.dir, "..", "fixtures", "skills");

describe("parseFrontmatter", () => {
	test("parses required fields and quoted values", () => {
		const fm = parseFrontmatter(`---\nname: "a b"\ndescription: 'x'\n---\nbody`);
		expect(fm?.name).toBe("a b");
		expect(fm?.description).toBe("x");
	});

	test("returns null without frontmatter", () => {
		expect(parseFrontmatter("no frontmatter here")).toBeNull();
	});

	test("returns null when description missing", () => {
		expect(parseFrontmatter(`---\nname: foo\n---\nbody`)).toBeNull();
	});

	test("parses booleans", () => {
		const fm = parseFrontmatter(`---\ndescription: d\ndisable_model_invocation: true\n---`);
		expect(fm?.disable_model_invocation).toBe(true);
	});
});

describe("loadSkills", () => {
	test("loads project skills and resolves collisions (project wins over user)", () => {
		const skills = loadSkills({
			project_dir: join(FIXTURES, "project"),
			user_dir: join(FIXTURES, "user"),
		});
		const byName = new Map(skills.map((s) => [s.name, s]));
		expect(byName.get("overlap")?.description).toContain("project");
		expect(byName.get("code-review")).toBeDefined();
		expect(byName.get("only-user")?.disabled).toBe(true);
	});

	test("silently drops skills without description", () => {
		const skills = loadSkills({ project_dir: join(FIXTURES, "broken") });
		expect(skills.find((s) => s.name === "missing-desc")).toBeUndefined();
	});

	test("extras dir has highest priority", () => {
		const skills = loadSkills({
			extras: [join(FIXTURES, "user")],
			project_dir: join(FIXTURES, "project"),
		});
		expect(skills.find((s) => s.name === "overlap")?.description).toContain("user");
	});

	test("missing dirs do not throw", () => {
		const skills = loadSkills({
			project_dir: join(FIXTURES, "does-not-exist"),
			user_dir: join(FIXTURES, "also-nope"),
		});
		expect(skills).toEqual([]);
	});
});

describe("renderSkillsBlock", () => {
	test("renders enabled skills and omits disabled", () => {
		const skills = loadSkills({
			project_dir: join(FIXTURES, "project"),
			user_dir: join(FIXTURES, "user"),
		});
		const xml = renderSkillsBlock(skills);
		expect(xml).toContain("<available_skills>");
		expect(xml).toContain('name="code-review"');
		expect(xml).toContain('name="overlap"');
		expect(xml).not.toContain('name="only-user"'); // disabled
	});

	test("empty skills list returns empty string", () => {
		expect(renderSkillsBlock([])).toBe("");
	});

	test("escapes XML-hostile chars", () => {
		const xml = renderSkillsBlock([
			{
				name: "a&b",
				description: '"x" <y>',
				file_path: "/tmp/SKILL.md",
				base_dir: "/tmp",
				disabled: false,
			},
		]);
		expect(xml).toContain("a&amp;b");
		expect(xml).toContain("&quot;x&quot;");
		expect(xml).toContain("&lt;y&gt;");
	});
});
