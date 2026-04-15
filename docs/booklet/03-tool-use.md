# 第 3 章 — Tool Use：让模型学会"请你帮我做件事"

## 开场问题

到现在为止，你的 mini-agent 只会**说话**：你问一句，它回一句，字是一个个蹦出来的——但它**什么都做不了**。你问它"读一下 README.md"，它只能编造，因为它没有读文件的能力。

真正有用的 coding agent 必须会**动手**：读文件、改代码、跑命令、调 API。要做到这一步，模型和你的程序之间需要一种新的约定——

> 当模型判断"我需要调一个函数才能回答"时，它怎么告诉我？我在代码里真跑完那个函数之后，结果要怎么塞回对话、让模型接着说？

这个约定就是 **tool use**（在 OpenAI 文档里也叫 function calling，是同一件事）。它不是一个新端点、不是一个新协议，而是**在原来那个 `/chat/completions` 协议上多加了几个字段**。本章我们手写一个假工具 `get_weather`，把整条链路走通。走完你会彻底明白：

- 工具**定义**（`tools` 字段）是什么、`inputSchema` 为啥是 JSON Schema
- 模型在回复里怎么用 `tool_calls` 字段"请求你执行某个函数"
- `role: "tool"` 这条新 message 怎么把执行结果喂回模型
- 流式下 `tool_calls` 按字符分片到达时，你要怎么攒回一整条调用
- 为什么第 1 章铺垫过的 `finish_reason: "tool_calls"` 是整个循环的信号灯

本章**没有**正式的 agent loop——我们故意在 `cli.ts` 里手写一个 5 步小循环，让每一步看得清清楚楚。抽象成真正的 loop 留给第 5 章。

## 原理

### 先来一个类比：tool use 就像"AI 在写 RPC 调用"

如果你写过 Web 后端，熟悉 "RPC"（远程过程调用）的概念：客户端发一个带 `method` 和 `params` 的 JSON 过来，服务端查路由、跑函数、把返回值写回 JSON。

Tool use 本质上是一样的，只不过**角色对调**了：

| 普通 RPC | LLM tool use |
|---|---|
| **客户端**发请求给**服务端** | **模型**发"请求"给**你的程序** |
| 服务端实现函数，客户端决定调谁 | 你实现函数，**模型**决定调谁 |
| 请求是 HTTP + JSON | 请求是一个 assistant message 里的 `tool_calls` 字段 |
| 响应写 HTTP body | 响应写一条 `role: "tool"` 的 message |

模型不是"直接调到你的函数"——它没有那种能力，它只能**输出文本**。所谓的"调用"其实是模型**在它的输出里吐出一段结构化 JSON**，说"我想调 `get_weather`，参数是 `{city: "北京"}`"。你的程序负责把这段 JSON 解析出来、真的去跑那个函数、再把返回值拼回去继续对话。

**模型永远没有离开"生成文本"这件事**——它只是被训练成在某些时刻生成一种特殊格式的文本。服务端把这段特殊文本解析成 `tool_calls` 字段给你看。想清楚这一点，后面所有细节都顺。

### 工具定义：请求里多一个 `tools` 字段

第 1 章的请求长这样：

```json
{ "model": "...", "messages": [...] }
```

本章要加一个新字段 `tools`，里面列出**你愿意让模型使用**的函数：

```json
{
  "model": "doubao-seed-1-6-250615",
  "messages": [
    { "role": "user", "content": "北京天气怎么样？" }
  ],
  "tools": [
    {
      "type": "function",
      "function": {
        "name": "get_weather",
        "description": "查询指定城市的当前天气（温度、天气状况）。",
        "parameters": {
          "type": "object",
          "properties": {
            "city": { "type": "string", "description": "城市名，例如 北京、上海" }
          },
          "required": ["city"],
          "additionalProperties": false
        }
      }
    }
  ]
}
```

一层层拆：

