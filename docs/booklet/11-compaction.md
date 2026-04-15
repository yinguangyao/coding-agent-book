# 第 11 章 — 上下文压缩

## 开场问题

到第 10 章，会话能落盘、能续跑。但有一个摁不住的问题：**对话一长就炸 context**。模型上下文窗口再大，写满 `read` 过的 40 个文件、几百轮 tool call 的 stdout 截断块，也撑不住。

> 怎么让老对话"揉成一团"腾出空间？揉的时候怎么不丢关键信息——用户目标、改过的文件、还没做完的事？

本章实现**阈值触发 + LLM 摘要 + 文件集合 hints** 三件套：超过 context × 0.7 自动压，摘要里不只是自由文本，还带一份"刚读过哪些文件 / 刚改过哪些文件"的结构化清单，让压缩后的 agent 仍然记得自己手里有哪些活。

## 原理

### 三件套为什么

```
┌────────────┐   ┌───────────┐   ┌────────────────┐
│ 阈值触发    │──▶│ LLM 摘要   │──▶│ 文件集合 hints   │
│ token ≥ 0.7│   │ (中文 ≤300)│   │ read + edited   │
└────────────┘   └───────────┘   └────────────────┘
```

**阈值**：不压会炸，每轮压太频繁又等于没对话。0.7 是 pi-mono 沿用的经验值；低于这个数不急着压，高于这个数等下一轮就可能超窗口。

**摘要**：为什么让 LLM 做而不是我们写个启发式？启发式会保"最近 N 条"，但丢第一条 user message（任务目标）是灾难。LLM 看得懂"这是个任务 + 还没做完"，摘要里自觉保留目标与未尽事项。

**文件 hints**：摘要是自由文本，自由文本对模型的后续 read/edit 决策不够直接。一条 `recent_edited: /src/bash.ts, /src/cli.ts` 在模型下一轮判断"我该读哪个文件"时比一段话里"我刚改过几个文件"有用得多。pi-mono 的 `CompactionDetails` 验证过这个设计。

### Token 估算：字符除法

不引 `tiktoken`。理由：

- 不同模型 tokenizer 不同，真要精确得打表
- 二进制依赖 / 安装复杂度对教学不友好
- 我们只在**触发压缩**用它，阈值 0.7 已经留了误差空间

公式（`src/session/tokens.ts`）：

```ts
CJK  字符 / 1.5   // 约等于 1 token = 1.5 char
其他 字符 / 3     // 英文/代码约等于 1 token = 3 char
```

加一点"每条消息 +3 / 每个 tool_call +4"的**结构税**——OpenAI 协议里 role/meta 字段也占 token。

对比 tiktoken 真值，中英文混合场景下误差通常在 ±15%。触发阈值 0.7 意味着即使低估 15%，真实用量也就 0.85，离 100% 还有余量。过阈值就压，过多一点点也够安全。

### 什么进摘要、什么留下来

一次 compaction 的切分：

```
history = [ ............ head ............ | .. tail .. ]
                  ↓ LLM 摘要 + hints
history = [  system:<compacted_context>  | .. tail .. ]
```

`tail` 默认保留最后 8 条——约等于 "最近 2-3 轮完整对话 + tool_result"。动机：

- 模型生成下一条响应强烈依赖**上一条 tool_result**
- 8 条够覆盖 "user query → assistant → tool_call → tool_result → 回答" 的一轮半
- 再多保留意义递减，不如让摘要多塞点信息

### JSONL 怎么记压缩

压缩**不删**任何老消息。append-only 对 grep / tail -f 友好，是第 10 章立的契约。所以 compaction 的落盘形态是**一条新 entry**：

```json
{
  "kind": "compaction",
  "ts": 1718003600000,
  "summary": "用户目标：给 bash 工具加重试。已完成：...",
  "read_files": ["/src/bash.ts"],
  "edited_files": ["/src/retry.ts"],
  "dropped_range": ["m_first_compacted", "m_last_compacted"]
}
```

