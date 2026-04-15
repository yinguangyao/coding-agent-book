# 第 11 章 — 上下文压缩：让长会话不爆

## 开场问题

到第 10 章，mini-agent 已经可以落盘、可以 `--resume` 接着昨天继续。但你真聊起来会发现一件很烦人的事：**聊一两个小时就挂了**。挂的方式不是崩，而是 Ark 开始返错误：

```
Ark 400: This model's maximum context length is 131072 tokens,
         however you requested 145203 tokens. Please reduce the length...
```

翻译过来：模型每次能看的"记忆空间"是有上限的。你这次请求里塞的 messages 算出来比上限还长，服务端直接拒绝。

> 怎么在不丢关键信息（用户目标、刚改过哪些文件、还没做完的事）的前提下，**把老对话揉成一小段**，腾出位置继续聊？

本章我们做一件事：**当历史超过上下文窗口 70% 时，自动让 LLM 给前面那堆消息写一段摘要，把原消息替换成这段摘要**。这样 messages 数组瞬间瘦一大圈，agent 继续跑。

## 原理

### 什么是 context window

先把这个词讲透，后面所有设计都围绕它。

**Context window**（上下文窗口）就是**一次请求里，你发给模型的 messages 总长度上限**。这个"长度"不按字符算，按 **token** 算（下一节讲）。每个模型都有自己的上限，常见的几个：

| 模型 | context window |
|---|---|
| `doubao-seed-1-6-250615` | 约 128k token |
| `deepseek-chat` | 约 128k |
| `gpt-4o` | 128k |
| `claude-sonnet-4.5` | 200k |

超过就 400 错——不是警告，是硬拒绝。

**重要心智**：context window 是**输入 + 输出共享**的预算。你发 120k 进去，模型最多只能输出 8k；发 130k 就直接被拒。所以你不能"发满"，得给输出留位置。

你可以把它类比成**函数的栈帧**：栈帧容量是固定的，你塞进去的局部变量太多就 stack overflow。context window 就是对话的栈帧。

### 什么是 token

Token 不是字符也不是单词，是**子词单元**（subword unit）。模型训练时用 BPE / SentencePiece 这类算法，把文本切成一堆"既不太大也不太小"的片段，每个片段编一个 id，这个 id 就是一个 token。

非要给个类比的话：token 就像**偏旁部首**——"好"这个字在不同 tokenizer 里可能是 1 个 token，也可能拆成 2 个；"hello" 通常是 1 个，"hello world" 通常是 2 个（包含前面那个空格）。

经验估算（误差 ±15-30%，够用）：

- **英文/代码**：3-4 个字符 ≈ 1 个 token。`hello world` 大约 2 token。
- **中文**：1 个汉字 ≈ 1.5-2 个 token。不是 1:1——很多常用字在 tokenizer 里仍是 2 个 token。
- **JSON / 符号多的文本**：比纯文本更碎，同字符数 token 更多。

实际要精确算得用各家模型的 tokenizer（OpenAI 是 `tiktoken`，Claude 是另一个），但这些库有二进制依赖、安装麻烦，**我们只用估算触发压缩**，不做计费账本，粗一点完全够。

### 启发式估算公式的来源

我们的公式（`src/session/tokens.ts`）：

```ts
token ≈ CJK字符数 / 1.5 + 其他字符数 / 3
```

- `CJK / 1.5`：每个中日韩字符按 0.67 token 估算。实际上常用字约 1-2 token，取中间偏低值。为什么偏低？因为 CJK 正则只匹配汉字假名等，不含中文标点，中文文本里这些标点按 "其他" 算（/3），两项叠加比较接近真实值。
- `其他 / 3`：英文/代码/标点平均 3 字符/token。这个值对代码偏保守（代码常常 4 char/token），对英文散文偏激进（散文约 3.5）。

再加一点**结构税**：
- 每条 message 加 3 token（role 字段、JSON 包装、分隔符）
- 每个 tool_call 加 4 token（id / type / function 包装）

合起来的误差，对中英混合 + 代码场景通常 ±15%。**我们触发阈值设成 0.7**，就是给这个误差留了 15-20% 的安全垫——真实用量到 85% 也不至于炸。

