# Review Fix 1 — 确认框正文并发串文 + 旧面板文件头（tree-15af4f4ba1029ca3 / task fix1）

日期：2026-12-18（Asia/Shanghai）
工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`

## 写域与实际改动文件

- `src/client/components/diagnostics.tsx`
- `tests/client-ui/diagnostics.spec.tsx`
- `evidence/redline-panel-retirement/review-fix1.md`（本文件）

未改其他源码、文档、门禁、i18n、`demo/`、根保留文件或 `lib/` 产物；未提交/推送/发布/安装/重启。

## 需求判定表（实现前冻结口径）

| # | 输入/状态 | 期望结果 | 现状 | 改动位置 | 通过证据 |
|---|---|---|---|---|---|
| R1 | F-A 确认框正文 pending，用户点击 F-B 的「本次不迁移」打开 B 确认框，之后 A 的 `node.read` 才返回 | B 确认框保持收起，不显示 A 的正文；随后 B 自己展开可读到 B 的正文 | 旧实现槽位 `confirm:${key}` 按 key 分槽、单例 `confirmBody`，A 迟到写入 B（`diagnostics.tsx:300` 旧行） | `diagnostics.tsx:79,147-155,292-301` | `tests/client-ui/diagnostics.spec.tsx:531` 绿 |
| R2 | 确认框正文 pending → 点「取消」→ 重新打开同一条确认框 → 旧读取迟到 | 迟到响应被丢弃，正文不重新出现，`aria-expanded=false` | 旧取消只 `setConfirm(null); setConfirmBody(null)`，未递增代次（旧行 300） | `diagnostics.tsx:320-324` | `tests/client-ui/diagnostics.spec.tsx:562` 绿 |
| R3 | 确认框正文 pending → 按 Escape 关闭 → 重新打开同一条确认框 → 旧读取迟到 | Escape 同步清空 `confirmBody` 并作废旧读取；迟到响应不显示正文 | 旧 Escape 只 `setConfirm(null)`，不清 `confirmBody`、不作废代次（旧行 265） | `diagnostics.tsx:276-281` | `tests/client-ui/diagnostics.spec.tsx:584` 绿 |
| R4 | 确认框正文 pending → 再次点展开按钮收起 → 旧读取迟到 | 迟到响应不使展开区重新出现，保持收起 | 旧收起只 `setConfirmBody(null)`，不作废代次（旧行 277） | `diagnostics.tsx:293-297` | `tests/client-ui/diagnostics.spec.tsx:606` 绿 |
| R5 | 确认成功（`diagnostics.decide` 返回 done）关闭确认框 | 作废在飞确认框正文读取并清空正文 | 旧实现只清状态 | `diagnostics.tsx:333-338` | 代码路径；现有确认成功用例保持绿 |
| R6 | 切会话/报告 revision 变化 | 旧读取失效，且重开后的新读取不与旧代次撞号 | 旧实现 `clear()` 使代次从 1 重计，旧在飞 gen=1 与新 gen=1 可撞号 | `diagnostics.tsx:98-106` | 现有切会话用例 + 目标 spec 绿 |
| R7 | locate 自动读全文与 confirm 并发 | 两路槽位隔离，各自完成互不取消（现有 `loadGenRef` 槽位隔离不回归） | 旧实现按 `locate:${key}` / `confirm:${key}` 隔离 | `diagnostics.tsx:176,300`（`locate:` 槽未动，confirm 改为单一 `confirm` 槽） | `tests/client-ui/diagnostics.spec.tsx:489` 既有并发用例绿 |
| R8 | 组件文件头注释 | 改为「解耦后独立的上下文体检卡模块，不依附旧面板，等待后续独立入口挂载」 | 旧注释写「浏览器与承载会话卡之间那张只读卡」 | `diagnostics.tsx:2-3` | 源码检查无旧短语 |

## 修复要点

- 新增模块常量 `CONFIRM_GEN_SLOT = 'confirm'`（`src/client/components/diagnostics.tsx:79`），确认框正文读取统一走这一个固定代次槽位 `loadInto(CONFIRM_GEN_SLOT, ...)`（`:300`）。
- 新增 `invalidateConfirm`（`:147-149`）递增 `confirm` 槽位代次；在 `openConfirm`（`:152`）、收起（`:294`）、Escape（`:278`）、取消（`:321`）、确认成功关闭（`:335`）处调用；Escape 同时 `setConfirmBody(null)`（`:280`）。
- 切会话/报告 revision 变化时不再 `loadGenRef.current.clear()`（会与旧在飞 gen=1 撞号），改为对现有槽位代次逐项 +1（`:100`）；`locate:${key}` 槽位与并发行为保持不变。
- 文件头 P3：`diagnostics.tsx:2-3` 改为「解耦后独立的上下文体检卡模块，不依附旧面板，等待后续独立入口挂载。」

## TDD 红测（实现前，真实结果）

命令：`./node_modules/.bin/vitest run tests/client-ui/diagnostics.spec.tsx`

- 退出码：**1**（`EXIT:1`）
- 计数：`Test Files  1 failed (1)`；`Tests  4 failed | 34 passed (38)`
- 失败断言：
  - `tests/client-ui/diagnostics.spec.tsx:549` `AssertionError: B 的确认框不得显示 A 的迟到正文`（`1 !== 0`）
  - `:578` `AssertionError: 取消后迟到的正文不得重新出现`（`1 !== 0`）
  - `:600` `AssertionError: Escape 后迟到的正文不得重新出现`（`1 !== 0`）
  - `:621` `AssertionError: 收起后迟到的正文不得重新出现`（`1 !== 0`）

（注：新增测试位于现 spec 531/562/584/606 行；红测时因正在编辑，断言行号分别为 549/578/600/621。）

## 修复后绿测（真实结果）

命令：`./node_modules/.bin/vitest run tests/client-ui/diagnostics.spec.tsx tests/client-logic/diagnostics.spec.ts`

- 退出码：**0**（`EXIT:0`）
- 计数：`Test Files  2 passed (2)`；`Tests  65 passed (65)`

## 变异证据

1. 故意破坏：将 `src/client/components/diagnostics.tsx:300` 的固定槽位改回按 key 分槽：
   `void loadInto(CONFIRM_GEN_SLOT, key, event.seq, () => {}, setConfirmBody)` → ``void loadInto(`confirm:${key}`, key, event.seq, () => {}, setConfirmBody)``。
   命令：`./node_modules/.bin/vitest run tests/client-ui/diagnostics.spec.tsx`
   结果：**退出码 1**；`Test Files  1 failed (1)`；`Tests  4 failed | 34 passed (38)`；四条失败断言与红测一致（B 串文、取消后重新出现、Escape 后重新出现、收起后重新出现）。
2. 恢复固定槽位后重跑同一目标命令：**退出码 0**；`Test Files  2 passed (2)`；`Tests  65 passed (65)`。

## 门禁探针

| 探针 | 命令 | 结果 |
|---|---|---|
| 目标测试 | `./node_modules/.bin/vitest run tests/client-ui/diagnostics.spec.tsx tests/client-logic/diagnostics.spec.ts` | exit 0；Test Files 2 passed (2)，Tests 65 passed (65) |
| 类型检查 | `pnpm run typecheck` | exit 0（`tsc --noEmit` 无输出错误） |
| Lint | `pnpm run lint` | exit 0；`Found 0 warnings and 0 errors`（342 files） |

说明：修复过程中一次 patch 误把 `diagnostics.tsx:69` 注释缩进为 2 空格，首轮 lint 报 1 个 `@stylistic(indent)` 错误；已改回 0 缩进，最终 lint 0 errors / 0 warnings。

## 风险 / 未解决问题

- 按任务范围只跑了指定目标 spec 与 typecheck/lint，未跑全量 `pnpm verify`/全仓 vitest；全仓收口由主会话负责。
- 写域外未发现需要改动的文件；无未解决阻塞。
