# 第 5 章 — Agent Loop 骨架

## 开场问题

从第 1 章到第 4 章，我们一直在做**单轮**的事：

- 第 1 章：发一句话给 Ark，拿到一段文字回复
- 第 2 章：让这段回复**流式**地一点一点打印
- 第 3 章：模型第一次可以"请求你帮它做事"（tool use），你在 `cli.ts` 里写了几行 if-else：收到 `finish_reason === "tool_calls"` 就执行 `get_weather`，把结果塞回去再发一次
- 第 4 章：把 tool_calls 的流式增量拼完整

到目前为止你手里那版 `cli.ts` 里大概长这样（第 3 章末尾的简化形态）：

```ts
const res1 = await client.chat({ messages: [{ role: "user", content: text }] });
if (res1.finish_reason === "tool_calls") {
  const weather = get_weather(JSON.parse(res1.tool_calls[0].function.arguments));
  const res2 = await client.chat({ messages: [..., { role: "tool", content: weather }] });
  console.log(res2.content);
} else {
  console.log(res1.content);
}
```

这段代码能跑，但只要你稍稍认真看，就会发现三个硬伤：

1. **跟渲染写死在一起**：循环里直接 `console.log`。哪天想换成 TUI（带 spinner、带高亮）、或者想把事件转成 JSON-RPC 推给一个 Web 前端，你得把整段循环改一遍
2. **跟具体工具耦合**：`get_weather` 是硬编码的 if 分支。你想加第 6 章的 `read` / `write` / `edit` 就要多写 3 个 if；加第 7 章的 `bash` 又要写 1 个
3. **多轮对话根本没做**：每次回车都是一次崭新的 `messages: [...]`，上一轮的 user / assistant 全丢了。模型就像一个失忆症患者——"你刚才问过我什么？不好意思，我不记得了"

本章的任务：把这三件事一次性解决，搭一个**真正可复用的 agent loop**（agent 循环）。

> **注意**：这是整本小册的**分水岭**。第 1–4 章我们在讲协议（HTTP、SSE、tool_calls 的 JSON 长什么样）——属于"语言课"。第 5 章开始，每一章都是在这个 loop 上**挂新能力**：第 6 章挂文件工具、第 7 章挂权限、第 8 章挂沙箱、第 9 章挂 system prompt、第 12 章挂 hook……所以这一章骨架搭得好不好，后面就舒服不舒服。

## 原理

### 什么是 "agent loop"

一句话先给定义：

> **agent loop = 让 LLM 不仅能说一句话，还能在一个"自己调工具 → 看结果 → 再决定下一步"的反馈循环里，持续把一个任务推进到完成。**

为什么叫 "loop"（循环）？因为它不是一次请求就结束——**一次** user 输入可能引发**多次** 模型 ↔ 工具 交互。画成流程图就是这样：

```
┌────────────┐
│ user 输入  │
└─────┬──────┘
      │ push 到 history
      ▼
┌────────────────────────────────────┐
│ ① 把 history + tools 发给 provider │◄─────┐
│ ② 拿到 assistant 消息               │      │
│                                     │      │
│    finish_reason === "stop"？       │      │
│      └── 是 → turn 结束（退出）     │      │
│    有 tool_calls？                  │      │
│      ├── 逐个执行每个 tool          │      │
│      ├── 把 tool result 塞进 history│      │
│      └── 回到 ① ────────────────────┼──────┘
└────────────────────────────────────┘
```

我们把**从 user 输入到模型不再调工具为止**的这一整段叫**一轮 turn**。一个 turn 里可能只有 1 次模型调用（模型直接答文本，没工具），也可能有 N 次（反复调工具）。

### turn 的精确定义

上面那段话再正式一点：

> 一个 **turn** = 一次 user 消息输入 → **零或多次** (assistant 消息 + 工具执行) → 一次纯文本 assistant 消息。

举几个例子直观感受一下：

- 用户说"你好" → 模型直接答"你好，有什么能帮你的" → **1 个 turn，里面 1 次模型调用，0 次工具**
- 用户说"北京天气" → 模型返 `tool_calls=[get_weather({city:"北京"})]` → 工具返回"晴 22°" → 模型答"北京现在晴天 22 度" → **1 个 turn，里面 2 次模型调用，1 次工具**
- 用户说"把 package.json 里 typescript 版本升到 5.7" → 模型调 `read` → 看到内容 → 调 `edit` → 调 `read` 校验 → 模型答"升级完成" → **1 个 turn，里面 4 次模型调用，3 次工具**

