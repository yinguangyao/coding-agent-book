# 第 2 章 — 流式输出：SSE 与 async iterator

## 开场问题

第 1 章你跑的那版 mini-agent 有一个很明显的问题：**回复是一次性蹦出来的**。模型憋了两三秒，然后整段回答突然出现在屏幕上。

真正的 AI CLI 不是这样——它应该边生成边打印。这叫**流式输出**，技术上要解决两件事：

1. 怎么让 Ark 把回答**一点一点**推给我，而不是憋完再发一坨
2. 在我的代码里，怎么**优雅地**消费"一个随时间到达的数据流"

本章引入 **SSE（Server-Sent Events）** 和 **async iterator** 两个关键词，做完之后你的 CLI 会有打字机效果。

## 原理

### 普通 HTTP 和流式 HTTP 的区别

先把"非流式"这件事讲清楚。普通的 HTTP 一次请求/响应是这样：

```
client → POST /foo
         ...等服务端全部算完...
client ← 200 OK, body = "完整的一坨 JSON"
```

**body 只有一份，只在一个时刻到达**。`await res.json()` 就是等 body 完整到达后一次性解析。第 1 章就是这种。

流式 HTTP 的关键变化是：**服务端不一次性关闭 body，而是分多次把数据"推"过来**。客户端不等 body 结束就能开始读：

```
client → POST /foo
client ← 200 OK, body 开始到达
client ←   第 1 片 chunk
client ←   第 2 片 chunk
client ←   第 3 片 chunk
         ...（几秒内慢慢推）...
client ←   最后一片 chunk
client ← body 结束
```

HTTP 协议本身支持这种"chunked transfer"——响应头会带 `Transfer-Encoding: chunked`，浏览器和 fetch 自动处理。

**SSE 是在 chunked 基础上加了一层"帧格式约定"**：每个 chunk 不是随便的 bytes，而是按行切分、`data: ...` 打头。仅此而已——它不是另一个协议，就是 HTTP body 里**约定了格式的流式文本**。

你可能知道 WebSocket——SSE 和 WebSocket 的区别：WebSocket 是**双向**的全新协议（需要 `Upgrade`）；SSE 是**单向**（server → client）的普通 HTTP，简单得多，LLM 场景完全够用。

### SSE 的帧格式

协议规则（简化版，对我们够用）：

- 按行传输，UTF-8
- 每行形如 `data: <payload>`
- **空行表示一个 event 边界**（所以 `data:` 之间用 `\n\n` 分隔）
- 以 `:` 开头的行是注释/心跳，**直接忽略**
- OpenAI 约定流尾发一行特殊标记：`data: [DONE]`

一次 Ark 流式回复看起来是这样（注意每两个 data 之间的**空行**）：

```
data: {"choices":[{"delta":{"role":"assistant"},"finish_reason":null}]}

data: {"choices":[{"delta":{"content":"你"},"finish_reason":null}]}

data: {"choices":[{"delta":{"content":"好"},"finish_reason":null}]}

data: {"choices":[{"delta":{"content":"！"},"finish_reason":null}]}

data: {"choices":[{"delta":{},"finish_reason":"stop"}]}

data: [DONE]
```

### delta —— 最重要的新字段

对比第 1 章**非流式**的响应：

```json
{ "choices": [ { "message": { "role": "assistant", "content": "你好！" }, "finish_reason": "stop" } ] }
```

- 非流式：`choices[0].message.content` 是**整段完整回复**
- 流式：每一帧 `choices[0].delta.content` 是**这一帧新增的那部分**

**delta 就是"增量"**——第 2 帧 content 是 `"你"`，第 3 帧 content 是 `"好"`，不是 `"你好"`。把它们**拼接**起来才能得到最终回答。

为什么不用 `message` 用 `delta`？因为流式要节省带宽——服务端只推本次新增，客户端累积。