- **`tools`** 是一个数组——你可以一次暴露几十个工具给模型。**不传 `tools` 或传空数组，模型就老老实实只说话**，不会主动要求调用。
- **`type: "function"`**：当前 OpenAI 协议只有这一种工具类型，**写死就对了**。（Anthropic 原生协议略有不同，但我们走的是 OpenAI 兼容路径。）
- **`function.name`**：函数名。模型会原样吐回来（在 `tool_calls.function.name` 里），你靠它做路由。名字必须匹配正则 `^[a-zA-Z0-9_-]+$`——别用中文、别用空格。
- **`function.description`**：**给模型读的自然语言说明**。决定模型"在什么场景下会想起用这个工具"。这是**整个工具里最重要的字段**——写得模糊模型就不用，写得准模型触发率能高出几十个百分点。后面坑这一节还会再强调。
- **`function.parameters`**：参数的 **JSON Schema**。

### JSON Schema 是什么：给"JSON 数据"定类型

JSON Schema 是一份规范，用来**描述一段 JSON 数据应该长什么样**。你在 TypeScript 里用 `interface` 描述对象形状，JSON Schema 就是 JSON 世界里的 `interface`，但它本身也是 JSON。

```json
{
  "type": "object",
  "properties": {
    "city": { "type": "string" },
    "unit": { "type": "string", "enum": ["celsius", "fahrenheit"] }
  },
  "required": ["city"],
  "additionalProperties": false
}
```

每个字段：

- **`type`**：基本类型，`"string" | "number" | "boolean" | "array" | "object" | "null"` 其中之一
- **`properties`**：当 `type: "object"` 时，列出每个子字段的 schema（又是一个 JSON Schema，递归的）
- **`required`**：必填字段数组；没列在里面的就是可选
- **`enum`**：限定取值范围（像 TS 的字符串字面量联合类型）
- **`additionalProperties: false`**：禁止出现 schema 里没声明的字段——不写的话默认允许任意额外字段，模型容易乱塞参数

OpenAI 协议有**三条硬约束**，踩了就报 400：

1. **`parameters` 根必须是 `"type": "object"`**。不能让工具接一个裸 string、裸数组。想传单个字符串也要包一层 `{ "type": "object", "properties": { "text": { "type": "string" } } }`。
2. **`name` 不能重复**，也不能超过 64 字符。
3. 工具列表不能为空（如果你传了 `tools` 字段，就至少要有一个）。

### 为什么不让开发者直接写 TypeScript 类型？

因为模型不认识 TypeScript。服务端把你的 `tools` 字段**塞进 prompt 里**（以某种特殊格式），让模型"看到"有哪些工具、每个工具参数长什么样。模型做这件事需要一份**语言无关、可序列化、业界通用**的类型描述——JSON Schema 正好是这样一份东西。

所以我们在 TS 里用 `zod.object({ city: z.string() })` 定义参数（方便**真正执行工具时**校验模型吐出来的参数），但**发给模型时**要把 zod 翻译成 JSON Schema。第 3.2 节我们自己写 150 行做这件事。

### 模型的"我想调工具"：`tool_calls` 字段

拿着上面那个带 `tools` 的请求发过去，如果模型判断"这个问题得调 `get_weather` 才能答"，它返回的 assistant message 会多一个 `tool_calls` 字段：

```json
{
  "choices": [{
    "message": {
      "role": "assistant",
      "content": null,
      "tool_calls": [
        {
          "id": "call_abc123",
          "type": "function",
          "function": {
            "name": "get_weather",
            "arguments": "{\"city\": \"北京\"}"
          }
        }
      ]
    },
    "finish_reason": "tool_calls"
  }]
}
```

**每个字段都很关键**，一个一个拆：

- **`content: null`**：模型决定调工具时通常不再说人话，`content` 就是 `null`。第 1 章我们就埋了伏笔——`LlmMessage.content` 类型是 `string | null`，就是为这一刻准备的。偶尔模型会既说一句解释又调工具（比如"让我查一下天气"），这时 `content` 不为空、`tool_calls` 也不为空，两个都要尊重。
- **`tool_calls`**：数组。模型可以**一口气请求并行调用多个工具**，比如"北京和上海哪个冷"——一次返两个 `get_weather` 调用。数组里每一项叫一个 **tool call**。
- **`tool_calls[i].id`**：这一次调用的**唯一 ID**（像 `call_abc123`）。**极其重要**：你把结果塞回去时必须用 `tool_call_id` 字段把这个 id 带上，模型才知道"这个结果是刚才哪一次请求的"。如果你只返了一个"结果"但没带 id，模型在并行调用场景下会彻底蒙。
- **`tool_calls[i].type: "function"`**：和请求里的 `type` 对应，固定值。
- **`tool_calls[i].function.name`**：要调的工具名。你按这个名字去路由到真正的实现。
- **`tool_calls[i].function.arguments`**：**注意！这是一个 JSON 字符串，不是 JSON 对象。**

