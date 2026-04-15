# 第 10 章 — 会话持久化：JSONL + resume + fork

## 开场问题

到第 9 章，mini-agent 已经能对话、跑工具、有 skill。但**一关终端全没了**：历史对话、权限偏好、刚让模型 review 过的那个文件——都要再来一遍。

> 怎么把会话落盘到不丢？怎么从昨晚停下的那一刻继续？又怎么在不破坏原会话的前提下"从这条消息分叉试另一条路"？

本章把 agent loop 产出的每条消息写成**append-only JSONL**，给出 `--resume` / `--list` / `/fork` 三个能力的地盘。

## 原理

### 为什么是 JSONL 而不是 SQLite / 一个大 JSON

三个选项排过队：

| 方案 | 追加写 | 崩溃安全 | 人类可读 | 教学友好 |
|---|---|---|---|---|
| 一个大 JSON | 要重写全文件 | 写一半崩坏 | ✓ | ✗（每次都要 parse 整个） |
| SQLite | ✓ | ✓ | ✗（要 tool） | ✗（schema + 迁移） |
| **JSONL** | ✓（append 一行） | 尾行不完整 → 扔掉 | ✓（jq 直接看）| ✓ |

选 JSONL 是读者能**用 `tail -f` 看 agent 实时吐消息**的那种直觉——这个教学价值无可替代。

### 文件约定

```
~/.mini-agent/sessions/<session-id>.jsonl
```

每行一个 JSON entry：

```json
{ "kind": "message", "ts": 1718000000000, "msg": { "id": "m_...", "role": "user", "content": "hi", "ts": 1718000000000 } }
```

5 种 `kind`：

- `message` — 最常见的，包住一条 `AgentMessage`
- `model_change` — 会话中切模型，记录 from/to
- `compaction` — 第 11 章会写：摘要 + 被删消息区间
- `fork` — 子 session 文件第一条，指向父 session
- `custom` — hook / 插件写自定义事件（第 12 章）

**向前兼容**：读到未知 `kind` 就跳过。这样未来加新 entry 类型老版本 mini-agent 也能继续读老会话。

### Append-only + advisory lock

每条 entry 用 `fs.appendFileSync` 追加，不覆盖，不 seek。保证：

1. 写一半崩了，坏的只是最后一行——`parseSessionText` 用 try/catch 丢掉
2. `JSON.stringify` 会把字符串里的 `\n` 转成 `"\\n"`，**不会破行**

锁用 `.lock` 边车文件做 advisory（教学简化；生产可换 `fs.flock` / 独占创建）：

```ts
if (existsSync(lock)) {
  const age = Date.now() - statSync(lock).mtimeMs;
  if (age > 10 * 60 * 1000) unlinkSync(lock); // 残留清理
  else throw new Error("session file busy");
}
```

不加文件锁行不行？单进程 CLI 几乎用不上——加的理由是第 13 章 daemon 化后多进程场景有 race。提前埋。

### 索引 vs 文件扫描

`--list` 如果每次都扫目录、打开每个 JSONL 取第一条消息，会话多了就慢。所以再维护一个 `index.json`：

```json
{
  "version": 1,
  "sessions": {
    "s_20260414_ab12": {
      "id": "s_20260414_ab12",
      "created_at": 1718000000000,
      "updated_at": 1718003600000,
      "title": "帮我把 ark-client 加上重试",
      "model": "doubao-seed-1-6-250615"
    }
  }
}
```

**索引是派生数据**：丢了能从 `.jsonl` 重建（`rebuildIndex()`）。所以不上锁、读写失败容忍：版本号不对 → 扔掉 → 重建。

### Resume 的重放协议

`--resume <id>` 要把磁盘的 entry 流还原成 `history: AgentMessage[]`。重放规则：

```
for each entry in jsonl:
  kind === "message"     → push msg
  kind === "model_change" → 记录当前 model，不进 history
  kind === "compaction"  → 把 dropped_range 里的 message 换成一条
                           role: "system" 的摘要临时消息
  kind === "fork"        → 外层在 replay 前已处理
  kind === "custom"      → 忽略
  未知 kind              → 忽略
```

