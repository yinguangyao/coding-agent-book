# 第 10 章 — 会话持久化：JSONL + resume + fork

## 开场问题

到第 9 章，你的 mini-agent 已经能对话、跑工具、有 skill、每轮还带着精心组装的 system prompt。但它还有个要命的问题：**一关终端全没了**。

想象一个真实的使用场景：你昨晚让 agent 帮你 review 了半个模块，跑了 20 条对话，批了 10 次写入权限；今天早上想接着来——对不起，什么都没留下，得从头再讲一遍"那个 bash.ts 里的超时逻辑是谁写的？"。

> 怎么把会话**写到磁盘**？怎么**从昨晚停下那一刻继续**（`--resume`）？怎么在**不破坏原会话**的前提下"从某条消息分叉再试一条路"（`fork`）？

本章给出答案：把 agent loop 产生的每条消息落成 **append-only JSONL**，同时实现 resume / list / fork 三种能力。做完之后你会发现——**磁盘文件里每一行就是一条可 `jq` / `grep` 的会话事件**，这种"所见即所存"的设计对教学和排错都无可替代。

## 原理

### 为什么选 JSONL，不选 SQLite 或一个大 JSON

这是本章第一个关键决策。我们权衡了三种方案：

| 方案 | 每轮追加写 | 崩溃安全 | 人类可读 | 教学成本 |
|---|---|---|---|---|
| 一个大 JSON 文件 | **要重写全文件** | 写一半坏掉整档 | ✓ | 每次都 parse 整个 |
| SQLite（Bun 内建） | ✓（一条 INSERT） | ✓ | ✗（要 tool 打开） | schema + 迁移 |
| **JSONL** | **✓（append 一行）** | **尾行坏了只丢尾行** | ✓（`jq` / `tail -f` 直接看） | 零 |

**JSONL（JSON Lines）**是一种把多条 JSON 记录**每条一行**的格式，官方叫 ndjson。每行就是一个独立、完整的 JSON 对象：

```
{"kind":"message","ts":1,"msg":{...}}
{"kind":"message","ts":2,"msg":{...}}
{"kind":"fork","ts":3,...}
```

三个决定性好处：

1. **追加写是原子的**：一次 `appendFileSync(file, line + "\n")` 往文件尾部写一行，不 seek、不覆盖。
2. **崩溃安全天生**：写一半挂了，坏的只是最后一行——解析时 `try { JSON.parse } catch { 丢 }` 就恢复了。
3. **`tail -f` 能看 agent 实时说话**：你开第二个终端 `tail -f ~/.mini-agent/sessions/*.jsonl | jq .` 就能看到另一个终端的 agent 在吐什么。这个教学价值无可替代——你**真的看见**了会话的物理存在。

SQLite 的能力其实更强（索引、事务、WAL），但 schema + 迁移对读者是负担；我们要把重点放在"**会话状态怎么建模**"，不是"怎么和数据库搏斗"。

### 文件布局

```
~/.mini-agent/
  sessions/
    s_20260414103000_ab12.jsonl     ← 主数据：append-only
    s_20260414103000_ab12.jsonl.lock ← 写锁（advisory）
    s_20260414120000_cd34.jsonl
    ...
    index.json                       ← 元信息索引：派生数据
```

- `<session-id>.jsonl` 是**真源**——任何时候把 index.json 删掉，都能从这些文件重建出来
- `<session-id>.jsonl.lock` 是写锁伴随文件（下面讲）
- `index.json` 是**派生索引**，只是为了让 `--list` 不用每次都扫全部 JSONL

**session-id 长这样：`s_20260414103000_ab12`**——`s_` 前缀 + 14 位时间戳（YYYYMMDDhhmmss）+ 下划线 + 4 位 base36 随机。两个好处：

- `ls` 目录就是时间序（前缀字典序 == 时间序）——省一次 `sort`
- 同一毫秒起两个 agent 撞的概率极低（36^4 ≈ 167 万种随机）

### Entry 的 `kind` 字段——discriminated union 心智

每行 JSONL 都是一个 **SessionEntry**。我们约定它是 5 种形态之一，用 `kind` 字段区分：

```ts
export type SessionEntry =
  | { kind: "message";      ts: number; msg: AgentMessage }
  | { kind: "model_change"; ts: number; from: string; to: string }
  | { kind: "compaction";   ts: number; summary: string;
                            read_files: string[]; edited_files: string[];
                            dropped_range: [string, string] }
  | { kind: "fork";         ts: number; parent_session_id: string;
                            fork_at_message_id: string }
  | { kind: "custom";       ts: number; name: string; data: unknown };
```