### 为什么 `arguments` 是字符串而不是对象？

初次看到这个设计的人都会皱眉——"既然整个响应都是 JSON，为什么里面一个参数还要再嵌一层字符串？我得 `JSON.parse` 两次？"

原因是**流式**。流式下 `arguments` 是**一个字符一个字符推过来**的：

```
delta.tool_calls[0].function.arguments = '{"ci'
delta.tool_calls[0].function.arguments = 'ty":'
delta.tool_calls[0].function.arguments = ' "北京'
delta.tool_calls[0].function.arguments = '"}'
```

如果服务端把 `arguments` 定成对象，流式时它**根本没法发**——半个对象是没法序列化的。但半个字符串是合法的（就是短一点），所以 OpenAI 把它定成字符串，让客户端攒完整再 `JSON.parse`。

非流式时 `arguments` 也是字符串，纯粹是为了**和流式保持一致**，免得你写两套逻辑。

**代码里务必记得**：

```ts
const args = JSON.parse(call.function.arguments);    // 先 parse 成对象
const parsed = GetWeatherArgs.parse(args);            // 再用 zod 校验
```

直接把字符串丢给 zod 会得到一条让人摸不着头脑的报错。

### `finish_reason: "tool_calls"`：循环的信号灯

第 1 章讲过 `finish_reason` 可能的几个值。现在我们遇到第二个：

- `"stop"`：模型说完了，一轮结束，你该把控制权还给用户
- `"tool_calls"`：模型想调工具，**这一轮没完**，轮到你跑工具、再把结果喂回来

整个 agent loop 的骨架就一句话："只要 `finish_reason === "tool_calls"` 就继续跑；一旦变 `"stop"` 就停。"

（`"length"` 和 `"content_filter"` 在 tool use 场景里也会偶尔出现——模型还没把 arguments 吐完就被 token 上限截断，或者被审核拦了。这种边界我们在第 5 章 agent loop 里统一处理。）

### 你的回应：`role: "tool"` 这条新消息

跑完工具后，把结果**追加到 messages 数组**，然后**再发一次请求**。新追加的消息长这样：

```json
{
  "role": "tool",
  "tool_call_id": "call_abc123",
  "name": "get_weather",
  "content": "北京 晴 22°C"
}
```

字段含义：

- **`role: "tool"`**：这是第 1 章提过但没用上的第 4 种角色。作用就是"工具执行结果"。
- **`tool_call_id`**：把上一轮 assistant message 里那个 `tool_calls[i].id` **原封不动**抄过来。并行调用时，多条 tool 消息靠这个 id 对应回各自的请求。
- **`name`**：工具名。很多模型不严格要求这个字段，但 OpenAI 规范建议填，填上总没错。
- **`content`**：**必须是字符串**——给模型看的文本。你可以塞 `"北京 晴 22°C"` 这种人类可读形式，也可以塞 `JSON.stringify({city: "北京", ...})` 让模型自己解析。两种都行，模型把它当普通文本读。**错误消息也通过 content 返回**（比如 `"参数校验失败：city 不能为空"`）——模型读到后通常会自己纠正、换个调用。

### 完整一轮长什么样

一个"用户问一句 → 模型调一个工具 → 模型回答"的完整回合，messages 数组的演进是：

```
step 0（用户输入后）：
  [
    { role: "user", content: "北京天气怎么样？" }
  ]

step 1（第一次 chat 返回后，追加 assistant）：
  [
    { role: "user",      content: "北京天气怎么样？" },
    { role: "assistant", content: null,
      tool_calls: [{ id: "call_abc", function: { name: "get_weather", arguments: '{"city":"北京"}' } }] }
  ]

step 2（跑完工具，追加 tool result）：
  [
    ...之前 2 条,
    { role: "tool", tool_call_id: "call_abc", name: "get_weather", content: "北京 晴 22°C" }
  ]

step 3（第二次 chat 返回后，追加最终 assistant）：
  [
    ...之前 3 条,
    { role: "assistant", content: "北京现在晴天，气温 22 度。" }   // finish_reason: "stop"
  ]
```