**摘要消息不回写磁盘**——它是重放产物。`compaction` entry 本身就是"被摘要了"的永久记录。

### Fork = 只写一条"指向父亲"的 entry

读者的本能可能是"fork = 复制父 session 到这条为止"。**别复制**，理由：

- 磁盘翻倍
- 真源只有一份，子 session 重放时走父链，天然不需要同步

所以子 session 的第一条永远是：

```json
{ "kind": "fork", "ts": ..., "parent_session_id": "s_parent", "fork_at_message_id": "m_42" }
```

重放时 `resolveLineage(child_id)` 递归：

```
open child.jsonl
if first entry is fork:
  resolve parent lineage recursively
  cut parent entries up to fork_at (inclusive)
  concat child entries (skipping its own fork head)
return flat entry stream
```

递归天然支持"fork of fork"。

### 崩溃恢复的两个场景

1. **进程被 kill**：append-only 只保证"写进去的完整、没写完的丢弃"。最后一行如果是 `{"kind":"message","ts":1,"msg":{"id":"m2"`（没闭合），parseSessionText 的 try/catch 会扔掉。
2. **写 lock 持有时崩溃**：`.lock` 文件留在磁盘，下次启动看 mtime > 10min 就清理。不定 10min 也行，10 是肉眼粗略值；agent 真要写一条超过 10 分钟那本身是 bug。

## 最小实现

新文件：

```
src/session/store.ts   ← append + readAll + newSessionId
src/session/index.ts   ← index.json 读写与 upsert
src/session/replay.ts  ← entries → history
src/session/fork.ts    ← 写 fork entry + resolveLineage
```

改动：

```
src/cli.ts             ← --resume / --list / --session；每轮结束把新 message 刷盘
```

### store.ts 要点

```ts
export class SessionStore {
  append(entry: SessionEntry): void {
    acquireLock(this.file);
    try {
      appendFileSync(this.file, JSON.stringify(entry) + "\n", "utf-8");
    } finally { releaseLock(this.file); }
  }

  readAll(): SessionEntry[] {
    if (!existsSync(this.file)) return [];
    return parseSessionText(readFileSync(this.file, "utf-8"));
  }
}

export function parseSessionText(text: string): SessionEntry[] {
  const out: SessionEntry[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* 崩坏尾行：丢 */ }
  }
  return out;
}
```

`newSessionId()` 用时间戳前缀（`s_20260414_ab12`），保证目录 `ls` 即时间序。

### replay.ts 的两趟扫

第一趟扫 compaction 建插入点 map；第二趟顺序扫消息，遇到 `dropped_range` 区间：

```ts
if (insertion_points.has(id)) {
  // 在区间起点插一条 system 摘要
  out.push({ id: `${id}_compact`, role: "system", content: formatSummary(c), ts: e.ts });
  if (c.from_id !== c.to_id) suppress_until = c.to_id; // 一直吃到 to_id 为止
  continue;
}
```

`suppress_until` 是一个迷你状态机：打开 → 吃中间消息 → 到 to_id 关闭。

### fork.ts 与 resolveLineage

```ts
export function resolveLineage(session_id: string, dir): SessionEntry[] {
  const own = parseSessionText(readFileSync(sessionFilePath(session_id, dir), "utf-8"));
  const first = own[0];
  if (!first || first.kind !== "fork") return own;

  const parent = resolveLineage(first.parent_session_id, dir);
  const cut: SessionEntry[] = [];
  for (const e of parent) {
    cut.push(e);
    if (e.kind === "message" && e.msg.id === first.fork_at_message_id) break;
  }
  return [...cut, ...own.slice(1)]; // 跳过自己的 fork 头
}
```

递归但总会 bottom out（根 session 没有 fork 头）。

### cli.ts 的持久化时机

每轮 agentLoop 跑完，把新增的 `history` 条目 append：

```ts
let last_persisted = history.length;
const persistNew = () => {
  for (let i = last_persisted; i < history.length; i++) {
    const msg = history[i]!;
    store.append({ kind: "message", ts: msg.ts, msg });
    // 顺手更新索引的 title / updated_at
    if (msg.role === "user" && typeof msg.content === "string") {
      upsertIndex(session_id, { title: msg.content.slice(0, 80), model });
    }
  }
  last_persisted = history.length;
};
```

