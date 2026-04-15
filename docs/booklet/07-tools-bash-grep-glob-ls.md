# 第 7 章 — 工具 II：Bash / Grep / Glob / Ls + 权限确认

## 开场问题

第 6 章给 mini-agent 加了文件读写。但 coding agent 的另一半灵魂是**会跑命令**：跑测试、跑 lint、跑 git、跑构建。

> 怎么让模型跑 shell 命令？又怎么不让它误删我硬盘？

本章四个工具：`bash`（执行命令）、`grep`（搜代码）、`glob`（找文件）、`ls`（列目录）。其中 `bash` 最危险，所以同步引入**权限确认**机制：每次跑命令前问你 y/n/a。

> ⚠️ 本章的 bash **没有沙箱**，模型有什么权限你就有什么权限。第 8 章会专门做沙箱。如果你担心，先把本章读完作为骨架理解，再到第 8 章把沙箱接上再启用。

## 原理

### `bash` 的形状

最简单粗暴：

```ts
const proc = Bun.spawn({
  cmd: ["sh", "-c", args.command],
  cwd: args.cwd ?? ctx.cwd,
  stdout: "pipe",
  stderr: "pipe",
});
const stdout = await new Response(proc.stdout).text();
const stderr = await new Response(proc.stderr).text();
const exit = await proc.exited;
```

为什么 `sh -c <command>` 而不是 `["git", "diff"]`？

- 模型生成的 command 经常带管道、重定向、`&&`、`$VAR`——`sh -c` 一次性支持
- 缺点：shell 注入风险——但反正是 agent 自己生成的命令，沙箱才是真正的隔离层

### 三层防御

只用 `Bun.spawn` 跑命令是不安全的。我们叠三层防御：

1. **权限确认**（本章）：每次问用户 y/n/a，把"该不该跑"决定权交回人
2. **沙箱**（第 8 章）：把"能跑什么"在系统层兜底——即使用户说 y，bwrap / sandbox-exec 也能限制网络/磁盘
3. **超时 + 输出截断**（本章）：防 agent 跑死循环或被无限输出炸 context

第二层第 8 章再上。本章先做第 1、3 层。

### 权限三态

```ts
type PermissionDecision = "allow_once" | "allow_always" | "deny";
```

- `y` → allow_once：本次放行，下次再问
- `a` → allow_always：本次启动后续不再问这个工具名
- 其他 / 超时 60s → deny：当作 `{ ok: false, content: "用户拒绝" }` 喂回模型

`always` 是**进程级**——重启 mini-agent 后重置。要"永久白名单"得改 config（第 13 章）。

### 权限怎么挂进 agent loop

修改 `agentLoop`，加可选 `permission?: PermissionChecker`：

```ts
if (tool.needs_permission && opts.permission) {
  const decision = await opts.permission.check(tool.name, args);
  if (decision === "deny") {
    result = { ok: false, content: "用户拒绝了该工具调用" };
    yield { kind: "tool_result", call, result };
    history.push({ ... });
    continue;
  }
}
const ctx = tool_ctx_factory(call.id);
result = await tool.execute(args, ctx);
```

注意：

- **拒绝时仍要往 history 里塞 tool 消息**——否则模型不知道这次调用结果，下一轮会重试同一个调用
- **PermissionChecker 是接口**：CLI 走 stdin 问，TUI 可以走弹窗，测试可以塞 `StaticPermissionChecker("allow_once")` 全部放行

### `grep` / `glob` / `ls` 不需要权限

这三个**只读**——读文件名、读目录、搜内容。最坏后果是返回点你不想给模型看的东西，但不会改变系统状态。我们设 `needs_permission: false`，不打扰用户。

### `grep` 的 ripgrep fallback

```ts
const have_rg = await commandExists("rg");
const cmd = have_rg
  ? ["rg", "--no-heading", "--line-number", "--color=never", ...]
  : ["grep", "-rEn", "--color=never", ...];
```

理由：

- `rg` 比 `grep` 快 5–10 倍，且默认会跳过 `node_modules` / `.git`
- 但读者不一定装了，也不能让 agent 因为缺 `rg` 就罢工

## 最小实现

文件：`src/tools/{bash,grep,glob,ls,permission}.ts` + 修改 `src/agent/loop.ts`、`src/cli.ts`。

完整代码见仓库；这里只贴关键骨架。

### `permission.ts`

```ts
export class StdinPermissionChecker implements PermissionChecker {
  async check(tool_name: string, args: unknown): Promise<PermissionDecision> {
    if (this.auto_allow.has(tool_name) || this.state.is_always_allowed(tool_name)) return "allow_once";
    if (this.auto_deny.has(tool_name)) return "deny";

    const question = `\n[权限] 调用 ${tool_name}(${truncate(JSON.stringify(args), 200)})？(y/n/a) `;
    const answer = await Promise.race([
      this.prompt(question),
      new Promise<string>((r) => setTimeout(() => r("n"), this.timeout_ms)),
    ]);

    if (answer.trim() === "y") return "allow_once";
    if (answer.trim() === "a") { this.state.mark_always_allowed(tool_name); return "allow_always"; }
    return "deny";
  }
}
```