这是 TypeScript 里的 **discriminated union**（标签联合）——每个成员都有一个共同字段 `kind`，取值不同就是不同形状。TypeScript 能**根据 `kind` 的值自动收窄类型**：

```ts
function handle(e: SessionEntry) {
  if (e.kind === "message") {
    e.msg.id;        // ✓ 这里 TS 知道一定有 msg 字段
  } else if (e.kind === "fork") {
    e.parent_session_id;   // ✓ TS 知道一定有 parent_session_id
    e.msg;                 // ✗ 编译错：fork 没 msg
  }
}
```

为什么每种 kind 独立一个形状，而不是"一个 Entry 接口塞所有字段、用 null 占位"？因为**形状必须跟着语义走**：`message` 和 `fork` 根本是两种事件，凑一起会让类型签名谎话连篇（所有字段都得可选，编码时谁都不敢相信谁）。

#### 5 种 kind 各自干什么

- **`message`**：最常见的一种，包一条 `AgentMessage`（第 1 章那个 id/role/content/ts 的结构）。每条 user / assistant / tool / system 消息最终都变成一条 `message` entry 落盘。
- **`model_change`**：用户在会话中切了模型（`/model deepseek-v3`）。不进 history，但 replay 时记录"从这条之后用新模型"。
- **`compaction`**：第 11 章要写——当 context 太长，把前面一大段消息摘要成一条，`compaction` entry 记下"摘要内容 + 被替换的消息 id 区间"。
- **`fork`**：**只出现在子 session 文件的第一条**，记"我是从哪个父 session 的哪条消息分叉来的"。
- **`custom`**：第 12 章的 hook / 扩展自由写事件的地方——名字 + 任意 JSON 数据。不影响 agent 逻辑，纯观测用。

**未知 kind 怎么办**？读者**直接忽略**，不报错。这是**前向兼容**的关键：将来我们加第 6 种 kind，老版本 mini-agent 读老会话（带新 entry）也不会炸。

### Append-only 的好处再具体点

agentLoop 每产生一条消息就 `store.append({ kind: "message", ... })`。这意味着：

1. **永远不改已写数据**：过去的 entry 不删不改。session 的真实历史 = 所有 entry 顺序排布。
2. **崩溃时最坏只丢最后一行**：假设进程在 `appendFileSync` 写到一半被 `kill -9`，磁盘上可能多出半行 `{"kind":"message","ts":2,"ms`——没闭合。下次读时 `JSON.parse` 抛异常，我们 catch 后丢掉，其他行原封不动。
3. **`JSON.stringify` 默认会把字符串里的 `\n` 转义成 `"\\n"`**。所以 `content: "hi\nthere"` 写出来是 `{"content":"hi\\nthere"}` 一行，**不会破坏"一行一条"的约定**。这件事务必记牢——如果你将来自己加字段，千万不要手动拼字符串绕过 stringify。

### Advisory Lock——为什么要 / 怎么做

单进程 CLI 一般用不上锁。但万一用户在两个终端里对同一个 session 调 `--resume`（或者第 13 章我们 daemon 化后多进程跑），**同时 append** 就可能串行化失败——一条 entry 写到一半被打断，另一条插进来。

所以我们加一个 **advisory lock**（建议性锁）。实现极简：

```ts
function acquireLock(file: string): void {
  const lock = `${file}.lock`;
  if (existsSync(lock)) {
    const age = Date.now() - statSync(lock).mtimeMs;
    if (age > 10 * 60 * 1000) unlinkSync(lock);   // 残留：清理
    else throw new Error("session file busy");    // 真有另一边在写：让你知道
  }
  writeFileSync(lock, String(process.pid));       // 占位
}
```

"**Advisory**"的意思是：这个锁只对**检查它的代码**有约束。别人用 `echo >> file.jsonl` 绕开我们的代码，锁拦不住他——但我们知道**唯一写文件的路径是 `SessionStore.append`**，它自己检查锁，所以够用。

`lock 文件 mtime > 10 分钟就视为残留`：因为我们假设没有一次合法 append 会超过 10 分钟（上锁→写一行→解锁，正常毫秒级）。超过就是前一次进程崩了没来得及 release，清掉。

