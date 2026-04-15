# coding-agent-book

从零实现 Coding Agent 的中文小册与示例代码仓库。完整说明见 [docs/booklet/README.md](docs/booklet/README.md)。

## 小册目录

### 主线（第 0–13 章）

| 章 | 标题 | 链接 |
|---|------|------|
| 第 0 章 | 前言 & 环境准备 | [00-preface.md](docs/booklet/00-preface.md) |
| 第 1 章 | 第一次调 Ark：从 HTTP 到 SDK | [01-first-call.md](docs/booklet/01-first-call.md) |
| 第 2 章 | 流式输出：SSE 与 async iterator | [02-streaming.md](docs/booklet/02-streaming.md) |
| 第 3 章 | Tool Use 原理 | [03-tool-use.md](docs/booklet/03-tool-use.md) |
| 第 4 章 | 工具从哪来：MCP 与 Skill 概览 | [04-mcp-and-skill-overview.md](docs/booklet/04-mcp-and-skill-overview.md) |
| 第 5 章 | Agent Loop 骨架 | [05-agent-loop.md](docs/booklet/05-agent-loop.md) |
| 第 6 章 | 工具 I：Read / Write / Edit | [06-tools-read-write-edit.md](docs/booklet/06-tools-read-write-edit.md) |
| 第 7 章 | 工具 II：Bash / Grep / Glob / Ls + 权限确认 | [07-tools-bash-grep-glob-ls.md](docs/booklet/07-tools-bash-grep-glob-ls.md) |
| 第 8 章 | 沙箱 | [08-sandbox.md](docs/booklet/08-sandbox.md) |
| 第 9 章 | 系统 Prompt & 上下文组装（含 Skill 加载） | [09-system-prompt-and-skill.md](docs/booklet/09-system-prompt-and-skill.md) |
| 第 10 章 | 会话持久化：JSONL + resume + fork | [10-session-persistence.md](docs/booklet/10-session-persistence.md) |
| 第 11 章 | 上下文压缩 | [11-compaction.md](docs/booklet/11-compaction.md) |
| 第 12 章 | Hook & 扩展系统 | [12-hooks.md](docs/booklet/12-hooks.md) |
| 第 13 章 | Slash 命令 + 配置 + 可发布 CLI | [13-distribution.md](docs/booklet/13-distribution.md) |

### 进阶（第 14–16 章，相互独立）

| 章 | 标题 | 链接 |
|---|------|------|
| 第 14 章 | TUI | [14-tui.md](docs/booklet/advanced/14-tui.md) |
| 第 15 章 | Subagent | [15-subagent.md](docs/booklet/advanced/15-subagent.md) |
| 第 16 章 | MCP 客户端实现 | [16-mcp.md](docs/booklet/advanced/16-mcp.md) |

### 附录

| 附录 | 标题 | 链接 |
|------|------|------|
| 附录 A | pi-mono 对照表 | [appendix-a-pimono-map.md](docs/booklet/appendix-a-pimono-map.md) |
| 附录 B | 坑总结 | [appendix-b-pitfalls.md](docs/booklet/appendix-b-pitfalls.md) |

### 维护用文档（非正文章节）

- [Git Tag / 分支索引](docs/booklet/_tags.md)
- [Test Matrix](docs/booklet/_test-matrix.md)
- [章节模板](docs/booklet/_template.md)