重放协议（第 10 章已实现）：遇到 compaction entry，把 `dropped_range` 区间里的老 message 全部替换成一条 system 摘要。"压缩"语义在**读**那一层生效，不在**写**。

这意味着：

1. 老 jsonl 文件可以任意 replay 回历史原貌（你想看压前的话把 compaction entry 注释掉就行）
2. 重复 resume 同一 session，压缩不会"二次压缩"，因为 history 一开始就是压后的形态

### 阈值以下的手动压

`/compact` slash 允许用户主动触发，带 `force: true`。典型用法：

- 知道接下来要做大活（一大堆 read），主动把历史清一下
- 发现模型开始重复问你已经回答过的问题（context 里信息太密了）

## 最小实现

新文件：

```
src/session/tokens.ts    ← estimateTokens / estimateMessageTokens / estimateHistoryTokens
src/session/compact.ts   ← shouldCompact / compact / collectFileHints
```

改动：

```
src/agent/loop.ts        ← 新增 maybe_compact?: () => Promise<boolean>
src/agent/events.ts      ← 新增 compaction_applied 事件
src/cli.ts               ← wire maybe_compact + 处理 /compact slash
```

### tokens.ts

```ts
const CJK_REGEX = /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF...]/;
export function estimateTokens(text): number {
  let cjk = 0, other = 0;
  for (const ch of text) CJK_REGEX.test(ch) ? cjk++ : other++;
  return Math.ceil(cjk / 1.5 + other / 3);
}
```

`for (const ch of text)` 用 iterator 迭代——JS 字符串索引会把 emoji 拆成 surrogate，iterator 按 code point 走，对 CJK/emoji 都正确。

### compact.ts 的 shape

```ts
export function shouldCompact(history, opts) {
  if (opts.force) return true;
  return estimateHistoryTokens(history) >= opts.context_window * (opts.threshold ?? 0.7);
}

export async function compact(history, client, model, opts): CompactResult {
  const keep = opts.keep_tail ?? 8;
  const head = history.slice(0, -keep);
  const tail = history.slice(-keep);
  const summary = await summarize(head, client, model);
  const hints = collectFileHints(head);
  const entry = { kind: "compaction", ts: ..., summary, ...hints, dropped_range: [head[0].id, head.at(-1).id] };
  opts.store?.append(entry);
  const summary_msg = { id: `${head[0].id}_compact`, role: "system", content: format(summary, hints), ts: entry.ts };
  return { new_history: [summary_msg, ...tail], entry };
}
```

### agent/loop.ts 挂钩

```ts
for (let step = 0; step < MAX_STEPS; step++) {
  if (opts.maybe_compact) {
    const did = await opts.maybe_compact();
    if (did) yield { kind: "compaction_applied" };
  }
  // ...原本的 provider 请求
}
```

放在**循环开头每步都检查**。理由：单次 agent turn 里 tool_call 的 result 可能瞬间塞进去几 k token（一次 grep 命中很多），等到 turn_end 再压就晚了。

### cli.ts 里的布线

```ts
maybe_compact: async () => {
  if (!shouldCompact(history, { context_window: DEFAULT_CONTEXT_WINDOW })) return false;
  const r = await compact(history, client, model, { context_window: DEFAULT_CONTEXT_WINDOW, store });
  history.length = 0;
  history.push(...r.new_history);
  last_persisted = history.length; // 压缩后不用再刷旧消息；store 里已有压缩 entry
  return true;
},
```

压缩后**重置 `last_persisted`**：新 history 里的 system 摘要不是 agent 写出来的消息，不能当"新消息"再 append 一遍。压缩本身已经写了一条 `compaction` entry。

`/compact` slash 走相同路径但 `force: true`。

### collectFileHints 的启发式

AgentMessage schema 当前不带 ToolResult.metadata。我用 content + tool name 做启发式：

```ts
if (name === "read" || name === "grep" || name === "glob" || name === "ls") read.add(path);
if (name === "write" || name === "edit") edited.add(path);
```

`extractPath` 正则找第一个像路径的串。够简单但不完美——一条 `write` 的 content 可能是 `"wrote 12 bytes"` 没路径。正经做法是把 `ToolResult.metadata` 透给 AgentMessage，本章作业留。

