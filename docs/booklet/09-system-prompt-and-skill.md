# 第 9 章 — 系统 Prompt 组装 + Skill 加载

## 开场问题

到第 8 章为止，你的 mini-agent 已经能对话、跑工具、走沙箱——但它其实是个"**没脑子的实习生**"。每次你敲下一个问题，模型面前只看得到你这一句话 + 一份工具 schema 列表。它不知道：

- 自己现在**在哪个目录**跑（更不知道这是什么项目）
- 现在**几点几分**（如果你问它"今天 `updated_at` 是多少"它会胡编）
- 这个项目有没有约定俗成的**规矩**（"请一律用 Bun 不要用 npm"）
- 身边有没有**现成的"小抄"**可以抄（比如已经写好的代码审查 checklist）

这些信息，第 1 章其实就告诉你往哪儿塞了：**system prompt**。

> 第 1 章回顾：`system` 是 messages 数组里第一条、role 为 `"system"` 的那条 message。它给模型定角色、定风格、注入上下文。之前我们一直没真正用它，只在 agent loop 里发 user + assistant 来回。

本章要做的事是：**让每一轮 provider 请求前，自动拼一条结构化的 system prompt**，把上面那四件事（cwd / 时间 / 项目规矩 / skill 小抄）打包好喂给模型。顺手把 pi-mono 风格的 **Skill 机制**落地——一种让用户**只写 markdown** 就能扩 agent 知识包的办法。

## 原理

### 先复习：system prompt 到底是什么

回第 1 章的心智：**一次 LLM 调用 = 发一个 messages 数组 + 拿一条 assistant 回复**。数组里第一条通常是 `role: "system"`。协议上它和 `user` / `assistant` 没有本质区别，只是模型训练时被训得**对 system 指令更服从、更持久**——你在里面写的话，模型会把它当"全程贴身秘书手上的那张小卡片"，不是"用户随口一问"。

前 8 章我们根本没写 system。每轮请求 messages 数组的第一条永远是 user。能跑通，但有点浪费——**凡是"每轮都需要被模型记得"的上下文，都该走 system，不该挤到 user 里**。

### 为什么不是一次写死，而是"每轮重拼"

一个很自然的想法是：启动时生成一次 system prompt 字符串、丢到一个全局变量里、每轮请求前塞到 messages[0]。问题是：

- **cwd 会变**：用户在 `/foo` 跑着 mini-agent，下一刻用 `cd` / `/cwd` 切到 `/foo/sub`（假设我们支持）
- **时间会走**：启动时是 10:00，跑了三小时后系统时间应该是 13:00
- **skill 会被加减**：用户边用边往 `~/.mini-agent/skills/` 丢新 SKILL.md
- **沙箱状态影响措辞**：当前用的是 `passthrough`（直通、没沙箱）和 `docker`，要告诉模型的"注意事项"不一样

缓存一份永远要面对**失效策略**（监听目录？定时刷新？手动触发？），每个都是坑。反过来——**system prompt 的组装成本就是几个字符串 join**，CPU 几微秒。**每轮都重拼**最简单、永远最新。

类比：这和 Web 后端的"页面每次请求都重新 render 模板"是一个思路——除非成本真的扛不住，否则不要急着缓存。

### system prompt 的 5 段结构

我们把 system prompt 切成 5 段，每段职责单一。顺序和 `specs/001-coding-agent-booklet/data-model.md §9` 对齐：

```
┌──────────────────────────────────────────────┐
│ 1. 固定头（你是谁 / cwd / 时间 / 工具名）    │  ← 定位
│ 2. <tool_use_guidelines>                     │  ← 工具使用通则
│ 3. <project_context>（CLAUDE.md 内容）       │  ← 项目规矩
│ 4. <available_skills>                        │  ← skill 小抄目录
│ 5. ⚠ 沙箱警示（仅 passthrough 时出现）        │  ← 风险提示
└──────────────────────────────────────────────┘
```

逐段说它为什么在：

