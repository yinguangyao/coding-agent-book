# 第 2 章 — 流式输出：SSE 与 async iterator

## 开场问题

第 1 章你跑的那版 mini-agent 有一个很明显的问题：**回复是一次性蹦出来的**。模型憋了两三秒，然后整段回答突然出现在屏幕上。

真正的 AI CLI 不是这样——它应该边生成边打印。这叫**流式输出**，技术上要解决两件事：

1. 怎么让 Ark 把回答**一点一点**推给我，而不是憋完再发一坨
2. 在我的代码里，怎么**优雅地**消费"一个随时间到达的数据流"

本章引入 **SSE（Server-Sent Events）** 和 **async iterator** 两个关键词，做完之后你的 CLI 会有打字机效果。

## 原理

### SSE 是什么

SSE 是一个简单到家的 HTTP 流式协议。服务端不关闭连接，持续向客户端推行，每行一条消息。协议规则（简化版）：

- 按行传输，UTF-8
- 每行形如 `data: <payload>`
- 空行表示一个 event 边界
- 以 `:` 开头的行是注释/心跳，可以忽略
- OpenAI 约定流尾发一行特殊标记：`data: [DONE]`

一次 Ark 流式回复看起来是这样：

```
data: {"choices":[{"delta":{"role":"assistant"},"finish_reason":null}]}

data: {"choices":[{"delta":{"content":"你"},"finish_reason":null}]}

data: {"choices":[{"delta":{"content":"好"},"finish_reason":null}]}

data: {"choices":[{"delta":{"content":"！"},"finish_reason":null}]}

data: {"choices":[{"delta":{},"finish_reason":"stop"}]}

data: [DONE]
```

**关键概念：delta**。每一帧是"增量"，不是"完整消息"——你要把 `content` 字段一路拼起来才能得到最终回答。工具调用（下一章）的 `tool_calls` 也是增量，拼接更复杂，我们到第 3 章再处理。

### async iterator 是什么

JavaScript 用 `for (const x of arr)` 遍历同步集合。异步世界的对应物是 `for await (const x of asyncIter) { ... }`——**按需异步**拿下一项。

声明一个 async iterator 最简单的方式是 **async generator**：

```ts
async function* numbers() {
  yield 1;
  yield 2;
  yield 3;
}

for await (const n of numbers()) console.log(n);   // 1 2 3
```

generator 函数里写 `yield`，调用方用 `for await` 消费。值没产出时消费方挂起，符合"流"的语义。

我们接下来把 `chatStream()` 写成一个 async generator：它读 `ReadableStream<Uint8Array>`（`fetch` 响应体）、解 SSE、每遇到一帧就 `yield` 一个 delta。CLI 那边用 `for await` 消费，把 `content` 直接 `process.stdout.write(...)`。

### 三层转换的全景图

```
fetch 响应.body   ->   ReadableStream<Uint8Array>
                       │ 按行切分，去掉 "data: " 前缀
                       ▼
                       SseFrame { data: string }
                       │ JSON.parse，取 choices[0].delta
                       ▼
                       ChatStreamDelta { content?, tool_calls? }
```

我们把每一层都显式做出来，不糊成一团。好处：每一层都能单独测——第 2 章的重点其实是**测试友好**。

## 最小实现

三个文件改动：

- 新增 `src/provider/stream.ts` —— SSE 解析 + delta 类型
- 修 `src/provider/ark-client.ts` —— 新增 `chatStream()`
- 修 `src/cli.ts` —— REPL 改用流式

### Step 1：SSE 解析器（`provider/stream.ts`）

```ts
export async function* parseSse(stream: ReadableStream<Uint8Array>): AsyncIterable<SseFrame> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let nl: number;
      while ((nl = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        if (line.startsWith(":")) continue;
        if (line.startsWith("data:")) {
          yield { data: line.slice(5).trim() };
        }
      }
    }
    const tail = buffer.replace(/\r$/, "");
    if (tail.startsWith("data:")) yield { data: tail.slice(5).trim() };
  } finally {
    reader.releaseLock();
  }
}
```

关键点：

1. **buffer 跨 chunk**：fetch 给你的每一片 Uint8Array **不保证以行结束**。我们用 `buffer` 累积直到遇到 `\n`
2. **`decoder.decode(value, { stream: true })`**：`{ stream: true }` 告诉 TextDecoder 不要对不完整的多字节 UTF-8（比如一个中文字符被切到两个 chunk 里）报错
3. **尾部兜底**：流结束时 buffer 里可能还有没以 `\n` 结尾的最后一行，显式处理
4. **CRLF 兼容**：`replace(/\r$/, "")` 处理 Windows 风格换行，不同 CDN / 代理行为不一

### Step 2：`chatStream()`（`provider/ark-client.ts`）

