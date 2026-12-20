# Review Fix 3 — 诊断域 P3 错误码归属与空 type 用例补强（tree-15af4f4ba1029ca3 / task fix-loop）

日期：2026-12-18（Asia/Shanghai）
工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`

## 需求判定表

| 需求 | 输入/状态 | 预期结果 | 现状与落点 | 证据 |
|---|---|---|---|---|
| 新错误码纳入共享码表 | `REDLINE_ERROR` / `REDLINE_ERROR_MESSAGE` | `diagnosticReadInvalid = redline/diagnostic-read-invalid`，有英文 wire message，`isRedlineErrorCode` 为真 | `src/shared/redline-errors.ts:91-93,139` | 红测断言 `undefined !== string`；实现后 error-copy / namespace 全绿 |
| 单一真相源 | `readDiagnostics` 解析附加字段失败 | 返回 `REDLINE_ERROR.diagnosticReadInvalid`，无独立常量/字面量 | `src/client/redlineChannel.ts:1306,1320`（删除 `DIAGNOSTIC_READ_SHAPE_ERROR` 导出） | `rg` 无残留独立码常量；client-logic 测试 import 共享表 |
| 双语错误文案覆盖 | `error-copy.spec.ts` 遍历 `Object.values(REDLINE_ERROR)` | zh/en `redline.err.diagnostic-read-invalid` 均存在且非键本身；i18n key 集合一致 | 既有 zh/en 键保留；error-copy 自动遍历新增码 | error-copy + client/i18n.spec 全绿 |
| UI 专用文案仍生效 | `diagnostics.tsx` 渲染 `redline/diagnostic-read-invalid` | 显示专用句（不提示删除决定文件），不串到 corrupt 文案 | 未改 UI/i18n；既有 `tests/client-ui/diagnostics.spec.tsx` 用例 | 8 文件探针 `client-ui` 全绿 |
| 旧 corrupt 行为不变 | 报告 schema 损坏 / decisions 重复 | 仍返回 `REDLINE_ERROR.diagnosticCorrupt` 并保留 `report-schema` / 重复原因 | `src/client/redlineChannel.ts:1320` 非附加字段分支不变 | `tests/client-logic/diagnostics.spec.ts:225-251` 正反例全绿 |
| 空 type 负例真正命中判据 | `request-material` 条目 `type: ''` | D06/incomplete/readOnly/invalid-identity，且不出现在 `overriddenKeys` | 新增 `tests/channel/diagnostics.spec.ts:499-525`；旧事件条目用例保留 | 删除 `diagnose.ts:151` 的 `entry.type === ''` 时该用例变红 |
| 文档同步 | `docs/19` 错误码段 | 注明 `diagnostic-read-invalid` 来自共享码表、双语键齐备 | `docs/19-context-diagnostics-v1.md:70,151`（最小改动） | `node scripts/check-docs.mjs` exit 0 |

## Changed files（仅诊断写域）

- `src/shared/redline-errors.ts`（新增 `diagnosticReadInvalid` 与 `REDLINE_ERROR_MESSAGE` 条目）
- `src/client/redlineChannel.ts`（删除独立常量，改引用 `REDLINE_ERROR.diagnosticReadInvalid`）
- `tests/channel/diagnostics.spec.ts`（新增 request-material 空 type 负例）
- `tests/client-logic/diagnostics.spec.ts`（改用共享码并断言 `isRedlineErrorCode`）
- `tests/client-logic/error-copy.spec.ts`（新增共享码登记/消息/守卫正例）
- `docs/19-context-diagnostics-v1.md`（最小文档同步）
- `evidence/redline-panel-retirement/review-fix3-diag.md`（本文件）

`src/redline/diagnose.ts` 仅做一次临时变异用于证明测试会红，已按原字节恢复（变异前后 SHA-256 均为 `7b0357828238b75f976016329583920219ecbe0b53e85eb8d6e4024a61ac1924`），最终 diff 无本轮改动。未运行 commit/push/tag/install/profile 改动或重启；未改 `demo/`、根文件、`lib/`、督导域文件。

## 红→绿结果（真实退出码）

### 实现前红测

命令：`./node_modules/.bin/vitest run tests/client-logic/error-copy.spec.ts tests/client-logic/diagnostics.spec.ts tests/channel/diagnostics.spec.ts`

- 退出码 **1**；`Test Files  2 failed | 1 passed (3)`；`Tests  2 failed | 68 passed (70)`。
- 失败 1：`tests/client-logic/error-copy.spec.ts` 新增用例：`REDLINE_ERROR.diagnosticReadInvalid` 实际为 `undefined`（期望 `redline/diagnostic-read-invalid`）。
- 失败 2：`tests/client-logic/diagnostics.spec.ts` 形状非法用例：`result.code` 实际 `redline/diagnostic-read-invalid`，期望共享表中的 `REDLINE_ERROR.diagnosticReadInvalid`（当时 `undefined`），并断言 `isRedlineErrorCode` 为真。
- 说明：`tests/channel/diagnostics.spec.ts` 新增的 request-material 空 type 用例在既有实现下本来就是绿（它锁定既有判据）；其防退化能力由下方变异证据证明。

### 实现后绿测

- 同一 3 文件命令：退出码 **0**；`Test Files  3 passed (3)`；`Tests  70 passed (70)`。
- 最终 8 文件规定探针：`./node_modules/.bin/vitest run tests/channel/diagnostic-capture.spec.ts tests/channel/diagnostic-carrier.spec.ts tests/channel/diagnostic-store.spec.ts tests/channel/diagnostics.spec.ts tests/client-logic/diagnostics.spec.ts tests/client-logic/error-copy.spec.ts tests/client-ui/diagnostics.spec.tsx tests/edit/diagnostic-contract.spec.ts` → 退出码 **0**；`Test Files  8 passed (8)`；`Tests  237 passed (237)`。
- 追加共享表/词典守卫：`tests/edit/namespace.spec.ts`、`tests/client/i18n.spec.ts` 与上述 8 文件同批运行 → 10 文件全过（249 passed）；单独重跑 `tests/edit/namespace.spec.ts` 的码表守卫亦绿。

## 变异证据

1. **空 type 判据**：临时把 `src/redline/diagnose.ts:151` 的 `entry.type === '' ||` 删除，运行 `./node_modules/.bin/vitest run tests/channel/diagnostics.spec.ts`
   - 退出码 **1**；`Test Files  1 failed (1)`；`Tests  1 failed | 37 passed (38)`。
   - 失败用例：`request-material entry with empty type hits the empty-type criterion (not an event type mismatch)`；断言 `empty type on request-material: incomplete` 为 `false !== true`。
   - 恢复原判据后重跑：退出码 **0**；`Tests  38 passed (38)`；文件 SHA-256 恢复为 `7b0357828238b75f976016329583920219ecbe0b53e85eb8d6e4024a61ac1924`。
2. **共享码表缺失**：实现前红测即等于“码表缺少 `diagnosticReadInvalid` 而 `readDiagnostics` 返回字面量”的变异结果——error-copy 与 client-logic 两个用例同时变红；将码加入 `REDLINE_ERROR` 后转绿。

## 最终门禁

- `pnpm run typecheck` → 退出码 **0**（`tsc --noEmit` 无输出）。
- `pnpm run lint` → 退出码 **0**；`Found 0 warnings and 0 errors.`（342 files）。
- `node scripts/i18n-orphans.mjs` → 退出码 **0**；393 个键全部有引用或落在动态前缀族。
- `node scripts/check-docs.mjs` → 退出码 **0**；17 份当前文档通过。

## 剩余问题 / 说明

- 无已知阻断项。`docs/19` 只同步了共享码表来源说明，未改历史章节。
- 本轮未跑全量 `pnpm verify` / 全仓 vitest / build / demo 探针（按任务写域与探针范围，由主会话收口）。
- `DIAGNOSTIC_READ_SHAPE_ERROR` 不再从 `redlineChannel.ts` 导出；仓库内唯一其他引用已改为共享码表。若仓外有调用方需要该别名，应改导入 `REDLINE_ERROR.diagnosticReadInvalid`，不在客户端复制码值。
