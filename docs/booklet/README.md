# 从零实现一个 Coding Agent

一本教你用 TypeScript + Bun 从零造一个能日常使用的命令行 coding agent 的中文小册。读完你会拥有一个名叫 `mini-agent` 的 CLI，它能读写你的代码、跑命令、压缩上下文、持久化会话，并支持 slash 命令、skill、hook 扩展。

## 这本小册写给谁

- 有 1–2 年前后端开发经验
- 熟 TypeScript / async-await / HTTP
- **没写过 LLM 应用**：没调过 tool use、没做过流式、没实现过 agent 循环
- 想自己动手做一个、而不只是读懂一个

如果你已经写过成熟 agent，[`附录 A`](./appendix-a-pimono-map.md) 会更适合你入手。

## 小册 + 示例代码双产物

- **文档**：你正在看的 `docs/booklet/`，16 章正文 + 2 附录
- **示例代码**：`examples/mini-agent/`，一个独立的 Bun 项目，与章节一一对应
- **学习方式**：每章结束都有一个 git tag（`ch01-end`、`ch02-end` …）。跟做卡住时 `git checkout ch0X-end` 可以拿到该章末尾的完整参考代码

## 目录

### 主线（读完即拥有完整可用的 mini-agent）

- 第 0 章 — [前言 & 环境准备](./00-preface.md)- 第 1 章 — [第一次调 Ark：从 HTTP 到 SDK](./01-first-call.md)- 第 2 章 — [流式输出：SSE 与 async iterator](./02-streaming.md)- 第 3 章 — [Tool Use 原理](./03-tool-use.md)- 第 4 章 — [工具从哪来：MCP 与 Skill 概览](./04-mcp-and-skill-overview.md)- 第 5 章 — [Agent Loop 骨架](./05-agent-loop.md)- 第 6 章 — [工具 I：Read / Write / Edit](./06-tools-read-write-edit.md)- 第 7 章 — [工具 II：Bash / Grep / Glob / Ls + 权限确认](./07-tools-bash-grep-glob-ls.md)- 第 8 章 — [沙箱](./08-sandbox.md)- 第 9 章 — [系统 Prompt & 上下文组装（含 Skill 加载）](./09-system-prompt-and-skill.md)- 第 10 章 — [会话持久化：JSONL + resume + fork](./10-session-persistence.md)- 第 11 章 — [上下文压缩（Compaction）](./11-compaction.md)- 第 12 章 — [Hook & 扩展系统](./12-hooks.md)- 第 13 章 — [Slash commands + 可发布 CLI](./13-distribution.md)
### 进阶（按兴趣挑读，三章相互独立）

- 第 14 章 — [TUI](./advanced/14-tui.md)- 第 15 章 — [Subagent](./advanced/15-subagent.md)- 第 16 章 — [MCP 客户端实现](./advanced/16-mcp.md)
### 附录

- 附录 A — [对照阅读：pi-mono 源码定位表](./appendix-a-pimono-map.md)- 附录 B — [常见坑](./appendix-b-pitfalls.md)
## 推荐阅读路径

- **最快上手（半天）**：第 0、1、2、5 章 —— 拿到一个会流式输出 + 跑 tool 的 demo
- **一个周末**：第 0–6 章 —— `mini-agent` 已经能读写文件，能解决真问题
- **一个月，玩透主线**：第 0–13 章 —— 拿到日常可用的 CLI（`mini-agent -p "..."`）
- **想读懂 pi-mono**：主线 + 附录 A（对照表）+ 附录 B（坑总结）
- **想加 TUI / Subagent / MCP**：主线后挑一个进阶章独立分支做

## 前置

- [Bun](https://bun.sh/) ≥ 1.1
- 一个火山引擎 [Ark](https://console.volcengine.com/ark) API key（国内直连、无需翻墙）
- macOS 或 Linux（含 WSL）终端

完整环境设置走第 0 章。