### 什么时候压

伪代码：

```
每一轮 agent step 开始前：
  if 估算 token(history) >= context_window × 0.7:
    压缩一次
```

为什么是**每步开头检查**而不是 turn 结束后？因为**一次 agent turn 里可以跑好几个 tool_call**，每个 tool 都可能往历史里塞上万 token（一次 `grep` 命中几百行、一次 `read` 整个大文件）。等 turn 结束再压，当前这轮就可能先炸掉。步内检查能把危险拦在下一次 provider 调用之前。

为什么是 0.7？pi-mono 沿用的经验值。

- 0.5 太激进，天天在压，每次压本身还要消耗一次 API 调用。
- 0.9 太冒险，一次 tool_result 就可能把你从 0.9 冲到 1.05 爆掉。
- 0.7 留 30% 余量，对绝大多数场景够用。纯英文会话因为估算偏低，读者可以把阈值调到 0.6 更稳。

### 压缩策略：保尾不保头的反直觉

直觉做法：保留最近 N 条、丢掉最老的。

**正确做法**：保留最近 N 条原文、把**前面一大段**让 LLM 摘要成一段话替换进去。

```
原 history:  [m1 m2 m3 ... m40 m41 m42 m43 m44 m45 m46 m47 m48]
              └─────── head ──────┘ └──────── tail ─────────┘
                     压成 summary        保留原文

压后 history: [summary m41 m42 m43 m44 m45 m46 m47 m48]
```

几个关键点：

1. **末尾不压**。模型生成下一条响应时最依赖**最近的上下文**——尤其是"上一条 tool_result"。你把末尾那条 tool 输出揉成"读了一下 package.json"，模型下轮看不到具体字段就会再 `read` 一遍。默认保 8 条 ≈ 2-3 个完整 "user → assistant → tool_call → tool_result" 轮次。

2. **摘要让 LLM 写，不要启发式写**。你写 `"最近改了 3 个文件"`这种模板，丢失的是"为什么要改"这种意图信息。LLM 摘要时自己会保留"用户的目标"+"已完成"+"待办"三样关键信息。

3. **第一条 user 往往是任务目标**——摘要 prompt 里要显式提醒模型保留它。否则模型可能因为"最老 = 最不相关"丢掉它，agent 继续跑后就完全不记得自己该干什么。

### 结构化文件 hints

光有自由文本摘要还不够。想象摘要里写着：

> 用户想给 bash 工具加重试机制，我读了 bash.ts、retry.ts、types.ts 并已完成修改。

模型下一轮会怎么想？"我是不是该再 read 一遍 bash.ts 确认？" → 又 read 一次，token 白白耗掉。

解决办法：在摘要**旁边**附一份**结构化清单**：

```
<compacted_context>
用户想给 bash 工具加重试机制……
recent_read: /src/bash.ts, /src/types.ts
recent_edited: /src/retry.ts, /src/bash.ts
</compacted_context>
```

`recent_read` / `recent_edited` 是两个路径列表，模型看到 "我刚读过 bash.ts" 比看到散文"我读了 bash.ts" 更直接——前者像个 state，后者像个故事。

怎么攒出这俩列表？扫压缩前那段 head，看每条 tool message：
- `name === "read" | "grep" | "glob" | "ls"` → 收进 `read_files`
- `name === "write" | "edit"` → 收进 `edited_files`

再从 tool 的 content 里用正则挑第一个看起来像路径的字符串。这是**启发式**——不完美，但够用。比如 `write` 返回 `"wrote 12 bytes"` 里没路径就漏了。真正严谨的做法（pi-mono 的做法）是给 `ToolResult.metadata` 加 `file_read` / `file_written` 字段，压缩时扫 metadata 而非 content——教学版不扩 schema，留作业。

### JSONL 怎么记录压缩

第 10 章我们立了一条契约：**session jsonl 是 append-only，不删不改**。压缩不能违反。

那压缩怎么落盘？**写一条新 entry**告诉 replay "这段请给我替换掉"：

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

