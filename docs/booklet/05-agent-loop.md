# 第 5 章 — Agent Loop 骨架

## 开场问题

到第 3 章你在 `cli.ts` 里手写了一个 tool-use 循环——5 行 if-else 搞定。能跑，但有三个问题：

1. **跟渲染耦合**：循环里直接 `console.log`，你想换 TUI 就要改循环
2. **跟工具耦合**：`get_weather` 的实现直接写在循环里，没法注册新工具
3. **多轮对话没做**：每次 `runTurn()` 新建 messages 数组，模型记不住上一轮

本章我们把这三件事一次性做了，搭出一个**真正可复用的 agent loop**。这是主线的分水岭——第 4 章及之前讲"协议"，第 5 章之后每章都在这个 loop 上挂能力。

## 原理

### 什么是 agent loop

一句话：**让 LLM 不仅能说，还能在一个反馈循环里持续推进任务。**

展开来：

```
user 输入
  │
  ▼
┌─────────────────────────────────┐
│ 发请求给 provider，收到 assistant │
│   ├── 只有 content？ → 终止       │
│   └── 有 tool_calls？             │
│        ├── 执行每个 tool         │
│        ├── 把 tool_result 塞进历史│
│        └── 回到顶部再发请求       │
└─────────────────────────────────┘
  │
  ▼
最终 assistant 消息
```

"一轮" user 输入可能触发多次模型↔工具交互，直到模型返回纯文本（`finish_reason: "stop"`）或者达到安全上限（`max_steps`）。

### 为什么要把 loop 写成 async generator

我们把 `agentLoop()` 设计成 `AsyncIterable<AgentEvent>`：

```ts
for await (const ev of agentLoop(...)) {
  if (ev.kind === "message_delta") render(ev.text);
  if (ev.kind === "tool_call_start") show_spinner(ev.call.function.name);
  ...
}
```

好处三连：

1. **解耦渲染**：CLI 消费 `message_delta` 做打字机；TUI 消费同样事件做组件刷新；JSON-RPC 模式直接把事件转成 JSON line 吐出去——loop 代码一行不改
2. **自然背压**：消费方不拉，loop 就挂起。Ctrl-C 中止、权限确认阻塞都天然可表达
3. **线性代码写并发逻辑**：`yield` 让你用同步风格写异步多步流程

事件类型我们只定义 6 种（turn_start / message_delta / message_complete / tool_call_start / tool_result / turn_end）。pi-mono 的扩展系统有 25+ 事件——那是给可扩展插件系统准备的，我们现在够用。

### 工具从 Registry 来，不从硬编码来

```ts
class ToolRegistry {
  register<A>(def: ToolDefinition<A>): void { /*...*/ }
  get(name: string): ToolDefinition<unknown> | undefined { /*...*/ }
  list(): ToolDefinition<unknown>[] { /*...*/ }
  to_llm_specs(): LlmToolSpec[] { /*...*/ }  // 产出喂 provider 的形状
}
```

`ToolDefinition`：

```ts
interface ToolDefinition<A> {
  name: string;
  description: string;
  parameters: z.ZodType<A>;
  needs_permission: boolean;      // 第 7 章用
  execute: (args: A, ctx: ToolContext) => Promise<ToolResult>;
}
```

注册完就能用——第 6 章加 `read`/`write`/`edit`、第 7 章加 `bash`/`grep` 等等，loop 一行代码都不用动。

### 多轮对话：`history` 在 loop 外

第 3 章每次 `runTurn` 都新建 messages——所以模型不记得上一轮。第 5 章的 `agentLoop` 接受一个**外部 history** 参数：

```ts
const history: AgentMessage[] = [];   // CLI 持有

while (true) {
  const input = await prompt();
  for await (const ev of agentLoop({ history, user_input: input, ... })) {
    ...
  }
  // history 现在包含 user + assistant(+tool) + assistant 的完整链
}
```

