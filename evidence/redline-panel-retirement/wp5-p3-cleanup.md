# WP5-P3 清理证据：死 i18n 键、旧弹窗 CSS 作用域、过期注释与证据笔误

- 时间线：`tree=tree-1cdd3c73e1a5bee5`；任务：`wp5`（最终复审 P3 清洁子代理 wp5-p3-cleanup）。
- 工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`；基线 HEAD `ad6632982c162bfcaab31dbb4b58a02f9a48a458` 未动。
- 边界：未 commit/push/tag/publish/install、未改 profile、未重启 dsh web；未改 `demo/` 与根保留文件；未手删 `lib/`（`pnpm run build` 覆盖重建）；未弱化门禁或删除有意义的幸存断言；未改任何运行时行为（仅注释、死文案、死样式、对应测试与证据元数据）。

## 1. P3-1：删除 18 个运行时零消费 i18n 键（zh 18 / en 18，共 36 条词典条目）

核实方法：对 `src/` 全部 146 个 `.ts/.tsx/.mjs/.js` 源文件（排除 `src/client/i18n.ts` 自身、`.d.ts`）做键级扫描：单/双引号字面量、反引号字面量、三种动态拼接前缀（`'prefix.'`、`` `prefix.${…}` ``、`('prefix.' + …)`）。删除前动态前缀完整集合为 22 个：`ev.mode.`、`form.`、`supervisor.block.`、`supervisor.block.action.`、`guard.tier.`、`cat.`、`models.`、`redline.err.`、`diag.gate.`、`diag.unknown.`、`diag.count.`、`diag.kind.`、`diag.decided.`、`handoff.strictModeWhy.`、`handoff.diffField.`、`supervisor.`、`supervisor.status.`、`taskGates.`（去重前后共 22 个，均不覆盖下列任何键）。
删除前扫描结果：词典 419 个行首键、`src/` 运行时零引用 17 个 + `tab` 1 个（`tab` 仅在 `src/host/config.ts:96` 与 `src/shared/types.ts:159` 作为 `DefaultPlacement` 枚举字面量 `'tab'` 出现，不是 locale 消费者）= **18 个**。删除后同一扫描：词典 401 个行首键、零运行时引用 **0 个**。

### 1.1 完整删除键清单（逐键，不抽样）

| 删除键 | 删除前 ZH/EN 行 | `src/` 运行时核实 | 删除前仅存引用（均非运行时消费者，已同步清理） |
| --- | --- | --- | --- |
| `tab` | 9 / 463 | 0 处 locale 消费；仅 `DefaultPlacement='tab'` 配置枚举（`src/host/config.ts:96`、`src/shared/types.ts:159`） | 无 |
| `trend.adaptive` | 14 / 466 | 0 处（字面量/动态前缀均无） | `demo/demo.js:31,775`（demo 自有的 EXPLAIN 与交互原型，非插件词典；`demo/` 未改） |
| `trend.dna` | 15 / 467 | 0 处 | `demo/demo.js:32,774`（同上） |
| `trend.duration` | 16 / 468 | 0 处 | `demo/demo.js:33,776`（同上） |
| `worktree.dsh` | 43 / 493 | 0 处 | `tests/client-ui/worktree-merge-ui.spec.tsx` 旧 T4-C5 测试 |
| `worktree.dshHint` | 44 / 494 | 0 处 | `tests/client-ui/worktree-merge-ui.spec.tsx` 旧 T4-C5 测试 |
| `worktree.plugin` | 45 / 495 | 0 处 | `tests/client-ui/worktree-merge-ui.spec.tsx` 旧 T4-C5 测试 |
| `worktree.pluginHint` | 46 / 496 | 0 处 | `tests/client-ui/worktree-merge-ui.spec.tsx` 旧 T4-C5 测试 |
| `worktree.dirtyTitle` | 48 / 498 | 0 处 | `tests/client-ui/worktree-merge-ui.spec.tsx` 旧 E1 key 清单 |
| `worktree.dirtyHint` | 49 / 499 | 0 处 | 同上 |
| `worktree.dirtyMore` | 50 / 500 | 0 处 | 同上 |
| `worktree.dirtyNoList` | 51 / 501 | 0 处 | 同上 |
| `worktree.recheck` | 52 / 502 | 0 处 | 同上 |
| `worktree.rechecking` | 53 / 503 | 0 处 | 同上 |
| `worktree.dirtyBlocked` | 54 / 504 | 0 处 | 同上 |
| `worktree.l0NeedsService` | 56 / 505 | 0 处 | 同上 |
| `anchor.executorBridgeWarn` | 191 / 637 | 0 处；幸存的 `supervisor.executorBridgeWarn` 仍在用（`src/client/components/supervisorDock.tsx:857`） | `tests/client-logic/i18n-provider-copy.spec.ts`（旧 KEYS） |
| `block.line` | 233 / 671 | 0 处 | `tests/client/i18n.spec.ts`（旧特判分支） |

### 1.2 同步清理的测试与保留守卫

- `tests/client/i18n.spec.ts`：删除 `block.line` 的单数/复数占位符特判分支；`zh and en carry exactly the same key set`、非空字符串、所有键占位符一致三条断言保留。
- `tests/client-logic/i18n-provider-copy.spec.ts`：`KEYS` 仅保留 `['supervisor.executorBridgeWarn']`；仍然要求 zh 含「多模态子代理」、en 含 `multimodal subagent`、含 CLI 桥接判据且不含 `/agy|antigravity/i`；3 条测试全保留。
- `tests/client-ui/worktree-merge-ui.spec.tsx`：删除只守护已删 `worktree.*` 选项文案的旧 T4-C5 测试与 OLD_ZH/OLD_EN 夹具；E1 测试保留并改为守卫幸存的 `merge.targetOrigin` 双语存在/非空与 zh/en 键集一一对应；其余全部合并 UI（合并目标、originBranch 强调、弹窗取消清场等）断言未动。
- 同步删除 `src/client/i18n.ts` 中只服务于已删键的过期注释（tab 上方无、trend 注释、worktree 选项注释、block.line 说明）；worktree 段注释保留为「完工合并确认」。
- 双语键集合验证：`node -e` 实测 ZH 行首键 401 / EN 行首键 401 / 排序后集合完全相等；`node scripts/i18n-orphans.mjs --verbose` 删除前输出（419 键 / 360 文件 / 22 动态前缀 / exit 0，零孤儿——因为 18 键当时仍被测试或 demo 字面量引用，故必须逐键做运行时核实）；删除后输出（401 键 / 360 文件 / 22 动态前缀 / `✅ 通过` / exit 0）。

## 2. P3-2：`src/client/styles/stats.css` 末尾空行

- 删除文件末尾多出的空行（修复前结尾为 `}\n\n`，修复后为 `}\n`）。
- `git diff --check` 最终 exit 0（修复前 exit 2，报 `src/client/styles/stats.css:207: new blank line at EOF.`）。

## 3. P3-3：过期注释改为当前事实（零行为改动）

- `src/client/components/mergeActionBus.ts:4-6`：删除「督导 Dock 与状态卡两块界面并存」「另一面」表述，改为「当前 UI 入口 SupervisorDock 及其内条件挂载的 WorktreeMergeArea 也订阅同一总线」；`:214-215` 删除不存在的 `状态卡 applySupervisorSnapshot`，改为当前由 `SupervisorDock` 的 `applySnapshot` 调用、同一会话多挂载面共用 per-session 记录。保持头部行数不变，`entries` 锚点仍为第 62 行。
- `src/client/components/worktreeMerge.tsx:5,9,18`：改为「由 SupervisorDock 挂载的 WorktreeMergeArea 使用这一份合并/清理 UI 入口」「所有挂载面禁用全部写动作」「通知其他挂载面刷新摘要」。
- `src/client/components/supervisorDock.tsx:185-186`：改为「同一会话任一挂载面/实例的宿主写动作在途（当前 UI 只有 Dock，WorktreeMergeArea 也经同一总线）」；`:392`、`:674-675` 去掉「旧状态卡」现在时表述；`:833` 改为「所有订阅本会话摘要的挂载面都会重读摘要」。
- `src/client/styles/worktreeMerge.css:44-46`：删除「原旧面板样式表 / 没有旧确认框 data-redline-confirm / 旧面板锚定确认弹窗」解释，改为合并弹窗真实作用域与不写无条件规则的理由。

## 4. P3-4：`tests/client-ui/wp2-supervisor-controls.spec.tsx` 死条件

- 标题改为「共享模块不依赖旧面板/草稿表/宿主；旧 contextView.tsx 已删除且迁移符号只在共享模块定义」。
- 删除 `if (existsSync(CONTEXT_VIEW_PATH)) { ... }` 恒假跳过块；改为实测负向守卫 `assert.equal(existsSync(CONTEXT_VIEW_PATH), false, '旧 contextView.tsx 必须已删除')`。
- 保留并增强源码守卫：逐项断言 6 个迁移符号由 `supervisorControls.tsx` 本地定义（`definesLocal`）、`supervisorControls` 不 import `contextView/browser/redlineDrafts/childCard` 或宿主、Dock 运行时导入 4 个符号并真实调用 `canBreatheSupervisor` / `expireActionNoticesOf`、Dock 不依赖 contextView。

## 5. P3-5：`src/client/styles/base.css` 退役旧弹窗作用域与紧凑档

核实：全仓 `rg` 旧 4 项（`data-redline-confirm`、`data-redline-anchor-modal`、`redline-gate-card`、`redline-density-compact`）在幸存源码中仅 `base.css` 与 `wp2-shared-styles.spec.ts` 命中（其余为历史 HTML 原型/历史档案/证据文档）；`worktreeMerge.tsx:672` 实际根为 `.redline-modal-card.redline-merge-dialog`，`supervisorDock.tsx:727` 实际根为 `.redline-supervisor-dock`。

- 删除浅色规则中 `.redline-modal-card[data-redline-confirm]`、`.redline-modal-card[data-redline-anchor-modal]`、`.redline-modal-card.redline-gate-card` 三个退役选择器；只保留 `.redline-modal-card.redline-merge-dialog, .redline-supervisor-dock`。
- 同样删除深色 `@media (prefers-color-scheme: dark)` 下三个退役选择器，只保留两个幸存作用域。
- 删除 `.redline-modal-card.redline-density-compact` 整块（无 UI、无幸存引用）及「密度钩子」过期解释注释。
- 保留：`:root` 的 12 个 `--redline-color-*` 与全部 `--redline-dlg-*` 变量；`@media dark` 下 `:root` 的 `--redline-dlg-ink-3/accent/accent-ink/accent-hover`；幸存两作用域浅色 `--redline-dlg-face:#f4f4f5`、`--redline-dlg-card:#ffffff`、`--redline-dlg-line:var(--dsw-alias-border-l1)`、`--redline-dlg-edge:var(--dsw-alias-border-l2)` 与深色 `--redline-dlg-face:#1b1b1c`、`--redline-dlg-card:#232324`；`.redline-card`、`.redline-card-title`、`.redline-card-title-text`。
- 更新过期解释注释：明确弹窗面/卡/线/边令牌为什么不能放 `:root`，只挂在 2 个幸存作用域根（合并弹窗与 SupervisorDock 根），不再声称保留旧弹窗选择器。
- `tests/client-ui/wp2-shared-styles.spec.ts`：原「5 作用域」断言改为：① 源码与去注释 CSS 中 4 个退役标识（含 `redline-density-compact`）零命中；② 浅色声明 `--redline-dlg-card` 的规则选择器集合严格等于两个幸存作用域；③ 深色声明 `--redline-dlg-card` 的选择器集合严格等于两个幸存作用域；④ 逐一断言两个幸存作用域的浅色 4 令牌值与深色面/卡值保持基线；⑤ 原诊断卡 9 项令牌、合并 9 项令牌、共享按钮 6 项令牌、动作卡 6 项令牌的自足枚举与 `:root`/深色主题覆盖断言全部保留。另将两条旧上下文底栏断言的失败文案改为「已退役…不得在新表复活」。
- 同一 spec 中 5 处恒假「旧表仍在时」条件（`if (old !== null)`×4、`if (oldModalImport >= 0)`×1）同步改为显式负向守卫：`oldSheetOf('childCard.css') === null`、`oldSheetOf('modal.css') === null`、`index.ts` 不再 import `modal.css`；不再有静默跳过的死条件。

