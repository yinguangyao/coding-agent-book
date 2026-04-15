# 第 13 章 — Slash 命令、配置文件与可发布 CLI

## 开场问题

到第 12 章，mini-agent 的**内核**完整了：

- 第 1-2 章：HTTP + SSE + 流式
- 第 3 章：工具调用
- 第 5 章：agent loop
- 第 6-7 章：文件工具 + bash 工具 + 权限
- 第 8 章：沙箱
- 第 9 章：system prompt + skill
- 第 10 章：session 落盘 + resume + fork
- 第 11 章：上下文压缩
- 第 12 章：hook 扩展系统

**功能闭环**，但它还**不像一个工具**——

- API key / base URL / 模型 ID **写死在 `cli.ts` 里**，换模型得改源码
- 交互态只有 `/exit` `/compact` 两条命令；想列 session、看 skill、fork、换模型？只能重启带参数
- 没有 `-p` 单次模式，没法塞进 `mini-agent -p "xxx" | jq` 这种管道
- 启动命令是 `cd examples/mini-agent && bun run src/cli.ts`，README 里看着像施工说明

> 怎么把它打磨成 `mini-agent -p "看下 README"` 这种**用户不关心你怎么写的**工具？

本章做四件事：

1. **配置文件**：单个 JSON + zod schema，首次启动自动创建
2. **Slash 命令**：`/help /model /compact /fork /resume /clear /skills /exit /quit`
3. **CLI 旗标**：`-p` / `--resume` / `--session` / `--model` / `--cwd` / `--unsafe-bash` / `--list` / `--no-skills` / `--no-hooks` / `-h` / `-v`
4. **Bun build 单文件二进制**：`bun build --compile` 打一个 ~50MB 的可执行文件

做完你就能 `bun link`，之后在任何目录敲 `mini-agent` 直接用。

## 原理

### 配置：一个文件、一份 schema、一处真相

路径约定：

```
~/.mini-agent/config.json   ← 用户编辑的配置
src/config/schema.ts        ← 程序唯一信任的形状（zod schema）
src/commands/config.ts      ← 读 + 校验 + 默认填充
```

加载流程严格三步：

1. **文件不存在**：自动 `mkdir -p` 父目录 + 写一份最小默认 config，**返回 `created: true`** 让 cli 打一行提示让用户去 export API key
2. **JSON 解析失败**：抛错，调用方退出（exit code 1）
3. **zod 校验失败**：把 `issues[]` 每条格式化成 `  - 字段路径: 错误原因`，让用户知道改哪

**我们故意不做的事**：

- **不做热重载**。schema 变化常常牵动初始化（sandbox backend / skill 目录 / permission allow-list），重启代价很低（<1 秒），搞 file watcher 反而引入状态 bug。
- **不做层级合并**（user config ⊕ project config ⊕ env override）。pi-mono 这么做是因为它要服务团队——项目里的 `.pi/config.json` 能 override 用户的。mini-agent 单人玩，命令行旗标就是"临时 override"，不需要再引入一套层级合并规则。
- **`/model` 不写回 config**。切换是 session 局部行为，写一条事件进 jsonl 就够（读者作业）。把运行期选择持久化到磁盘是用户容易混的心智。

### Config 的 zod schema

看 `src/config/schema.ts` 里的核心声明：

```ts
export const ConfigSchema = z.object({
  provider: z.object({
    base_url: z.string().url().regex(/^https:\/\//, "must be https://"),    // (1)
    api_key_env: z.string().regex(/^[A-Z_][A-Z0-9_]*$/, "must be a valid env var name"),  // (2)
    default_model: z.string().min(1),
  }),
  models: z.record(z.string(), ModelEntry).default({}),                      // (3)
  sandbox: z.object({
    mode: z.enum(["auto", "sandbox-exec", "bwrap", "docker", "off"]),
    allow_bash_without_sandbox: z.boolean().default(false),
  }),
  permissions: z.object({
    auto_allow: z.array(z.string()).default([]),
    auto_deny: z.array(z.string()).default([]),
  }).default({ auto_allow: [], auto_deny: [] }),
  skills_dirs: z.array(z.string()).default([]),
  mcp_servers: z.record(z.string(), McpServer).optional(),                   // (4)
});
```