**关键心智**：user 每按一次回车 = 一个 turn 开始；turn 什么时候结束由**模型**决定（它说"我没什么要调的了"），不由我们代码决定。

### 退出条件：finish_reason 再次出场

第 1 章你已经见过 `finish_reason`，现在它成为 loop 的方向盘：

| `finish_reason` | loop 应该怎么做 |
|---|---|
| `"stop"` | 模型自己说"说完了"——这一 turn **结束**，把控制权交回 user |
| `"tool_calls"` | 模型想调工具——**继续**循环，跑完工具再发一次请求 |
| `"length"` | 输出被 `max_tokens` 截断——本章按 stop 处理，但实际生产要警告用户或续写 |
| `"content_filter"` | 被审核拦下——罕见，本章也按 stop 处理 |

除此之外我们还要加**一个**软退出条件：**`MAX_STEPS`**（比如 20 步）。

> 为什么需要 `MAX_STEPS`？
>
> 模型偶尔会陷入"调工具 → 调工具 → 调工具 → ……"停不下来的状态（读同一个文件十几次、反复尝试同一个失败的 edit）。如果没有硬上限，一次 turn 可能烧掉几十美金 token。`MAX_STEPS=20` 是实践中非常宽松的安全绳——正常任务 5–6 步就完成；真跑到 20 步大概率是出 bug 了，该停下来给 user 看。

### 为什么把 loop 写成 async generator

先回忆第 2 章：我们写了 `async function* parseSse(...)` 和 `async function* chatStream(...)`——两层 async generator 串联，消费端用 `for await` 拉。

本章的 `agentLoop` 我们**也**写成 async generator，但 yield 出去的**不是文字 delta**，而是**结构化事件**（event）：

```ts
for await (const ev of agentLoop({ ... })) {
  if (ev.kind === "message_delta")     render(ev.text);
  if (ev.kind === "tool_call_start")   showSpinner(ev.call.function.name);
  if (ev.kind === "tool_result")       showCheckmark(ev.result.ok);
  if (ev.kind === "turn_end")          break;
}
```

这一步的好处值得单独拎出来讲——它解释了为什么**几乎所有主流 agent 框架**（pi-mono、LangChain、Claude Code）都选这种设计：

1. **解耦渲染**：loop 不关心你用 `console.log`、用 React Ink、还是用 JSON-RPC。loop 只负责"发生了什么"，怎么显示由消费端决定。你换一套 UI，loop 代码一行不动。

2. **天然背压（backpressure）**：消费端不 `for await` 下一个，generator 就**挂起**（await 在 yield 那里）。用户按 Ctrl-C 只要 break 出循环，loop 会自动停下；权限确认要 user 点"同意"，loop 也会自然等着——不用你写一堆 Promise、callback、状态机。

3. **用线性代码写并发逻辑**：yield 让你用同步风格的 `for` / `if` 写本质上是多步异步的流程。对照一下，如果改成 EventEmitter 风格：

```ts
// 反面教材：EventEmitter 风格
loop.on("message_delta", render);
loop.on("tool_call_start", showSpinner);
loop.on("turn_end", () => { /* 然后...? 你要把状态机写在这里 */ });
loop.start();
```

后者你要自己维护"现在跑到哪一步了"——谁调谁、先后顺序都靠回调拼。generator 让流程**一眼看懂**，心智成本低很多。

**类比**：如果你用过 Node 的 `readline.createInterface`，它是 EventEmitter 风格——`rl.on("line", ...)`、`rl.on("close", ...)`。而 `for await (const line of rl)` 是 async iterator 风格。后者写起来明显舒服。agent loop 是同一回事。

### 事件类型：我们定义 6 种 + 1 种

先把**本章的**事件类型都列出来（源码里还有第 11 章压缩的第 7 种，本章先忽略）：

