# 附录 A — pi-mono 对照表

读完主线 13 章后，这张表帮你 **15 分钟之内**找到 pi-mono 里对应模块。每行四列：

- **主题**：你在 mini-agent 学过的概念
- **mini-agent 路径**：你写过的代码
- **pi-mono 路径**：生产实现
- **关键差异（一句话）**：从教学版到生产版多做了什么

读法：拿一段 pi-mono 源码 → 在「pi-mono 路径」列里 grep → 跳到对应行 → 看「关键差异」秒懂为什么它比 mini-agent 复杂。

## Provider / LLM 调用

| 主题 | mini-agent | pi-mono | 关键差异 |
|---|---|---|---|
| HTTP 调用 | `src/provider/ark-client.ts` | `packages/ai/src/providers/openai-completions.ts` | 多 provider 抽象 + 重试 + 限流 |
| SSE 解析 | `src/provider/stream.ts` | `packages/ai/src/sse.ts` | 处理 reasoning 分流、断线重连 |
| 协议类型 | `src/provider/types.ts` | `packages/ai/src/types.ts` + `models.generated.ts` | 模型清单从 API 自动生成 |
| Tool calls 聚合 | `src/provider/aggregate.ts` | `packages/ai/src/aggregate.ts` | 多模型方言归一（豆包/DeepSeek/OpenAI 差异） |

## Agent Loop

| 主题 | mini-agent | pi-mono | 关键差异 |
|---|---|---|---|
| Loop 主体 | `src/agent/loop.ts` | `packages/agent/src/agent-loop.ts` | 多步 reasoning、并发 tool calls、turn 上限策略 |
| 事件流 | `src/agent/events.ts` | `packages/coding-agent/src/core/event-bus.ts` | 25+ 事件类型、订阅/广播分离 |
| 工具注册 | `src/tools/registry.ts` | `packages/coding-agent/src/core/tools/registry.ts` | 动态注册（MCP / hook 来源）+ 权限元数据 |

## 工具

| 主题 | mini-agent | pi-mono | 关键差异 |
|---|---|---|---|
| Read | `src/tools/read.ts` | `packages/coding-agent/src/core/tools/read.ts` | 二进制识别、PDF 抽取、行号缓存 |
| Write | `src/tools/write.ts` | `packages/coding-agent/src/core/tools/write.ts` | 必须先 read（防止盲写）、文件冲突检测 |
| Edit | `src/tools/edit.ts` | `packages/coding-agent/src/core/tools/edit.ts` | multi-edit 原子事务、CRLF/缩进归一 |
| Bash | `src/tools/bash.ts` | `packages/coding-agent/src/core/bash-executor.ts` | 后台进程管理、output guard、超时分级 |
| Grep / Glob / Ls | `src/tools/{grep,glob,ls}.ts` | `packages/coding-agent/src/core/tools/{grep,glob,ls}.ts` | 大仓库分页、gitignore 联动 |
| 权限 | `src/tools/permission.ts` | `packages/coding-agent/src/core/extensions/permission.ts` | 规则引擎（glob 匹配 + 别名扩展） |

## 沙箱

| 主题 | mini-agent | pi-mono | 关键差异 |
|---|---|---|---|
| 后端抽象 | `src/tools/sandbox.ts` | `packages/pods/src/index.ts` | Pod 抽象覆盖更多场景（远程执行、CI） |
| sandbox-exec | `src/tools/sandbox/sandbox-exec.ts` | `packages/pods/src/sandbox-exec.ts` | profile 模板更细、按工具粒度授权 |
| docker | `src/tools/sandbox/docker.ts` | `packages/pods/src/docker.ts` | 镜像缓存、用户挂载、网络白名单 |

## 系统 Prompt & Skill

| 主题 | mini-agent | pi-mono | 关键差异 |
|---|---|---|---|
| Prompt 组装 | `src/prompt/system.ts` | `packages/coding-agent/src/core/system-prompt.ts` + `prompt-templates.ts` | 模板按模型 / 模式切换（plan / exec / review） |
| CLAUDE.md 加载 | `src/prompt/claude-md.ts` | `packages/coding-agent/src/core/resource-loader.ts` | 嵌套 import、按目录树合并 |
| Skill 发现 | `src/prompt/skill.ts` | `packages/coding-agent/src/core/skills.ts` | 命名空间、版本、依赖图 |

## 会话 & 压缩

| 主题 | mini-agent | pi-mono | 关键差异 |
|---|---|---|---|
| Session 存储 | `src/session/store.ts` | `packages/coding-agent/src/core/session-manager.ts` | 多视图（线性 / tree / 索引），并发 writer |
| 索引 | `src/session/index.ts` | `packages/coding-agent/src/core/session-manager.ts` | SQLite 索引 + 全文搜索 |
| Replay | `src/session/replay.ts` | `packages/coding-agent/src/core/agent-session.ts` | 增量 replay + 事件重放 |
| Fork | `src/session/fork.ts` | `packages/coding-agent/src/core/session-manager.ts#fork` | UI 里可视化分支树 |
| Token 估算 | `src/session/tokens.ts` | `packages/ai/src/tokens.ts` | 真正的 tokenizer（tiktoken）+ 缓存 |
| 压缩 | `src/session/compact.ts` | `packages/coding-agent/src/core/compaction/` | 多策略（summary / drop / chunk-merge），按工具分类保留 |

## Hook & 扩展

| 主题 | mini-agent | pi-mono | 关键差异 |
|---|---|---|---|
| Hook 接口 | `src/agent/hooks.ts` | `packages/coding-agent/src/core/extensions/` | 25+ 事件、优先级、async 链 |
| Hook 加载 | `src/agent/hook-loader.ts` | `packages/coding-agent/src/core/extensions/loader.ts` | 沙箱化加载、配置签发 |

## CLI / Slash / Config

| 主题 | mini-agent | pi-mono | 关键差异 |
|---|---|---|---|
| Slash 解析 | `src/commands/slash.ts` | `packages/coding-agent/src/core/slash-commands.ts` + `packages/tui/src/slash-commands/` | 一命令一文件 + 注册表 + 自动补全 |
| 配置 | `src/commands/config.ts` + `src/config/schema.ts` | `packages/coding-agent/src/core/settings-manager.ts` + `model-resolver.ts` | user ⊕ project ⊕ env 三层合并 |
| CLI 入口 | `src/cli.ts` | `packages/cli/src/main.ts` + `packages/coding-agent/src/cli.ts` | commander 子命令、模式切换 (plan/exec)、TUI 默认开 |

## TUI / 高级

| 主题 | mini-agent | pi-mono | 关键差异 |
|---|---|---|---|
| TUI 渲染 | （进阶第 14 章） | `packages/tui/src/` | React-like 组件树 + 主题系统 |
| Subagent | （进阶第 15 章） | `packages/agent/src/agent.ts` (递归 spawn) | 父子上下文协议 + 资源配额 |
| MCP | （进阶第 16 章） | （pi-mono 暂未启用） | — |

## 怎么用这张表

**练习**：从 pi-mono 随便挑一个文件——比如 `packages/coding-agent/src/core/agent-session.ts` ——按下面三步走：

1. 在表里找「Session」一行，对应 mini-agent `src/session/store.ts`+`replay.ts`
2. 打开 mini-agent 的对应文件，复习一遍最小实现
3. 回到 pi-mono 文件，找出**多出来的代码段**，对照「关键差异」一句话——大概率你能秒懂为什么

如果第 3 步秒不了，多半是「关键差异」没说清——欢迎反馈到 `docs/booklet/_reader-feedback.md`。