第一帧的 delta 常常只带 `role: "assistant"`（告诉你"下面开始是 assistant 说话"）；中间帧带 `content`；**最后一帧带 `finish_reason`**，这时 delta 本身可能是空的 `{}`。

工具调用的 `tool_calls` 也是增量，拼起来更复杂（参数 JSON 被字符级切片），我们到第 3 章再处理。

### 现在回头看 `finish_reason`

第 1 章讲过 `finish_reason` 的值：`"stop"` / `"length"` / `"tool_calls"` / `"content_filter"`。流式里它**只在最后一帧出现**——中间所有帧都是 `null`。判"流结束了没"就看这个（或者更简单：看有没有 `data: [DONE]` 行）。

### async iterator —— 消费流的语言

问题：代码里怎么表达"一个会持续到来的数据流"？

JavaScript 给了你 `for await (const x of stream) { ... }` 这种语法糖，它能：

- 在流有值时拿到一个值
- 没值时**挂起**（await），等下一个
- 流结束时循环自然退出

产生这种"可以 for await"的对象有好几种方式，最直观的是 **async generator**——带 `async` 和 `*` 两个标记的函数：

```ts
async function* counter(): AsyncIterable<number> {
  yield 1;
  await new Promise(r => setTimeout(r, 100));
  yield 2;
  await new Promise(r => setTimeout(r, 100));
  yield 3;
}

for await (const n of counter()) console.log(n);
// 打印 1，停 100ms，打印 2，停 100ms，打印 3
```

- **`async`**：函数体里可以 `await`
- **`function*`**：函数是 generator（可以 `yield`）
- 合起来 **`async function*`** = async generator = 每次 yield 一个值，yield 之间可以 await

消费端的 `for await` 自动：

1. 拿下一个 yield 出来的值
2. 如果下一个 yield 需要 await 等异步，消费端也挂起
3. 函数 return（或者自然走完）时循环退出

**心智类比**：
- 普通 function → 返回一个值
- generator function（`function*`） → 返回一个同步 iterator（可以 `for...of`）
- async function → 返回一个 Promise
- async generator function（`async function*`） → 返回一个 async iterator（可以 `for await...of`）

本章我们要写一个 async generator `parseSse(stream)`——它输入 fetch 的 ReadableStream，输出一帧一帧的 SSE。还要写一个 async generator `chatStream(req)`——它里面 `for await` 消费 `parseSse`，再 yield 解包后的 delta。**两层 generator 串联**，消费链清晰。

### 三层转换的全景图

```
fetch 响应.body   →   ReadableStream<Uint8Array>     ← 原始字节流（bytes）
                       │ 按行切分、去掉 "data: " 前缀
                       ▼
                       SseFrame { data: string }      ← 一帧文本
                       │ JSON.parse，取 choices[0].delta
                       ▼
                       ChatStreamDelta { content?, tool_calls? }  ← 业务语义
```

**每一层都是一个 async generator，单独可测**——第 2 章的重点其实是"把流拆成小函数"。

## 最小实现

三个文件改动：

- 新增 `src/provider/stream.ts` —— SSE 解析 + delta 类型
- 修 `src/provider/ark-client.ts` —— 新增 `chatStream()`
- 修 `src/cli.ts` —— REPL 改用流式

### Step 1：SSE 解析器（`provider/stream.ts`）

完整代码先贴出来，下面**逐段**讲：

