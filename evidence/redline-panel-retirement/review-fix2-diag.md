# Review Fix 2 — 诊断域复审修复（tree-15af4f4ba1029ca3 / task fix2-diag）

日期：2026-12-18（Asia/Shanghai）
工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`

## 修复映射（全部 5 项）

| # | 级别 | 发现 | 修复位置 | 测试 / 证据 |
|---|---|---|---|---|
| 1 | P2 | 报告换代（reportRevision 变化）的确认框旧正文读取代次保护缺少回归测试，把 `diagnostics.tsx:100` 的逐槽递增改回 `clear()` 全套测试仍绿 | 保留既有逐槽递增实现；`tests/client-ui/diagnostics.spec.tsx:681` 新增同 session 换代并发回归测试，`tests/client-ui/diagnostics.spec.tsx:731` 新增提交成功关闭后的防御性测试 | 回退 `clear()` 时新测试明确变红（见下方变异证据）；恢复后绿 |
| 2 | P3 | `docs/19:73` 行号锚点仍指向 `#L259-L313`，实际 `trimConfirm` 在 `diagnostics.tsx:270-341` | `docs/19-context-diagnostics-v1.md:73` 去掉固定行号锚点，改为链接文件并点名 `trimConfirm` | `node scripts/check-docs.mjs` exit 0 |
| 3 | P3 | 宿主计算 `overriddenKeys` 只复刻 key/唯一计数，与 `diagnose.ts verifyEntry` 判据不同源（非法 sourceRole/type/order/imageBlocks 可能进 overriddenKeys） | `src/redline/diagnose.ts:166` 导出 `verifyDiagnosticEntries`（D06 与覆盖共用），`:186` 导出 `overridableDiagnosticKeys`；`src/host/redline-diagnostics.ts:1031-1038` 导出纯投影 `diagnosticCaptureResultOf` 并让 `runDiagnosticWithOverrides` 复用它；`tests/channel/diagnostics.spec.ts:471` 新增正反例 | 削弱 sourceRole 校验或回退宿主本地过滤均变红（见变异证据） |
| 4 | P3 | `parseDiagnosticReadValue` 对 `overriddenKeys`/`turnOpen` 的形状失败被包成 `diagnosticCorrupt`，界面显示“决定文件读不出来，删掉它就能重建” | `src/client/redlineChannel.ts:1307,1312-1324` 将两个附加字段解析码映射为 `DIAGNOSTIC_READ_SHAPE_ERROR = 'redline/diagnostic-read-invalid'` 并保留 `read-...: 原因`；i18n 新增 zh/en `redline.err.diagnostic-read-invalid`（不提示删决定文件）；报告/决定本身失败仍返回 `diagnosticCorrupt` | `tests/client-logic/diagnostics.spec.ts:200,225`、`tests/client-ui/diagnostics.spec.tsx:294,316` 正反例；i18n key 集合同步 |
| 5 | 文档核实 | docs/19 契约与错误语义需与实现一致 | `docs/19-context-diagnostics-v1.md:68`（与 D06 共用核验 helper）、`:70`（附加字段错误码语义）、`:73`（准确锚点）、`:151`（错误码段落）最小同步 | 无无关历史章节改动；check-docs exit 0 |

## Changed files（仅诊断写域）

- `src/redline/diagnose.ts`
- `src/host/redline-diagnostics.ts`
- `src/client/redlineChannel.ts`
- `src/client/components/diagnostics.tsx`（仅恢复验证时的变异，最终无额外逻辑改动）
- `src/client/i18n.ts`（zh/en 各新增 1 个错误文案键）
- `docs/19-context-diagnostics-v1.md`
- `tests/channel/diagnostics.spec.ts`
- `tests/client-logic/diagnostics.spec.ts`
- `tests/client-ui/diagnostics.spec.tsx`
- `evidence/redline-panel-retirement/review-fix2-diag.md`（本文件）

未运行 `git commit`/`push`/`tag`/`pnpm install`；未改 profile；未重启 `dsh web`；未改 `demo/`、根保留文件、`lib/` 产物，也未改 `tests/edit/diagnostic-contract.spec.ts`（同源核验只在 diagnose/host 内部共享，契约测试保持绿）。

## 测试与红→绿结果（真实退出码）

### P3 错误语义（先红后绿）

- 实现前红测：`./node_modules/.bin/vitest run tests/client-logic/diagnostics.spec.ts tests/client-ui/diagnostics.spec.tsx`
  - 退出码：**1**；`Test Files  2 failed (2)`；`Tests  2 failed | 68 passed (70)`
  - 失败：`tests/client-ui/diagnostics.spec.tsx:306` `必须用字段形状错误的专用文案`；`tests/client-logic/diagnostics.spec.ts:217` `新字段形状失败不是决定文件损坏`（实际为 `redline/diagnostic-corrupt`）。
- 实现后绿测：同一命令退出码 **0**；`Test Files  2 passed (2)`；`Tests  70 passed (70)`。

### P3 宿主同源核验

- `src/redline/diagnose.ts` 导出共用 helper、`src/host/redline-diagnostics.ts` 改用纯投影后：
  - `./node_modules/.bin/vitest run tests/channel/diagnostics.spec.ts tests/edit/diagnose.spec.ts` 退出码 **0**；`Test Files  2 passed (2)`；`Tests  93 passed (93)`。
- 新增 `tests/channel/diagnostics.spec.ts:471` 覆盖 6 个退化形状（非法 sourceRole、空 type、事件 type 不一致、非有限 order、负 imageBlocks、小数 imageBlocks）：每个均进入 D06/incomplete/readOnly + `identity-unverified` 且不出现在 `overriddenKeys`，同输入中的合法 edited 条目仍正常覆盖。

