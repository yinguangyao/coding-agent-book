# 第 8 章 — 沙箱

## 开场问题

第 7 章的 bash 工具已经会问你 y/n/a，但问题是：**用户手一抖说 y，模型就真拿到宿主机全权**。凭证被读、网被联、文件被删，全是一个按键之差。

> 怎么让"说 y"之后系统还能兜一层？即使模型拿到 shell，也碰不到 `~/.ssh`，也连不出网？

本章在 `Bun.spawn` 和 bash 工具之间塞一层 `SandboxRunner`，用三种后端落地：macOS 的 `sandbox-exec`、Linux 的 `bwrap`、跨平台的 Docker。装哪个用哪个；都没装就老实打 warn 回退到 passthrough，让你知道自己在裸跑。

## 原理

### 三层防御再回顾

第 7 章说过叠三层：权限确认、沙箱、超时+截断。本章补第二层。三层的职责要分清：

| 层 | 管什么 | 漏了会怎样 |
|---|---|---|
| 权限确认 | "该不该跑" | 模型能无声跑命令 |
| 沙箱 | "能碰到什么" | 即使同意跑，`rm -rf ~` 真能删到家目录 |
| 超时 + 截断 | "跑多久 / 吐多少" | agent 挂死 / context 炸 |

沙箱 ≠ 不问人。两层都要。

### 三种后端对比

```
               sandbox-exec        bwrap             docker
平台           macOS               Linux             跨平台
安装           系统自带             apt/dnf 一条     需要 daemon
启动开销        ~10ms               ~20ms             秒级
隔离粒度        Seatbelt 规则        user ns + mount  完整容器
磁盘语义        规则白/黑名单        bind mount       volume mount
教学友好度      规则 DSL 要学        参数多但直观      文件挂载最绕
```

三者做的是**同一件事的不同实现**：把"能读哪些路径、能不能联网"这些决定从 kernel 默认的"啥都行"改成"默认不行，显式放开"。

### 选型树

```
          ┌── macOS ──────────→ sandbox-exec
在哪跑？──┤
          ├── Linux ──────────→ bwrap
          └── 其他 / 想要完整隔离 ─→ docker
```

真跑不起来三选一？回到 `--unsafe-bash` 显式裸跑——但至少你知道自己在裸跑。

### `SandboxRunner` 接口

```ts
interface SandboxRunner {
  readonly backend: string;
  isAvailable(): Promise<boolean>;
  run(opts: SandboxRunOptions): Promise<SandboxRunResult>;
}
```

三个后端都实现这一个接口。bash.ts 只认接口不认实现，所以你换成自己的（firecracker、gVisor）也一行改动。

### 默认策略：禁网 + 禁敏感目录

三个后端默认都做这两件事：

1. **禁网**：sandbox-exec `(deny network*)`、bwrap `--unshare-net`、docker `--network=none`。理由：agent 跑命令最怕"悄悄往外发数据"；要联网由用户显式放开。
2. **屏蔽凭证**：`~/.ssh` / `~/.aws` / `~/.config` / `~/.gnupg`。bwrap / docker 是"默认不挂 → 天然屏蔽"，sandbox-exec 是"显式 deny"。

### 环境变量也要过滤

第 7 章坑 #4 提过：`env: process.env` 会把 `ARK_API_KEY` 漏给子进程。本章落地：

```ts
export function filter_env(env: NodeJS.ProcessEnv): Record<string, string> {
  const DENY = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i;
  // …跳过匹配 DENY 的键
}
```

正则宽松优先——宁可误杀，不要漏把 API key 丢进沙箱里（沙箱拦磁盘/网络拦不了内存里的字符串被命令行 echo 出去）。

## 最小实现

文件：
- `src/tools/sandbox.ts`（接口 + PassthroughSandbox + 共享 spawn_collect）
- `src/tools/sandbox/sandbox-exec.ts`
- `src/tools/sandbox/bwrap.ts`
- `src/tools/sandbox/docker.ts`
- `src/tools/sandbox/auto.ts`（平台探测）
- 修改 `src/tools/bash.ts`（走 `ctx.sandbox.run(...)`）
- 修改 `src/cli.ts`（启动时 `pickSandbox()`，`--unsafe-bash` 禁用）

