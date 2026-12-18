# WP3 证据：删除旧面板入口、旧客户端文件与裁剪共享模块

- 时间线：`tree=tree-1cdd3c73e1a5bee5`；任务：`wp3`。
- 工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`；HEAD `ad6632982c162bfcaab31dbb4b58a02f9a48a458` 未动。
- 边界：未执行 commit/push/tag、publish/install、改 profile、重启 dsh web；未改 `demo/` 与根保留文件；未删 `lib/`（`pnpm run build` 覆盖产物）；未改 `scripts/`、`docs/`、i18n 词典、`src/host/config.ts` 与宿主兼容壳；未新建临时诊断 UI 入口。WP1/WP2 的行为与样式契约保持。
- 注：为使 `rg` 对 `src/client` 的旧文件名引用清零，仅更新了 WP2 新建文件里的 4 处历史出处注释（`supervisorControls.tsx`、`worktreeMerge.tsx`、`sharedButtons.css`、`worktreeMerge.css`），无任何声明/行为/值改动。

## 1. 需求判定表（WP3-01 ~ WP3-11）

| 编号 | 需求 | 期望结果 | 交付实现（文件:行/清单） | 守卫/核查 | 结果 |
| --- | --- | --- | --- | --- | --- |
| WP3-01 | 精简 `src/client/index.ts` | 只保留 locale 词典注册、`makeViewKit`、`makeSupervisorDock`（`conversation.input.dock` id `redline-supervisor`）与 `makeHandoffActionCard`（`actionCards` 防御式注册）及幸存样式表；旧入口/旧函数/旧样式 import 清零；头注释改为实际职责 | `src/client/index.ts:1-110`（WP3-fix 后；WP3 当时 109 行）；样式导入 8 张：tailwind/base/stats/sharedModal/sharedButtons/worktreeMerge/diagnostics/handoffActionCard；保留 `openFileVia`/`openSessionVia` 给 Dock | `tests/client/index.spec.ts`（7 测试：常量、双语词典、Dock 注册、9 个旧 slot 负向断言且 `slots.entries.length===1`、actionCards 缺省/存在）；`rg` 旧标识清零（§3 E1） | 通过 |
| WP3-02 | 删除旧面板组件 20 个 | 逐个不存在且无 import | 20/20 删除，完整清单见 §2.1 | `test -e` 全部 absent（E5）；`rg` import 清零（E2） | 通过 |
| WP3-03 | 删除旧面板控制器/工具 23 个 | 逐个不存在且无 import | 23/23 删除，清单见 §2.2 | E5/E2 | 通过 |
| WP3-04 | 删除面板专用 CSS 11 张 | 逐个不存在且无 import | 11/11 删除，清单见 §2.3 | E5/E2；`css-closure` 通过（8 份样式） | 通过 |
| WP3-05 | 裁剪 `base.css` | 删两条 `.redline-root` 宿主隐藏规则与旧面板专用规则；保留 `--redline-color-*`、`--redline-dlg-*`（含 WP2 追加的合并弹窗/Dock 作用域）、`.redline-card`/`.redline-card-title`/`.redline-card-title-text` 等共享规则 | `src/client/styles/base.css:1-141`：baseline 290 行 → 141 行；隐藏规则（baseline :271/:283，现文件已无）与 `.redline-root/.redline-cols/.redline-masonry/.redline-empty/.redline-error*/.redline-foot/.redline-gran*/.redline-tip/.redline-events` 等全部移除；保留 12 色板、dlg 令牌 5 作用域（浅/深色值不变）、compact 钩子、三卡片类 | `tests/client-ui/wp2-shared-styles.spec.ts`（7 测试全绿）；`tests/client-ui/diagnostics.spec.tsx` 样式/组件测试；E4 旧根 0 命中 | 通过 |
| WP3-06 | 裁剪 `stats.css` | 只保留存活 UI 真正需要的规则 | `src/client/styles/stats.css:1-207`：baseline 246 行 → 207 行；保留 `.redline-card-scale`（diagnostics 标题用）、`.redline-guard-chip*`/`alert*`/`block*`/`review*`/`actions`/`switch`/`select`/`note`/`eval`/`run`/`task`/`progress`/`report-link`/`title` 等幸存族、`.redline-supervisor-dock*`、`.redline-completion-*`、`.redline-confirm-btn*`（含 danger/disabled）；删除旧统计/总览/趋势/浏览器 19 类及 2 个死规则 `.redline-guard-card`/`.redline-guard-head` | `css-closure` ③自足（223 个 used 类全部有定义）；client-ui 全部测试；`rg` 死类 0 | 通过 |
| WP3-07 | 裁剪 `src/client/redlineChannel.ts` | 仅保留幸存模块（Action Card / Dock / WorktreeMerge / Diagnostics）实际调用的导出及对应类型；删旧面板/L0/草稿编辑专用客户端函数 | `src/client/redlineChannel.ts:1-1377`（WP3-fix 后；WP3 当时 1390 行，baseline 1991 行），导出行 85 → 43；删除/收回 42 个导出（§2.4）；保留导出 43 个（§2.5），逐个有幸存引用（§3 E-export audit） | `pnpm run typecheck` exit 0；client-logic/client-ui 500 全绿；`rg` 幸存模块 import 全部可解析（22 files / 0 missing） | 通过 |
| WP3-08 | 裁剪 `src/client/services.ts` | 保留 `ClientCtx`、`SessionStandardProps`、`openSessionVia`、`openFileVia` 及幸存依赖，清掉旧面板/侧栏/历史/时间线解析导出 | `src/client/services.ts:1-253`（baseline 1094 行），导出 49 → 14；删除 35 个导出（§2.4）；保留 `ClientCtx`/`SessionStandardProps`/`openSessionVia`/`openFileVia` + `openFileVia` 的依赖 `ConnectionFace`/`rpcCallOf`/`openPathVia`/`openResourceVia`/`sessionFileAddressOf` + `LocaleService`/`SlotRegistration`/`SlotsService`/`UseChatLike`/`SidebarResourceFace` | typecheck exit 0；`tests/client/services.spec.ts`（5 个 opener 函数全部断言保留，共 25 条）通过；`tests/client-ui/supervisor-stop.spec.tsx`/`card-schedule-ui`/`handoff-action-card` 通过 | 通过 |
| WP3-09 | 更新 `package.json` | 从 `dsh.client.inject` 移除 settings 与 sidebar-right，保留其余 4 项；files/icon 不改 | `package.json:77-82`：inject 剩 `dsh-api-remotes`、`dsh-client-connection`、`dsh-client-locale`、`dsh-client-ui-conversation`；`git diff package.json` 仅此 1 处 | `git diff package.json`；`rg` 两包名 0 命中（除已删的 inject 行） | 通过 |
| WP3-10 | 更新 `tsdown.config.ts` `REDLINE_UTILITY_ROOTS` | 替换为 5 个幸存根并确保产物级作用域检查通过 | `tsdown.config.ts:110` = `['.redline-handoff', '.redline-supervisor-dock', '.redline-merge-section', '.redline-modal-backdrop', '.redline-diag']`；5 个根在幸存源码/样式中真实存在（handoffActionCard/supervisorDock+stats.css/worktreeMerge+worktreeMerge.css/sharedModal+worktreeMerge/diagnostics） | `pnpm run build` exit 0 生成 `lib/client.js`；`node scripts/css-closure.mjs` exit 0（产物级：8 张表 28 条规则全部收缩、未收缩 0） | 通过 |
| WP3-11 | 不新建临时诊断 UI 入口 | index.ts 不注册诊断 slot；诊断模块/样式/测试保留 | 无诊断注册；`src/client/redlineDiagnostics.ts`、`components/diagnostics.tsx`、`styles/diagnostics.css` 保留且 `index.ts` 仍 import diagnostics.css；WP1 诊断测试更新后全绿 | `tests/client-logic/diagnostics.spec.ts`、`tests/client-ui/diagnostics.spec.tsx`（38→删 4 条 childCard 统计后仍通过）；`rg` index 无诊断 slot | 通过 |

## 2. 删除/裁剪清单与数量

### 2.1 删除旧面板组件（20/20，均先 `test -e` 确认存在）

`src/client/components/`：`contextView.tsx`、`childCard.tsx`、`browser.tsx`、`contextModal.tsx`、`contextJump.tsx`、`currentComposition.tsx`、`detailNote.tsx`、`errorBoundary.tsx`、`events.tsx`、`fetchOnMiss.tsx`、`images.tsx`、`nodes.tsx`、`redlineEdit.tsx`、`requestDetail.tsx`、`richText.tsx`、`stackedBar.tsx`、`statsContext.tsx`、`trendChart.tsx`、`upgradeGate.tsx`、`settingsCard.tsx`。

### 2.2 删除旧面板控制器/工具（23/23）

`src/client/`：`redlineDrafts.ts`、`childSessions.ts`、`command.ts`、`modalStore.ts`、`sidebar.ts`、`placement.ts`、`surfaceVisibility.ts`、`viewFocus.ts`、`ids.ts`、`revealScroll.ts`、`dockMeasure.ts`、`overscroll.ts`、`historyPage.ts`、`timelineSource.ts`、`assemble.ts`、`brief.ts`、`callSummary.ts`、`categories.ts`、`dna.ts`、`headline.ts`、`icon.tsx`、`settings.ts`、`settingsJump.ts`。

### 2.3 删除面板专用 CSS（11/11）

`src/client/styles/`：`jump.css`、`modal.css`、`browser.css`、`trendChart.css`、`requestDetail.css`、`events.css`、`stackedBar.css`、`detailSections.css`、`attachments.css`、`childCard.css`、`settings.css`。

### 2.4 裁剪导出统计

- `src/client/redlineChannel.ts`：baseline 1991 行 / 85 个导出行 → 1390 行 / 43 个导出行（WP3-fix 后 1377 行）；**移除 42 个导出（无新增）**：`AnchorInput`、`AnchorPlan`、`AnchorStarted`、`CarrierAnchorMode`、`CarrierListRow`、`CarrierWorktreeInput`、`ChildPlan`、`ChildPlanCounts`、`ChildPlanDecisionEntry`、`ChildStarted`、`DraftEdit`、`GuardPrepareInput`、`GuardPrepared`、`GuardProbeInput`、`MERGE_REASON_CODES`、`OriginAnswer`、`PREFLIGHT_LEVELS`、`REPO_BRANCH_LIMIT`、`RepoFacts`、`SUPERVISOR_BLOCK_CATEGORIES`、`SupervisorSnapshot`、`SupervisorStatusFields`、`dropDraft`、`excludeDraft`、`listDrafts`、`planAnchor`、`planChild`、`planCountsOf`、`planDecisionSnapshotOf`、`preflightCheckOf`、`prepareGuard`、`readCapacity`、`readCarriers`、`readOrigins`、`readRepo`、`readSupervisorSnapshot`、`readTurnState`、`repoFactsOf`、`saveDraft`、`startAnchor`、`startChild`、`supervisorOf`（WP3 当时：`preflightCheckOf`/`readSupervisorSnapshot` 等仍作为文件内部 helper 保留，`readSupervisor` 内部调用 `readSupervisorSnapshot`；**WP3-fix 后**已删除 `SupervisorSnapshot` 与内部 helper `readSupervisorSnapshot`，`readSupervisor` 直接 `call({op:'guard.supervisor', sessionId})` 后调 `supervisorSummaryOf(answer.value)`（见 [wp3-fix.md](wp3-fix.md) 审查项 5）；`preflightCheckOf` 仍为内部 helper）。
- `redlineChannel.ts` 保留的 43 个导出：`comparablePlanOfWire`、`RedlineRow`、`RedlineResult`、`readRow`、`SupervisorBlockCategory`、`SupervisorStatusSummary`、`supervisorSummaryOf`、`readSupervisor`、`resumeSupervisor`、`SupervisorSwitchInput`、`switchSupervisor`、`rollbackSupervisor`、`SupervisorBreatheResult`、`breatheSupervisor`、`MergeReasonCode`、`MergePreviewValue`、`MergePreviewSnapshot`、`MergeApplyValue`、`MergeAppliedSnapshot`、`mergePreviewOf`、`appliedMergeOf`、`previewMerge`、`applyMerge`、`mergePreviewFor`、`mergeAppliedFor`、`PreflightLevel`、`PreflightCheck`、`PreflightReport`、`PreflightRoute`、`GuardPreflightInput`、`preflightReportOf`、`preflight`、`HandoffSessionModel`、`CarrierModelOption`、`carrierModelsOf`、`carrierSessionModelOf`、`readCarrierModels`、`DiagnosticDecideRequest`、`readDiagnostics`、`decideDiagnostic`、`clearDiagnostics`、`CleanupResult`、`cleanupRun`。
- `src/client/services.ts`：baseline 1094 行 / 49 个导出 → 253 行 / 14 个导出；**移除 35 个导出（无新增）**：`ContentFetcher`、`ContextViewProps`、`ConversationNodeLike`、`HeaderFetcher`、`HistoryEntryLike`、`ImageLoader`、`ImageRefLike`、`InputTriggersFace`、`SessionPageFace`、`SessionScopeFace`、`SessionsFace`、`SidebarGuideEntryLike`、`SidebarTabDefinitionLike`、`SidebarTabsFace`、`SourcePickOutcome`、`TokenSpan`、`TriggerCandidate`、`TriggerPick`、`UiConversationFace`、`activityOf`、`asRecord`、`canOpenPathsOf`、`contextBreakdownOf`、`contextPressureOf`、`conversationNodesOf`、`headersOf`、`imageLoaderOf`、`numOf`、`objectsOf`、`projectionOf`、`timelineOf`、`timingOf`、`tokenUsageOf`、`unsupportedOf`、`workspaceOf`（`asRecord` 仍为文件内部 helper）。
- `services.ts` 保留的 14 个导出：`ClientCtx`、`ConnectionFace`、`LocaleService`、`SessionStandardProps`、`SidebarResourceFace`、`SlotRegistration`、`SlotsService`、`UseChatLike`、`openFileVia`、`openPathVia`、`openResourceVia`、`openSessionVia`、`rpcCallOf`、`sessionFileAddressOf`。
- 文件总变化：删除已跟踪文件 99 个（`src/client` 54 个、`tests` 45 个）；`src/client` 由 84 文件 → 30 文件（22 个 ts/tsx + 8 张 CSS）；`tests/client` 保留 9 个文件（6 个 spec + `setup.ts` + `helpers/{harness,kit}.ts`），非空。

### 2.5 样式/配置/包改动

- `base.css` 290→141 行；`stats.css` 246→207 行；`index.ts` 258→110 行（WP3-fix 后；WP3 当时 109 行）；`redlineChannel.ts` 1991→1377 行（WP3-fix 后；WP3 当时 1390 行，因 WP3-fix 删除 `SupervisorSnapshot`/`readSupervisorSnapshot`）；`services.ts` 1094→253 行（其余未变）。
- `package.json`：仅删除 inject 的两项（`git diff package.json` 见 §3）；`files`、`icon` 未动。
- `tsdown.config.ts`：仅 `REDLINE_UTILITY_ROOTS` 一行替换（见 §3 diff）；`src/client/styles/tailwind.css` 注释同步为幸存根（无规则变更）。

## 3. 探针命令、退出码与计数（最终文件状态）

```bash
pnpm run build
# exit 0；lib/client.js 682.46 kB + map 1.32 MB；lib/index.js 1.56 MB；lib/index.d.ts 41.55 kB；7 个发布入口均生成