> 生产环境想要更硬的锁？`proper-lockfile` / `fs.flock`（需要 node 原生）/ 或者干脆用 SQLite 的内置锁。本章保持教学简单。

### Index.json——派生索引

`--list` 命令要回答"我有哪些 session，每个的标题、最后更新时间、用的什么模型"。直接扫目录打开每个 JSONL 取第一条消息也能做到，但会话一多就慢（500 个文件全 open/parse）。

所以维护一个 `index.json`：

```json
{
  "version": 1,
  "sessions": {
    "s_20260414103000_ab12": {
      "id": "s_20260414103000_ab12",
      "created_at": 1718000000000,
      "updated_at": 1718003600000,
      "title": "帮我看下 src/tools/bash.ts 怎么实现的",
      "model": "doubao-seed-1-6-250615"
    }
  }
}
```

**关键心智**：**index.json 是派生数据**，真源是所有的 `.jsonl`。丢了怎么办？调 `rebuildIndex()`——扫目录、读每个 JSONL 的首条 + 尾条重建。所以：

- **不加锁**：丢了能重建，不值得引入另一层复杂度
- **容错读**：`version` 不对 / 格式坏掉 → 返回空索引，不抛
- **写的代价**：每次 `upsertIndex` 都把整个 JSON 刷盘（500 条也才几十 KB，一次写完毕），不增量

### Resume = 把 JSONL 重放成 history

`--resume <id>` 的意思是"从 `<id>.jsonl` 恢复 `history: AgentMessage[]`，然后接着走 agent loop"。重放规则：

```
逐条扫 entries：
  kind === "message"      → push 到 history
  kind === "model_change" → 记下当前模型（不进 history）
  kind === "compaction"   → 被 drop 的消息区间用一条 system 摘要代替
  kind === "fork"         → 跳过（lineage 已经在上层处理了）
  kind === "custom"       → 跳过
  未知 kind                → 跳过
```

**一个关键点：重放出来的 system 摘要消息不再写回磁盘**。它是重放产物；compaction entry 本身就是"这段被摘要了"的永久记录。

另一个关键点（呼应第 9 章）：**resume 不重放 system prompt**。system 是每轮重拼的产物——`cwd` 可能变了、当前时间肯定变了、skill 列表可能加了几个。所以 resume 只恢复 `history`，system 靠下一章要讲的 `build_system_prompt()` 重新拼一遍。这就是第 9 章把 "**system 消息不进 history**" 强调成设计原则的原因——它在今天就派上用场了。

### Fork = 只写"指向父亲"的一条 entry

**用户的直觉**：fork 就是把父 session 文件的前 N 条复制到新文件里，然后从那儿继续写。

**我们不这么做**，原因：

- **磁盘翻倍**：每次 fork 都复制一次历史。fork 套 fork 就指数爆炸。
- **一致性痛**：父 session 万一以后还能被修复 / 重写（极端情况），子 session 已经复制的那份就不同步了。

**正确做法**：子 session 的**第一条 entry 永远是 `kind: "fork"`**，只记：

```json
{
  "kind": "fork",
  "ts": 1718100000000,
  "parent_session_id": "s_parent",
  "fork_at_message_id": "m_42"
}
```

重放时，`resolveLineage(child_id)` 递归回去：

```
打开子 session 文件
读第一条 entry
if 是 fork:
    resolveLineage(父 session)   ← 递归
    把父 entries 截到 fork_at_message_id（含）
    接上子 session 剩下的 entries
else:
    直接返回子 entries（这是根 session）
```

递归天然支持 fork of fork of fork——每层自己解决到哪儿切就行。**不复制数据、不同步数据、永远一条真源**。这种设计和 Git 的 commit DAG 思路同源（一个 commit 只记 "我父亲是谁"，不复制父树）。

### 崩溃恢复的两种场景

1. **进程被 `kill -9` / 断电**：最后一行可能写一半。`parseSessionText` 里 `try { JSON.parse } catch {}` 丢掉。其他行完整。
2. **写锁持有时崩了**：`.lock` 文件残留磁盘。下次启动 `acquireLock` 看 mtime > 10min 清理。

两种都用"append-only + 丢坏行 + lock 自清"这一套简单规则兜底。**不引入 WAL、不引入临时文件 rename**——教学代码力求读者一眼看懂。

## 最小实现

新增 4 个文件，改 1 个：

