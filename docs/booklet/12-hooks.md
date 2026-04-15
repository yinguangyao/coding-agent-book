# 第 12 章 — Hook 扩展系统：让用户不改源码也能插代码

## 开场问题

到第 11 章，mini-agent 内核功能齐了：流式、工具、沙箱、压缩、会话落盘。但**每次想给它加点新行为都得改源码**：

- 想加审计日志（每次 tool 调用写一行到文件）？改 `agent/loop.ts`。
- 想拦掉某条危险命令（看到 `rm -rf` 就报错）？再改一次 `loop.ts`。
- 想给 bash 调用自动加前缀（每条命令前先 `echo "[$(date)]"`）？又改一次。

这些需求都很合理，但"修改源码"意味着：
- 用户必须自己从 GitHub fork
- 升级 mini-agent 时要手动 merge 冲突
- 多人协作的扩展互相打架

> 怎么让用户**在不动源码的前提下**，在工具调用前后插入自己的代码？同时又不让扩展系统把整个项目搞复杂？

本章做一个精简的 **Hook 系统**：两个事件 (`before_tool_call` / `after_tool_call`)，用户把 `.ts` / `.mjs` 文件放到 `~/.mini-agent/hooks/`，启动时动态加载，在工具调用前后自动调。

如果你写过 Web 后端，这个概念就是**中间件**（Express middleware / Koa middleware）。如果你写过 Git，这个就是 **Git hooks**。一样的心智：**在某个事件点之前/之后插你的函数**。

## 原理

### 为什么只做两个事件

看一眼 pi-mono 的扩展系统有多少事件：

```
on_session_start / on_session_end
on_turn_start / on_turn_end
on_message_complete / on_message_delta
before_tool_call / after_tool_call
on_compaction / on_fork
on_permission_request / on_permission_decided
... 还有十几个
```

全给读者看会把注意力从"Hook 心智"上引开。教学书里重要的是让你**吃透一种模型**——能吃透 2 个事件的人照葫芦画瓢就能加到 25 个；吃不透就算给 25 个也不会用。

我们只留两个最高频的：

- **`before_tool_call`**：工具真正执行**之前**触发。能拦（不让执行）、能改 args（加 `--dry-run`、改工作目录）、能审计（记一条日志）。
- **`after_tool_call`**：工具执行**之后**触发。能改 result（redact 输出里的密钥）、能通知（发到 Slack）、能记账（统计耗时）。

### Hook 对象长什么样

一个 hook 文件默认导出一个**对象**，不是类不是函数：

```ts
export default {
  name: "audit",                              // (1)
  before_tool_call: (event) => { ... },       // (2)
  after_tool_call: (event) => { ... },        // (3)
};
```

- **(1) `name: string`**：hook 的唯一标识，日志打印、排错、以后做 "只禁用某个 hook" 都要它。必须非空字符串。
- **(2) (3)** 两个事件处理函数都是**可选**的。只想做审计？只写 `after_tool_call`。只想做拦截？只写 `before_tool_call`。两个都不写的对象会被加载器直接拒绝——没用的 hook 不算 hook。

完整接口（`src/agent/hooks.ts`）：

```ts
export interface Hook {
  name: string;
  before_tool_call?: (event: BeforeToolCallEvent) => BeforeToolCallReturn | Promise<BeforeToolCallReturn>;
  after_tool_call?: (event: AfterToolCallEvent) => AfterToolCallReturn | Promise<AfterToolCallReturn>;
}
```

注意两个处理函数都**允许 async**——`Promise<ReturnType>`。Hook 经常要做 IO（写日志、查数据库、发 HTTP），必须是异步的。

### `before_tool_call` 能干什么

事件对象：

```ts
interface BeforeToolCallEvent {
  tool_name: string;          // "bash" / "read" / ...
  args: unknown;              // 已过 zod 校验的工具参数对象
  session_id: string;         // 当前 session id
  call_id: string;            // provider 返回的 tool_call.id
  session: HookSessionApi;    // emit_custom 接口（下面讲）
}
```

返回值有三种形态，语义完全不同：