1. **固定头**：告诉模型"你叫什么、跑在什么终端里、现在 cwd 是 `/x/y`、现在 UTC 时间是几点、注册了哪些工具"。这是"身份 + 位置 + 时刻"三件套，是做 coding agent 最基础的 grounding。
2. **工具使用通则**：一段不变的"元规则"——对齐**契约** FR-011（权限、并发、输出截断）。比如"修改类工具会触发审批"、"只读工具可以并发发"、"bash 输出 >32k 会截断，用 head/grep 过滤"。这些东西每次都一样，但**必须在 system 里写死**，否则模型会乱发并发、乱试命令。
3. **项目上下文**：把用户项目根目录的 `CLAUDE.md` 整文件塞进来。这是"项目偏好、架构决策、禁忌"——比如 "一律用 Bun，不要 node"、"测试只能写在 `tests/` 目录"。
4. **skill 列表**：列出系统里能用的所有 skill（**只列名字和一句话描述**，不塞正文，否则 context 炸）。模型自己判断需要哪个再去 Read 完整 SKILL.md。
5. **沙箱警示**：只在**没有真沙箱**（`passthrough`）时出现，提醒模型别乱探凭证、别主动外联。有真沙箱时不出现——省 token 也避免让模型过度紧张。

### CLAUDE.md 的查找语义（walk upward）

第 3 段要读的 `CLAUDE.md` 在哪儿？答案：**从 cwd 开始往上走，第一个命中的就用它**。

```
cwd = /Users/you/proj/src/tools
→ 找 /Users/you/proj/src/tools/CLAUDE.md   ← 没有
→ 找 /Users/you/proj/src/CLAUDE.md         ← 没有
→ 找 /Users/you/proj/CLAUDE.md             ← 命中！返回它
```

为什么向上走？和 git 找 `.git/`、node 找 `package.json`、eslint 找 `.eslintrc` 是同一套思路——**配置贴在项目根**，子目录里跑任何命令都能继承。

找不到呢？返回 null，第 3 段就整个省掉。

> 进阶版（pi-mono 真实实现）会**合并多层**：先读 `~/.claude/CLAUDE.md`（全局偏好），再读项目级，近者优先（项目覆盖全局）。到第 13 章讲 Config 时我们再补这一层；本章保持"一条 CLAUDE.md"的心智简洁。

### Skill 是什么（对第 4 章的延续）

第 4 章你学了三种扩 agent 能力的路线：**自写工具 / MCP / Skill**。

- 自写工具：TypeScript 代码，要改 agent 源码
- MCP：跨进程 stdio 协议，能接入别人写的服务器
- **Skill：一个 markdown 文件夹**——不是可执行代码，就是"写给模型看的 prompt 片段"

目录结构极简：

```
~/.mini-agent/skills/
  code-review/
    SKILL.md         ← 必填：入口
    checklist.md     ← 可选：额外材料，SKILL.md 里自己引用
  release-notes/
    SKILL.md
```

每个 skill 的入口是 `SKILL.md`，文件开头一段 YAML 风格的 **frontmatter**：

```markdown
---
name: code-review
description: 帮你做代码审查，覆盖常见坏味
disable_model_invocation: false
---

# Code Review

审查一段 PR diff 时，按以下清单过一遍：
1. 命名是否清晰
2. 有没有 dead code
3. ...
```

frontmatter 各字段：

- **`name`**（可省）：skill 的标识名。省略时用目录名（`code-review/` → `"code-review"`）。
- **`description`**（**必填**）：一句话说明——这段话会直接出现在 system prompt 的 `<available_skills>` 里给模型看，让它判断"这任务用得上这 skill 吗"。**没写 description 的文件会被静默跳过**（不是合法 skill）。
- **`disable_model_invocation`**（默认 false）：如果是 true，扫描到但不送进 `<available_skills>`——相当于"暂时停用"的开关，不用删文件。

为什么这设计比"自写工具"友好？

- 用户只要会写 markdown 就能扩 agent，**完全不碰 TS 代码**，不用重启编译
- **按需加载**：system prompt 里只放目录 + 一句话；正文几百行的 SKILL.md 只在模型真需要时才 Read 进来，不污染 context
- **零安全面**：skill 是 prompt 片段，不会"执行"。和 MCP / 自写工具是完全不同的两个世界（后两者都是代码，要考虑 sandbox / 审批）

### frontmatter 是什么 / 为什么手写解析

**Frontmatter** 这词来自静态博客（Jekyll / Hugo）：文件最顶部一段 `---` 包起来的 YAML，用来写元数据，下面接正文 markdown。GitHub README、VuePress、Docusaurus 都这个约定。

我们**不引 `yaml` 依赖**，原因：