```
src/session/store.ts    ← append + readAll + newSessionId + advisory lock
src/session/index.ts    ← index.json 读写 / upsert / rebuild
src/session/replay.ts   ← entries → history（含 compaction 替换）
src/session/fork.ts     ← 写 fork entry + resolveLineage 递归

src/cli.ts              ← --resume / --list / --session；每轮结束刷盘
```

### Step 1：`session/store.ts`——核心 append

```ts
import { appendFileSync, existsSync, mkdirSync, readFileSync,
         statSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import type { SessionEntry } from "../types";

const LOCK_STALE_MS = 10 * 60 * 1000;

export class SessionStore {
  private readonly file: string;

  constructor(public readonly session_id: string, dir: string) {
    mkdirSync(dir, { recursive: true });                      // (1)
    this.file = join(dir, `${session_id}.jsonl`);
  }

  append(entry: SessionEntry): void {
    acquireLock(this.file);                                   // (2)
    try {
      appendFileSync(this.file, JSON.stringify(entry) + "\n", "utf-8"); // (3)
    } finally {
      releaseLock(this.file);                                 // (4)
    }
  }

  readAll(): SessionEntry[] {
    if (!existsSync(this.file)) return [];
    return parseSessionText(readFileSync(this.file, "utf-8"));
  }
}

export function parseSessionText(text: string): SessionEntry[] {
  const out: SessionEntry[] = [];
  for (const line of text.split("\n")) {                      // (5)
    if (!line.trim()) continue;                               // 空行：跳过
    try {
      out.push(JSON.parse(line) as SessionEntry);
    } catch {
      // 崩溃时未闭合的尾行 —— 静默丢弃
    }
  }
  return out;
}

export function newSessionId(now: Date = new Date()): string {
  const ts = now.toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
  const rnd = Math.random().toString(36).slice(2, 6);
  return `s_${ts}_${rnd}`;
}
```

逐段讲：

1. **`mkdirSync(dir, { recursive: true })`**：确保 `~/.mini-agent/sessions/` 存在。`recursive: true` 相当于 `mkdir -p`——父目录不在也一路建到位。
2. **`acquireLock` 先**：往下看锁实现。
3. **`appendFileSync`**：**同步** append。为什么同步？因为我们要保证**多条 entry 按调用顺序落盘**，异步并发会乱序。agent loop 本身是串行的，同步阻塞几毫秒不心疼。
4. **`finally` 里 release**：保证哪怕 `appendFileSync` 抛异常（磁盘满、权限问题），锁也会被释放——否则下次启动要等 10 分钟超时才能写。
5. **`split("\n")` + try/catch**：按行切 + 尝试解析。空行跳过（文件末尾的 `\n` 会产生一个空字符串）；坏行 catch 掉。

**`newSessionId`** 细节：

- `new Date().toISOString()` 返回 `"2026-04-14T10:30:00.000Z"`
- `.replace(/[-:TZ.]/g, "")` 去掉所有分隔符 → `"20260414103000000"`
- `.slice(0, 14)` 取前 14 位（秒级精度）→ `"20260414103000"`
- 随机后缀 `Math.random().toString(36).slice(2, 6)` 产生 4 位 base36（数字 + 小写字母）

**`acquireLock` / `releaseLock`** 实现：

```ts
function acquireLock(file: string): void {
  const lock = `${file}.lock`;
  if (existsSync(lock)) {
    const age = Date.now() - statSync(lock).mtimeMs;
    if (age > LOCK_STALE_MS) {
      try { unlinkSync(lock); } catch {}              // 清残留
    } else {
      throw new Error(`session file busy: lock held at ${lock}`);
    }
  }
  writeFileSync(lock, String(process.pid));
}

function releaseLock(file: string): void {
  try { unlinkSync(`${file}.lock`); } catch {}        // 双重保险：即使 release 时文件已不在也不抛
}
```

写 PID 进 lock 文件是**调试友好**：你能 `cat file.lock` 看到"是谁持有这个锁"，真要强制清理也有依据。

### Step 2：`session/replay.ts`——两趟扫描

replay 里最麻烦的是 `compaction` 的处理——它记了"这些消息 id 被摘要替代了"，重放时要**把被替换区间跳掉、在原位插一条 system 摘要**。

实现策略是**两趟扫**：