| 返回 | 效果 |
|---|---|
| `undefined` / 不 return | **放行**，用原 args 跑 |
| `{ args: newArgs }` | **放行但换 args**，继续跑的是 newArgs |
| `{ reject: "reason" }` | **不执行**，给模型塞一条 `{ok:false, content:"[hook rejected] reason"}` |

举例——拦 `rm -rf`：

```ts
export default {
  name: "guard",
  before_tool_call: ({ tool_name, args }) => {
    if (tool_name === "bash" && /\brm\s+-rf\b/.test((args as any).command)) {
      return { reject: "禁止 rm -rf，先手动跑或改成别的命令" };
    }
    // 不返，自然返 undefined = 放行
  },
};
```

模型看到这次 tool_result 是 "hook rejected: 禁止 rm -rf..."，下一轮自己会换策略（"哦那我改成 mv 到回收站"）。

举例——给 bash 加 `--dry-run`：

```ts
before_tool_call: ({ tool_name, args }) => {
  if (tool_name === "bash") {
    const a = args as { command: string };
    return { args: { ...a, command: a.command + " --dry-run" } };
  }
},
```

### `after_tool_call` 能干什么

```ts
interface AfterToolCallEvent extends BeforeToolCallEvent {
  result: ToolResult;         // 工具实际执行的结果（ok / content / metadata）
}

// 返回：
// undefined           → 放行
// { result: newResult } → 替换
```

典型用途是**脱敏**：

```ts
after_tool_call: ({ result }) => {
  const cleaned = result.content.replace(/sk-[a-zA-Z0-9]{20,}/g, "sk-***REDACTED***");
  if (cleaned !== result.content) {
    return { result: { ...result, content: cleaned } };
  }
},
```

或者**审计记账**——只做记录、不改 result，直接 return undefined：

```ts
after_tool_call: ({ tool_name, result, session }) => {
  session.emit_custom("audit/tool", { tool: tool_name, ok: result.ok });
},
```

### 多个 hook 怎么串

用户可能同时放了 5 个 hook 文件。怎么处理？

**before 的规则**：

- 顺序执行（按文件名字母顺序，下面讲）
- 每个 hook 拿到的 `args` 是**上一个 hook 改过之后的版本**
- 任意 hook 返回 `{ reject: ... }` **立即短路**，后面的 hook 不再调，工具也不执行

```
hook A 改 args  →  hook B 看到改过的，再改  →  hook C 看到两次改过的  →  tool 执行
                                                                    ↑
                           任一环节 return { reject } 就整条线砍断
```

**after 的规则**：

- 顺序执行
- 每个 hook 拿到的 `result` 是上一个 hook 改过之后的版本
- **无短路**——即使一个 hook 把 result 改坏了，下一个 hook 照样跑

为什么 after 不短路？因为 after 里没有"拒绝执行"的概念——工具已经跑完了，你只是在改它的记录。想让后面的 hook 看不到也无从谈起，顺着改下去即可。

### 为什么改过的 args 要再走一次 zod

Hook 是用户代码，可以写**任何**内容。你可以把 `{ command: "ls" }` 改成 `"hello"`（字符串不是对象）或 `{ command: 42 }`（数字不是字符串）。如果直接把这个乱七八糟的东西喂给 `tool.execute(args)`，就绕过了工具自己的参数校验——tool.execute 可能在里面 `args.command.includes("rm")` 直接 crash。

规矩（`agent/loop.ts` 里的代码）：

```ts
let args = tool.parameters.parse(args_raw);             // (1) provider 返回，第一次校验

if (opts.hooks && opts.hook_session) {
  const decision = await opts.hooks.runBefore(
    { tool_name, args, session_id, call_id },
    opts.hook_session,
  );
  if ("reject" in decision) {
    result = { ok: false, content: `[hook rejected] ${decision.reject}` };
    // 构造一条 tool 消息注回 history，continue 下一个 tool_call
  } else {
    args = tool.parameters.parse(decision.args);        // (2) hook 改过之后，再校验
  }
}

// ...权限检查 + tool.execute(args, ctx) ...
```

**两次 zod.parse**：
- 第一次挡 provider 幻觉（模型瞎返 args）
- 第二次挡 hook 写错（用户代码把 args 改成非法形态）

