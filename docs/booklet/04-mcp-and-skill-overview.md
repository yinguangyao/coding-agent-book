# 第 4 章 — 工具从哪来：MCP 与 Skill 概览

> **本章不写代码**。读完它花不了多少时间，但能让你在后面读 Claude Code、pi-mono、Cline 这些真实 agent 源码时，一眼就能认出"哦，这段是 MCP 客户端 / 这段是 skill 加载器 / 这段是内置工具注册"。

## 开场问题

第 3 章我们把一个工具从头到尾走通了：工具**定义**写在 `TOOL_SPECS` 里，工具**实现**是 `executeFakeTool` 里一个 switch 分支——全都是你自己写的 TypeScript 代码，住在 agent 源码树里。这种"定义和实现都在 agent 本体里"的工具，我们叫**内置工具**（built-in tool）。

但如果你打开一个真实世界的 coding agent（比如 Claude Code 的配置文件），会看到它的工具**还有另外两种来源**：

- **MCP 服务器**——像 `@modelcontextprotocol/server-filesystem`、`@modelcontextprotocol/server-github`，在 config 里配一行，agent 启动时会拉起一个子进程和它通信
- **Skill**——一个 `SKILL.md` markdown 文件，放在 `~/.claude/skills/` 目录下，里面用自然语言写着"当用户让你做 X 时，这样做……"

> 一个做得完善的 coding agent，工具系统不是"只有内置工具"——它是**内置 + MCP + Skill 三条正交路径**，可以同时用上。

本章只回答一个问题：**这三条路径各自是什么、什么时候该用哪个**。理清楚之后，第 9 章讲 skill 加载、第 16 章讲 MCP 客户端，都会是自然的顺延。

## 先从"工具的三种来源"鸟瞰

画一张全景图：

```
           ┌─────────────────────────────────────────────────────┐
           │                       你的 agent                     │
           │                                                     │
           │   [Tool Registry] ───▶ 汇总后按 OpenAI tool 协议      │
           │        ▲  ▲  ▲          发给 LLM（第 3 章那个字段）     │
           │        │  │  │                                       │
           │    ┌───┘  │  └─────────┐                             │
           │    │      │            │                             │
           │    │      │            │                             │
           │  内置工具   MCP 客户端    Skill 加载器                 │
           │  (TS函数)   (JSON-RPC)   (读 markdown 注入 prompt)    │
           └────┼──────────┼────────────┼───────────────────────┘
                │          │            │
                │          ▼            ▼
                │     ┌─────────┐  ┌──────────────┐
                │     │ MCP srv │  │ ~/.xxx/skills│
                │     │ 子进程  │  │   *.md 文件  │
                │     └─────────┘  └──────────────┘
                │
                └───▶ 直接跑在 agent 进程里
```

上图里有个关键细节要盯住：**工具最终都汇总到同一个 Tool Registry**，然后按第 3 章学的 OpenAI `tools` 协议发给模型。**模型看到的世界永远只有一种工具**——它不知道、也不关心这个工具实际是 TS 函数、子进程里的 Python、还是从 markdown 注入的软指令。

这就是为什么我说三条路径是**正交**的：它们只影响"工具从哪来、怎么定义、怎么执行"，而**不影响模型侧的协议**——无论你怎么组合，第 3 章学的那套 `tool_calls`、`tool_call_id`、`finish_reason: "tool_calls"` 仍然是唯一的模型协议。

## 第一条：自写内置工具

就是第 3 章你做的那种。形态是一段 TypeScript：

```ts
const readTool = {
  name: "read",
  description: "读取指定路径的文件内容",
  parameters: z.object({
    path: z.string().describe("文件的绝对路径"),
  }),
  execute: async (args, ctx) => {
    const text = await Bun.file(args.path).text();
    return { content: text };
  },
};
```

**它的特征**：

