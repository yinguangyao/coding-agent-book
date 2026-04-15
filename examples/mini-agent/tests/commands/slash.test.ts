import { describe, expect, test } from "bun:test";
import {
	defaultHelpOutput,
	dispatchSlash,
	parseSlash,
	type SlashHandlers,
} from "../../src/commands/slash";

const noop_handlers: SlashHandlers = {
	help: async () => defaultHelpOutput(),
	model: async (a) => ({ lines: [a ? `model -> ${a}` : "(list models)"] }),
	compact: async () => ({ lines: ["compacted"] }),
	fork: async (id) => ({ lines: [`fork from ${id ?? "tail"}`] }),
	resume: async (id) => ({ lines: [`resume ${id}`] }),
	skills: async () => ({ lines: ["skill-a", "skill-b"] }),
};

describe("parseSlash", () => {
	test("非 slash 输入返回 null", () => {
		expect(parseSlash("hello")).toBeNull();
		expect(parseSlash("")).toBeNull();
		expect(parseSlash("  hello /not-a-command")).toBeNull();
	});

	test("识别 slash + tokenize", () => {
		expect(parseSlash("/help")).toEqual({ name: "help", args: [] });
		expect(parseSlash("  /MODEL  fast  ")).toEqual({ name: "model", args: ["fast"] });
		expect(parseSlash("/fork msg-1 extra")).toEqual({
			name: "fork",
			args: ["msg-1", "extra"],
		});
	});

	test("空 slash 返回空名", () => {
		expect(parseSlash("/")).toEqual({ name: "", args: [] });
	});
});

describe("dispatchSlash", () => {
	test("非 slash 直接 null", async () => {
		expect(await dispatchSlash("hello", noop_handlers)).toBeNull();
	});

	test("/exit 与 /quit 都触发 exit", async () => {
		expect((await dispatchSlash("/exit", noop_handlers))?.exit).toBe(true);
		expect((await dispatchSlash("/quit", noop_handlers))?.exit).toBe(true);
	});

	test("/clear 触发 clear flag", async () => {
		const r = await dispatchSlash("/clear", noop_handlers);
		expect(r?.clear).toBe(true);
	});

	test("/help 输出包含已知命令", async () => {
		const r = await dispatchSlash("/help", noop_handlers);
		expect(r?.lines.join("\n")).toContain("/model");
		expect(r?.lines.join("\n")).toContain("/fork");
	});

	test("/model 转发参数", async () => {
		expect((await dispatchSlash("/model", noop_handlers))?.lines).toEqual(["(list models)"]);
		expect((await dispatchSlash("/model fast", noop_handlers))?.lines).toEqual(["model -> fast"]);
	});

	test("/resume 缺参数提示用法", async () => {
		const r = await dispatchSlash("/resume", noop_handlers);
		expect(r?.lines.join("")).toContain("用法");
	});

	test("/fork 可不带参数", async () => {
		const r = await dispatchSlash("/fork", noop_handlers);
		expect(r?.lines).toEqual(["fork from tail"]);
	});

	test("未知命令返回提示", async () => {
		const r = await dispatchSlash("/nope", noop_handlers);
		expect(r?.lines.join("")).toContain("未知命令");
	});
});