```ts
type AgentEvent =
  | { kind: "turn_start";         user_message: AgentMessage }        // ①
  | { kind: "message_delta";      text: string }                      // ②
  | { kind: "message_complete";   message: AgentMessage }             // ③
  | { kind: "tool_call_start";    call: ToolCall }                    // ④
  | { kind: "tool_result";        call: ToolCall; result: ToolResult } // ⑤
  | { kind: "turn_end";           reason: "stop" | "max_steps" | "error"; error?: Error }; // ⑥
```

逐个讲它们**各自是给谁用的**：

- **① `turn_start`**：一轮 turn 开始。里面带 user 这一轮输入的 message（已经生成了 id 和时间戳）。UI 用它**清屏、渲染一个"思考中..."占位**。
- **② `message_delta`**：模型的文本增量。UI 用它做打字机（`process.stdout.write(ev.text)`）。第 2 章讲过——流式里模型文本按段到达。
- **③ `message_complete`**：一条完整的 assistant 消息（含 content 和 tool_calls 数组）已经聚合好，**已经追加进 history**。UI 可以用它做"最终渲染"——例如 markdown 重新排版、代码块高亮。
- **④ `tool_call_start`**：某个工具**即将**执行。带 `ToolCall` 对象（含 id、name、arguments）。UI 用它显示 `[tool] read(path=...) ⏳`。
- **⑤ `tool_result`**：工具执行**完成**。UI 用它把上面那个 `⏳` 换成 `✓` 或 `✗`，可选展开结果详情。
- **⑥ `turn_end`**：turn 结束。`reason` 告诉你为什么结束——`"stop"`（模型自己停了）、`"max_steps"`（跑到硬上限）、`"error"`（出错了，error 字段带详情）。UI 可以用它**重新显示 `> ` 提示符**、让用户输入下一条。

**事件为什么不一开始就定 25 种**？pi-mono 的 `AgentEvent` 有 `message_start` / `message_update` / `message_end`、`tool_execution_start` / `update` / `end`、`provider_request`、`reasoning_delta` 等等，20 多个。那是为了支撑多人协作插件系统——每个事件都是一个扩展点。我们小册做教学，**先 6 种能跑**，后面章节要加再加（第 11 章会加 `compaction_applied` 第 7 种）。原则：**不要一次性把协议做全**，让复杂度跟需求一起长。

### ToolRegistry：工具不再硬编码

第 3 章你的工具只有一个，写死在 loop 里无所谓。到了第 6 章要加 read/write/edit，第 7 章再加 bash/grep——我们不能每加一个工具就改 loop。

解法是一个**注册表**（registry）：

```ts
class ToolRegistry {
  register<A>(def: ToolDefinition<A>): void { /* 按 name 存一份 */ }
  get(name: string): ToolDefinition<unknown> | undefined { /* 按 name 取 */ }
  list(): ToolDefinition<unknown>[] { /* 所有工具 */ }
  to_llm_specs(): LlmToolSpec[] { /* 转成 provider 要的 tools 数组 */ }
}
```

**类比**：如果你写过 Express，`app.get("/foo", handler)` 就是一种注册模式——路由不写死在主循环里，而是按路径分发。ToolRegistry 做同一件事，只不过分发的 key 从 URL 路径换成了工具名字。

`ToolDefinition` 长这样：

```ts
interface ToolDefinition<A> {
  name: string;                            // 模型看到的工具名
  description: string;                     // 工具干什么用的（模型的"API 文档"）
  parameters: z.ZodType<A>;                // 参数的 zod schema
  needs_permission: boolean;               // 第 7 章会用
  execute: (args: A, ctx: ToolContext) => Promise<ToolResult>;
}
```

几个字段的用处稍微展开：

- **`name`**：模型 tool_calls 返回的 `function.name` 就是这个。必须**全局唯一**。
- **`description`**：这是**模型看得到的字段**——它会根据描述决定什么时候调这个工具。写得好坏直接影响模型选对工具的比例。第 6 章会出现一条 `"若只想改几行，用 edit 而非 write"` 的 description，那就是在**教**模型怎么正确用工具。
- **`parameters`**：zod schema。`ToolRegistry.to_llm_specs()` 会把它转成 **JSON Schema**（回忆第 3 章：tools 参数的标准格式是 JSON Schema）喂给 provider。zod 同时在运行时做校验——模型给的参数形状不对，`parameters.parse(args)` 会抛错。
- **`needs_permission`**：布尔值，本章先写上，第 7 章实现。`read` 是 `false`（读文件无副作用），`write` / `edit` / `bash` 是 `true`（会改磁盘/系统状态，要经过用户确认）。
- **`execute`**：真正的函数体。两个参数：`args` 是 zod 解析后的类型化参数，`ctx` 是**工具运行时上下文**（cwd、abort signal、logger 等——下一章详讲）。

