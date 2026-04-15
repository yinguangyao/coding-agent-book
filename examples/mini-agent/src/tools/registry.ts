/**
 * 工具注册表 —— agent 内所有工具的单一入口。
 *
 * 第 5 章只承诺基本操作：register、get、list。权限、MCP、hook 到各自章节再扩。
 */

import type { z } from "zod";
import type { ToolContext, ToolResult } from "../types";
import { zodToJsonSchema } from "./schema";

export interface ToolDefinition<A = unknown> {
	name: string;
	description: string;
	parameters: z.ZodType<A>;
	needs_permission: boolean;
	execute: (args: A, ctx: ToolContext) => Promise<ToolResult>;
}

export class ToolRegistry {
	private readonly tools = new Map<string, ToolDefinition<unknown>>();

	register<A>(def: ToolDefinition<A>): void {
		if (this.tools.has(def.name)) {
			throw new Error(`tool "${def.name}" already registered`);
		}
		this.tools.set(def.name, def as ToolDefinition<unknown>);
	}

	get(name: string): ToolDefinition<unknown> | undefined {
		return this.tools.get(name);
	}

	list(): ToolDefinition<unknown>[] {
		return [...this.tools.values()];
	}

	/** 产出喂给 provider 请求的 tools 数组 */
	to_llm_specs(): Array<{
		type: "function";
		function: { name: string; description: string; parameters: Record<string, unknown> };
	}> {
		return this.list().map((t) => ({
			type: "function" as const,
			function: {
				name: t.name,
				description: t.description,
				parameters: zodToJsonSchema(t.parameters) as unknown as Record<string, unknown>,
			},
		}));
	}
}
