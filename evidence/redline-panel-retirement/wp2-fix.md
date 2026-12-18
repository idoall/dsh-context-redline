# WP2 修复证据：独立审查 5 项问题（P1×3、P2×2）

- 时间线：`tree=tree-1cdd3c73e1a5bee5`；任务：`wp2`（修复轮 `wp2-fix`）。
- 工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`；HEAD `ad6632982c162bfcaab31dbb4b58a02f9a48a458` 未动。
- 红线：未 commit/push/tag、未 publish/install、未改 profile、未重启 `dsh web`、未 `pnpm run build`、未改 `demo/` 与根保留文件；未删任何旧面板/旧 CSS/旧入口（WP3 范围）；未改 WP1 诊断行为；未做 WP4 门禁/i18n/文档。
- 本文件记录对独立审查 5 项发现的修复；上一轮 `wp2.md` 原样保留并在末尾追加指针。

## 1. 需求判定表（修复轮）

| 编号 | 审查发现 | 输入/状态 | 修复后期望与交付 | 位置 | 守卫与结果 |
| --- | --- | --- | --- | --- | --- |
| FIX-1 (P1) | 非审阅停机（`phase=blocked` 但无 `reviewBlocked`，如熔断/花费/任务级 BLOCKED）下通用继续/回退被 `!stopped` 隐藏，而 `stopActions` 只在 `reviewBlocked` 生成 | 旧状态卡 `contextView.tsx:1129-1177`（HEAD）在 `recoverable`/有非 TODO 任务时照常渲染 resume/rollback，未排除 stopNotice | `genericRecoveryRow = recoverable && !l1Card && !reviewBlocked`；`genericRollbackRow = !l1Card && !reviewBlocked && 有非 TODO 任务 && !worktreeMissing`。审阅停机仍由 `stopActions` 独占，避免两排重复；通用继续/回退复用既有 `runDockWrite`/两击确认/共享写锁/武装清零 | `src/client/components/supervisorDock.tsx:673-676,716` | `wp2-supervisor-dock-parity.spec.tsx:382-413` 断言非审阅停机存在继续/回退且一次继续、两击回退真实派发 `resumeSupervisor`/`rollbackSupervisor`；`supervisor-dock.spec.tsx:422-452` 同；`supervisor-stop.spec.tsx:679-707` 改为「不画审阅专用 stop-actions/override，但仍保留通用继续/回退并派发」。先红后绿（见 §3）。 |
| FIX-2 (P1) | `worktreeMerge.css:46` 把基线 `.redline-modal-card[data-redline-confirm] .redline-modal-foot` 改成无条件 `.redline-modal-foot`；合并弹窗根是 `.redline-modal-card.redline-merge-dialog`（无 `data-redline-confirm`）且缺 `--redline-dlg-card/line/edge/face` 令牌；`.redline-merge-section` 在 Dock 上同样取不到令牌 | 基线上下文规则仅在旧表 `childCard.css:175`；令牌块仅在旧三个弹窗选择器上定义（浅色 base.css:45-57、深色 :101-106 基线） | 合并弹窗底栏按真实作用域 `.redline-modal-card.redline-merge-dialog .redline-modal-foot` 迁移（声明等义；不再写无条件规则，不与旧 `[data-redline-confirm]`/`[data-redline-anchor-modal]` 规则冲突）；`base.css` 浅色与 `@media (prefers-color-scheme: dark)` 的令牌选择器列表追加 `.redline-modal-card.redline-merge-dialog` 与 `.redline-supervisor-dock`（保留旧三个选择器及原值，不改旧面板视觉）。`.redline-merge-section` 在 Dock 内继承 Dock 根令牌，在合并弹窗内继承弹窗卡令牌 | `src/client/styles/worktreeMerge.css:44-48`；`src/client/styles/base.css:45-50,104-110` | `wp2-shared-styles.spec.ts`：1) 用解析器按「媒体条件 + 精确选择器」断言 `.redline-modal-card.redline-merge-dialog .redline-modal-foot` 规则体等于基线 `MODAL_FOOT`，且裸 `.redline-modal-foot`/旧上下文选择器不在新表定义；2) 枚举诊断(9)/合并(9)/共享按钮(6)/动作卡(6)消费的具体 `--redline-*` 令牌集合，逐个断言在 WP3 后幸存样式表有定义；3) 断言 12 个色板令牌、12 个具体 `:root` 令牌、4 个强调色/提示字深色覆盖、5 个弹窗作用域（旧三+幸存二）的浅色值与 2 个深色值、诊断 `.redline-diag` 9 项与 5 项深色覆盖、3 个基础卡片类。先红后绿（见 §3）。 |
| FIX-3 (P1) | WP2 新增/改写守卫无条件读 WP3 必删文件：`wp2-supervisor-controls` 读 `contextView.tsx`；`wp2-shared-styles` 读/断言 `childCard.css`、`modal.css`；`guard-upgrade` 读 `childCard.tsx` | WP3 将删除 contextView.tsx、childCard.tsx、childCard.css、modal.css | `wp2-shared-styles.spec.ts` 的旧表检查统一走 `existsSync`（`oldSheetOf`，不存在即跳过）；index 层叠断言在旧 `modal.css` import 不存在时跳过；`wp2-supervisor-controls.spec.tsx` 的 contextView 复用/无副本断言用 `existsSync(CONTEXT_VIEW_PATH)` 包住；`guard-upgrade.spec.tsx` 的零 Host import 列表移除 childCard 改为幸存 `supervisorControls/supervisorDock/worktreeMerge/redlineChannel`，接线断言改为对 Dock 的 `importBindingsFrom` 结构导入检查，并新增真实挂载 Dock 行为测试（见 FIX-5） | `tests/client-ui/wp2-shared-styles.spec.ts:8,156,178,194,204,232-233`；`wp2-supervisor-controls.spec.tsx:59-63`；`guard-upgrade.spec.tsx:752-774` | 变异 M4：临时移走 `childCard.css`、`modal.css`、`contextView.tsx` 后运行两份 WP2 守卫 spec → exit 0，2 files / 10 tests passed；恢复后文件均存在。 |
| FIX-4 (P2) | `wp2-supervisor-dock-parity.spec.tsx` 多处 `assert.equal(byAttr(...), null)` 直接比较活 DOM 元素 | 失败序列化可能遍历 React fiber 吃 OOM | 一律先提取布尔：`assert.equal(el === null, true, ...)` / `el !== null, true` | `tests/client-ui/wp2-supervisor-dock-parity.spec.tsx:121,134-137,216-217,273,316,333,371,379,548` 等 | `grep -nE 'assert\.(equal|notEqual|deepEqual)\(.*(querySelector|byAttr|query\(|queryAll\()'` 核对全部为布尔/字符串/长度断言；无直接元素相等断言。 |
| FIX-5 (P2) | 装饰性断言：styles spec 只匹配「至少一个」令牌；guard-upgrade `childCard.includes('guardRunId'/'guardTier')` 漏传拦不住且文件待删；controls spec `dock.includes(symbol)` 可命中注释 | 需要具体令牌集合、真实接线/行为和排除注释的结构断言 | 令牌集合改为逐项具体枚举+作用域/深色断言（见 FIX-2）；guard-upgrade 改为 `importBindingsFrom`（AST，注释/字符串不算）＋真实挂载 Dock 断言 `summary.guardTier` 档位渲染、`summary.runId` 转发、分类修复行真实渲染并经按钮派发 `guard.switch`；controls spec 改为 `importBindingsFrom` 断言四个符号非 type-only 运行时导入，并对 `canBreatheSupervisor`/`expireActionNoticesOf` 叠加 `countCalls >= 1`（AST 调用计数）；保留全部行为测试 | `tests/client-ui/guard-upgrade.spec.tsx:752-820`；`wp2-supervisor-controls.spec.tsx:64-76`；`wp2-shared-styles.spec.ts:236-345` | 定向运行两测试 2 passed | 31 skipped (33)；controls spec 3 passed；styles spec 7 passed；全套探针 A 749 passed。 |

## 2. 最终探针命令、退出码与计数（修复后最终文件状态）

```bash
./node_modules/.bin/vitest run --project client-ui --project client-logic
```
- `PROBE_A_EXIT:0`；`Test Files 36 passed (36)`；`Tests 749 passed (749)`；Duration 62.69s（比上轮 748 多 1 条：guard-upgrade 新增真实 Dock 调用链行为测试）。

```bash
pnpm run typecheck
```
- `TYPECHECK_EXIT:0`（`tsc --noEmit` 无输出）。

```bash
node scripts/css-closure.mjs
```
- `CSS_CLOSURE_EXIT:0`：19 份样式、647 个类、组件用到 583 个 redline- 类，全部自足且不外泄；色板自足（声明 12 / 读取 10）。

补充定向结果：
- `./node_modules/.bin/vitest run tests/client-ui/wp2-supervisor-dock-parity.spec.tsx tests/client-ui/wp2-shared-styles.spec.ts tests/client-ui/wp2-supervisor-controls.spec.tsx tests/client-ui/supervisor-dock.spec.tsx tests/client-ui/guard-upgrade.spec.tsx tests/client-ui/worktree-merge-ui.spec.tsx tests/client-ui/worktree-merge-module.spec.tsx tests/client-ui/child-card.spec.ts` → `Test Files 8 passed (8)`；`Tests 267 passed (267)`（修复中段）。
- `./node_modules/.bin/vitest run tests/client-ui/supervisor-stop.spec.tsx` → `Test Files 1 passed (1)`；`Tests 27 passed (27)`。

## 3. TDD 红 → 绿与变异证据（故意破坏 → 变红 → 还原）

| 编号 | 先写/修正的断言 | 红证据（实现修复前） | 绿证据 |
| --- | --- | --- | --- |
| TDD-RED-1（通用继续/回退） | `wp2-supervisor-dock-parity.spec.tsx:382-413` 与 `supervisor-dock.spec.tsx:422-452` 改为断言非审阅停机存在通用继续/回退并真实派发 | 命令：`./node_modules/.bin/vitest run tests/client-ui/wp2-supervisor-dock-parity.spec.tsx tests/client-ui/supervisor-dock.spec.tsx -t '通用回退'`；结果：`Test Files 2 failed (2)`；`Tests 2 failed | 36 skipped (38)`；失败断言 `Error: element not found: [data-redline-supervisor-resume]`（parity:398、supervisor-dock:437） | 修复 `supervisorDock.tsx:676,716` 后同命令：`Test Files 2 passed (2)`；`Tests 2 passed | 36 skipped (38)`；最终探针 A 749 passed。 |
| TDD-RED-2（底栏作用域/令牌） | `wp2-shared-styles.spec.ts` 新增精确选择器作用域与完整令牌集合断言 | 命令：`./node_modules/.bin/vitest run tests/client-ui/wp2-shared-styles.spec.ts`；结果：`Test Files 1 failed (1)`；`Tests 3 failed | 4 passed (7)`：① 合并弹窗作用域 footer 缺失（actual undefined）；② `worktreeMerge.tsx 弹窗依赖…` 失败；③ `.redline-modal-card.redline-merge-dialog 必须声明弹窗面/卡/线/边令牌` 失败 | 修复 `worktreeMerge.css:48` 与 `base.css:45-50,104-110` 后：`Test Files 1 passed (1)`；`Tests 7 passed (7)`；最终探针 C css-closure exit 0。 |

故意破坏变异（均临时改动实现文件 → 运行守卫记录红灯 → 立即备份还原 → 复跑绿）：

| 变异 | 破坏内容 | 红证据 | 还原确认 |
| --- | --- | --- | --- |
| M1 通用继续/回退 | 把 `supervisorDock.tsx` 两处 `!reviewBlocked` 改回 `!stopped`（恢复被审查的旧 bug） | `./node_modules/.bin/vitest run tests/client-ui/wp2-supervisor-dock-parity.spec.tsx tests/client-ui/supervisor-dock.spec.tsx -t '通用回退'` → `MUTATION_M1_EXIT:1`；`Test Files 2 failed (2)`；`Tests 2 failed | 36 skipped (38)`；失败为找不到 `[data-redline-supervisor-resume]` | `cp /tmp/wp2-m1-supervisorDock.tsx` 还原；grep 行 676/716 恢复 `!reviewBlocked`；之后最终探针 A 36 files / 749 passed exit 0。 |
| M2 底栏作用域 | 把 `worktreeMerge.css` 的 `.redline-modal-card.redline-merge-dialog .redline-modal-foot` 改回无条件 `.redline-modal-foot` | `./node_modules/.bin/vitest run tests/client-ui/wp2-shared-styles.spec.ts` → `MUTATION_M2_EXIT:1`；`Test Files 1 failed (1)`；`Tests 2 failed | 5 passed (7)`；失败：「合并弹窗底栏声明等义，且作用域落在真实合并弹窗卡内」「合并弹窗底栏必须在 worktreeMerge.css 按合并弹窗作用域声明」 | `cp /tmp/wp2-m2-worktreeMerge.css` 还原；grep 行 48 恢复带作用域选择器；样式 spec 7 passed。 |
| M3c 令牌作用域 | 仅从 `base.css` 浅色与深色令牌选择器列表删除 `.redline-supervisor-dock`（保留合并弹窗作用域） | `./node_modules/.bin/vitest run tests/client-ui/wp2-shared-styles.spec.ts` → `MUTATION_M3C_EXIT:1`；`Test Files 1 failed (1)`；`Tests 1 failed | 6 passed (7)`；失败：`.redline-supervisor-dock 必须声明弹窗面/卡/线/边令牌（合并弹窗与 Dock 的 .redline-merge-section 才能解析）` | `cp /tmp/wp2-m3c-base.css` 还原；grep 行 50、108 恢复 `.redline-supervisor-dock` 选择器；样式 spec 7 passed。 |
| M4 旧文件删除兼容 | 临时移走 WP3 必删的 `src/client/styles/childCard.css`、`src/client/styles/modal.css`、`src/client/components/contextView.tsx`（`test ! -e` 三项为真，`OLD_FILES_HIDDEN:0`） | 守卫应保持通过（存在性守卫不存在即通过）：`./node_modules/.bin/vitest run tests/client-ui/wp2-shared-styles.spec.ts tests/client-ui/wp2-supervisor-controls.spec.tsx` → `MUTATION_M4_EXIT:0`；`Test Files 2 passed (2)`；`Tests 10 passed (10)` | 三个文件从 `/tmp/wp2-m4-old/` 移回，`OLD_FILES_RESTORED:0`；`git status` 三项仍为既有 WP2/WP1 修改状态。 |

## 4. 改动文件清单（修复轮）

| 文件 | 改动 |
| --- | --- |
| `src/client/components/supervisorDock.tsx` | 通用继续/回退排除条件由 `!stopped` 改为 `!reviewBlocked`；补中文注释说明非审阅停机保留通用行、审阅停机由 stopActions 独占（仅改此行为，不动其余 WP2 逻辑） |
| `src/client/styles/worktreeMerge.css` | `.redline-modal-foot` 改为 `.redline-modal-card.redline-merge-dialog .redline-modal-foot`（声明等义），补注释 |
| `src/client/styles/base.css` | 浅色/深色弹窗令牌块选择器追加 `.redline-modal-card.redline-merge-dialog`、`.redline-supervisor-dock`；旧三个弹窗选择器与所有值保持不变 |
| `tests/client-ui/wp2-shared-styles.spec.ts` | 重写为带媒体/选择器解析的守卫：精确作用域+声明等义、旧表 `existsSync` 条件断言、完整令牌集合枚举与作用域/深色断言、index 旧 import 条件断言 |
| `tests/client-ui/wp2-supervisor-controls.spec.tsx` | `existsSync` 包住 contextView 条件守卫；`importBindingsFrom` + `countCalls` 替代 `dock.includes(symbol)` |
| `tests/client-ui/wp2-supervisor-dock-parity.spec.tsx` | 非审阅停机改为真实继续/回退派发断言；全部直接元素相等断言改布尔提取 |
| `tests/client-ui/supervisor-dock.spec.tsx` | 非审阅停机 fuse case 改为真实继续/回退派发断言 |
| `tests/client-ui/guard-upgrade.spec.tsx` | 零 Host import 列表改幸存文件；接线改为 `importBindingsFrom`；新增真实 Dock 调用链行为测试；移除对本测试内 `childCard.tsx` 的读取 |
| `tests/client-ui/supervisor-stop.spec.tsx` | 非审阅停机测试更新为「不画审阅专用 stop-actions/override；通用继续/回退存在且可派发」 |
| `src/client/styles/childCard.css`、`src/client/styles/modal.css`、`src/client/components/contextView.tsx` | 本轮未改内容；仅 M4 期间临时移走并原样移回 |

## 5. 未解决问题 / 风险

- 按任务约束未运行 `pnpm run build`，未验证产物级 CSS/DOM 与客户端包构建；`lib/` 未触碰/未删除，WP5 收口需由主流程跑 build 与产物探针。
- `tests/client-ui/guard-upgrade.spec.tsx` 仍有基线遗留的 `childCard` 顶层 import、`CHILD_CSS` 顶层读取与 `src/client/components/childCard.tsx` 源码读取（原文件 :17-20、:36、:849 一带），不在本轮 WP2 修改的 763-766 守卫范围内；WP3 删除 childCard 文件后需 WP4-05 重写/清理该文件的旧发车卡片用例（本轮已确保新增/改写的接线守卫不再读待删 childCard.tsx）。
- `childCard.css` 旧面板上下文覆盖与 `modal.css` 旧 gate 规则仍保留待 WP3 删除；WP2 迁出的合并弹窗底栏与令牌作用域已独立自足。
- 本工作树仍为未提交状态；WP1 诊断改动与 WP3/4/5 范围均未触碰。

## 6. 只看这一列

| 只看这一列 |
| --- |
| 5 项审查发现全部修复；探针 A `36 files / 749 passed / exit 0`、typecheck `exit 0`、css-closure `exit 0`（未 build）。 |
| FIX-1：非审阅停机恢复通用继续/回退（两击确认/互斥/武装清零沿既有路径），审阅停机仍由 stopActions 独占；红→绿证据见 §3。 |
| FIX-2：底栏按 `.redline-modal-card.redline-merge-dialog .redline-modal-foot` 作用域迁移；base.css 为合并弹窗与 Dock 根补齐浅/深色令牌；令牌全集/作用域断言通过。 |
| FIX-3/4/5：WP3 旧文件读取改 existsSync（M4 实测移走旧文件 10 passed）；parity spec 无直接 DOM 元素相等断言；守卫改具体令牌集合、AST 导入/调用计数与真实 Dock 行为。 |

## 7. 复审收尾修复：P3×2 + Notes（wp2-p3-fix，2026-12-18）

- 时间线：`tree=tree-1cdd3c73e1a5bee5`；任务：`wp2`（收尾修复 `wp2-p3-fix`）；工作树与 HEAD 均未动，未 commit/push/tag/publish/install/profile/build，未进入 WP3 删除，未改任何行为/CSS 规则与值。

| 编号 | 复审项 | 改动 | 位置 |
| --- | --- | --- | --- |
| P3-1 | `worktree-merge-module.spec.tsx:2` 注释仍称旧入口 contextView 保留 re-export，但与现状不符（contextView.tsx 仅 import 复用、无 re-export） | 注释改为「待下线的旧入口 contextView 只从 worktreeMerge 导入复用、不再 re-export；Dock 不再依赖 contextView」；未删改任何断言 | `tests/client-ui/worktree-merge-module.spec.tsx:1-2` |
| P3-2 | `base.css:43` 注释「只挂在三道弹窗卡自己身上解析」已不成立（现有 5 个作用域：旧三弹窗卡 + 合并弹窗 + SupervisorDock 根） | 第 43 行改为按 5 个作用域根描述；同步把同文件第 29-32 行过时的「只有三类弹窗读它」改为列出五处作用域根（旧三类 + 合并弹窗 `.redline-modal-card.redline-merge-dialog` + `.redline-supervisor-dock`）；仅改注释，未改任何 CSS 规则/声明/值 | `src/client/styles/base.css:29-32,43-45` |
| Notes | `wp2-supervisor-dock-parity.spec.tsx:141` 标题宣称「忙碌/未加载/回合开时禁用」但用例未断言三态 | 按现有真实实现补三态负例（挂载真实 Dock + 验按钮 `disabled`）：忙碌用 `startMergeAction('sess-wp2','run-wp2')` 占共享写锁后按钮禁用、强行去掉 `disabled` 点击被入口拒绝（`switchSupervisor` 不派发）、`endMergeAction` 后恢复可用；`agentLive:false` 按钮禁用；`turnOpen:true` 按钮禁用。标题与断言范围一致，未改产品行为 | `tests/client-ui/wp2-supervisor-dock-parity.spec.tsx:179-216` |

### 探针结果（最终文件状态）

- 定向：`./node_modules/.bin/vitest run tests/client-ui/wp2-supervisor-dock-parity.spec.tsx tests/client-ui/worktree-merge-module.spec.tsx tests/client-ui/wp2-shared-styles.spec.ts` → exit 0；`Test Files 3 passed (3)`；`Tests 26 passed (26)`。
- 全量：`./node_modules/.bin/vitest run --project client-ui --project client-logic` → `FULL_VITEST_EXIT:0`；`Test Files 36 passed (36)`；`Tests 749 passed (749)`；Duration 62.81s（三态断言并入既有 test，测试计数不变）。
- 类型检查：`pnpm run typecheck` → `TYPECHECK_EXIT:0`（`tsc --noEmit` 无报错输出）。

### 未解决 / 风险

- 本轮仅注释同步与测试负例补充；无新增未解决问题。WP3 删除旧面板、产物构建探针仍按原计划由后续任务执行。
