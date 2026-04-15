# 第 4 章 — 工具从哪来：MCP 与 Skill 概览

> **这一章是唯一不写代码的章节**。花 10 分钟把三个词的边界彻底搞清楚，后面读任何 agent 源码都顺畅得多。

## 开场问题

第 3 章我们把工具"定义在代码里、实现在代码里"——`get_weather` 是我们自己写的 TS 函数，塞在 `cli.ts` 里。这种工具叫**内置工具**（built-in），主线后面的 `read` / `write` / `bash` 等全是这种。

但内置工具只是工具的**一种**来源。实际上一个成熟 coding agent 的工具系统有三条完全不同的路径：

1. **自写内置工具** — 第 3、6、7 章
2. **MCP 服务器** — 第 16 章（进阶）
3. **Skill** — 第 9 章

如果你读别人家的 agent 源码（Claude Code、pi-mono、Continue、Cline……），看到这三个词会眼花。**它们不是三选一，而是三个正交维度**，一个 agent 可以同时用上。

本章只回答一个问题：**它们各自是什么、什么时候该用哪个**。

## 第一条：自写内置工具

就是第 3 章你刚做的那种。

```ts
const tool = {
  name: "read",
  description: "读取文件内容",
  parameters: z.object({ path: z.string() }),
  execute: async (args) => ({ content: await Bun.file(args.path).text() }),
};
```

**特征**：

- 工具定义和实现都在 agent 自己的代码里
- 能直接访问 agent 的所有上下文（session、config、hooks）
- 性能最好、调试最方便
- **耦合最强**：加新工具要改 agent 源码、重新发版

**什么时候用**：

- 核心 primitive：文件读写、命令执行、搜索——这些 agent 不能没有
- 和 agent 其他部分（权限、沙箱、压缩）需要深度集成的能力

## 第二条：MCP 服务器

MCP = **Model Context Protocol**，Anthropic 2024 年底推出的开放协议。它把"工具提供方"和"agent"彻底解耦。

**运作方式**：

```
┌─────────────┐   JSON-RPC over stdio   ┌──────────────────────┐
│  mini-agent │  ←─────────────────────→ │  MCP server (子进程)  │
│  (client)   │                          │  - Postgres 查询      │
└─────────────┘                          │  - Jira 创建票        │
                                         │  - 浏览器自动化        │
                                         └──────────────────────┘
```

MCP server 是独立进程（npm 包、Docker 容器、或本地可执行）。agent 启动时把它拉起来，用标准协议握手（`initialize` → `tools/list` → `tools/call`）。

**特征**：

- 完全解耦：MCP server 可以用任何语言写，任何人都能发布到 npm
- 协议标准化：同一个 MCP server 能给 Claude Code、Cursor、pi-mono、mini-agent 一起用
- 生态红利：已经有几百个社区 server（filesystem、github、slack、postgres、figma……）
- **代价**：协议层开销、进程管理、错误更复杂

**什么时候用**：

- 你想用别人已经写好的工具（社区 MCP server 应有尽有）
- 你想把你的工具集让其他 agent 用（一份实现，多处受益）
- 工具的实现不该耦合到 agent 代码里（比如公司内部系统的集成）

**关键误解**：MCP 不是"第二种 tool use 协议"。模型看到的仍然是 OpenAI `tool_calls` / Anthropic `tool_use`。MCP 只管 agent 和 server 之间怎么通信；agent 和模型之间什么都没变。

## 第三条：Skill