注册一次、用很多次：

```ts
const tools = new ToolRegistry();
tools.register(read_tool);
tools.register(write_tool);
tools.register(edit_tool);
// loop 收到 tool_calls 时：const tool = tools.get(call.function.name);
```

### 多轮对话的关键：history 在 loop 外面

第 1 章结尾埋过伏笔——"多轮对话怎么加？把历史累积起来"。本章就是兑现。

做法：**loop 不拥有 history，而是接受一个外部 history 引用，往里 push 新消息**：

```ts
// CLI 持有 history（进程生命周期内都活着）
const history: AgentMessage[] = [];

while (true) {
  const input = await prompt();
  // 同一个 history 被多次 turn 复用
  for await (const ev of agentLoop({ history, user_input: input, /* ... */ })) {
    render(ev);
  }
  // 此时 history 已经多了 user + assistant(+tool)... + assistant
}
```

为什么这么设计？

- **loop 内部**拥有 history → 每次调用都从零开始，等于没多轮
- **loop 外部**拥有 history → 调用方决定 history 活多久、什么时候清空、什么时候 fork、什么时候持久化。第 10 章会把 history 序列化到磁盘；第 11 章会把中间压缩掉——都是在**外面**改 history，loop 不感知。

**副作用警告**：loop 会 `history.push(...)`（原地修改）。这是**故意的**——用 immutable 风格要每步返新数组，性能和可读性都更差。但这意味着：

```ts
// ❌ 不行：常量字面量数组不能 push
agentLoop({ history: [], ... });

// ✅ 应该这样：有名字的可变变量
const history: AgentMessage[] = [];
agentLoop({ history, ... });
```

### 多个 tool_calls 要并行还是串行？

一次响应里模型**可能**同时请求多个工具（`tool_calls` 是数组，长度 >= 1）。怎么执行？两个选择：

- **并行**（`Promise.all`）：快。但如果两个工具都写同一个文件，就撞了
- **串行**（`for ... of`，每次 `await`）：慢一点，但语义稳定：前一个工具的副作用对后一个工具可见

mini-agent 选**串行**。理由：

1. 教学代码要好读，`for` 循环比 `Promise.all` 直观
2. 文件类工具（read/write/edit）并发写同一个文件是常见 bug——写 A 还没落盘、写 B 就覆盖了，最后看到的是 B 结果但 A 也"成功"
3. Ark 这类 OpenAI 兼容 API 同一轮一般也只给一两个 tool_call，串行影响不大

pi-mono 的选择是**同 name 的工具按队列串行、不同 name 可以并行**，更细。那是性能考虑，等你有需要再升级。

## 最小实现

本章新增 2 个文件 + 改 1 个文件：

- 新增 `src/agent/events.ts` —— 事件类型定义
- 新增 `src/agent/loop.ts` —— `agentLoop` 函数（本章核心）
- 新增 `src/tools/registry.ts` —— ToolRegistry（上面讲的注册表）
- 改 `src/cli.ts` —— 用新的 loop 替换第 3 章那堆 if-else

### Step 1：事件类型（`agent/events.ts`）

```ts
export type AgentEvent =
  | { kind: "turn_start"; user_message: AgentMessage }
  | { kind: "message_delta"; text: string }
  | { kind: "message_complete"; message: AgentMessage }
  | { kind: "tool_call_start"; call: ToolCall }
  | { kind: "tool_result"; call: ToolCall; result: ToolResult }
  | { kind: "turn_end"; reason: "stop" | "max_steps" | "error"; error?: Error };
```

**TypeScript 小知识**：这是**判别联合**（discriminated union）——所有成员都有一个字面量 `kind` 字段。写消费代码时 `switch (ev.kind)` 里 TypeScript 能**自动收窄类型**，每个 case 里访问对应字段都有类型提示。对照之下用 `interface AgentEvent { kind: string; ... }` 就没这待遇。