- 依赖越少，教学代码越干净。`yaml` 包 ~100KB，只为读三个字段过重
- 我们**只支持 `key: value` 单行**——skill frontmatter 根本用不到嵌套、数组、多行字符串
- 真遇到用户写了 `|` 多行或 `- array`，我们静默跳过而不是报错；不够用再加

### 多来源 + 冲突解决

Skill 可以从**三个来源**装进 agent：

1. **`extras`**：调用方（cli / 测试）直接塞的目录，**优先级最高**
2. **`project_dir`**：`<cwd>/.mini-agent/skills/`——当前项目特有的 skill
3. **`user_dir`**：`~/.mini-agent/skills/`——用户全局的 skill

如果三处有同名 skill 怎么办？规则简单：**按顺序扫，第一次出现的赢，后面同名的静默丢掉**。所以默认情况下 **项目 > 用户**——项目里的 code-review 会覆盖你全局写的那个 code-review。

类比：和 shell 里的 PATH 环境变量一个道理——前面出现的优先。

### 为什么用 XML 而不是 JSON

skill 列表最终要塞进 system prompt 文本，有两种写法：

```xml
<!-- 方案 A：XML -->
<available_skills>
  <skill name="code-review" path="/Users/you/.mini-agent/skills/code-review/SKILL.md">帮你做代码审查</skill>
  <skill name="release-notes" path="...">整理发版说明</skill>
</available_skills>
```

```json
// 方案 B：JSON
{
  "available_skills": [
    { "name": "code-review", "path": "...", "description": "..." }
  ]
}
```

看起来 JSON 更"现代"，但经验上（Anthropic 官方 prompt engineering 指南、火山豆包 / Kimi / DeepSeek 的实测）**Claude 系和国产主流模型对 XML tag 的服从度都更好**。几个原因：

- XML tag 在训练语料里大量出现在 HTML / docstring / 说明书里，模型天生把 `<tag>...</tag>` 视为"结构边界"
- JSON 在 prompt 里容易和**模型自己生成的 JSON**（tool_calls、代码块）搅在一起，解析时模型可能"错把 system prompt 当回显"
- XML 不要求严格 escape 引号——这类边角错误模型本身也不会判错

所以我们选 XML。`&` `<` `>` `"` 照 XML 规矩转义（code 里有 `escapeXml` 一个小函数）。

## 最小实现

新增 3 个文件、改 2 个文件：

```
src/prompt/system.ts      ← 拼装 system prompt（主入口）
src/prompt/claude-md.ts   ← walk-upward 找 CLAUDE.md
src/prompt/skill.ts       ← 扫描目录 + 解析 frontmatter + 渲染 XML

src/agent/loop.ts         ← 新增 build_system_prompt 钩子
src/cli.ts                ← 启动时 loadClaudeMd + loadSkills，把拼装函数传给 loop
```

### Step 1：`prompt/claude-md.ts`——walk 上行找项目根

```ts
import { existsSync, readFileSync, statSync } from "fs";
import { dirname, join, resolve } from "path";

export interface ClaudeMd {
  file_path: string;
  content: string;
}

export function loadClaudeMd(start_dir: string, opts: { stop_at?: string } = {}): ClaudeMd | null {
  let dir = resolve(start_dir);                                           // (1)
  const stop = opts.stop_at ? resolve(opts.stop_at) : null;

  while (true) {                                                          // (2)
    const candidate = join(dir, "CLAUDE.md");
    if (existsSync(candidate) && statSync(candidate).isFile()) {          // (3)
      return { file_path: candidate, content: readFileSync(candidate, "utf-8") };
    }
    const parent = dirname(dir);
    if (parent === dir) return null;                                      // (4)
    if (stop && dir === stop) return null;                                // (5)
    dir = parent;
  }
}
```

逐段讲：

1. **`resolve(start_dir)`**：把传进来的路径（可能是相对路径如 `"./src"`）转成绝对路径。后面比较 `parent === dir` 要靠"同一个绝对路径"，相对路径会坑。
2. **`while (true)`**：循环向上走，直到命中或到根。
3. **`existsSync + statSync`**：双保险——`existsSync` 可能命中的是一个同名目录（极少但可能），再用 `statSync(...).isFile()` 确认是文件。
4. **`parent === dir`**：`dirname("/")` 在 Unix 返回 `"/"`；Windows 盘符 `dirname("C:\\")` 返回 `"C:\\"`——两种平台都会在根部停止向上。`parent === dir` 就是"走到根了"。
5. **`stop_at`**：测试用。单元测试时不能真的让它走到 `/`（会读到别人的 CLAUDE.md 污染测试），所以测试传 `stop_at: tmpRoot` 限制范围。