字段解释：
- **`kind: "compaction"`**：第 10 章 SessionEntry 的几种之一。其他还有 `"message"` / `"tool_result"` / `"custom"` 等。
- **`ts`**：压缩那一刻的时间戳。
- **`summary`**：LLM 生成的那段文本。
- **`read_files` / `edited_files`**：上一节讲的结构化 hints。
- **`dropped_range`**：一个 `[start_id, end_id]` 的数组——告诉 replay，jsonl 里这两个 id 之间（含端点）的所有 message entry，请用一条 system 摘要替换掉。

重放协议（第 10 章 `replay()` 已经实现）遇到 compaction entry 就执行这个替换。**"压缩"语义在读那一层生效，不在写那一层**。这带来两个好处：

1. 原始 jsonl 永远不丢——你想看压前对话，把 compaction 那行注释掉再 replay 就回到压前形态。
2. `--resume` 同一个 session 不会"二次压缩"——因为 replay 后拿到的 history 已经是压后的，token 数低于阈值，不会再触发。

### `/compact` 手动触发

除了自动触发，还允许用户打 `/compact` 手动压。接口上就是给 `shouldCompact()` 传 `force: true`，跳过阈值判断直接压。

什么时候用：
- 知道接下来要做大活（一堆 read + grep），主动清出空间
- 发现模型开始重复问你已经答过的事（context 密度太高，摘要一下会好）

## 最小实现

两个新文件：

```
src/session/tokens.ts    ← estimateTokens / estimateMessageTokens / estimateHistoryTokens
src/session/compact.ts   ← shouldCompact / compact / collectFileHints
```

三个要改的地方：

```
src/agent/loop.ts        ← 新增 opts.maybe_compact?: () => Promise<boolean>
src/agent/events.ts      ← 新增 { kind: "compaction_applied" } 事件
src/cli.ts               ← 把 maybe_compact wire 起来 + 处理 /compact slash
```

### Step 1：tokens.ts 的估算函数

```ts
const CJK_REGEX = /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF]/;

export function estimateTokens(text: string | null | undefined): number {   // (1)
  if (!text) return 0;
  let cjk = 0, other = 0;
  for (const ch of text) {                                                   // (2)
    if (CJK_REGEX.test(ch)) cjk++;
    else other++;
  }
  return Math.ceil(cjk / 1.5 + other / 3);                                   // (3)
}

export function estimateMessageTokens(m: TokenizableMessage): number {
  let n = estimateTokens(m.content);
  for (const c of m.tool_calls ?? []) {
    n += estimateTokens(c.function.name);
    n += estimateTokens(c.function.arguments);
    n += 4;                                                                  // (4)
  }
  return n + 3;                                                              // (5)
}

export function estimateHistoryTokens(messages: TokenizableMessage[]): number {
  let n = 0;
  for (const m of messages) n += estimateMessageTokens(m);
  return n;
}
```

逐段看：

1. **参数允许 `null | undefined`**——因为 `LlmMessage.content` 第 1 章讲过可以是 null（模型只返 tool_calls 的情况）。空输入直接返 0。

2. **`for (const ch of text)`**——用 JS 字符串的 iterator 遍历。**不要用 `for (let i = 0; i < text.length; i++)`**：字符串 `length` 是 UTF-16 code unit 数，emoji（🎉）和某些生僻字占 2 个 code unit，普通索引会把它们拆成两个 surrogate half。iterator 按 code point 走，对 emoji / CJK / 罕见字都正确。

3. **`CJK_REGEX`** 匹配的 Unicode 块：
   - `\u3040-\u30FF`：日文平假名、片假名
   - `\u3400-\u4DBF`：CJK 扩展 A 区（生僻汉字）
   - `\u4E00-\u9FFF`：CJK 统一表意文字（常用汉字，约 2 万个）
   - `\uF900-\uFAFF`：CJK 兼容表意文字
   - `\uAC00-\uD7AF`：韩文音节
   
   这个正则**不含标点**（中文逗号句号进 other 分母 /3，这跟 tiktoken 实测表现更接近）。

4. **tool_call 每个 +4**：这是结构税——JSON 里一个 tool_call 的壳 `{"id":"...","type":"function","function":{...}}` 本身就要占几个 token。