几个细节：

- **(1) `base_url` 必须是 `https://`**。内置安全约束——防止用户配置错误导致 API key 走明文 HTTP 发出去。校验失败时用户看到的错是 `"must be https://"`，清晰。
- **(2) `api_key_env` 只接受合法的 env var 名字**（大写字母、下划线、数字开头不算）。比如 `ARK_API_KEY` 合法、`ark-api-key` 被拒。避免用户配错后 `process.env[...]` 永远取不到。
- **(3) `models: z.record(...).default({})`**：model 别名表，允许空。形如 `{ "fast": { model_id: "doubao-seed-lite", context_window: 32000, supports_tools: true } }`。用户用 `--model fast` 就能切。
- **(4) `mcp_servers: optional()`**：MCP server 配置（第 15 章 subagent 才用到），先占位。

`DEFAULT_CONFIG` 只填"跑得起来"的最小值：

```ts
export const DEFAULT_CONFIG: Config = {
  provider: {
    base_url: "https://ark.cn-beijing.volces.com/api/v3",
    api_key_env: "ARK_API_KEY",
    default_model: "doubao-seed-1-6-250615",
  },
  models: {},
  sandbox: { mode: "auto", allow_bash_without_sandbox: false },
  permissions: { auto_allow: [], auto_deny: [] },
  skills_dirs: [],
};
```

首次启动写这份进去，用户打开看到清爽的几行 JSON，知道从哪儿改起。

### `loadConfig` 的实现

```ts
export function loadConfig(path: string = getConfigPath()): LoadResult {
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(DEFAULT_CONFIG, null, 2));
    return { config: DEFAULT_CONFIG, path, created: true };               // (1)
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8"));
  } catch (err) {
    throw new Error(`config 解析失败 (${path}): ${(err as Error).message}`);  // (2)
  }

  const parsed = ConfigSchema.safeParse(raw);                             // (3)
  if (!parsed.success) {
    throw new Error(formatZodError(parsed.error, path));
  }
  return { config: parsed.data, path, created: false };
}
```

- **(1) `created: true`** 是首次启动信号。cli.ts 收到会打印 `[config] 已写入默认配置: /path`，顺带提示用户 `export ARK_API_KEY=...`。
- **(2) JSON 解析错误**抛带路径的异常——`JSON.parse` 原生的错 `Unexpected token } in JSON at position 42` 不带文件名，用户调试会懵。
- **(3) `safeParse`** 而不是 `parse`：前者返 `{ success, data | error }`，后者直接 throw。这里我们想自己格式化错误信息，所以用 safeParse 拿到 ZodError 对象再 `formatZodError` 成多行文本。

### Slash 命令：一层薄分发

**为什么 slash 命令要本地分发，不走 LLM？**

假设你做 `/help` 走模型——发 "show help" 给模型让它回。有几个明显缺点：

1. **消耗 token**。用户打 10 次 `/help` 就是 10 次 API 调用，钱和延迟都花了。
2. **模型可能 hallucinate 触发**。你跟模型说 `"帮我写个脚本"`，模型某天训练时看过 `/help` 就回 `"我建议你先 /help"`——把字面 slash 命令写进对话里，下一轮你 copy-paste 就真的触发了。
3. **非确定**。LLM 可能今天能正确处理 `/model fast`，明天就忘了。

所以铁规矩：**以 `/` 开头的用户输入行走本地分发，根本不进 messages**。只有纯文本才送到 provider。

### parseSlash / dispatchSlash 分层

```ts
parseSlash("/model fast")  →  { name: "model", args: ["fast"] }
dispatchSlash(line, handlers) ──┬─ /exit /quit  → { exit: true }
                                ├─ /clear       → { clear: true }
                                ├─ 已知命令     → handlers.xxx(args)
                                └─ 未知         → { lines: ["未知命令..."] }
```

**parseSlash 是纯函数**——只根据字符串返 `{name, args}`。没有副作用，没有闭包，没有 IO。这让单元测试极简：

```ts
expect(parseSlash("  /MODEL  fast  ")).toEqual({ name: "model", args: ["fast"] });
```

几行就能把 "大小写规范化 / 多空格容错 / 前后 trim / 空 slash" 全测完。

