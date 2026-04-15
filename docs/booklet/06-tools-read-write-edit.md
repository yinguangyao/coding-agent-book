# 第 6 章 — 工具 I：Read / Write / Edit

## 开场问题

第 5 章我们搭好了 agent loop，但只有一个假工具 `get_weather`。从这一章开始，mini-agent 第一次真正接触你的代码：

> 怎么让模型读文件、写文件、改文件？

听起来简单——`fs.readFileSync()`、`fs.writeFileSync()`，包成工具就行。但坑都在细节里：

- 读了 50MB 的 `package-lock.json` 把上下文窗口炸了
- 写文件中途进程被杀，文件半截损坏
- 让模型每次改两行都重写整份 1000 行——token 烧光
- 改文件时 `old_string` 在文件里有 3 处匹配，结果改错了

本章三个工具：`read`、`write`、`edit`，分别解决"读得稳"、"写得稳"、"改得准"。做完之后 mini-agent 已经能干一些真活了——这就是 spec 标的 **MVP 周末里程碑**。

## 原理

### 三个工具的分工

| 工具 | 用途 | 何时不该用 |
|---|---|---|
| `read` | 读文件内容 | 文件很大且只想要一段 → 用 `start_line`/`end_line` |
| `write` | **全量**覆盖文件 | 只想改几行 → 用 `edit`，省 token 又安全 |
| `edit` | 把文件中一段文本替换成另一段 | 文件不存在 → 用 `write` 创建 |

让模型清楚知道**何时用哪个**——`description` 字段要明示，否则模型会乱选（典型：用 write 改一个 1000 行文件中的 2 行）。

### 关键设计：`edit` 的"唯一匹配"约束

`edit` 工具的精华在于：

> `old_string` 必须在文件中**唯一出现**，否则报错。

为什么？

- 如果 `old_string` 是 `let x`，文件里有 5 处，模型本来想改第 3 处，结果 `replace` 改到第 1 处——bug 隐蔽难查
- 强制唯一匹配 → 模型必须给出**带上下文**的 `old_string`（比如包括前后几行），就和人类做精准 search-and-replace 一样

不唯一时我们 ok:false 给模型，告诉它"出现 3 次，请扩大上下文"。模型基本一次能改对。

### 关键设计：原子写

```ts
const tmp = `${abs}.tmp-${pid}-${rand}`;
writeFileSync(tmp, content);
renameSync(tmp, abs);          // POSIX rename 是原子的
```

为什么不直接 `writeFileSync(abs, content)`？

- `writeFileSync` 内部会先 truncate 再写。truncate 完写到一半进程挂了 → 文件**变成空的**或半截
- 用临时文件 + rename → 任何时刻 `abs` 要么是旧版要么是新版，永远不会半截

这是文件 IO 的基本卫生；coding agent 必须做到。

### 关键设计：read 的截断

```ts
if (output.length > MAX_CHARS) {
  output = output.slice(0, 32_000);
  truncated = true;
}
```

为什么截断？

- LLM 上下文窗口虽然大（doubao-seed-1-6 有 256k token），但读个 lock 文件就把窗口塞满 → 后面什么都做不了
- 32k 字符 ≈ 8–12k token，对绝大多数源文件够用
- 配 `start_line`/`end_line` 让模型可以二次精确读

### `needs_permission` 字段的伏笔

注意 `read.needs_permission = false`，但 `write` 和 `edit` 是 `true`。第 7 章引入权限确认时，框架会自动在写类工具之前弹确认。**字段先打好**，后续配套就有地方挂。

## 最小实现

三个文件：`src/tools/{read,write,edit}.ts`。每个都是一个 `ToolDefinition` 对象，按第 5 章的 `ToolRegistry.register()` 注册。

### `read.ts`

```ts
export const read_tool: ToolDefinition<z.infer<typeof ReadArgs>> = {
  name: "read",
  description: "读取本地文件内容。大文件会被截断或可用 start_line/end_line 精确读取。",
  parameters: ReadArgs,
  needs_permission: false,
  async execute(args, ctx) {
    const abs = isAbsolute(args.path) ? args.path : resolve(ctx.cwd, args.path);
    let raw: string;
    try { raw = readFileSync(abs, "utf-8"); }
    catch (err) {
      if (err.code === "ENOENT") return { ok: false, content: `文件不存在: ${abs}` };
      return { ok: false, content: `读取失败: ${err.message}` };
    }
    if (raw.indexOf("\x00") !== -1) {
      return { ok: false, content: `${abs} 看起来是二进制文件，read 工具只处理文本` };
    }
    // 切片 + 截断 + header 见完整文件
    return { ok: true, content: ..., metadata: { file_read: abs, ... } };
  },
};
```

完整代码见 `src/tools/read.ts`。三个细节：

1. **二进制检测**：粗略——找 NUL 字符。99% 二进制文件开头就有，足够用
2. **错误类型化**：ENOENT 单独提示"文件不存在"，模型容易理解；其他错误透传系统消息
3. **`metadata.file_read` 记录绝对路径**——第 11 章压缩时要用（"压缩前 agent 已经读过哪些文件"）

### `write.ts`