下一轮再调 loop 时，`history` 已经有上轮所有消息，模型看得到。多轮对话 = 不清空 history。

## 最小实现

新增三个文件 + 重写 cli.ts。

### `src/agent/events.ts`

```ts
export type AgentEvent =
  | { kind: "turn_start"; user_message: AgentMessage }
  | { kind: "message_delta"; text: string }
  | { kind: "message_complete"; message: AgentMessage }
  | { kind: "tool_call_start"; call: ToolCall }
  | { kind: "tool_result"; call: ToolCall; result: ToolResult }
  | { kind: "turn_end"; reason: "stop" | "max_steps" | "error"; error?: Error };
```

不要一开始就把所有事件都枚举全。我们从 6 种开始，后面要加再加。

### `src/tools/registry.ts`

```ts
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition<unknown>>();

  register<A>(def: ToolDefinition<A>): void {
    if (this.tools.has(def.name)) throw new Error(`tool "${def.name}" already registered`);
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

### `src/agent/loop.ts`（本章核心）

```ts
export async function* agentLoop(opts: AgentLoopOptions): AsyncIterable<AgentEvent> {
  const { client, model, tools, history, tool_ctx_factory } = opts;

  const user_msg: AgentMessage = { id: newId(), role: "user", content: opts.user_input, ts: Date.now() };
  history.push(user_msg);
  yield { kind: "turn_start", user_message: user_msg };

  for (let step = 0; step < MAX_STEPS; step++) {
    const specs = tools.to_llm_specs();
    const llm_messages = history.map(toLlmMessage);

    let delta_buf = "";
    const stream = client.chatStream({ model, messages: llm_messages, tools: specs });
    const aggregated = await aggregateStream(stream, (chunk) => { delta_buf += chunk; });
    if (delta_buf) yield { kind: "message_delta", text: delta_buf };

    const assistant_msg: AgentMessage = {
      id: newId(), role: "assistant",
      content: aggregated.content, tool_calls: aggregated.tool_calls, ts: Date.now(),
    };
    history.push(assistant_msg);
    yield { kind: "message_complete", message: assistant_msg };

    if (!aggregated.tool_calls?.length) { yield { kind: "turn_end", reason: "stop" }; return; }

    for (const call of aggregated.tool_calls) {
      yield { kind: "tool_call_start", call };
      const tool = tools.get(call.function.name);
      let result: ToolResult;
      if (!tool) {
        result = { ok: false, content: `未注册的工具: ${call.function.name}` };
      } else {
        try {
          const args = tool.parameters.parse(JSON.parse(call.function.arguments || "{}"));
          result = await tool.execute(args, tool_ctx_factory(call.id));
        } catch (err) {
          result = { ok: false, content: err instanceof Error ? err.message : String(err) };
        }
      }
      yield { kind: "tool_result", call, result };
      history.push({ id: newId(), role: "tool", tool_call_id: call.id, name: call.function.name, content: result.content, ts: Date.now() });
    }
  }

  yield { kind: "turn_end", reason: "max_steps" };
}
```

关键设计点：

1. **MAX_STEPS=20**：防死循环。真实场景 agent 很少超过 5–6 轮，20 已经非常宽
2. **JSON.parse 失败 / zod 校验失败 / execute 抛错，统统变成 `{ok:false}` tool_result**。这是**故意**的——给模型一个自愈机会，它通常能读懂错误调别的工具
3. **content delta 一次性 yield**，不是每小段 yield 一次。小段 yield 在消费端会产生 60+ 次渲染/秒，CLI 看不出来，TUI 会卡顿。需要时再改细
4. **`tool_ctx_factory(call_id)`**：loop 不构造 `ToolContext`（cwd、abort signal、logger 怎么来是调用方的事）——它只负责"调谁、给谁"

### 重写 `cli.ts`

```ts
const history: AgentMessage[] = [];

