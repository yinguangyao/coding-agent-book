# 第 1 章 — 第一次调 Ark：从 HTTP 到 SDK

## 开场问题

你要做的 coding agent，本质上是一段**不停和 LLM 说话**的程序。所以第一步很朴素：

> 怎么用代码，让一个 LLM 听懂一句话、回我一句话？

本章我们手写一个 HTTP 请求，把一句"你好"发给火山引擎 Ark，拿到回复打印出来。整章不超过 100 行代码，但你会第一次接触到 `/chat/completions` 协议——后面所有东西都建立在它上面。

## 原理

### 先理清"LLM API"到底在做什么

忘掉 agent、tool use、流式这些词。**最底层的一次 LLM 调用**是这么回事：

1. 你把一段对话历史（一串 message）用 JSON 发给一个 HTTP 端点
2. 服务端把这串 message 喂给大模型
3. 模型生成一段"接下来该说的话"，作为新的 assistant message
4. 服务端把新 message 用 JSON 返回给你

LLM 自己**不存历史**——你上一次请求和这一次请求在服务端是两件独立的事。**对话的连续性完全靠你客户端自己把历史拼进 messages 数组一并发回去**。这一点理解了，后面的 agent loop、session 持久化、context 压缩都是它的自然延伸。

### OpenAI 兼容协议 = 行业共同语言

OpenAI 当年设计了 `/v1/chat/completions` 端点，后来几乎所有主流模型服务都抄了这份协议：火山 Ark、DeepSeek、Kimi、智谱、OpenRouter、vLLM、Ollama……全是兼容的。这意味着你只需要学**一种**消息格式，就能接入半个行业。

### 一次请求长什么样

```http
POST /chat/completions
authorization: Bearer <your-key>
content-type: application/json

{
  "model": "doubao-seed-1-6-250615",
  "messages": [
    { "role": "system",    "content": "你是一个简洁的助手，回答不超过两句话。" },
    { "role": "user",      "content": "什么是 async iterator？" },
    { "role": "assistant", "content": "它是一个可以按需异步产出值的对象。" },
    { "role": "user",      "content": "再给个例子？" }
  ]
}
```

一条一条拆开看：

- **`model`**：告诉服务端你要跑哪个模型。`doubao-seed-1-6-250615` 是 Ark 上豆包 Seed 1.6 的一个稳定点号——"点号"指的是**带日期的模型版本**，保证多调几次行为不变。
- **`messages`**：一个数组，按**时间顺序**排的对话。新的放后面。每条有两个必填字段：

  - **`role`**：这条话是谁说的。只有这 4 种值（记住它们）：
    - `system`：**系统指令**——给模型定角色、定风格、定硬约束。通常放在数组第一条。用户看不到。本章示例里的"你是一个简洁的助手"就是 system。
    - `user`：**用户说的话**。你的输入进这里。
    - `assistant`：**模型上一轮说的话**。下一次请求时，你要把模型上轮的回复**原样**塞回 messages，不然模型不知道自己说过什么。
    - `tool`：**工具调用的结果**。第 3 章才会用到，现在先知道有这个角色即可。
  - **`content`**：这条 message 的文字内容，字符串。（注：后面遇到 tool use 时，assistant 的 content 可以是 `null`，因为模型可能只返工具调用不说话——第 3 章再谈。）

**关键心智**：`messages` 数组就是**全部可见历史**。模型每次看到的"对话"就是这个数组。你把哪条塞进去、哪条不塞，它就能/不能看到。这给了你非常多自由度——压缩、fork、注入摘要全靠这个。

### system prompt 是什么

`system` 角色的 message 就是所谓的 **system prompt**（系统提示词）。它的作用是：

- **定身份**：`"你是一个专注于 TypeScript 的 coding agent。"`
- **定规则**：`"回答用中文；不要输出 markdown 表格。"`
- **注入上下文**：`"当前工作目录是 /Users/x/proj；仓库里主要用 Bun。"`——到第 9 章我们会把 cwd、时间、skill 列表自动塞进 system。

它在协议上跟 `user` / `assistant` 没有本质不同——都是一条 message——只是模型训练时对 `system` role 的指令**更重视、更持久**。一次请求通常只有一条 system，放在 messages[0]；多条也允许，但会稀释权重。

本章我们先只发一条 user，**system 暂时不加**，把协议跑通。第 5 章搭 agent loop 时会加上。

### 一次响应长什么样

Ark 返回的 JSON 核心是这样：

```json
{
  "id": "chatcmpl-abc123",
  "model": "doubao-seed-1-6-250615",
  "choices": [
    {
      "index": 0,
      "message": {
        "role": "assistant",
        "content": "你好！有什么我可以帮你的吗？"
      },
      "finish_reason": "stop"
    }
  ],
  "usage": {
    "prompt_tokens": 3,
    "completion_tokens": 12,
    "total_tokens": 15
  }
}
```

