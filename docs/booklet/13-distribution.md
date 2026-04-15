# 第 13 章 — Slash 命令 + 配置 + 可发布 CLI

## 开场问题

到第 12 章，mini-agent 的内核完整了：流式 / 工具 / 沙箱 / 系统 prompt / 会话 / 压缩 / hook。但它还不像一个**可以装一次用一年的工具**——

- 模型 / API 端点写死在 `cli.ts` 里，换模型要改源码
- 交互态除了 `/exit` `/compact` 没别的，想看 skill 列表？想换 session？只能重启
- 没有 print 模式，没法塞进脚本管道
- 启动一长串 `bun run src/cli.ts`，写在 README 里像道歉

> 怎么把它打磨成 `mini-agent -p "看下 README"` 这种**用户不关心你怎么写**的工具？

本章做四件事：**配置文件 + slash 命令 + 完整 CLI 旗标 + bun build 单文件二进制**。

## 原理

### 配置：一个文件、一份 schema、一处真相

```
~/.mini-agent/config.json   ← 用户编辑
src/config/schema.ts        ← 程序唯一信任的形状（zod）
src/commands/config.ts      ← 读 + 校验 + 默认填充
```

读法严格三步：

1. 文件不存在 → 写最小默认 + 提示用户去 `export ARK_API_KEY=…`
2. JSON 解析失败 → 报错退出（exit 1）
3. zod 校验失败 → 把 `issues[]` 一行行打出来，让用户知道改哪个字段

不做的事：

- **不做热重载**——schema 变化常常牵动启动期初始化（sandbox 后端 / skill 目录），重启代价低
- **不做层级合并**（用户配置 ⊕ 项目配置 ⊕ 命令行）——pi-mono 这么做是因为它要服务团队，mini-agent 单人玩，命令行旗标已经够了
- **`/model` 不写回 config**——切换是 session 局部行为，写一条 `model_change` entry 进 JSONL 就够

### Slash 命令：一层薄分发

行首 `/` 走本地，不进 provider。这条线**很重要**——意味着 `/compact` `/help` `/skills` 不消耗 token、不能被模型 hallucinate 触发。

```
parseSlash("/model fast")  →  { name: "model", args: ["fast"] }
dispatchSlash(line, handlers) ──┬─ /exit /quit  → { exit: true }
                                ├─ /clear       → { clear: true }
                                ├─ 已知命令     → handlers.xxx(args)
                                └─ 未知         → { lines: ["未知命令"] }
```

把**解析**和**执行**分开两个函数：解析是纯函数，几行测试就能把 7 种命令、空命令、未知命令、参数缺失全覆盖。执行是闭包，闭进 cli.ts 里那一堆可变状态（`history`、`store`、`model`），不便测试也无所谓。

### CLI 旗标：契约就是契约

`contracts/cli.md` 列了 9 个旗标 + 4 个环境变量。严格按它实现，不少不多：

| 旗标 | 意图 |
|---|---|
| `-p / --print <prompt>` | 一次性，写完即退 |
| `--resume <id>` | 接着昨天继续 |
| `--session <id>` | 新建但指定 id（多用于测试） |
| `--model <alias-or-id>` | 用 config.models 里的别名或直接传 id |
| `--cwd <path>` | 改工作目录（CLAUDE.md 加载、bash 默认 cwd） |
| `--unsafe-bash` | 关沙箱（必须显式） |
| `--list` | 列 session 后退出 |
| `--no-skills` / `--no-hooks` | 隔离调试 |
| `-h / --help` `-v / --version` | 标配 |

冲突约束：`-p` 与 `--resume` 不能同时给——前者是无状态一次性输出，后者是续接历史，混在一起语义不清。

### Ctrl-C：两段式

`process.on("SIGINT")` 看当前是不是有活跃请求：

- 有 → `abort_signal.abort()`，打印中断提示，**不退出**
- 无 → 第一次提示，2 秒内再按一次才退出

第二次按下的判断用时间戳而不是 boolean 标志位，这样空闲十分钟后再误按一次不会立刻关掉用户的 session。

### 打包：bun build --compile

```bash
bun build src/cli.ts --compile --minify --outfile=mini-agent
```

产物是一个单文件可执行（macOS / Linux），把 Bun runtime 也打进去——用户机器不需要装 Bun 也能跑。代价是文件 ~50MB；对 coding agent 这种**装一次用一年**的工具完全可接受。

## 最小实现

`src/commands/config.ts`：

```typescript
export function loadConfig(path = getConfigPath()): LoadResult {
    if (!existsSync(path)) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, JSON.stringify(DEFAULT_CONFIG, null, 2));
        return { config: DEFAULT_CONFIG, path, created: true };
    }
    const raw = JSON.parse(readFileSync(path, "utf-8"));
    const parsed = ConfigSchema.safeParse(raw);
    if (!parsed.success) throw new Error(formatZodError(parsed.error, path));
    return { config: parsed.data, path, created: false };
}
```

`src/commands/slash.ts`（节选）：

