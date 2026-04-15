import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
	command_exists,
	filter_env,
	PassthroughSandbox,
	spawn_collect,
} from "../../src/tools/sandbox";
import { pickSandbox } from "../../src/tools/sandbox/auto";
import { BwrapRunner } from "../../src/tools/sandbox/bwrap";
import { DockerRunner } from "../../src/tools/sandbox/docker";
import { SandboxExecRunner } from "../../src/tools/sandbox/sandbox-exec";

const IS_DARWIN = process.platform === "darwin";
const IS_LINUX = process.platform === "linux";

describe("filter_env", () => {
	test("drops key/token/secret/password variables", () => {
		const src = {
			PATH: "/usr/bin",
			HOME: "/h",
			ARK_API_KEY: "sk-xxx",
			GITHUB_TOKEN: "gh_xxx",
			DB_SECRET: "s",
			MY_PASSWORD: "p",
			AWS_CREDENTIAL_FILE: "c",
		} as NodeJS.ProcessEnv;
		const out = filter_env(src);
		expect(out.PATH).toBe("/usr/bin");
		expect(out.HOME).toBe("/h");
		expect(out.ARK_API_KEY).toBeUndefined();
		expect(out.GITHUB_TOKEN).toBeUndefined();
		expect(out.DB_SECRET).toBeUndefined();
		expect(out.MY_PASSWORD).toBeUndefined();
		expect(out.AWS_CREDENTIAL_FILE).toBeUndefined();
	});

	test("skips undefined values", () => {
		const out = filter_env({ A: "1", B: undefined } as NodeJS.ProcessEnv);
		expect(out.A).toBe("1");
		expect("B" in out).toBe(false);
	});
});

describe("PassthroughSandbox", () => {
	test("runs command and captures stdout / exit", async () => {
		const s = new PassthroughSandbox();
		const dir = mkdtempSync(join(tmpdir(), "sb-"));
		const r = await s.run({
			command: "echo hi && exit 3",
			cwd: dir,
			timeout_ms: 5000,
			env: { PATH: process.env.PATH ?? "" },
		});
		expect(r.exit_code).toBe(3);
		expect(r.stdout).toContain("hi");
		expect(r.timed_out).toBe(false);
		expect(r.backend).toBe("passthrough");
	});

	test("timed_out flag when command exceeds deadline", async () => {
		const s = new PassthroughSandbox();
		const dir = mkdtempSync(join(tmpdir(), "sb-"));
		const r = await s.run({
			command: "sleep 2",
			cwd: dir,
			timeout_ms: 100,
			env: { PATH: process.env.PATH ?? "" },
		});
		expect(r.timed_out).toBe(true);
	});

	test("isAvailable always true", async () => {
		expect(await new PassthroughSandbox().isAvailable()).toBe(true);
	});
});

describe("spawn_collect + command_exists", () => {
	test("command_exists true for sh", async () => {
		expect(await command_exists("sh")).toBe(true);
	});

	test("command_exists false for fabricated name", async () => {
		expect(await command_exists("definitely-not-a-real-cmd-xyz-9k")).toBe(false);
	});

	test("spawn_collect returns stderr separately", async () => {
		const dir = mkdtempSync(join(tmpdir(), "sb-"));
		const r = await spawn_collect(
			["sh", "-c", "echo out; echo err 1>&2; exit 5"],
			{
				command: "",
				cwd: dir,
				timeout_ms: 5000,
				env: { PATH: process.env.PATH ?? "" },
			},
			"passthrough",
		);
		expect(r.stdout).toContain("out");
		expect(r.stderr).toContain("err");
		expect(r.exit_code).toBe(5);
	});
});

describe("auto pickSandbox", () => {
	test("force=passthrough returns passthrough", async () => {
		const r = await pickSandbox({ force: "passthrough", warn: () => {} });
		expect(r.backend).toBe("passthrough");
	});

	test("force=unavailable backend falls back to passthrough with warn", async () => {
		// docker 可能没装 —— force 它，如果不可用应回落
		const warns: string[] = [];
		const r = await pickSandbox({
			force: process.platform === "darwin" ? "bwrap" : "sandbox-exec",
			warn: (m) => warns.push(m),
		});
		// macOS 上 bwrap 不存在；Linux 上 sandbox-exec 不存在 → 必然回退
		expect(r.backend).toBe("passthrough");
		expect(warns.length).toBeGreaterThan(0);
	});
});

describe.skipIf(!IS_DARWIN)("SandboxExecRunner (macOS only)", () => {
	test("isAvailable true on darwin with sandbox-exec", async () => {
		const r = new SandboxExecRunner();
		expect(await r.isAvailable()).toBe(true);
	});

	test("runs echo inside profile", async () => {
		const r = new SandboxExecRunner();
		const dir = mkdtempSync(join(tmpdir(), "sb-"));
		const out = await r.run({
			command: "echo sandboxed",
			cwd: dir,
			timeout_ms: 5000,
			env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
		});
		expect(out.exit_code).toBe(0);
		expect(out.stdout).toContain("sandboxed");
		expect(out.backend).toBe("sandbox-exec");
	});
});

describe.skipIf(!IS_LINUX)("BwrapRunner (Linux only)", () => {
	test("isAvailable only if bwrap installed", async () => {
		const r = new BwrapRunner();
		// 断言接口不 throw；返回值取决于环境
		const ok = await r.isAvailable();
		expect(typeof ok).toBe("boolean");
	});
});

describe("DockerRunner", () => {
	test("isAvailable returns boolean without throwing", async () => {
		const r = new DockerRunner();
		const ok = await r.isAvailable();
		expect(typeof ok).toBe("boolean");
	});
});