5. **每条消息 +3**：`role` 字段 + 消息之间的分隔符。这个值是从 OpenAI 的 token counting guide 里抄的经验值。

### Step 2：compact.ts —— 阈值判断 + 摘要流程

先看阈值判断，最简单：

```ts
export function shouldCompact(history: AgentMessage[], opts: CompactOptions): boolean {
  if (opts.force) return true;                                              // (1)
  const threshold = opts.threshold ?? 0.7;
  const budget = opts.context_window * threshold;
  return estimateHistoryTokens(history) >= budget;                          // (2)
}
```

- **(1) `force: true`** 来自 `/compact` 手动触发，跳过阈值直接返 true。
- **(2)** 估算当前 history token 数，和 `context_window × 0.7` 比大小。

再看主函数 `compact()`：

```ts
export async function compact(
  history: AgentMessage[],
  client: LlmClient,
  model: string,
  opts: CompactOptions & { store?: SessionStore },
): Promise<CompactResult> {
  const keep = opts.keep_tail ?? 8;                                          // (A)
  if (history.length <= keep) {
    throw new Error(`nothing to compact: history length ${history.length} ≤ keep_tail ${keep}`);
  }

  const head = history.slice(0, history.length - keep);                      // (B)
  const tail = history.slice(history.length - keep);

  const summary = await summarize(head, client, model);                      // (C)
  const hints = collectFileHints(head);                                      // (D)

  const first_id = head[0]!.id;
  const last_id = head[head.length - 1]!.id;

  const entry: Extract<SessionEntry, { kind: "compaction" }> = {             // (E)
    kind: "compaction",
    ts: Date.now(),
    summary,
    read_files: hints.read_files,
    edited_files: hints.edited_files,
    dropped_range: [first_id, last_id],
  };

  if (opts.store) opts.store.append(entry);                                  // (F)

  const summary_msg: AgentMessage = {                                         // (G)
    id: `${first_id}_compact`,
    role: "system",
    content: formatSummary(summary, hints),
    ts: entry.ts,
  };
  return { new_history: [summary_msg, ...tail], entry };                     // (H)
}
```

逐段讲：

- **(A) `keep_tail` 默认 8**：保留最后 8 条。为什么是 8？一个典型的完整轮次是 "user → assistant → tool_call → tool_result → assistant 回答" 5 条；8 条够覆盖约 1.5 个轮次。太少丢上下文，太多压缩收益差。这个值读者完全可以调。
- **(B) 切 head / tail**：`slice(0, len - keep)` 前段，`slice(len - keep)` 后段。**head 会被摘要**，tail 原文保留。
- **(C) `await summarize()`**：下一段讲，调 LLM 生成摘要字符串。
- **(D) `collectFileHints()`**：扫 head 里的 tool message 攒路径集合。
- **(E) 构造 compaction entry**：`dropped_range` 用 `head` 的第一条和最后一条 id。这两个 id **就是 jsonl 里 message entry 的 msg.id**——replay 会用它们定位区间。
- **(F) 如果传了 store 就落盘**——测试里不传 store，纯内存跑。生产里必传。
- **(G) 合成替换用的 summary message**：
  - `role: "system"` —— 塞给模型看的"背景资料"。选 system 而不是 user，是因为它更像"给模型的指令性背景"而不是"用户又说了一句话"。
  - `id` 用 `${first_id}_compact` —— 让它可追踪，debug 时一眼看出"这条是压缩来的"。
  - `content` 用 `formatSummary()` 包一层（下面讲）。
- **(H) 返回新 history**：`[summary_msg, ...tail]`。调用方要自己把旧 history **就地替换**成这个（cli.ts 里 `history.length = 0; history.push(...r.new_history)`）。

### Step 3：formatSummary —— 把 hints 塞进摘要内容

```ts
function formatSummary(summary: string, hints: CompactionHints): string {
  const parts = ["<compacted_context>", summary.trim()];
  if (hints.read_files.length) parts.push(`recent_read: ${hints.read_files.join(", ")}`);
  if (hints.edited_files.length) parts.push(`recent_edited: ${hints.edited_files.join(", ")}`);
  parts.push("</compacted_context>");
  return parts.join("\n");
}
```

