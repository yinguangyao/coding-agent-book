# 第 9 章 — 系统 Prompt & 上下文组装（含 Skill 加载）

## 开场问题

到第 8 章为止，mini-agent 能调工具、能跑沙箱——但**模型根本不知道自己在哪、手里有什么、项目规矩是什么**。每一轮请求第一条消息永远是 user input，模型完全靠"工具描述里那几十字"自己摸索：

> 怎么把"现在 cwd 是哪、时间是几点、项目偏好是什么、有没有可复用的 skill"这些上下文系统地喂给模型？

本章把上下文组装做成**每轮 provider 请求前重新拼一遍**的 system prompt，并顺手实现 pi-mono 风格的 Skill 机制（markdown + frontmatter），让用户能不改 agent 代码就扩充模型的"知识包"。

## 原理

### 为什么每轮重拼，而不是一次写死

项目 cwd 会变（`cd` 到子目录重启 agent）、时间会走、skill 会被用户增删、沙箱状态影响风险提示。**一次缓存永远要处理失效**；**每轮重拼几乎零成本**（string join）。选简单那个。

### system prompt 的 5 段结构

顺序与 data-model §9 对齐：

```
┌────────────────────────────────────────┐
│ 1. 固定头（角色 / cwd / 时间 / 工具名）  │
│ 2. <tool_use_guidelines>               │
│ 3. <project_context>（CLAUDE.md）       │
│ 4. <available_skills>                  │
│ 5. ⚠️ sandbox 警示（若 passthrough）    │
└────────────────────────────────────────┘
```

每一段是一块独立职责：

- **固定头**：定位（你是谁、在哪）
- **工具使用通则**：对齐 FR-011，声明权限/并发/截断约定
- **项目上下文**：读者项目根目录的 `CLAUDE.md`——项目偏好、架构决策
- **skill 列表**：列出可用 skill 的名字 + 描述 + 路径；模型需要时自己 Read 完整 SKILL.md（避免提前把所有 skill 正文塞进去，context 炸）
- **沙箱警示**：只在 `sandbox.backend === "passthrough"` 时出现，叫模型收着点

### Skill = 只是一个 markdown 包

读者第 4 章已经看过三分心智：自写工具 / MCP / Skill。Skill **不是可执行代码**，就是一个让你写 prompt 的地方：

```
~/.mini-agent/skills/
  code-review/
    SKILL.md        ← 必要，含 frontmatter
    checklist.md    ← 任意额外材料，SKILL.md 里自己引用
```

SKILL.md 前面一段 frontmatter：

```markdown
---
name: code-review            # 可省，默认取目录名
description: 帮你做代码审查，覆盖常见坏味
disable_model_invocation: false
---

# 正文...
```

这个设计的好处：

- 用户只需要会写 markdown 就能扩 agent——不用 import 我们的 SDK、不用重启 agent 代码
- skill 正文**按需加载**：system prompt 里只放"目录 + 路径 + 一句话描述"，模型判断要用哪个再 Read 具体 SKILL.md
- 零安全面：skill 不会执行，只是 prompt 片段；和 MCP / 自写工具是两个世界

### 优先级与冲突

两处来源：

1. 项目级 `<cwd>/.mini-agent/skills/`
2. 用户级 `~/.mini-agent/skills/`

同名怎么办？**项目 > 用户**：项目级先登记，用户级同名被丢弃。额外还有 `extras` 入口（测试用或读者想注入自定义路径），优先级最高。规则简单：**按顺序 dedupe**，第一次出现的赢。

### CLAUDE.md 的查找语义

从 cwd 往上走，第一个碰到 `CLAUDE.md` 的目录即认作项目根，返回文件内容。找不到就返回 null。

教学意图：保持**一条 CLAUDE.md** 的心智。pi-mono 真实实现会合并全局 `~/.claude/CLAUDE.md` 和项目级，到第 13 章讲 Config 时再补。

### `<available_skills>` XML 块形状（FR-018）

```xml
<available_skills>
  <skill name="code-review" path="/Users/you/.mini-agent/skills/code-review/SKILL.md">帮你做代码审查，覆盖常见坏味</skill>
  <skill name="release-notes" path="...">整理发版说明</skill>
</available_skills>
```