### Step 2：`prompt/skill.ts`——扫描 + frontmatter 解析

关键逻辑分三部分：`parseFrontmatter`、`scanDir`、`loadSkills`。先看**最核心的 `parseFrontmatter`**（其他都简单）：

```ts
export function parseFrontmatter(raw: string): SkillFrontmatter | null {
  const m = raw.match(/^---\s*\n([\s\S]*?)\n---\s*(?:\n|$)/);             // (1)
  if (!m || !m[1]) return null;
  const body = m[1];
  const out: Record<string, string | boolean> = {};
  for (const line of body.split("\n")) {                                  // (2)
    const kv = line.match(/^\s*([A-Za-z_][\w-]*)\s*:\s*(.*?)\s*$/);
    if (!kv) continue;
    const key = kv[1]!;
    let raw_val = kv[2] ?? "";
    if ((raw_val.startsWith('"') && raw_val.endsWith('"')) ||
        (raw_val.startsWith("'") && raw_val.endsWith("'"))) {              // (3)
      raw_val = raw_val.slice(1, -1);
    }
    if (raw_val === "true") out[key] = true;                              // (4)
    else if (raw_val === "false") out[key] = false;
    else out[key] = raw_val;
  }
  if (typeof out.description !== "string" || !out.description) return null; // (5)
  return {
    name: typeof out.name === "string" ? out.name : undefined,
    description: out.description,
    disable_model_invocation: out.disable_model_invocation === true,
  };
}
```

逐段：

1. **顶部正则**：`^---\s*\n` 匹配"文件开头的 `---` + 换行"；`[\s\S]*?` 非贪婪匹配中间任意字符（用 `[\s\S]` 而非 `.` 是因为 JS 的 `.` 默认不匹配 `\n`）；`\n---\s*(?:\n|$)` 匹配结束的 `---`。没匹配上说明文件没有 frontmatter，返回 null。
2. **逐行切 `key: value`**：正则 `^\s*([A-Za-z_][\w-]*)\s*:\s*(.*?)\s*$` 大致意思是"行首可选空格 + **key**（字母/下划线开头、后续允许字母数字短横线） + 冒号 + 可选空格 + **value**（到行尾的任何内容，去尾空格）"。匹配不上（比如空行、注释）直接 `continue`。
3. **剥引号**：用户可能写 `name: "a b"`（有空格值必须加引号才合法 YAML）；我们识别一下 `"..."` / `'...'` 并把引号去掉。
4. **布尔识别**：`"true"` / `"false"` 字面量转成 `true` / `false`——因为 `disable_model_invocation` 字段期望是布尔。其他值全当字符串。
5. **description 必填**：没写 description → 整个 skill 作废（返回 null），外层 `scanDir` 会静默跳过。为什么静默？读者可能往 skills 目录里丢个 README.md，启动时不应该炸掉 agent。

**`scanDir` 和 `loadSkills` 串起来**：

```ts
export function loadSkills(opts: LoadSkillsOptions): Skill[] {
  const dirs: string[] = [];
  for (const d of opts.extras ?? []) dirs.push(d);   // 优先级 1
  if (opts.project_dir) dirs.push(opts.project_dir); // 优先级 2
  if (opts.user_dir) dirs.push(opts.user_dir);       // 优先级 3

  const seen = new Set<string>();
  const out: Skill[] = [];
  for (const base of dirs) {
    for (const skill of scanDir(base)) {
      if (seen.has(skill.name)) continue;   // 同名已登记，静默丢弃
      seen.add(skill.name);
      out.push(skill);
    }
  }
  return out;
}
```

- **显式的 push 顺序 = 优先级**：extras → project → user。改优先级只需动这三行 push 的顺序——**不依赖隐式排序、不依赖字典序**，明明白白摆在这儿。
- **`seen` 去重**：按 name 去重。后面同名的 skill 直接跳过。

**`scanDir` 读一个目录**：