### P2 报告换代测试

- 当前既有修复下：`./node_modules/.bin/vitest run tests/client-ui/diagnostics.spec.tsx` 退出码 **0**；最终 `Tests  42 passed (42)`。
- 新增测试 `tests/client-ui/diagnostics.spec.tsx:681` 用两个 deferred `node.read` 控制顺序：同 session 下重新体检使 `reportRevision` 换代时旧确认框正文读取在飞 → 新报告下重开确认框并展开 → 旧响应先迟到，断言新确认框不出现旧正文且展开保持 loading/随后落入新正文。
- 新增防御性测试 `tests/client-ui/diagnostics.spec.tsx:731`：确认框正文读取在飞时提交确认成功关闭 → 旧响应迟到不重开确认框/正文/loading → 下一次打开为收起初态、无旧正文，展开后拿到新读取正文。
  - **如实说明**：`diagnostics.tsx:335` 提交成功处的 `invalidateConfirm()` 单独移除无法由 DOM 单独观测——成功关闭时确认框 DOM 已卸载，下一次 `openConfirm` 又会再次失效并清空 `confirmBody`；因此该用例按端到端可观察结果固化（迟到响应不重新渲染，下一次打开初态干净），不声称能单独杀死 :335 的变异。

### 最终验证探针

- 指定 7 文件：`./node_modules/.bin/vitest run tests/channel/diagnostic-capture.spec.ts tests/channel/diagnostic-carrier.spec.ts tests/channel/diagnostic-store.spec.ts tests/channel/diagnostics.spec.ts tests/client-logic/diagnostics.spec.ts tests/client-ui/diagnostics.spec.tsx tests/edit/diagnostic-contract.spec.ts`
  - 退出码 **0**；`Test Files  7 passed (7)`；`Tests  232 passed (232)`。
- 追加 i18n 词典键集合守卫：`./node_modules/.bin/vitest run ... tests/client/i18n.spec.ts` 退出码 **0**；`Test Files  8 passed (8)`；`Tests  235 passed (235)`（zh/en key 集合一致）。
- `pnpm run typecheck` → 退出码 **0**。
- `pnpm run lint` → 退出码 **0**；`Found 0 warnings and 0 errors.`（342 files）。
- `node scripts/i18n-orphans.mjs` → 退出码 **0**；393 个键全部有引用。
- `node scripts/check-docs.mjs` → 退出码 **0**；17 份当前文档通过。

## 变异证据（真实退出码）

1. **报告换代回退 `clear()`**：将 `src/client/components/diagnostics.tsx:100` 的逐槽递增临时改为 `loadGenRef.current.clear()`，运行 `./node_modules/.bin/vitest run tests/client-ui/diagnostics.spec.tsx --reporter=verbose`
   - 退出码 **1**；`Test Files  1 failed (1)`；`Tests  1 failed | 41 passed (42)`。
   - 失败测试：`C16 ... > 同会话报告换代：旧确认框的在飞正文读取迟到，不得污染新报告下重开的确认框正文`；断言 `旧报告的迟到正文不得污染新报告下重开的确认框`（`1 !== 0`）。
   - 恢复逐槽递增后重跑：退出码 **0**（42 passed）。
2. **宿主身份核验（共享 helper）**：临时从 `verifyEntry` 的校验里移除 `!isSourceRole(entry.sourceRole)`，运行 `./node_modules/.bin/vitest run tests/channel/diagnostics.spec.ts`
   - 退出码 **1**；`Test Files  1 failed (1)`；`Tests  1 failed | 36 passed (37)`。
   - 失败测试为新增的 `degraded entry shape (sourceRole/type/order/imageBlocks)...`；恢复后重跑绿。
3. **宿主覆盖计算回退本地过滤**：临时把 `diagnosticCaptureResultOf` 的 `overriddenKeys` 改成 `input.entries.filter(entry => entry.edited && !entry.deleted).map(entry => entry.key)`，运行同一 channel 测试
   - 退出码 **1**；`Test Files  1 failed (1)`；`Tests  2 failed | 35 passed (37)`（新增退化形状用例 + 既有撞 key 用例同时变红）；恢复后重跑绿。
4. **错误展示映射回退**：临时把 `src/client/redlineChannel.ts` 的 `shape` 判定改为 `false`，运行 `./node_modules/.bin/vitest run tests/client-logic/diagnostics.spec.ts tests/client-ui/diagnostics.spec.tsx`
   - 退出码 **1**；`Test Files  2 failed (2)`；`Tests  2 failed | 68 passed (70)`（畸形字段 UI 用例与 client-logic 字段错误码用例变红）；恢复后重跑绿（70 passed）。

## 剩余风险 / 说明

- 真实 channel 捕获的 `scanEvent/roleOf` 会自然跳过未知事件类型或返回合法角色，因此无法从合法 DSH 事件合成非法 sourceRole/type/order/imageBlocks 条目；新增 channel 测试直接驱动生产同款纯投影 `diagnosticCaptureResultOf`（`runDiagnosticWithOverrides` 调用的唯一路径）与共享核验 helper，并用既有真实捕获的 duplicate-key 用例覆盖真实通道退化路径。未伪造第二套 HTTP 捕获注入缝。
- 本轮只运行指定 7 文件 + i18n 守卫、typecheck、lint、i18n-orphans、check-docs；未跑全量 `pnpm verify`、全仓 vitest、build 或 `demo/` 探针（按任务写域与探针范围，由主会话收口）。
- 变更只涉及诊断写域；`src/shared/redline-errors.ts` 未改，新码是客户端解析附加字段失败时的客户端码，不会经 wire 从宿主返回。