## 6. P3-6：证据元数据笔误校正（仅修错数并标注口径）

- `evidence/redline-panel-retirement/wp3-fix.md:36`：`8 表 28 条` → `8 表 24 条`，并加脚注「口径校正：原记『28 条』为笔误；donut 死动画规则删除后当前实测口径为 24 条（wp5-p3-cleanup 复测 24 条）」。
- `evidence/redline-panel-retirement/wp4.md:96`：`8 表 28 条未收缩 0` → `8 表 24 条未收缩 0`，并注明原记 28 为笔误、donut 规则删除后口径为 24 条，与第 97 行产物级一致。
- `evidence/redline-panel-retirement/wp4-fix.md:12`：`guard-upgrade.spec.tsx` 从「已重写为 34 行」校正为「已重写为 183 行」，注明原记 34 为 diff hunk 行数、文件实际 183 行（`wc -l tests/client-ui/guard-upgrade.spec.tsx` = 183）。

## 7. 本轮最终探针（真实 exit 与计数）

| 探针 | 命令 | exit | 实测输出/计数 |
| --- | --- | --- | --- |
| typecheck | `pnpm run typecheck` | 0 | `tsc --noEmit` 无输出 |
| lint | `pnpm run lint` | 0 | `Found 0 warnings and 0 errors. Finished ... 342 files with 88 rules` |
| build | `pnpm run build` | 0 | `lib/client.js` 622.64 kB + map 1.25 MB；`lib/index.js` 1.56 MB；`lib/index.d.ts` 41.55 kB；CLI 入口生成；未手删 `lib/` |
| css-closure（源码+产物级） | `node scripts/css-closure.mjs` | 0 | `8 份样式`、`257 个类`（旧 scope 清理后 259→257：退役 `redline-gate-card` 与 `redline-density-compact` 两个类消失）、`223 个 used` 全部自足；色板声明 12 / 读取 3；工具类作用域化 `8 表 24 条`、未收缩 0；跨插件共享变量 0；`cursor:help` 0；标记类白名单 0；产物级检查已执行（`lib/client.js` 存在） |
| i18n-orphans | `node scripts/i18n-orphans.mjs` | 0 | `词典里 401 个键 · 语料 360 个文件 · 动态前缀 22 个`；`✅ 通过：401 个键全部有引用（或落在动态前缀族里）`；zh/en 行首键各 401 且集合相等 |
| whitespace | `git diff --check` | 0 | 无输出 |
| 四项目测试 | `./node_modules/.bin/vitest run --project client-logic --project client-ui --project edit --project channel` | 0 | `Test Files 137 passed (137)`；`Tests 3103 passed (3103)`（stderr 仅有既有 React `act(...)` 警告）；其中定向 5 个改动 spec 单独跑为 `5 files / 57 tests passed` |
| 产物级旧作用域计数 | `grep -o <token> lib/client.js | wc -l` | 0（各计数均 0，grep 本身无命中返回 1 不计） | `data-redline-confirm=0`、`data-redline-anchor-modal=0`、`redline-gate-card=0`、`redline-density-compact=0` |
| 产物级幸存作用域/令牌计数 | `grep -oF -e <token> lib/client.js | wc -l` | 0 | `redline-modal-card redline-merge-dialog=1`、`redline-supervisor-dock=53`、`--redline-dlg-card=3`、`--redline-dlg-line=3`、`--redline-dlg-edge=2`、`--redline-dlg-face=3`、`#f4f4f5=1`、`#1b1b1c=1`、`#232324=1` |
| 产物哈希 | `shasum -a 256 lib/client.js` | 0 | `5262e0935dde1f6d479f1c43dac2b70685979fcfaf3e8a427f984b73a91b55e2  lib/client.js`（622640 字节，2026-12-18 02:12 构建；后续 WP5 final gates 若重建需重新登记） |