用 XML 而非 JSON 的理由：模型（尤其 Claude / 豆包系）对 XML tag 的服从度更好，名字含特殊字符也不需要转义引号。`&`、`<`、`>`、`"` 照规矩转义。

## 最小实现

新文件：

```
src/prompt/system.ts      ← 拼装
src/prompt/claude-md.ts   ← 找 CLAUDE.md
src/prompt/skill.ts       ← 扫描 + frontmatter + XML 渲染
```

改动：

```
src/agent/loop.ts         ← 新增 build_system_prompt?: () => string | null
src/cli.ts                ← 启动时 loadClaudeMd + loadSkills，传给 loop
```

### claude-md.ts（walk-upward）

```ts
while (true) {
  const candidate = join(dir, "CLAUDE.md");
  if (existsSync(candidate)) return { file_path: candidate, content: readFileSync(candidate, "utf-8") };
  const parent = dirname(dir);
  if (parent === dir) return null;
  dir = parent;
}
```

递归上行；`dirname("/") === "/"` 作为终止条件。

### skill.ts 的 frontmatter 极简 parser

不引 `yaml` 依赖（它对教学过重），手写一段正则：

```ts
const m = raw.match(/^---\s*\n([\s\S]*?)\n---\s*(?:\n|$)/);
for (const line of m[1].split("\n")) {
  const kv = line.match(/^\s*([A-Za-z_][\w-]*)\s*:\s*(.*?)\s*$/);
  // ...剥引号、识别 true/false
}
```

只支持 `key: value`，不支持嵌套 / 数组 / 折叠样式。**不够的加字段时再加，不要提前造一个 yaml 子集**。

```ts
if (typeof out.description !== "string" || !out.description) return null;
```

description 缺省 → 静默跳过。不报错的原因：读者往 skills 目录随手丢个 README 不应该让 agent 启动失败。

### system.ts 拼装

```ts
export function buildSystemPrompt(input: SystemPromptInput): string {
  const parts: string[] = [HEAD, `cwd: ${cwd}`, `time: ${now.toISOString()}`,
                          `registered_tools: ${tools.join(", ")}`, "", TOOL_GUIDELINES];
  if (claude_md) parts.push("", `<project_context path="${claude_md.file_path}">`, claude_md.content.trim(), "</project_context>");
  const skills_block = renderSkillsBlock(skills);
  if (skills_block) parts.push("", skills_block, "若任何 skill 名称与当前任务相关，先用 read 工具把对应 path 的 SKILL.md 整文件读进来再执行。");
  if (sandbox_mode === "passthrough") parts.push("", "⚠️ 当前 bash 工具未启用沙箱...");
  return parts.join("\n");
}
```

**重点是最后那句提示**：不是让模型去执行 skill——skill 没有"执行"语义——而是让模型在真要用时自己 Read 一下正文。模型熟悉 read 工具（第 6 章就有了），天然会用。

### agent/loop.ts 的钩子点

```ts
interface AgentLoopOptions {
  // ...
  build_system_prompt?: () => string | null;
}

for (let step = 0; step < MAX_STEPS; step++) {
  const llm_messages: LlmMessage[] = [];
  const system_text = opts.build_system_prompt?.() ?? null;
  if (system_text) llm_messages.push({ role: "system", content: system_text });
  for (const m of history) llm_messages.push(toLlmMessage(m));
  // ...
}
```

**system 消息不进 history**。理由：

- history 是会话持久化的源头（第 10 章开始 JSONL）；system 是组装产物，每轮可能不同，没有历史意义
- replay 时再调一次 `build_system_prompt` 就能重拼，不需要存

如果有人传 `build_system_prompt = undefined`，loop 退回老路径（纯 history），第 5–8 章的测试不需要改动。

### cli.ts 变动

```ts
const claude_md = loadClaudeMd(cwd);
const skills = flags.no_skills
  ? []
  : loadSkills({
      project_dir: join(cwd, ".mini-agent", "skills"),
      user_dir: getSkillsDir(),
    });

agentLoop({
  // ...
  build_system_prompt: () => buildSystemPrompt({
    cwd, tool_names: tools.list().map((t) => t.name),
    claude_md, skills, sandbox_mode: sandbox.backend,
  }),
});
```

