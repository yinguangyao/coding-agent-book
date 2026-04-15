# 第 6 章 — 工具 I：Read / Write / Edit

## 开场问题

第 5 章搭完 agent loop 后，`mini-agent` 还是没啥用——它只有一个玩具工具 `get_weather`。从这一章开始，mini-agent 第一次**真正碰到你的代码**：

> 怎么让模型读文件、写文件、改文件？

乍一听这不就是 `fs.readFileSync` / `fs.writeFileSync` 包一层吗？你要是这么干，试几次就会发现坑：

- 模型让你读 `package-lock.json`——**3 MB**，一次性塞进 context 窗口，占掉 50% token，后面几轮一个都跑不动
- `fs.writeFileSync("/tmp/foo")` 写到一半进程被杀——`/tmp/foo` 变成**半截文件**，原文件内容也没了
- 模型只想改代码里两行，结果它调 `write` 把**整个** 1000 行文件重发一遍——token 钱包在哭
- 模型给 `edit` 传 `old_string: "let x"`，文件里有 5 处 `let x`——**改错了一处**，这种 bug 难查到死

本章三个工具——`read`、`write`、`edit`，分别解决**读得稳**、**写得稳**、**改得准**。做完之后 mini-agent 就能干"帮我把这个文件里的 TODO 改成 FIXME"这种真活了。这也是 spec 标的 **MVP 周末里程碑**——跟到这里你已经有了一个能用的 coding agent 雏形。

## 原理

### 先把"工具"这个概念彻底讲清楚

第 3 章你已经见过 tool use 的协议（模型返回 `tool_calls` 数组、你执行工具、把结果塞回去）。但到底一个**工具**在 agent 内部是**什么形状**？第 5 章我们给了 `ToolDefinition`：

```ts
interface ToolDefinition<A> {
  name: string;                            // ①
  description: string;                     // ②
  parameters: z.ZodType<A>;                // ③
  needs_permission: boolean;               // ④
  execute: (args: A, ctx: ToolContext) => Promise<ToolResult>;  // ⑤
}
```

五个字段，本章会完整用到每一个。再细讲一遍：

- **① `name`**：工具的唯一标识符，模型在 `tool_calls[i].function.name` 里用它点名谁。习惯用 `snake_case`，短——因为模型生成长名字更容易打错。
- **② `description`**：**模型看得到**的文字，告诉它"这工具是干啥的、什么时候用"。这是工具设计里**最容易被低估**的字段——写得模糊，模型就乱选；写得清楚，模型就老实用对。本章 write 的 description 里加一句 `"若只想改几行，用 edit 而非 write"` 就是在**直接训练**模型怎么挑。
- **③ `parameters`**：zod schema，两个作用——（1）`to_llm_specs()` 转成 JSON Schema 给模型看"我有哪些参数可填"；（2）运行时 `parameters.parse(args)` 真的校验模型给的参数形状对不对。模型偶尔会幻觉出莫名字段，zod 挡住。
- **④ `needs_permission`**：本章 `read` 是 `false`（读文件无副作用），`write` / `edit` 是 `true`。第 7 章会用：`true` 的工具在真正执行前弹框问用户"同意吗"。这一章字段先打好，实现留到下章。
- **⑤ `execute`**：真正的函数体，拿到 `(args, ctx)` → 返回 `Promise<ToolResult>`。**注意**：永远返回，不要 throw——抛出去 loop 会捕获成 `ok:false`，但自己返回 `ok:false` 能给出更清晰的中文错误信息。

### ToolContext 是什么、给谁用

`execute` 的第二个参数 `ctx: ToolContext` 是一个**运行时共享上下文**，长这样：

```ts
interface ToolContext {
  cwd: string;                     // 当前工作目录
  session_id: string;              // 会话 id（第 10 章持久化用）
  abort_signal: AbortSignal;       // 取消信号
  logger: { info, warn, error };   // 结构化日志
  on_progress: (chunk: string) => void;  // 工具进度回调（bash 实时 stdout 用）
  sandbox?: SandboxRunner;         // 第 8 章引入的沙箱后端
}
```