- **定义和实现都在 agent 代码里**——你可以 import agent 的任何模块，拿到 session、config、logger
- **最贴 agent 内核**：权限检查、沙箱、hook、压缩统计，这些机制对内置工具是免费的
- **性能最好**：没有 IPC、没有序列化开销
- **耦合最强**：加新工具 = 改 agent 源码 = 发新版本；用户不能自己加

**什么时候用**：

- **核心 primitive**：`read` / `write` / `edit` / `bash` / `grep` / `glob`——agent 不能没有这几个，做得好坏直接决定体验
- **需要和 agent 内部机制深度耦合**的能力：权限审批 UI、token 成本追踪、session 持久化写入

本书的第 6、7 章会实现完整的内置工具集，它们走的都是这条路径。

**类比**：像一个框架的"内建函数"（比如 React 的 `useState`）——框架作者给你，你用户不太能自己加。

## 第二条：MCP 服务器

MCP = **Model Context Protocol**，Anthropic 在 2024 年底推出的开放协议。一句话：**它给"工具提供方"和"agent"之间定义了一份通用的 RPC 协议**，让两边彻底解耦。

### 工作方式

```
┌──────────────┐                                ┌──────────────────────┐
│  你的 agent   │                                │  MCP server (子进程)  │
│  (MCP client) │                                │   任何语言都行         │
│               │                                │   ─ Python            │
│               │                                │   ─ Go                │
│               │  JSON-RPC 2.0 over stdio       │   ─ TS/JS             │
│               │ ────────────────────────────▶  │                      │
│               │    ◀──── tools/list ──────     │                      │
│               │    ────── tools/call ────▶     │                      │
│               │    ◀───── result ──────        │                      │
└──────────────┘                                └──────────────────────┘
```

几个细节：

- **通信介质**：默认是 **stdio**——父进程用管道把 JSON-RPC 消息写进 server 的 stdin，从它的 stdout 读响应。也支持 WebSocket/HTTP 变体，但 stdio 最普及。
- **JSON-RPC 2.0**：比 HTTP 更简单的 RPC 协议——每个请求一行 JSON，里面有 `method`、`params`、`id`；响应也一行 JSON，带同样的 `id` 配对。你可以当它是"压缩版 HTTP"。
- **握手**：agent 启动 server 后先发 `initialize`，拿回"我支持哪些 capability"；再发 `tools/list` 拿到工具清单；需要调用时发 `tools/call`。
- **server 是独立进程**：它的崩溃不会拖垮 agent；它也看不到 agent 的内存、session、config——只看到 agent 主动通过参数传给它的东西。

### 模型视角下 MCP 和内置工具没区别

这一点**极其重要**，很多人第一次学 MCP 会绕不过来。

MCP server 给你的是"有哪些工具、每个工具的 JSON Schema 长什么样"。你的 agent 作为 MCP client 把这些工具**翻译**成 OpenAI `tools` 协议的字段，和内置工具混在一起发给模型。模型看到一张统一的工具列表，其中的 `github_create_pr` 和 `read` 对它**毫无区别**——都是一个名字 + 一份 schema。

当模型返回 `tool_calls` 要调 `github_create_pr`，agent 的 tool registry 一查："哦，这是来自 mcp/github server 的工具"，就把参数打包成 JSON-RPC `tools/call` 发给对应的子进程，拿回结果再塞成 `role: "tool"` 消息——和第 3 章的流程一模一样。

**所以**：MCP 不是"第二种 tool use 协议"。它是 agent 和工具提供方之间的协议；模型和 agent 之间依然是第 3 章那套 OpenAI 兼容 tool use。

### 特征

- **跨语言**：server 可以是 Python（社区里很多）、Go、Rust、TS——任何能读写 stdio 的语言都行
- **跨 agent 复用**：同一个 MCP server，Claude Code、Cursor、Continue、Cline、你自己的 agent 都能直接用
- **生态**：已经有几百个社区 server——filesystem、github、slack、postgres、playwright、notion、figma……
- **代价**：进程管理、IPC 开销、错误处理更复杂；权限/沙箱要在 MCP 客户端侧自己做

