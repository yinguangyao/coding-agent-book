# 第 0 章 — 前言 & 环境准备

## 开场问题

这本小册不会教你"什么是大模型"。它回答一个更具体的问题：

> 一个能读你代码、改你代码、跑你命令、记得你上下文的命令行 AI 助手，背后到底是一段什么样的程序？

读完主线 13 章，你会得到一个叫 `mini-agent` 的 CLI。它是你自己写的，没有奇迹，没有黑盒；它能帮你日常改代码，也能作为你后续做更大 agent 产品的起点。

本章不涉及代码，只做两件事：让你确认自己是这本书的目标读者、把环境准备齐。

## 这本小册面向谁

你应该符合下面这份画像：

- 有 **1–2 年以上**的前后端开发经验
- 熟 TypeScript、`async/await`、HTTP 的基本概念
- **没写过 LLM 应用**：没调过 `tool_use`、没实现过 SSE 流式、没手写过 agent 循环
- 想**自己动手做一个**，而不是跑别人的框架

如果你已经用 LangChain / LlamaIndex 做过 agent，直接读附录 A（对照阅读 pi-mono）可能更划算。本书前 3 章会展开讲 LLM API 基础，对你来说是冗余的。

## 它不教什么

- **不教任何大模型原理**：Transformer、训练、微调都不讲
- **不讲提示词工程**：系统 prompt 会出现，但不会有"prompt 技巧 50 条"
- **不覆盖所有 provider**：全程只用火山引擎 Ark（OpenAI 兼容协议），不比较 Anthropic 原生协议
- **不做框架**：不会抽象到"一行配置接入任何 agent"那种层次，宁可代码啰嗦也要让你看清楚每一步

## 最终产物

跑起来是这样：

```
$ mini-agent
> 帮我修 src/parser.ts 里那个 off-by-one bug
[读 src/parser.ts]
[改 src/parser.ts 第 42 行]
[跑 bun test src/parser.test.ts]
搞定。offset 应该是 start，不是 start + 1。测试全绿。
> /compact
[压缩了 12 条消息，节省了 8k token]
> /exit
```

具体能力：

- 多轮对话 + 流式输出
- 7 个内置工具：`read` / `write` / `edit` / `bash` / `grep` / `glob` / `ls`
- 每次写文件或执行命令前弹权限确认
- Bash 默认走沙箱
- 会话以 JSONL 持久化，可 `--resume`，可 `/fork`
- 上下文逼近窗口时自动压缩
- 可用 skill（markdown 指令包）扩能力
- 可写 hook 在工具调用前后插入自定义逻辑
- 配置文件里换模型，不动代码
- `bun build --compile` 打包成单文件可执行

进阶三章（14–16）分别加上 TUI、Subagent、MCP 客户端，按兴趣读。

## 环境准备

需要这些东西：

### 1. Bun（≥ 1.1）

```bash
curl -fsSL https://bun.sh/install | bash
# 重开终端，或者 source ~/.zshrc / ~/.bashrc
bun --version
```

如果你装过 Node，不用卸载——Bun 可以共存。

> **为什么用 Bun？** 内置 shell、fetch、SQLite、测试、打包，省掉 `ts-node + vitest + tsup` 一大摊子。本书与 pi-mono 保持一致，便于后续对照阅读。

### 2. 火山引擎 Ark API key

国内直连，**不用翻墙**，新号有免费额度。

1. 访问 [console.volcengine.com/ark](https://console.volcengine.com/ark) 注册/登录
2. 开通"方舟大模型服务"
3. 在"API Key 管理"创建一个 key
4. 记下来，后面放进 `.env`

本书默认模型是 `doubao-seed-1-6-250615`。如果它被下架，或你想用 DeepSeek-V3、Kimi 之类的，后面会教你改配置——不改代码。

### 3. 系统

- **macOS** 或 **Linux**（含 WSL）：一级支持
- **Windows 原生**：主线代码应该能跑，但沙箱那一章只覆盖 macOS 和 Linux

### 4. 可选：`ripgrep`

第 7 章的 `grep` 工具会优先调 `rg`，没装也有 fallback，但装了更快：

```bash
brew install ripgrep     # macOS
sudo apt install ripgrep # Debian/Ubuntu
```

## 拿到示例代码

```bash
git clone <pi-mono-repo-url>
cd pi-mono/examples/mini-agent
bun install
```

示例代码从一个空 stub 开始，跟着每一章长出来。

## 怎么用 git tag 跟着走

每一章末尾对应一个 git tag：`ch00-end` / `ch01-end` / … / `ch13-end`，外加三个进阶分支。如果你在第 N 章跟做卡住了，可以：

```bash
git stash                    # 保存你自己的改动
git checkout ch0N-end        # 切到该章末尾的参考实现
# 对比、学习
git checkout -                # 切回
git stash pop                # 恢复自己的改动
```

这是救生索，也是参考答案——不用觉得切了 tag 就是"作弊"。

## 本章 checkpoint：跑通 stub

确认环境没问题：

```bash
cd examples/mini-agent
bun run start
```

应该看到：

```
mini-agent 0.1.0-ch00
环境就绪。请继续阅读第 1 章开始接入 Ark。
```

跑一下测试：

```bash
bun test
```

期望：

```
 2 pass
 0 fail
```

看到这两个输出，就可以翻第 1 章了。

## 本章 git tag

`ch00-end`——一个最小的 stub + 共享类型、配置 schema、测试 fixture 已就位，下一章开始接第一次 Ark 调用。

## 对照 pi-mono

pi-mono 是本书反复对照的工业级 coding agent，源码在仓库根目录的 `packages/` 下。几个关键位置：

- `packages/agent/src/` — 与模型无关的 agent loop（对应本书第 5、12 章）
- `packages/coding-agent/src/core/` — 工具、会话、skill、压缩（第 6–11 章）
- `packages/ai/src/providers/` — 多 provider 适配层（本书只做其中 OpenAI 兼容一种）

pi-mono 的复杂度是生产级的——多 provider、多运行模式、扩展系统 25+ 事件、TUI。我们从零做一个"够用、能看懂"的简化版，每一章末尾都会指回 pi-mono 对应文件，帮你把脑中的概念落到工业代码上。
