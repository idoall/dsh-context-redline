# WP5 变异证据：关键守卫「故意破坏 → 变红 → 还原」

- 时间线：`tree=tree-1cdd3c73e1a5bee5`；任务：`wp5`（变异证据子代理 wp5-mutations）。
- 工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`；HEAD `ad6632982c162bfcaab31dbb4b58a02f9a48a458`（未变，未 commit/push/tag）。
- 约束遵守：未执行 commit/push/tag、pnpm install、改 profile、重启 dsh web；未改/删 `demo/`、根保留文件；未手删 `lib/`；未执行 git checkout/reset/restore。三次故意破坏均先 `cp -p` 备份到 `/tmp/wp5-mut/` 并记录原 sha256 与原 mtime，变红后立即按备份 `cp -p` 恢复，再以 `cmp` 与 sha256 核对。`cp -p` 同时保留原 mtime，故源码恢复后仍早于 `lib/`，`check:lib-stale` 无需重建。
- 唯一新增写入：本文件 `evidence/redline-panel-retirement/wp5-mutations.md`。临时备份、日志、补丁与退出码保存在 `/tmp/wp5-mut/`。
- 变异前保存 `git status --porcelain` 于 `/tmp/wp5-mut-baseline-status.txt`（154 行）、`git diff --stat` 于 `/tmp/wp5-mut-baseline-diffstat.txt`。

## 0. 原始文件指纹与基线（变异前定向守卫均绿）

| 文件 | 原 sha256 | 原 mtime | 备份 |
| --- | --- | --- | --- |
| `src/client/redlineDiagnostics.ts` | `aa412ad0019792bdcab44f91aaf620f734b1c245df098d1da729131c45422a06` | 2026-12-17 23:29:19 | `/tmp/wp5-mut/backup-1-redlineDiagnostics.ts` |
| `src/client/components/diagnostics.tsx` | `2a1c3de031a282171615b8854dbb782931bfdf1a469b10f6287fa101b3fc5efc` | 2026-12-18 01:18:44 | `/tmp/wp5-mut/backup-2-diagnostics.tsx` |
| `src/client/index.ts` | `6a3a2e297cdd8d5d937c36d070b46ab6bb13d75e28fa193bdfd31c632b62ae6a` | 2026-12-18 01:30:55 | `/tmp/wp5-mut/backup-3-index.ts` |

基线命令与结果（日志 `/tmp/wp5-mut/baseline-*.log`，退出码 `/tmp/wp5-mut/baseline-*.exit`）：

| 命令（在 worktree 根执行） | exit | 摘要 |
| --- | ---: | --- |
| `./node_modules/.bin/vitest run tests/client-logic/diagnostics.spec.ts -t "诊断 Hook 与组件不 import"` | 0 | Test Files 1 passed (1)；Tests 1 passed \| 26 skipped (27) |
| `./node_modules/.bin/vitest run tests/client-ui/diagnostics.spec.tsx -t "同 sourceKey 的两个 finding"` | 0 | Test Files 1 passed (1)；Tests 2 passed \| 32 skipped (34) |
| `./node_modules/.bin/vitest run tests/client/index.spec.ts` | 0 | Test Files 1 passed (1)；Tests 8 passed (8) |
| `node scripts/namespace-contract.mjs` | 0 | 共 25 项，失败 0 项 |

## 1. 变异 1：诊断模块零旧面板 import 守卫（WP1-08）

- 文件：`src/client/redlineDiagnostics.ts`
- 原 sha256：`aa412ad0019792bdcab44f91aaf620f734b1c245df098d1da729131c45422a06`
- 变异 sha256：`cdd6bfb1a00c8fbf3086c29131fcb30bedb56db08e904d4cd021d2a016f98969`
- 恢复后 sha256：`aa412ad0019792bdcab44f91aaf620f734b1c245df098d1da729131c45422a06`（与原一致；`cmp` exit 0；mtime 恢复为 2026-12-17 23:29:19）
- 临时 patch 摘要（完整 diff 见 `/tmp/wp5-mut/mut1.patch`）：在 `import { useCallback, ... } from 'react'` 之后加入 `import type { ViewKit as __Mutation } from './contextView'`。
- 变异后命令原文：`./node_modules/.bin/vitest run tests/client-logic/diagnostics.spec.ts -t "诊断 Hook 与组件不 import"`
- 变异后 exit：**1**（日志 `/tmp/wp5-mut/mut1-red.log`，`mut1-red.exit`）
- 失败断言摘要：`FAIL |client-logic| tests/client-logic/diagnostics.spec.ts > WP1 · 诊断模块与旧面板/草稿表零依赖（源码守卫） > 诊断 Hook 与组件不 import contextView / browser / redlineDrafts / childCard（含 type import）`；`AssertionError: src/client/redlineDiagnostics.ts 不得依赖旧面板模块 contextView（发现 ./contextView）`（断言位于该测试 `tests/client-logic/diagnostics.spec.ts:434-435`）；`Test Files 1 failed (1)`、`Tests 1 failed | 26 skipped (27)`。
- 恢复后重跑同一命令 exit：**0**（日志 `/tmp/wp5-mut/mut1-green.log`）；`Tests 1 passed | 26 skipped (27)`。

## 2. 变异 2：同 sourceKey 双 finding 确认框隔离（WP1-07）

- 文件：`src/client/components/diagnostics.tsx`
- 原 sha256：`2a1c3de031a282171615b8854dbb782931bfdf1a469b10f6287fa101b3fc5efc`
- 变异 sha256：`f3d8d33f03a1fd2427c9ffdf87af735bcdf5dd0c651b8831ceb9844d35d27af1`
- 恢复后 sha256：`2a1c3de031a282171615b8854dbb782931bfdf1a469b10f6287fa101b3fc5efc`（与原一致；`cmp` exit 0；mtime 恢复为 2026-12-18 01:18:44）
- 临时 patch 摘要（完整 diff 见 `/tmp/wp5-mut/mut2.patch`）：渲染条件第 426 行由 `confirm !== null && key !== null && confirm.findingId === finding.id && confirm.key === key ? trimConfirm(finding, key) : null)` 改为 `confirm !== null && key !== null && confirm.key === key ? trimConfirm(finding, key) : null)`（仅删 `confirm.findingId === finding.id && `）。
- 变异后命令原文：`./node_modules/.bin/vitest run tests/client-ui/diagnostics.spec.tsx -t "同 sourceKey 的两个 finding"`
- 变异后 exit：**1**（日志 `/tmp/wp5-mut/mut2-red.log`，`mut2-red.exit`）
- 失败断言摘要（2 个用例均红）：
  - `FAIL |client-ui| tests/client-ui/diagnostics.spec.tsx > C16 · 「本次不迁移」要第二次局部确认（精确身份 + 可展开全文 + 只影响迁移副本） > 同 sourceKey 的两个 finding：确认框只属于被点击的那一条，提交归属正确`；`AssertionError: 只能出现一个确认框`，`2 !== 1`（`tests/client-ui/diagnostics.spec.tsx:579`，期望 1 个确认框实得 2 个）。
  - 同 describe 下 `同 sourceKey 的两个 finding：先点 F-B 也只显示 F-B 的确认框`；`AssertionError: Expected values to be strictly equal: 2 !== 1`（`tests/client-ui/diagnostics.spec.tsx:602`）。
  - 汇总：`Test Files 1 failed (1)`、`Tests 2 failed | 32 skipped (34)`。
- 恢复后重跑同一命令 exit：**0**（日志 `/tmp/wp5-mut/mut2-green.log`）；`Test Files 1 passed (1)`、`Tests 2 passed | 32 skipped (34)`。

## 3. 变异 3：index.ts 不再注册旧面板入口（WP3/F3）

- 文件：`src/client/index.ts`
- 原 sha256：`6a3a2e297cdd8d5d937c36d070b46ab6bb13d75e28fa193bdfd31c632b62ae6a`
- 变异 sha256：`c5338367218c1a71b9e62e2cf8460906428ee0e9ac66399434df2e98c35d64ba`
- 恢复后 sha256：`6a3a2e297cdd8d5d937c36d070b46ab6bb13d75e28fa193bdfd31c632b62ae6a`（与原一致；`cmp` exit 0；mtime 恢复为 2026-12-18 01:30:55）
- 临时 patch 摘要（完整 diff 见 `/tmp/wp5-mut/mut3.patch`）：在 `apply()` 内 SupervisorDock 的 `conversation.input.dock` 注册块之后、`ctx.inject(['actionCards'], ...)` 之前插入旧入口回挂探测：

```ts
  // MUTATION PROBE (temporary, reverted immediately): retired panel entry re-registered.
  ctx.slots.inject('conversation.view', () => {
    return ctx.slots.register(
      { name: 'conversation.view', id: 'redline-old-probe', locale: NS, label: () => 'x' },
      () => null,
    )
  })