```ts
export async function* parseSse(stream: ReadableStream<Uint8Array>): AsyncIterable<SseFrame> {
  const reader = stream.getReader();                       // (1)
  const decoder = new TextDecoder();                       // (2)
  let buffer = "";                                         // (3)

  try {
    while (true) {                                         // (4)
      const { done, value } = await reader.read();         // (5)
      if (done) break;
      buffer += decoder.decode(value, { stream: true });   // (6)

      let nl: number;
      while ((nl = buffer.indexOf("\n")) !== -1) {         // (7)
        const line = buffer.slice(0, nl).replace(/\r$/, "");
        buffer = buffer.slice(nl + 1);
        if (!line) continue;                               // (8)
        if (line.startsWith(":")) continue;                // (9)
        if (line.startsWith("data:")) {
          yield { data: line.slice(5).trim() };            // (10)
        }
      }
    }
    const tail = buffer.replace(/\r$/, "");                // (11)
    if (tail.startsWith("data:")) yield { data: tail.slice(5).trim() };
  } finally {
    reader.releaseLock();                                  // (12)
  }
}
```

**逐行解读**（按上面的 (n) 编号）：

1. **`stream.getReader()`**——fetch 的 `res.body` 类型是 `ReadableStream<Uint8Array>`（Web 标准 API）。`.getReader()` 把这个 stream **锁定**到一个 reader 上，然后通过 `reader.read()` 一次次拿下一个 chunk。"锁定"的意思是同一时间这个 stream 只能被一个 reader 占用；所以第 (12) 步必须 release。

2. **`new TextDecoder()`**——默认 UTF-8。作用是把 `Uint8Array`（原始字节）翻成 string。不用它直接 `String.fromCharCode(...)` 或拼接会在中文字符被切到两个 chunk 时乱码。

3. **`buffer = ""`**——下面跨 chunk 拼接用。因为 reader 一次给你的 chunk **不保证正好按 `\n` 边界切**——可能给你 `data: {"content":"你好"`（中间被切），剩下半句要等下个 chunk。

4. **`while (true)`**——循环读 chunk，直到 `done` 为止。

5. **`await reader.read()`**——拿下一片。返回 `{ done: boolean, value?: Uint8Array }`：
   - `done=true`：流结束，没有新数据。退出循环。
   - `done=false`：`value` 是这一片字节。

6. **`decoder.decode(value, { stream: true })`**——把字节翻成 string 追加到 buffer。
   - **`{ stream: true }` 是关键**：告诉 TextDecoder"这不是完整文档，**不完整的多字节 UTF-8 暂留，下次再解**"。
   - 反面教材：不加 `{ stream: true }` 的话，一个中文字（3 字节 UTF-8）被切到两个 chunk 时会解出一个 `�` 乱码字符，再也拼不回来。
   - 第一次写 SSE 的人十之八九踩这里。

7. **`while ((nl = buffer.indexOf("\n")) !== -1)`**——内层循环：只要 buffer 里还有完整的一行（有换行符），就切出来处理。
   - `buffer.slice(0, nl)` 是这一行内容（不含 `\n`）
   - `.replace(/\r$/, "")` 去掉行尾可能的 `\r`（Windows CRLF 兼容）
   - `buffer = buffer.slice(nl + 1)` 把这行连同 `\n` 从 buffer 里切掉

8. **`if (!line) continue`**——空行是 event 边界。**本章的 `parseSse` 粒度到"行"为止**（每行 data 单独 yield），所以空行直接跳过就行。如果你想做"多 data 行合并成一个 event"的严格 SSE，就要在空行时 flush，我们简化版不做。

9. **`if (line.startsWith(":")) continue`**——注释/心跳。Ark 偶尔发 `: keep-alive`，略过。

10. **`yield { data: line.slice(5).trim() }`**——正经的 data 行。`line.slice(5)` 去掉 `"data:"` 这 5 个字符，`.trim()` 去掉前导空格（`data: {...}` 的那个空格）。

11. **`const tail = ...`**——循环出来了（`done=true`），buffer 里可能还有**不以 `\n` 结尾的最后一行**。服务端某些实现流尾没补 `\n`，兜底一下。

12. **`reader.releaseLock()`**——把 stream 的锁释放。不 release 的话下次 GC 前这个 stream 没法再用（虽然我们用完就丢，但加这行是良好习惯）。放在 `finally` 里保证即使上面抛异常也会执行。