**每个字段是给谁用的**：

- **`cwd`**：工作目录。Read / Write / Edit 收到模型给的相对路径 `"src/foo.ts"`，要靠它拼成绝对路径。为什么不直接用 `process.cwd()`？因为测试时要 mock，而且未来多 session 可能每个 session 工作目录不同。
- **`session_id`**：第 10 章把 turn 存到 `~/.mini-agent/sessions/<id>.jsonl` 时要用。工具里也偶尔要写 session 专属临时文件。
- **`abort_signal`**：用户按 Ctrl-C 时 loop 会 abort 这个 signal——长时间工具（比如 bash 跑测试）需要监听 `signal.aborted` 及时退出。本章文件读写都很快，用不上；第 7 章的 bash 工具会用。
- **`logger`**：比 `console.log` 强的地方是它是**结构化**的——第 12 章 hook 可以订阅所有工具 log。
- **`on_progress`**：工具执行中的进度回调。bash 跑命令时每收到一段 stdout 就 `ctx.on_progress(chunk)`，UI 能实时显示。文件类工具是秒级完成的，本章不用。
- **`sandbox`**：第 8 章才有的沙箱执行器。Read/Write/Edit 不需要。

**为什么要在 ctx 里传这些**，而不是每个 execute 自己去 `process.cwd()` / `console.log()`？因为**可测性**和**可替换性**。测试里可以给 ctx 塞一个临时目录、塞一个假 logger，不污染真环境。第 5 章的 `tool_ctx_factory` 就是在构造这个 ctx。

### ToolResult 的 ok / content / metadata

工具返回的形状：

```ts
interface ToolResult {
  ok: boolean;
  content: string;              // 给模型看的文本
  display?: string;             // 可选：给 UI 看的渲染版本（比给模型看的更花哨）
  metadata?: ToolMetadata;      // 给我们代码自己用的结构化信息
}
```

三个字段的**受众**不一样，不能混：

- **`ok`**：`true` 成功、`false` 失败。失败时 loop 把 content 原样塞回 history 当 tool message，模型看到"哦，上一步没成功"——**错误即对话的一部分**（第 5 章讲过的心法）。
- **`content`**：**模型看得到**的字符串。是正文。比如 read 返回的文件内容；比如 edit 返回 "已替换 1 处"。
- **`display`**：**UI 看**、**模型看不到**。本章不用。第 7 章 bash 可以让模型只看到"stdout 摘要（200 行）"，UI 展示完整 stdout。
- **`metadata`**：**我们自己代码**看、模型看不到、UI 不直接渲染。比如 `{ file_read: "/abs/path" }`——第 11 章的压缩逻辑要知道"这一轮 agent 读过哪些文件"，不能压掉。

### 三个工具的分工与边界

```
┌─────────┬────────────────────────────────────┬────────────────────────────┐
│ 工具    │ 什么时候用                          │ 什么时候不该用             │
├─────────┼────────────────────────────────────┼────────────────────────────┤
│ read    │ 看文件内容                          │ 大文件只想要一段 → 用 range│
│ write   │ 新建文件、或整个文件重写            │ 只改几行 → 用 edit 省 token│
│ edit    │ 把文件里一段文本改成另一段          │ 文件不存在 → 用 write 创建 │
└─────────┴────────────────────────────────────┴────────────────────────────┘
```

表格里的"什么时候不该用"要**写进各自的 description**——模型能看到 description，读到"如果 X 请用 Y"就会自动切过去。这是**提示工程**在工具层的最基础实践。

### 关键设计①：read 的截断

文件可能很大。`package-lock.json` 几 MB、日志文件几十 MB。无脑 `readFileSync` 然后把内容塞进 content：

- 模型上下文被一次读爆，后面什么都做不了
- token 费用指数级上涨（Ark 的 input token 按字数算钱）

我们做两件事：