## 跑一跑

造一段长会话（假装 50 轮对话）：

```ts
// 或者真聊到几百轮，等自动压缩弹 "[compact] 自动压缩已触发。"
```

手动触发：

```
> /compact
[compact] 52 → 9 messages
> 继续刚才的活
（模型基于摘要继续，记得用户目标）
```

看磁盘：

```bash
jq -c 'select(.kind=="compaction") | {ts, dropped: .dropped_range, files: (.read_files+.edited_files|length)}' \
  ~/.mini-agent/sessions/<id>.jsonl
```

```json
{"ts":1718003600000,"dropped":["m_...01","m_...43"],"files":6}
```

测试：

```bash
bun test
```

```
 106 pass
 1 skip
 0 fail
```

新增 14 个测试：`estimateTokens` 家族（6）、`shouldCompact`（3）、`collectFileHints`（1）、`compact` 往返（3，含 replay 集成校验）、`compact throws when nothing to compact`（1）。

## 坑 / 边界

1. **token 估算偏高/偏低取决于语种比例**：全英文时偏低（英文真 token 更碎）、全中文时偏高。触发阈值 0.7 已经在留空间，但如果读者跑纯英文长会话，**把 threshold 调到 0.6** 更稳
2. **摘要调用本身也花 token**：摘要请求走同一个 client，会占一次 API 调用配额与 token 预算。别把触发阈值调得过低（<0.5），否则天天在摘要
3. **摘要失败时**：`summarize()` 没做 retry；如果 provider 网抖，整个 turn 会抛。生产应当 catch + 回退到"保留 tail，把 head 原样截断前 N 条"
4. **tail 默认 8 是魔数**：看你的工具结果平均多大。tool 输出截断上限 32k（第 7 章），真遇到每条都顶满 8 条就是 250k token——显然炸。实战要把 `keep_tail` 做成可配，跟 `context_window` 一起
5. **fork 后压缩父链**：resume 一个 fork 子 session 时，父 session 的 compaction entry **在父 session 自己的 jsonl 里**。`resolveLineage` 会正确串起来——不需要在子 session 重复记录
6. **摘要泄露敏感信息**：如果 history 里有用户误把 API key 贴进来，LLM 摘要可能把它写进摘要里永久存档。真要防要在 summarize 前过一遍 redact；教学版不做

## 对照 pi-mono

- `packages/coding-agent/src/core/compaction/` —— pi-mono 的压缩目录。多了 streaming summary（边摘边吐增量到 UI）
- `packages/coding-agent/src/core/compaction/hints.ts` —— pi-mono 的文件 hints 更精细，区分 `read` vs `read-with-grep` vs `write` vs `edit`，摘要里直接塞路径列表
- `packages/coding-agent/src/core/compaction/tokens.ts` —— pi-mono 也是字符除法，没引 tiktoken
- `packages/ai/src/count-tokens.ts`（如有） —— pi-mono 的 AI 包里有更精确的估算方案，但未在 agent 压缩路径上启用

对照重点：pi-mono 把 hints 做进 `ToolResult.metadata` → `AgentMessage.metadata` → compaction 扫 metadata 而不是扫 content 文本。schema 上路更干净。mini-agent 为了不提前扩 schema 选了 content 启发式，是**教学**而非**优化**选择。

## 本章作业（可选）

1. 把 `ToolResult.metadata.file_read / file_written` 传到 `AgentMessage.metadata`，改写 `collectFileHints` 走 metadata 而非 content 正则
2. 给 `compact()` 加 `stream: true`：summarize 走 chatStream 并把摘要增量 yield 给 caller
3. 给 `/compact` 加参数：`/compact keep 4` 手动指定保留尾部多少条

## 章末 Checkpoint

`ch11-end` —— 压缩就位，**长会话不炸**。下一章上 hook 系统：在 tool_call 前后插入可替换的扩展点，开启"权限走插件 / 自动审计 / 自定义 entry" 等玩法。