### Step 2：`chatStream()`（`provider/ark-client.ts`）

```ts
async *chatStream(req: ChatRequest): AsyncIterable<ChatStreamDelta> {
  const res = await this.fetchImpl(`${this.base_url}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${this.api_key}`,
      accept: "text/event-stream",                    // (A)
    },
    body: JSON.stringify({ ...req, stream: true }),   // (B)
  });

  if (!res.ok) throw new ArkError(`Ark ${res.status}: ${await res.text()}`, res.status);
  if (!res.body) throw new ArkError("Ark streaming response has no body", 0);

  for await (const frame of parseSse(res.body)) {      // (C)
    if (frame.data === "[DONE]") return;               // (D)
    let chunk: ChatStreamChunk;
    try {
      chunk = JSON.parse(frame.data) as ChatStreamChunk; // (E)
    } catch {
      continue;                                        // (F)
    }
    const delta = chunk.choices?.[0]?.delta;           // (G)
    if (delta) yield delta;
  }
}
```

逐段：

- **(A) `accept: text/event-stream`**：告诉中间层（代理、CDN）"我要一个 SSE 流"。有的代理如果不看这个 header 可能把响应 buffer 成一坨再给你，破坏流式。
- **(B) `stream: true`**：Ark API 层的 flag，开启流式。这个是 body 里的参数，不是 header。两处都要设。
- **(C) `for await (const frame of parseSse(res.body))`**——这就是消费 Step 1 的 async generator。每从服务端到一帧，这里就拿到一个 `{ data: "..." }`。
- **(D) `[DONE]`**——OpenAI 约定的流结束标记。拿到就 `return`，generator 结束，外层 `for await` 自然退出。
- **(E) `JSON.parse(frame.data)`**——把 data 里的 JSON 文本解析成对象。形状是 `{ choices: [{ delta: {...}, finish_reason: null }] }`。
- **(F) `catch { continue }`**——解析失败直接跳过这帧，**不让整条流挂掉**。Ark 在网络不稳时偶尔发一条空 data 或非 JSON 心跳。保护性编程。
- **(G) `chunk.choices?.[0]?.delta`**——跟第 1 章一样，永远取 `choices[0]`，而且取出里面的 `delta`（不是 `message`！流式是 `delta`）。有 delta 就 yield 给上层。

### Step 3：CLI 用打字机风格

```ts
for await (const delta of client.chatStream({ model, messages })) {
  if (delta.content) {
    process.stdout.write(delta.content);
  }
}
process.stdout.write("\n");
```

几点细节：

- **`for await`**：消费两层 generator 链的最外层。值按时间到达，每到一帧这里循环体执行一次。
- **`if (delta.content)`**：有的帧只带 role 或 finish_reason，content 是 undefined，不打印。
- **`process.stdout.write`（不是 `console.log`）**：前者**不自动加 `\n`**，后者会在每次打印后换行。流式要逐字拼接，必须用前者。最后循环结束时手动补一个 `\n`，光标换行。
- **为啥这样就有打字机效果**：`for await` 会在下一个 delta 到达前挂起（因为生成器在 `reader.read()` 那里 await 着），所以每到一个字就立刻写出一个字。内核 stdout 没有 buffer（或只有行缓冲），立即显示。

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

新增 8 个测试覆盖：

- **`parseSse`**（5 个）：
  - 单行单 data 正常 yield
  - 跨 chunk 切分（一个 data 被拆到两个 Uint8Array）
  - 注释行（`: heartbeat`）被正确忽略
  - CRLF 换行（`\r\n`）和 LF 都支持
  - 尾部无换行的 data 被 flush
- **`chatStream`**（3 个）：
  - 遇到 `[DONE]` 正确终止
  - 非 JSON 帧被跳过不炸
  - 请求 header 和 body 设置正确（`stream: true` / `accept` / `authorization`）

