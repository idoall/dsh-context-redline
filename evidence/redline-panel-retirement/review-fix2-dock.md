# Review Fix 2 — 督导 Dock 门禁/行为修复（tree-15af4f4ba1029ca3 / task fix-loop）

日期：2026-12-18（Asia/Shanghai）
工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`

## 写域与实际改动文件

- `src/client/components/supervisorDock.tsx`
- `tests/client-ui/wp2-supervisor-dock-parity.spec.tsx`
- `tests/client-ui/supervisor-review-gate.spec.tsx`
- `tests/client/helpers/kit.ts`
- `docs/12-user-guide.md`
- `scripts/css-closure.mjs`（仅注释）
- `evidence/redline-panel-retirement/review-fix2-dock.md`（本文件）

未改 `tests/client-ui/supervisor-dock.spec.tsx`、诊断域文件、其他文档、门禁逻辑、`demo/`、根保留文件或 `lib/` 产物；未 commit/push/tag、未 install、未改 profile、未重启 dsh web。`tests/client/*.spec.ts` 无需改动（死 helper 零引用，typecheck 已证实）。

## 需求判定表（实现前冻结口径）

| # | 输入/状态 | 期望结果 | 现状（修复前） | 改动位置 | 通过证据 |
|---|---|---|---|---|---|
| R1 | 刷新后 Dock 回到进行中摘要 | `[data-redline-supervisor-stop-actions]` 必须不存在；选择器拼错时应能被变异打红 | 测试写错为 `data-redline-supervisor-stopped-actions`，恒真 | `tests/client-ui/supervisor-review-gate.spec.tsx:2084` | 该单测绿；残留变异红（见下） |
| R2 | 阻塞运行加载模型目录并选择目标/等级，随后同一 run 解除阻塞 | 目录、选择目标、推理等级保留，不重新读目录；切 run / 切会话才清空 | `supervisorDock.tsx` 原 575-591 在 `!blockedRun` 时 `setSwitchModels([])`；测试原 299 固化“切换成功后选择器消失” | `supervisorDock.tsx:231-235,593-606,609-622,925,948`；`wp2-supervisor-dock-parity.spec.tsx:299-306,608-721` | 新行为测试绿；保留变异红 |
| R2b | 目录刷新后旧目标不在新目录 | 旧目标/等级清零，应用按钮禁用；即使强改 disabled 后点击也不发出旧路由 | 原代码只判 `switchTarget === ''`，旧目标存在时按钮可点、点击静默 `return` | `supervisorDock.tsx:609-622,925,948` | `wp2-supervisor-dock-parity.spec.tsx:671-682` 绿 |
| R3 | 普通态写动作失败 / 审阅停机写动作失败 | 文档准确区分 `data-redline-supervisor-error`（普通态）与 `data-redline-supervisor-stopped-error`（审阅停机动作区旁） | 文档只写普通态选择器 | `docs/12-user-guide.md:49`（并同步 46 行目录保留行为） | `rg` 核对 `docs/12` 仅此属性引用；`check-docs` 绿 |
| R4 | 旧面板专用 helper 零引用 | 删除 `pickStep`/`stepPickOf` 及同文件零引用 `silenceWindowErrors`/`hover`/`unhover`/`wheel`；保留仍被使用的 helper | kit.ts 原 92-201 存在死代码 | `tests/client/helpers/kit.ts`（120 行） | `rg` 清零；typecheck/lint 绿 |
| R5a | 写动作同步 throw 或 Promise reject 非 Error 值（如字符串） | 显示 `String(error)` 原始原因并本地化，不变成空串 | 修复前 `fail(error instanceof Error ? error.message : '')`（两处） | `supervisorDock.tsx:65,323,348` | 红测 736 等；修复后 `wp2-supervisor-dock-parity.spec.tsx:723-753` 绿 |
| R5b | `onAnswer` 回调内抛错（换气成功后 `openSession` 抛错） | 捕获并显示为 `supervisorError`，不吞成成功、不重复结算/重复报错；写锁由 finally 释放 | 修复前 `onAnswer` 在 `.then(onFulfilled,onRejected)` 的 onFulfilled 抛出成未处理拒绝；breathe 先 `applySnapshot(null)` 后 `openSession`，抛错时卡片已被清空 | `supervisorDock.tsx:331-346,502-503` | 红测 766 + Unhandled Rejection；修复后 `wp2-supervisor-dock-parity.spec.tsx:755-771` 绿 |
| R6 | css-closure 注释示例 | 与 `tsdown.config.ts` 五个工具类根一致，仅注释 | 注释仍写 `:where(.redline-root, …)` | `scripts/css-closure.mjs:155-157` | `node scripts/css-closure.mjs` 绿 |

## 修复要点

- **选择器**：`supervisor-review-gate.spec.tsx:2084` 改为 `data-redline-supervisor-stop-actions`；附近 `data-redline-supervisor-override` / `data-redline-supervisor-stopped` 均存在于实现（`supervisorDock.tsx` 与 `supervisorStop.tsx:260`），无其他拼错。
- **模型目录**：`supervisorDock.tsx:593-606` 改为仅阻塞时加载、解除不清空；`applySnapshot` 在 `previousRunId !== nextRunId` 时清空目录/目标/等级（`:231-235`）；新增失效目标校正 effect（`:609-622`）；选择器受控值在目标失效时显示 `''`（`:925`），应用按钮在 `pickedSwitch === undefined` 时禁用（`:948`）。切换成功后只清目标/等级、保留目录。
- **错误保真**：新增 `supervisorActionErrorMessageOf`（`:65`），同步 catch（`:323`）、Promise reject（`:348`）、`onAnswer` try/catch（`:331-346`）统一使用；`onAnswer` 与成功刷新通知放进同一 try，抛错只 `fail` 一次，不触发 onRejected，finally 只 `endMergeAction(token)` 一次（`:349-352`）。
- **换气回调顺序**：`:502-503` 先 `openSession` 再 `applySnapshot(null)`；导航回调抛错时保留卡片并展示错误，write lock 仍由 finally 释放。
- **kit 清理**：删除 `silenceWindowErrors`（原 92-103）、`hover`/`unhover`（原 126-141）、`wheel`（原 150-155）、`pickStep`/`stepPickOf`（原 159-201）及过时注释；保留 `keydown`、`queryAll`、`Mounted` 等仍有引用项。
- **文档**：`docs/12-user-guide.md:46` 补模型目录生命周期；`:49` 准确说明两种错误区以及回调抛错/非 Error 原始原因。
- **注释**：`scripts/css-closure.mjs:155-157` 改为五个根 `.redline-handoff, .redline-supervisor-dock, .redline-merge-section, .redline-modal-backdrop, .redline-diag`，与 `tsdown.config.ts:110` 一致，未改任何守卫逻辑。

## TDD 红 → 绿（真实结果）

1. 先加/改测试（未改实现）运行：`./node_modules/.bin/vitest run tests/client-ui/wp2-supervisor-dock-parity.spec.tsx`
   - 退出码 **1**；`Test Files 1 failed (1)`；`Tests 4 failed | 6 passed (10)`；`Errors 1 error`。
   - 失败断言：
     - `wp2-supervisor-dock-parity.spec.tsx:301` `AssertionError: 切换成功后已加载模型目录必须保留（等价旧状态卡），直到切会话/run`（expected true, received false）。
     - `:663` `AssertionError: 阻塞解除后已加载模型目录必须保留`（`false !== true`）。
     - `:736`（当前行 739）`Error: 同步 throw 的非 Error 原因必须显示，不得变成空串`。
     - `:766`（当前行 769）`Error: onAnswer 抛错必须显示为动作错误，不得吞掉或当作成功`。
     - Unhandled Rejection：`Error: navigation refused`（`openSession` → `supervisorDock.tsx` 原 486/324）。
2. 实现仅上述写域修复后重跑：`Tests 10 passed (10)`，exit **0**。

## 变异证据（均真实改实现 → 跑单测→ 记录红 → 还原 → 绿）

| 变异 | 命令/范围 | 红结果（exit / 计数 / 断言） | 还原后绿 |
|---|---|---|---|
| 在 Dock 正文临时常驻渲染 `data-redline-supervisor-stop-actions`（模拟刷新后残留） | `vitest run tests/client-ui/supervisor-review-gate.spec.tsx -t '状态卡回退成功 → Dock 摘要更新且旧阻塞动作消失'` | exit **1**；`1 failed | 44 skipped (45)`；`:2084 AssertionError: 刷新后 Dock 旧停机动作区必须消失（进行中只保留通用回退入口）` `false !== true` | exit **0**；`1 passed | 44 skipped (45)` |
| `supervisorActionErrorMessageOf` 非 Error 分支改回 `''` | `vitest run tests/client-ui/wp2-supervisor-dock-parity.spec.tsx -t '写动作异常保真'` | exit **1**；`1 failed | 9 skipped (10)`；until 在测试 `:739` 报 `Error: 同步 throw 的非 Error 原因必须显示，不得变成空串` | exit **0**；`1 passed | 9 skipped (10)` |
| `onAnswer` try/catch 吞掉异常（去掉 `fail(...)`） | `vitest run tests/client-ui/wp2-supervisor-dock-parity.spec.tsx -t 'onAnswer 抛错'` | exit **1**；`1 failed | 9 skipped (10)`；until 在测试 `:769` 报 `Error: onAnswer 抛错必须显示为动作错误，不得吞掉或当作成功` | exit **0**；`1 passed | 9 skipped (10)` |
| 模型目录 effect 改回 `!blockedRun` 时 `setSwitchModels([])` | `vitest run tests/client-ui/wp2-supervisor-dock-parity.spec.tsx -t '显式模型目录'` | exit **1**；`1 failed | 9 skipped (10)`；`:663 AssertionError: 阻塞解除后已加载模型目录必须保留` `false !== true` | exit **0**；`1 passed | 9 skipped (10)` |

## 最终验证探针（全部 exit 0）

- `./node_modules/.bin/vitest run tests/client-ui/supervisor-review-gate.spec.tsx tests/client-ui/wp2-supervisor-dock-parity.spec.tsx tests/client-ui/supervisor-dock.spec.tsx tests/client-ui/supervisor-stop.spec.tsx tests/client-ui/requirements-client-contract.spec.tsx tests/client-ui/guard-upgrade.spec.tsx tests/client`
  - `Test Files 33 passed (33)`；`Tests 578 passed (578)`；exit **0**。
- `pnpm run typecheck` → exit **0**。
- `pnpm run lint` → `Found 0 warnings and 0 errors.`（342 files）；exit **0**。
- `node scripts/css-closure.mjs` → 通过（8 份样式、257 个类、组件用到 223 个 redline- 类）；exit **0**。
- `node scripts/check-docs.mjs` → 通过（17 份当前文档、本地链接、双语章节、历史档案清零）；exit **0**。
- `rg -n 'pickStep|stepPickOf|silenceWindowErrors|\bunhover\b|\bwheel\(' src tests` 零命中；`rg stopped-actions` 零命中。

## 剩余风险

- 验证为 jsdom/单测 + 静态门禁，未做真实浏览器视觉/人工 UAT；本次修复不改变视觉布局。
- 同一 run 重新进入阻塞时会重新读取模型目录（与旧状态卡加载时机一致），目录变化时旧目标会被自动清零并禁用应用按钮（已有测试覆盖）；若宿主目录持续变化，页面会以最近一次读取为准。
- `openSession` 与 `applySnapshot(null)` 顺序调整后，真实宿主若在导航过程中异步卸载组件仍由既有 `mountedRef`/代次守卫处理；未改真实导航实现。
