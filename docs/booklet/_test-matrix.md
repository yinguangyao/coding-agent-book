# Test Matrix

`bun test` 在主线最后状态（13 章末）的实测：

| Phase | Tests | Pass | Skip | Fail |
|---|---|---|---|---|
| Phase 1–13（主线全部）| 135 | 134 | 1 | 0 |

**通过率 = 134 / 134 = 100%（除 1 个平台跳过）**，满足 SC-005（≥95%）。

## 按章节分组

| 章 | 测试文件 | 测试数 |
|---|---|---|
| 0 | sanity.test.ts | 1 |
| 1 | provider/ark-client.test.ts | 4 |
| 2 | provider/stream.test.ts | 8 |
| 3 | provider/tool-use.test.ts + tools/schema.test.ts | ~9 |
| 5 | agent/loop.test.ts | ~6 |
| 6 | tools/{read,write,edit}.test.ts | ~21 |
| 7 | tools/{bash,grep,glob,ls,permission}.test.ts | ~24 |
| 8 | tools/sandbox.test.ts | 2 (1 skip) |
| 9 | prompt/{system,skill,claude-md}.test.ts | ~12 |
| 10 | session/{store,replay,fork}.test.ts | ~14 |
| 11 | session/{compact,tokens}.test.ts | ~10 |
| 12 | agent/hooks.test.ts | ~8 |
| 13 | commands/{slash,config}.test.ts | 19 |

## 复现命令

```bash
cd examples/mini-agent
bun install
bun test
```

## 已知 skip

- `tests/tools/sandbox.test.ts` 中 1 个 macOS-only 测试在 Linux 跳过（用 `test.skipIf` 标记）

## CI 建议

跑两个矩阵：

```yaml
matrix:
  os: [macos-latest, ubuntu-latest]
  bun: [1.1.x, 1.3.x]
```

不同 Bun 版本之间 `Bun.spawn` / `Bun.file` 微调过，建议 pin 或测两版。