```ts
export function replay(entries: SessionEntry[]): ReplayResult {
  // 第一趟：建立"起点 id → compaction"映射
  const insertion_points = new Map<string, Compaction>();
  for (const e of entries) {
    if (e.kind === "compaction") {
      insertion_points.set(e.dropped_range[0], {
        summary: e.summary,
        read_files: e.read_files,
        edited_files: e.edited_files,
        from_id: e.dropped_range[0],
        to_id: e.dropped_range[1],
      });
    }
  }

  // 第二趟：按顺序重放
  const out: AgentMessage[] = [];
  let last_model: string | undefined;
  let suppress_until: string | null = null;          // (A) 压制开关

  for (const e of entries) {
    if (e.kind === "message") {
      const id = e.msg.id;
      if (suppress_until) {
        if (id === suppress_until) suppress_until = null;   // (B) 区间末尾：关闭
        continue;                                           // 区间内部所有消息都跳过
      }
      const c = insertion_points.get(id);
      if (c) {
        // 命中被压制区间的起点：先插摘要，然后进入压制态
        out.push({
          id: `${id}_compact`,
          role: "system",
          content: formatCompactionSummary(c),
          ts: e.ts,
        });
        if (c.from_id !== c.to_id) suppress_until = c.to_id;    // (C)
        continue;
      }
      out.push(e.msg);
    } else if (e.kind === "model_change") {
      last_model = e.to;
    }
    // compaction / fork / custom / 未知：不进 history
  }

  return { messages: out, last_model };
}
```

关键三处：

- **(A) `suppress_until`**：一个迷你状态机——null 表示"正常放行"，非 null 表示"正在吃被压制区间，吃到这个 id 为止"。
- **(B) 关闭条件**：当前消息 id 等于 `suppress_until` 时说明区间结束，置回 null。注意是**先判断再跳过**——这条 id 本身也是区间内最后一条，也要跳过。
- **(C) 单条压制退化情形**：如果 `from_id === to_id`，说明被摘要的区间只有一条消息。这时插完摘要不用进压制态——`suppress_until` 保持 null，下条消息直接放行。

`formatCompactionSummary` 只是把摘要、读过的文件、改过的文件拼成一段 XML-ish 块，让模型一眼看出这不是用户说的话：

```
<compacted_context>
<summary>
recent_read: /x.ts, /y.ts
recent_edited: /z.ts
</compacted_context>
```

### Step 3：`session/fork.ts`——forkSession + resolveLineage

```ts
export function forkSession(opts: ForkOptions): { session_id: string } {
  const dir = opts.dir ?? getSessionsDir();
  const parent_path = sessionFilePath(opts.parent_session_id, dir);
  if (!existsSync(parent_path)) {
    throw new Error(`parent session not found: ${opts.parent_session_id}`);
  }

  // 校验 fork 点真在父 session 里——否则悄悄生成一个死链
  const parent_entries = parseSessionText(readFileSync(parent_path, "utf-8"));
  const hit = parent_entries.some(
    (e) => e.kind === "message" && e.msg.id === opts.fork_at_message_id
  );
  if (!hit) {
    throw new Error(`fork_at_message_id ${opts.fork_at_message_id} not in ${opts.parent_session_id}`);
  }

  const new_id = opts.new_session_id ?? newSessionId(opts.now);
  const store = new SessionStore(new_id, dir);
  store.append({
    kind: "fork",
    ts: (opts.now ?? new Date()).getTime(),
    parent_session_id: opts.parent_session_id,
    fork_at_message_id: opts.fork_at_message_id,
  });

  return { session_id: new_id };
}
```

特别注意**校验 fork 点存在**——否则你可能生出一条指向不存在消息的 fork，replay 时截不到对点，一路吃到父 session 末尾，默默出错。**这种"失败要大声"的习惯在持久化代码里极其重要**。

`resolveLineage` 递归组合 entry 流：

```ts
export function resolveLineage(session_id: string, dir: string): SessionEntry[] {
  const file = sessionFilePath(session_id, dir);
  if (!existsSync(file)) throw new Error(`session not found: ${session_id}`);
  const own = parseSessionText(readFileSync(file, "utf-8"));

  const first = own[0];
  if (!first || first.kind !== "fork") return own;       // 根 session

  const parent_entries = resolveLineage(first.parent_session_id, dir);  // ← 递归
  const cut: SessionEntry[] = [];
  for (const e of parent_entries) {
    cut.push(e);
    if (e.kind === "message" && e.msg.id === first.fork_at_message_id) break;
  }
  return [...cut, ...own.slice(1)];   // 自己的 fork 头不要，后面的全要
}
```

