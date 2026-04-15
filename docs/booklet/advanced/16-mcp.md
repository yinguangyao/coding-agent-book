# 第 16 章（进阶）— MCP 客户端实现

> 前置：完成主线第 0–13 章 + 第 4 章对 MCP 的概念了解。本章建议从 `ch13-end` 开 `ch16-mcp` 分支独立做。

## 开场问题

到主线结束 mini-agent 的工具都是**自己写的 TS 函数**。但社区已经有几十个 MCP server 把 GitHub / Slack / Postgres / 文件系统 / Puppeteer 都封装好了——

> 怎么让 mini-agent **不写一行业务代码**就能用上这些工具？

本章实现一个 **MCP 客户端**：通过 stdio 启动 MCP server 子进程，跑 JSON-RPC 握手，把它的 `tools/list` 注入到 mini-agent 的 ToolRegistry，调用时转 `tools/call`。

## 原理

### MCP 协议要点

MCP（Model Context Protocol）= JSON-RPC 2.0 over stdio（也有 SSE 传输，本章只做 stdio）。

**生命周期**：

```
client → spawn server process
client → { method: "initialize", params: { protocolVersion, capabilities, clientInfo } }
server ← { result: { protocolVersion, capabilities, serverInfo } }
client → { method: "notifications/initialized" }
─── 工作期 ───
client → { method: "tools/list" }
server ← { result: { tools: [{ name, description, inputSchema }] } }
client → { method: "tools/call", params: { name, arguments } }
server ← { result: { content: [{ type: "text", text: "..." }], isError: false } }
─── 关闭 ───
client → { method: "shutdown" } 或直接 SIGTERM
```

每条消息一行 JSON，以 `\n` 结尾。

### 工具命名空间

mini-agent 注册时给 MCP 工具加前缀避免冲突：

```
read              ← mini-agent 自带
mcp__filesystem__read_file
mcp__filesystem__list_directory
mcp__github__search_issues
```

格式：`mcp__<server-name>__<tool-name>`（与 Claude 生态保持一致）。

### 懒连接

不要启动时连所有 MCP server——有的依赖 npx 拉包要 30 秒。**首次有 LLM 实际调用某个 mcp 工具时才连**：

- 启动时只读 config.mcp_servers，注册占位 placeholder 工具到 registry
- 占位工具被调用时触发 `connect()`，连完替换为真工具，再 forward 调用
- 后续调用走真工具

## 最小实现（branch `ch16-mcp`）

```
src/mcp/
  transport.ts      # stdio 帧 + JSON-RPC 收发
  client.ts         # 高阶 API: connect / list_tools / call_tool
  registry.ts       # 把 MCP 工具注入 ToolRegistry
```

`transport.ts`：

```typescript
import { spawn, type Subprocess } from "bun";

export class StdioTransport {
    private proc: Subprocess<"pipe", "pipe", "inherit">;
    private buf = "";
    private next_id = 1;
    private pending = new Map<number, (msg: any) => void>();

    constructor(command: string, args: string[], env?: Record<string, string>) {
        this.proc = spawn([command, ...args], {
            stdin: "pipe", stdout: "pipe", stderr: "inherit",
            env: { ...process.env, ...env },
        });
        this.readLoop();
    }

    private async readLoop() {
        const reader = this.proc.stdout.getReader();
        const dec = new TextDecoder();
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            this.buf += dec.decode(value);
            let nl;
            while ((nl = this.buf.indexOf("\n")) >= 0) {
                const line = this.buf.slice(0, nl).trim();
                this.buf = this.buf.slice(nl + 1);
                if (!line) continue;
                this.dispatch(JSON.parse(line));
            }
        }
    }

    private dispatch(msg: any) {
        if (msg.id != null && this.pending.has(msg.id)) {
            this.pending.get(msg.id)!(msg);
            this.pending.delete(msg.id);
        }
    }

    request(method: string, params?: any): Promise<any> {
        const id = this.next_id++;
        this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        return new Promise((resolve) => this.pending.set(id, resolve));
    }

    notify(method: string, params?: any): void {
        this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    }

    close(): void { this.proc.kill(); }
}
```

`client.ts`：

```typescript
export class McpClient {
    private transport: StdioTransport;
    private tools: Tool[] = [];

    constructor(private name: string, command: string, args: string[], env?: any) {
        this.transport = new StdioTransport(command, args, env);
    }

    async initialize(): Promise<void> {
        const r = await this.transport.request("initialize", {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "mini-agent", version: "0.1.0" },
        });
        if (r.error) throw new Error(`initialize failed: ${r.error.message}`);
        this.transport.notify("notifications/initialized");
    }

    async listTools(): Promise<Tool[]> {
        const r = await this.transport.request("tools/list");
        return r.result.tools;
    }

    async callTool(name: string, args: any): Promise<{ content: string; isError: boolean }> {
        const r = await this.transport.request("tools/call", { name, arguments: args });
        if (r.error) throw new Error(`tools/call failed: ${r.error.message}`);
        const text = (r.result.content ?? [])
            .filter((c: any) => c.type === "text")
            .map((c: any) => c.text)
            .join("\n");
        return { content: text, isError: !!r.result.isError };
    }
}
```