第二次失败怎么办？`zod` 抛 ZodError → 被 loop 外层 catch 住 → 变成 `{ok:false, content: zod错误文本}` 塞回模型。**让用户的烂 hook 变成一次"工具调用失败"，而不是 mini-agent 进程崩溃**。

### hook 顺序在哪定

`hook-loader.ts` 扫 `~/.mini-agent/hooks/` 下的文件，用 `readdirSync` 读目录——返回结果按**文件名字母序**。所以要显式控制顺序，在文件名前加数字前缀：

```
~/.mini-agent/hooks/
├── 00-guard.ts       ← 先跑（拦截类放最前）
├── 10-rewrite.ts     ← 中间（改 args 类）
└── 99-audit.ts       ← 最后（记录类放最后，能看到最终 args）
```

这个约定跟 Linux `/etc/rc.d/*` 是一样的思路。

### `HookSessionApi.emit_custom` —— hook 的对外通道

每个 hook 事件对象里有个 `session: HookSessionApi` 字段：

```ts
interface HookSessionApi {
  emit_custom: (name: string, data: unknown) => void;
}
```

调一次，就往 session 的 jsonl 里 append 一行：

```json
{ "kind": "custom", "ts": 1718003600000, "name": "audit/tool-call", "data": { ... } }
```

（第 10 章 SessionEntry union 里预留的 `kind:"custom"`，现在用上了。）

**replay 会忽略 custom entry**（它不是对话、不是工具结果、不影响 context），只有外部工具 / 其他 hook 会读它。典型用途：

- **审计**：每次 tool_call 写一条，事后 `jq` 查某天跑了多少次 bash
- **跨 hook 通信**：hook A 存一个状态，hook B 用 session_id 关联去读（本章不提供读 API，作业题）
- **性能分析**：记录每次 tool 的耗时，事后 `jq 'select(.data.ms > 1000)'` 找慢工具

用法示例（`after_tool_call` 里）：

```ts
after_tool_call: ({ tool_name, args, result, session }) => {
  session.emit_custom("audit/tool", {
    tool: tool_name,
    ok: result.ok,
    content_length: result.content.length,
  });
},
```

### hook 怎么被加载进来

`hook-loader.ts` 的核心流程：

```ts
for (const f of readdirSync(dir)) {                                     // (1)
  if (!(f.endsWith(".ts") || f.endsWith(".js") || f.endsWith(".mjs"))) continue;
  const file = join(dir, f);
  try {
    const mod = (await import(file)) as { default?: unknown };           // (2)
    const hook = validateHook(mod.default, file);                        // (3)
    if (hook) out.push(hook);
    else warn(`${file} 的 default export 不符合 Hook 形状，已跳过`);
  } catch (err) {
    warn(`加载 ${file} 失败：${(err as Error).message}`);                 // (4)
  }
}
```

- **(1)** 只看三种扩展名。约定写 `.mjs`（显式 ES Module）或 `.ts`（Bun 能直接跑）。`.js` 兼容但模糊。
- **(2) `await import(file)`**：动态导入，**运行期**加载。为什么不用 `require`？Bun/Node 现在主打 ESM，`require` 在 ESM 项目里不能用。`import()` 语法是 ES2020 标准，返回一个 Promise，Promise 的值是模块对象——这里取 `mod.default` 就是默认导出的 Hook 对象。
- **(3) `validateHook`**：运行期形状校验（见下一节）。
- **(4) 加载失败打 warn、继续**——**不 throw**。坏一个 hook 不能让 mini-agent 起不来，否则用户调试自己 hook 时连 CLI 都进不去。

Bun 对 `.ts` 的 dynamic import 开箱即用（内置 transpiler）。纯 Node 环境要么用 `.mjs` 要么自己编译。

### 形状校验为什么不用 zod

```ts
function validateHook(raw: unknown, source: string): Hook | null {
  if (!raw || typeof raw !== "object") return null;
  const h = raw as Record<string, unknown>;
  if (typeof h.name !== "string" || !h.name) return null;
  const hasBefore = typeof h.before_tool_call === "function";
  const hasAfter = typeof h.after_tool_call === "function";
  if (!hasBefore && !hasAfter) return null;
  return {
    name: h.name,
    before_tool_call: hasBefore ? (h.before_tool_call as Hook["before_tool_call"]) : undefined,
    after_tool_call: hasAfter ? (h.after_tool_call as Hook["after_tool_call"]) : undefined,
  };
}
```