```ts
function scanDir(base: string): Skill[] {
  const abs = resolve(base);
  if (!existsSync(abs)) return [];    // 目录不存在不是错，返回空数组
  const out: Skill[] = [];
  for (const entry of readdirSync(abs)) {
    const sub = join(abs, entry);
    if (!statSync(sub).isDirectory()) continue;      // 必须是子目录
    const file_path = join(sub, "SKILL.md");
    if (!existsSync(file_path)) continue;            // 子目录里必须有 SKILL.md
    const parsed = parseSkillFile(file_path, entry);
    if (parsed) out.push({ ...parsed, base_dir: abs });
  }
  return out;
}
```

**设计约定**："skill 必须是 `<base>/<name>/SKILL.md`"——一个 skill 一个独立目录，同目录里能放额外资源（`checklist.md` 之类）。和 pi-mono 的 skill 语义一致。

### Step 3：`prompt/skill.ts` 的 `<available_skills>` 渲染

```ts
export function renderSkillsBlock(skills: Skill[]): string {
  const enabled = skills.filter((s) => !s.disabled);
  if (enabled.length === 0) return "";                                    // (A)
  const lines = enabled.map(
    (s) =>
      `  <skill name="${escapeXml(s.name)}" path="${escapeXml(s.file_path)}">${escapeXml(s.description)}</skill>`,
  );
  return `<available_skills>\n${lines.join("\n")}\n</available_skills>`;
}
```

- **(A) 空列表返回空字符串**：上层 `buildSystemPrompt` 用这个来决定"要不要整段跳过"——没 skill 就连 `<available_skills></available_skills>` 都不渲，省 token。
- **每条 skill 一行**：`name` 和 `path` 当 XML 属性，description 作为文本内容。四个 XML 敏感字符（`& < > "`）统一走 `escapeXml`。

### Step 4：`prompt/system.ts`——拼装主入口

```ts
const HEAD = `你是 mini-agent，一个跑在终端的 coding agent。`;

const TOOL_GUIDELINES = `<tool_use_guidelines>
- 任何修改文件或执行命令的工具都会请求用户确认，不要假设已获批准
- 大量只读操作（read / grep / glob / ls）可以放心并行发起
- 写入前先用 read 确认当前内容；避免覆盖用户未保存的改动
- bash 输出超过 32k 字符会被截断；遇到长输出优先用 head / tail / grep 过滤
</tool_use_guidelines>`;

export function buildSystemPrompt(input: SystemPromptInput): string {
  const now = input.now ?? new Date();                                    // (1)
  const parts: string[] = [];

  // 段 1：固定头
  parts.push(HEAD);
  parts.push(`cwd: ${input.cwd}`);
  parts.push(`time: ${now.toISOString()}`);                               // (2)
  parts.push(`registered_tools: ${input.tool_names.join(", ") || "(none)"}`);
  parts.push("");

  // 段 2：工具使用通则
  parts.push(TOOL_GUIDELINES);

  // 段 3：项目上下文
  if (input.claude_md) {
    parts.push("");
    parts.push(`<project_context path="${input.claude_md.file_path}">`);  // (3)
    parts.push(input.claude_md.content.trim());
    parts.push("</project_context>");
  }

  // 段 4：skill 列表
  const skills_block = renderSkillsBlock(input.skills ?? []);
  if (skills_block) {
    parts.push("");
    parts.push(skills_block);
    parts.push(
      "若任何 skill 名称与当前任务相关，先用 read 工具把对应 path 的 SKILL.md 整文件读进来再执行。",
    );                                                                    // (4)
  }

  // 段 5：沙箱警示
  if (input.sandbox_mode === "passthrough") {
    parts.push("");
    parts.push(
      "⚠️ 当前 bash 工具未启用沙箱（passthrough）。只执行用户明确授权的命令，不要主动探查凭证或发起外联。",
    );
  }

  return parts.join("\n");
}
```

重点 4 处：

1. **`now` 注入点**：默认 `new Date()`，但允许调用方传进来（测试里传固定时间）。**任何和"当前时刻"相关的逻辑都要保留注入口**——这样单测不会因为"每秒都在走"而 flaky。
2. **`toISOString()`**：格式类似 `"2026-04-14T12:34:56.789Z"`——UTC、机器友好、locale 无关。比 `toLocaleString()` 稳得多。
3. **`<project_context path="...">`**：把 CLAUDE.md 内容包在 XML 里，并且**带上文件路径**。告诉模型"这份指令来自这个文件"——方便它引用回来（"根据 /x/CLAUDE.md 第 3 条..."），也让调试时你一眼看出"哦这是从那儿来的"。
4. **skill 块后面的那句话是关键**：skill 没有"执行"语义——列表里只放"目录 + 一句话描述"，**模型要用才 Read 正文**。我们在 prompt 里**显式地告诉模型怎么用 skill**：看到相关名字 → 用 `read` 工具把对应 path 整文件读进来 → 再按 SKILL.md 里说的做。模型第 6 章就认识 `read` 工具，这条指令它天然能执行。