```typescript
export function parseSlash(line: string): ParsedSlash | null {
    const trimmed = line.trimStart();
    if (!trimmed.startsWith("/")) return null;
    const tokens = trimmed.slice(1).split(/\s+/).filter(Boolean);
    return { name: tokens[0]?.toLowerCase() ?? "", args: tokens.slice(1) };
}

export async function dispatchSlash(line: string, h: SlashHandlers) {
    const p = parseSlash(line);
    if (!p) return null;
    switch (p.name) {
        case "exit": case "quit": return { lines: [], exit: true };
        case "clear":              return { lines: [], clear: true };
        case "help":               return h.help();
        case "model":              return h.model(p.args[0]);
        // ...
        default: return { lines: [`未知命令: /${p.name}`] };
    }
}
```

`cli.ts` 里 SIGINT 处理：

```typescript
let active_abort: AbortController | null = null;
let last_sigint = 0;

process.on("SIGINT", () => {
    if (active_abort) {
        active_abort.abort();
        last_sigint = Date.now();
        return;
    }
    if (Date.now() - last_sigint < 2000) return rl.close();
    last_sigint = Date.now();
    console.log("再次按 Ctrl-C 退出。");
});
```

## 跑一跑

```bash
# 第一次启动会写默认 config
$ mini-agent -p "echo hello"
[config] 已写入默认配置: /Users/you/.mini-agent/config.json
请先设置 ARK_API_KEY 环境变量

$ export ARK_API_KEY=sk-xxx
$ mini-agent -p "看下 examples/mini-agent/package.json 的 scripts"
[tool] read({"path":"examples/mini-agent/package.json"})... ✓
当前 scripts 有：start / test / build / typecheck。

# 交互态
$ mini-agent
mini-agent 0.1.0-ch13
session: 01J...
> /help
可用 slash 命令：
  /help      列出所有 slash 命令
  /model     [alias|id] 切换或列出模型
  ...
> /skills
  git-helper  /Users/you/.mini-agent/skills/git-helper.md
> /fork
已 fork 到新 session: 01K...

# 打包
$ bun run build
$ ./mini-agent -v
0.1.0-ch13
```

## 坑与边界

**别让 slash 解析吃掉 LLM 输出**。模型有时候会在回答里写 `/path/to/file`，看着像 slash 命令——所以解析只看**用户输入行**，不看 history。

**SIGINT 在 bun REPL 里默认会触发 readline `close`**。我们手工 `process.on("SIGINT")` 后，readline 的默认行为就被覆盖了，但要注意：第一次按 Ctrl-C 在请求中时**不能**调 `rl.close()`，否则下次 `rl.question` 直接挂掉。

**`--print` 模式不要打印启动 banner**。脚本会 grep 输出，banner 会污染。我们靠 `if (!flags.print)` 显式跳过那段 console.log。

**`/fork` 后并不切换当前 session**——只是新建一个 fork 文件，提示用户重启。原因是切换涉及到当前 history 重建、store 重新打开、index 更新，做对很容易，做错（写错文件）很烦，留给读者作业。pi-mono 的实现可看 `packages/coding-agent/src/core/session-manager.ts`。

**bun build --compile 后的二进制 ~50MB**。觉得太大可以去掉 `--minify` 看分布——绝大部分是 Bun runtime 本身，不是你的代码。

## 对照 pi-mono

| 关注点 | mini-agent | pi-mono |
|---|---|---|
| Slash 命令解析 | `src/commands/slash.ts` 30 行 switch | `packages/tui/src/slash-commands/` 一个目录 / 命令 + 注册表 |
| 配置 schema | `src/config/schema.ts` 单文件 zod | `packages/coding-agent/src/core/config/` 拆成 provider/model/sandbox/permission 多文件 |
| 配置层级 | 单一文件 | user config ⊕ project config ⊕ env override |
| CLI 旗标 | `parseFlags` 30 行 indexOf | `packages/cli/src/commands/` 用 commander，子命令子帮助 |
| 打包 | `bun build --compile` 一行 | `tsup` + npm publish + 多平台 binary 发布脚本 |

mini-agent 的 13 章选择**少做两个量级**。你想做团队版 → 跳到 pi-mono 学；你想做自己用的 → 13 章已经够。

## 章末 checkpoint

- [x] `~/.mini-agent/config.json` 不存在时自动写默认值
- [x] `bun test` 全绿（包含 19 个新 slash + config 测试）
- [x] `mini-agent -p "..."` 可用，输出无 banner
- [x] `mini-agent --help` `--version` 工作
- [x] `/help /model /compact /fork /resume /clear /skills /exit /quit` 全可用
- [x] Ctrl-C 中断当前请求；再按一次退出
- [x] `bun run build` 产出单文件 `mini-agent` 二进制
- [ ] `git tag ch13-end` —— **主线完成（SC-002 ✅）**

接下来：附录 A（pi-mono 对照表）、附录 B（坑总结），或挑一个进阶章（14 TUI / 15 Subagent / 16 MCP）。