逐字段解读：

- **`choices`**：一个数组。为什么是数组？因为 OpenAI 原始协议支持一次请求让模型生成**多个候选回答**（参数 `n=3` 就会给 3 条）。**99% 的场景 `n=1`**，所以几乎所有代码都直接取 `choices[0]`——本章也是。这个设计你只要记住"**永远取 `[0]`**"就够了。
- **`choices[0].message`**：模型这次生成的 assistant message，结构跟你请求里发的那种 message 一模一样。**这条就是你下一轮要追加回 `messages` 数组的东西**。
- **`choices[0].finish_reason`**：模型为什么停下来。有几个常见值：
  - `"stop"`：**正常结束**（模型自己觉得说完了）。本章只会见到这个。
  - `"length"`：**被 `max_tokens` 截断**。输出太长被掐。
  - `"tool_calls"`：**模型想调工具**。第 3 章才会遇到——看到这个值说明你应该看 `message.tool_calls` 字段、去执行对应的工具、把结果塞回去继续对话。
  - `"content_filter"`：**被安全审核拦下**。少见。
- **`usage`**：token 消耗。`prompt_tokens` 是你发过去的消耗（包括所有历史），`completion_tokens` 是模型输出的消耗。accounting 和后面的 compaction 都靠它。

### 为什么不用 `openai` SDK？

我们**故意**选择裸 `fetch`，不 import 官方 SDK。两个理由：

- **教学目的**：你需要看清楚协议长什么样。SDK 把 HTTP 包得很干净，但反过来你就学不到"出问题时该怎么排查"——模型 400 了、SSE 中途断了、tool_calls 字段不符合预期，SDK 帮你挡住就只能去翻它源码。
- **依赖稳定性**：Ark 的 HTTP 协议多年不动；`openai` SDK 的 JS 版本每隔几个月就 breaking change 一次。

等你懂了协议，换成 SDK 只是几行代码的事。

### Ark 端点和 key

- Base URL：`https://ark.cn-beijing.volces.com/api/v3`
- 路径：`/chat/completions`（标准 OpenAI 兼容路径）
- 鉴权：`Authorization: Bearer <API_KEY>`——HTTP 行业惯例：把 token 放到 Authorization 头里，`Bearer` 是一种 token 类型关键字

key 在 `.env` 里放着，`ARK_API_KEY=...`。Bun 启动时会自动把 `.env` 注入到 `process.env`，所以代码里直接 `process.env.ARK_API_KEY` 就能拿到。

## 最小实现

我们把 provider 层分成两个文件：

- `src/provider/types.ts` —— 协议形状（`LlmMessage` / `ChatRequest` / `ChatResponse`）
- `src/provider/ark-client.ts` —— 真正发请求的 `ArkClient`

然后把入口 `src/cli.ts` 改成一个 **单轮 REPL**：读一行输入，发一条 user 消息，打印一条 assistant 回复。

### Step 1：定义协议类型

```ts
// src/provider/types.ts
import type { ToolCall } from "../types";

export type LlmRole = "user" | "assistant" | "tool" | "system";

export interface LlmMessage {
  role: LlmRole;
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface LlmToolSpec {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface ChatRequest {
  model: string;
  messages: LlmMessage[];
  tools?: LlmToolSpec[];
  temperature?: number;
  max_tokens?: number;
}

export interface ChatResponse {
  model: string;
  content: string | null;
  tool_calls?: ToolCall[];
  finish_reason: "stop" | "tool_calls" | "length" | "content_filter" | string;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

export interface LlmClient {
  chat(req: ChatRequest): Promise<ChatResponse>;
}
```

逐字段看为什么这么定义：

- **`LlmRole`** 定成字面量联合（`"user" | "assistant" | "tool" | "system"`）而不是 `string`，是让 TypeScript 在你写错（比如 `"User"` 大写）时就报错，编译期挡住。
- **`LlmMessage.content: string | null`**：上面讲过——模型可以只返 tool_calls 不说话，这时 content 就是 null。类型允许 null，代码里必须 `??` 兜底。
- **`tool_calls` / `tool_call_id` / `name`** 三个字段都标 `?`（可选）。本章完全不会碰它们，是给第 3 章预留的。预先把字段加进类型好处是：第 3 章新增代码时不用修 `LlmMessage` 定义（开放封闭原则，手动）。
- **`LlmToolSpec`**：声明一个工具长什么样，由调用方传给服务端。本章也不用——第 3 章会用到。
- **`ChatRequest` / `ChatResponse`** 是我们自己定义的"内部形状"。**不等于** Ark 服务端返回的裸 JSON——Ark 的裸 JSON 是 `choices[0].message.content` 这种嵌套，我们把它**拍平**成 `response.content`。用户代码不需要知道 "choices 数组" 这种 OpenAI 兼容细节。
- **`LlmClient` 接口**：只要求有一个 `chat(req)` 方法。这样**测试时可以塞一个 `FakeLlmClient`，不走网络**——Phase 2 已经准备好了这个假客户端。整本小册里 agent loop、hook、compaction 的单测都靠它。