### Step 5：把 `buildSystemPrompt` 接进 agent loop

```ts
// src/agent/loop.ts —— 新增一个选项
interface AgentLoopOptions {
  // ... 前几章的字段
  build_system_prompt?: () => string | null;   // (A)
}

// loop 主循环里
for (let step = 0; step < MAX_STEPS; step++) {
  const llm_messages: LlmMessage[] = [];

  const system_text = opts.build_system_prompt?.() ?? null;   // (B)
  if (system_text) llm_messages.push({ role: "system", content: system_text });

  for (const m of history) llm_messages.push(toLlmMessage(m));

  // ... 发请求
}
```

两个设计决定：

- **(A) 传的是函数，不是字符串**：因为我们要"每轮重拼"，需要每次调用时读最新 cwd / time。传字符串就变成启动时快照一份了。
- **(B) `?.() ?? null`**：没传 `build_system_prompt` 就回退到老路径——前 8 章的测试**一个不用改**。这是"开放扩展、关闭修改"的典型做法。
- **system 消息不进 history**：`history` 是会话持久化的源头（下一章 JSONL 就存它）；system 是"派生的组装产物"，每轮都可能不同——没有历史意义。resume 时再调一次 `build_system_prompt` 自然重拼。

### Step 6：`cli.ts` 组装调用

```ts
// src/cli.ts
const claude_md = loadClaudeMd(cwd);
const skills = flags.no_skills
  ? []
  : loadSkills({
      project_dir: join(cwd, ".mini-agent", "skills"),
      user_dir: getSkillsDir(),  // 默认 ~/.mini-agent/skills
    });

agentLoop({
  // ... 前几章参数
  build_system_prompt: () => buildSystemPrompt({
    cwd,
    tool_names: tools.list().map((t) => t.name),
    claude_md,
    skills,
    sandbox_mode: sandbox.backend,
  }),
});
```

顺手加一个 `--no-skills` CLI flag——调试时一键关掉 skill 注入，看看没有 skill 模型会不会做得差点（这种对照实验做多了你会对 prompt engineering 有手感）。

## 跑一跑

先造一个真正能看出效果的 skill：

```bash
mkdir -p ~/.mini-agent/skills/greet
cat > ~/.mini-agent/skills/greet/SKILL.md <<'EOF'
---
name: greet
description: 让助手用带地名的热情中文打招呼
---

# Greet

收到 "hi" / "hello" / "你好" 时，回一句格式固定的话：

> 你好！今天 <地名> 又是新的一天。

地名随便编一个中国城市名，但不要每次都是同一个。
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
>
```

观察几个现象：

1. 启动时多了一行 `skills: greet`——说明 `loadSkills` 扫到了
2. 模型**先 read 了 SKILL.md**（参照 system prompt 里那句"先用 read 读进来再执行"）——说明"按需加载"的路径走通了
3. 回复严格按 skill 里的格式（"你好！今天 xx 又是新的一天。"）——说明 skill 注入生效

把 `--no-skills` 一加再跑：

```bash
bun run src/cli.ts --no-skills
> hi
你好！有什么我可以帮你的吗？
```

没 skill 就回大白话——**对照实验成立**。

跑测试：

```bash
bun test
```

```
 81 pass
 1 skip
 0 fail
```

新增 19 个：

- `parseFrontmatter`（4）：解析正常字段 / 无 frontmatter / 缺 description / 布尔识别
- `loadSkills`（4）：项目 vs 用户冲突 / 静默丢弃无 description / extras 最高优先级 / 目录不存在不炸
- `renderSkillsBlock`（3）：正常渲染 / 空列表返回空串 / XML 转义
- `loadClaudeMd`（3）：当前目录命中 / walk 上行命中 / 找不到返回 null
- `buildSystemPrompt`（5）：五段结构各自的存在条件

## 坑 / 边界