zod 的 schema 表达**函数字段**挺笨（`z.function()` 有，但要声明参数类型、返回类型、运行期又不真的会调用它）。对只有三条规则（有 name、至少一个处理函数、类型对）的校验来说，手写 8 行比引入 zod 的 schema 定义更清爽。

**不合法的 default export 不 throw，返回 null**——配合 loader 里的 `if (hook) out.push(hook); else warn(...)`，用户得到的是 "你的 hook 文件不对，已跳过" 的 warn，不是 crash。

### 安全：hook 不走沙箱

要明确说：**hook 是第三方代码，和 agent 主进程跑在同一个 Node/Bun VM 里，能读你的环境变量、删你的文件、发网络请求。**

这不是 bug，是有意设计——hook 需要做的事（读日志目录、写数据库、调 curl）本身就要系统权限，放进沙箱反而做不了正经事。**代价是你必须信任 hook 的来源**。

所以两条硬规则：

1. **不要加载别人的 hook 文件**。像 `curl xxx | sh` 一样危险——这是可执行代码。
2. **不要把 hook 混同 Skill**。Skill 是 prompt pack（第 9 章，就是给模型看的 markdown 文本，不可执行）；Hook 是真代码。前者风险 = 模型看到提示；后者风险 = 你机器被控。两个概念，不同目录，不同心智。

`--no-hooks` 启动参数完全禁用 hook 加载——调试 / 不信任当前机器上残留的 hook 时用。

## 最小实现

新文件：

```
src/agent/hooks.ts        ← Hook 接口 + HookRunner + makeHookSessionApi
src/agent/hook-loader.ts  ← 扫 + dynamic import + 形状校验
```

改动：

```
src/agent/loop.ts  ← 在 tool.execute 前后插 HookRunner 调用
src/cli.ts         ← loadHooks() + --no-hooks + emit_custom 接到 SessionStore
```

### Step 1：HookRunner —— before / after 两条串行链

先看 `runBefore`：

```ts
async runBefore(
  base: Omit<BeforeToolCallEvent, "session">,
  session: HookSessionApi,
): Promise<{ args: unknown } | { reject: string }> {
  let args = base.args;                                                  // (1)
  for (const h of this.hooks) {                                          // (2)
    if (!h.before_tool_call) continue;
    const out = (await h.before_tool_call({ ...base, args, session })) ?? undefined;  // (3)
    if (!out) continue;
    if (out.reject !== undefined) return { reject: out.reject };         // (4)
    if (out.args !== undefined) args = out.args;                         // (5)
  }
  return { args };
}
```

逐段：

1. **`let args = base.args`**——把初始 args（provider 传来的）作为循环变量，每个 hook 可能改写它。
2. **`for (const h of this.hooks)`** 顺序遍历。`this.hooks` 是构造函数传进来的数组，**顺序 = 加载顺序 = 文件名字母序**。
3. **`{ ...base, args, session }`**——注意这里 `args` 是**循环变量**（可能被上一轮 hook 改过），不是 `base.args`。这就是"累积"语义的实现。`?? undefined` 把 `null` 也当 undefined 处理（hook 不小心 `return null` 也算放行）。
4. **reject 短路**：`return` 立即退出整个函数。后面的 hook 不会被调。调用方（`agent/loop.ts`）通过 `"reject" in decision` 判断走哪条路。
5. **args 累积**：只改循环变量，不 return，继续下一轮。

再看 `runAfter`：

```ts
async runAfter(
  base: Omit<AfterToolCallEvent, "session">,
  session: HookSessionApi,
): Promise<{ result: ToolResult }> {
  let result = base.result;
  for (const h of this.hooks) {
    if (!h.after_tool_call) continue;
    const out = (await h.after_tool_call({ ...base, result, session })) ?? undefined;
    if (out?.result !== undefined) result = out.result;                  // 无 reject 分支
  }
  return { result };
}
```