- 用 `<compacted_context>` 标签包起来——告诉模型"这一段是压缩来的背景，不是真对话"。XML 风格的 tag 是当前主流 prompt engineering 约定，模型训练时见过大量。
- `recent_read` / `recent_edited` 作为两行简单的 "key: value1, value2" 塞进去。模型看到这两行时，比看见散文"我刚读了 xxx.ts"更容易当作 state 来用。

### Step 4：summarize —— 真正调 LLM

```ts
async function summarize(head: AgentMessage[], client: LlmClient, model: string): Promise<string> {
  const transcript = head
    .map((m) => `${m.role.toUpperCase()}: ${(m.content ?? "").slice(0, 2000)}`)
    .join("\n\n");                                                           // (1)
  const res = await client.chat({
    model,
    messages: [
      {
        role: "system",
        content:
          "你是一个会话压缩助手。用中文、不超过 300 字，把下面的对话摘要成：" +
          "用户的目标、已做的决定、已读/已改的关键文件、遗留待办。直接产出摘要，不要前言。",
      },
      { role: "user", content: transcript },                                 // (2)
    ],
  });
  return res.content ?? "(empty summary)";
}
```

- **(1) `transcript` 构造**：把 head 每条 message 格式化成 `ROLE: content` 的文本段，每条 content 截 2000 字（防单条超长 tool_result 把摘要请求本身撑爆）。
- **(2) 注意这里是用 `role: "user"` 把整段 transcript 作为一条用户消息发进去**——我们是在**另起一个对话**让模型做摘要，不是把 head 原本的 message 结构再发一遍。因此 head 里的 tool_calls / tool_result 都被拍平成纯文本。

摘要本身也要一次 API 调用。这个调用的 token 花费 ≈ head 的 token 总数（input）+ 300 字摘要（output），不便宜——所以阈值不能设太低，不然天天在摘要。

### Step 5：collectFileHints 的启发式

```ts
export function collectFileHints(history: AgentMessage[]): CompactionHints {
  const read = new Set<string>();
  const edited = new Set<string>();
  for (const m of history) {
    if (m.role !== "tool") continue;                                        // (1)
    const name = m.name ?? "";                                              // (2)
    const content = m.content ?? "";
    const path = extractPath(content);                                      // (3)
    if (!path) continue;
    if (name === "read" || name === "grep" || name === "glob" || name === "ls") read.add(path);
    if (name === "write" || name === "edit") edited.add(path);
  }
  return { read_files: [...read], edited_files: [...edited] };
}

function extractPath(content: string): string | null {
  const m = content.match(/(^|\s)((?:\/|\.{0,2}\/)[\w./-]+\.[A-Za-z0-9]+)/);
  return m ? m[2]! : null;
}
```

- **(1)** 只看 tool message——user/assistant 文字里提到的路径不算"真的读/写过"。
- **(2) `m.name`**：`role: "tool"` 消息有 `name` 字段存工具名（第 3 章讲过）。
- **(3) `extractPath`** 正则找第一个像路径的字串（`/abs/path.ext` 或 `./rel/path.ext`）。取不到就跳过。这条启发式的弱点：一条 `write` 返回 `"wrote 12 bytes"` 没路径就漏了——本章作业里改进。

用 `Set` 去重：同一个文件读 3 次只记一次。

### Step 6：agent loop 里挂触发点

`src/agent/loop.ts` 里加一个可选回调：

```ts
for (let step = 0; step < MAX_STEPS; step++) {
  if (opts.maybe_compact) {                                                  // (1)
    const did = await opts.maybe_compact();
    if (did) yield { kind: "compaction_applied" };                           // (2)
  }
  // ...原本的 provider.chatStream 请求 + tool 分发...
}
```

- **(1)** `maybe_compact` 是 cli 注入的闭包（下一步讲）。**每步开头检查**，理由开头讲过了。
- **(2)** 压了就 yield 一个事件，UI 层可以打印 `[compact] 自动压缩已触发。` 提示用户"刚才 history 变短了"。