**dispatchSlash 是个 switch**——按 name 分派到 handlers 里对应的函数。handlers 接口（`SlashHandlers`）：

```ts
export interface SlashHandlers {
  help:    () => Promise<SlashOutput>;
  model:   (alias_or_id?: string) => Promise<SlashOutput>;
  compact: () => Promise<SlashOutput>;
  fork:    (message_id?: string) => Promise<SlashOutput>;
  resume:  (session_id: string) => Promise<SlashOutput>;
  skills:  () => Promise<SlashOutput>;
}
```

**cli.ts 实现这些 handler 时，闭包捕获当前 session 的可变状态**（`history` 数组、`store` 实例、`model` 字符串）。这部分就不纯了——但反正实际操作必然要改这些状态，不纯是本质。

**为什么拆两层**？测试面：
- `parseSlash` 100% 单测覆盖（纯函数）
- `dispatchSlash` 用一个 stub `SlashHandlers` 对象（每个 handler 返固定字符串）测"路由是否正确"
- 真实 handler 的业务逻辑（compact / fork）已在第 10-11 章测过

这样 slash 这一整块的测试不到 100 行，也没有 mock 文件系统 / mock network 的烂摊子。

### SlashOutput 的设计

```ts
export interface SlashOutput {
  lines: string[];      // 要打印给用户的内容，一行一条
  exit?: boolean;       // 调用方该退出 REPL
  clear?: boolean;      // 调用方该清屏
}
```

用"返回一个描述对象 + 调用方去执行"的模式而不是 handler 自己打印、自己 `process.exit()`——这样**handler 可测**。测试里检查 `result.lines` / `result.exit` 就行，不需要 mock `console.log` 和 `process.exit`。

### 八条 slash 命令各干什么

| 命令 | 行为 |
|---|---|
| `/help` | 打印所有命令的一行说明 + Ctrl-C / Ctrl-D 快捷键 |
| `/model [alias]` | 无参数列出 config.models 里的别名表；带别名提示切换（要重启） |
| `/compact` | 强制触发压缩（第 11 章），`force: true` |
| `/fork [msg_id]` | 从当前消息或指定消息 id 分叉出新 session（第 10 章），提示用户重启切换 |
| `/resume <id>` | 切换到指定 session——当前版本只提示重启（真正做切换会涉及到 history 重建、store 重开、index 更新，留作业） |
| `/clear` | 清屏（`\x1b[2J\x1b[H` 两个 ANSI 转义序列：清显示 + 光标回顶） |
| `/skills` | 列已加载的 skill（第 9 章） |
| `/exit` `/quit` | 退出 REPL |

**关键点**：`/fork` 和 `/resume` 都**不切换当前 session**，只是新建或提示。为什么？切换一个活着的 session 涉及：
- 把当前 history 存盘、合并最新状态
- 关掉当前 SessionStore 的文件句柄
- 重新 `resolveLineage(new_id)` + `replay(...)` 拿新 history
- 更新 session 索引 index.jsonl

做对容易、做错（比如写错文件）烦得要命。教学版只把"新建 session"这步做了，让用户自己重启。pi-mono 的正经实现：`packages/coding-agent/src/core/session-manager.ts`。

### CLI 旗标：契约就是契约

`contracts/cli.md` 列了 9 个旗标 + 4 个环境变量。严格对齐：

| 旗标 | 意图 | 注意 |
|---|---|---|
| `-p / --print <prompt>` | **Print 模式**：跑一次输出后退出 | 可塞管道，无 banner |
| `--resume <id>` | 接着指定 session 的 history 继续 | 和 `-p` 冲突 |
| `--session <id>` | 新建但手动指定 id | 多用于测试（可预测的 id） |
| `--model <alias-or-id>` | 覆盖模型 | 先查 config.models 别名表，没命中就透传 |
| `--cwd <path>` | 覆盖工作目录 | 影响 CLAUDE.md 加载、bash 默认 cwd |
| `--unsafe-bash` | **关沙箱** | 必须显式；内置 warn |
| `--list` | 列 session 后退出 | session index 用 |
| `--no-skills` | 本次启动不加载 skill | 隔离调试 |
| `--no-hooks` | 本次启动不加载 hook | 隔离调试 |
| `-h / --help` | 帮助 | 退出 |
| `-v / --version` | 版本 | 退出 |