1. **截断**：`if (output.length > MAX_CHARS) output = output.slice(0, 32_000)`。32k 字符 ≈ 8–12k token，对绝大多数源码文件（甚至非常大的也够头几千行）都够用。
2. **精确读取**：`start_line` / `end_line` 参数。模型第一次读可以先读头 200 行看概貌，再精确读 500–600 行那段。这是人类读大文件的方式——`less` + `/search`。

### 关键设计②：write 的原子写

这是本章**必须掌握**的概念：**原子写**（atomic write）。

写文件的朴素方式：

```ts
writeFileSync("/tmp/foo.txt", content);   // 危险！
```

`writeFileSync` 内部大致等价于：

```
1. open(/tmp/foo.txt, O_WRONLY | O_CREAT | O_TRUNC);   // 清空已有内容
2. write(fd, content);                                   // 一片一片写
3. close(fd);
```

**危险窗口**：step 1 完成后，step 2 还在写时，如果进程被 kill（`Ctrl-C`、OOM、崩溃）——文件已经被**清空**但新内容只写到一半，你的 foo.txt 现在要么是空、要么是半截。原内容**回不来**了。

正确方式叫**原子写**：

```ts
const tmp = `${abs}.tmp-${process.pid}-${rand}`;  // 临时文件名
writeFileSync(tmp, content);                       // 写的是临时文件
renameSync(tmp, abs);                              // rename 是原子的
```

**为什么 `rename` 是原子的**？

POSIX 标准保证：在**同一个文件系统**内，`rename(old, new)` 要么完成、要么完全没发生——**不可能看到一个中间状态**。具体来说：

- 文件系统层 `rename` 实际上只是改目录条目里 inode 的指向
- 这个 inode 指向的切换在文件系统元数据层面是一个单步事务
- 任何时刻 `new` 这个路径**要么指向旧文件、要么指向新文件**，没有第三种状态

**结果**：无论进程什么时候被 kill，`abs` 这个路径要么是旧版本（rename 还没发生）、要么是新版本（rename 已完成）。不会有半截状态。临时文件 `${abs}.tmp-xxx` 可能残留，但主文件始终完整——残留的临时文件最多后台清理就行。

**前提**：临时文件和目标文件必须**在同一个文件系统**（同一块挂载点）。这就是为什么要写 `${abs}.tmp-xxx` 而不是 `/tmp/xxx`——如果目标在 `/home` 而临时在 `/tmp`（很多 Linux 发行版是独立 tmpfs），rename 会退化成 copy+unlink，**就不再原子**了。

**类比**：`git commit` 也是这么干的——先写进 `.git/objects/` 里的临时文件、再原子 rename 到最终哈希路径。数据库的 WAL 也类似。这是**持久化存储**的标准卫生。

### 关键设计③：edit 的"唯一匹配"约束

`edit` 工具的核心语义：

```
edit(path, old_string, new_string)
  → 把 path 文件里的 old_string 替换成 new_string
```

关键问题：如果 `old_string` 在文件里**出现多次**怎么办？

**朴素方案**：`original.replace(old_string, new_string)` ——JavaScript 的 `String.replace` 只替换**第一处**。这很危险：模型明明想改第 3 处，结果改了第 1 处——而且**模型拿到的结果是"已成功"**，它不知道改错了。

**我们的方案**：**强制唯一匹配**。

```ts
const occurrences = countOccurrences(original, old_string);
if (occurrences === 0) return { ok: false, content: "未找到" };
if (occurrences > 1) return { ok: false, content: `出现 ${N} 次，请扩大上下文` };
const updated = original.replace(old_string, new_string);  // 此时必定是唯一的
```

当出现 >1 次时，返回 `ok:false` 并告诉模型"请扩大 old_string 的上下文使其唯一"。模型读到这条错误，几乎 100% 能一次性改对——它会把前后几行也塞进 old_string，唯一匹配就搞定了。

**为什么不用行号定位**（`edit(path, line: 42, ...)`)？

- 文件行号在模型上一次 read 之后可能已经变——人或别的工具改过几行
- 模型必须先准确数行才能给出行号，出错率比给上下文高得多
- 用 `old_string` 唯一匹配等于说"这段**内容**在文件里只会出现一次，改这一处"——**语义**定位比**位置**定位稳