为什么把"触发条件"和"压缩动作"都丢给 cli 的闭包，而不是 loop 自己判断？因为 loop 层不知道 `context_window`（每个模型不一样）、不知道 SessionStore、不知道 history 在哪。把这些知识保留在 cli 层，loop 只负责"在正确的时机调你"。

### Step 7：cli.ts 的 wire

```ts
maybe_compact: async () => {
  if (!shouldCompact(history, { context_window })) return false;             // (1)
  const r = await compact(history, client, model, { context_window, store });
  history.length = 0;                                                        // (2)
  history.push(...r.new_history);
  last_persisted = history.length;                                           // (3)
  return true;
},
```

- **(1)** 先判阈值，不到就返 false 不干活。
- **(2) `history.length = 0; history.push(...)`**：**就地替换数组**。为什么不 `history = r.new_history`？因为 agent loop 里拿的是同一个数组引用，重新赋值只改本地变量，不影响 loop 里的那份。JS 里共享可变状态常见坑。
- **(3) 重置 `last_persisted`**：第 10 章 `persistNew()` 用 `last_persisted` 记"从第几条开始是新的、要写盘"。压缩后 history 里的 `summary_msg` 不是 agent 新产出的消息——它对应的 jsonl entry 已经是 `kind:"compaction"`，不要当 `kind:"message"` 再写一遍。重置后本轮不会再 persist 旧消息。

`/compact` slash 走相同代码路径，只是多传 `force: true`：

```ts
const r = await compact(history, client, model, { context_window, force: true, store });
```

## 跑一跑

### 观察自动触发

没法手动制造超长会话，最简单是把 `context_window` 调小——打一小段对话就触发：

```bash
# 启动时用环境变量覆盖（或直接改 cli.ts 里的 DEFAULT_CONTEXT_WINDOW）
MINI_AGENT_CONTEXT_WINDOW=500 bun run src/cli.ts

> 用 Python 写冒泡排序
（模型回一段代码）
> 改成 C
（回第二段）
> 加注释
[compact] 自动压缩已触发。
（继续回答，基于压后历史）
```

看到 `[compact]` 那行就说明阈值触发生效。

### 手动触发

```
> /compact
[compact] 23 → 9 messages
> 继续刚才那个任务
（模型基于 summary 继续，仍记得用户目标）
```

### 看落盘的 compaction entry

```bash
jq -c 'select(.kind=="compaction") | {ts, dropped: .dropped_range, files: (.read_files+.edited_files|length)}' \
  ~/.mini-agent/sessions/<your-id>.jsonl
```

输出大致：

```json
{"ts":1718003600000,"dropped":["m_...01","m_...15"],"files":6}
```

### 跑测试

```bash
bun test
```

期望：

```
 106 pass
 1 skip
 0 fail
```

本章新增 14 个测试，分布：

- `estimateTokens` 家族：空字符串 / 纯英文 / 纯中文 / 混合 / tool_calls / 多条 message 累加（6 个）
- `shouldCompact`：阈值下/上/force 三种（3 个）
- `collectFileHints`：从 tool content 正确分类 read/edited（1 个）
- `compact` 主流程：tail 保留正确 / summary_msg 含 hints / compaction entry 写进 store（3 个）
- **replay 集成**：压缩后读 jsonl 回来 history 形状正确（1 个）——这个是最关键的往返测试
- `compact` 边界：history 太短直接抛错（1 个）

## 坑 / 边界

1. **估算偏差取决于语种**。我们公式对全英文偏低、全中文偏高。纯英文长会话把阈值从 0.7 调到 0.6 更稳。给 `shouldCompact` 传 `threshold: 0.6` 即可。

2. **摘要调用本身也花 token**。别把阈值设太低（<0.5），会陷入"每轮都在摘要 + 摘要消耗 token 又触发下一轮摘要"的恶性循环。

3. **摘要失败时**会把异常抛回 agent loop，当前 turn 崩。生产级实现应该 `try/catch` 包一层，失败时回退到"保留 tail、把 head 简单丢弃前 N 条"的启发式——教学版不做，爆就爆，读者看得见。

