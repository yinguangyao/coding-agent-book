# 第 12 章 — Hook & 扩展系统

## 开场问题

到第 11 章，mini-agent 已经是个能干活的小工具——但**每次想加新行为都得改源码**。想做审计日志？动 `agent/loop.ts`。想拦某条危险命令？再动一次。想给每次 bash 调用自动 `echo "[$(date)]" &&` 前缀？再动一次。

> 怎么让用户在不动源码的前提下，在工具调用前后插自己的代码？同时又不让扩展系统炸到接口边界？

本章做**两个事件**的 hook 系统：`before_tool_call`（可改 args / reject）与 `after_tool_call`（可改 result）。够用，克制——pi-mono 的扩展系统有 25+ 事件，我们取 2 个够读者掌握心智。

## 原理

### 为什么只有两个事件

看一眼 pi-mono：

```
on_session_start / on_session_end
on_turn_start / on_turn_end
on_message_complete / on_message_delta
before_tool_call / after_tool_call
on_compaction / on_fork
on_permission_request / on_permission_decided
... 还有十几个
```

全做给读者，95% 的事件只会在 1% 的插件里用到。我们留最常用的两个：

- **before_tool_call**：拦危险操作、改 args（加 `--dry-run`、限制 cwd）、做审计
- **after_tool_call**：改 result（redact 输出里的密钥）、记录结果、触发通知

读者内化这两个事件 + runner 串行语义后，自己把 `on_message_complete` 加进来是照葫芦画瓢的事。**先建心智，后加事件**。

### Hook 合约

```ts
interface Hook {
  name: string;
  before_tool_call?: (event) => void | { args?: unknown; reject?: string };
  after_tool_call?: (event) => void | { result?: ToolResult };
}
```

返回值语义刻意精简：

| `before` 返回 | 效果 |
|---|---|
| `undefined` | 放行 |
| `{ args: newArgs }` | 放行，**换 args**（会重新 zod 校验） |
| `{ reject: reason }` | 不执行，把 `{ok:false, content: "[hook rejected] ${reason}"}` 喂回模型 |

| `after` 返回 | 效果 |
|---|---|
| `undefined` | 放行 |
| `{ result: newResult }` | 替换 result |

多个 hook 怎么串：

- **before**：顺序执行；`reject` 短路；`args` 累积（上一个改过的 args 传给下一个）
- **after**：顺序执行；`result` 累积；**无短路**（每个 hook 都有权看）

### 为什么 before 要再走一次 zod

Hook 可以把 `args` 改成任何形状——包括不合法的。如果不再校验直接喂给 tool.execute，就绕过了 tool 自己的参数契约。规矩是：

```ts
let args = tool.parameters.parse(args_raw);  // 第一次：provider 产出
// ...before hook 链...
args = tool.parameters.parse(decision.args);  // 第二次：hook 改写后
result = await tool.execute(args, ctx);
```

第二次失败 → `zod` 抛错 → 被外层 catch 塞成 `{ok:false}`。**让 hook 写坏代码变成工具调用失败，而不是 agent 崩溃**。

### Hook 能写 session entry

每个 hook 收到一个 `session: HookSessionApi`：

```ts
interface HookSessionApi {
  emit_custom(name: string, data: unknown): void;
}
```

写出来就是一条 `kind: "custom"` entry（第 10 章契约）：

```json
{ "kind": "custom", "ts": 1718003600000, "name": "audit/tool-call", "data": { "tool": "bash", ... } }
```

replay 会忽略 custom entries，只有 hook / 外部工具会去读。典型用途：

- 审计：每次 tool_call 写一条
- 跨 hook 通信：hook A 记录状态，hook B 读
- 事后分析：`jq 'select(.kind=="custom" and .name=="perf/slow")' session.jsonl`

### 动态加载：dynamic import

扫 `~/.mini-agent/hooks/*.ts`，每个文件 `await import()`：

```ts
const mod = await import(file);
const hook = validateHook(mod.default, file);
if (hook) out.push(hook);
```

Bun 对单文件 `.ts` 的 dynamic import 开箱即用（走自带 transpiler）。Node 环境要读者自己 `.mjs` 或编译。

加载失败**不阻塞启动**——`try/catch` 里把异常转成 warn。坏一个 hook 不该让 agent 起不来。