递归的**底部保证**：只要最终沿着 `parent_session_id` 能走到一个**第一条不是 fork** 的根 session，递归就终止。所有 session 的第一条要么是 fork（子），要么是 message（根）——不会 bottom-less。

### Step 4：`cli.ts` 持久化时机

```ts
const store = new SessionStore(session_id);
let last_persisted = history.length;    // resume 时 history 已有内容，只 append 新增

const persistNew = (): void => {
  for (let i = last_persisted; i < history.length; i++) {
    const msg = history[i]!;
    store.append({ kind: "message", ts: msg.ts, msg });

    // 顺手维护索引：第一条 user 消息当 title
    if (msg.role === "user" && typeof msg.content === "string") {
      upsertIndex(session_id, { title: msg.content.slice(0, 80), model });
    }
  }
  last_persisted = history.length;
};

// 在 turn_end 事件后调用 + exit 时兜底调一次
agentLoop.on("turn_end", persistNew);
process.on("exit", persistNew);
```

为什么在 `turn_end` 而不是 `message_complete`？批量 append 一次性更原子，少走几次锁。如果中间挂了最坏丢掉当前这一 turn 的内部消息——**从用户视角看就是"我刚问的那句没保存"**，符合直觉，比"保存了一半"好调试得多。

## 跑一跑

```bash
# 第一次用
bun run src/cli.ts
mini-agent 0.1.0-ch10
session: s_20260414103000_ab12          ← 新生成的 id
> 帮我看下 src/tools/bash.ts 怎么实现的
... 一通对话 ...
> /exit
```

看看磁盘落了什么：

```bash
ls ~/.mini-agent/sessions/
index.json
s_20260414103000_ab12.jsonl

cat ~/.mini-agent/sessions/s_20260414103000_ab12.jsonl | jq .kind | sort | uniq -c
   6 "message"

# 最原始的样子：每行一个 JSON 对象
head -2 ~/.mini-agent/sessions/s_20260414103000_ab12.jsonl
{"kind":"message","ts":1718000000000,"msg":{"id":"m_1","role":"user","content":"帮我看下 src/tools/bash.ts 怎么实现的","ts":1718000000000}}
{"kind":"message","ts":1718000000100,"msg":{"id":"m_2","role":"assistant","content":"好的，让我先读一下这个文件...","ts":1718000000100}}
```

列所有历史：

```bash
bun run src/cli.ts --list
s_20260414103000_ab12  2026-04-14T10:30:00Z  "帮我看下 src/tools/bash.ts 怎么实现的"
```

恢复：

```bash
bun run src/cli.ts --resume s_20260414103000_ab12
resumed: s_20260414103000_ab12 (6 messages)
mini-agent 0.1.0-ch10
session: s_20260414103000_ab12
> 好，现在把刚才那个 fallback 去掉
```

注意 session id 没变——继续往同一个 JSONL 尾部 append。

试试 fork：

```
> /fork m_3
forked: s_20260414120500_cd34 (parent: s_20260414103000_ab12 at m_3)
> 换个思路，从重构的角度看这段代码
```

子 session 磁盘文件：

```bash
cat ~/.mini-agent/sessions/s_20260414120500_cd34.jsonl
{"kind":"fork","ts":1718020000000,"parent_session_id":"s_20260414103000_ab12","fork_at_message_id":"m_3"}
{"kind":"message","ts":1718020000100,"msg":{"id":"m_1","role":"user","content":"换个思路，从重构的角度看这段代码","ts":1718020000100}}
```

只有**一条 fork 头 + 子会话自己新增的消息**，父会话内容一行都不复制。`resolveLineage` 在 resume 时自动把父 session 到 m_3 的部分接上。

跑测试：

```bash
bun test
```

```
 92 pass
 1 skip
 0 fail
```

新增 11 个：

- `SessionStore`（4）：append 不破行 / readAll 丢崩溃尾行 / 未知 kind 透传 / sessionId 时间序
- `replay`（4）：message 进 / custom 和 model_change 不进 / compaction 替换区间 / 单条 compaction
- `forkSession + resolveLineage`（3）：写 fork 头 / 拒绝非法 fork 点 / child replay 包父到 fork 点

## 坑 / 边界

