# 从零实现一个 Coding Agent 小册 — 设计文档

- 状态：设计已定，待用户 review
- 日期：2026-04-13
- 作者：brainstorming with Claude
- 下一步：user review → writing-plans 生成实现计划

## 1. 目标

写一本**教程风**的中文技术小册，带读者从零用 TypeScript + Bun 实现一个可日常使用的 coding agent，命名为 `mini-agent`，能力对标 pi-mono / Claude Code 的核心子集。

读完小册，读者能：

- 理解 coding agent 的核心抽象：agent loop、tool use、上下文管理
- 跑出一个自己写的 CLI agent：能读写代码、跑命令、多轮对话、持久化会话
- 看得懂 pi-mono 源码（附录对照阅读）
- 有能力基于该框架扩展自己的 agent 产品

## 2. 读者画像（α）

- 1–2 年前后端开发经验
- 熟 TypeScript / async-await / HTTP
- **没写过 LLM 应用**：不熟 tool use 协议、SSE 流式、async iterator 消费模式
- 可能没接触过 coding agent 的内部原理
- 想"动手做一个"而不是"读懂一个"

因此小册要展开讲 LLM API 基础（前 3 章），之后节奏收紧。

## 3. 技术栈

| 维度 | 选择 | 理由 |
|---|---|---|
| 语言 | TypeScript (strict) | 与 pi-mono 一致、生态成熟 |
| 运行时 | Bun | 与 pi-mono 一致；内置 shell / SQLite / 测试 / 打包 |
| LLM Provider | 火山引擎 Ark（OpenAI 兼容） | 国内免梯子、tool use 稳、拿 key 容易 |
| 默认模型 | `doubao-seed-1-6-250615` | 读者可在配置里切换 |
| Schema 校验 | `zod` | 定义工具参数、解析 LLM 输出 |
| HTTP | `fetch`（Bun 原生） | 无额外依赖 |
| 测试 | `bun test` | 内置 |
| 沙箱 | macOS `sandbox-exec` / Linux `bwrap` / Docker | 三方案对比讲解，默认推荐 Docker |

**明确不做：**
- 不接 Anthropic 原生协议
- 不做 RPC/JSON-line 接口
- 不做多 LLM provider 适配层（只做 OpenAI 兼容一种协议）
- 不做 fork tree 可视化

**主线会做：**
- Skill 系统（第 9 章，markdown prompt pack 的发现、加载、注入）
- MCP 概念介绍（第 4 章纯概念章）

**进阶篇会做（第 14–16 章，定位为"补充阅读"，读者按需看）：**
- TUI（把 readline 升级为组件化终端 UI）
- Subagent（让主 agent 能 spawn 子 agent 做隔离任务）
- MCP 客户端完整实现（协议握手、stdio 传输、接社区 server）

## 4. 最终产物形态

### 4.1 读者跑起来长这样

```bash
$ mini-agent
> 帮我修 src/parser.ts 里的 bug
[Agent 调用 Read → 分析 → Edit → Bash 跑测试 → 汇报]
> /compact
> /fork
> /model doubao-seed-1-6-250615
> exit
```

### 4.2 能力清单（第 13 章结束时）

- 多轮对话 + 流式输出
- 7 个工具：Read / Write / Edit / Bash / Grep / Glob / Ls
- 权限确认（每次工具调用前可批准/拒绝/永久放行）
- Bash 沙箱化执行
- 系统 prompt + 项目 `CLAUDE.md` 注入
- JSONL 会话持久化（`--resume`）
- 会话 fork（从任意消息分叉）
- 上下文压缩（token 超阈值自动 compact）
- Hook 机制（before/after tool call）
- Slash commands（`/model` `/compact` `/fork` `/resume` `/clear` `/help`）
- 配置文件（`~/.mini-agent/config.json`）+ 多模型切换
- 打包成单文件可执行、`bun link` 全局安装

### 4.3 明确不做（YAGNI）

- TUI（组件树、键盘绑定、主题）
- MCP 客户端
- Subagent
- RPC/JSON-line 接口
- 多 LLM provider 适配层（只做 OpenAI 兼容一种协议，通过 base URL 切换）
- Fork tree 可视化

## 5. 章节目录