### 什么时候用

- 你想**复用别人写好的工具**（社区 MCP 生态已经非常成熟）
- 你想让**你的工具被其他 agent 用到**（一次实现、多处受益）
- 工具涉及的能力**不该耦合到 agent 代码里**（比如公司内部系统接口——谁都不想每家公司一个 agent 定制版本）
- 工具需要**特殊运行环境**（Python 的 pandas、一个浏览器实例、一个本地数据库驱动）——让 server 自己管环境，agent 不用背负这些依赖

**类比**：像 VS Code 的 "extension host"——编辑器定义了协议，插件作者用任意语言实现插件，编辑器通过 IPC 调起来。

第 16 章我们会从零写一个 MCP client，把外部 `@modelcontextprotocol/server-filesystem` 挂进 mini-agent。读完你会发现——它就是 stdio + JSON-RPC + 字段翻译，没有魔法。

## 第三条：Skill

Skill 是**完全不同的东西**。它**不是工具**，而是**按需加载的 prompt 包**。

### 形态

一个 skill 就是文件系统里的一个目录：

```
~/.mini-agent/skills/
  commit-message/
    SKILL.md            <-- 主文件，带 frontmatter 的 markdown
    conventional.md     <-- SKILL.md 引用的补充资料
    check.sh            <-- SKILL.md 可能让 agent 跑的脚本
```

`SKILL.md` 开头是 **YAML frontmatter**——用 `---` 包起来的元数据：

```markdown
---
name: commit-message
description: 规范化写 git commit message，遵循 Conventional Commits 规范。用户让你"commit"、"生成提交信息"、"写 commit"时应当激活。
---

# Commit Message 指令

当用户要求写 commit message 时，按以下步骤：

1. 先用内置 `bash` 工具跑 `git diff --cached`，看本次改了什么
2. 按 `<type>(<scope>): <summary>` 格式写标题，type 必须是 feat/fix/refactor/chore/docs/test 之一
3. 如果需要详细规则，用 `read` 工具读本目录的 `conventional.md`
4. ……
```

### 运作方式

Skill 的激活是**两阶段**的，这是它最巧妙的地方：

**阶段 1：启动时注入"目录"**

agent 启动时扫描 skill 目录，把每个 skill 的 `name` + `description` 汇总成一个列表（不是全文！），以一段 XML 风格的文本注入到 system prompt：

```
<available_skills>
  <skill name="commit-message">规范化写 git commit message，遵循 Conventional Commits 规范。用户让你 "commit"、"生成提交信息"、"写 commit" 时应当激活。</skill>
  <skill name="pr-review">…</skill>
  <skill name="refactor-guide">…</skill>
</available_skills>

当某个 skill 的 description 与当前任务相关时，调用内置 read 工具读取对应 SKILL.md 获取详细指令。
```

**阶段 2：模型按需"打开"**

模型看到目录里某个 skill 相关，就**主动调用 `read` 工具**读取 `SKILL.md` 的完整内容——这是一次普通的内置工具调用。读完后，SKILL.md 里那段详细指令就进了对话上下文，模型接着按它干活。如果 SKILL.md 里说"详细规则见 conventional.md"，模型会再调一次 `read`。

**关键心智**：skill **没有运行时**。它就是一些 markdown 文件；真正跑东西靠的是**内置工具**（`read` / `bash` / `write`）。SKILL.md 里写的"跑 git diff"其实是让模型调 `bash` 工具去跑——skill 本身**一行可执行代码都不含**。

### 为什么要有 skill

你可能想："这些指令直接写进 system prompt 不就行了？"

三条反驳：