### Step 2：ToolRegistry（`tools/registry.ts`）

```ts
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

  get(name: string): ToolDefinition<unknown> | undefined { return this.tools.get(name); }
  list(): ToolDefinition<unknown>[] { return [...this.tools.values()]; }

  to_llm_specs() {
    return this.list().map((t) => ({
      type: "function" as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: zodToJsonSchema(t.parameters) as Record<string, unknown>,
      },
    }));
  }
}
```

几个点：

- **`Map` 而不是 `{}`**：`Map` 原生支持 iteration（`values()` / `entries()`），而且防 key 污染（不会和 `"constructor"` 之类的原型属性撞）。
- **`register` 时重名报错**：比"后注册覆盖前面的"更安全——重名通常是 bug，尽早 fail。
- **`to_llm_specs()` 把 zod 转 JSON Schema**：zod 本身只是个 TS 运行时校验器，provider 要的是 JSON Schema。`zodToJsonSchema` 是社区包 `zod-to-json-schema`，输入 zod schema，输出符合 OpenAI tools 参数格式的 object。第 3 章你已经见过目标格式。

### Step 3：agentLoop（`agent/loop.ts`）

这是本章的**核心代码**。先完整贴，再**逐段**讲。

```ts
const MAX_STEPS = 20;

export async function* agentLoop(opts: AgentLoopOptions): AsyncIterable<AgentEvent> {
  const { client, model, tools, history, tool_ctx_factory } = opts;

  // --- (A) 把 user 输入转成 AgentMessage，push 进 history，yield turn_start
  const user_msg: AgentMessage = {
    id: newId(), role: "user", content: opts.user_input, ts: Date.now(),
  };
  history.push(user_msg);
  yield { kind: "turn_start", user_message: user_msg };

  for (let step = 0; step < MAX_STEPS; step++) {
    // --- (B) 把 history 转成 provider 需要的格式
    const specs = tools.to_llm_specs();
    const llm_messages = history.map(toLlmMessage);

    // --- (C) 调 provider（流式），聚合成完整的 assistant 消息
    let delta_buf = "";
    const stream = client.chatStream({ model, messages: llm_messages, tools: specs });
    const aggregated = await aggregateStream(stream, (chunk) => { delta_buf += chunk; });
    if (delta_buf) yield { kind: "message_delta", text: delta_buf };

    // --- (D) assistant 消息追加进 history + yield message_complete
    const assistant_msg: AgentMessage = {
      id: newId(), role: "assistant",
      content: aggregated.content, tool_calls: aggregated.tool_calls, ts: Date.now(),
    };
    history.push(assistant_msg);
    yield { kind: "message_complete", message: assistant_msg };

    // --- (E) 没 tool_calls → turn 结束
    if (!aggregated.tool_calls || aggregated.tool_calls.length === 0) {
      yield { kind: "turn_end", reason: "stop" };
      return;
    }

    // --- (F) 串行执行每个 tool_call
    for (const call of aggregated.tool_calls) {
      yield { kind: "tool_call_start", call };
      const tool = tools.get(call.function.name);
      let result: ToolResult;

      if (!tool) {
        result = { ok: false, content: `未注册的工具: ${call.function.name}` };
      } else {
        try {
          const args_raw = call.function.arguments ? JSON.parse(call.function.arguments) : {};
          const args = tool.parameters.parse(args_raw);
          const ctx = tool_ctx_factory(call.id);
          result = await tool.execute(args, ctx);
        } catch (err) {
          result = { ok: false, content: err instanceof Error ? err.message : String(err) };
        }
      }

      yield { kind: "tool_result", call, result };

      // --- (G) 把 tool 结果塞进 history，role="tool"，带 tool_call_id 关联
      history.push({
        id: newId(), role: "tool",
        tool_call_id: call.id,
        name: call.function.name,
        content: result.content,
        ts: Date.now(),
      });
    }
    // 回到 for 顶部，发下一轮请求让模型看到 tool 结果
  }

  // --- (H) 超出 MAX_STEPS
  yield { kind: "turn_end", reason: "max_steps" };
}
```

**逐段讲**（按注释里的 (A)(B)(C)... 编号）：

**(A) 构造 user message 并 yield turn_start**

