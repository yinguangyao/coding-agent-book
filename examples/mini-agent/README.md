# mini-agent

一个从零实现的命令行 coding agent，作为 [`docs/booklet/`](../../docs/booklet/) 小册的配套示例代码。

**请不要单独阅读本仓库——这里的代码只有配合小册章节才有意义。** 每一章末尾对应一个 git tag（`ch01-end`、`ch02-end` …），`git checkout` 即可拿到该章末尾的完整参考代码。

## 快速开始

```bash
cd examples/mini-agent
bun install
cp .env.example .env   # 填入 ARK_API_KEY
bun run start
```

详细流程见 [`specs/001-coding-agent-booklet/quickstart.md`](../../specs/001-coding-agent-booklet/quickstart.md)。

## 测试

```bash
bun test
```

## 打包

```bash
bun run build   # 产出单文件可执行 mini-agent
```

## 目录结构

见 [`specs/001-coding-agent-booklet/plan.md`](../../specs/001-coding-agent-booklet/plan.md)。