### Step 2：ArkClient

```ts
// src/provider/ark-client.ts
export class ArkClient implements LlmClient {
  constructor(opts: ArkClientOptions) {
    this.base_url = opts.base_url ?? "https://ark.cn-beijing.volces.com/api/v3";
    this.api_key = opts.api_key;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;  // 测试时注入
  }

  async chat(req: ChatRequest): Promise<ChatResponse> {
    const res = await this.fetchImpl(`${this.base_url}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.api_key}`,
      },
      body: JSON.stringify({ ...req, stream: false }),
    });

    if (!res.ok) throw new ArkError(`Ark ${res.status}: ${await res.text()}`, res.status);

    const json = await res.json() as ArkChatRaw;
    const choice = json.choices?.[0];
    if (!choice) throw new ArkError("Ark response missing choices", 0);

    return {
      model: json.model,
      content: choice.message.content ?? null,
      tool_calls: choice.message.tool_calls,
      finish_reason: choice.finish_reason,
      usage: json.usage,
    };
  }
}
```

逐段讲：

1. **`this.fetchImpl = opts.fetch ?? globalThis.fetch`**——把 fetch 做成**可注入**。默认用全局 `fetch`（Bun 内置），测试里可以给一个假的（接受 Request、返回伪造的 Response），**单测一行网络都不走**。这种"把外部依赖留个注入口"的模式在本书里会反复出现（沙箱后端、hook 加载、时钟……全一个套路）。
2. **`JSON.stringify({ ...req, stream: false })`**——把我们的 `ChatRequest` 对象按 JSON 序列化后作为 body。额外加 `stream: false` 是**显式关闭**流式。本章只做非流式；第 2 章会新增 `chatStream()` 方法再打开它。
3. **`if (!res.ok)`**——`fetch` 返回的 `Response.ok` 表示 status 在 200-299 之间。401 / 500 都是 `!res.ok` 为 true。我们**把错误体文本也读出来**放进 ArkError——debug 时非常有用（Ark 报 "invalid api key" 会在 response body 里写清楚）。
4. **`const choice = json.choices?.[0]`**——上面讲过 choices 是数组，永远取 `[0]`。用**可选链 `?.`** 防 `choices` 根本没返（极少见但有）。
5. **`return { ... }`**——把 Ark 的嵌套结构**拍平**成我们的 `ChatResponse`。调用方看到的是 `response.content`，而不是 `response.choices[0].message.content`。
6. **`ArkError`**：专门定义一个错误类（包括 status 码）。调用方可以 `instanceof ArkError` 分开处理 provider 错误和其他错误（第 13 章我们会这么做）。

### Step 3：改造 CLI

`src/cli.ts` 现在长这样：

```ts
const client = new ArkClient({ api_key: process.env.ARK_API_KEY! });
const rl = createInterface({ input: process.stdin, output: process.stdout });

const ask = (): void => {
  rl.question("> ", async (line) => {
    const text = line.trim();
    if (text === "/exit") { rl.close(); return; }
    const res = await client.chat({
      model,
      messages: [{ role: "user", content: text }],
    });
    console.log(res.content ?? "(空回复)");
    ask();
  });
};

ask();
```

几点要说清：

- **`createInterface`** 是 Node/Bun 的 `readline` 模块——给终端做**一行行**的输入。`rl.question(prompt, cb)` 的意思是"打印 prompt，等用户输入一行，回调拿到这一行"。
- **`ask` 递归**：回调末尾再 `ask()` 一次，这样拿到一行后立刻准备下一行。不写的话 CLI 会在一次输入后"卡住"。
- **只发当前这一句**：`messages: [{ role: "user", content: text }]`——**没有历史**！每次请求都是一个崭新的对话。这是本章故意的限制。所以如果你先问"我叫小明"再问"我叫什么"，模型会说"我不知道"——它是真不知道，上一轮没传给它。
- **多轮对话**怎么加？把 `messages` 累积起来，每次请求前追加新 user，请求后追加模型返的 assistant。不过这里还有**工具调用**、**压缩**、**hook** 一堆问题要处理，留到第 5 章 agent loop 一起做。

## 跑一跑

先确认 key 在位置：

```bash
cd examples/mini-agent
cp .env.example .env      # 如果还没 cp
# 编辑 .env，填入 ARK_API_KEY
```