const events = agentLoop({
  client, model, tools, history,
  user_input: text,
  tool_ctx_factory: (call_id) => ({ cwd: process.cwd(), session_id: "...", /* ... */ }),
});

for await (const ev of events) {
  switch (ev.kind) {
    case "message_delta": process.stdout.write(ev.text); break;
    case "tool_call_start": process.stdout.write(`\n[tool] ${ev.call.function.name}(${ev.call.function.arguments})...`); break;
    case "tool_result": process.stdout.write(` ${ev.result.ok ? "✓" : "✗"}\n`); break;
    ...
  }
}
```

`history` 在循环外，多轮对话天然就有。

## 跑一跑

```bash
bun run start
```

```
mini-agent 0.1.0-ch05
model: doubao-seed-1-6-250615
tools: get_weather
输入 /exit 退出。
> 北京天气怎么样？

[tool] get_weather({"city":"北京"})... ✓
北京现在是晴天，气温 22 度。
> 那上海呢？      # <-- 能接上一轮，不用重新说"天气"

[tool] get_weather({"city":"上海"})... ✓
上海今天小雨，19 度，比北京凉一些。
> /exit
```

测试：

```bash
bun test
```

```
 26 pass
 0 fail
```

新增 4 个 `agentLoop` 单测，覆盖：纯文本 turn、tool → final、未知工具、JSON 参数错误。

## 坑 / 边界

1. **别在 loop 里直接 `console.log`**。一旦你这么做了，换渲染就是地狱。统一走 `yield` 事件
2. **`history.push` 是副作用**。我们故意让 loop 改外部 history（方便多轮），但也意味着测试里要用 `const history: AgentMessage[] = []` 而不是 `[]` 常量
3. **tool execute 抛错不会炸 loop**。所有错误都捕获成 `ToolResult.ok:false`——这是关键的容错。如果你改成"抛就停"，一次网络抖动就能让整个 agent 崩
4. **MAX_STEPS 不等于"模型的重试次数"**。它是防死循环的硬上限；更精细的策略（同工具连续调用检测、cost cap）到第 12 章 hook 里实现更合理
5. **流式聚合在 loop 里"等流完再 yield"**——如果你关心亚秒级打字机，需要把 aggregator 也改成 streaming（复杂度上升但必要时可以做；我们不做）

## 对照 pi-mono

- `packages/agent/src/agent-loop.ts` —— pi-mono 的 agent loop，核心结构几乎一样
- `packages/agent/src/agent.ts` —— `Agent` 类包装 loop，加上消息管理、thinking level、model 切换
- `packages/agent/src/types.ts` —— `AgentEvent` 系列类型（比我们多 `tool_execution_start/update/end`、`message_start/update/end`、`provider_request`……）

对照重点：

- pi-mono 的事件体系支持**并行工具执行**、**工具内流式更新**（例如 bash 跑命令时实时流 stdout 到 UI）。我们每轮串行跑 tool，简化了事件但也没法做"bash 跑到一半显示进度"这种交互。视乎你后续需要可以加
- pi-mono 允许 hook 在 `before_tool_call` 改参数或 reject；我们的 loop 还没有这层，第 12 章补上
- pi-mono 的 loop 参数化支持 thinking budget、payload hooks、上下文 window 估算。这些都属于"做到能用之后的第二波需求"，小册到第 13 章才陆续碰到

## 本章作业（可选）

1. 给 `agentLoop` 加个 `abort: AbortSignal` 参数；signal 被 abort 时，loop 立刻发 `turn_end{reason:"error", error: AbortError}` 并返回
2. 让 loop 在一次 turn 里检测到"同工具、同参数"连续调用时，提前终止并 yield `{reason:"loop_detected"}`

## 章末 Checkpoint

`ch05-end` —— agent loop 骨架 + 工具注册 + 多轮对话就位。下一章开始我们写**真工具**：Read / Write / Edit，让 mini-agent 第一次真正碰到你的代码。