1. **token 成本**：全写进 system prompt，每个请求都要付这段 token 钱。10 个 skill 每个 200 行，system prompt 就两千多行，模型还没看到你的问题就"吃饱了"。skill 的两阶段机制让只有相关那个 skill 的全文进上下文。
2. **上下文干扰**：塞太多指令进 system，模型容易被不相关的规则绊到（比如"写 commit"的规则影响到一次"重构"任务）。按需加载更干净。
3. **用户友好**：用 markdown 写"给 agent 的专业知识"，普通产品经理、架构师都能参与，不用改 agent 代码。

### 特征

- **形态**：markdown + frontmatter，**不含任何可执行代码**
- **没有沙箱**的概念——skill 自己跑不了任何东西，所有副作用都经由内置工具发生（内置工具自己有沙箱）
- **激活靠语义**：模型读 description 判断要不要用；**你不能强制**模型用某个 skill
- **跨 agent 复用**：同一份 skill 目录，任何支持 Skill 规范的 agent 都能读

### 什么时候用

- 你想把某类任务的**最佳实践**沉淀下来，而不想扩一个新的**可执行**工具
- 你需要在不同项目/场景下**注入不同的规则集**（在 repo 里放 `.skills/` 就能让 agent 在这个项目采用本项目规则）
- 你想把"给 agent 的专业知识"和"agent 核心代码"解耦，让产品人、架构师也能写

**类比**：像 `.editorconfig` / `.cursorrules` / `CLAUDE.md`——一份放进仓库的"本项目如何做事"的说明，只不过 skill 的激活更精细（按需加载而不是全量注入）。

第 9 章我们会实现 skill 加载器：扫目录、解析 frontmatter、拼 system prompt 片段——整个机制用不到 200 行。

## 三条路径的对照表

| 维度 | 内置工具 | MCP server | Skill |
|---|---|---|---|
| 形态 | TypeScript 函数 | 独立子进程（任何语言） | markdown 文件 |
| 装载时机 | agent 编译打包 | agent 启动时拉起 | agent 启动时扫描 + 模型按需 read |
| 协议 | agent 内部 API | JSON-RPC 2.0 over stdio | 纯文本注入 system prompt |
| 模型视角 | 一个工具（OpenAI tool 协议） | 一个工具（OpenAI tool 协议） | system prompt 里的一条说明 |
| 能执行副作用吗 | 能 | 能 | **不能**（靠内置工具间接执行） |
| 复用性 | 仅本 agent | 跨 agent（所有支持 MCP 的） | 跨 agent（所有支持 Skill 规范的） |
| 解耦度 | 低 | 高 | 高 |
| 需要权限系统 | 需要 | 需要（client 侧实现） | 不需要（没有直接副作用） |
| 需要沙箱 | 按情况（bash 需要） | 按情况（server 侧也可以做） | 不需要 |
| 典型例子 | read / write / bash / grep | github / postgres / playwright | commit-message / pr-review / doc-writer |
| 谁会写 | agent 维护者 | 工具作者（第三方/社区） | 团队成员、领域专家 |

## 三者怎么协作：一个真实场景

用户说："帮我把当前改动 commit 了，然后开个 PR。"

整个过程会触发所有三条路径：

```
1. [Skill / commit-message]
   启动时已注入 system prompt 的目录：
   "commit-message：规范化写 commit message……"

2. 模型看到任务相关，调 [内置工具 / read]
   读 ~/.mini-agent/skills/commit-message/SKILL.md
   拿到完整规则进上下文

3. 模型按规则调 [内置工具 / bash]
   执行 git diff --cached，看改动

4. 模型按格式生成 commit 信息，调 [内置工具 / bash]
   执行 git commit -m "feat(api): ..."

5. 模型调 [MCP 工具 / github_create_pr]
   —— 这是 @modelcontextprotocol/server-github 提供的
   —— config 里配了一行，启动时 agent 作为 MCP client 拉起这个 server
   参数：{ title, body, head, base }
   server 内部调 GitHub API，返回 PR URL
```

五步里 skill、内置工具、MCP 工具各司其职：

- skill 告诉模型"做这类任务有什么规则"
- 内置工具负责本地文件/命令的副作用
- MCP 工具负责远端系统（GitHub）的副作用

