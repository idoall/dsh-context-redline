# Review Final Fix — symbol-index 行号锚点修复（tree-15af4f4ba1029ca3 / task final-verify）

- 日期：2026-12-18（Asia/Shanghai）
- 工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`
- 基线 HEAD：`ad6632982c162bfcaab31dbb4b58a02f9a48a458`（未 commit/push/tag/install/改 profile/重启 dsh web）。
- 写域声明：本轮仅修改 `tests/channel/symbol-index.spec.ts`（8 行锚点值）并写入本证据文件；未改任何产品源码、demo/、根保留文件、lib/ 或其它测试。`src/client/components/supervisorDock.tsx` 的 SHA-256 仍为 `a114b45a16b012431920bef23c833f3db44991b3646037ce8c4be4a5aa359746`，与 `review-final-verify.md` 记录一致。

## 1. 失败复现与根因

- 最终验证第 1（`pnpm verify` 的 `pnpm test`）、2（全量 `vitest run`）、8（`scripts/release-check.mjs` 门禁 lane）三项 exit 1，唯一失败为 `tests/channel/symbol-index.spec.ts:285`：`makeSupervisorDock.startLine` 期望 138、实际 149。
- 根因：前序 dock 修复在 `makeSupervisorDock` 之前新增了 helper / 逻辑，该文件整体行号后移；测试内硬编码的旧行号未同步。
- 实测命令：`node scripts/symbol-index.mjs src/client/components/supervisorDock.tsx --json` → exit 0，`lineCount=996`。

## 2. 真实锚点（以 symbol-index 实际输出为准，并已回读源码核对）

| 符号 | 旧期望 startLine-endLine | 新锚点 startLine-endLine | 源码核对 |
| --- | --- | --- | --- |
| `makeSupervisorDock` | 138-923 | **149-996** | `:149` `export function makeSupervisorDock(`；`:996` `}`（文件末行） |
| `runDockWrite` | 283-336 | **310-371** | `:310` `const runDockWrite = useCallback(<T,>(`；`:371` `}, [sessionId, resetArmed, notifyOtherSurfaces])` |
| `stillOwns` | 302-305 | **329-332** | `:329` `const stillOwns = (): boolean => mountedRef.current`；`:332` `&& summaryRunIdRef.current === ownerRunId` |
| `fail` | 306-308 | **333-335** | `:333` `const fail = (message: string, code?: string): void => {`；`:335` `}` |

- 符号索引同时确认这些行仍为原深度与容器：`makeSupervisorDock` export-function depth 0 container null；`runDockWrite` nested-const depth 1 container `makeSupervisorDock`；`stillOwns` / `fail` nested-const depth 2 container `runDockWrite`。

## 3. 改动内容（仅 8 行字面值，不删断言、不弱化守卫）

```diff
@@ tests/channel/symbol-index.spec.ts
-    assert.equal(top.startLine, 138)
-    assert.equal(top.endLine, 923)
+    assert.equal(top.startLine, 149)
+    assert.equal(top.endLine, 996)
-    assert.equal(handler.startLine, 283)
-    assert.equal(handler.endLine, 336)
+    assert.equal(handler.startLine, 310)
+    assert.equal(handler.endLine, 371)
-      ['stillOwns', 302, 305],
-      ['fail', 306, 308],
+      ['stillOwns', 329, 332],
+      ['fail', 333, 335],
```

- 原有 `kind` / `depth` / `nested` / `exported` / `container` / `startLine` / `endLine` 断言全部保留；未跳过、未改弱、未改为永真动态计算。
- 注：`git diff -- tests/channel/symbol-index.spec.ts` 相对基线 HEAD 还会显示更早任务已做的工作树改动（contextView 已删除，该文件改为指向 mergeActionBus / supervisorControls / supervisorDock），那些不是本轮改动；本轮只动了上列 8 行。
- 修复后 `tests/channel/symbol-index.spec.ts` SHA-256：`e7e02f2a9927e81b62c609a5ef7febf5166d0e86ba68f0634e07e75a5a289deb`。

## 4. 验证结果（真实 exit code 与计数）

| 命令 | exit | 结果 |
| --- | ---: | --- |
| `./node_modules/.bin/vitest run tests/channel/symbol-index.spec.ts` | **0** | `Test Files 1 passed (1)`；`Tests 29 passed (29)`；Duration 4.96s |
| `./node_modules/.bin/vitest run`（全量 7 项目） | **0** | `Test Files 180 passed (180)`；`Tests 3931 passed (3931)`；Duration 119.29s（stderr 仅既有 React `act(...)` 警告，无失败） |
| `node scripts/symbol-index.mjs src/client/components/supervisorDock.tsx --json` | 0 | `lineCount=996`，上表 4 个锚点与输出一致 |
| `git diff --check -- tests/channel/symbol-index.spec.ts` | 0 | 无输出 |

## 5. 同批硬编码行号影响面检查

- 完整扫描 `tests/` 后，只有 `tests/channel/symbol-index.spec.ts` 对真实源码使用 `startLine` / `endLine` / 源码行号断言。
- 同文件其它硬编码锚点经 symbol-index 实测未漂移，无需改动：`mergeActionBus.ts` `entries` 62-62；`supervisorControls.tsx` `SUPERVISOR_BLOCK_CATEGORY_SET` 23-30；`worktreeMerge.tsx` `WorktreeMergeArea` 190-770、`confirmMerge` 497-549。`redline-channel.ts` 的 `watchRedlineChannel` 使用动态行号 + 源码行正则核对，不写死行号。
- 其它读取已改源码的测试不依赖行号：`tests/client-ui/worktree-merge-ui.spec.tsx:386-388` 只对 `supervisorDock.tsx` 做 `includes('h(WorktreeMergeArea')` / `previewMerge` / `applyMerge` 接线检查；`tests/client-ui/wp2-shared-styles.spec.ts` 检查 CSS 类名声明；`tests/channel/guard-card-lint.spec.ts` 的「第 N 行第 M 列」是临时 fixture 的诊断输出，不是源码锚点；`tests/channel/guard-preflight.spec.ts:392` 的 `guard-merge-channel.spec.ts:459` 只是注释。
- 全量 vitest 180 文件 / 3931 测试全绿，确认无其它测试因同一行号漂移失败。

## 6. 未做 / 留给主会话

- 按写域约束，未运行 `pnpm verify` 与 `node scripts/release-check.mjs`（它们会触发构建写 `lib/`）；需由主会话/最终验收重新执行三项原失败命令确认闭环。
- 未做真实浏览器视觉验收，未重启 `dsh web`。