图形化：

```
user ──▶ assistant(tool_calls) ──▶ tool(result) ──▶ assistant(final)
   请求1─────────▲                      请求2────────────▲
```

**两次 HTTP 请求、四条 messages**。一轮 tool use 的标准形态。

如果第 3 步模型又返了 `tool_calls`（比如它发现还需要再查一个城市），就继续重复 2–3 步。这个重复就是"多轮 tool use"，实际代码里我们用一个 `for (let step = 0; step < 5; step++)` 兜住。

### 流式下的 `tool_calls` 聚合：delta 怎么拼回去

第 2 章讲过 `content` 是按 delta 增量推的。`tool_calls` **也一样**，但形式更别扭：

```
data: {"choices":[{"delta":{"role":"assistant"}}]}

data: {"choices":[{"delta":{"tool_calls":[
  {"index":0,"id":"call_abc","type":"function","function":{"name":"get_weather","arguments":""}}
]}}]}

data: {"choices":[{"delta":{"tool_calls":[
  {"index":0,"function":{"arguments":"{\"ci"}}
]}}]}

data: {"choices":[{"delta":{"tool_calls":[
  {"index":0,"function":{"arguments":"ty\":"}}
]}}]}

data: {"choices":[{"delta":{"tool_calls":[
  {"index":0,"function":{"arguments":" \"北京\"}"}}
]}}]}

data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}

data: [DONE]
```

关键规律：

- **`index` 是并行 tool_call 的槽位编号**。并行调两个工具时，你会看到 `index: 0` 和 `index: 1` 两路 delta 交错到达。
- **`id` 和 `name` 一般只在第一帧给一次**。之后的帧里这两个字段是 `undefined`——**不是空字符串，是不存在**。所以聚合代码里判断要用 `if (t.id) ...` 而不是 `if (t.id !== "")`。
- **`arguments` 是字符级切片**。服务端按 tokenizer 的边界切，你不能假设每一段是完整的 JSON 片段，只能按**字符串拼接**（`parts.join("")`）处理，最后再 `JSON.parse`。

我们要写一个聚合函数，把这些零碎的 delta 攒成一条完整的 assistant message：

```
输入：AsyncIterable<ChatStreamDelta>  ← 第 2 章 chatStream 输出的每一帧
输出：{ content: string | null, tool_calls?: ToolCall[] }  ← 和非流式响应形状一样
```

这样上层代码**不用区分流式/非流式**——都是同一个形状的 message，push 进 messages 数组就完事。

## 最小实现

本章新增/改动的文件：

- `src/tools/schema.ts` —— zod schema → JSON Schema 的转换（150 行）
- `src/provider/aggregate.ts` —— 流式 delta 聚合
- `src/cli.ts` —— 手写 tool_use 循环（没有正式 loop 抽象）

### Step 1：zod → JSON Schema

为什么不直接用 `zod-to-json-schema` 这个现成的 npm 包？两点：

1. **zod 3 和 zod 4 之间 breaking change 多**，这个包在追着改，时不时就得升级；
2. 我们工具参数里**真正用到**的只有 `object / string / number / boolean / array / enum / optional / describe`——手写 150 行覆盖这几个类型，比维护一个依赖省心。

完整代码在 `src/tools/schema.ts`，我们把关键片段拆段讲：

```ts
export function zodToJsonSchema(schema: z.ZodType<unknown>): JsonSchema {
  return convert(schema);                        // (1)
}

function convert(schema: z.ZodType<unknown>): JsonSchema {
  const def = (schema as unknown as { _def: { description?: string } })._def;
  const description = def.description;           // (2)
  const out = buildType(schema);
  if (description) out.description = description;
  return out;
}

function buildType(schema: z.ZodType<unknown>): JsonSchema {
  if (schema instanceof z.ZodString)  return { type: "string" };     // (3)
  if (schema instanceof z.ZodNumber)  return { type: "number" };
  if (schema instanceof z.ZodBoolean) return { type: "boolean" };
  if (schema instanceof z.ZodEnum) {                                 // (4)
    const options = (schema as unknown as { options: unknown[] }).options;
    return { type: "string", enum: options };
  }
  if (schema instanceof z.ZodOptional) {                             // (5)
    return convert((schema as unknown as { unwrap: () => z.ZodType<unknown> }).unwrap());
  }
  if (schema instanceof z.ZodArray) {                                // (6)
    const element = (schema as unknown as { element: z.ZodType<unknown> }).element;
    return { type: "array", items: convert(element) };
  }
  if (schema instanceof z.ZodObject) {                               // (7)
    const shape = (schema as unknown as { shape: Record<string, z.ZodType<unknown>> }).shape;
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const [key, value] of Object.entries(shape)) {
      properties[key] = convert(value);
      if (!(value instanceof z.ZodOptional || value instanceof z.ZodDefault)) {
        required.push(key);                                          // (8)
      }
    }
    return {
      type: "object",
      properties,
      required: required.length ? required : undefined,
      additionalProperties: false,                                    // (9)
    };
  }
  return { type: "object" };                                          // (10)
}
```