环境变量 4 个：`ARK_API_KEY` / `MINI_AGENT_HOME`（覆盖 `~/.mini-agent`）/ `MINI_AGENT_CONFIG`（直接指定 config 文件路径）/ `MINI_AGENT_MODEL`（默认模型）。

**为什么 `-p` 与 `--resume` 冲突？**

- `-p` 的语义是 "一次性、无状态、拿到答案就走"——**不写盘**、**不读历史**。
- `--resume` 的语义是 "接着昨天的历史继续"——**要读历史、要写盘**。

两个组合起来问题：要不要把这次 `-p` 的结果写进旧 session？写了用户不知情（他以为 `-p` 无副作用），不写的话 `--resume` 的 history 又不完整。**语义不可调和，直接禁止**。在 `parseFlags` 之后显式检查并退出：

```ts
if (flags.print && flags.resume) {
  console.error("--print 与 --resume 冲突");
  process.exit(1);
}
```

### `parseFlags` —— 一个手写的 30 行 argv parser

```ts
function parseFlags(argv: string[]): CliFlags {
  const out: CliFlags = {
    unsafe_bash: argv.includes("--unsafe-bash"),               // (1)
    no_skills: argv.includes("--no-skills"),
    no_hooks: argv.includes("--no-hooks"),
    list: argv.includes("--list"),
    help: argv.includes("-h") || argv.includes("--help"),
    version: argv.includes("-v") || argv.includes("--version"),
  };
  const pick = (...names: string[]): string | undefined => {   // (2)
    for (const n of names) {
      const i = argv.indexOf(n);
      if (i >= 0) return argv[i + 1];
    }
    return undefined;
  };
  out.resume = pick("--resume");
  out.session = pick("--session");
  out.model = pick("--model");
  out.cwd = pick("--cwd");
  out.print = pick("-p", "--print");
  return out;
}
```

- **(1) 布尔旗标**直接 `argv.includes("--xxx")`。不检查紧跟一个值——`--unsafe-bash` 后面跟啥都不重要。
- **(2) 带值旗标**用 `pick`：找到 `--xxx` 的位置，取下一个元素作值。支持多别名（`-p` 和 `--print` 同一参数）。

为什么不用 `commander` / `yargs` / `cac`？

- 教学意图：argv 解析就是个数组遍历，让读者看清楚。
- 依赖成本：多一个依赖，Bun build 多几 MB
- 功能够用：没有子命令、没有嵌套选项、30 行搞定

真要做 `mini-agent new` `mini-agent list` `mini-agent run ...` 这种**多子命令**的 CLI，再换 commander。

### Ctrl-C 两段式

在 agent CLI 里 Ctrl-C 有两个意图冲突：

- 当前模型正在流式输出 / 工具正在跑 —— 用户想**中止这次请求**但**不关 CLI**
- 空闲状态（光标停在 `>` 提示符）—— 用户想**退出整个进程**

标准终端的 Ctrl-C 是 SIGINT 直接杀进程，太粗暴。我们做两段式：

```ts
let active_abort: AbortController | null = null;                // (1)
let last_sigint = 0;                                            // (2)

process.on("SIGINT", () => {
  if (active_abort) {                                           // (3)
    active_abort.abort();
    console.log("\n[interrupt] 当前请求已中止。再次按 Ctrl-C 退出。");
    last_sigint = Date.now();
    return;
  }
  const now = Date.now();
  if (now - last_sigint < 2000) {                               // (4)
    rl.close();
    return;
  }
  last_sigint = now;
  console.log("\n再次按 Ctrl-C 退出，或 /exit。");
});
```

逐段：

- **(1) `active_abort`**：当前是否有活跃请求。有就是 AbortController；没有（空闲态）就是 null。runTurn 开始时 `new AbortController()` 赋给它，结束时 `= null`。
- **(2) `last_sigint`**：**时间戳**而不是 boolean。为什么？想一个场景：
  - 用户按一次 Ctrl-C 中断当前请求 → `last_sigint = 当前时间`
  - 用户干别的，10 分钟后不小心按了一下 Ctrl-C
  - 如果是 boolean，这一下就直接退出了——用户懵逼
  - 用时间戳 + 2 秒窗口，10 分钟后那一下被当**新的第一次**提示，不会误退