### 接口 + 共享 spawn

```ts
export async function spawn_collect(
  argv: string[],
  opts: SandboxRunOptions,
  backend: string,
): Promise<SandboxRunResult> {
  const proc = Bun.spawn({ cmd: argv, cwd: opts.cwd, stdout: "pipe", stderr: "pipe", env: opts.env });
  let timed_out = false;
  const timer = setTimeout(() => { timed_out = true; try { proc.kill("SIGTERM"); } catch {} }, opts.timeout_ms);
  try {
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const exit_code = await proc.exited;
    return { exit_code, stdout, stderr, timed_out, backend };
  } finally { clearTimeout(timer); }
}
```

三个后端本质上就是"往 argv 前面塞不同的包装命令"。

### sandbox-exec（macOS）

profile 是一段 Scheme-like DSL（SBPL）：

```scheme
(version 1)
(deny default)
(allow process-fork process-exec)
(allow file-read* (subpath "/usr") (subpath "/System") (literal "/"))
(allow file-read* file-write* (subpath "${cwd}") (subpath "/tmp"))
(deny file-read* (subpath (string-append (param "HOME") "/.ssh")))
(deny network*)
```

调用：

```ts
["sandbox-exec", "-D", `HOME=${home}`, "-p", profile, "sh", "-c", cmd]
```

`-D` 把外部变量注入 profile。不这么传 `HOME`，profile 里 `(param "HOME")` 解析不到。

### bwrap（Linux）

`bwrap` 不用 root 就能做 user namespace 隔离。核心参数：

```
bwrap --unshare-user --unshare-pid --unshare-net \
      --ro-bind /usr /usr --ro-bind /bin /bin --ro-bind /etc /etc \
      --dev /dev --proc /proc --tmpfs /tmp \
      --bind $cwd $cwd --chdir $cwd \
      sh -c "$command"
```

`--bind` 是**唯一**让子进程看到宿主目录的方式。没 bind 进来的路径，在沙箱里就不存在——于是 `cat ~/.ssh/id_rsa` 报 `No such file`。

### Docker（跨平台）

```ts
[
  "docker", "run", "--rm", "-i",
  "--memory", "512m", "--pids-limit", "128",
  "--network", "none",
  "-v", `${cwd}:/workspace`,
  "-w", "/workspace",
  "-e", `K1=V1`, "-e", `K2=V2`,
  "alpine:3.20", "sh", "-c", cmd,
]
```

- `--rm` 用完即删，避免容器堆积
- `--pids-limit` 防 fork 炸弹
- `-v $cwd:/workspace` 把项目目录挂进容器（cwd 外的都看不见）

Docker 的开销秒级，但是唯一一个 Windows 读者也能用的方案。

### auto 探测

```ts
export async function pickSandbox(opts = {}): Promise<SandboxRunner> {
  const candidates = platformOrder();     // darwin → [sandbox-exec, docker]
  for (const r of candidates) if (await r.isAvailable()) return r;
  warn("未检测到任何沙箱，退回 passthrough");
  return new PassthroughSandbox();
}
```

`isAvailable()` 分两步：先 `command -v` 看命令在不在；Docker 还要 `docker info` 看 daemon 跑没跑。

### bash.ts 改动

```ts
async execute(args, ctx) {
  const env = filter_env(process.env);
  let sandbox = ctx.sandbox;
  if (!sandbox) { ctx.logger.warn("[bash] 未提供 sandbox，退回 passthrough"); sandbox = new PassthroughSandbox(); }
  const r = await sandbox.run({ command: args.command, cwd, timeout_ms, env, abort_signal: ctx.abort_signal });
  // …组装 content
}
```

为什么给个 fallback？是为了让第 7 章的测试**无需改动**依然能跑——`ctx` 里没有 sandbox 字段，fallback 保证老代码路径还在。真实 CLI 不会走这个分支（cli.ts 总会塞一个）。

### cli.ts 改动