## 8. 剩余问题与口径说明

- 无未修清的 P3 项；无新增功能或行为改动。
- 历史证据 `evidence/redline-panel-retirement/wp5-gates.md:59` 与 `wp3.md:145` 描述的是 P3 清理前的旧状态（当时 `base.css` 按 WP2 契约保留旧 3 作用域，`redline-gate-card` 等曾在产物中）；本轮 P3 清理已删除，后续 WP5 final gates 将以当前实测重记。未改动这些历史证据正文以免重写历史。
- `demo/demo.js`、`demo/redline-panel.standalone.html` 仍含 `trend.adaptive/dna/duration` 字样，但它们是 demo 自有的 EXPLAIN 讲解词典与交互原型（非 `src/client/i18n.ts` 运行时消费者），且按约束未修改 `demo/`。
- 未重启生产 `dsh web`；未做人工视觉/真机验收（不在权限内）。

## 10. 收尾更正（wp5-p3-cleanup2）

> 上文 §1「零运行时死键」的结论口径仅覆盖删除前 419 个**行首**键的逐键扫描，未覆盖 `i18n-orphans` 动态前缀整族放过的键与同一行多键的非行首键。后续 wp5-p3-cleanup2 按实际动态表达式可达性与真实消费者重新审计全部实际键（当时 ZH/EN 各 412 个，含 11 个非行首多键），补删 9 个无真实消费者的键：`guard.tier.label`、`guard.tier.missing`、`guard.tier.currentLabel`、`guard.tier.none.hint`、`guard.tier.side-eval.hint`、`guard.tier.supervised.hint`、`supervisor.block.title`，以及仅因普通 `'error'`/`'loading'` 状态字面量被门禁误判为已引用的 `error`、`loading`（ZH 9 + EN 9 = 18 条词典条目）。收尾后实际键 ZH 403 / EN 403（行首 392 + 非行首 11），`node scripts/i18n-orphans.mjs --verbose` exit 0（392 键 / 360 文件 / 22 前缀 / 零孤儿），403 键逐键证明、动态可达差集、全部门禁与产物哈希见 `evidence/redline-panel-retirement/wp5-p3-cleanup2.md`。本文其余历史数字（401 键、lib/client.js 哈希 `5262e0…` 等）为当轮状态，最终口径以 wp5-p3-cleanup2 为准。