几乎是 `runBefore` 的简化版——去掉 reject 分支。result 一路累积到最后返回。

### Step 2：makeHookSessionApi —— 把 emit_custom 接到 SessionStore

```ts
export function makeHookSessionApi(
  session_id: string,
  emit: (entry: Extract<SessionEntry, { kind: "custom" }>) => void,
): HookSessionApi {
  return {
    emit_custom(name, data) {
      emit({ kind: "custom", ts: Date.now(), name, data });
    },
  };
}
```

这是一个**工厂函数**：输入 session_id 和 "落盘方式"，输出给 hook 用的 `HookSessionApi` 对象。

为什么这样抽象？因为：
- **cli.ts** 调用时传 `(entry) => store.append(entry)` —— 真正写 jsonl
- **测试** 里传 `(entry) => captured.push(entry)` —— 捕获到数组里检查

把"具体怎么落盘"留给调用方，`makeHookSessionApi` 自己不依赖文件系统——这就是**依赖注入**（dependency injection）。第 1 章 ArkClient 的 `fetchImpl` 也是这个套路。

### Step 3：agent/loop.ts 的插入点

在 `tool.parameters.parse` 之后、`tool.execute` 之前插 runBefore，`tool.execute` 之后插 runAfter。伪码：

```ts
let args = tool.parameters.parse(args_raw);       // 第 5 章就有的 zod 校验

if (opts.hooks && opts.hook_session) {
  const decision = await opts.hooks.runBefore(
    { tool_name, args, session_id, call_id },
    opts.hook_session,
  );
  if ("reject" in decision) {
    result = { ok: false, content: `[hook rejected] ${decision.reject}` };
    // 构造一条 tool message 塞进 history，continue 到下一个 tool_call
  } else {
    args = tool.parameters.parse(decision.args);  // 二次校验
  }
}

// （reject 没命中时才会到这里）
// ...第 7 章的权限确认逻辑...
// ...tool.execute(args, ctx)...

if (opts.hooks && opts.hook_session) {
  const out = await opts.hooks.runAfter(
    { tool_name, args, result, session_id, call_id },
    opts.hook_session,
  );
  result = out.result;
}
```

**注意 before 在权限确认之前**。理由：hook reject 应该**代替**权限询问——不应该先问用户 y/n、用户点了 y、hook 再说不。那样用户体验很糟（"你怎么不早说"）。顺序是：

```
zod(args) → before hooks → 权限确认 → tool.execute → after hooks
```

### Step 4：hook-loader.ts —— 扫 + import + 校验

上面 "原理" 章讲过流程，完整代码：

```ts
export async function loadHooks(opts: LoadHooksOptions = {}): Promise<Hook[]> {
  const dir = opts.dir ?? getHooksDir();
  const warn = opts.warn ?? console.warn;
  if (!existsSync(dir)) return [];                                      // (1)

  const out: Hook[] = [];
  for (const f of readdirSync(dir)) {
    if (!(f.endsWith(".ts") || f.endsWith(".js") || f.endsWith(".mjs"))) continue;
    const file = join(dir, f);
    try {
      const mod = (await import(file)) as { default?: unknown };
      const hook = validateHook(mod.default, file);
      if (hook) out.push(hook);
      else warn(`[hooks] ${file} 的 default export 不符合 Hook 形状，已跳过`);
    } catch (err) {
      warn(`[hooks] 加载 ${file} 失败：${(err as Error).message}`);
    }
  }
  return out;
}
```

- **(1)** 目录不存在返空数组。首次安装 mini-agent 的用户不需要手动 `mkdir ~/.mini-agent/hooks`。
- **`opts.dir`** / **`opts.warn`** 都支持注入——测试里传临时目录和捕获数组，**不污染真实 `~/.mini-agent/hooks/`**。又是同一个依赖注入套路。

### Step 5：cli.ts 的布线

```ts
const hooks = flags.no_hooks
  ? new HookRunner([])                                                  // (1)
  : new HookRunner(await loadHooks());
const hook_session = makeHookSessionApi(session_id, (entry) => store.append(entry));

// 打印 banner 时展示
if (hooks.count > 0) console.log(`hooks: ${hooks.names().join(", ")}`);

// 传给 agentLoop
agentLoop({ ..., hooks, hook_session });
```

