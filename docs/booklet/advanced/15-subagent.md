# 第 15 章（进阶）— Subagent

> 前置：完成主线第 0–13 章。本章建议从 `ch13-end` 开 `ch15-subagent` 分支独立做。

## 开场问题

到第 13 章 mini-agent 是个**单线程的 agent**。用户问"扫一遍仓库找出所有 TODO 并归类"，主 agent 要：

- read 大量文件（context 很快爆）
- 在每个文件里 grep（重复劳动）
- 维护"已扫到哪里"的状态

如果能让主 agent **派一个干活的子 agent**，让子 agent 在自己的 context 里跑完、把结果摘要回主 agent——主 context 干净、子 context 用完即弃。

> 怎么让 agent 调用 agent，且**接口长得像调用一个工具**？

本章把 `spawn_subagent` 实现为一个普通的工具：主 agent 调它 → 起子进程 → 子进程是另一个 mini-agent 实例 → 跑完返回 `result` 字符串 → 进入主 agent 的 tool result。

## 原理

### Subagent = 一个工具

关键洞见：subagent 不需要新概念。从主 agent 视角它就是个**会跑很久的 tool**：

```
主 agent → call("spawn_subagent", { task, tools: ["read", "grep"] })
                  ↓
         spawn 子进程（mini-agent --print "..." --no-skills --tools read,grep）
                  ↓
         子 agent 自己跑 loop（read / grep / read / ...）
                  ↓
         子 agent 输出最终回答到 stdout
                  ↓
         主 agent 把这段字符串当作 tool result
```

**这个抽象的好处**：

- 主 agent 不用学新概念，照常用 tool_calls 协议
- 子 agent 复用整个 cli.ts —— 它就是一个 mini-agent 实例
- 隔离自动达成：子进程死了不影响主进程；子 context 用完即弃

### 通信协议

最简形态：**主进程 spawn 子进程；子进程 stdout 一行 JSON 作为最终结果**。

```typescript
{ "ok": true, "summary": "...", "tokens_used": 12345 }
```

事件流（流式更新）可选，纯文本就够给主 agent 用。复杂场景才考虑双向 JSON-RPC。

### 工具子集传递

派 subagent 时主 agent 决定**子 agent 拥有哪些工具**——这个是**安全和成本控制的关键**：

- 让子 agent 只能 `read / grep / glob`（只读扫描）
- 不给子 agent `write / bash`（避免它瞎改东西）

实现方式：把 `--tools <comma-list>` 旗标传给子进程，cli.ts 启动时按列表过滤 `makeRegistry()`。

## 最小实现（branch `ch15-subagent`）

```
src/subagent/
  spawn.ts          # 起子进程 + 等结果
  tool.ts           # spawn_subagent 工具定义
```

`spawn.ts`：

```typescript
import { spawn } from "bun";

export interface SubagentRequest {
    task: string;
    tools?: string[];           // 子 agent 允许的工具
    cwd?: string;
    timeout_ms?: number;
}

export interface SubagentResult {
    ok: boolean;
    output: string;
    exit_code: number;
}

export async function spawnSubagent(req: SubagentRequest): Promise<SubagentResult> {
    const args = ["run", "src/cli.ts", "-p", req.task, "--no-hooks"];
    if (req.tools) args.push("--tools", req.tools.join(","));
    if (req.cwd) args.push("--cwd", req.cwd);

    const proc = spawn(["bun", ...args], {
        cwd: process.cwd(),
        env: process.env,
        stdout: "pipe",
        stderr: "pipe",
    });

    const timeout = req.timeout_ms ?? 5 * 60_000;
    const timer = setTimeout(() => proc.kill(), timeout);

    const output = await new Response(proc.stdout).text();
    const exit_code = await proc.exited;
    clearTimeout(timer);

    return { ok: exit_code === 0, output, exit_code };
}
```

`tool.ts`：