| # | 章节 | 章末里程碑 | 预估字数 |
|---|---|---|---|
| 0 | 前言 & 环境准备 | Bun / TS / Ark key 就绪，跑通 hello world | 3k |
| 1 | 第一次调 Ark：从 HTTP 到 SDK | 单轮问答 CLI | 5k |
| 2 | 流式输出：SSE 与 async iterator | 打字机效果 | 5k |
| 3 | Tool Use 原理：让模型"动手"的消息协议 | 调用一个假 `get_weather` 工具 | 6k |
| **4** | **工具从哪来：MCP 与 Skill 概览**（纯概念章） | 读者建立"自写工具 / MCP / Skill"三分心智 | 5k |
| 5 | **Agent Loop 骨架**：turn-based 循环 + 事件流 | 能反复 tool-call 的最小 agent | 7k |
| 6 | 工具 I：Read / Write / Edit | 能改文件的 agent（含原子写、diff 编辑） | 7k |
| 7 | 工具 II：Bash / Grep / Glob / Ls + 权限确认 | 能跑命令、搜代码的 agent | 7k |
| 8 | 沙箱：sandbox-exec / bwrap / Docker 三方案 | 隔离的 Bash 执行 | 6k |
| 9 | 系统 Prompt & 上下文组装（含 Skill 加载） | 项目感知的 agent（读 `CLAUDE.md` + 注入 skill） | 6k |
| 10 | 会话持久化：JSONL + resume + fork | 能 `--resume` 和 `/fork` 的 agent | 6k |
| 11 | 上下文压缩（Compaction） | 长对话不炸窗口 | 6k |
| 12 | Hook & 扩展系统：before/after 工具调用 | 可插拔日志 / 审计 / 改写 | 5k |
| 13 | Slash commands + 可发布 CLI（配置、打包、全局安装） | 完整体 mini-agent 上架 | 6k |
| **14** | **进阶：TUI**（组件化终端 UI、键盘事件、增量渲染） | readline 升级为 TUI 模式 | 10k |
| **15** | **进阶：Subagent**（spawn 隔离 agent、结果回传） | 主 agent 能派发子任务 | 7k |
| **16** | **进阶：MCP 客户端实现**（协议握手、stdio 传输、工具注册） | 能用 filesystem / git 等社区 MCP server | 8k |
| 附 A | 对照阅读：pi-mono 源码定位表 | — | 2k |
| 附 B | 常见坑：流式解析、工具幂等、并发写、token 计数 | — | 2k |

**总预估 109k 字 + 代码**（正文 13 章 ≈ 79k，进阶 3 章 ≈ 25k，附录 ≈ 4k + 概念章 5k 已含入正文）。

**第 4 章特殊性：** 唯一一章不写实现代码，纯概念 + 协议流程图 + 心智模型建立。作用是让读者在动手写 agent loop 之前就知道"工具可以自写 / 可以从 MCP server 拿 / 也可以是 skill 这种 markdown 指令包"。Skill 的实现水到渠成挂在第 9 章，MCP 的完整实现放第 16 章进阶篇。

**进阶篇定位：** 第 1–13 章是主线，读完即拥有完整可用的 mini-agent（已支持 skill）。第 14–16 章是补充阅读，三章相互独立，读者按兴趣挑着看。

**设计要点：**

- **第 5 章是分水岭**：前 3 章是 LLM API 基础（α 读者必需），第 4 章建立 MCP/Skill 心智模型，第 5 章搭 agent loop 骨架，之后每章挂能力
- **沙箱紧跟 Bash 工具**（第 7 章）：工程上最合理，避免读者先玩危险命令
- **Hook 晚出场**（第 11 章）：等 7 个工具都写完，读者才体会到"为什么要可插拔"
- **第 13 章做工程化收尾**：把"能跑的脚本"变成"能发给同事用的 CLI"

## 6. 每章内部结构模板

统一节奏，避免读者疲劳：

1. **开场问题**（100–200 字）：本章要解决什么、不解决什么
2. **原理**：概念图解 + 关键协议/数据结构（α 读者需要这块厚实）
3. **最小实现**：可跑的 TS 代码，从空白到本章结束的完整代码
4. **跑一跑**：具体命令 + 预期输出
5. **坑 / 边界**：实战中会踩什么
6. **对照 pi-mono**：`packages/xxx/src/yyy.ts:行号` 指向真实实现
7. **本章作业**（可选 1–2 题）：让读者自己加小改动
8. **章末 checkpoint**：`git checkout ch0X-end` 对照完整代码