- **(1) `--no-hooks`** 传空数组进 HookRunner，相当于加载 0 个 hook——`agentLoop` 里检测 `opts.hooks` 存在，但 `runBefore` / `runAfter` 遍历空数组直接返回 `{ args }` / `{ result }`，0 性能开销。

## 跑一跑

### 写个审计 hook

```bash
mkdir -p ~/.mini-agent/hooks
cat > ~/.mini-agent/hooks/99-audit.mjs <<'EOF'
export default {
  name: "audit",
  after_tool_call: ({ tool_name, result, session }) => {
    session.emit_custom("audit/tool", { tool: tool_name, ok: result.ok });
  },
};
EOF
```

启动：

```
$ bun run src/cli.ts
mini-agent 0.1.0-ch12
session: s_xxx
model: doubao-seed-1-6-250615
tools: read, write, edit, bash, grep, glob, ls
hooks: audit                    ← 加载成功会显示

> ls ./src
[tool] bash({"command":"ls ./src"})... ✓
agent/  commands/  config/  provider/  session/  tools/  ...
> /exit
```

看 jsonl：

```bash
jq -c 'select(.kind=="custom")' ~/.mini-agent/sessions/s_xxx.jsonl
```

```
{"kind":"custom","ts":1718003600000,"name":"audit/tool","data":{"tool":"bash","ok":true}}
```

### 再写个 "拦 rm -rf" 的 hook

```bash
cat > ~/.mini-agent/hooks/00-guard.mjs <<'EOF'
export default {
  name: "guard",
  before_tool_call: ({ tool_name, args }) => {
    if (tool_name === "bash" && /\brm\s+-rf\b/.test(args.command)) {
      return { reject: "禁止 rm -rf；请先手动确认" };
    }
  },
};
EOF
```

数字前缀 `00-` 保证它在 `99-audit` 之前跑（但这里其实顺序无所谓——guard 是 before，audit 是 after，完全不冲突）。

试：

```
> 删掉 /tmp/foo 整个目录
[tool] bash({"command":"rm -rf /tmp/foo"})... ✗
我被一个 hook 拦下来了（"禁止 rm -rf；请先手动确认"）。要不我试试用 `mv /tmp/foo /tmp/foo.trash` 软删除？
```

注意模型**看到 reject 消息自己换了方案**——这就是 hook 的价值：强约束不让它碰红线，软约束通过消息文字引导。

### 调试时禁用

```
bun run src/cli.ts --no-hooks
```

banner 里不会有 `hooks: ...` 行，任何 hook 目录里的代码都不跑。

### 跑测试

```bash
bun test
```

```
 115 pass
 1 skip
 0 fail
```

本章新增 9 个测试：

- `HookRunner.runBefore`：空链 passthrough / reject 短路 / args 累积 / undefined 放行（4 个）
- `HookRunner.runAfter`：result 链式累积 / 空链 passthrough（2 个）
- `makeHookSessionApi`：emit_custom 产出正确 entry（1 个）
- `loadHooks`：目录不存在返 `[]` / 加载合法 hook 跳过畸形 hook（2 个，其中第二个里写了一个临时目录塞两个 `.mjs` 文件验证）

## 坑 / 边界

1. **hook 里抛异常不炸 agent**，但错误信息会泄露给模型。`agent/loop.ts` 外层 catch 包住了 runBefore/runAfter，hook 里 `throw new Error("xxx")` 会被捕获成一条 `{ok:false, content: "xxx"}` 塞回模型。所以**别在 hook 的异常消息里放敏感字符串**——模型看得到。

2. **after hook 把 `ok: false` 翻成 `ok: true` 很危险**。如果 tool 实际失败但 hook "善意地" 修成成功，模型以为一切 OK 继续跑，bug 藏得很深。团队规约：**only flip `true → false`**，不反向。想修 content 请保持 ok 值不变。

3. **hook 改 args 必须保持 schema**。写 `{ args: "hello" }` 喂给 schema 是 object 的工具，第二次 zod.parse 会抛。这是**安全网**不是保证——你 hook 改成啥样自己负责。

