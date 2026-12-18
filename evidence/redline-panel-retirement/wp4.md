# WP4 证据：门禁脚本、i18n、测试与文档收口

- 时间线：`tree=tree-1cdd3c73e1a5bee5`；任务：`baseline, wp1, wp2, wp3, wp4`；本文件对应 `wp4`。
- 工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`；基线 HEAD `ad6632982c162bfcaab31dbb4b58a02f9a48a458` 未动（未 commit/push/tag）。
- 边界：未 commit/push/tag、publish/install、改 profile、重启 dsh web；未改 `demo/` 与根保留文件；未删除任何 `lib/` 产物（本轮 `pnpm run build` 覆盖重建：`lib/client.js` 626.66 kB、`lib/client.js.map` 1.26 MB、`lib/index.js` 1.56 MB、`lib/index.d.ts` 41.55 kB、`lib/cli/{doctor,guard-card-lint}.js`）；未新建诊断 UI 入口；宿主兼容壳与 `host/config.ts` 5 偏好字段未动。
- 说明：`src/client/components/supervisorDock.tsx`、`src/client/i18n.ts` 的 `git diff` 中既有 WP1–WP3 的改动，也有本轮 WP4 的最小改动；本轮只做了下述 lint 等价修复与 i18n 删除。

## 1. 需求 → 改动映射（WP4-01 ~ WP4-09）

| 编号 | 改动（最终文件:行） | 验证 |
| --- | --- | --- |
| WP4-01 | `scripts/check-release-ready.mjs:37-59` 新增 `walkClientTs` 递归枚举 `src/client` 全部 `.ts/.tsx`（不写死旧文件名），逐个检测 `redline-probe=1` / `redline-probe-out`；命中列出文件并 push problem（退出 1）；`src/client` 无可扫描源码也判 problem（fail-closed）；文件头对 `contextView.tsx` 的硬编码已删除。 | `node scripts/check-release-ready.mjs` exit 0；变异 2a/2b 命中嵌套 `components/eventText.ts` 退出 1 后还原。 |
| WP4-02 | `scripts/namespace-contract.mjs:272-301` 删除旧 `id:'redline'`、`sidebar.ts`（`SIDEBAR_CONTEXT_ID/KIND`）、`command.ts`（`COMMAND='redline'`）强存在检查；Face 4 负向守卫解析 `src/client/index.ts` 的 `ctx.slots.register` 块，断言全部 id 以 `redline` 开头、全部带 `name`，4 个退役 slot（`conversation.view` / `sidebar.right.pane.tab` / `conversation.chat.assistant-actions` / `conversation.input.overlay`）在 index.ts 代码与 `inject`/`register` 中零出现。 | `node scripts/namespace-contract.mjs` exit 0（25 项 0 失败）；变异 1 把 `ctx.slots.inject('conversation.view', ...)` 加回 index.ts → 退出 1 并点名，还原后 exit 0。 |
| WP4-03 | `scripts/namespace-contract.mjs` 删除原 `entryKeys = ['tab','ov.entry','ov.title']` 入口标签强断言整块；保留 `const NS`、`locale.register(NS...)`、`locale.bind(NS)`（:332-338）与 `locale/*.json` 展示名检查（:340-348）。 | `node scripts/namespace-contract.mjs` exit 0；diff 仅删旧块并加负向守卫。 |
| WP4-04 | `scripts/css-closure.mjs:36-40` `MARKER_CLASSES` 移除 `redline-col-stats` / `redline-cols-main` / `redline-down`，保留空 Map 与核心闭包（出不去/进不来/自足、工具类作用域收缩、产物级检查）不变。 | `node scripts/css-closure.mjs` 构建前后均 exit 0；输出「标记类白名单：0 个」。 |
| WP4-05 | 复核 WP3 删除 45 个旧面板测试后目录与引用：`tests/client` 保留 6 spec + setup + 2 helpers（9 文件）且全绿；完整 import 扫描旧面板模块真实 import 0；修复 `tests/edit/test-budget.spec.ts:236` 仍把已删 `client/timelineSource.spec.ts` 列为必须接 `scaledTimeout()` 的过时列表项（只删这一项，保留其余轮询预算守卫）。 | `pnpm test` exit 0（137 files / 3104 tests）；完整 `./node_modules/.bin/vitest run` exit 0（180 files / 3913 tests）；详见 §3。 |
| WP4-06 | `tests/channel/symbol-index.spec.ts` 以幸存文件替换已删 contextView 锚点：`MERGE_ACTION_BUS`（`entries` 62, Map 共享状态）、`SUPERVISOR_CONTROLS`（`SUPERVISOR_BLOCK_CATEGORY_SET` 23-30, Set 共享状态）、`SUPERVISOR_DOCK`（`makeSupervisorDock` 138-923、depth-1 `runDockWrite` 283-336、depth-2 `stillOwns` 302-305 / `fail` 306-308 及容器）；worktreeMerge 锚点保留。`tests/client-ui/confirm-button-styles.spec.ts` 删除 `childCard.css` 注释/对照表述，保留共享规则唯一所有者 `sharedButtons.css`、逐字声明 oracle 与「sharedButtons 在 stats 之后导入」守卫。 | 两 spec 在目标三件套与全量测试均绿（见 §4）；`rg 'contextView|childCard\.css'` 两 spec 0 命中。 |
| WP4-07 | `tests/client/index.spec.ts` 保留双语词典（en/zh）、Dock slot（`conversation.input.dock` id `redline-supervisor` order 20）、可选 actionCards 注册/释放测试；负向断言 9 个旧 slot/设置卡名（含 4 个退役 slot、`settings.plugin.item`、`plugins.bundle.config`）零注册、只注册 1 个 slot、所有注册 id 以 `redline` 开头；新增源码守卫确认 `src/client/index.ts` 不 import/挂载诊断卡（本轮无临时诊断入口）。 | `tests/client/index.spec.ts` 8 tests 通过；完整 vitest client 项目绿。 |
| WP4-08 | 运行 `node scripts/i18n-orphans.mjs --verbose`，清理 `src/client/i18n.ts` 的 `DICT_ZH` 与 `DICT_EN`：按脚本完整孤儿集 + 同行的零引用旧面板键共删除每词典 387 个键（两词典合计 774 条目），余下各 430 个键且键集合完全一致；`DICT_ZH/DICT_EN` 保留 diag 69 / supervisor 114 / handoff 115 / guard.tier 9 等幸存/动态前缀族文案。 | `i18n-orphans.mjs` exit 0；完整孤儿集与统计见 §2；旧键抽样 grep 0 命中。 |
| WP4-09 | 文档同步：`docs/26-action-card-first.md`（记录 2026-12-18 旧面板正式下线、最终架构、删掉/标记已落地过时待办，新增 §二十四）；`docs/19-context-diagnostics-v1.md`（新增 §3.1 宿主/客户端解耦契约、§7 UI 合同改述、移除 contextView 链接）；`docs/12-user-guide.md`（重写为当前 Action Card + SupervisorDock + 诊断模块现状，旧面板入口仅历史说明）；`docs/17-goal-supervisor-design.md`（面板/状态卡改 SupervisorDock，新增 SupervisorDock 唯一操作面说明）；`docs/27-rule-enforcement-table.md`（新增 #13–#17：探针清零、命名空间/slot 防回流、CSS/i18n/文档门禁、诊断接缝、双语 README 文档规则；并清理旧对话框表述）；`README.md` / `README.zh.md`（双语重写为同一 11 个 `##` 章节，删除旧入口指引与旧面板截图，说明 SupervisorDock、ActionCard、诊断模块无临时入口与宿主兼容壳；零相对链接，保留版本标记与版本 SSOT 声明）。 | `node scripts/check-docs.mjs` exit 0；`node scripts/check-release-ready.mjs` exit 0（含 README 零相对链接与版本 SSOT）；两 README `grep -c '^## '` 均 11。 |

### 额外最小修复（为让 lint/verify 通过）

- `src/client/components/diagnostics.tsx:159,162,172,175`：`prev => {` → `(prev) => {`（arrow-parens），`delete next[key]` → `Reflect.deleteProperty(next, key)`（no-dynamic-delete）；语义等价（有 `key in prev` 守卫，删除自有属性）。
- `src/client/components/supervisorDock.tsx:345,480`：`answer.code === undefined ? {} : { code: answer.code }` → `code: answer.code`（`RedlineResult` 失败分支的 `code` 必为 string，原条件恒 false，等价）；`:920` 外层调用末尾补 trailing comma `...)))),`（style 等价）。
- 以上修复后 `pnpm run typecheck` 与 `pnpm run lint` 均 exit 0，全量测试通过。

## 2. i18n 完整孤儿集与删除统计（WP4-08）

基线第一次 `node scripts/i18n-orphans.mjs --verbose`（改 namespace-contract 之前）：词典 785 键（zh/en 各 785，行首正则计 785），报告 **364** 个孤儿（当时 `ov.entry`/`ov.title` 被 namespace-contract 的 `entryKeys` 字符串误算作引用）。

移除 namespace-contract 旧 `entryKeys` 块后重跑 `--verbose`：语料 360 文件、动态前缀 22 个，报告 **366** 个孤儿（新增 `ov.entry`、`ov.title`）。逐行分类如下（完整列出，不分页不抽样）：

```text
anchor (74): anchor.entryButton, anchor.title, anchor.intro, anchor.taskLabel, anchor.taskHint, anchor.taskPlaceholder, anchor.goalLabel, anchor.goalHint, anchor.following, anchor.followReset, anchor.acceptanceLabel, anchor.acceptanceHint, anchor.acceptancePlaceholder, anchor.costLabel, anchor.costHint, anchor.costPlaceholder, anchor.disciplineLabel, anchor.disciplineHint, anchor.disciplinePlaceholder, anchor.snapshot, anchor.preparing, anchor.scope, anchor.cancel, anchor.confirm, anchor.supervisorTasksLabel, anchor.supervisorTasksHint, anchor.supervisorTasksPlaceholder, anchor.supervisorEvaluatorLabel, anchor.supervisorEvaluatorHint, anchor.supervisorEvaluatorSame, anchor.supervisorRepoGit, anchor.supervisorRepoGitlab, anchor.supervisorRepoGithub, anchor.supervisorWorktreeMainWarn, anchor.supervisorExecutorFallbackLabel, anchor.supervisorExecutorFallbackHint, anchor.supervisorEvaluatorFallbackLabel, anchor.supervisorEvaluatorFallbackHint, anchor.supervisorNoFallback, anchor.supervisorEvalBridgeWarn, anchor.supervisorVisual, anchor.supervisorVisualHint, anchor.supervisorVisualModelLabel, anchor.supervisorVisualModelHint, anchor.supervisorVisualFollow, anchor.supervisorVisualFallbackLabel, anchor.supervisorVisualFallbackHint, anchor.supervisorEnforce, anchor.supervisorEnforceHint, anchor.runtimeLabel, anchor.runDirLabel, anchor.runDirHint, anchor.presetLabel, anchor.presetKeptHint, anchor.execModelLabel, anchor.execModelHint, anchor.dangerFullAccess, anchor.dangerFullAccessHint, anchor.supervisorProbes, anchor.supervisorProbesShort, anchor.supervisorProbesPlaceholder, anchor.supervisorProbesHint, anchor.supervisorTasksEmpty, anchor.supervisorTaskBadId, anchor.supervisorTaskNoTitle, anchor.supervisorTaskDupId, anchor.supervisorTaskBadScope, anchor.supervisorTaskBadDep, anchor.supervisorProbeBadFormat, anchor.supervisorProbeUnknownTask, anchor.stepCard, anchor.stepPrepare, anchor.stepFiles, anchor.stepEntering
child (63): child.title, child.bmeta, child.src.own.carrier, child.src.own.official, child.src.own.bare, child.src.other, child.src.unknown, child.src.tip, child.spawn.head, child.spawn.hint, child.spawn.button, child.spawn.note, child.list.head, child.list.hint, child.empty, child.mode.one-shot, child.mode.continuable, child.mode.unknown, child.state.running, child.state.idle, child.state.gone, child.state.unloaded, child.state.unknown, child.hint.running, child.hint.idle, child.hint.carrierIdle, child.hint.gone, child.hint.unloaded, child.hint.unknown, child.confirm.metrics, child.confirm.title, child.confirm.intro, child.confirm.preparing, child.confirm.taskLabel, child.confirm.taskHint, child.confirm.taskPlaceholder, child.confirm.anchorLabel, child.confirm.anchorHint, child.confirm.anchorModeMessage, child.confirm.anchorModeRuntime, child.confirm.anchorModeRuntimeHint, child.confirm.anchorModeRuntimeDisabled, child.confirm.anchorPlaceholder, child.confirm.modelLabel, child.confirm.effortDefault, child.confirm.finalLabel, child.confirm.finalHint, child.confirm.finalEdited, child.confirm.finalDefaultChanged, child.confirm.finalReset, child.confirm.ok, child.confirm.cancel, child.counts.line, child.counts.noSavings, child.counts.defaultOnly, child.counts.stale, child.counts.legacy, child.excluded.title, child.excluded.none, child.excluded.deleted, child.excluded.trimmed, child.excluded.more, child.confirm.guardTierLabel
guard (45): guard.field.goal, guard.field.acceptance, guard.field.discipline, guard.rule.goal, guard.rule.acceptance, guard.rule.discipline, guard.child.tasksLabel, guard.child.tasksHint, guard.child.switchAnchor, guard.child.runLabel, guard.child.runHint, guard.child.runPlaceholder, guard.child.prepare, guard.child.preparing, guard.child.prepareFailed, guard.child.runReady, guard.child.runMissing, guard.child.tierHint, guard.preflight.title, guard.preflight.running, guard.preflight.elapsed, guard.preflight.level.green, guard.preflight.level.yellow, guard.preflight.level.red, guard.preflight.level.gray, guard.preflight.fix, guard.preflight.fixLabel, guard.preflight.fixManual, guard.preflight.blocked.yellow, guard.preflight.blocked.red, guard.preflight.proceed, guard.preflight.override, guard.preflight.overrideLabel, guard.preflight.retry, guard.exam.title, guard.exam.redsTitle, guard.exam.missing, guard.exam.lockedTitle, guard.child.prepareExamFailed, guard.probe.templates, guard.probe.needTask, guard.probe.tsc, guard.probe.oxlint, guard.probe.vitest, guard.probe.node
redline (31): redline.edit, redline.drop, redline.exclude, redline.exclude.tip, redline.unexclude, redline.unexclude.tip, redline.excluded, redline.excluded.tip, redline.local, redline.local.tip, redline.advanced, redline.advanced.tip, redline.reason.assistant, redline.reason.system, redline.reason.shadowed, redline.reason.compacted, redline.reason.other, redline.field.body, redline.field.thinking, redline.field.result, redline.field.isError, redline.field.advanced, redline.dest.local, redline.multiParagraph, redline.save, redline.save.tip, redline.cancel, redline.blocked.turnOpen, redline.blocked.notLive, redline.advancedToggle, redline.advancedToggle.tip
browser (27): browser.title, browser.live, browser.liveNow, browser.items, browser.missingLive, browser.approx, browser.base.step, browser.base.turn, browser.base.tip, browser.turnPick, browser.stepPick, browser.dna, browser.dnaTip, browser.noHeader, browser.noEpoch, browser.headerMetaOnly, browser.noSystem, browser.noContent, browser.search.user, browser.search.inject, browser.search.skill, browser.search.assistant, browser.search.tool, browser.rowNoMatch, browser.loading, browser.notInLog, browser.loadFailed
tool (13): tool.desc, tool.params, tool.paramsEmpty, tool.plugin, tool.unknown, tool.unknownTitle, tool.jsonToggle, tool.jsonHide, tool.search, tool.sort.size, tool.sortTip, tool.hitsTip, tool.noMatch
attach (12): attach.images, attach.other, attach.image, attach.open, attach.preview, attach.close, attach.loading, attach.loadFailed, attach.raw, attach.sent, attach.token, attach.tokensTip
stats (11): stats.title, stats.viewHint, stats.viewLive, stats.bmeta, stats.missing, stats.visibleItems, stats.shadowedNote, stats.userMsgs, stats.injectItems, stats.cacheHit, stats.cost
detail (9): detail.step, detail.turn, detail.lastStep, detail.estTotal, detail.actual, detail.output, detail.cache, detail.loading, detail.loadFailed
brief (9): brief.turn, brief.input, brief.reply, brief.more, brief.noInputs, brief.locate, brief.turnTip, brief.inputTip, brief.replyTip
settings (8): settings.title, settings.placement, settings.gran, settings.mode, settings.toolSort, settings.fileSort, settings.expand, settings.readOnly
tip (7): tip.step, tip.turn, tip.turn1, tip.total, tip.cat, tip.delta, tip.duration
node (7): node.toolResult, node.calls, node.empty, node.nonText, node.snapshot, node.skillTag, node.failed
rich (7): rich.raw, rich.md, rich.toMd, rich.toRaw, rich.copy, rich.md.copy, rich.md.footnotes
overview (6): overview.title, overview.estimate, overview.free, overview.used, overview.ofUsed, overview.compactReserve
gate (6): gate.title, gate.body, gate.current, gate.minimum, gate.orNewer, gate.ok
trend (5): trend.title, trend.adaptiveHint, trend.dnaTip, trend.durationHint, trend.empty
cmd (4): cmd.label, cmd.section, cmd.desc, cmd.close
worktree (4): worktree.baseLabel, worktree.baseHint, worktree.currentBranch, worktree.currentBranchNamed
gran (3): gran.step, gran.total, gran.modeHint
block (3): block.thinking, block.answer, block.content
events (2): events.title, events.empty
files (2): files.title, files.sort.count
ov (2): ov.entry, ov.title
sidebar (1): sidebar.guideDescription
placement (1): placement.tab
jump (1): jump.title
kind (1): kind.inject
footer (1): footer
call (1): call.ok
```

**额外清理（脚本行首键正则未计入的同一行多键条目）**：`i18n-orphans.mjs` 的 key 正则 `^ {2}'([^']+)':` 只匹配行首键；实际词典中有 36 行含多个键（共 32 个非行首键）。逐键核对语料引用后，以下 **21** 个旧面板文案同样零引用，一并删除（另 11 个仍被引用的 `cat.*`、`ev.mode.plan.off`、`form.*` 保留）：

```text
gran.turn, settings.desc, placement.sidebar, placement.all, settings.collapse, gran.delta, kind.compaction, kind.prune, kind.model, kind.mode, files.sort.latest, files.sort.path, tool.sort.count, tool.sort.name, rich.copied, rich.md.copied, block.result, block.summary, block.lines, call.fail, call.exit
```

**删除统计与校验**：
- 每词典删除：`366 + 21 = 387` 个键；两词典合计删除 **774** 个键值条目；`i18n.ts` 行数 1626 → 895（有 36 行多键合并在同一行，故删除行数少于条目数）。
- 清理后词典实际键数：`DICT_ZH` **430**、`DICT_EN` **430**；`zh-only=[]`、`en-only=[]`，中英文键集合完全一致。
- 脚本复跑：`node scripts/i18n-orphans.mjs` → exit 0；`词典里 419 个键`（行首正则计数；实际含多键行的非行首仍被引用键共 430）、`语料 360 个文件`、`动态前缀 22 个`、`✅ 通过：419 个键全部有引用（或落在动态前缀族里）`。
- 保留项校验：`DICT_ZH` 中 `diag.*` 69 条、`supervisor.*` 114 条、`handoff.*` 115 条、`guard.tier.*` 9 条仍在；旧孤儿键抽样（`anchor.entryButton`、`child.title`、`guard.field.goal`、`redline.edit`、`browser.title`、`overview.title`、`stats.title`、`trend.title`、`cmd.label`、`sidebar.guideDescription`、`ov.entry`、`ov.title`、`gran.turn`、`call.exit`）在词典中 0 命中。`tab` / `trend.*` 等仍被 `host/config.ts`、`demo/` 语料引用的键按脚本判据保留，未误删。

## 3. 旧测试核对（WP4-05）

- WP3 `wp3.md` §4.1 的 45 个旧面板测试文件（`tests/client/components/` 17 + `tests/client/` 19 + `tests/client-logic/` 3 + `tests/client-ui/` 6）逐个 `os.path.exists` 检查：**still present = []**（45/45 已删除/不存在）。
- `tests/client/` 现保留 9 个文件（非空）：`format.spec.ts`、`i18n.spec.ts`、`index.spec.ts`、`primitives.spec.ts`、`services.spec.ts`、`viewkit.spec.ts`（6 spec）+ `setup.ts` + `helpers/harness.ts` + `helpers/kit.ts`；全量 vitest 中 client 项目全绿。
- 完整 import 扫描（`tests/` 与 `src/` 的静态 `import/export ... from` 与动态 `import('...')`，匹配旧面板 40+ 模块 basename）：真实旧面板模块 import **0**。仅剩两类非旧模块命中需如实说明：① `tests/client-ui/event-text-module.spec.ts` 内 27 处 `./components/events` 等字样位于 sourceGuard 合成字符串 fixture（负向测试数据，非实际模块 import；WP3/fix 已保留为守卫）；② `tests/host/*.spec.ts` 的 `./helpers/events` 指向存在的测试辅助 `tests/host/helpers/events.ts`（不是被删的旧面板 `events.tsx`）。
- 额外发现并修复：`tests/edit/test-budget.spec.ts:236` 的「每个轮询助手接上 scaledTimeout」正例列表仍要求已删除的 `client/timelineSource.spec.ts`；删除该单项（保留 `channel/goal-supervisor-channel.spec.ts` 与 `client/helpers/kit.ts` 两项及全部轮询字面量守卫），对应 WP4 测试收口与 `pnpm test` edit 项目转绿。
- 结论：无残留旧面板测试文件或实际 import；未误删幸存测试；`tests/client/` 非空且 client/全量测试均绿。

## 4. 探针命令、退出码与计数（最终文件状态）

| 探针 | 命令 | exit | 关键输出/计数 |
| --- | --- | --- | --- |
| A | `pnpm run typecheck` | 0 | `tsc --noEmit` 无输出 |
| B | `pnpm run lint` | 0 | `Found 0 warnings and 0 errors. Finished ... 342 files with 88 rules` |
| C | `pnpm run build` | 0 | `lib/client.js` 626.66 kB + map 1.26 MB；`lib/index.js` 1.56 MB；`lib/index.d.ts` 41.55 kB；CLI 入口生成；未删 `lib/` |
| D | `node scripts/check-docs.mjs` | 0 | `✅ 文档一致性检查通过（17 份当前文档、本地链接、双语章节、历史档案清零）` |
| E | `pnpm run namespace-contract` | 0 | `共 25 项，失败 0 项`；`✅ 命名空间契约检查通过（身份 / 路由 / 投影 / 插槽 / 文案 / 消息来源 / 数据目录 / 旧值 / 纯度 / 依赖 / 版本）` |
| F(源码) | `node scripts/css-closure.mjs`（build 前） | 0 | 8 份样式 / 259 类 / 223 个 used 全部自足；标记类白名单 0 个；工具类作用域化 8 表 24 条未收缩 0（口径校正：原记「28 条」为笔误；donut 死动画规则删除后当前实测为 24 条，与下行产物级一致） |
| F(产物) | `node scripts/css-closure.mjs`（build 后，`lib/client.js` 存在） | 0 | 8 份样式 / 259 类；色板声明 12 / 读取 3 全部有声明；工具类作用域化 8 表 24 条未收缩 0；跨插件共享变量 0；cursor:help 0；标记类白名单 0 个；产物级检查已执行 |
| G | `node scripts/i18n-orphans.mjs` | 0 | `词典里 419 个键 · 语料 360 个文件 · 动态前缀 22 个`；`✅ 通过`（实际中英各 430 键含多键行非行首引用键；完整孤儿集见 §2） |
| H | `node scripts/check-release-ready.mjs` | 0 | `✅ 发布就绪检查通过（临时探针已清零、发布前提齐备）`（含 README 零相对链接、版本 SSOT） |
| I1 | `./node_modules/.bin/vitest run tests/channel/symbol-index.spec.ts tests/client-ui/confirm-button-styles.spec.ts tests/client/index.spec.ts` | 0 | `Test Files 3 passed (3)；Tests 40 passed (40)` |
| I2 | `pnpm test` | 0 | `Test Files 137 passed (137)；Tests 3104 passed (3104)`（edit / channel / client-logic / client-ui；stderr 仅有既有 React act() 警告） |
| I3 | `./node_modules/.bin/vitest run` | 0 | `Test Files 180 passed (180)；Tests 3913 passed (3913)`（含 host / spike / client 项目） |

## 5. 负向变异证据（J，改后按原字节还原）

| 变异 | 命令 | 变异结果 | 还原验证 |
| --- | --- | --- | --- |
| 把旧面板入口注册加回 `src/client/index.ts`：`ctx.slots.inject('conversation.view', () => undefined)`（在 `const t = ctx.locale.bind(NS)` 后） | `node scripts/namespace-contract.mjs` | exit **1**；`❌ ... 旧面板入口被重新注册（必须保持下线）：conversation.view`；`共 25 项，失败 1 项` | 从备份原字节还原；`shasum -a 256 src/client/index.ts` = `6a3a2e297cdd8d5d937c36d070b46ab6bb13d75e28fa193bdfd31c632b62ae6a`（前后一致）；重跑 namespace-contract exit 0 |
| 在嵌套 `src/client/components/eventText.ts` 注入 `const __probe = '?redline-probe=1'` | `node scripts/check-release-ready.mjs` | exit **1**；`src/client 仍有临时探针（?redline-probe=1 / redline-probe-out），命中文件：src/client/components/eventText.ts` | 从备份还原；eventText.ts 哈希 `4136fd8b3fbda2c62a8f25ef3662c50f237dda68bcdd0c843cbfa809febcd889`（前后一致）；重跑 check-release-ready exit 0 |
| 在嵌套 `src/client/components/eventText.ts` 注入 `const __probe = 'redline-probe-out'` | `node scripts/check-release-ready.mjs` | exit **1**；同一探针问题并点名 `src/client/components/eventText.ts` | 同上，eventText.ts 原字节还原；重跑 exit 0 |

首次运行变异脚本时因 `set -e` 在预期失败的 node 命令处中止、未执行还原语句；立即用同一备份 `cp` 还原并核对 `shasum -a 256` 一致，随后按无 `set -e` 流程重跑上表三项，最终工作树无变异残留（以上哈希均为最终状态实测）。

## 6. 残留问题 / 风险 / 留给 WP5

- 本 WP4 范围内无未解决阻塞；上述 A–J 均为最终状态实测 exit 0（除变异期间预期 exit 1，已还原并复绿）。
- 生产 `dsh web` 未重启，人工视觉/真机验收未发生（不在本任务权限内，如实保留）。
- `pnpm run build` 已更新 `lib/` 产物（覆盖重建而非删除）；按约束未执行任何删除 `lib/` 的操作。
- WP5 仍需按其判定表执行完整收口门禁（如 `pnpm verify`、`check-workflows.mjs`、`check-package.mjs`、`demo/check-static.mjs`、`demo/check-runtime.mjs`、`release-check.mjs`、`pnpm pack --dry-run`、`scripts/verify-carryin.sh` 等）；本文件仅证明 WP4 范围内探针与变异。
- 文档更新仅限要求的 7 份当前文档 + 双语 README；未改 `demo/` 与 `docs/archive/`。`docs/19` §8 的历史「当前 plan 尚未接诊断决定」表述未在本轮改动范围核验，若 WP5 文档审查需要可另行确认其与代码现状。
- `tests/channel/symbol-index.spec.ts` 的幸存锚点行号（如 supervisorDock 138-923）与既有 worktreeMerge 行号断言一样属于源码定位断言，后续改动这些幸存文件时需同步更新。