Skill 来自 [Agent Skills 规范](https://agentskills.io)，Anthropic、Cursor 等主推。它是一个**完全不同的东西**——不是工具，是**按需加载的 prompt 包**。

**一个 Skill 长这样**：

```
~/.mini-agent/skills/
  commit-message/
    SKILL.md      <-- 包含 frontmatter + 指令
    example.md    <-- 被 SKILL.md 引用的补充资料
```

`SKILL.md` 开头：

```markdown
---
name: commit-message
description: 规范化写 git commit message，遵循 Conventional Commits
---

当用户要求写 commit message 时：
1. 先 `git diff --cached` 看改了什么
2. 按 `<type>(<scope>): <summary>` 格式写
3. type 必须是 feat/fix/refactor/chore/docs 之一
4. ...
```

**运作方式**：

- agent 启动时扫描 skill 目录，把**描述**汇总进 system prompt（XML 块）
- 模型看到描述，觉得相关时**自己决定** `read` 那个 SKILL.md 把完整指令拉进上下文
- SKILL.md 可以引用 bash 脚本、示例文件——通过**内置工具**（read、bash）使用，而不是自己执行

**特征**：

- 不含可执行代码：就是带 frontmatter 的 markdown
- **没有沙箱** 也没有"运行时"概念——skill 本身跑不了任何东西
- 激活机制是语义：模型看 description 决定用不用
- 用户友好：非技术人员也能写

**什么时候用**：

- 你想把某类任务的"最佳实践"沉淀下来，而不想再扩一个工具
- 你需要在不同项目/不同场景下注入不同的指令集
- 你想把"给 agent 的专业知识"和"agent 的核心代码"解耦

**关键误解**：Skill ≠ MCP。Skill 是纯文本、只影响 system prompt；MCP 是可执行、提供实际工具。一个 skill 经常会**让模型使用** MCP 工具或内置工具，但 skill 本身不执行任何东西。

## 三条路径的对照表

| | 内置工具 | MCP server | Skill |
|---|---|---|---|
| 形态 | TypeScript 函数 | 独立进程（任何语言） | markdown 文件 |
| 协议 | agent 内部 API | JSON-RPC over stdio/HTTP | agent 内部 prompt 注入 |
| 模型视角 | 看到一个工具 | 看到一个工具 | 看到 system prompt 里的说明 |
| 复用性 | 同 agent 内部 | 跨 agent | 跨 agent（只要支持 Skill 规范） |
| 解耦度 | 低 | 高 | 高 |
| 能做的事 | 任何事 | 任何事（server 能做的） | 只影响模型行为 |
| 需要权限系统吗 | 需要 | 需要 | 不需要（没有副作用） |
| 需要沙箱吗 | 看情况（bash 需要） | 看情况 | 不需要 |

## 三者怎么协作

一个真实场景：用户说"帮我把这次改动 commit 了"。

```
1. [Skill: commit-message] 在 system prompt 里告诉模型:
   "用户让你 commit 时，要先读 SKILL.md 拉完整规则。"

2. 模型调 read 工具（内置）读 SKILL.md。

3. 模型调 bash 工具（内置）跑 git diff --cached。

4. 模型调 mcp__github__create_pr（MCP 提供的）发 PR。
   —— 这个 MCP server 是 `@modelcontextprotocol/server-github`，
       你在 config 里配了一行就有。
```

四条调用，三条路径都用到，互不冲突。

## 在小册里的分工

| 章 | 主题 | 涉及路径 |
|---|---|---|
| 3 | Tool use 协议 | 内置工具 |
| 4 | **本章** | 三者概览 |
| 6 | Read / Write / Edit | 内置工具 |
| 7 | Bash / Grep / Glob / Ls | 内置工具 |
| 9 | 系统 Prompt & Skill 加载 | **Skill 实现** |
| 16（进阶） | MCP 客户端 | **MCP 实现** |

如果你赶时间只想做到 ch13 主线收尾，skill 在 ch9 会顺手做完，MCP 就放着——后续想用 GitHub / Postgres / 文件系统这类集成时再回来翻 ch16。

## 本章不需要 checkpoint

没代码变更，也就没有 `ch04-end` tag。下一章开始我们把第 3 章手写的 tool 循环抽象成正式的 **agent loop**——主线的骨架就立起来了。

## 对照 pi-mono

- `packages/coding-agent/src/core/tools/` —— 内置工具
- `packages/coding-agent/src/core/skills.ts` —— Skill 加载实现（本书第 9 章对照学习对象）
- pi-mono 本体暂未内置 MCP 客户端，社区有扩展方案；本书第 16 章的 MCP 实现可视作给 pi-mono 类 agent 加 MCP 支持的参考