4. **`keep_tail = 8` 是个魔数**。你的工具输出平均每条多大？第 7 章工具结果默认截到 32k——真遇到连续 8 条都顶满 32k 就是 250k token，比窗口还大，压了等于没压。实战要把 `keep_tail` 做成 config，跟 `context_window` 一起调。

5. **摘要可能泄露敏感内容**。如果 history 里有用户不小心贴进来的 API key / 私密 token，LLM 摘要可能把它原样写进 summary 里**永久存档**到 jsonl。生产要在 summarize 前过一遍 redact（正则替换 key 模式）；教学版不做。

6. **fork 后压缩父链不重复**。`resolveLineage()`（第 10 章）会把父 session 里的 compaction entry 也 replay 进来——所以 fork 出来的子 session 一开始就已经是压后状态，不需要再压一遍。如果你实现有 bug 导致"压缩两次"，症状是 summary_msg 堆了好几条 system。

## 对照 pi-mono

- `packages/coding-agent/src/core/compaction/` —— pi-mono 的压缩目录，多了 streaming summary（一边生成一边吐给 UI，用户能看到摘要逐字出现）
- `packages/coding-agent/src/core/compaction/hints.ts` —— pi-mono 的文件 hints 更细，区分 `read` vs `read-with-grep` vs `write` vs `edit` 四类，摘要里直接塞详细路径列表
- `packages/coding-agent/src/core/compaction/tokens.ts` —— pi-mono 也是字符除法、也没引 tiktoken，公式系数略微不同但思路一致

对照重点：

- **hints 的路径不同**：pi-mono 把 "文件是哪次 tool 调用碰的" 做进 `ToolResult.metadata` → `AgentMessage.metadata`，压缩时扫 metadata 字段；mini-agent 为了不扩 schema，从 content 正则提路径。pi-mono 更干净，mini-agent 更简单——这是**教学**而非**优化**选择，本章作业让你走一遍 pi-mono 的路。
- **摘要流式**：pi-mono 的 summary 是流式输出到 TUI，用户压缩时能看到"正在摘要..."的实时文字；我们用非流式的 `client.chat`，用户只能等个几秒看到 `[compact] ... messages`。
- **摘要 prompt 长度**：pi-mono 的摘要 prompt 约 1-2k 字，细分"用户目标/已完成/进行中/待办/关键文件/失败原因"等维度。我们的 prompt 3 行，够用但粗。

## 本章作业（可选）

1. 把 `ToolResult.metadata.file_read / file_written` 传到 `AgentMessage.metadata`，改写 `collectFileHints` 走 metadata 而非 content 正则。写一个新测试覆盖 `write` 工具返回 `"wrote N bytes"` 无路径的情况。
2. 给 `compact()` 加 `stream: true` 选项：内部用 `chatStream` 实现，每拿到一段 delta 就 yield 给 caller。cli.ts 里把 delta 打到 stdout，用户看到"摘要中..."实时效果。
3. 给 `/compact` 加参数：`/compact keep 4` 临时指定保留尾部 4 条而不是默认 8 条。parseSlash 已经把参数拆好了，handler 里读 `args[1]` 当数字。
4. **挑战**：实现 "compaction 失败回退"——summarize 抛错时，不直接抛给 loop，而是生成一个**启发式摘要**（用模板："已对话 N 轮，读过 x/y/z 文件，改过 a/b/c 文件"）。这让你的 agent 在 provider 不稳时也能自救。

## 章末 Checkpoint

`ch11-end` —— 压缩就位，长会话不炸。你现在理解了：

- context window 是什么、为什么会炸、每家模型上限大概多大
- token 和字符的关系、为什么要估算而不是精确算、启发式误差范围
- 0.7 触发阈值是怎么来的、阈值调高/调低的代价
- 为什么"保尾不保头"而不是反过来
- 摘要让 LLM 写、hints 用结构化格式的理由
- JSONL 用 `kind:"compaction"` entry + `dropped_range` 记录"要在 replay 时替换哪段"，原始消息永不删
- `/compact` 手动触发和自动触发共用同一代码路径，只多一个 `force: true`

下一章上 **Hook 扩展系统**——让用户不改 mini-agent 源码，就能在每次工具调用前后插自己的代码（审计 / 拦截 / 改 args / 改 result）。