### 安全

> hook 不走沙箱。

这个决定要显式说：hook 文件在你自己机器上，我们当它可信。但——

- **不要加载来源不明的 hook**。它可以读你的 API key、删你的文件
- **不要把 hook 跟 skill 混了**。Skill 是 prompt pack（只是给模型看的 markdown），hook 是真代码，两件事

本章 README 里会用粗体再强调一次。

## 最小实现

新文件：

```
src/agent/hooks.ts        ← Hook 接口 + HookRunner + HookSessionApi
src/agent/hook-loader.ts  ← 扫描 + dynamic import + 形状校验
```

改动：

```
src/agent/loop.ts         ← 在 tool execute 前后插 HookRunner 调用
src/cli.ts                ← loadHooks()、--no-hooks、emit_custom 接到 SessionStore
```

### HookRunner 串联

```ts
async runBefore(base, session) {
  let args = base.args;
  for (const h of this.hooks) {
    if (!h.before_tool_call) continue;
    const out = (await h.before_tool_call({ ...base, args, session })) ?? undefined;
    if (!out) continue;
    if (out.reject !== undefined) return { reject: out.reject };   // 短路
    if (out.args !== undefined) args = out.args;                    // 累积
  }
  return { args };
}

async runAfter(base, session) {
  let result = base.result;
  for (const h of this.hooks) {
    if (!h.after_tool_call) continue;
    const out = (await h.after_tool_call({ ...base, result, session })) ?? undefined;
    if (out?.result !== undefined) result = out.result;
  }
  return { result };
}
```

注意：before 里每次把**最新的 args** 再传给下一个 hook（`{ ...base, args, session }`）——这样 hook B 看到的是 hook A 改过之后的版本，而不是 provider 原始 args。

### agent/loop.ts 插入点

```ts
let args = tool.parameters.parse(args_raw);

if (opts.hooks && opts.hook_session) {
  const decision = await opts.hooks.runBefore({ tool_name, args, session_id, call_id }, opts.hook_session);
  if ("reject" in decision) {
    result = { ok: false, content: `[hook rejected] ${decision.reject}` };
    // ...注入 tool 消息，continue
  }
  args = tool.parameters.parse(decision.args); // 再校验
}

// ...权限检查 + tool.execute...

if (opts.hooks && opts.hook_session) {
  const out = await opts.hooks.runAfter({ tool_name, args, result, session_id, call_id }, opts.hook_session);
  result = out.result;
}
```

**before 在权限检查之前**。理由：hook 决定要不要拦，不耽误用户再被问一次 y/n。反过来的顺序就是"用户说 y 了，hook 才说不"——用户体验差。

### hook-loader.ts 的形状校验

```ts
function validateHook(raw, source): Hook | null {
  if (!raw || typeof raw !== "object") return null;
  const h = raw as Record<string, unknown>;
  if (typeof h.name !== "string" || !h.name) return null;
  const hasBefore = typeof h.before_tool_call === "function";
  const hasAfter = typeof h.after_tool_call === "function";
  if (!hasBefore && !hasAfter) return null;
  return { name: h.name, before_tool_call: ..., after_tool_call: ... };
}
```

不用 zod。理由：`Hook` 里都是函数字段，zod 函数 schema 笨且没收益。粗手写足够。

### cli.ts 里的 emit_custom 通道

```ts
const hooks = flags.no_hooks ? new HookRunner([]) : new HookRunner(await loadHooks());
const hook_session = makeHookSessionApi(session_id, (entry) => store.append(entry));

agentLoop({ ..., hooks, hook_session });
```

`makeHookSessionApi` 把 `emit_custom` 连到 `SessionStore.append`——hook 调一次 emit_custom，就落一行 `kind:"custom"` 到 jsonl。

## 跑一跑

写个审计 hook：

```bash
mkdir -p ~/.mini-agent/hooks
cat > ~/.mini-agent/hooks/audit.mjs <<'EOF'
export default {
  name: "audit",
  after_tool_call: ({ tool_name, args, result, session }) => {
    session.emit_custom("audit/tool", { tool: tool_name, ok: result.ok });
  },
};
EOF
```

启动：

