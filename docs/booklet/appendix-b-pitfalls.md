# 附录 B — 坑总结

写 mini-agent 一年踩过的、读 pi-mono PR 看到的、读者反馈撞到的——按章节分类的坑表。先看症状，再看根因，最后看绕法。

## SSE 流式解析

**症状**：偶尔丢字、tool_calls 拼出来 JSON 不合法。

**根因**：HTTP/2 分包不按 `\n\n` 分界。`fetch().body.getReader()` 返回的 chunk 不一定是完整 SSE event。

**绕法**：维护一个 `buffer`，只在遇到 `\n\n` 时切；剩余部分留到下个 chunk 拼。`src/provider/stream.ts` 里 `parseSse` 就是这么写的。

## 工具幂等

**症状**：同一个 turn 模型重复调 `write`，文件被覆盖；retry 后产生重复副作用。

**根因**：**LLM 不保证幂等调用**——网络抖一下、流式断一下，模型可能补发同一个 tool_call。

**绕法**：

- 写工具记 `file_written` 元数据，下一轮 system prompt 提醒「已写入」
- Edit 工具用 `old_string` 校验，若 `old_string` 已不在文件里就 fail（pi-mono `tools/edit.ts` 这么做）
- 危险操作过 permission，让人类背书

## 并发写 session JSONL

**症状**：两个 mini-agent 进程都开着同一个 `--resume <id>`，文件交错乱码。

**根因**：append-only JSONL 没有锁；fs `appendFileSync` 在 macOS 上对同一 fd 是线程安全，但跨进程不是。

**绕法**：mini-agent 在 `SessionStore` 里加 advisory `.lock` 文件；pi-mono 用 SQLite，由数据库提供。教学目的用 advisory lock 足够；生产想严密就上 fcntl/flock。

## Token 计数误差

**症状**：触发压缩比预期早或晚 30%。

**根因**：mini-agent 用 `CJK/3 + ASCII/1.5` 启发式（`src/session/tokens.ts`），不是真实 tokenizer。

**绕法**：

- 把压缩阈值从 0.7 降到 0.6，吃误差
- 想精确就接 `tiktoken` / `js-tiktoken`，代价是 wasm 加载 ~1MB
- pi-mono 走真实 tokenizer + 缓存

## Ark / 豆包模型 tool_calls 差异

**症状**：换个模型后 tool_calls 字段名不对、没有 `id`、参数 JSON 嵌字符串。

**根因**：所谓 "OpenAI 兼容"在 tool_calls 这块各家口径有偏差——尤其 streaming delta 的字段顺序、id 是否复用、`function.arguments` 是分片还是整段。

**绕法**：在 `provider/aggregate.ts` 里写**容错聚合**：

- `id` 缺则用 index 补
- `arguments` 既支持分片拼也支持整段一次性给
- 完成判定看 `finish_reason: "tool_calls"` 而不是 chunk 终止

换一个模型先用 `tests/fixtures/` 录几条 SSE 跑 tests/provider/stream.test.ts 摸清边界。

## Bun API 破坏性变更

**症状**：升级 Bun 后 `Bun.spawn` 行为变化、`Bun.file` 异步语义微调。

**绕法**：

- `package.json` 里钉 `engines.bun >= 1.1.0` 并在 README 写明开发版本（本书随 Bun 1.3.x 验证）
- 关键 API 用最小封装隔离（`src/tools/bash.ts` 只在一处用 `Bun.spawn`）
- CI 跑 `bun --version` 显式打印

## 沙箱平台兼容性

**症状**：

- macOS 上 `sandbox-exec` 提示 deprecated 警告（仍可用，Apple 多年没下线）
- Linux 上 `bwrap` 默认没装（Ubuntu / Debian 装 `bubblewrap` 包）
- Docker 拉镜像慢；离线机器没法用

**绕法**：

- `pickSandbox()` 自动按优先级 `sandbox-exec > bwrap > docker > passthrough`
- 启动时打印实际选用的后端，让用户看见
- 提供 `--unsafe-bash` 出口，但要明显警告
- 本节坑见第 8 章详解

## CLAUDE.md 加载顺序

**症状**：项目里两层 CLAUDE.md（仓库根 + 子目录），子目录的覆盖了根目录的——**反了**。

**根因**：mini-agent v1 实现是 cwd 向上 walk，先找到的优先；但实际心智应该是**根目录是「全局」、子目录是「局部追加」**，越深的优先级**越高**。

**绕法**：第 9 章实现里特意倒序合并；如果你魔改了 `src/prompt/claude-md.ts`，记得保持「子覆盖父」。

## Skill 命名冲突

**症状**：用户目录 + 项目目录两个同名 skill，加载哪个？

**根因**：研究文档 §7 已定方案：**项目优先于用户**。但有的读者反过来想——「项目临时改，覆盖用户全局默认」是合理直觉，所以方向正确，写在文档里防误解即可。

**绕法**：`src/prompt/skill.ts` 加载顺序固定，重复时项目胜出；启动时 `console.log` 列出实际加载的那份。

## Compaction 摘要丢上下文

**症状**：压缩后模型不知道之前读过 `package.json`，又重新 read 一遍。

**根因**：摘要只记自然语言，不记**已读过哪些文件 / 已写过哪些文件**这种结构化事实。

**绕法**：第 11 章在 `compact.ts` 里从 ToolResult 里抽 `read_files` / `edited_files` 两个集合，塞进摘要消息里：

```
<context_summary>
<read>package.json src/cli.ts ...</read>
<edited>src/tools/bash.ts</edited>
...自然语言摘要...
</context_summary>
```

模型看到这个块就不会重复读。

## Hook 改 args 后 zod 校验失败

**症状**：写了个 hook 给 bash 自动追加 `--dry-run`，结果 tool 跑前报 zod 校验失败。

**根因**：hook 只改了字段名、漏了必填字段；mini-agent 的 hook pipeline 在 hook 后**再过一次 zod**——这是故意的，防止 hook 把 args 改成非法形态。

**绕法**：

- 写 hook 时 `console.log(args)` 看实际形态
- 复杂场景把要改的字段抽成单独函数测试
- pi-mono 的 hook 系统也有类似双校验

## SIGINT 在非 TTY 环境

**症状**：用 `mini-agent -p "..."` 通过管道给 stdin 时按 Ctrl-C 不灵。

**根因**：管道不是 TTY，SIGINT 走的是不同信号路径；Bun readline 在非 TTY 模式 hook 不到。

**绕法**：`-p` 模式不进 readline、不监听 SIGINT（直接退出靠 default behavior）；交互模式才装信号处理器。

## 报新坑

发现新坑欢迎追加到本文件。格式：症状 + 根因 + 绕法，三段都不省略——只写「我遇到了 X」对其他读者帮助有限。