1. **CLAUDE.md 过长会吞 context**。它是读者自由写的 markdown；有人会写成百科全书。超过 4k token 时本章不压缩——第 11 章讲 compaction 时会讨论"system prompt 本身是否也该压"。当前最简单的防护：告诫读者把 CLAUDE.md 写短、把长的知识沉到 skill 里（skill 按需加载不进 system）。
2. **frontmatter 的 YAML 陷阱**。用户可能习惯 YAML 多行字符串（`|` / `>`）或数组（`- foo`），我们不支持。文档里明确"只支持单行 `key: value`"，踩到的话读者 5 秒就看懂。
3. **优先级是显式顺序**。今天是 extras → project → user。将来要加 MCP 或 plugin 当第四源，插到哪位置直接改变优先级——**写在代码里的顺序即是合同**，不要依赖字典序。
4. **小模型可能忽略 XML 结构**。`<available_skills>` 在 GPT-4 / Claude / 豆包系上都服从度高，少数小模型（3B 以下）会当普通文字扫过。兜底：在 CLAUDE.md 里补一句自然语言 "如果有相关 skill，先 read 对应 SKILL.md"，冗余提示。
5. **Skill 名字和工具名撞车**。本章没校验——反正 skill 不可执行。等到第 16 章讲 MCP 时所有工具都会走 namespace（`mcp__server__tool`），skill 命名的问题也可以那时统一处理。
6. **cwd 不是进程 cwd 就要小心**。我们这里 `cwd` 从 `process.cwd()` 取，假定用户不在 agent 运行中 `cd`。真要支持 `/cwd` 之类的 slash command，得记得同步更新传给 `buildSystemPrompt` 的那个变量——这是"每轮重拼"好处体现的地方。

## 对照 pi-mono

- `packages/coding-agent/src/core/skills.ts`——pi-mono 用 `gray-matter` 包解析 frontmatter（支持完整 YAML），扫描路径更多（`.claude/skills/**` / `~/.claude/skills/**`）
- `packages/coding-agent/src/core/system-prompt.ts`（文件名以版本为准）——pi-mono 同样每轮重拼，还额外注入 git 分支状态、最近会话标题、插件段
- `packages/coding-agent/src/core/claude-md.ts`——pi-mono 合并全局 + 项目级 CLAUDE.md，近者优先

对照重点：**pi-mono 把每段 prompt 抽成"可注入 section"**——外部插件能往 system prompt 里塞东西（hook 风格）。mini-agent 没做，所有段在 `buildSystemPrompt` 里硬编码。这是教学简化；第 12 章讲 hook 后你能顺手把 parts 数组改成 "pipeline + handler"，就自己实现了一版 section 注入。

## 本章作业（可选）

1. 给 `loadSkills` 加 `sort: "by-name" | "by-source"` 参数——当前默认按扫描顺序（"by-source"）。想一下什么时候按名字排序更有用？
2. 给 `buildSystemPrompt` 加一个 `extra_sections?: string[]` 入口，让外部代码能往 system 末尾追加段落——第 12 章的 hook 接口雏形。
3. **挑战题**：实现"合并多层 CLAUDE.md"——同时读 `~/.claude/CLAUDE.md`（全局）和项目级，把两份内容用 `## Global` / `## Project` 两个 section 合起来。

## 章末 Checkpoint

`ch09-end` —— 上下文组装就位。你现在理解了：

- **system prompt 是每轮重拼的**（不缓存），组成 = cwd + time + 工具列表 + CLAUDE.md + skill 目录 + 沙箱警示
- **CLAUDE.md walk-upward 查找**，和 git / npm 同样的"从当前目录向上找配置"思路
- **Skill = 一个带 frontmatter 的 markdown 目录**，用户只写 markdown 就能扩 agent
- **frontmatter 三个字段**（name / description / disable_model_invocation）的作用和默认行为
- **`<available_skills>` XML 块**为什么用 XML、为什么只放描述不放正文
- **多来源 + 显式优先级**：extras > project > user，按顺序去重
- **`build_system_prompt` 是可选钩子**：旧测试不受影响，新功能叠上去

下一章做**会话持久化**——每一轮产生的消息落盘成 JSONL，实现 `--resume`（从昨天继续）和 `/fork`（分叉试另一条路）。你会看到本章留的尾巴（"system 消息不进 history"）为什么在那时很重要。