```ts
export const write_tool: ToolDefinition<z.infer<typeof WriteArgs>> = {
  name: "write",
  description: "全量写入文件。会覆盖已有内容。如果目标目录不存在会自动创建。若只想改几行，用 edit 而非 write。",
  parameters: WriteArgs,
  needs_permission: true,
  async execute(args, ctx) {
    const abs = ...;
    const dir = dirname(abs);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${abs}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    writeFileSync(tmp, args.content, "utf-8");
    renameSync(tmp, abs);
    return { ok: true, content: `已写入 ${abs} (${bytes} bytes)`, metadata: { file_written: abs, bytes } };
  },
};
```

注意：

- **description 里显式劝阻"只改几行用 write"**——这一条 description 能把模型拉回正轨
- **`needs_permission: true`**——为第 7 章铺路

### `edit.ts`

唯一匹配是核心：

```ts
const occurrences = countOccurrences(original, args.old_string);
if (occurrences === 0) return { ok: false, content: `在 ${abs} 中未找到 old_string...` };
if (occurrences > 1) return { ok: false, content: `old_string 在 ${abs} 中出现 ${occurrences} 次...` };

const updated = original.replace(args.old_string, args.new_string);
// ... 原子写
```

错误信息要"教模型怎么做对"。比如 `"出现 3 次，请扩大 old_string 上下文使其唯一"`——模型读到这条会自己扩 context 重试。

## 跑一跑

```bash
bun run start
```

```
mini-agent 0.1.0-ch06
model: doubao-seed-1-6-250615
tools: read, write, edit, get_weather
> 帮我看看 examples/mini-agent/package.json 里有哪些 dependency

[tool] read({"path":"examples/mini-agent/package.json"})... ✓
你的 mini-agent 项目依赖：
- zod ^3.23.8

devDependencies:
- @types/bun ^1.1.13
- typescript ^5.6.3
> 把 typescript 升到 ^5.7.0

[tool] edit({"path":"examples/mini-agent/package.json","old_string":"\"typescript\": \"^5.6.3\"","new_string":"\"typescript\": \"^5.7.0\""})... ✓
typescript 已升级到 ^5.7.0。
```

第一次让 agent 改你自己的代码——感觉很奇妙。

测试：

```bash
bun test
```

```
 39 pass
 0 fail
```

新增 13 个测试：4 个 read（文本/区间/缺失/二进制）、4 个 write（新建/覆盖/创建目录/字节数）、5 个 edit（唯一/缺失/歧义/不存在/old==new）。

## 坑 / 边界

1. **路径相对/绝对要测**。模型有时给绝对路径有时给相对——我们统一在 execute 顶部 `isAbsolute(...) ? path : resolve(ctx.cwd, path)`
2. **edit 对空白敏感**。`"  return x"` 和 `"\treturn x"` 不一样——这经常让模型困惑。description 里注明"包括空白要完全一致"
3. **EOL 差异**。Windows 文件常带 `\r\n`，模型给的 `old_string` 通常是 `\n`——会匹配失败。如果你的项目跨平台，可以在 read 时归一化 → \n，写 edit 时再恢复。我们没做这层，附录 B 会讨论
4. **MAX_CHARS=32_000 是经验值**。大型项目可能要调小（节省 token）或调大（避免反复读）。后续可以做成 config
5. **edit 的 replace 是首次匹配**。我们已经强制唯一匹配，但万一模型骗过检测（例如 zero-width 字符差异），仍可能改错。再保险可以在 replace 前后做一次"内容校验"

## 对照 pi-mono

- `packages/coding-agent/src/core/tools/read.ts` —— pi-mono 的 read，多了图片/PDF 支持、行号显示、跨进程 file watch
- `packages/coding-agent/src/core/tools/write.ts` —— 多了 mtime 检查（如果文件被外部改过则警告）
- `packages/coding-agent/src/core/tools/edit.ts` —— 多了多块替换、批量编辑（一次调用改多个位置）
- `packages/coding-agent/src/core/tools/file-mutation-queue.ts` —— pi-mono 的并发写队列，避免同一 turn 里多个工具同时写同一文件

对照重点：

- pi-mono 的工具定义结构（name + description + parameters + execute）和我们一样，差别在于 schema 用 TypeBox、上下文里多 hooks 和 sandbox runner、execute 可流式 onUpdate（用于 bash 实时显示）
- pi-mono 的 read 会在 metadata 里记录 line range、是否截断、是否第一次读——这些都是为了让 hook 和 ui 知道"agent 现在对这个文件了解多少"

## 本章作业（可选）

1. 给 `read` 加一个 `pattern: string`（正则）参数：只返回匹配行 + 上下 N 行。提示：很多 IDE 的"go to definition"就是这么实现的
2. 给 `edit` 加一个 `expected_occurrences: number` 参数：模型可以说"我**预期**这里有 3 处，全改"——绕过唯一性约束，但显式声明意图

## 章末 Checkpoint

`ch06-end` —— **MVP 周末里程碑**。如果你只跟到这里就停了，恭喜，你已经有一个能读写代码的 agent。但还差三件大事：跑命令（第 7 章）、安全（第 8 章沙箱）、记上下文（第 10、11 章）。