```
bun run src/cli.ts
mini-agent 0.1.0-ch12
session: s_...
...
hooks: audit
> ls ./src
[tool] bash({"command":"ls ./src"})... ✓
...
> /exit
```

看结果：

```bash
jq -c 'select(.kind=="custom")' ~/.mini-agent/sessions/<id>.jsonl
{"kind":"custom","ts":1718003600000,"name":"audit/tool","data":{"tool":"bash","ok":true}}
```

再写个"拦 rm"hook：

```js
// ~/.mini-agent/hooks/guard.mjs
export default {
  name: "guard",
  before_tool_call: ({ tool_name, args }) => {
    if (tool_name === "bash" && /\brm\s+-rf\b/.test(args.command)) {
      return { reject: "禁止 rm -rf；请先手动确认" };
    }
  },
};
```

测试：

```bash
bun test
```

```
 115 pass
 1 skip
 0 fail
```

新增 9 个测试：`HookRunner.runBefore`（4，含 reject 短路 / args 累积）、`HookRunner.runAfter`（2）、`makeHookSessionApi`（1）、`loadHooks`（2，形状校验 + 缺目录）。

## 坑 / 边界

1. **hook 报错不该炸 agent**。`loop.ts` 外层 catch 已经包住 runBefore/runAfter 调用——hook 里抛错会被 catch 成 `{ok:false, content: 错误信息}` 注回模型，不会让整个 turn 崩。但 **hook 本身的错误信息会泄露给模型**，写 hook 时别在异常里塞敏感字符串
2. **after hook 改 result.ok 的代价**：如果 tool 实际失败但 hook 把 `ok: true` 灌回去，模型会继续假装一切正常。一个"善意的"修复 hook 可能把 bug 藏得很深。建议：only flip ok from true→false，不反向
3. **hook 修改的 args 会被 zod 拒**：写 `{ args: "hello" }` 给一个 schema 是 object 的工具，`parameters.parse` 会抛。第二次校验是**安全网**，不是"保证你能随便改"。读者 hook 必须保持 args 形状
4. **dynamic import 的缓存**：改完 hook 文件要重启 agent 才生效。Bun 支持 `import` 加 `?t=${Date.now()}` 拿新版本，但本章不做——教学上"改 hook = 重启"更直观
5. **hook 顺序**：目前按 `readdirSync` 的结果（文件名 alphabet 排序）。要显式排序的读者往文件名前面加数字前缀：`00-guard.mjs`、`10-audit.mjs`
6. **跨 hook 共享状态**：两个 hook 要共享状态时不要用模块变量（multiple evaluations 可能重置）。用 `session.emit_custom` 写一个临时 entry，对方用 `session_id` 关联来读——或者做个共享 state 的 API（本章没做）

## 对照 pi-mono

- `packages/coding-agent/src/core/extensions/types.ts` —— pi-mono 的 25+ 事件枚举。看一眼就知道我们为什么克制
- `packages/coding-agent/src/core/extensions/runner.ts` —— pi-mono 的 runner 更复杂：支持优先级、async 并行、事件取消。mini-agent 只走顺序串行
- `packages/coding-agent/src/core/extensions/loader.ts` —— pi-mono 的 loader 支持 yarn workspace / npm package 形式的 extension，不只是单文件

对照重点：pi-mono 把扩展系统做成**内核能力**（permission / sandbox / skill / compact 都走同一套事件钩子）；mini-agent 把扩展系统当**用户能力**（内核直接写死，用户用 hook 加）。前者更正统但接口面大，后者教学清爽。读者真要做大型 agent，pi-mono 的做法值得抄——但不是一上手就学。

## 本章作业（可选）

1. 加 `on_turn_end` 事件：参考 HookRunner 的形状，自己挂一个新 event
2. 给 hook 一个"stateful"的 API：`session.get_custom(name)` 按 name 读最新一条 custom entry
3. 写个实用 hook："record-command"——把每次 bash 的完整 command 写到 `~/.mini-agent/commands.log`，按日期分文件

## 章末 Checkpoint

`ch12-end` —— hook 系统就位。**mini-agent 的行为从这章起不再靠改源码扩展**。下一章做 slash 命令 + 打包发布，把 `/help` / `/model` / `/fork` 等交互命令和 `bun build --compile` 的单文件二进制做出来，主线收束。
