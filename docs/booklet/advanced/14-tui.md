# 第 14 章（进阶）— TUI

> 前置：完成主线第 0–13 章。本章建议从 `ch13-end` 开 `ch14-tui` 分支独立做。

## 开场问题

到第 13 章 mini-agent 用 readline 跑得不错——但**它不是 TUI**。流式输出会把上一行回填覆盖；用户输到一半的命令被模型输出冲走；改不了主题色；多窗口/状态栏更不可能。

> 如何给一个 readline 应用换上"会闪、能滚、能拼版"的终端 UI——同时保留原来的请求/响应骨架？

本章实现一个**最小 TUI**：状态栏 + 滚动消息列表 + 输入框，用 ANSI 转义码 + raw mode，不依赖 ink / blessed / React-for-CLI。

## 原理

### 终端就是个状态机

- **写 stdout** = 改屏幕状态
- **ANSI 转义码** = 状态机指令（光标、颜色、清行）
- **raw mode** = 关掉行缓冲，每次按键都即时拿到（含 Esc 序列）

三件套：

```
\x1b[2J          清屏
\x1b[H           光标回 (0,0)
\x1b[<n>;<m>H    光标到 (n,m)
\x1b[K           清当前行
\x1b[s / \x1b[u  保存 / 恢复光标位置
```

### 渲染策略：增量 vs 全量

- **全量**：每帧清屏重画——简单，但闪、滚动条断
- **增量**：只重画变化的行——快、平滑，但脏区追踪烦
- **折中（mini-agent 推荐）**：把屏幕分**固定区域**（顶栏、消息区、底部输入），每帧只重画变化的区域

### 按键解析

stdin 在 raw mode 下是字节流：

- 普通字符 → 一字节
- 方向键 → `\x1b[A/B/C/D`（Esc 序列）
- Ctrl-C → `\x03`
- Backspace → `\x7f`（macOS）or `\x08`

写一个状态机吃字节：见到 `\x1b` 就进入"读 escape 序列"模式，超时回退当作单 Esc。

## 最小实现（branch `ch14-tui`）

```
src/tui/
  renderer.ts        # 终端写入抽象（光标、清行、彩色）
  keys.ts            # 字节流 → 按键事件
  components/
    status-bar.ts    # 顶栏：model | session | tokens
    message-list.ts  # 滚动消息历史
    input.ts         # 底部输入，带光标
  app.ts             # 组装上面三块，wire 到 agentLoop
```

renderer 大致这样：

```typescript
export class TerminalRenderer {
    private buf: string[] = [];
    constructor(private out = process.stdout) {}

    moveTo(row: number, col: number): this {
        this.buf.push(`\x1b[${row};${col}H`);
        return this;
    }
    clearLine(): this { this.buf.push("\x1b[K"); return this; }
    write(s: string): this { this.buf.push(s); return this; }

    flush(): void {
        this.out.write(this.buf.join(""));
        this.buf.length = 0;
    }
}
```

把所有 escape 拼到一个 buffer 一次 write，避免中间态被用户看到（**双缓冲心智**，但不需要真正双 framebuffer）。

按键解析：

```typescript
export type KeyEvent =
  | { kind: "char"; ch: string }
  | { kind: "ctrl"; key: string }
  | { kind: "arrow"; dir: "up" | "down" | "left" | "right" }
  | { kind: "backspace" }
  | { kind: "enter" };

export function* parseKeys(bytes: Uint8Array): Generator<KeyEvent> {
    let i = 0;
    while (i < bytes.length) {
        const b = bytes[i]!;
        if (b === 0x1b && bytes[i + 1] === 0x5b) {
            // CSI: \x1b[A/B/C/D
            const dir = { 0x41: "up", 0x42: "down", 0x43: "right", 0x44: "left" }[bytes[i + 2]!];
            if (dir) { yield { kind: "arrow", dir: dir as any }; i += 3; continue; }
        }
        if (b === 0x0d || b === 0x0a) { yield { kind: "enter" }; i++; continue; }
        if (b === 0x7f || b === 0x08) { yield { kind: "backspace" }; i++; continue; }
        if (b < 0x20) { yield { kind: "ctrl", key: String.fromCharCode(b + 96) }; i++; continue; }
        yield { kind: "char", ch: String.fromCharCode(b) };
        i++;
    }
}
```

启用 raw mode：

```typescript
process.stdin.setRawMode(true);
process.stdin.on("data", (chunk) => {
    for (const ev of parseKeys(chunk)) handleKey(ev);
});
```

把它接到现有的 `agentLoop` 上：在 `--tui` 旗标下走 TUI app，否则走 readline——两条路径**并存**，不破坏第 13 章的 print 模式。

## 跑一跑

```bash
$ mini-agent --tui
┌──────────────────────────────────────────────────────────┐
│ mini-agent 0.1.0  │ doubao-seed-1-6  │ tokens: 1.2k/128k │
├──────────────────────────────────────────────────────────┤
│ user> 看下 README                                        │
│ assistant> [tool] read(README.md)... ✓                  │
│ assistant> 这个项目是…                                    │
├──────────────────────────────────────────────────────────┤
│ > _                                                      │
└──────────────────────────────────────────────────────────┘
```

## 坑与边界

**resize 事件**：用户拖窗口时会触发 `process.stdout` 的 `resize`。监听并重画整个屏幕——增量在 resize 这一帧不省事。

**raw mode 退出泄漏**：`process.exit()` 之前必须 `setRawMode(false)`，否则用户回到 shell 终端是坏的。注册 `exit` / `SIGINT` / `uncaughtException` 三个 hook。

**Windows**：本章假设 ANSI 终端。Windows Terminal / VS Code 内置终端 OK；老 cmd.exe 需要 enable VT mode（Win10+ 默认开了）。WSL 完全 OK。

**多字节字符**：CJK 字符宽度是 2，光标计数要按显示宽度（用 `wcwidth` 或自己写小表）。

**别和 readline 混用**：要么走 readline 模式要么走 raw 模式，同一进程切换需要 destroy 一边再起另一边。

## 对照 pi-mono

`packages/tui/src/` 是 pi-mono 的 TUI 实现，量级不一样：

- React-like 组件树（`renderer/component.ts`）
- 主题系统（`themes/`，本章不做）
- 键位绑定（`keybindings.ts`，可配置）
- 多 pane（消息 / 文件浏览 / diff），本章只做单 pane

mini-agent 的 14 章是为了让你**理解** TUI 是怎么工作的——拿到 pi-mono 那种规模就有底了。

## 章末 checkpoint

- [ ] `--tui` 旗标可用，readline 模式仍然可用
- [ ] 流式输出实时在消息区滚动，不破坏底部输入框
- [ ] Ctrl-C 中断当前请求，再按一次退出（与第 13 章一致）
- [ ] resize 后界面正常
- [ ] `bun test` 全绿（renderer / keys 单测）
- [ ] `git tag ch14-tui-end` 在 `ch14-tui` 分支