**逐段讲解**：

1. **`zodToJsonSchema`** 是对外唯一 API，它只是薄薄一层包装，真正的递归入口是内部 `convert`。
2. **`_def.description`**：zod 用 `.describe("...")` 挂的描述藏在内部 `_def` 里。我们拿出来塞到 JSON Schema 的 `description` 字段——**这段文字最终会被模型看到**，是帮助模型理解参数用途的关键。
3. **三个基本类型**：`ZodString / ZodNumber / ZodBoolean` 直接映射到对应的 JSON Schema type。zod 的 `.min()` / `.max()` 等约束我们**不翻译**——给模型看复杂约束反而容易让它困惑，校验留在运行时做。
4. **`ZodEnum`**：zod 里 `z.enum(["a", "b"])` 暴露的选项在 `.options`，我们把它映射成 `{ type: "string", enum: [...] }`。
5. **`ZodOptional`**：是个**包装器类型**——里面还套着真正的类型。调 `.unwrap()` 剥掉这层壳，递归处理内层。注意这里**只改变"是否 required"的判断**，schema 的 type 不变。
6. **`ZodArray`**：`z.array(z.string())` 的元素类型在 `.element`，递归转换后放到 `items`。
7. **`ZodObject`**：最核心的分支。`.shape` 是个记录（`{ city: z.string(), ... }`），我们遍历它的每个 key，把 value schema 递归转换，放进 `properties`；同时收集 `required`。
8. **required 判断**：只要这个字段**不是** `ZodOptional` 或 `ZodDefault`，就加入 `required`。换句话说：`z.string()` 是必填，`z.string().optional()` 和 `z.string().default("x")` 是可选。
9. **`additionalProperties: false`**：前面讲过——禁止模型乱加字段。zod 默认严格模式，行为一致。
10. **兜底**：遇到没覆盖的类型（`ZodUnion`、`ZodRecord` 等）返回裸 `{ type: "object" }`，至少保证不崩。生产里你遇到再补分支。

用起来特别轻：

```ts
const GetWeatherArgs = z.object({
  city: z.string().describe("城市名，例如 北京、上海"),
});

zodToJsonSchema(GetWeatherArgs);
// => {
//   type: "object",
//   properties: { city: { type: "string", description: "城市名，例如 北京、上海" } },
//   required: ["city"],
//   additionalProperties: false
// }
```

这份结果可以直接扔进 `LlmToolSpec.function.parameters`。

### Step 2：流式 delta 聚合器

完整代码 `src/provider/aggregate.ts`，照样拆段讲：

```ts
export interface AggregatedMessage {
  content: string | null;
  tool_calls: ToolCall[] | undefined;
}

export async function aggregateStream(
  stream: AsyncIterable<ChatStreamDelta>,
  onContent?: (chunk: string) => void,                                // (A)
): Promise<AggregatedMessage> {
  const contentParts: string[] = [];
  const toolCalls = new Map<number, {                                 // (B)
    id: string; name: string; args_parts: string[]
  }>();

  for await (const delta of stream) {                                 // (C)
    if (delta.content) {
      contentParts.push(delta.content);
      onContent?.(delta.content);                                     // (D)
    }
    if (delta.tool_calls) {
      for (const t of delta.tool_calls) {
        const idx = t.index;
        const entry = toolCalls.get(idx)                              // (E)
          ?? { id: "", name: "", args_parts: [] };
        if (t.id) entry.id = t.id;                                    // (F)
        if (t.function?.name) entry.name = t.function.name;
        if (t.function?.arguments) entry.args_parts.push(t.function.arguments);
        toolCalls.set(idx, entry);
      }
    }
  }

  const content = contentParts.length ? contentParts.join("") : null; // (G)
  const tool_calls: ToolCall[] | undefined = toolCalls.size
    ? [...toolCalls.entries()]
        .sort(([a], [b]) => a - b)                                    // (H)
        .map(([, v]) => ({
          id: v.id,
          type: "function" as const,
          function: { name: v.name, arguments: v.args_parts.join("") },
        }))
    : undefined;

  return { content, tool_calls };
}
```