1. **advisory lock 骗不过刻意不看的进程**。`echo '...' >> file.jsonl` 绕过我们代码，锁检测不到。教学实现就这水平；生产上换 `proper-lockfile` / SQLite WAL / `fs.flock`。
2. **`JSON.stringify` 会吃掉 `undefined` 字段**。比如 `{ tool_calls: undefined }` 序列化后字段就没了，读回来也没有——下次逻辑如果依赖 `"tool_calls" in msg` 就炸。**`AgentMessage` 所有可选字段都用 `?`（而不是写 `| undefined`），调用方习惯 `msg.tool_calls ?? []`，就没事**。
3. **session id 不是 UUID**。用时间戳前缀牺牲了些碰撞空间换 `ls` 可读。同一毫秒内两个 agent 同时启动会撞（概率极低，4 位 base36 ≈ 167 万种随机）。真要更硬就加到 6 位。
4. **compaction 的 dropped_range 靠消息 id 锚定**。如果 id 重复出现（理论不该——第 11 章保证生成的 id 唯一；但 fork 后消息 id 理论上可能和父链撞），replay 会在第一次命中时触发压制，后续就不准了。第 11 章讲 compact 时会再强调"全局唯一 id"的生成策略。
5. **index.json 会无限增长**。500 条 session 还好，5000 条该考虑**按月分片**。本章不解决，留作业。
6. **resume 不重放 system prompt**——这是设计。第 9 章 `build_system_prompt` 启动时重新拼，cwd / time / skill 列表天然带上最新状态。这是为什么我们坚持"system 不进 history"。
7. **文件编码 UTF-8**：读写都用 utf-8。中文内容放心写，`JSON.stringify` 默认会保留原字符（不 escape 成 `\uXXXX`）。

## 对照 pi-mono

- `packages/coding-agent/src/core/session-manager.ts` —— pi-mono 同样 JSONL 落盘，entry schema 有更多字段（plan / todo / usage）
- `packages/coding-agent/src/core/session-replay.ts` —— pi-mono 的 replay 支持从任意 message_id 开始重放（我们只支持从头），以便 TUI 滚动历史
- `packages/coding-agent/src/core/sessions/index.ts` —— pi-mono 索引支持分页 + tag 字段

对照重点：**pi-mono 的 entry 是开放集合**（任意 kind 随时加），契约是"保证 kind + ts、其他字段宽松"；mini-agent 锁定 5 种 kind + 未知透传。小册的教学意图是讲**为什么要向前兼容（未知 kind 忽略）**，具体字段按读者需求自己加。

## 本章作业（可选）

1. 给 `--list` 加 `--limit N` / `--since DATE` / `--grep KEYWORD` 过滤。
2. 实现 `mini-agent repair-index`——扫目录所有 `.jsonl`，重建 `index.json`（`rebuildIndex()` 已写好，只差 CLI 入口）。
3. **观察题**：跑着 agent，另一个终端开 `tail -f ~/.mini-agent/sessions/<id>.jsonl | jq .`，感受一下 append-only 的"实时流"美学。
4. **挑战题**：按月分片 `index.json`——比如 `index-2026-04.json`、`index-2026-05.json`，`listSessions` 合并多文件。什么时候值得这么做？估计一下你自己的场景到多少条会变慢。

## 章末 Checkpoint

`ch10-end` —— 会话落盘 + resume + fork 就位。你现在理解了：

- **JSONL vs SQLite vs 一个大 JSON** 的权衡，以及为什么 JSONL 对教学特别合适
- **`<session-id>.jsonl` 的布局**：append-only、一行一 entry、`<id>.jsonl.lock` 边车写锁
- **SessionEntry 是 discriminated union**：5 种 kind（message / model_change / compaction / fork / custom），未知 kind 透传以保证前向兼容
- **崩溃只丢尾行**：`try JSON.parse catch 丢`
- **advisory lock 的边界**：同进程守约就够、mtime > 10min 清残留
- **Resume = 重放 history**，不重放 system prompt（第 9 章已埋点）
- **Fork 不复制数据**，只写一条"parent + fork_at"的 fork 头；`resolveLineage` 递归串联父链
- **index.json 是派生索引**，丢了能从 JSONL 重建

下一章做**上下文压缩（compaction）**——会话长到快撞 token 上限时，把老消息摘要成一条。这一章你已经看到了 `compaction` entry 类型和 replay 的替换逻辑，下一章给它加生产者（"什么时候触发、怎么写 prompt 让模型做摘要"）。