Claude Code、Cursor 之类的 coding agent 基本都这么做。

### 关键设计④：idempotency（幂等性）

一个工具被**重复调用同样的参数**，应该每次结果一样（或第二次以后是"no-op"）。这个性质叫 **幂等**（idempotent）——HTTP 的 PUT / DELETE 就是幂等的。

- **read**：天然幂等——同一个文件、同一个 range，读多少次返回都一样
- **write**：幂等——写同样的 content 到同一路径，结果等价
- **edit**：**不幂等**！第二次调用时 `old_string` 已经被替换成 `new_string` 了，第二次 occurrences=0，返回 `ok:false`

为什么这事重要？第 11 章会做**历史压缩**——把中间 messages 总结成一条 summary、丢弃原消息。压缩后如果要 **replay**（回放）验证正确性，工具要能承受"重复被调"。read/write 没事；edit 失败是**正常**的（因为目标状态已达成），调用方要识别这种"幂等失败"不算真失败。

这一章先打下意识，具体处理留到第 11 章。

### `needs_permission` 字段的伏笔

`read.needs_permission = false`，`write` / `edit` 都是 `true`。第 7 章会补上这层：loop 在执行 `needs_permission: true` 的工具之前，先调一个 `PermissionChecker.check(name, args)`，让 CLI/TUI 弹出 `y/n/always` 询问。

所以本章源码里的字段**不是装饰**——第 7 章有个具体的挂载点在等它。在做架构的时候**提前占位**可以避免后续要么大改、要么双路径并存的麻烦。

## 最小实现

三个文件：`src/tools/read.ts`、`src/tools/write.ts`、`src/tools/edit.ts`。每个导出一个 `ToolDefinition` 对象，在 `cli.ts` 里 `tools.register(...)` 注册。

### Step 1：read.ts

```ts
const MAX_CHARS = 32_000;

export const ReadArgs = z.object({
  path: z.string().describe("文件路径，绝对或相对当前目录"),
  start_line: z.number().int().positive().optional().describe("起始行（1-based），默认 1"),
  end_line: z.number().int().positive().optional().describe("结束行（含），默认到文件末尾"),
});

export const read_tool: ToolDefinition<z.infer<typeof ReadArgs>> = {
  name: "read",
  description: "读取本地文件内容。大文件会被截断或可用 start_line/end_line 精确读取。",
  parameters: ReadArgs,
  needs_permission: false,
  async execute(args, ctx) {
    const abs = isAbsolute(args.path) ? args.path : resolve(ctx.cwd, args.path);   // (1)
    let raw: string;
    try {
      raw = readFileSync(abs, "utf-8");                                              // (2)
    } catch (err) {
      if (err instanceof Error && "code" in err && err.code === "ENOENT") {
        return { ok: false, content: `文件不存在: ${abs}` };                          // (3)
      }
      return { ok: false, content: `读取失败: ${err instanceof Error ? err.message : String(err)}` };
    }

    if (raw.indexOf("\x00") !== -1) {                                                // (4)
      return { ok: false, content: `${abs} 看起来是二进制文件，read 工具只处理文本` };
    }

    const lines = raw.split("\n");                                                   // (5)
    const start = (args.start_line ?? 1) - 1;
    const end = args.end_line ?? lines.length;
    const slice = lines.slice(start, end).join("\n");

    let truncated = false;                                                           // (6)
    let output = slice;
    if (output.length > MAX_CHARS) {
      output = output.slice(0, MAX_CHARS);
      truncated = true;
    }

    const header = args.start_line || args.end_line
      ? `--- ${abs} (lines ${start + 1}-${Math.min(end, lines.length)}) ---\n`
      : `--- ${abs} ---\n`;                                                          // (7)
    const footer = truncated ? `\n--- [truncated at ${MAX_CHARS} chars] ---` : "";

    return {
      ok: true,
      content: header + output + footer,
      metadata: { file_read: abs, truncated, bytes: output.length },                 // (8)
    };
  },
};
```

**逐段讲**：