**按标号讲**：

- **(A) `onContent` 回调**：聚合器会消费**整条流**直到结束才返回，但我们希望 content 字能**边到达边显示**（第 2 章那个打字机效果不能丢）。所以加一个可选回调，content delta 一到就立即通过回调喂给 UI。没传回调就默默累积，第 5 章 agent loop 会给它接事件总线。
- **(B) 用 `Map<number, entry>` 按 index 攒 tool_call**：为什么不用数组下标？因为**不能保证 index 0 的 delta 先到**——并行场景下你可能先收到 index 1 的第一帧。用 Map 就没有这个担心。entry 里的 `args_parts` 是字符串数组，**攒片段**用，最后 `join("")`。
- **(C) `for await`**：消费第 2 章 `chatStream()` 返回的 async iterable。这就是第 2 章末尾铺垫的"增量拼接"心智——现在再用一次。
- **(D) `onContent?.(delta.content)`**：`?.()` 是可选链调用。回调没传就不调。
- **(E) `?? { id: "", name: "", args_parts: [] }`**：第一次见到这个 index 时 Map 里没有，初始化一个空 entry。
- **(F) `if (t.id) entry.id = t.id`**：**只在 delta 真的带了 id 时才覆盖**。前面讲过 id / name 只在第一帧给，后续帧里 `t.id` 是 `undefined`，不能让 `undefined` 覆盖掉第一帧存好的真 id。name 同理。
- **(G) content 聚合**：**有 part 就 join，没有就 null**。这里为什么用 null 而不是空字符串？因为要和**非流式**响应（模型纯调工具时 `content: null`）保持一致，上层代码可以统一判断 `if (content)`。
- **(H) 按 index 升序输出**：Map 遍历顺序是插入顺序（不一定是 index 顺序），排一下序保证输出确定性。

这个函数有个关键好处：**输入流式、输出跟非流式一模一样**。换句话说，agent 侧的代码不关心底层走的流式还是非流式——它永远拿到一条完整的 assistant message。这种"流式转批式"的适配层在真实 coding agent 里到处都是。

### Step 3：CLI 里手写 tool_use 循环

```ts
async function runTurn(
  client: ArkClient,
  model: string,
  messages: LlmMessage[],
): Promise<void> {
  for (let step = 0; step < 5; step++) {                              // (1)
    const stream = client.chatStream({
      model,
      messages,
      tools: TOOL_SPECS,                                              // (2)
    });
    const { content, tool_calls } = await aggregateStream(
      stream,
      (c) => process.stdout.write(c),                                 // (3)
    );

    if (!tool_calls) {                                                // (4)
      process.stdout.write("\n");
      messages.push({ role: "assistant", content });
      return;
    }

    messages.push({ role: "assistant", content, tool_calls });        // (5)

    for (const call of tool_calls) {                                  // (6)
      const result = executeFakeTool(call);
      console.log(`\n[tool] ${call.function.name} -> ${result}`);
      messages.push({
        role: "tool",
        tool_call_id: call.id,                                        // (7)
        name: call.function.name,
        content: result,
      });
    }
  }
}
```

一段一段看：