**三条路径正交、互不取代**。再强调一遍：模型看到的"工具"对它是一张统一的列表——它不关心内置还是 MCP，也不关心激活它的是 skill 还是用户原话。

## 在本书里的分工

| 章 | 主题 | 涉及的路径 | 产出 |
|---|---|---|---|
| 3 | Tool use 协议 | 内置工具 | 假 `get_weather` |
| **4** | **本章：三条路径概览** | 全部 | 心智模型 |
| 6 | Read / Write / Edit | 内置工具 | 文件工具 |
| 7 | Bash / Grep / Glob / Ls | 内置工具 | 命令与搜索工具 |
| 9 | 系统 Prompt & Skill 加载 | **Skill** | skill 扫描器 + system prompt 拼装 |
| 16（进阶） | MCP 客户端 | **MCP** | stdio + JSON-RPC 客户端，挂载第三方 server |

主线（ch1–ch13）只需要内置工具 + skill 就能做出一个完整可用的 coding agent。MCP 在进阶章（ch14+）才展开——因为它需要你先理解 tool registry、权限、沙箱的设计，放到后面学事半功倍。

如果你赶时间只想跟到 ch13 结束，skill 会在 ch9 顺手做掉，MCP 先空着；等你之后想挂 GitHub / Postgres / 浏览器自动化这类集成时再回来啃 ch16。

## 常见误解澄清

- **"MCP 会取代 OpenAI tool use"** —— 不会。MCP 解决的是"工具从哪来"，tool use 解决的是"模型怎么调工具"。两者在不同层，永远共存。
- **"Skill 是另一种 MCP"** —— 不是。Skill 本身不跑任何代码，没有协议层，只是一段被注入 prompt 的 markdown。
- **"内置工具低级，MCP 高级，应该尽量用 MCP"** —— 相反。核心 primitive（read/write/bash）用内置最合理：性能好、和沙箱/权限/压缩集成度高。MCP 适合扩展性工具、跨系统集成。
- **"Skill 可以替代工具"** —— 不行。Skill 只改变模型行为，不能真的读文件、发 HTTP——那些必须通过工具。你可以把 skill 想成"给模型的额外说明书"。

## 本章没有 checkpoint

本章不碰代码，也没有 `ch04-end` tag。你只需要记住三件事：

1. 工具的三种来源：**内置 / MCP / Skill**，互相正交，可以同时用
2. 模型看到的只有"工具"这一个统一抽象，不区分来源
3. skill 不是工具，是 prompt 包；它靠内置工具间接产生副作用

下一章（第 5 章）开始写正式的 **agent loop**——把第 3 章手写的那个 5 步 for 循环抽象成一个能接权限、事件、hook、异常处理的真正骨架。整本小册的主线骨架从第 5 章立起来。

## 对照 pi-mono

- `packages/coding-agent/src/core/tools/` —— 内置工具（read/write/edit/bash/grep/glob/ls 等）
- `packages/coding-agent/src/core/skills.ts` —— skill 加载；**本书第 9 章的对照学习对象**
- pi-mono 本体暂未内置 MCP 客户端，社区有扩展方案；**本书第 16 章的 MCP 实现可以直接视作给 pi-mono 加 MCP 支持的参考**

对照重点：

- pi-mono 的工具注册表（`tool-registry.ts`）是一个统一入口——无论内置还是未来的 MCP 来源，都从这里注册、再喂给 provider。我们第 5、6 章搭自己的 registry 时思路一致。
- pi-mono 的 `skills.ts` 做的事与本书第 9 章几乎同形：扫目录、解析 frontmatter、生成 system prompt 片段。阅读时建议打开两个文件对照。

读完本章，你应该能**看图说话**：给你一段 Claude Code / pi-mono 的源码，指出哪段是 tool registry、哪段是 MCP client、哪段是 skill loader，以及它们怎么汇到同一个 `tools: [...]` 字段发给模型。