- **(3) 有活跃请求**：调 `abort()`。`AbortController.signal` 绑给了 fetch（chatStream）和 bash tool（`Bun.spawn`），它们会 throw AbortError，runTurn 的 catch 捕获打印 `当前请求已中止`。**不关 CLI**。
- **(4) 空闲 + 2 秒内二次按**：真退出。`rl.close()` 触发 readline 的 close 事件，我们的 close handler 里 persist + 打招呼 + `process.exit(0)`。

**别试图在一个按键里既中断又退出**——用户心智里这是两件事。

### `bun build --compile` —— 单文件二进制怎么做到的

```bash
bun build src/cli.ts --compile --minify --outfile=mini-agent
```

三个 flag：

- **`--compile`**：把你的代码 + **Bun runtime** + 所有 dependencies 打成一个文件。产物是 ELF/Mach-O 可执行——用户机器**不需要装 Bun**。
- **`--minify`**：压缩代码（删注释、短变量名、合并字面量）。对最终体积帮助有限（大头是 runtime），但启动快一点点。
- **`--outfile=mini-agent`**：输出文件名。

产物 ~50MB，其中你的代码大概 200KB，剩下全是 Bun runtime（JavaScriptCore 引擎 + 各种 native 模块）。

**为什么这么大？**

- V8 / JSC 编译后的动态 linker stub 就要 10+ MB
- 加了 TypeScript transpiler、HTTP client、文件系统 API、各种标准库
- 没法裁剪——runtime 是整体 link 进去的

**50MB 值吗？** 对"装一次用一年"的命令行工具完全值——你 IDE 随便一个插件都这么大。用户装 Bun（~100MB）再跑源码的心理成本远高于下载一个 50MB 单文件。

替代方案对比：

| 方案 | 产物大小 | 用户要装什么 |
|---|---|---|
| 只发布源码 | 几百 KB | Bun 或 Node + 手动 deps install |
| `bun build` 不带 `--compile` | 几 MB（打成单 JS） | Bun |
| `bun build --compile` | ~50 MB | 啥都不用 |
| 用 `pkg` / `nexe` 打 Node 版本 | ~70 MB | 啥都不用 |

### `package.json` 的 `bin` 字段让 `mini-agent` 变全局命令

```json
{
  "name": "mini-agent",
  "bin": { "mini-agent": "./src/cli.ts" },
  ...
}
```

`bin` 字段告诉 npm/bun 一件事：**安装这个包时，把 `./src/cli.ts` 作为一个叫 `mini-agent` 的可执行命令注册到 PATH 上**。

本地开发时：

```bash
cd examples/mini-agent
bun link            # 把当前目录注册成全局链接
# 之后任何终端敲 mini-agent 都指到这个目录的 cli.ts
mini-agent --version
```

发布到 npm：

```bash
npm publish         # 用户 npm i -g mini-agent 后全局可用
```

`./src/cli.ts` 首行有 `#!/usr/bin/env bun` shebang——Unix 系统靠这行决定用哪个解释器跑。打包成二进制后 shebang 不起作用（二进制自己就是解释器），但本地开发 / npm install 版本必须有。

### 退出码约定

```
0    正常退出
1    用户错误（config 坏 / 缺 API key / --print 和 --resume 冲突）
2    内部错误（main() 的 catch 到未预期异常）
130  SIGINT 终止（128 + 2，Unix 约定）
```

用户/shell 可以根据 exit code 做脚本判断：

```bash
mini-agent -p "..."
if [ $? -ne 0 ]; then echo "agent 失败了"; fi
```

0 和非 0 的区分在脚本场景很重要。pi-mono 为每个错误类别单独定了 code（3-9），我们只分三档，够用。

## 最小实现

上面的原理小节基本贴过所有关键代码了。这里再串一遍 cli.ts 里的主流程骨架：