`newId()` 生成一个形如 `m_lt8k9x_3` 的唯一 id（时间戳 + 自增）——用于后面持久化、fork、hook 事件追踪。`ts: Date.now()` 是 Unix 毫秒时间戳，第 10 章的 session 持久化会用它排序。

注意 `history.push(user_msg)` 先于 yield——**事件到达消费端时，history 已经是最新状态**。这个次序很重要：有的消费端收到 `turn_start` 会立刻去读 `history` 做 UI 渲染，顺序颠倒了就读不到。

**(B) 把 AgentMessage 转成 LlmMessage**

`AgentMessage` 是**我们内部**的消息形状（带 id、ts、元数据）；`LlmMessage` 是**provider 要的**形状（只有 role / content / tool_calls 那几个字段）。`toLlmMessage` 把前者映射成后者。

这一步其实是典型的**领域模型 vs 协议模型**分离——AgentMessage 是你应用的业务对象（要持久化、要显示时间戳），LlmMessage 是 OpenAI 协议的 DTO。两套类型，各管一摊。

**(C) 流式调 provider + 聚合**

这里用的 `aggregateStream` 是前几章就写好的辅助函数——输入一个 `AsyncIterable<ChatStreamDelta>`（第 2 章写的 `chatStream`），输出最终聚合好的 `{ content, tool_calls }`。同时通过回调把每段 content chunk 送进 `delta_buf`。

聚合完**一次性** yield 一个 `message_delta`，而不是每个 chunk yield 一次。为什么？

- CLI 看起来差别不大（反正都是 `process.stdout.write`）
- 但如果消费端是 TUI（要重绘），一个 chunk 一 yield 会变成几十 Hz 的重绘，明显卡顿
- 真要做亚秒级打字机，再把 aggregator 改成真正的 streaming 也行。我们先挑简单的

**(D) 追加 assistant 到 history + yield message_complete**

`aggregated.content` 可能是 `null`（模型只返工具调用不说话——第 1 章讲过）。`tool_calls` 也可能是 `undefined`（纯文本回答）。两者都直接存，不处理为空串——下一步还要用它们判走哪条路。

**(E) 没工具调用 → turn 结束**

这是**唯一**的"正常退出"路径：当前轮模型没再请求工具，说明任务推完了，yield `turn_end` 并 `return`（generator return = 消费端 for await 自然结束）。

**(F) 串行执行 tool_calls**

先 yield `tool_call_start`（UI 显示 spinner），再真的跑。中间三层错误：

1. **工具没注册**（`tools.get(name)` 返 undefined）——模型幻觉了一个不存在的工具
2. **参数 JSON 解析失败**（`JSON.parse` 抛）——模型生成的 arguments 不是合法 JSON
3. **参数 schema 校验失败**（`tool.parameters.parse` 抛）——JSON 合法但字段不对（比如 `path` 是数字）
4. **执行本身抛错**（`tool.execute` 抛）——文件不存在、权限不够等

**这四种错误都被 `try/catch` 接住**，全部包装成 `{ ok: false, content: "错误信息" }` 的 ToolResult，**继续** loop。为什么不直接 throw 出去让 loop 崩？

> **关键设计**：给模型一个**自愈**机会。
>
> 模型读到 `ok:false` 的消息（比如"文件不存在: /tmp/x"），通常会**自己想办法**——试另一个路径、改用 write 创建、或者告诉用户"这个文件没有"。把错误当 tool 结果返回给模型，比让整个 agent 崩溃然后一行红字报给用户要友好得多。
>
> 这是 coding agent 里反复出现的心法：**错误就是对话的一部分**。几乎所有工具失败都应该变成一条"这次没成功，原因是 X"的文本塞回历史，而不是抛异常。

**(G) 把 tool 结果塞回 history**

`role: "tool"` 的 message 必须带 `tool_call_id`——这是**关联键**，告诉模型"这条结果是回应你之前哪个 tool_call 的"。回忆第 3 章：一次 assistant 有 N 个 tool_calls，下一轮就要有 N 条 `role: "tool"` 消息，一一对应。顺序和 id 都不能乱。

`name: call.function.name` 是冗余信息（通过 id 就能查到对应 call），但有的 provider 要求必填，加上更安全。