pnpm run typecheck
# exit 0（tsc --noEmit 无输出）

./node_modules/.bin/vitest run --project client-ui --project client-logic
# exit 0；Test Files 27 passed (27)；Tests 500 passed (500)；Duration 4.80s

node scripts/css-closure.mjs
# exit 0；8 份样式、259 个类、组件用到 223 个 redline- 类，全部自足且不外泄；色板声明 12 / 读取 3；
# 工具类作用域化 8 张表 28 条规则、未收缩 0；共享变量 0；cursor:help 0；产物级检查已执行（lib/client.js 存在）
```

补充探针：
```bash
./node_modules/.bin/vitest run --project client
# exit 0；Test Files 6 passed (6)；Tests 56 passed (56)
```

### E · rg/全量核查（均在当前工作树执行）

| 检查 | 命令/方法 | 实测 |
| --- | --- | --- |
| E1 旧面板入口标识/旧 index 函数 | `rg -n 'conversation\.view|sidebar\.right\.pane\.tab|conversation\.chat\.assistant-actions|conversation\.input\.overlay|settings\.plugin\.item|plugins\.bundle\.config|watchHistoryFaces|watchPlacement|watchSidebarContextTab|makeContextView|makeContextModal|makeContextJumpButton|registerContextCommand|modalStoreOf|makeSettingsCard|makePluginConfigCard|createContextSettings' src/client` | 0 命中（exit 1） |
| E2 已删模块 import | `rg -n "from ['\"][^'\"]*(contextView|childCard|browser|contextModal|contextJump|currentComposition|detailNote|errorBoundary|events|fetchOnMiss|images|nodes|redlineEdit|requestDetail|richText|stackedBar|statsContext|trendChart|upgradeGate|settingsCard|redlineDrafts|childSessions|command|modalStore|sidebar|placement|surfaceVisibility|viewFocus|ids|revealScroll|dockMeasure|overscroll|historyPage|timelineSource|assemble|brief|callSummary|categories|dna|headline|icon|settings|settingsJump)['\"]" src/client` | 0 命中（exit 1） |
| E3 已删文件名提及 | `rg -n 'contextView|childCard|childSessions|redlineDrafts|contextModal|contextJump|timelineSource|historyPage|modalStore|placement\.ts|sidebar\.ts|settingsCard|settingsJump|upgradeGate|statsContext|trendChart|stackedBar|requestDetail|richText|detailNote|errorBoundary|fetchOnMiss|currentComposition' src/client` | 0 命中（exit 1） |
| E4 旧根 `redline-root`/`redline-jump` | `rg -n 'redline-root|redline-jump' src/client` | 0 命中（exit 1） |
| E5 54 个旧源文件不存在 | 逐个 `test -e src/client/<path>` | 54/54 absent（无输出） |
| E6 45 个旧测试文件不存在 | 逐个 `test -e <path>` | 45/45 absent（无输出） |
| E7 幸存模块导入自足 | Node 解析 `src/client/**/*.{ts,tsx}` 全部相对 `from` 与 CSS import 目标 | 22 个 ts/tsx、0 个缺失目标 |
| E8 导出引用审计 | 对 `redlineChannel.ts` 43 个与 `services.ts` 14 个导出逐个 `rg` 全仓幸存引用 | 每个导出有幸存调用方/类型消费方；仅内部 helper（`preflightCheckOf` 等）未导出 |

### Package/tsdown diff 实录

```diff
 package.json:
         "@deepseek-ai/dsh-api-remotes",
         "@deepseek-ai/dsh-client-connection",
         "@deepseek-ai/dsh-client-locale",