```ts
async *chatStream(req: ChatRequest): AsyncIterable<ChatStreamDelta> {
  const res = await this.fetchImpl(`${this.base_url}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${this.api_key}`,
      accept: "text/event-stream",
    },
    body: JSON.stringify({ ...req, stream: true }),
  });

  if (!res.ok) throw new ArkError(`Ark ${res.status}: ${await res.text()}`, res.status);
  if (!res.body) throw new ArkError("Ark streaming response has no body", 0);

  for await (const frame of parseSse(res.body)) {
    if (frame.data === "[DONE]") return;
    let chunk: ChatStreamChunk;
    try {
      chunk = JSON.parse(frame.data) as ChatStreamChunk;
    } catch {
      continue;   // 异常 frame 跳过，不炸整条流
    }
    const delta = chunk.choices?.[0]?.delta;
    if (delta) yield delta;
  }
}
```

三个细节：

1. `accept: text/event-stream` 和 `stream: true` 两个都要给。前者是 HTTP 层告诉代理"这是个流"，后者是 Ark API 层要求
2. `[DONE]` 直接 return，结束迭代
3. 非 JSON frame 静默跳过。Ark 在网络不稳时偶尔发一条空 data、或者包一个"keep-alive"。我们让流能走到末尾，而不是整条炸掉

### Step 3：CLI 用打字机风格

```ts
for await (const delta of client.chatStream({ model, messages })) {
  if (delta.content) {
    process.stdout.write(delta.content);
  }
}
process.stdout.write("\n");
```

就这么简单。`for await` 会在下一个 delta 到达前挂起，`process.stdout.write` 是同步的（内核 buffer），所以呈现给用户的就是"字一个一个蹦出来"。

## 跑一跑

```bash
bun run start
```

```
mini-agent 0.1.0-ch02
model: doubao-seed-1-6-250615
> 用 30 字解释 JWT
JWT 是一种无状态的令牌格式，把用户声明用 JSON 表示并签名，
服务端无需存 session 即可验证身份。
>
```

注意字是陆续出现的，不再一次蹦出。

跑测试：

```bash
bun test
```

期望：

```
 14 pass
 0 fail
```

新增 8 个测试：5 个 `parseSse` 用例（跨 chunk、注释行、CRLF、尾部无换行）+ 3 个 `chatStream` 用例（DONE 停、容错、header 校验）。

## 坑 / 边界

1. **UTF-8 跨 chunk 必须用 `decoder.decode(value, { stream: true })`**。否则一个中文字被拆到两块时会乱码。第一次写 SSE 的人十之八九踩这里
2. **有的代理层会合并 SSE 帧**。你可能收到 `"data: A\n\ndata: B\n\n"` 粘在一起的 chunk。我们的 while-loop 已经能处理
3. **别忘 `reader.releaseLock()`**。`.getReader()` 把 ReadableStream 锁住，不 release 的话下次 GC 前没法再用这个流（`finally` 保证释放）
4. **生产环境请重试**。我们代码里没做重试——挂了就挂了。真正用时你至少要对 5xx / 网络断加几次指数退避
5. **不同模型对 stream 的支持略有差异**。Doubao / DeepSeek-V3 / Kimi 都 OK；个别小模型可能 `stream: true` 但仍然一次性返回一大坨 delta。附录 B 记录已知差异

## 对照 pi-mono

- `packages/ai/src/providers/openai-completions.ts` —— pi-mono 的 OpenAI 兼容 provider，里面有和我们类似的 SSE 消费循环
- `packages/agent/src/agent-loop.ts` —— pi-mono 把 stream 接到 agent loop 时，用的是**事件**而不是 delta：loop 发 `message_start` / `message_update` / `message_end` 三种事件给 UI，UI 再决定怎么渲染

对照重点：

- **粒度差异**：pi-mono 的 stream 层要支撑 TUI 的 ANSI 增量重绘、多工具并发、thinking budget 可视化……所以把"原始 delta"再包了一层"语义事件"。我们只打字机，不需要这层
- **协议差异**：pi-mono 同时适配 Anthropic 原生（typed events）和 OpenAI 兼容（delta accumulation）两套，要归一化。我们只做后者，代码少一半

## 本章作业（可选）

1. 加上 Ctrl-C 中止：当用户按 Ctrl-C 时只中断当前流式输出（回到 `>` 提示符），而不是退出整个 CLI。提示：`AbortController` + `rl.on("SIGINT", ...)`
2. 给 `chatStream()` 加一个 `onUsage` 回调，流结束时把 token 使用量报出来（提示：Ark 流式末尾会带 `usage` 字段）

## 章末 Checkpoint

`ch02-end` —— 流式单轮 REPL。下一章开始引入 **tool use**：让模型不仅能回答文字，还能请求你帮它做事。