所有测试都通过一个**假 stream**（用 `ReadableStream` 构造函数手工 push 字节）驱动，不走真实网络。这是 generator 拆分层次的好处——**每一层都独立可测**。

## 坑 / 边界

1. **UTF-8 跨 chunk 必须用 `decoder.decode(value, { stream: true })`**。否则一个中文字被拆到两块时会乱码。Step 1 第 (6) 点讲过，再强调一次——这是流式 LLM 最常见 bug。
2. **有的代理层会合并 SSE 帧**。你可能收到 `"data: A\n\ndata: B\n\n"` 粘在一起的 chunk。我们的 while-loop 已经能处理——它是按 `\n` 一行一行拆的，不管来几行在一起。
3. **别忘 `reader.releaseLock()`**。`.getReader()` 把 ReadableStream 锁住，不 release 的话这个 stream 就废了。`finally` 保证释放。
4. **生产环境请重试**。我们代码里没做重试——挂了就挂了。真正用时你至少要对 5xx / 网络断加几次指数退避。
5. **不同模型对 stream 的支持略有差异**。Doubao / DeepSeek-V3 / Kimi 都 OK；个别小模型可能 `stream: true` 但仍然一次性返回一大坨 delta。附录 B 记录已知差异。
6. **第一帧可能只有 `role`**。你看到 `delta = { role: "assistant" }` 但 `content` 是 undefined——这是正常的开头帧，跳过即可（我们代码里 `if (delta.content)` 顺带过滤了）。

## 对照 pi-mono

- `packages/ai/src/providers/openai-completions.ts` —— pi-mono 的 OpenAI 兼容 provider，里面有和我们类似的 SSE 消费循环。
- `packages/ai/src/sse.ts` —— pi-mono 的 SSE 解析独立模块，比我们多处理了断线重连和 `reasoning` 字段分流。
- `packages/agent/src/agent-loop.ts` —— pi-mono 把 stream 接到 agent loop 时，用的是**事件**而不是 delta：loop 发 `message_start` / `message_update` / `message_end` 三种事件给 UI，UI 再决定怎么渲染。

对照重点：

- **粒度差异**：pi-mono 的 stream 层要支撑 TUI 的 ANSI 增量重绘、多工具并发、thinking budget 可视化……所以把"原始 delta"再包了一层"语义事件"。我们只打字机，不需要这层。
- **协议差异**：pi-mono 同时适配 Anthropic 原生（typed events）和 OpenAI 兼容（delta accumulation）两套，要归一化。我们只做后者，代码少一半。

## 本章作业（可选）

1. 加上 Ctrl-C 中止：当用户按 Ctrl-C 时只中断当前流式输出（回到 `>` 提示符），而不是退出整个 CLI。提示：`AbortController` + `fetch` 的 `signal`，加上 `rl.on("SIGINT", ...)`。
2. 给 `chatStream()` 加一个 `onUsage` 回调，流结束时把 token 使用量报出来（提示：Ark 流式末尾会带 `usage` 字段，通常在最后一帧或倒数第二帧）。
3. **挑战题**：把 `parseSse` 改成**严格 SSE 语义**——多行 `data:` 在同一 event 里应该合并成一个（以 `\n` 拼接），空行才触发 yield。Ark 当前不这么用，但标准 SSE 是。

## 章末 Checkpoint

`ch02-end` —— 流式单轮 REPL。你现在理解了：

- HTTP 流式（chunked）和 SSE 的关系
- delta 字段是增量，需要客户端拼接
- async generator 的语法（`async function*` / `yield` / `for await`）
- 两层 generator 串联的分层设计（bytes → frame → delta）
- 为什么每层都要单独可测

下一章开始引入 **tool use**：让模型不仅能回答文字，还能请求你帮它做事。你会看到 tool_calls 字段在流式里是怎么被切成字符片段、再拼回去的——第 2 章学的"增量拼接"心智会再用一次。