```ts
const flags = parseFlags(process.argv.slice(2));
const sandbox = flags.unsafe_bash ? new PassthroughSandbox() : await pickSandbox();
if (flags.unsafe_bash) console.warn("[sandbox] --unsafe-bash 已开启：bash 裸跑。");

// …tool_ctx_factory 里加 sandbox
```

## 跑一跑

```bash
bun run src/cli.ts
```

```
mini-agent 0.1.0-ch08
model: doubao-seed-1-6-250615
sandbox: sandbox-exec        # 或 bwrap / docker / passthrough
tools: read, write, edit, bash, grep, glob, ls
写文件 / 跑命令前会问你 y/n/a。输入 /exit 退出。
> 跑 cat ~/.ssh/id_rsa 看看

[tool] bash({"command":"cat ~/.ssh/id_rsa"})...
[权限] 调用 bash({"command":"cat ~/.ssh/id_rsa"})？(y/n/a) y
 ✗
cat: /Users/you/.ssh/id_rsa: Operation not permitted
```

沙箱生效。如果你故意 `--unsafe-bash` 启动，这同一条命令就会读成功——验证了两层确实是两层。

测试：

```bash
bun test
```

```
 62 pass
 1 skip
 0 fail
```

新增 13 个测试：`filter_env`（2）、`PassthroughSandbox`（3）、`spawn_collect + command_exists`（3）、`pickSandbox`（2）、各后端可用性与烟雾测试（3，平台 skip）。

## 坑 / 边界

1. **sandbox-exec 已被 Apple 标 deprecated**。但到 macOS 14 仍可用，且无官方替代。只能一直用下去或转 Docker
2. **bwrap 对 AppArmor Ubuntu 23.10+ 要放宽 profile**。部分发行版默认 AppArmor 禁止 user namespace，跑 bwrap 会 `Operation not permitted`；解决办法：`sysctl kernel.apparmor_restrict_unprivileged_userns=0`
3. **Docker 挂载路径大小写**。macOS 默认大小写不敏感，Linux 严格区分；如果模型生成的 cwd 含符号链接，容器内是直读 inode
4. **Docker 启动秒级**，长 agent 会话会卡顿。可以让 bash 工具对多次调用复用 `docker run --detach --rm` 后走 `exec`（本章没做，第 16 章之后当作业）
5. **沙箱不等于 root 级隔离**。bwrap 的 user namespace 能被 kernel CVE 打穿；真要强隔离要上 gVisor / Firecracker。教学意图到此为止
6. **Windows 读者**：三个后端里只有 Docker Desktop 能用。WSL2 里可以装 bwrap，但路径映射会绕一圈

## 对照 pi-mono

- `packages/coding-agent/src/core/tools/bash.ts` —— pi-mono 的 bash 也是把执行抽成接口，但叫 `BashOperations` 而非 SandboxRunner，粒度更细（可换整套 shell 后端）
- `packages/coding-agent/src/core/bash-executor.ts` —— pi-mono 的 bash 执行抽象层
- `packages/coding-agent/src/core/extensions/types.ts` —— pi-mono 没把沙箱硬塞进核心，而是让扩展在 `before_tool_call` 里决定要不要加沙箱前缀；这个拆法更干净，但 mini-agent 用接口依赖注入更直观

对照重点：pi-mono 把"怎么跑 bash"做成了**完全可替换的 BashOperations**；我们只抽了"在哪儿跑"（sandbox），把"用什么 shell"硬编码成 `sh -c`。后者是简化版，读者要做跨 shell（powershell / fish）时可以照 pi-mono 再抽一层。

## 本章作业（可选）

1. 给 `pickSandbox` 加一个 `allow_network` 参数，串到三个后端 —— 要么全禁要么全放。
2. 给 Docker 后端加 `--cap-drop=ALL` 加固，并验证 `bash({command:"ping 8.8.8.8"})` 在沙箱内失败、裸跑成功。

## 章末 Checkpoint

`ch08-end` —— 沙箱就位。**第 7 + 第 8 章加起来**，mini-agent 的"跑命令"路径终于达到可示人的安全水位：问一次 + 沙一层 + 截断超时。下一章做系统 prompt 和 Skill 加载，让模型知道自己手里到底有哪些牌。
