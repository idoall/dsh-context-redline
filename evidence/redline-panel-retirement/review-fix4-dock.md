# Review Fix 4 — 督导 Dock 空模型目录清零旧目标（tree-15af4f4ba1029ca3 / task fix-loop）

日期：2026-12-18（Asia/Shanghai）
工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`

## 唯一剩余问题 P2 与修复映射

- 问题：`src/client/components/supervisorDock.tsx` 失效目标校正 effect 原先 `if (switchTarget === '' || switchModels.length === 0) return`，空目录提前返回；而宿主 `readCarrierModels`（`src/host/redline-carrier-ops.ts:1270-1296`）在所有 provider 列举失败或无 provider 时正常返回 `ok:true + models:[]`。同一会话同一 run 目录 A 选 `p/m1` + `high` → 同 run 重新阻塞/目录刷新返回空 `models[]` → 目标/等级保留 → 目录恢复 A 时旧路由复活且应用按钮可点。
- 修复（`src/client/components/supervisorDock.tsx:643-661`）：空目录分支也清空 `switchTarget` 与 `switchEffort`，仅当两者非空时才 `setState`（已为空时不再触发状态更新，无循环）。保留既有规则：合法 target + 非法 effort 清 effort；非法 target 清两者；目录 A→B→A 不复活。
- 文档微调（`docs/12-user-guide.md:46`）：补充「新目录为空」同样清零目标与推理等级并禁用应用按钮，目录恢复不复活旧选择。

## 需求判定表（本轮）

| # | 输入/状态 | 期望结果 | 改动位置 | 通过证据 |
|---|---|---|---|---|
| P2-1 | 同 run 阻塞目录 A 选 `p/m1` + `high` → 解除 → 同 run 重新阻塞，`readCarrierModels` 返回 `ok:true, models:[]` | `switchTarget`/`switchEffort` 清零，选择器隐藏 | `supervisorDock.tsx:643-661` | 新测 `wp2-supervisor-dock-parity.spec.tsx:910` 绿；修复前与变异均红 |
| P2-2 | 空目录后同 run 目录恢复 A | 目标 select value `''`、effort 控件不渲染（旧值不复活）、应用按钮 disabled、强制点击不调用 `switchSupervisor` | 同上 | 新测 `:910` 断言 `:984-992` 绿 |
| P2-3 | 合法 target + 非法 effort；非法 target | 前者清 effort，后者清两者 | 既有分支保留于 `supervisorDock.tsx:656-661` | 既有 `wp2-supervisor-dock-parity.spec.tsx:608`（目录 A→B 旧目标清零/不可提交）绿 |
| P2-4 | 既有目录 A→B→A 与迟到回包守卫 | 不回退 | 未改目录请求代次/归属键校验 | 既有 `:827`、`:776`、`:910` 全绿 |

## TDD 红 → 绿（真实退出码/断言）

1. **实现前红**：只加新测试 `失效目标校正：同 run 目录变空后旧目标与等级清零，目录恢复 A 也不得复活或提交`（`:910`），运行 `./node_modules/.bin/vitest run tests/client-ui/wp2-supervisor-dock-parity.spec.tsx -t '同 run 目录变空'`：
   - exit **1**；`Test Files 1 failed (1)`；`Tests 1 failed | 13 skipped (14)`；
   - 失败断言 `:985` `AssertionError: 空目录后恢复 A，旧目标不得复活`（`'p/m1' !== ''`）。
2. **实现后绿**：`./node_modules/.bin/vitest run tests/client-ui/wp2-supervisor-dock-parity.spec.tsx` → `Test Files 1 passed (1)`；`Tests 14 passed (14)`；exit **0**。

## 变异证据

| 变异 | 命令 | 红结果 | 还原后绿 |
|---|---|---|---|
| 把空目录分支改回 `if (switchTarget === '' || switchModels.length === 0) return`（即提前 return） | `vitest run tests/client-ui/wp2-supervisor-dock-parity.spec.tsx -t '同 run 目录变空'` | exit **1**；`Tests 1 failed | 13 skipped (14)`；`:985 AssertionError: 空目录后恢复 A，旧目标不得复活`（`'p/m1' !== ''`） | 还原后全文件 `Tests 14 passed (14)` exit **0** |

## 最终验证探针（全部 exit 0）

- `./node_modules/.bin/vitest run tests/client-ui/wp2-supervisor-dock-parity.spec.tsx tests/client-ui/supervisor-review-gate.spec.tsx tests/client-ui/supervisor-dock.spec.tsx tests/client-ui/supervisor-stop.spec.tsx` → `Test Files 4 passed (4)`；`Tests 117 passed (117)`；exit **0**。
- `pnpm run typecheck` → exit **0**。
- `pnpm run lint` → `Found 0 warnings and 0 errors.`（342 files）；exit **0**。
- `node scripts/check-docs.mjs` → 文档一致性检查通过（17 份当前文档、本地链接、双语章节、历史档案清零）；exit **0**。

## 本轮实际改动文件（写域内）

- `src/client/components/supervisorDock.tsx`（空目录分支清零；`:643-661`）
- `tests/client-ui/wp2-supervisor-dock-parity.spec.tsx`（新增回归测试 `:910-994`）
- `docs/12-user-guide.md`（`:46` 一句描述微调）
- `evidence/redline-panel-retirement/review-fix4-dock.md`（本文件）

未改其他源码/测试/文档/门禁/demo/根文件/lib；未 commit/push/tag、未 install、未改 profile、未重启 dsh web。工作树中其它文件的既有改动为前序任务产物，未触碰。

## 剩余风险 / 说明

- 验证为 jsdom 单测 + 静态门禁；未做真实浏览器/人工 UAT。
- 目录刷新仅在阻塞资格/run 变化时重新读取（既有设计：同 run 阻塞解除保留目录）；若未来宿主提供同 run 原地目录刷新入口，本校正 effect 仍按空目录/失效目标清零，无需额外改动。