4. **dynamic import 的模块缓存**。改了 hook 文件得**重启 mini-agent** 才生效。Bun 支持 `import("file?t=" + Date.now())` 拿最新版本绕过缓存，但教学版不做——"改 hook = 重启" 比"hot reload"更可预测。

5. **hook 顺序靠文件名**。要显式控制加 `00-` / `10-` / `99-` 前缀。没前缀时按字母顺序——`audit.mjs` 在 `guard.mjs` 前，可能不是你想要的。

6. **跨 hook 共享状态别用模块顶层变量**。每个 hook 文件是一个独立 module，理论上模块顶层 `let state = ...` 是有的，但重启 / 重新加载时会重置，且多个 hook 想共享就要互相 import 耦合。推荐用 `session.emit_custom` 写一条临时 entry，对方用 `session_id` 关联读（本章作业里补读 API）。

7. **hook 不能阻断 `abort_signal`**。用户 Ctrl-C 时 `tool.execute` 会被 abort，但**正在跑的 hook 不会被中断**——hook 是你写的代码，没接 AbortSignal。想让 hook 响应中断，自己 `event` 里拿 `ctx.abort_signal`（本章没暴露，作业题）。

## 对照 pi-mono

- `packages/coding-agent/src/core/extensions/types.ts` —— pi-mono 的 25+ 事件枚举。看一眼就知道我们为什么克制
- `packages/coding-agent/src/core/extensions/runner.ts` —— pi-mono runner 更复杂：hook 可以声明优先级（数字越小越先）、可以 async 并行（无状态 hook 用 Promise.all）、事件可被取消。mini-agent 只走顺序串行
- `packages/coding-agent/src/core/extensions/loader.ts` —— pi-mono loader 支持 npm package 形式的扩展（`import { hook } from "my-pkg"`），不只是单文件

对照重点：pi-mono 把扩展系统做成**内核能力**——permission / sandbox / skill / compact 都走同一套事件钩子，内核模块自己也挂 hook。mini-agent 把扩展系统做成**用户能力**——内核直接写死（permission 是独立模块、sandbox 是独立模块），hook 只给用户加自己的行为。前者接口面大但接口统一；后者学习成本低但将来要扩到"给内部模块也用"就得重构。小工具用后者合适；要做团队框架建议抄 pi-mono。

## 本章作业（可选）

1. **新事件**：加 `on_turn_end` 事件，参考 `runBefore` / `runAfter` 的 runner 形状自己写一条 `runTurnEnd`。event 字段包含 `turn_messages: AgentMessage[]`。
2. **stateful API**：给 `HookSessionApi` 加 `get_custom(name: string)`，按 name 从 session jsonl 里读**最后一条** `kind:"custom"` entry 的 data。这样 hook A 存状态 hook B 读状态不用互相 import。
3. **实用 hook**：写 `record-command.mjs`—— 每次 bash 的完整 command + 时间 + ok 结果写到 `~/.mini-agent/commands/YYYY-MM-DD.log`，按日期分文件。
4. **挑战**：给 hook event 加 `abort_signal: AbortSignal` 字段，hook 里长时间运行的逻辑（比如 `await fetch(...)`）可以 `signal.addEventListener("abort", ...)` 响应 Ctrl-C。

## 章末 Checkpoint

`ch12-end` —— Hook 系统就位。**mini-agent 从本章起不靠改源码加行为**。你现在理解了：

- Hook 是什么（类比 Express middleware / Git hooks）
- 为什么只做两个事件（教学内核小、心智统一就行）
- before / after 事件各能做什么、返回值三种形态语义
- 多 hook 串行 + reject 短路 + args/result 累积
- 为什么 hook 改过的 args 要再走一次 zod
- `emit_custom` 怎么让 hook 写 session jsonl
- hook 加载流程（dynamic import / 形状校验 / 失败不阻塞）
- hook 是可执行代码、不走沙箱、不要乱装别人的
- `--no-hooks` 用于调试
- 文件名前缀 `00-` / `99-` 是约定俗成的顺序控制手段

下一章做**Slash 命令 + CLI 旗标 + 单文件二进制打包**，把 mini-agent 从"本地能跑"变成"装一次用一年的工具"，主线收束。
