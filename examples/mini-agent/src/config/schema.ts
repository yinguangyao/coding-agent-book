/**
 * Config zod schema — `~/.mini-agent/config.json` 的权威定义。
 *
 * 对应 spec 契约：`specs/001-coding-agent-booklet/contracts/config.md`
 */

import { z } from "zod";

const ModelEntry = z.object({
	model_id: z.string().min(1),
	context_window: z.number().int().positive(),
	supports_tools: z.boolean(),
});

const SandboxMode = z.enum(["auto", "sandbox-exec", "bwrap", "docker", "off"]);

const McpServer = z.object({
	command: z.string().min(1),
	args: z.array(z.string()).optional(),
	env: z.record(z.string(), z.string()).optional(),
});

export const ConfigSchema = z.object({
	provider: z.object({
		base_url: z.string().url().regex(/^https:\/\//, "must be https://"),
		api_key_env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/, "must be a valid env var name"),
		default_model: z.string().min(1),
	}),
	models: z.record(z.string(), ModelEntry).default({}),
	sandbox: z.object({
		mode: SandboxMode,
		allow_bash_without_sandbox: z.boolean().default(false),
	}),
	permissions: z
		.object({
			auto_allow: z.array(z.string()).default([]),
			auto_deny: z.array(z.string()).default([]),
		})
		.default({ auto_allow: [], auto_deny: [] }),
	skills_dirs: z.array(z.string()).default([]),
	mcp_servers: z.record(z.string(), McpServer).optional(),
});

export type Config = z.infer<typeof ConfigSchema>;

export const DEFAULT_CONFIG: Config = {
	provider: {
		base_url: "https://ark.cn-beijing.volces.com/api/v3",
		api_key_env: "ARK_API_KEY",
		default_model: "doubao-seed-1-6-250615",
	},
	models: {},
	sandbox: {
		mode: "auto",
		allow_bash_without_sandbox: false,
	},
	permissions: {
		auto_allow: [],
		auto_deny: [],
	},
	skills_dirs: [],
};