```ts
async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2));

  if (flags.help)    { console.log(HELP_TEXT); return; }        // (1)
  if (flags.version) { console.log(VERSION);   return; }
  if (flags.list)    { printSessionList();     return; }
  if (flags.print && flags.resume) {
    console.error("--print 与 --resume 冲突");
    process.exit(1);
  }

  const { config, created } = loadConfig();                     // (2)
  if (created) console.log(`[config] 已写入默认配置: ...`);

  const api_key = process.env[config.provider.api_key_env];     // (3)
  if (!api_key) {
    console.error(`请先设置 ${config.provider.api_key_env}`);
    process.exit(1);
  }

  // 初始化：model / client / tools / sandbox / skills / hooks / session
  // ...（前几章的拼装，省略）

  if (flags.print) {                                            // (4)
    await runTurn(flags.print);
    rl.close();
    return;
  }

  // REPL 主循环 + SIGINT 处理（上面讲过的 two-stage）
  const ask = (): void => {
    rl.question("> ", async (line) => {
      const text = line.trim();
      if (!text) return ask();

      const slash_result = await dispatchSlash(text, slash_handlers);
      if (slash_result) {                                        // (5)
        if (slash_result.exit)  return rl.close();
        if (slash_result.clear) process.stdout.write("\x1b[2J\x1b[H");
        for (const l of slash_result.lines) console.log(l);
        return ask();
      }

      await runTurn(text);                                       // (6)
      ask();
    });
  };

  rl.on("close", () => { persistNew(); console.log("再见。"); process.exit(0); });
  process.on("SIGINT", () => { /* 两段式，见原理 */ });
  ask();
}

main().catch((err) => { console.error(err); process.exit(2); }); // (7)
```

串一下：

- **(1)** 前三个 early exit 路径——help / version / list 拿到结果就退，**不进 REPL**。
- **(2) loadConfig**：失败就走 `.catch(...)` 退出码 1。
- **(3) API key 检查**：env var 名字由 config 决定，默认 `ARK_API_KEY`，用户换 provider 时改这个 config 字段。
- **(4) `--print` 分支**：跑一次 `runTurn(prompt)`，然后 `rl.close()` → `rl.on("close")` 触发 `persistNew()` + `process.exit(0)`。
- **(5) Slash 命令优先处理**——在 dispatchSlash 返回非 null 时根本不走 LLM 路径。这是"slash 本地分发、不消耗 token"的实现位置。
- **(6) 普通文本**才进 `runTurn` → agent loop → provider 请求。
- **(7) 兜底 catch**：main() 里任何 unhandled 异常（init 期抛错、AbortController 异常）都到这里，exit 2。

## 跑一跑

### 首次启动 → 自动写 config

```
$ mini-agent -p "hello"
[config] 已写入默认配置: /Users/you/.mini-agent/config.json
请先设置 ARK_API_KEY 环境变量（参考 .env.example）
$ echo $?
1
```

看文件：

```bash
cat ~/.mini-agent/config.json
```

```json
{
  "provider": {
    "base_url": "https://ark.cn-beijing.volces.com/api/v3",
    "api_key_env": "ARK_API_KEY",
    "default_model": "doubao-seed-1-6-250615"
  },
  "models": {},
  ...
}
```

设置 key 再跑：

```bash
export ARK_API_KEY=sk-xxx
mini-agent -p "列 examples/mini-agent/src 有哪些目录"
```

```
[tool] bash({"command":"ls examples/mini-agent/src"})... ✓
examples/mini-agent/src 下有这些目录：agent / commands / config / provider / session / tools / prompt。
```

注意 `-p` 模式**没有 banner**——脚本 grep 输出不会被污染。

### 交互态

```
$ mini-agent
mini-agent 0.1.0-ch13
session: s_01J...
model: doubao-seed-1-6-250615
sandbox: sandbox-exec
tools: read, write, edit, bash, grep, glob, ls
> /help
可用 slash 命令：
  /help      列出所有 slash 命令
  /model     [alias|id] 切换或列出模型
  /compact   手动触发上下文压缩
  /fork      [message-id] 从当前/指定消息分叉新 session
  /resume    <session-id> 切换到指定 session
  /clear     清屏
  /skills    列出已加载 skill
  /exit      退出（同 /quit / Ctrl-D）
快捷键：Ctrl-C 中断当前请求；再次按下退出；Ctrl-D 等同 /exit
> /skills
  git-helper  /Users/you/.mini-agent/skills/git-helper.md
> /fork
已 fork 到新 session: s_01K...（重启 mini-agent --resume s_01K... 切换）
> 帮我读一下 package.json
[tool] read({"path":"package.json"})... ✓
这个包是 mini-agent 0.1.0，scripts 里有 start / test / build / typecheck ...
^C
[interrupt] 当前请求已中止。再次按 Ctrl-C 退出。
^C
$ 
```