(1) **路径规范化**：模型有时给绝对路径（`/Users/x/proj/foo.ts`）、有时给相对路径（`src/foo.ts`）。我们统一在顶部 `isAbsolute(args.path) ? args.path : resolve(ctx.cwd, args.path)`。`resolve` 会把相对路径基于 `cwd` 拼成绝对路径。这样后面所有逻辑只处理绝对路径。

(2) **同步读**：`readFileSync`——我们故意不用 `await readFile(...)`。为什么？因为：
- 文件 IO 对 LLM 调用延迟来说可以忽略（几 ms vs 几百 ms）
- 同步代码更直观、好讲解
- 生产级 coding agent（比如 pi-mono）也基本是同步的

(3) **ENOENT 单独处理**：`err.code === "ENOENT"` 是 Node.js/Bun 对"文件不存在"错误的标准码。单独给一条中文提示"文件不存在: /abs/path"比原始 `ENOENT: no such file or directory` 更容易让模型理解，它更可能去尝试 `write` 创建。

(4) **二进制检测**：粗略——找 NUL 字符（`\x00`）。几乎所有二进制文件（可执行文件、图片、zip）开头就有 NUL，文本几乎不会出现。漏报率很低，够用。正经检测是检 mime 类型，但为此多装一个包不划算。

(5) **行切片**：zod schema 允许 `start_line` / `end_line`，1-based 为了和用户习惯对齐（IDE 里你看的就是 1 开始）。内部转成 0-based 切数组。

(6) **字符数截断**：按 `length`（字符数）截，不按字节数。为什么？因为 LLM token 和字符数**更相关**——中英文混合的字节数没法直接映射到 token。32_000 是经验值，对 Ark 的 256k token 窗口占比很小（10k–15k token）。

(7) **header / footer**：给模型一个**视觉提示**，告诉它"这段内容是某文件的第 10–50 行"。没有 header 的话，模型以为读到的就是整个文件，后续推理就错了。

(8) **metadata.file_read**：记录绝对路径。**第 11 章的压缩逻辑会读这个字段**——决定"这个文件 agent 已经看过了，压缩时这条读取记录可以合并成'读过 N 个文件'"。

### Step 2：write.ts

```ts
export const WriteArgs = z.object({
  path: z.string().describe("文件路径，绝对或相对当前目录"),
  content: z.string().describe("完整文件内容；此工具是全量覆盖，不是追加"),
});

export const write_tool: ToolDefinition<z.infer<typeof WriteArgs>> = {
  name: "write",
  description:
    "全量写入文件。会覆盖已有内容。如果目标目录不存在会自动创建。若只想改几行，用 edit 而非 write。",
  parameters: WriteArgs,
  needs_permission: true,
  async execute(args, ctx) {
    const abs = isAbsolute(args.path) ? args.path : resolve(ctx.cwd, args.path);
    const dir = dirname(abs);
    try {
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });                    // (A)
      const tmp = `${abs}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;  // (B)
      writeFileSync(tmp, args.content, "utf-8");                                    // (C)
      renameSync(tmp, abs);                                                         // (D)
    } catch (err) {
      return { ok: false, content: `写入失败: ${err instanceof Error ? err.message : String(err)}` };
    }
    const bytes = Buffer.byteLength(args.content, "utf-8");                         // (E)
    return {
      ok: true,
      content: `已写入 ${abs} (${bytes} bytes)`,
      metadata: { file_written: abs, bytes },
    };
  },
};
```

**逐段讲**：

(A) **自动创建父目录**：`mkdirSync(..., { recursive: true })`——等价 `mkdir -p`。模型常请求写 `src/new/foo.ts` 而 `src/new/` 还不存在，不自动建的话每次都要让模型手动先建目录，太啰嗦。

(B) **临时文件名**：`${abs}.tmp-<pid>-<rand>`。pid 防多进程同名撞，rand 防同进程并发撞。**放在目标路径同目录下**——上面讲过，跨文件系统 rename 不原子，所以不能放 `/tmp`。

(C)(D) **原子写的两步**：先写临时、再 rename。`writeFileSync` 写临时文件时如果被打断，主文件（`abs`）**从未被触碰**，还是旧内容。`renameSync` 是原子的，任何时刻 `abs` 要么旧、要么新。

(E) **byte count**：`Buffer.byteLength(str, "utf-8")`——正确计算 UTF-8 字节数。比如"你好" `.length` 是 2（字符），byteLength 是 6（字节）。Metadata 里存字节数方便后续审计（第 10 章持久化、第 12 章 hook 做配额）。

**description 里那句 "若只想改几行，用 edit 而非 write"**——非常重要。没有这句话，模型经常拿 write 重写整个文件（它"省事"），token 烧光。加这一句后模型基本老实。这就是前面讲的"description 是一种提示工程"。

**`needs_permission: true`**——第 7 章的挂载点。

### Step 3：edit.ts

```ts
export const EditArgs = z.object({
  path: z.string().describe("要编辑的文件路径"),
  old_string: z.string().describe("要被替换的原内容；必须在文件中唯一出现"),
  new_string: z.string().describe("替换后的新内容"),
});

