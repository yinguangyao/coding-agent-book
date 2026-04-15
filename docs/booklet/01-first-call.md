# 第 1 章 — 第一次调 Ark：从 HTTP 到 SDK

## 开场问题

你要做的 coding agent，本质上是一段**不停和 LLM 说话**的程序。所以第一步很朴素：

> 怎么用代码，让一个 LLM 听懂一句话、回我一句话？

本章我们手写一个 HTTP 请求，把一句"你好"发给火山引擎 Ark，拿到回复打印出来。整章不超过 100 行代码，但你会第一次接触到 `/chat/completions` 协议——后面所有东西都建立在它上面。

## 原理

### OpenAI 兼容协议是什么

OpenAI 当初设计了 `/v1/chat/completions` 端点，后来几乎所有主流模型服务都抄了这份协议：火山 Ark、DeepSeek、Kimi、智谱、OpenRouter、vLLM、Ollama……全是兼容的。这意味着你只需要学**一种**消息格式，就能接入半个行业。

协议的核心是一个 POST 请求：

```http
POST /chat/completions
authorization: Bearer <your-key>
content-type: application/json

{
  "model": "doubao-seed-1-6-250615",
  "messages": [
    { "role": "user", "content": "你好" }
  ]
}
```

回复的核心是一个 JSON：

```json
{
  "model": "doubao-seed-1-6-250615",
  "choices": [
    {
      "message": { "role": "assistant", "content": "你好！有什么我可以帮你的吗？" },
      "finish_reason": "stop"
    }
  ],
  "usage": { "prompt_tokens": 3, "completion_tokens": 12, "total_tokens": 15 }
}
```

记住三样东西：

1. **messages 是数组**。第 1 章我们只发一条，后面会追加成长列表——那就是"多轮对话"
2. **role** 只有 `user` / `assistant` / `system` / `tool` 四种值（第 3 章会见到 tool）
3. **finish_reason** 告诉你模型为什么停下来：`stop` 正常结束、`tool_calls` 要调工具、`length` 被 max_tokens 截断

### 为什么不用 `openai` SDK？

我们**故意**选择裸 `fetch`，不 import 官方 SDK。两个理由：

- **教学目的**：你需要看清楚协议长什么样。SDK 把 HTTP 包得很干净，但反过来你就学不到"出问题时该怎么排查"
- **依赖稳定性**：Ark 的 HTTP 协议多年不动；`openai` SDK 的 JS 版本每隔几个月就 breaking change 一次

等你懂了协议，换成 SDK 只是几行代码的事。

### Ark 端点和 key

- Base URL：`https://ark.cn-beijing.volces.com/api/v3`
- 路径：`/chat/completions`（标准 OpenAI 兼容路径）
- 鉴权：`Authorization: Bearer <API_KEY>`

key 在 `~/.env` 里放着，`ARK_API_KEY=...`。

## 最小实现

我们把 provider 层分成两个文件：

- `src/provider/types.ts` ——协议形状（`LlmMessage` / `ChatRequest` / `ChatResponse`）
- `src/provider/ark-client.ts` ——真正发请求的 `ArkClient`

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

几个要点：

- `LlmMessage.content` 可以是 `null`：模型只返工具调用、不发文本时就是 null
- 我们把 `LlmClient` 提取成一个接口。**这一步非常值**：后面单元测试里我们可以塞 `FakeLlmClient`，不走网络就能测 agent 逻辑
- `tool_calls` 类型来自 `src/types.ts`（Phase 2 已经写好了）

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

完整文件见 `examples/mini-agent/src/provider/ark-client.ts`。三个设计选择：

1. **`fetch` 可注入**。`opts.fetch` 默认是全局 fetch，测试里可以给一个假的，不动网络
2. **错误专门建一个类** `ArkError`。HTTP 失败时带上 status 码，调用方可以按码分别处理（401 提示 key 错误、429 提示限流）
3. **`stream: false`** 显式传。本章先不做流式；第 2 章会新增一个 `chatStream()` 方法专门处理 SSE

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

注意这是一个**单轮** REPL——每次 `client.chat()` 调用都只发当前这一句，不带历史。也就是说模型根本不记得你上一句说了什么。这是**故意的**：本章先把"能调通"做出来，多轮上下文我们留到第 5 章搭 agent loop 时统一解决。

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
> /exit
再见。
```

再跑一下单测：

```bash
bun test
```

期望：

```
 6 pass
 0 fail
```

6 个测试里，2 个来自第 0 章的 sanity，4 个是本章新增的 ark-client 单测。

## 坑 / 边界

1. **401/403 多半是 key 问题**。检查 `.env` 是不是 `ARK_API_KEY=`（不要加引号、不要有空格）。Bun 默认会 auto-load `.env`——但如果你用 `node` 跑就要自己 `dotenv`
2. **模型下线或换代**。`doubao-seed-1-6-250615` 是写作时的稳定点号；如果你遇到 "model not found"，登 Ark 控制台看现在推荐哪个模型，改 `MINI_AGENT_MODEL` 环境变量就能换，不用动代码
3. **`content` 可能是 null**。Ark 偶尔返回空 content + 正常 finish_reason；我们代码里用了 `??` 兜底。这不是 bug，模型真的可以"什么都没说"
4. **中文显示方块或 ???**。Windows 终端默认 CP936 编码；建议用 Windows Terminal 或直接走 WSL
5. **新号额度**。Ark 新号有一点免费额度，但跑不久，记得去"资源管理"里买点量。一次 chat 大约几分钱

更多差异（比如切 DeepSeek / Kimi 时的已知行为差异）会写在附录 B。

## 对照 pi-mono

pi-mono 里对应实现在：

- `packages/ai/src/providers/openai-completions.ts` —— OpenAI 兼容协议的适配器
- `packages/ai/src/api-registry.ts` —— 多 provider 注册
- `packages/ai/src/env-api-keys.ts` —— 从环境变量/凭证存储解析 API key

对照重点：

- pi-mono 支持 10+ provider，每家一个适配文件，共同接口定义在 `packages/ai/src/types.ts`。我们只做一种，所以连 registry 都不需要——直接 `new ArkClient()`
- pi-mono 的 request/response 经过更细的归一化（thinking budget、cache control、payload hooks），我们的 `ChatRequest` 只保留最核心字段
- pi-mono 的错误处理更厚（重试、限流、超时策略）；我们现在什么都没做，挂了就让调用方看到 `ArkError`。这是故意的——先让你看懂原生错误，再学怎么处理

## 本章作业（可选）

1. 给 `ArkClient` 加一个 `timeout: number` 选项，让超过 N 秒的请求自动 abort（提示：`AbortController`）
2. 给 CLI 加一个 `--model=xxx` 启动参数，覆盖默认模型（不用动 ArkClient）

参考答案打算放在 `ch01-exercise-solved` tag（未强制）。

## 章末 Checkpoint

`ch01-end` —— 一个单轮 REPL，能调通 Ark。多轮对话、流式、工具统统还没有，下一章先把流式做了。