在 turn_end 后调用 + close 时兜底调用。为什么不在每个 `message_complete` 事件里调？批量 append 一次性更原子，少走锁。

## 跑一跑

```bash
# 第一次使用
bun run src/cli.ts
> 帮我看下 src/tools/bash.ts 怎么实现的
... 一通对话 ...
> /exit

# 列历史
bun run src/cli.ts --list
s_20260414_ab12  2026-04-14T10:30:00Z  "帮我看下 src/tools/bash.ts 怎么实现的"

# 恢复
bun run src/cli.ts --resume s_20260414_ab12
resumed: s_20260414_ab12 (6 messages)
mini-agent 0.1.0-ch10
session: s_20260414_ab12
...
> 好，现在把刚才那个 fallback 去掉
```

直接用 `cat` / `jq` 看文件：

```bash
cat ~/.mini-agent/sessions/s_20260414_ab12.jsonl | jq .kind | sort | uniq -c
   6 "message"
```

测试：

```bash
bun test
```

```
 92 pass
 1 skip
 0 fail
```

新增 11 个测试：`SessionStore`（4，含崩溃恢复 + 未知 kind 透传）、`replay`（4）、`forkSession + resolveLineage`（3）。

## 坑 / 边界

1. **advisory lock 骗不过另一个刻意不看的进程**：教学实现就这水平。生产换成 `node-fcntl` / `proper-lockfile` / SQLite 的文件锁
2. **JSON.stringify 不会破行，但要确保 entry 里不塞原始 Buffer / undefined**：undefined 字段会被 stringify 吃掉，下次反序列化时字段就没了；我们的 AgentMessage 所有可选字段都 nullable，没踩
3. **session id 不是 UUID**：用时间戳前缀牺牲了一点碰撞空间，换 `ls` 可读。同一毫秒内两个 agent 起来会撞，加 4 位 random 基本够用；真冲突就加到 6 位
4. **compaction 的 dropped_range 区间靠消息 id 锚定**：如果 id 出现过两次（理论不会，但 fork 乱拼可能），replay 会在第一次命中时开关压制，可能产生意外结果。第 11 章实现 compact 时会保证 id 唯一
5. **index.json 会无限增长**：500 条 session 还好，5000 条要考虑分文件。为本章不解决，作业里留一道"按月分片索引"
6. **resume 不重放 system prompt**：每次启动由第 9 章 `build_system_prompt` 重新拼装。resume 时 cwd / 时间 / skill 列表可能已变——这就是重拼的意义

## 对照 pi-mono

- `packages/coding-agent/src/core/session-manager.ts` —— pi-mono 同样 JSONL 落盘，entry schema 有更多字段（如 plan / todo）
- `packages/coding-agent/src/core/session-replay.ts` —— pi-mono 的 replay 支持从任意 message_id 开始重放（我们只支持从头），以便 TUI 滚动历史
- `packages/coding-agent/src/core/sessions/index.ts` —— pi-mono 索引带分页和 tag 字段；本章为保持简单没做

对照重点：pi-mono session entry 是**开放集合**（任意 kind 加进来），走 "保证 kind+ts，其他字段宽松" 的契约；mini-agent 锁定了 5 种 kind + unknown 透传。小册的策略是教清楚"为什么要开放 kind 集合"，具体字段按读者需求扩。

## 本章作业（可选）

1. 给 `--list` 加 `--limit N` / `--since DATE` 过滤
2. 实现 `mini-agent repair-index`：扫目录下所有 `.jsonl`，重建 `index.json`（`rebuildIndex()` 已写好，只差 CLI 入口）
3. 用 `tail -f ~/.mini-agent/sessions/<id>.jsonl | jq .` 监控另一个终端里的 agent 对话，感受一下 append-only 的爽

## 章末 Checkpoint

`ch10-end` —— 会话落盘 + resume + fork 就位。**mini-agent 终于能"第二天接着昨天"**。下一章做上下文压缩——会话长了就摘要，把老消息揉成一段 summary，把剩余 token 预算留给接下来的工作。