注意第一下 Ctrl-C **没**退出，第二下才退——两段式生效。

### 列 session

```
$ mini-agent --list
s_01K...  2026-04-15T08:12:00.000Z  "帮我读一下 package.json" ← s_01J...
s_01J...  2026-04-15T08:10:00.000Z  "列 examples/..."
```

### 打包成单文件

```bash
$ bun run build                # 等同于 bun build src/cli.ts --compile --minify --outfile=mini-agent
Bundled 42 modules in 320ms
  mini-agent     51.82 MB

$ file mini-agent
mini-agent: Mach-O 64-bit executable arm64

$ ./mini-agent --version
0.1.0-ch13

$ ./mini-agent -p "1+1=?"
2
```

复制 `mini-agent` 二进制到任意位置（`~/bin`、`/usr/local/bin`），加 PATH，全局可用。Linux 上 cross-compile 需要加 `--target=bun-linux-x64`。

### 跑测试

```bash
bun test
```

```
 134 pass
 1 skip
 0 fail
```

本章新增 19 个测试：

- `parseSlash` 3 个（纯函数）
- `dispatchSlash` 8 个（各命令路由正确 / 未知命令提示）
- `loadConfig` 4 个（文件不存在 / JSON 坏 / zod 不过 / 正常）
- `resolveModel` + `contextWindowFor` 4 个

注意**没有**集成测试真的跑 `bun build --compile`——那太慢。build 成功与否靠本地手动验。

## 坑 / 边界

1. **别让 slash 解析吃掉 LLM 输出**。模型有时在回答里写 `/path/to/file`，看着像 slash 命令——所以解析**只看用户输入行**，不扫 history 或模型输出。`dispatchSlash` 的调用点在 `rl.question` 回调里，保证是用户打进来的行。

2. **SIGINT 和 readline 的互动**。`process.on("SIGINT")` 会覆盖 readline 的默认处理。但有个坑：第一次按 Ctrl-C 在请求中时**不能**调 `rl.close()`，否则下一次 `rl.question` 直接挂掉（readline 已关闭）。我们代码里第一次只 abort、不关 rl，第二次才 `rl.close()`。

3. **`--print` 模式不打 banner**。`if (!flags.print) { console.log("mini-agent ..."); ... }` 用 `!print` 跳过。不然 `mini-agent -p "..." | jq` 会把 banner 喂给 jq 让它报错。

4. **`/fork` `/resume` 不切换 session**。实现起来要处理活着 SessionStore 的关闭、新 store 打开、history 清零重建、index 更新。做对很容易写错（文件句柄泄漏、写错 jsonl），教学版只打印提示，真正切换请参考 pi-mono 的 `session-manager.ts`。

5. **`bun build --compile` 后的二进制 ~50MB**。觉得太大可以去掉 `--minify` 看分布——绝大部分是 Bun runtime。你的代码是里面最小的部分。想进一步瘦身只能换 `pkg` / 走 docker 镜像路线。

6. **cross-compile 要加 target**。macOS 打的二进制不能直接在 Linux 跑。CI 要分别跑 `--target=bun-darwin-arm64` / `bun-linux-x64` / `bun-linux-arm64` 产出三个文件。

7. **config schema 升级**。当前版本没做 migration——你改 schema 给 `sandbox` 加新字段，老用户的 config.json 里没这字段 zod 会报错。解决方案（作业）：给 schema 加 `version: z.number().default(1)`，loadConfig 里检测到低版本就自动加字段 + 写回。

8. **`MINI_AGENT_HOME` 环境变量**。`getConfigPath()` / `getHooksDir()` / `getSkillsDir()` 都读 `MINI_AGENT_HOME`，默认 `~/.mini-agent`。**测试里必设一个临时目录**（`MINI_AGENT_HOME=/tmp/mini-agent-test`），否则测试会污染真实目录。