`registry.ts`：

```typescript
import type { ToolRegistry } from "../tools/registry";
import { McpClient } from "./client";

export async function registerMcpServers(
    reg: ToolRegistry,
    servers: Record<string, { command: string; args?: string[]; env?: any }>,
): Promise<void> {
    for (const [name, cfg] of Object.entries(servers)) {
        // 占位先注册，懒连接
        const client = new McpClient(name, cfg.command, cfg.args ?? [], cfg.env);
        let connected = false;
        const ensure = async () => {
            if (connected) return;
            await client.initialize();
            const tools = await client.listTools();
            for (const t of tools) {
                reg.register({
                    name: `mcp__${name}__${t.name}`,
                    description: t.description ?? "",
                    schema: jsonSchemaToZod(t.inputSchema), // 见下
                    needs_permission: true,
                    async execute(args) {
                        const r = await client.callTool(t.name, args);
                        return { ok: !r.isError, content: r.content };
                    },
                });
            }
            connected = true;
        };
        // 注册一个 dispatcher placeholder 占第一次调用
        // 简化做法：启动时直接连，跳过懒加载
        await ensure();
    }
}
```

`jsonSchemaToZod` 在教学版用最小映射（object→z.object({...}), string→z.string()），不全做——99% 的 MCP 工具够用。

启动时调一次：

```typescript
if (config.mcp_servers) {
    await registerMcpServers(tools, config.mcp_servers);
}
```

## 跑一跑

`~/.mini-agent/config.json`：

```json
{
  "mcp_servers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]
    }
  }
}
```

```
$ mini-agent
mini-agent 0.1.0-ch16
tools: read, write, edit, bash, grep, glob, ls,
       mcp__filesystem__read_file, mcp__filesystem__list_directory, ...

> /tmp 下有什么？
[tool] mcp__filesystem__list_directory({"path":"/tmp"})... ✓
/tmp 下有 ...
```

## 坑与边界

**MCP server 启动慢**：`npx -y @modelcontextprotocol/server-filesystem` 第一次拉包 30 秒+。给用户启动时进度提示，或预装 `npm i -g @modelcontextprotocol/server-filesystem` 后用 `command: "mcp-server-filesystem"`。

**协议版本**：MCP 协议在快速演进，server / client 不匹配会 initialize 失败。本章用 `protocolVersion: "2024-11-05"`，跟 server 不一致时会拿到 server 的版本，按情况降级或报错。

**stderr 噪音**：MCP server 经常往 stderr 写日志。`stderr: "inherit"` 会污染你的终端输出——上线时改 `"pipe"` 再丢到 `~/.mini-agent/logs/mcp-<server>.log`。

**isError 的语义**：MCP 的 `isError: true` 不是 transport 错（transport 错走 JSON-RPC error 字段），是**业务级失败**（"文件不存在"）。两者要分别处理：transport 错抛 exception，业务错回 `{ ok: false, content }`。

**JSON Schema → zod 不完整**：MCP server 经常用 `oneOf` / `$ref` 这种复杂构造。教学版做不到全等价——遇到不能映射时 fallback 到 `z.unknown()` + 运行时校验，能跑起来比"严格类型"更重要。

**安全**：MCP server 是第三方代码，跑在你机器上有 fs 权限。生产建议 sandbox 起 server 进程（用第 8 章的 sandbox 后端裹一层）。

## 对照 pi-mono

pi-mono 当前没启用 MCP（团队优先做了 skill / extension 路径）。本章所以是**先于 pi-mono** 的探索——若你做完想 PR 回 pi-mono，参考 `packages/coding-agent/src/core/extensions/` 的注册风格。

社区参考实现：

- 官方 SDK: `@modelcontextprotocol/sdk`（TypeScript 全协议覆盖）
- Claude Desktop / Claude Code 的 MCP 集成（生产级 stdio + SSE）
- mini-agent 的 stdio-only 实现 ~150 行，覆盖 80% 用法

## 章末 checkpoint

- [ ] config.mcp_servers 一项可以连上社区 server
- [ ] `tools/list` 返回的工具进入 ToolRegistry 并带 `mcp__` 前缀
- [ ] tools/call 返回值正确进入主 agent 的 tool_result
- [ ] isError / 协议错 / spawn 错三种失败都有不同提示
- [ ] 关掉 `mcp_servers` 配置后 mini-agent 行为与 ch13 完全一致
- [ ] `bun test` 全绿（fake MCP server 跑握手）
- [ ] 手工跑通 `@modelcontextprotocol/server-filesystem`
- [ ] `git tag ch16-mcp-end`