启动：

```bash
bun run start
```

预期：

```
mini-agent 0.1.0-ch01
model: doubao-seed-1-6-250615
输入 /exit 或按 Ctrl-D 退出。
> 你好
你好！有什么可以帮你的吗？
> 用一句话解释什么是 async iterator
async iterator 是一个可以按需异步产出一系列值的对象，消费端通过 `for await` 拉取下一项。
> 我刚才问了你什么？
我不知道你之前问了什么——我没有上一轮的记忆。
> /exit
再见。
```

**注意最后一问**：模型真的不记得——因为我们没把历史传回去。看到这个现象就说明你理解了本章的协议心智。

再跑一下单测：

```bash
bun test
```

期望：

```
 6 pass
 0 fail
```

6 个测试里，2 个来自第 0 章的 sanity，4 个是本章新增的 ark-client 单测：**成功 parse choices / 失败抛 ArkError / 注入 fake fetch 能工作 / content 为 null 时用 ?? 兜底**。每个测试都用 fake fetch，不走真实网络——这就是 Step 2 那里 `fetchImpl = opts.fetch ?? globalThis.fetch` 的价值。

## 坑 / 边界

1. **401/403 多半是 key 问题**。检查 `.env` 是不是 `ARK_API_KEY=`（不要加引号、不要有空格）。Bun 默认会 auto-load `.env`——但如果你用 `node` 跑就要自己 `dotenv`。
2. **模型下线或换代**。`doubao-seed-1-6-250615` 是写作时的稳定点号；如果你遇到 "model not found"，登 Ark 控制台看现在推荐哪个模型，改 `MINI_AGENT_MODEL` 环境变量就能换，不用动代码。
3. **`content` 可能是 null**。Ark 偶尔返回空 content + 正常 finish_reason（尤其模型在"思考"时间超长后）；我们代码里用了 `??` 兜底。这不是 bug，模型真的可以"什么都没说"。
4. **中文显示方块或 ???**。Windows 终端默认 CP936 编码；建议用 Windows Terminal 或直接走 WSL。
5. **新号额度**。Ark 新号有一点免费额度，但跑不久，记得去"资源管理"里买点量。一次 chat 大约几分钱。
6. **`finish_reason` 不是 `"stop"` 就要警觉**。本章不处理，但生产上 `"length"` 要考虑续写或提示用户"被截断"，`"content_filter"` 要展示成"模型拒绝回答"而不是空白——不处理会让用户以为 CLI 挂了。

更多差异（比如切 DeepSeek / Kimi 时的已知行为差异）会写在附录 B。

## 对照 pi-mono

pi-mono 里对应实现在：

- `packages/ai/src/providers/openai-completions.ts` —— OpenAI 兼容协议的适配器
- `packages/ai/src/api-registry.ts` —— 多 provider 注册
- `packages/ai/src/env-api-keys.ts` —— 从环境变量/凭证存储解析 API key

对照重点：

- pi-mono 支持 10+ provider，每家一个适配文件，共同接口定义在 `packages/ai/src/types.ts`。我们只做一种，所以连 registry 都不需要——直接 `new ArkClient()`。
- pi-mono 的 request/response 经过更细的归一化（thinking budget、cache control、payload hooks），我们的 `ChatRequest` 只保留最核心字段。
- pi-mono 的错误处理更厚（重试、限流、超时策略）；我们现在什么都没做，挂了就让调用方看到 `ArkError`。这是故意的——先让你看懂原生错误，再学怎么处理。

## 本章作业（可选）

1. 给 `ArkClient` 加一个 `timeout: number` 选项，让超过 N 秒的请求自动 abort（提示：`AbortController` + `fetch` 的 `signal` 选项）。
2. 给 CLI 加一个 `--model=xxx` 启动参数，覆盖默认模型（不用动 ArkClient）。
3. **挑战题**：把 CLI 改成**真的多轮对话**——每轮追加 user、追加 assistant 回复到同一个 `messages` 数组。试试前面那个"我叫小明→我叫什么"的例子，看模型这次能不能答上。注意这个实现会在第 5 章被 agent loop 完全取代，所以写得简陋无所谓。

## 章末 Checkpoint

`ch01-end` —— 一个单轮 REPL，能调通 Ark。你现在理解了：

- messages 数组 = 全部对话历史，由客户端自己维护
- role 的 4 种值各自含义
- choices[0] 的取法和 finish_reason 的用处
- system prompt 是什么（虽然本章还没用）
- tool_calls 字段存在但要等到第 3 章才动

下一章先把**流式输出**做了——同一个协议加一个 `stream: true` 就能让回复逐字蹦出来，但消费端要学新的概念 async iterator。