1. **`for (let step = 0; step < 5; step++)`**：最多跑 5 轮。模型偶尔会陷入"调了个工具 → 又想调个工具 → 又想调……"的死循环，一个硬上限是最简单的止损。第 5 章 agent loop 会换成更精细的预算机制（token 预算、时间预算）。
2. **`tools: TOOL_SPECS`**：每轮都把工具列表**原样**传过去。不传的话模型会"忘了自己有工具"。
3. **`(c) => process.stdout.write(c)`**：content delta 一到就打印。走的是 Step 2 的 `onContent` 回调。
4. **没有 `tool_calls` 就结束**：这等价于 `finish_reason === "stop"`。我们把最终 assistant message 追加到历史后 `return`，控制权还给外层 REPL。
5. **先 push assistant（带 `tool_calls`）**：**这一步不能漏**——如果你只 push tool 消息但没 push 对应的 assistant（tool_calls），下一次请求时 Ark 会报"tool message without preceding assistant tool_calls"。严格的顺序是**每条 tool 消息前必须有声明它的 assistant 消息**。
6. **遍历每个 tool_call 真正执行**：本章的 `executeFakeTool` 是个硬编码的开关——`get_weather` 就返回 `"北京 晴 22°C"`，`set_reminder` 就返回 `"已提醒"`，未知工具名返回 `"工具 X 不存在"`。第 6、7 章才会把真文件 I/O、bash 接进来。
7. **`tool_call_id: call.id`**：前面反复强调——**必填**。漏了某些 Ark 模型直接 400，另一些模型静默忽略你的 tool 结果，两种都很难排查。

整个函数**不到 40 行**，就把一个完整的 tool use 循环跑通了。后面加上权限、并发、hook，才会变成第 5 章那个正式的 `runAgentLoop`。

## 跑一跑

```bash
cd examples/mini-agent
bun run start
```

单工具触发：

```
mini-agent 0.1.0-ch03
model: doubao-seed-1-6-250615
> 北京天气怎么样？

[tool] get_weather -> 北京 晴 22°C
北京现在是晴天，气温 22 度。
```

并行调用：

```
> 北京和上海哪个更冷？

[tool] get_weather -> 北京 晴 22°C
[tool] get_weather -> 上海 小雨 19°C
从当前温度看，上海（19°C）比北京（22°C）更冷。
```

注意**两行 `[tool] ...` 几乎同时出现**——那是因为模型一次性在 `tool_calls` 数组里返了两个调用，我们在 Step 3 的 (6) 循环里顺序跑完。如果你想并发跑，换成 `await Promise.all(tool_calls.map(...))` 就行；本章故意没做是为了日志清爽。

跑单测：

```bash
bun test
```

预期：

```
 22 pass
 0 fail
```

第 3 章新增 8 个测试：

- **`zodToJsonSchema`**（4 个）：string / enum / optional / nested object 各一例
- **`aggregateStream`**（4 个，见 `tests/provider/tool-use.test.ts`）：
  - 单 tool_call 被字符级切片后能被还原（`'{"ci'` + `'ty":'` + `' "北京"}'` → `'{"city": "北京"}'`）
  - 并行两个 tool_call 按 index 各自攒回
  - 纯 content 流（无 tool_calls）聚合正确
  - 空流返回 `content: null, tool_calls: undefined`

测试用了一个小工具 `iter(deltas)`：

```ts
async function* iter(deltas: ChatStreamDelta[]): AsyncIterable<ChatStreamDelta> {
  for (const d of deltas) yield d;
}
```

手工构造一组 delta，不走网络，纯数据驱动聚合器。第 2 章讲过的"generator 分层"红利又兑现一次。

## 坑 / 边界

1. **`arguments` 是 JSON 字符串**——先 `JSON.parse`、再丢 zod。直接 `GetWeatherArgs.parse(call.function.arguments)` 会得到一条"Expected object, received string"的迷你报错，debug 半小时才醒悟。
2. **漏传 `tool_call_id`**：生产环境最高频的坑。并行调用一多，Ark 直接 400；单个调用时某些模型静默吞掉结果，表现为"模型反复调同一个工具"。
3. **`tool_calls` 之前必须有 assistant 消息**：第 3.3 节讲过，漏 push 就报错。
4. **模型偶尔生成不存在的工具名**。不要抛异常——返回一条 tool 结果 `"工具 X 不存在，可用工具：get_weather / set_reminder"`，模型通常会自愈、换一个。
5. **`arguments` 可能是不合法 JSON**（流中断、模型截断）。代码里 `try { JSON.parse(args) } catch { ... }` 兜住，错误消息也作为 tool result 返回，**永远不要抛到 loop 外**——那样整个对话就废了。
6. **description 不要糊弄**。"查天气" vs "查询指定城市的当前天气（温度、天气状况、建议穿衣）"，后者触发率能高 20–40%。模型就靠这段话决定"要不要用"。
7. **工具多了要分组**。一旦工具超过 10 个，模型容易挑错。实践里常见做法：高频小工具常驻，低频大工具按需"注册进来"（可以用 skill 激活——第 4 章讲三条路径）。
8. **`content` 和 `tool_calls` 可以同时存在**。模型会说"让我查一下天气"然后同时发 tool_call。别假设 `content === null` 一定意味着有 tool_calls，也别假设有 tool_calls 时 content 一定 null。按字段存在性分别判断。
9. **流式 tool_calls 第一帧可能 `arguments: ""`**。很多人以为第一帧一定只带 id+name，其实 arguments 也会以空串形式出现，后续帧继续追加。聚合器里我们用 `if (t.function?.arguments) entry.args_parts.push(...)`——空串 falsy 刚好被过滤掉，但如果你写成 `if (t.function?.arguments !== undefined)` 就要小心别把空串也 push 进去（虽然 join 后也没差，但逻辑更干净）。