export const edit_tool: ToolDefinition<z.infer<typeof EditArgs>> = {
  name: "edit",
  description:
    "在文件中将 old_string 替换为 new_string。old_string 必须在文件中唯一出现，否则失败。新建文件请用 write。",
  parameters: EditArgs,
  needs_permission: true,
  async execute(args, ctx) {
    const abs = isAbsolute(args.path) ? args.path : resolve(ctx.cwd, args.path);

    // (i) 读取
    let original: string;
    try {
      original = readFileSync(abs, "utf-8");
    } catch (err) {
      if (err instanceof Error && "code" in err && err.code === "ENOENT") {
        return { ok: false, content: `文件不存在，请用 write 创建: ${abs}` };
      }
      return { ok: false, content: `读取失败: ${err instanceof Error ? err.message : String(err)}` };
    }

    // (ii) 参数 sanity check
    if (args.old_string === args.new_string) {
      return { ok: false, content: "old_string 与 new_string 相同，没有改动" };
    }
    if (args.old_string === "") {
      return { ok: false, content: "old_string 不能为空。若要新建文件，请用 write 工具" };
    }

    // (iii) 唯一匹配校验
    const occurrences = countOccurrences(original, args.old_string);
    if (occurrences === 0) {
      return { ok: false, content: `在 ${abs} 中未找到 old_string。请确认内容（包括空白）是否完全一致` };
    }
    if (occurrences > 1) {
      return { ok: false, content: `old_string 在 ${abs} 中出现 ${occurrences} 次。请扩大 old_string 上下文使其唯一` };
    }

    // (iv) 替换 + 原子写
    const updated = original.replace(args.old_string, args.new_string);
    try {
      mkdirSync(dirname(abs), { recursive: true });
      const tmp = `${abs}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
      writeFileSync(tmp, updated, "utf-8");
      renameSync(tmp, abs);
    } catch (err) {
      return { ok: false, content: `写入失败: ${err instanceof Error ? err.message : String(err)}` };
    }

    const bytes = Buffer.byteLength(updated, "utf-8");
    return {
      ok: true,
      content: `已编辑 ${abs}（替换 1 处，文件现 ${bytes} bytes）`,
      metadata: { file_written: abs, bytes },
    };
  },
};

function countOccurrences(haystack: string, needle: string): number {
  if (needle === "") return 0;
  let count = 0, idx = 0;
  while ((idx = haystack.indexOf(needle, idx)) !== -1) {
    count++;
    idx += needle.length;
  }
  return count;
}
```

**四段逻辑**：

(i) **先读**——edit 语义要求文件已存在。ENOENT 的错误信息**主动建议**"请用 write 创建"，引导模型走正确路径。

(ii) **sanity check**——
- `old === new`：模型犯蠢的常见场景，直接返错避免无意义写入
- `old_string === ""`：空串匹配任何位置，会导致未定义行为，直接拒绝

(iii) **核心的唯一性校验**——`countOccurrences` 手动数次数而不是 `split(needle).length - 1`：后者在 needle 包含换行/特殊字符时更慢、更耗内存。注释里 `idx += needle.length` 是避免重叠计数（虽然 edit 场景里没必要，但稳妥）。

**错误信息要"教模型怎么做对"**：

- `"请扩大 old_string 上下文使其唯一"` → 模型下次会把前后几行也塞进 old_string
- `"请确认内容（包括空白）是否完全一致"` → 模型会去 read 一次校准

这种**引导式错误信息**是 coding agent 工具最重要的软实力。对比原始 `Error: string not found at line 42` —— 完全没用，模型只会懵。

(iv) **原子写**——和 write 一样的两步。`mkdirSync(dirname(abs), { recursive: true })` 其实是多余的（文件已存在，父目录必然存在），但无害，保一手。

## 跑一跑

确保 CLI 注册了三个新工具：

```ts
// cli.ts
import { read_tool } from "./tools/read";
import { write_tool } from "./tools/write";
import { edit_tool } from "./tools/edit";

tools.register(read_tool);
tools.register(write_tool);
tools.register(edit_tool);
```

然后：

```bash
bun run start
```

```
mini-agent 0.1.0-ch06
model: doubao-seed-1-6-250615
tools: read, write, edit, get_weather
> 看看 examples/mini-agent/package.json 里有哪些 dependency

[tool] read({"path":"examples/mini-agent/package.json"})... ✓
你的 mini-agent 项目依赖：
- zod ^3.23.8

devDependencies:
- @types/bun ^1.1.13
- typescript ^5.6.3
> 把 typescript 升到 ^5.7.0

[tool] edit({"path":"examples/mini-agent/package.json","old_string":"\"typescript\": \"^5.6.3\"","new_string":"\"typescript\": \"^5.7.0\""})... ✓
typescript 已升级到 ^5.7.0。
>
```

注意第二轮模型**没有**先 read 再 edit——因为第一轮的 read 结果已经在 history 里，它直接给出精确的 `old_string`。这就是 agent loop + history 的价值：**上下文一直活着**。

跑测试：

```bash
bun test
```

```
 39 pass
 0 fail
```

新增 13 个测试覆盖：

- **read**（4 个）：文本 / 行区间 / ENOENT / 二进制（用 `"text\x00binary"` 构造）
- **write**（4 个）：新建 / 覆盖 / 自动建父目录 / UTF-8 字节数（"你好" = 6 bytes）
- **edit**（5 个）：唯一替换 / 未找到 / 歧义（多处）/ 文件不存在 / old == new

测试用 `mkdtempSync` 在 `/tmp` 下建随机目录，每个测试独立——不会互相污染。

## 坑 / 边界

1. **路径相对/绝对都要兼容**。模型的生成很不一致——一轮给 `/abs/path`，下一轮同个文件可能给 `./rel/path`。顶部 `isAbsolute ? path : resolve(cwd, path)` 统一。
2. **edit 对空白敏感**。`"  return x"` 和 `"\treturn x"` 是不同字符串。模型偶尔用 2 空格而文件里是 tab，就 `occurrences=0`。description 里注明"包括空白"，帮助模型先 read 再 edit 保准。
3. **EOL 差异**。Windows 文件是 `\r\n`，模型给的 old_string 通常是 `\n`——匹配失败。跨平台项目可以在 read 时归一化到 `\n`、write 时恢复。我们小册不做这层，附录 B 留讨论。
4. **MAX_CHARS=32_000 是经验值**。超大项目可能要调小（省 token），超长代码文件要调大（避免 10 次反复 read 拼起来）。future work：做成 config。
5. **edit 的 `String.replace` 是首次匹配**——但我们已经在校验层保证唯一性，安全。**除非**文件里有 zero-width 字符（`\u200b`）之类肉眼看不见的差异让 `countOccurrences` 数漏——这时就可能错改。加一层"替换后再 count 一次确认 occurrences 从 1 变 0"会更保险，留作挑战题。
6. **大量小写请求**：agent 有时候会连续 edit 10+ 次（比如重构重命名变量）。每次都走原子 rename，磁盘 IO 累积。第 7 章 / pi-mono 里有 `file-mutation-queue` 合并连续写。mini-agent 不做。
7. **符号链接和硬链接**。`rename` 会**替换 symlink 目标的 inode 指向**，不是沿着 symlink 写。如果你有复杂的符号链接布局，注意测一下。默认用法没问题。
8. **metadata 只喂自己看**——不要幻想它会被模型读到。模型只看 `content` 字段。

## 对照 pi-mono

pi-mono 里对应实现：

- `packages/coding-agent/src/core/tools/read.ts` —— 多了图片/PDF/Jupyter 支持、行号前缀显示、跨进程 file watch
- `packages/coding-agent/src/core/tools/write.ts` —— 多了 mtime 检查（文件被外部改过则警告用户"上次 read 后文件已变"）
- `packages/coding-agent/src/core/tools/edit.ts` —— 多块批量替换（一次调用改多个位置）、diff 渲染
- `packages/coding-agent/src/core/tools/file-mutation-queue.ts` —— 同一 turn 内并发写同一文件会被排队，避免 race

对照重点：

- **结构一致**：五字段（name / description / parameters / execute / 权限标记）完全对齐，参数用 TypeBox 而我们用 zod——这是 schema 库选型差异，本质一样
- **pi-mono 的 read 做了细粒度 metadata**：记录 line range、是否截断、是否第一次读这个文件、上次读的 mtime——为 hook 层和 UI 层都准备了足够信息。我们小册先过基础
- **pi-mono 的 write / edit 之前强制 read**：如果 agent 没先 read 过一个文件就写它，会 fail——防"盲写"。这是 Claude Code 等产品的标配约束，我们没做，留给读者作业

## 本章作业（可选）

1. 给 `edit` 加一个 `expected_occurrences: number` 参数：让模型显式声明"我预期这里有 3 处，全改"——绕过唯一性约束但显式表达意图。当 occurrences 与 expected 不符时 ok:false。
2. 给 `write` 加 mtime 检查：execute 入参加一个可选 `base_mtime: number`（调用方传入"我认为这文件上次修改时间是 X"），如果磁盘 mtime 不等于 X 则 ok:false 拒绝写入——防止模型写覆盖了用户手动改的内容。
3. **挑战题**：给 `edit` 加"替换后校验"——`replace` 完后 `countOccurrences(updated, old_string)` 应该正好比 `original` 少 1。如果不是（zero-width 字符、regex 特殊含义之类边界），回滚不写文件并报错。

## 章末 Checkpoint

`ch06-end` —— **MVP 周末里程碑**。你现在理解了：

- **ToolDefinition 的五个字段**：name、description、parameters、needs_permission、execute，各自用途
- **ToolContext 的各个字段给谁用**：cwd（路径解析）、abort_signal（取消）、logger（结构化日志）、on_progress（进度回调）
- **ToolResult 的 ok / content / metadata / display** 受众不同——content 给模型，display 给 UI，metadata 给代码
- **read 的截断策略**：32k 字符 + `start_line` / `end_line` 精确读取
- **write 的原子写**：写临时文件 + POSIX rename，同文件系统内才原子
- **edit 的唯一匹配约束**：`old_string` 必须唯一，多处或零处都 fail，错误信息引导模型扩展上下文
- **idempotency 概念**：read/write 幂等、edit 天然不幂等，第 11 章压缩会再处理
- **needs_permission 是第 7 章的挂载点**——现在字段先占位

从这一章起，mini-agent 已经能干一些**真活**了：读代码、改代码、写新文件。如果你读到这里就停下，恭喜——你已经拥有一个能工作的 coding agent 雏形。

但还差三件重要的事：

- **跑命令**（第 7 章）：让它能 `bun test` / `grep`，才能真正写代码
- **安全**（第 8 章沙箱）：改系统文件、`rm -rf` 怎么办
- **记得上下文**（第 10 章 session、第 11 章压缩）：关了终端下次怎么接着干

下一章先做权限 + bash/grep——装上"跑命令"能力。
