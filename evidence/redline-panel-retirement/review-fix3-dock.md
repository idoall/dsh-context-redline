# Review Fix 3 — 督导 Dock 模型目录竞态与文档准确性修复（tree-15af4f4ba1029ca3 / task fix-loop）

日期：2026-12-18（Asia/Shanghai）
工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`

## 写域与实际改动文件

- `src/client/components/supervisorDock.tsx`
- `tests/client-ui/wp2-supervisor-dock-parity.spec.tsx`
- `docs/12-user-guide.md`
- `evidence/redline-panel-retirement/review-fix3-dock.md`（本文件）

未改 `tests/client-ui/supervisor-dock.spec.tsx`、`supervisor-review-gate.spec.tsx`、诊断域文件、其他文档、门禁逻辑、`demo/`、根保留文件、`lib/` 产物；未 commit/push/tag、未 install、未改 profile、未重启 dsh web。

## 需求判定表（实现前冻结口径）

| # | 输入/状态 | 期望结果 | 现状（修复前） | 改动位置 | 通过证据 |
|---|---|---|---|---|---|
| R1 | 同会话阻塞 run A 的模型目录请求在途；摘要切到非阻塞 run B 后在 passive cleanup 前 resolve A | B 不显示旧选择器/模型，无旧选择器可提交 | `supervisorDock.tsx:592-607` 仅 `cancelled` 标志；`applySnapshot` 切换 run 清空目录后、cleanup 置 `cancelled` 前可写回旧目录 | `supervisorDock.tsx:70-73,182-183,239-248,538-539,612-640` | 新测 `wp2-supervisor-dock-parity.spec.tsx:776` 绿；旧实现红；去校验变异红（见下） |
| R2 | 同会话阻塞 run A 的目录请求在途；同 run 摘要转入 `agentLive:false`（agentDown）后在 cleanup 前 resolve A | agentDown 后不显示旧 run 的迟到目录 | 原 effect 未把 agentDown 计入失效条件；仅 cleanup 迟到才拦 | `supervisorDock.tsx:239-244,612-640` | 新测 `wp2-supervisor-dock-parity.spec.tsx:910` 绿；去校验变异红 |
| R3 | 同会话阻塞 run A 的目录请求在途；快速切到仍阻塞的 run B（B 自己请求在途）；先 resolve A 后 resolve B | A 回包不得显示为 B 的目录；仅 B 自己的目录展示且不混入 A | 原 effect 只看 `cancelled`，A 可在 B 自己的请求返回前写回 | `supervisorDock.tsx:70-73,239-248,616-640` | 新测 `wp2-supervisor-dock-parity.spec.tsx:910` 绿；去校验变异红 |
| R4 | 同一 run 阻塞解除 / 切换成功后摘要更新 | 已加载模型目录、目标、等级保留；同一 run 不重新读目录 | 既有行为在 `applySnapshot` 仅 `previousRunId !== nextRunId` 清空；本次不回归 | `supervisorDock.tsx:239-252`（只在归属键变化时代次失效，不清目录） | 既有 `wp2-supervisor-dock-parity.spec.tsx:608`（保留/切 run/切会话）绿 |
| R5 | 切会话 / 卸载 / effect cleanup 时旧回包迟到 | 不接受旧会话/旧 run 回包；切会话清空目录 | 原实现仅 `cancelled` 与 session effect 清空；本次加代次、会话/run 归属键校验 | `supervisorDock.tsx:210,538-539,616-640` | `wp2-supervisor-dock-parity.spec.tsx:608` 切会话断言绿；effect cleanup 更新代次 |
| R6 | 目录 A 选 `p/m1`/`high` → 解除 → 目录 B（无 `p/m1`）重新阻塞（目标清零）→ 解除 → 目录 A 再次阻塞 | 旧目标/等级不得“复活”；应用按钮保持禁用，强点不提交 | 修复前校正 effect 已存在但无 A→B→A 守卫；原测试移除该 effect 仍可能绿 | `supervisorDock.tsx:642-654`（保留并加机械守卫） | 新测 `wp2-supervisor-dock-parity.spec.tsx:827` 绿；删除校正 effect 变异红 |
| R7 | 文档描述错误区行为 vs 实现 | 文档准确：`message` 为空只显示动作标题（不展示 code）；`message` 非空显示动作标题 + 宿主原因；仅 `redline/turn-open` 本地化原因；其余 code 不单独展示 | `docs/12-user-guide.md:49` 原称“保留宿主错误码与原因、不折叠”，但 `supervisorControls.tsx:214-220` 仅对 turn-open 本地化且空 message 只显示标题 | `docs/12-user-guide.md:49`（仅文档，未改行为） | 既有测试 `wp2-supervisor-dock-parity.spec.tsx:458-483` 绿；`node scripts/check-docs.mjs` 绿 |

## 修复要点

- 新增纯函数 `catalogOwnerKeyOf(sessionId, summary)`（`supervisorDock.tsx:70`）：只有当前摘要阻塞且 `agentLive !== false` 时返回 `sessionId\0runId` 归属键，否则 `null`。
- 新增 `catalogGenRef`（请求代次）与 `catalogOwnerKeyRef`（当前目录归属键）（`:182-183`）。
- `applySnapshot` 在归属键变化（阻塞资格、`agentDown`、所属会话变化）或 runId 切换时推进 `catalogGenRef`（`:239-248`），不等 passive cleanup；run 真正切换时照旧清空目录/目标/等级。
- 会话 effect 与卸载 effect 推进 `catalogGenRef`；会话 effect 重置归属键（`:210,538-539`）。
- 目录 effect（`:612-640`）：只在摘要归属键与 `applySnapshot` 登记一致时发起请求并捕获请求代次、`ownerSession`、`ownerRunId`、`ownerKey`；`.then` 写回前复核 `mountedRef`、代次、`sessionIdRef.current`、`summaryRunIdRef.current`、`catalogOwnerKeyRef.current`。cleanup 置 `cancelled` 并在仍属本代时推进代次；同一 run 解除阻塞不清空已加载目录。
- 文档 `docs/12-user-guide.md:49` 按实现改写（动作标题 + 宿主原始 `message`；空 message 仅标题；已知 `redline/turn-open` 本地化原因；其余错误码不单独展示；回调抛错/非 Error 保留原文）；未改任何行为。

## TDD 红 → 绿（真实结果）

1. **修复前红**：先只加测试未改实现，运行 `./node_modules/.bin/vitest run tests/client-ui/wp2-supervisor-dock-parity.spec.tsx -t '模型目录竞态|失效目标校正'`：
   - 退出码 1；`Test Files 1 failed (1)`；`Tests 1 failed | 1 passed | 10 skipped (12)`。
   - 红断言：`wp2-supervisor-dock-parity.spec.tsx:820` `AssertionError: run B 不得显示 run A 的迟到目录`（`false !== true`）。
   - “失效目标校正 A→B→A”在修复前通过（因为 fix2 已加校正 effect），作为后续删除该 effect 的变异守卫。
2. **实现后绿**：`./node_modules/.bin/vitest run tests/client-ui/wp2-supervisor-dock-parity.spec.tsx` → `Tests 13 passed (13)`，exit 0。

## 变异证据（真实改实现 → 跑单测 → 记录红 → 还原 → 绿）

| 变异 | 命令/范围 | 红结果（exit / 计数 / 断言） | 还原后绿 |
|---|---|---|---|
| 删除目录 `.then` 中的新校验（代次 / 会话+run / 归属键三行），仅留 `cancelled` | `vitest run tests/client-ui/wp2-supervisor-dock-parity.spec.tsx -t '模型目录竞态'`（`set -o pipefail`） | exit **1**；`Tests 2 failed | 11 skipped (13)`；`:820 AssertionError: run B 不得显示 run A 的迟到目录`；`:966 AssertionError: agentDown 后不得显示旧 run 的迟到目录` | exit **0**；`Tests 2 passed | 11 skipped (13)`；随后全文件 `13 passed` exit 0 |
| 删除失效目标校正 effect（`supervisorDock.tsx:642-654` 整段） | `vitest run tests/client-ui/wp2-supervisor-dock-parity.spec.tsx -t '失效目标校正'` | exit **1**；`Tests 1 failed | 12 skipped (13)`；`:899 AssertionError: 旧目标清零后目录回切 A 不得自动复活`（`'p/m1' !== ''`） | exit **0**；`Tests 1 passed | 12 skipped (13)` |

## 最终验证探针（全部 exit 0）

- `./node_modules/.bin/vitest run tests/client-ui/wp2-supervisor-dock-parity.spec.tsx tests/client-ui/supervisor-review-gate.spec.tsx tests/client-ui/supervisor-dock.spec.tsx tests/client-ui/supervisor-stop.spec.tsx tests/client-ui/requirements-client-contract.spec.tsx tests/client-ui/guard-upgrade.spec.tsx` → `Test Files 6 passed (6)`；`Tests 145 passed (145)`；exit **0**。
- `./node_modules/.bin/vitest run tests/client` → `Test Files 33 passed (33)`；`Tests 582 passed (582)`；exit **0**（stderr 有既有 handoff-action-card React act 警告，测试通过）。
- `pnpm run typecheck` → exit **0**。
- `pnpm run lint` → `Found 0 warnings and 0 errors.`（342 files）；exit **0**。
- `node scripts/check-docs.mjs` → 通过（17 份当前文档、本地链接、双语章节、历史档案清零）；exit **0**。

## 剩余问题 / 说明

- `src/client/components/worktreeMerge.tsx:142` 的 `transportReasonOf` 对非 Error 抛出取空串后回落本地化通用句：属相邻既有行为、复审 Notes 明确范围外，本次未改（`supervisorDock.tsx` 自身的写动作错误保真已在 fix2 修复并由测试覆盖）。
- 验证为 jsdom/单测 + 静态门禁，未做真实浏览器视觉/人工 UAT；本次不改视觉布局。
- 目录请求在会话切换的旧摘要尚未清掉的同一提交窗口不发起（归属键尚未登记），避免把旧摘要目录误记到新会话。