## 对照 pi-mono

对应实现在：

- `packages/ai/src/providers/openai-completions.ts` —— pi-mono 的 delta 聚合更复杂，要同时适配"server 返 delta"和"server 直接返完整 message"两种行为（不同厂商不统一）。
- `packages/coding-agent/src/core/tools/` —— pi-mono 的内置工具用 **TypeBox**（不是 zod）做 schema。协议层一模一样；差异只是 TS 里的类型系统选型。
- `packages/ai/src/types.ts` —— pi-mono 的 `ToolCall` 类型和我们 `src/types.ts` 里的几乎一致，印证协议是业界共同语言。

对照重点：

- **聚合**：pi-mono 还要处理 `reasoning` 字段（模型的思考过程 delta），我们忽略了。
- **执行**：pi-mono 真正执行工具时有**权限检查、沙箱、超时、并发预算、hook 拦截**一整套——我们的 `executeFakeTool` 就一个 switch 分支。这些机制在第 5、6、7、8、12 章逐步加进来。
- **schema 转换**：pi-mono 用 `@sinclair/typebox` 自带的 `Type.Object(...)` 就**直接是** JSON Schema（typebox 的定位就是"TS 类型 + JSON Schema"二合一）。zod 没有这个设计，所以我们才得手写 `zodToJsonSchema`。两条路都行，选 zod 是因为生态更大、教学更直观。

## 本章作业（可选）

1. 加一个假工具 `set_reminder(text, at_time)`，让模型能在一轮里同时调 `get_weather` 和 `set_reminder`，观察并行 tool_calls 的 index 分配。
2. 把 Step 3 的 `for (const call of tool_calls)` 换成 `await Promise.all(tool_calls.map(...))`，看日志顺序的变化——理解"并发执行"和"按 index 排序返回给模型"是两件事。
3. **挑战题**：在 `aggregateStream` 里加一个 `onToolCallStart(index, name)` / `onToolCallArg(index, chunk)` 回调，实现"UI 上看到模型正在输入工具参数"的实时效果。（Claude Code 和 Cursor 的 TUI 都有这种体验。）

## 章末 Checkpoint

`ch03-end` —— 手动 tool_use 循环跑通，模型能调假工具并拿到结果继续说话。你现在理解了：

- tool use 不是新协议，只是 `/chat/completions` 上多了 `tools` 请求字段、`tool_calls` 响应字段、`role: "tool"` 消息角色
- JSON Schema 是"JSON 数据的类型系统"，工具 `parameters` 必须是一个根 object
- `tool_calls[i].id` 和 `role: "tool"` 的 `tool_call_id` 必须配对——漏填就炸
- `function.arguments` 是 JSON 字符串（流式拼得起来的代价），要两步解析
- `finish_reason: "tool_calls"` 是"循环继续"的信号，`"stop"` 是"交还用户"的信号
- 流式下 `tool_calls` 按字符切片到达，用 Map 按 index 聚合，最后 `JSON.parse`
- 一条"流式转批式"的聚合器让上层代码不关心底层是流式还是非流式

下一章**不写代码**，花一整章把"工具从哪来"这件事讲透——内置、MCP、Skill 三条路径的边界和取舍。理清之后再读任何 coding agent 的源码都不会乱。