`content: result.content` —— 注意只取 `content` 字段（字符串），不把整个 `ToolResult` 塞进去。`metadata` 那些只给我们自己的代码（第 11 章压缩、第 6 章的 `file_read`）用，不给模型看。

**(H) 超出 MAX_STEPS**

跑完 20 步还没 stop，强制结束。yield `turn_end` with `reason: "max_steps"`，UI 可以提示用户"任务可能未完成"。

### Step 4：CLI 消费事件

把第 3 章那坨手写循环整个删掉，换成：

```ts
const history: AgentMessage[] = [];

const ask = (): void => {
  rl.question("> ", async (line) => {
    const text = line.trim();
    if (text === "/exit") { rl.close(); return; }

    const events = agentLoop({
      client, model, tools, history,
      user_input: text,
      tool_ctx_factory: (call_id) => ({
        cwd: process.cwd(),
        session_id: "repl-1",
        abort_signal: new AbortController().signal,
        logger: console,
        on_progress: () => {},
      }),
    });

    for await (const ev of events) {
      switch (ev.kind) {
        case "message_delta":
          process.stdout.write(ev.text);
          break;
        case "tool_call_start":
          process.stdout.write(`\n[tool] ${ev.call.function.name}(${ev.call.function.arguments})...`);
          break;
        case "tool_result":
          process.stdout.write(` ${ev.result.ok ? "✓" : "✗"}\n`);
          break;
        case "turn_end":
          process.stdout.write("\n");
          break;
      }
    }
    ask();
  });
};
ask();
```

对比第 3 章的版本，这里：

- **没有 if finish_reason === "tool_calls" 再调一次**——loop 自己处理了
- **history 在外面**——多轮对话天然有
- **加工具只要 `tools.register(xxx)`**——不用改 CLI

`tool_ctx_factory` 是个函数，每次 tool 调用时 loop 调它拿一个新的 `ToolContext`。为什么是函数而不是直接传对象？因为某些字段（比如 `abort_signal`）每次调用要新建。第 6 章会继续讲 ToolContext。

## 跑一跑

```bash
bun run start
```

预期：

```
mini-agent 0.1.0-ch05
model: doubao-seed-1-6-250615
tools: get_weather
输入 /exit 退出。
> 北京天气怎么样？

[tool] get_weather({"city":"北京"})... ✓
北京现在是晴天，气温 22 度。
> 那上海呢？

[tool] get_weather({"city":"上海"})... ✓
上海今天小雨，19 度，比北京凉一些。
> /exit
```

**关键一问**：第二次"那上海呢？"——模型能接住"天气"这个上下文，是因为 history 里还留着第一轮的 user+assistant+tool+assistant。第 1 章末尾那个失忆问题，到这一章才真正解决。

跑测试：

```bash
bun test
```

预期（具体数字按你当前进度）：

```
 26 pass
 0 fail
```

新增 4 个 `agentLoop` 单测（在 `tests/agent/loop.test.ts`）覆盖四种路径：

1. **纯文本 turn**：模型直接回一句话，事件序列是 `turn_start → message_delta → message_complete → turn_end`
2. **tool → final**：模型先调 echo、再回文字。事件里有 `tool_call_start` 和 `tool_result`，history 最终是 `user / assistant(tool_calls) / tool / assistant`
3. **未知工具**：模型幻觉了一个不存在的工具名，loop 返 `ok:false` 让模型继续
4. **非法 JSON 参数**：模型给的 arguments 不是合法 JSON，同样 `ok:false`

这些测试用一个 **`scriptedClient`**——按预设脚本返回一连串假响应，不走网络。这就是第 1 章 `LlmClient` 接口抽象的价值：单测能 100% 覆盖而完全不调 Ark。

## 坑 / 边界