## 7. 仓库结构

### 7.1 文档位置

```
docs/booklet/
  00-preface.md
  01-first-call.md
  02-streaming.md
  03-tool-use.md
  04-mcp-and-skill-overview.md    # 纯概念章
  05-agent-loop.md
  06-tools-read-write-edit.md
  07-tools-bash-grep-glob-ls.md
  08-sandbox.md
  09-system-prompt-and-skill.md
  10-session-persistence.md
  11-compaction.md
  12-hooks.md
  13-distribution.md
  advanced/
    14-tui.md
    15-subagent.md
    16-mcp.md
  appendix-a-pimono-map.md
  appendix-b-pitfalls.md
  README.md              # 目录入口
```

### 7.2 代码位置

```
examples/mini-agent/
  src/
    provider/            # 第 1–3 章
      ark-client.ts
      types.ts
    agent/               # 第 5、12 章
      loop.ts
      events.ts
      hooks.ts
    tools/               # 第 6–8 章
      read.ts write.ts edit.ts
      bash.ts grep.ts glob.ts ls.ts
      sandbox.ts
      permission.ts
    prompt/              # 第 9 章
      system.ts
      claude-md.ts
      skill.ts            # skill 发现 + 加载 + 注入
    session/             # 第 10、11 章
      store.ts            # JSONL 读写
      fork.ts
      compact.ts
    commands/            # 第 13 章
      slash.ts
      config.ts
    tui/                 # 第 14 章（进阶）
      renderer.ts
      components/
      keys.ts
    subagent/            # 第 15 章（进阶）
      spawn.ts
    mcp/                 # 第 16 章（进阶）
      client.ts
      transport.ts
    cli.ts               # 入口
  tests/
  package.json
  README.md              # 引导读者去 docs/booklet/
```

### 7.3 Git tag 策略

每章结束打一个 tag：`ch00-end` … `ch13-end`，进阶篇 `ch14-tui-end` / `ch15-subagent-end` / `ch16-mcp-end`（独立分支，因三章相互独立、不串联）。第 4 章（纯概念章）不打 tag，因无代码变更。

- 读者卡住 → `git checkout ch05-end` 对照
- 作业参考答案 → `ch05-exercise-solved`（可选）
- 主线始终在 `main`（=最终完整状态）

**不使用 branch-per-chapter**，因为 branch 会让 `main` 落后于最新章节，维护痛苦。

## 8. 测试策略

- 每章配一组单元测试（`bun test`），覆盖本章新增能力
- 测试即"本章完成的验收标准"
- 读者不强制跟着写测试，但提供的参考代码必须测试通过
- **不引入 mock LLM**：provider 层用依赖注入，测试时注入 fake client；不用 nock / msw

## 9. 风险与应对

| 风险 | 应对 |
|---|---|
| Ark 模型换代 / 下线 | 配置文件里默认模型可覆盖，正文用 `doubao-seed-1-6-250615` 作示例但反复强调"替换为你的" |
| Bun API 破坏性变更 | `package.json` 锁死 Bun 最低版本；附录 B 列已知兼容问题 |
| 读者没有 Docker | 沙箱一章提供 macOS `sandbox-exec` 和 Linux `bwrap` 两个不依赖 Docker 的方案 |
| Tool use 协议各家有小差异（DeepSeek vs Doubao vs Kimi） | 默认用 Doubao 测试；附录 B 记录切换到其他模型时的已知差异 |
| 篇幅失控 | 每章预算字数硬限；超 1.3 倍就拆附录或移入下一章 |

## 10. 成功标准

- 一个陌生读者（符合 α 画像）照着小册能在一个周末内跑完到第 7 章（跑通 Read/Write/Edit 工具）
- 一个月内跑完全 13 章主线
- 最终 `mini-agent` 能在读者自己的项目里当作辅助工具使用
- 读者能看懂 pi-mono `packages/coding-agent/src/core/agent-session.ts` 的整体结构

## 11. 下一步

本 spec 通过 user review 后，调用 `writing-plans` skill 产出实现计划（拆解成可执行的写作任务：每章一个任务、每章内部分节）。小册本身**逐章写、逐章给 review**，不一次性输出全部。
