# Git Tag / 分支索引

小册对应的示例代码在 `examples/mini-agent/`。每一章末尾都有一个 git tag 或分支，读者可 `git checkout` 到对应状态拿参考实现。

> 此表随 tasks.md 执行进度维护，作为作者与读者之间的承诺。

## 主线（单一 main，逐章打 tag）

| 章 | Tag | 状态 | 说明 |
|---|---|---|---|
| 0 | `ch00-end` | ⏳ 待打 | 环境就绪 + cli 空 stub |
| 1 | `ch01-end` | ⏳ 待打 | 单轮 chat 能跑通 |
| 2 | `ch02-end` | ⏳ 待打 | 流式打字机 |
| 3 | `ch03-end` | ⏳ 待打 | Tool use 原理 + 假工具 |
| 4 | — | — | 纯概念章，无代码变更 |
| 5 | `ch05-end` | ⏳ 待打 | Agent loop 骨架 |
| 6 | `ch06-end` | ⏳ 待打 | Read / Write / Edit（MVP 周末里程碑） |
| 7 | `ch07-end` | ⏳ 待打 | Bash / Grep / Glob / Ls + 权限 |
| 8 | `ch08-end` | ⏳ 待打 | 沙箱 |
| 9 | `ch09-end` | ⏳ 待打 | 系统 prompt + Skill 加载 |
| 10 | `ch10-end` | ⏳ 待打 | Session 持久化 + resume + fork |
| 11 | `ch11-end` | ⏳ 待打 | 上下文压缩 |
| 12 | `ch12-end` | ⏳ 待打 | Hook & 扩展系统 |
| 13 | `ch13-end` | ⏳ 待打 | Slash + 可发布 CLI |

## 进阶（独立分支，不串联）

| 章 | 分支 + Tag | 状态 | 说明 |
|---|---|---|---|
| 14 | `ch14-tui` + `ch14-tui-end` | ⏳ 待打 | TUI |
| 15 | `ch15-subagent` + `ch15-subagent-end` | ⏳ 待打 | Subagent |
| 16 | `ch16-mcp` + `ch16-mcp-end` | ⏳ 待打 | MCP 客户端 |

## 命名规范

- 章末稳定状态：`ch<NN>-end`
- 可选作业参考答案：`ch<NN>-exercise-solved`
- 进阶分支：`ch<NN>-<topic>`，末尾 tag `ch<NN>-<topic>-end`
