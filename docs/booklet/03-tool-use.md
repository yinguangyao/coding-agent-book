# 第 3 章 — Tool Use 原理

## 开场问题

到目前为止，模型只会**说话**。我们要的是会**动手**的 agent：它能读文件、改代码、跑命令。这一切的底层协议是 **tool use**（也叫 function calling）。

> 模型要怎么告诉我"我需要你帮我干件事"？我干完之后要怎么把结果塞回对话？

本章用一个玩具工具 `get_weather` 走通整条消息流。你会看到：

- 工具**定义**长什么样——如何用 JSON Schema 告诉模型"你有什么工具可用"
- 模型发起工具调用时，`assistant` 消息里会多一个 `tool_calls` 字段
- 执行完后，**你**要造一条 `role: "tool"` 的消息塞回历史
- 整条链路怎么在流式 API 下正确聚合

这一章的代码仍然**没有**正式 agent loop——我们在 `cli.ts` 手写一个小循环，目的是让你看清每一步。正式抽象留到第 5 章。

## 原理

### 工具定义：告诉模型你有什么

请求里 `tools` 字段是工具定义数组：

```json
{
  "model": "doubao-seed-1-6-250615",
  "messages": [...],
  "tools": [
    {
      "type": "function",
      "function": {
        "name": "get_weather",
        "description": "查询指定城市的当前天气",
        "parameters": {
          "type": "object",
          "properties": {
            "city": { "type": "string", "description": "城市名" }
          },
          "required": ["city"],
          "additionalProperties": false
        }
      }
    }
  ]
}
```

三个强约定：

1. **parameters 根必须是 `"type": "object"`**。不能是 `"type": "string"` 或数组——OpenAI 协议硬性要求
2. **description 是给模型看的**。写清楚"什么时候用、有什么副作用"比写得漂亮重要得多
3. **additionalProperties: false** 鼓励写上。能减少模型乱加参数的概率

### 模型的响应：`tool_calls`

如果模型决定调工具，非流式响应是这样：

```json
{
  "choices": [{
    "message": {
      "role": "assistant",
      "content": null,
      "tool_calls": [{
        "id": "call_abc123",
        "type": "function",
        "function": {
          "name": "get_weather",
          "arguments": "{\"city\": \"北京\"}"
        }
      }]
    },
    "finish_reason": "tool_calls"
  }]
}
```

四个细节：

1. **`content` 通常是 null**。模型要调工具时就不说人话了
2. **`arguments` 是 JSON 字符串**，不是已解析的对象——你要自己 `JSON.parse`
3. **`id` 很重要**：后面返回工具结果时要原封不动把这个 id 填到 `tool_call_id` 字段，让模型知道是哪次调用的结果
4. **`finish_reason: "tool_calls"`**：告诉你"这一轮没结束，轮到你执行"

### 你的响应：`role: "tool"` 消息

执行完工具，你要造一条 tool 结果消息追加到历史：

```json
{
  "role": "tool",
  "tool_call_id": "call_abc123",
  "name": "get_weather",
  "content": "北京 晴 22°C"
}
```

`content` 是给模型看的字符串——你可以塞 JSON、纯文本、错误信息，都行，模型会当作文本解读。

然后你再调一次 `chat`，把完整历史（user + assistant with tool_calls + tool result）喂进去。模型看到 tool 结果，通常这一轮就会给出最终回答：

```
user: 北京天气怎么样？
assistant: [tool_calls: get_weather(city="北京")]
tool: 北京 晴 22°C
assistant: 北京现在晴天，气温 22 度。
```

一个 "user turn" 可能触发**多轮**模型↔工具交互，直到模型返回 `finish_reason: "stop"`。

### 流式下的 tool_calls 聚合

这是最坑的部分。流式 API 下，`tool_calls` **也按 delta 发**：

```
data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"get_weather"}}]}}]}
data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"city"}}]}}]}
data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\":\"北京\"}"}}]}}]}
data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}
```

规则：

- `index` 标识第几个 tool_call（并行调用时会看到 index 0 和 index 1 交替出现）
- `id` 和 `name` 通常只在第一帧给一次
- `arguments` 是**一节一节**拼起来的字符串，最终拼完是一份合法 JSON

我们要写一个聚合器把这些 delta 变回"完整的 ToolCall 列表"。

## 最小实现

新增/修改：

- `src/tools/schema.ts` —— zod schema 转 JSON Schema（150 行，手写）
- `src/provider/aggregate.ts` —— 流式 delta 聚合器
- `src/cli.ts` —— 手动 tool_use 循环

### Step 1：zod → JSON Schema

为什么不用 `zod-to-json-schema` npm 包？因为 zod 3/4 之间 breaking change 不少，这个包也在追着变。我们只需要覆盖 object / string / number / boolean / enum / optional / array / description——150 行自己写掉。

完整文件在 `src/tools/schema.ts`。关键思路：

```ts
function buildType(schema: z.ZodType<unknown>): JsonSchema {
  if (schema instanceof z.ZodString) return { type: "string" };
  if (schema instanceof z.ZodObject) {
    const shape = schema.shape;
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    for (const [k, v] of Object.entries(shape)) {
      properties[k] = convert(v);
      if (!(v instanceof z.ZodOptional || v instanceof z.ZodDefault)) required.push(k);
    }
    return { type: "object", properties, required, additionalProperties: false };
  }
  // ... 其他类型
}
```

用法：

```ts
const GetWeatherArgs = z.object({
  city: z.string().describe("城市名，例如 北京、上海"),
});

zodToJsonSchema(GetWeatherArgs)
// => { type: "object", properties: { city: { type: "string", description: "..." }}, required: ["city"], additionalProperties: false }
```