-        "@deepseek-ai/dsh-client-ui-settings",
-        "@deepseek-ai/dsh-client-ui-sidebar-right"
 (上一行 `dsh-client-ui-conversation,` 的尾逗号已同步修正)

 tsdown.config.ts:
-const REDLINE_UTILITY_ROOTS = ['.redline-root', '.redline-modal-backdrop', '.redline-jump']
+const REDLINE_UTILITY_ROOTS = ['.redline-handoff', '.redline-supervisor-dock', '.redline-merge-section', '.redline-modal-backdrop', '.redline-diag']
```

## 4. 测试删除/更新清单（WP4 复核/重写对照）

### 4.1 删除测试文件 45 个

- `tests/client/components/`（17）：`browser.spec.ts`、`contextJump.spec.ts`、`contextModal.spec.ts`、`contextView.spec.ts`、`currentComposition.spec.ts`、`detailNote.spec.ts`、`errorBoundary.spec.ts`、`events.spec.ts`、`images.spec.ts`、`nodes.spec.ts`、`requestDetail.spec.ts`、`richText.spec.ts`、`settingsCard.spec.ts`、`stackedBar.spec.ts`、`statsContext.spec.ts`、`trendChart.spec.ts`、`upgradeGate.spec.ts`。
- `tests/client/`（19）：`assemble.spec.ts`、`brief.spec.ts`、`callSummary.spec.ts`、`categories.spec.ts`、`command.spec.ts`、`dna.spec.ts`、`dockMeasure.spec.ts`、`headline.spec.ts`、`historyPage.spec.ts`、`icon.spec.ts`、`modalStore.spec.ts`、`overscroll.spec.ts`、`placement.spec.ts`、`revealScroll.spec.ts`、`settings.spec.ts`、`settingsJump.spec.ts`、`sidebar.spec.ts`、`timelineSource.spec.ts`、`viewFocus.spec.ts`。
- `tests/client-logic/`（3）：`child-rows.spec.ts`、`ids.spec.ts`、`step-stats.spec.ts`。
- `tests/client-ui/`（6）：`child-card.spec.ts`、`panel-cards.spec.ts`、`redline-edit.spec.ts`、`stats-missing.spec.ts`、`trend-duration.spec.ts`、`surface-visibility.spec.ts`。

### 4.2 更新测试文件 12 个（保留有效断言，仅退役已删源码相关用例）

| 文件 | 改动 | 原因 |
| --- | --- | --- |
| `tests/client-ui/diagnostics.spec.tsx` | 删除 `childCard` import 与 4 条 C16 承载会话卡统计用例（WP1 曾暂留至 WP3） | `childCard.tsx` 删除 |
| `tests/client-ui/guard-upgrade.spec.tsx` | 重写：删除全部旧 `ChildCard` 迁移弹窗用例与 `childCard.tsx`/`childCard.css` 文件读取；保留 7 条幸存督导用例（分类修复 3、零 Host import、Dock 真实调用链、换气按钮、换气资格） | `childCard.tsx` 删除；WP2 注明的旧 launch-card 用例清退 |
| `tests/client-ui/requirements-client-contract.spec.tsx` | 删除 N5.1–N5.4 旧迁移弹窗用例及 `ChildCard`/`RepoFacts`/`GuardPrepareInput` 夹具；保留 N5.5–N5.9 合并区/状态卡/Dock 用例 | `childCard.tsx` 删除 |
| `tests/client-ui/worktree-merge-ui.spec.tsx` | 删除 W11 工作树选项与 T4-C6 迁移弹窗 L0 用例、`ChildCard` 导入与对 `childCard.tsx` 源码读取；保留全部合并/清理/代次/OriginBranch 等用例 | `childCard.tsx` 删除 |
| `tests/client-ui/event-text-module.spec.ts` | 删除 `events.tsx` re-export 用例与文件读取；保留 viewkit 方向守卫与 sourceGuard 变体（合成路径字符串保留） | `events.tsx` 删除 |
| `tests/client-ui/confirm-button-styles.spec.ts` | 删除 `childCard.css` 上下文覆盖用例；共享按钮唯一所有者断言改为 `sharedButtons.css` | `childCard.css` 删除；对应 WP4-06 项已提前满足 |
| `tests/client/index.spec.ts` | 重写为 7 条幸存注册/负向守卫：locale 词典（en/zh）、Dock slot、9 个旧 slot 清零且仅 1 个 slot 注册、actionCards 缺省与存在注册/释放 | 旧入口/设置卡已删；对应 WP4-07 负向断言已建立 |
| `tests/client/services.spec.ts` | 裁剪为 5 个 opener（`openPathVia`/`openResourceVia`/`sessionFileAddressOf`/`openFileVia`/`openSessionVia`）测试；删除旧投影解析器用例 | `services.ts` 清理导出 |
| `tests/client-logic/redline-channel.spec.ts` | 重写：保留路由/normalize 失败值/readRow/carrier.models 与 F14/P3-2/preflight 不可读用例；删除 drafts/carrier.plan/start/锚点/L0 用例 | 旧面板/L0/草稿客户端函数已删 |
| `tests/client-logic/supervisor-status.spec.ts` | 删除 `readSupervisorSnapshot`/`supervisorOf` 迟到响应 describe 与 import；保留 readSupervisor/breathe/分类/摘要解析用例 | WP3 时 `supervisorOf` 删除；WP3-fix 后 `readSupervisorSnapshot` 也已删除（不再作为内部 helper，见 [wp3-fix.md](wp3-fix.md) 审查项 5） |
| `tests/client-logic/worktree-merge.spec.ts` | 删除 W10 guard.repo（`repoFactsOf`/`readRepo`）describe 与 import；保留 merge/supervisorSummary 解析与调用用例 | 旧面板 worktree picker 专用客户端函数已删 |
| `tests/client-logic/diagnostics.spec.ts` | 删除 `planDecisionSnapshotOf` 一条形状用例与 import；其余诊断守卫/门禁用例原样保留 | 旧确认框 plan 专用解析函数已删 |

删除 45 + 更新 12 = 57 个测试文件被 WP3 触碰；`tests/client` 保留 6 个 spec（format/i18n/index/primitives/services/viewkit）+ setup + 2 helpers，共 9 个文件，目录非空。

### 4.3 留给 WP4 的事（本轮按范围未改）

- `tests/channel/symbol-index.spec.ts` 仍以 `src/client/components/contextView.tsx` 为精确行号锚点，WP3 未改（WP4-06 要求改用 `supervisorDock.tsx` 等幸存文件锚点）；因此 `channel` 项目该文件会失败，不在探针 C 范围。
- `tests/client-ui/confirm-button-styles.spec.ts` 与 `tests/client/index.spec.ts` 的 WP4-06/07 项已在本轮因删除依赖而同步完成大部分，WP4 复核后可直接补/调整。

## 5. 残留问题 / 风险（如实记录）

- **WP4 范围门禁当前未全绿**（本轮按约束不改脚本/文档/i18n）：
  - `node scripts/namespace-contract.mjs` exit 1，3 项失败：① 仍期待 `index.ts` 注册 `conversation.view` 且 id 为 `redline`（WP4-02 改负向守卫）；② 缺少 `src/client/sidebar.ts`；③ 缺少 `src/client/command.ts`。
  - `node scripts/i18n-orphans.mjs` exit 1：失败 364 个孤儿键（WP4-08 清理）。
  - `node scripts/check-docs.mjs` exit 1：`docs/19-context-diagnostics-v1.md` 链接 `<../src/client/components/contextView.tsx>` 已不存在（WP4-09）。
  - `tests/channel/symbol-index.spec.ts` 仍引用已删 `contextView.tsx`（WP4-06）；`tests/channel` 项目本轮未作为验收探针。
- `pnpm run lint` exit 1，共 7 个既有错误，全部位于 WP1/WP2 已修改文件（`diagnostics.tsx` 4 条、`supervisorDock.tsx` 3 条），WP3 改动文件与测试无新增 lint 错误；按边界未改 WP1/WP2 行为代码，交 WP5/后续处理。
- `base.css` 按 WP2 契约保留旧三个弹窗作用域选择器（`[data-redline-confirm]`/`[data-redline-anchor-modal]`/`.redline-gate-card`）与幸存两个作用域共 5 个的令牌声明，以保证 `wp2-shared-styles.spec.ts` 的 5 作用域/深色断言继续绿；旧 DOM 已不存在，无视觉副作用。
- `stats.css` 删除 `.redline-guard-card`/`.redline-guard-head`（仅旧 contextView 使用）与旧统计/总览/17 个非幸存类；`stats.css` 保留的类均被幸存组件或动态前缀使用（css-closure 自检 223 个 used 类全部有定义）。
- `redlineChannel.ts` 保留 `mergePreviewOf`/`appliedMergeOf` 导出（它们是幸存 `previewMerge`/`applyMerge` 的内部严格解析器，并由幸存 `tests/client-logic/worktree-merge.spec.ts` 直接守卫）；**WP3-fix 后** `readSupervisorSnapshot` 已删除（不再保留为内部 helper），`readSupervisor` 直接 `call({op:'guard.supervisor', sessionId})` + `supervisorSummaryOf(answer.value)`，`supervisorSummaryOf` 按需求保留导出（见 [wp3-fix.md](wp3-fix.md) 审查项 5）。
- 宿主后端兼容壳（`redline-draft-ops`/`redline-carrier-ops`/`recovery`/投影等）、`node.read`、`src/host/config.ts` 偏好字段均未修改；对应宿主测试与 `channel` 探针不在 WP3 写域；WP5 需跑全量 `vitest run`/`pnpm verify` 验证。
- 本工作树仍为未提交状态；WP1/WP2 原有改动保留，WP3 仅新增/修改本文件列出的范围。

## 6. 只看这一列

| 只看这一列 |
| --- |
| WP3 完成：index 仅余词典 + viewkit + Dock（conversation.input.dock）+ actionCards；删除 54 个旧源文件与 45 个旧测试文件（工作树 99 个 D）；更新 12 个测试文件；无临时诊断入口。 |
| redlineChannel 1991→1377 行（WP3-fix 后；WP3 当时 1390 行；85→43 导出，删 42）；services 1094→253 行（49→14 导出，删 35）；base 290→141；stats 246→207；package inject 6→4；tsdown 根 3→5 个幸存根。 |
| 探针 A `pnpm run build` exit 0；B `pnpm run typecheck` exit 0；C `vitest --project client-ui --project client-logic` exit 0（27 files / 500 tests）；D `node scripts/css-closure.mjs` exit 0（8 样式/259 类/223 used/产物级 28 规则 0 未收缩）；补充 `--project client` 6 files / 56 tests exit 0。 |
| E rg 审计：旧入口标识/已删模块 import/已删文件名/旧根在 src/client 全部 0 命中；54 旧源文件与 45 旧测试文件均不存在；22 个幸存 ts/tsx 相对导入 0 缺失。 |
| 未解决（均属 WP4/后续）：namespace-contract exit 1（3 项：旧 slot 断言 + sidebar.ts/command.ts 缺失）；i18n-orphans exit 1（364 孤儿键）；check-docs exit 1（docs/19 链接 contextView）；symbol-index.spec.ts 仍锚 contextView；lint 7 个 WP1/WP2 既有错误。 |

## 7. 审查修复补充

独立审查发现 1–5 的修复、探针 A–E 与变异证据见 [wp3-fix.md](wp3-fix.md)。