```typescript
import { z } from "zod";
import { spawnSubagent } from "./spawn";

export const spawn_subagent_tool = {
    name: "spawn_subagent",
    description: "派一个子 agent 在隔离 context 中完成一个明确的子任务，返回它的最终回答。子 agent 默认只有只读工具（read/grep/glob/ls）。",
    schema: z.object({
        task: z.string().describe("写给子 agent 的完整 prompt"),
        tools: z.array(z.string()).optional().describe("覆盖默认工具列表"),
    }),
    needs_permission: true,        // 防止 agent 自己疯狂派子 agent
    async execute(args, ctx) {
        const r = await spawnSubagent({
            task: args.task,
            tools: args.tools ?? ["read", "grep", "glob", "ls"],
            cwd: ctx.cwd,
        });
        return {
            ok: r.ok,
            content: r.output,
            metadata: { exit_code: r.exit_code },
        };
    },
};
```

注册到主 agent 的 ToolRegistry：

```typescript
reg.register(spawn_subagent_tool);
```

需要在 cli.ts 加 `--tools <comma>` 旗标支持。

## 跑一跑

```
> 扫一遍 src/，找出所有 TODO 注释并按文件分组

[tool] spawn_subagent({"task":"在 /Users/.../src 下用 grep 找 'TODO'，返回按文件分组的列表"})...
[subagent] [tool] grep({"pattern":"TODO","path":"src/"})... ✓
[subagent] [tool] read({"path":"src/agent/loop.ts"})... ✓
[subagent] 找到 7 处 TODO：...
✓

主 agent: 子 agent 找到 7 处 TODO，按文件分组如下：
- src/agent/loop.ts: 3 处（关于 turn 上限、abort signal 传递…）
- ...
```

主 agent 自己**完全没读那些文件**——节省的 context 很可观。

## 坑与边界

**子 agent 不要再派子 agent**——否则递归无底洞。两个绕法：

- 默认子 agent 工具列表里**不包含** `spawn_subagent`
- 加 `MINI_AGENT_DEPTH` 环境变量，每层 +1，超过 2 拒绝

**stdout 噪音**：子 agent 启动 banner / `[tool]` 提示会污染 output。给子进程加 `MINI_AGENT_QUIET=1` 或 `--print` 默认抑制 banner。

**长输出截断**：子 agent 跑 5 分钟 stdout 累计可能数 MB。在 spawn 端加 max-bytes 截断 + 提示"输出已截断"。

**权限继承**：子 agent 默认应该问的还得问。但如果父 agent 是非交互模式（`-p`），子 agent 也得是——继承 `--auto-allow` 列表。

**沙箱**：子 agent 默认应当继承父 agent 的沙箱后端。若父开了 `--unsafe-bash`，子默认**不**继承（再次确认）——遵守"危险动作显式开启"。

**调试**：子进程 stderr 不要丢——保留 `[subagent stderr]` 前缀回主 agent，方便 debug。

## 对照 pi-mono

pi-mono 的 `packages/agent/src/agent.ts` 直接做了**进程内 subagent**——不 spawn 子进程，新建一个 agent 实例共享同一 Bun runtime。优势是省启动时间（Bun 启动 ~50ms 但累计可观）；劣势是隔离弱、内存共享、崩了一起死。

mini-agent 选 spawn 子进程是为了：

- 隔离强（context、内存、文件句柄都干净）
- 用同一份 cli.ts 入口，不发明新执行模式
- 教学清晰

生产想要省启动时间可以参考 pi-mono 的进程内方案。

## 章末 checkpoint

- [ ] `spawn_subagent` 工具注册成功
- [ ] 主 agent 派子 agent 跑只读任务，结果回主 agent
- [ ] 子 agent 默认工具列表正确（无 write / bash / spawn_subagent）
- [ ] 超时 / 大输出截断都有处理
- [ ] `MINI_AGENT_DEPTH` 限制递归层数生效
- [ ] `bun test` 全绿（spawn 单测用 echo 子进程模拟）
- [ ] `git tag ch15-subagent-end`