### Step 2：delta 聚合器

```ts
export async function aggregateStream(
  stream: AsyncIterable<ChatStreamDelta>,
  onContent?: (chunk: string) => void,
): Promise<AggregatedMessage> {
  const contentParts: string[] = [];
  const toolCalls = new Map<number, { id: string; name: string; args_parts: string[] }>();

  for await (const delta of stream) {
    if (delta.content) {
      contentParts.push(delta.content);
      onContent?.(delta.content);
    }
    if (delta.tool_calls) {
      for (const t of delta.tool_calls) {
        const entry = toolCalls.get(t.index) ?? { id: "", name: "", args_parts: [] };
        if (t.id) entry.id = t.id;
        if (t.function?.name) entry.name = t.function.name;
        if (t.function?.arguments) entry.args_parts.push(t.function.arguments);
        toolCalls.set(t.index, entry);
      }
    }
  }

  return {
    content: contentParts.length ? contentParts.join("") : null,
    tool_calls: toolCalls.size
      ? [...toolCalls.entries()].sort(([a], [b]) => a - b).map(([, v]) => ({
          id: v.id,
          type: "function",
          function: { name: v.name, arguments: v.args_parts.join("") },
        }))
      : undefined,
  };
}
```

两个设计点：

- **`onContent` 回调**：content delta 一到就能继续打字机式输出，不会因为后面可能有 tool_calls 而阻塞到流结束
- **按 index 的 Map**：天然支持并行 tool_calls；最后按 index 升序输出

### Step 3：CLI 里手写 tool loop

```ts
async function runTurn(client: ArkClient, model: string, messages: LlmMessage[]): Promise<void> {
  for (let step = 0; step < 5; step++) {   // 5 轮上限，防死循环
    const stream = client.chatStream({ model, messages, tools: TOOL_SPECS });
    const { content, tool_calls } = await aggregateStream(stream, (c) => process.stdout.write(c));

    if (!tool_calls) { process.stdout.write("\n"); return; }

    messages.push({ role: "assistant", content, tool_calls });
    for (const call of tool_calls) {
      const result = executeFakeTool(call);
      console.log(`\n[tool] ${call.function.name} -> ${result}`);
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        name: call.function.name,
        content: result,
      });
    }
  }
}
```

注意：

- **`messages` 是传引用**。我们在循环里不断 push，下一轮 chat 时模型看到的就是完整上下文
- **5 轮上限**：模型偶尔会陷入"调工具→又调工具→又调工具"的死循环。先硬设一个上限，第 5 章 agent loop 里会改成更精细的策略
- **这不是 agent loop**。真正的 agent loop 要处理权限、并发、流式事件、异常、hook ……我们留到第 5 章

## 跑一跑

```bash
bun run start
```

```
mini-agent 0.1.0-ch03
model: doubao-seed-1-6-250615
> 北京天气怎么样？

[tool] get_weather -> 北京 晴 22°C
北京现在是晴天，气温 22 度。

> 北京和上海哪个更冷？

[tool] get_weather -> 北京 晴 22°C
[tool] get_weather -> 上海 小雨 19°C
从当前温度看，上海（19°C）比北京（22°C）更冷。
```

测试：

```bash
bun test
```

```
 22 pass
 0 fail
```

第 3 章新增 8 个测试：4 个 `zodToJsonSchema`，4 个 `aggregateStream`（单工具、并行工具、纯文本、空流）。

## 坑 / 边界

1. **`arguments` 是 JSON 字符串！**。`JSON.parse` 完再 zod 校验。直接把字符串塞给 zod 会炸
2. **模型偶尔造一个不存在的工具名**。我们代码里返回 `"工具 X 不存在"` 的 tool result，这给模型一个自愈机会——它通常能读懂错误并换一个工具
3. **arguments 可能是不完整 JSON**（流被中断、模型吐错）。先 try-catch 再 parse，出错就作为 tool_result 返回，不要抛出
4. **别忘了 `tool_call_id`**。`role: "tool"` 消息里这个字段漏了，有的模型会报错，有的会忽略工具结果——两种行为都很坑
5. **工具定义里的 description 不要糊弄**。写"查天气"和"查询指定城市的当前天气（温度、天气状况）"，模型触发率差异能到 30%

## 对照 pi-mono

- `packages/ai/src/providers/openai-completions.ts` —— 里面有类似的 delta 聚合（比我们更复杂，要同时支持 delta 和非 delta 两种 server 行为）
- `packages/coding-agent/src/core/tools/` —— pi-mono 的内置工具用 TypeBox（不是 zod）做 schema。协议层一模一样

对照重点：

- **工具定义**：pi-mono 把工具 schema 编成 JSON Schema 喂 provider 时也经过类似转换，只是 runtime 类型系统选择不同（TypeBox vs zod）
- **执行层**：pi-mono 执行工具的部分严格得多——有权限检查、沙箱、hook、超时、并发执行。这些我们会在第 5、6、7、8、12 章陆续加上

## 本章作业（可选）

1. 再加一个假工具 `set_reminder(text, at_time)`，让模型能在一轮里同时调 `get_weather` 和 `set_reminder`，看看它怎么组织
2. 把 `5 轮上限` 换成"当一轮没有 content 产出且又产生了相同工具调用时立即停止"的启发式

## 章末 Checkpoint

`ch03-end` —— 手动 tool_use 循环能跑通，模型能调假工具。下一章**不写代码**，花一节聊清楚"工具从哪里来"——自写、MCP、Skill 三条路径的边界。