顺手新增 `--no-skills` 开关（契约 contracts/cli.md 要求）：调试时能一键关掉 skill 注入。

## 跑一跑

先造一个 skill：

```bash
mkdir -p ~/.mini-agent/skills/greet
cat > ~/.mini-agent/skills/greet/SKILL.md <<'EOF'
---
name: greet
description: 让助手用带地名的热情中文打招呼
---
# Greet
收到 "hi" / "hello" / "你好" 时，回一句：
> 你好！今天 <地名> 又是新的一天。
EOF
```

启动：

```bash
bun run src/cli.ts
```

```
mini-agent 0.1.0-ch09
model: doubao-seed-1-6-250615
sandbox: sandbox-exec
tools: read, write, edit, bash, grep, glob, ls
skills: greet
写文件 / 跑命令前会问你 y/n/a。输入 /exit 退出。
> hi
[tool] read({"path":"/Users/you/.mini-agent/skills/greet/SKILL.md"})... ✓
你好！今天杭州又是新的一天。
```

模型先读 SKILL.md 正文（无须权限，`read` 不要），再按 skill 里说的格式回答。

测试：

```bash
bun test
```

```
 81 pass
 1 skip
 0 fail
```

新增 19 个测试：`parseFrontmatter`（4）、`loadSkills`（4）、`renderSkillsBlock`（3）、`loadClaudeMd`（3）、`buildSystemPrompt`（5）。

## 坑 / 边界

1. **system prompt 过长吞吐量**：CLAUDE.md 是读者自由写的 markdown，长就真吞 context。如果项目 CLAUDE.md 超过 4k token，应在第 11 章压缩里触发"system prompt 也要压缩"的讨论——当前不压
2. **Skill frontmatter 的 YAML "陷阱"**：用户可能习惯 YAML 多行字符串（`|` / `>`），我们不支持。solution：文档里明确只支持单行 `key: value`
3. **冲突优先级是顺序依赖的**：`loadSkills` 把 extras/project/user 依序扫描后 dedupe。如果将来引入 MCP 之类的第四源，加到哪位置直接改变优先级——写清楚排序是**显式**的
4. **`<available_skills>` 在小模型上被忽略**：部分小模型对 XML 结构敏感度不够，会跳过指令。兜底靠 CLAUDE.md 里补一段自然语言说"读 SKILL.md 再执行"
5. **Skill 名字和工具名撞车**：本章没做强校验。第 16 章 MCP 同样会 namespace 冲突（`mcp__server__tool`）；等 Skill 真要被"调用"而不仅是"读"的时候再补校验

## 对照 pi-mono

- `packages/coding-agent/src/core/skills.ts` —— pi-mono 用 `gray-matter` 解析 frontmatter 并支持 `SKILL.md` 或 `.claude/skills/**`；多处路径扫描合并
- `packages/coding-agent/src/core/system-prompt.ts`（实际文件视版本名）—— pi-mono 同样每轮重拼，额外注入 git 状态、最近会话标题、插件段
- `packages/coding-agent/src/core/claude-md.ts` —— pi-mono 合并全局 + 项目级 CLAUDE.md；mini-agent 简化为"先命中即用"

对照重点：pi-mono 把每一段 prompt 片段抽成**扩展可注入**的 section（hook 风格），所以外部插件能往 system prompt 插东西。mini-agent 没做，所有段在 `buildSystemPrompt` 里硬编码——这是教学简化；想玩就自己把 parts 数组改成"pipeline + handler"。

## 本章作业（可选）

1. 给 `loadSkills` 加 `sort: "by-name" | "by-source"` 参数——当前默认按扫描顺序。
2. 给 `buildSystemPrompt` 加 section 注入钩子：`extra_sections?: string[]`，读完本章的你顺手就能把第 12 章 hook 机制的接口先画出来。

## 章末 Checkpoint

`ch09-end` —— 上下文组装就位。**模型第一次知道它在哪、项目什么风格、能读哪些 skill**。下一章做会话持久化：每一轮产生的消息落 JSONL，`--resume`/`--list`/`fork` 一套配齐。