```

- 变异后命令 1：`./node_modules/.bin/vitest run tests/client/index.spec.ts`
  - exit：**1**（日志 `/tmp/wp5-mut/mut3-red-index.log`，`mut3-red-index.exit`）
  - 失败断言：`FAIL |client| tests/client/index.spec.ts > client entry: conversation.input.dock slot > the retired panel slots and settings cards are never registered`；`AssertionError: conversation.view 不得再注册`（`tests/client/index.spec.ts:85`）。另因多注册一项，`absent actionCards service: nothing registered and nothing thrown` 也在 `entries.length === 1` 处失败（`2 !== 1`）。汇总 `Test Files 1 failed (1)`、`Tests 2 failed | 6 passed (8)`。
- 变异后命令 2：`node scripts/namespace-contract.mjs`
  - exit：**1**（日志 `/tmp/wp5-mut/mut3-red-ns.log`，`mut3-red-ns.exit`）
  - 失败断言：`❌ src/client/index.ts 注册的 slot id 全部是 redline*，且旧面板入口不再注册  → 旧面板入口被重新注册（必须保持下线）：conversation.view`；`共 25 项，失败 1 项`、`❌ 命名空间契约检查未通过`。
- 恢复后重跑：
  - `./node_modules/.bin/vitest run tests/client/index.spec.ts` exit **0**（日志 `/tmp/wp5-mut/mut3-green-index.log`）；`Test Files 1 passed (1)`、`Tests 8 passed (8)`。
  - `node scripts/namespace-contract.mjs` exit **0**（日志 `/tmp/wp5-mut/mut3-green-ns.log`）；`共 25 项，失败 0 项`、`✅ 命名空间契约检查通过`。

## 4. 恢复后校验（最终状态实测）

| 命令（在 worktree 根执行） | exit | 结果 | 日志 |
| --- | ---: | --- | --- |
| `pnpm run typecheck` | 0 | `tsc --noEmit` 无错误输出 | `/tmp/wp5-mut/final-typecheck.log` |
| `node scripts/namespace-contract.mjs` | 0 | 共 25 项，失败 0 项 | `/tmp/wp5-mut/final-ns.log` |
| `./node_modules/.bin/vitest run tests/client-logic/diagnostics.spec.ts tests/client-ui/diagnostics.spec.tsx tests/client/index.spec.ts` | 0 | Test Files 3 passed (3)；Tests 69 passed (69) | `/tmp/wp5-mut/final-vitest.log` |
| `pnpm run check:lib-stale` | 0 | `lib/ 比所有构建输入新（lib: 2026-12-18 01:54:01）→ 可以重启`（恢复时保留原 mtime，三文件均早于 lib） | `/tmp/wp5-mut/final-stale.log` |

### 4.1 文件指纹最终核对

| 文件 | 变异前 sha256 | 恢复后 sha256 | 一致 | 恢复后 mtime |
| --- | --- | --- | --- | --- |
| `src/client/redlineDiagnostics.ts` | `aa412ad0019792bdcab44f91aaf620f734b1c245df098d1da729131c45422a06` | `aa412ad0019792bdcab44f91aaf620f734b1c245df098d1da729131c45422a06` | 是 | 2026-12-17 23:29:19 |
| `src/client/components/diagnostics.tsx` | `2a1c3de031a282171615b8854dbb782931bfdf1a469b10f6287fa101b3fc5efc` | `2a1c3de031a282171615b8854dbb782931bfdf1a469b10f6287fa101b3fc5efc` | 是 | 2026-12-18 01:18:44 |
| `src/client/index.ts` | `6a3a2e297cdd8d5d937c36d070b46ab6bb13d75e28fa193bdfd31c632b62ae6a` | `6a3a2e297cdd8d5d937c36d070b46ab6bb13d75e28fa193bdfd31c632b62ae6a` | 是 | 2026-12-18 01:30:55 |

### 4.2 工作树一致性（除本证据文件外）

- `git status --porcelain` 变异前 154 行保存于 `/tmp/wp5-mut-baseline-status.txt`，恢复后保存于 `/tmp/wp5-mut/final-status.txt`，`diff` exit 0（完全一致；本证据文件写入前比对；它所处目录 `evidence/redline-panel-retirement/` 原本即为未跟踪 `??` 条目，新增本文件不改变 porcelain 条目集合）。
- `git diff --stat` 变异前后（排除 evidence 目录行）`diff` exit 0；总计 `147 files changed, 2163 insertions(+), 38252 deletions(-)`。三个变异文件恢复后与基线未提交版本一致，仅剩 WP1/WP3 既有改动（`git status --porcelain -- <三文件>` 仍为 ` M`，非变异残留）。
- `git rev-parse HEAD` = `ad6632982c162bfcaab31dbb4b58a02f9a48a458`。

## 5. 结论与未覆盖点

- 三组变异均实测「故意破坏 → 定向守卫 exit 1 且点名被破坏点 → 按字节恢复 → 定向守卫 exit 0」；三文件恢复后 sha256 与变异前完全一致（并保留 mtime）。
- 其中第 3 组同时由 `tests/client/index.spec.ts` 负向断言与 `scripts/namespace-contract.mjs` 退役槽位门禁双重捕获；不是只靠单一门禁。
- 未执行全量 `pnpm verify`/全量 vitest（由 WP5 门禁任务 `wp5-gates` 覆盖）；本任务只跑定向守卫与要求的恢复后校验；未 restart 生产 `dsh web`、未 commit/push/tag。