1. **别在 loop 里 `console.log`**。诱惑很大（debug 方便），但一旦写进去下次换 UI 就要翻出每一处。统一走 yield 事件，debug 用 logger。
2. **`history.push` 是副作用**。意味着你不能传 `history: []` 字面量（严格模式下 TypeScript 不会报，但你拿不到 push 后的值）。**必须**用命名的可变变量。测试里尤其要注意：每个测试用例 `const history: AgentMessage[] = []` 单独建一个，别共享。
3. **tool execute 抛错不会炸 loop**——所有错误都被捕获成 `ok:false`。你调试工具时如果期望看到 stack trace，记得在 `execute` 内部打 log，外面被吞掉了。
4. **MAX_STEPS=20 不是重试次数**。它是防死循环的硬上限。真正的"同参同调用检测"、"累计 token 超限"这种策略要等第 12 章 hook 来做。
5. **流式聚合等流完了才 yield delta**——本章简化。如果你亚秒级打字机是硬需求（TUI 用户体验），可以改成"每到一段 content chunk 就 yield 一次 message_delta"，代价是事件数量暴增、消费端渲染压力变大。权衡题。
6. **tool_call_id 不能错位**。role="tool" 的 message 必须按 tool_calls 的顺序、带对应 id——模型拿到顺序乱的 tool 结果会困惑甚至报错。我们 `for (const call of aggregated.tool_calls)` 就是原序执行，保证对齐。
7. **生成器没人消费就不跑**。`const events = agentLoop(...)` 只是创建了 generator，不 `for await` 它，loop 一步都不会执行。别忘了 await。

## 对照 pi-mono

pi-mono 里对应实现：

- `packages/agent/src/agent-loop.ts` —— 核心结构几乎和我们一样：外面 generator、里面 for step 循环
- `packages/agent/src/agent.ts` —— `Agent` 类包装 loop，加上消息管理、thinking level 切换、model 热切换
- `packages/agent/src/types.ts` —— `AgentEvent` 扩展到 25+ 种

对照重点：

- **事件粒度**：pi-mono 为了支撑 TUI 组件化渲染，有 `message_start/update/end`、`tool_execution_start/update/end`、`provider_request`、`reasoning_delta`……我们 6 种够打字机 + 状态指示就够了
- **并行工具**：pi-mono 支持同 name 串行 / 不同 name 并行，还有 `file-mutation-queue` 避免并发写同一文件。我们全串行
- **hook 扩展点**：pi-mono 在 before_tool_call / after_tool_call 可以让插件改参数、reject、改结果。我们的源码已经预留了这层（`opts.hooks`），第 12 章才讲它

## 本章作业（可选）

1. 给 `agentLoop` 加一个 `abort: AbortSignal` 参数：signal 被 abort 时立即 yield `{ kind: "turn_end", reason: "error", error: new Error("aborted") }` 并 return。提示：在 for 循环每次迭代开始检查 `opts.abort?.aborted`。
2. 让 loop 检测到同一 turn 里**同工具 + 同参数**连续调用**3 次**时，强制退出并 yield `{ reason: "loop_detected" }`（需要扩展 reason 的联合类型）。这是生产环境常见的保护。
3. **挑战题**：把 `message_delta` 改成真正流式——不等 aggregator 完成，每段 content chunk 到达就 yield 一次。别忘了 `message_complete` 仍然要在流完之后 yield 一次。

## 章末 Checkpoint

`ch05-end` —— agent loop 骨架 + 工具注册 + 多轮对话。你现在理解了：

- **agent loop 是什么**：让 LLM 在"调工具 → 看结果 → 再决定"的反馈里推进任务，直到模型说自己不再需要工具
- **turn 的定义**：一次 user 输入触发的"0 或多次 (assistant + 工具)"序列
- **退出条件**：`finish_reason === "stop"` 正常结束，`"tool_calls"` 继续，`MAX_STEPS` 是防死循环硬上限
- **为什么 loop 写成 async generator**：解耦渲染、天然背压、线性代码写异步流程
- **6 种事件**各自给谁用：turn_start（UI 清屏）/ message_delta（打字机）/ message_complete（最终渲染）/ tool_call_start（spinner）/ tool_result（✓ ✗）/ turn_end（恢复提示符）
- **ToolRegistry 为什么存在**：按名字分发工具、集中转 JSON Schema、允许在注册时做全局校验
- **history 为什么放在 loop 外**：多轮、持久化、压缩、fork 都要在外面改
- **tool 执行串行而不是并行**：文件类工具并发有风险；教学代码也更直观
- **为什么工具错误要包成 `ok:false` 而不是抛**：给模型自愈机会

下一章开始写**真工具**：Read / Write / Edit——mini-agent 第一次接触你真实的代码文件。