### `bash.ts`

要点已讲过。完整代码：

```ts
const proc = Bun.spawn({ cmd: ["sh", "-c", args.command], cwd, stdout: "pipe", stderr: "pipe", env: process.env });
const timer = setTimeout(() => { try { proc.kill("SIGTERM"); } catch {} }, timeout);
const [stdout, stderr] = await Promise.all([
  new Response(proc.stdout).text(),
  new Response(proc.stderr).text(),
]);
const exit = await proc.exited;
clearTimeout(timer);

const truncated = combined.length > 32_000;
const out = truncated ? combined.slice(0, 32_000) + "\n[...truncated]" : combined;
return { ok: exit === 0, content: `$ ${args.command}\n[exit=${exit}]\n${out}`, metadata: { truncated, bytes: out.length } };
```

### `grep.ts` / `glob.ts` / `ls.ts`

简短，看仓库即可。`glob` 用 Bun 内置的 `Glob`；`ls` 用 `readdirSync` + `statSync` 标记目录。

### CLI 接入权限

```ts
const permission_state = new InMemoryPermissionState();
const permission = new StdinPermissionChecker(
  permission_state,
  new Set(),       // auto_allow
  new Set(),       // auto_deny
  (q) => new Promise((resolve) => rl.question(q, resolve)),
);

// agentLoop({ ... permission, ... })
```

## 跑一跑

```bash
bun run start
```

```
mini-agent 0.1.0-ch07
model: doubao-seed-1-6-250615
tools: read, write, edit, bash, grep, glob, ls
写文件 / 跑命令前会问你 y/n/a。输入 /exit 退出。
> 看看当前目录都有哪些 ts 文件，统计一下行数

[tool] glob({"pattern":"**/*.ts"})... ✓
[tool] bash({"command":"wc -l src/**/*.ts"})...
[权限] 调用 bash({"command":"wc -l src/**/*.ts"})？(y/n/a) y
 ✓
当前 src/ 下共 17 个 .ts 文件，总行数约 1500 行。
```

测试：

```bash
bun test
```

```
 49 pass
 0 fail
```

新增 10 个测试：5 个 permission（auto_allow/deny、always、超时）、4 个 bash（stdout/exit/cwd/stderr）。grep/glob/ls 因为依赖文件系统状态，集成测试到第 13 章再补。

## 坑 / 边界

1. **bash 没沙箱**——下一章必读。在没接沙箱前，至少不要让 agent 在生产仓库的 main 分支上跑
2. **大输出会撑爆 context**。我们截到 32k 字符。模型可能因此读到一半的 stack trace；如果需要完整可以让模型自己跑 `head -200`
3. **权限超时 60s 视为 deny**。如果你忘了在终端输 y 就离开了，模型不会无限挂起
4. **环境变量泄露**。`env: process.env` 把你所有环境变量传给子进程——包括 `ARK_API_KEY`！第 8 章沙箱会过滤
5. **stdin 不通**：bash 工具不接受 input。模型让你装包跑 `apt install ...` 卡在 [Y/n] 时会超时。`-y` / `--yes` 这类 flag 让模型自己加

## 对照 pi-mono

- `packages/coding-agent/src/core/tools/bash.ts` —— pi-mono 的 bash，多了**流式 stdout**（边跑边推，不等结束）
- `packages/coding-agent/src/core/tools/grep.ts` —— 和我们几乎一样，多了 search-and-replace 模式
- `packages/coding-agent/src/core/bash-executor.ts` —— pi-mono 的 bash 执行抽象，支持自定义 BashOperations（沙箱、不同 shell 后端等）
- `packages/coding-agent/src/core/extensions/types.ts` 中的 `before_tool_call` —— pi-mono 的扩展系统可以拦截工具调用、改参数、注入权限策略

对照重点：

- pi-mono 的权限是通过**扩展事件 `before_tool_call`** 实现，不是硬编码 `permission?:` 参数。这让外部插件能完全替换权限策略（例如读 SaaS 的 ACL）
- pi-mono 的 bash 流式更新让 UI 能实时看 stdout，而我们要等命令结束才返回——后者节奏简单但用户体验差。如果你后续做 TUI（第 14 章），会想加上流式

## 本章作业（可选）

1. 给 `bash` 加 `--unsafe-bash` CLI 启动参数：传了之后，bash 工具的 `needs_permission` 在本次启动期间变 false（不再每次问）。提示：在 cli.ts 把开关丢进 auto_allow set
2. 给 `grep` 加 `case_sensitive: boolean` 参数

## 章末 Checkpoint

`ch07-end` —— 完整 7 个工具就位 + 权限确认就位。下一章把"安全"的另一半补上：**沙箱**——让"用户说 y"后系统仍然能限制 agent 能做什么。