## 对照 pi-mono

| 关注点 | mini-agent | pi-mono |
|---|---|---|
| Slash 命令 | `src/commands/slash.ts` 一个 switch 约 30 行 | `packages/tui/src/slash-commands/` 一个目录每条命令一个文件 + 注册表 |
| 配置 schema | `src/config/schema.ts` 单文件 zod | `packages/coding-agent/src/core/config/` 拆成 provider/model/sandbox/permission 多文件 |
| 配置层级 | 单一文件 | user config ⊕ project config ⊕ env override |
| CLI 旗标 | `parseFlags` 30 行 indexOf | `packages/cli/src/commands/` 用 commander，多子命令多 help |
| 打包 | `bun build --compile` 一行 | `tsup` + npm publish + 多平台 binary 发布脚本 |
| 退出码 | 0/1/2/130 四档 | 每类错一个码（10 多档） |

**选择理由**：mini-agent 面向"我自己用一个月"的场景，pi-mono 面向"团队用一年+ 要升级要多 provider"的场景。规模不同，复杂度不同。**你自己写的 agent 不到 pi-mono 那个规模之前不要抄它的模块边界**——会过度工程。

## 本章作业（可选）

1. **`/model` 真切换**：保持运行期不退出，直接改 `model` 变量；写一条 `{ kind: "model_change", ts, model }` entry 到 session jsonl（第 10 章 SessionEntry union 要加 `"model_change"`）。
2. **config 版本迁移**：给 ConfigSchema 加 `version: z.number().default(1)`；loadConfig 里检测到低版本自动填新字段 + 写回文件。
3. **`/resume` 真切换**：新建一个 SessionStore、replay 新 lineage、`history.length = 0; history.push(...)`——对照第 10 章的 resume 代码写。
4. **多 provider**：config 里支持 `providers` 是数组而不是单对象，`--provider <name>` 运行期切换。对照 pi-mono 的 `api-registry.ts`。
5. **打包 CI**：写 GitHub Actions workflow，tag 触发时 matrix 跑 darwin-arm64 / linux-x64 / linux-arm64 三个 `bun build --compile`，产出传到 release。
6. **挑战**：实现 `mini-agent run <task.md>` 子命令——把 task.md 作为 prompt 跑到 agent 结束（finish_reason=stop 且无新 tool_call）。加上超时和最大步数。

## 章末 Checkpoint

`ch13-end` —— **主线完成（SC-002 ✅）**。你现在理解了：

- 单文件 JSON config + zod schema 的三步加载：不存在写默认 / JSON 坏退出 / zod 校验失败详细报错
- 为什么不做热重载 / 不做层级合并（单人用 vs 团队用的 trade-off）
- slash 命令**本地分发**不走 LLM 的三个理由：省 token、防 hallucinate、可预测
- `parseSlash` 纯函数 + `dispatchSlash` 闭包分层让测试清爽
- 8 条 slash 命令各干什么、为什么 `/fork` `/resume` 故意不真的切换
- CLI 旗标契约、`-p` vs `--resume` 冲突的原因
- Ctrl-C 两段式的设计动机（时间戳而不是 boolean）
- `bun build --compile` 怎么把 50MB runtime 打进二进制、值不值
- `package.json` 的 `bin` 字段让 `bun link` / `npm install -g` 注册全局命令
- 退出码 0/1/2/130 的行业约定

### 你现在有了什么

一个能装一次用一年的 CLI coding agent：
- 调 Ark（或任何 OpenAI 兼容 provider，改 config）
- 工具链：read / write / edit / bash / grep / glob / ls
- Bash 过沙箱（sandbox-exec / bwrap / docker）
- 支持 CLAUDE.md 和 skill
- Session 落盘 / resume / fork
- 上下文自动压缩
- Hook 扩展系统
- 单文件二进制 `mini-agent`

**小册主线到这里收束**。接下来：

- **附录 A**：mini-agent 各模块 ↔ pi-mono 实现的对照表
- **附录 B**：各章节踩过的坑集合
- **进阶章**（可选）：第 14 TUI 改造 / 第 15 Subagent / 第 16 MCP 集成
