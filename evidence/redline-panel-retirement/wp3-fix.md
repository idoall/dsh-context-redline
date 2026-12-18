# WP3 修复证据（独立审查发现 1–5）

- 时间线：`tree=tree-1cdd3c73e1a5bee5`；任务：`wp3`。
- 工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`；HEAD `ad6632982c162bfcaab31dbb4b58a02f9a48a458` 未动。
- 边界：未 commit/push/tag、publish/install、改 profile；未改 `demo/`、根保留文件、`src/host/`、`scripts/`、`docs/`、i18n 词典；未进入 WP4 门禁/i18n/docs；未重建 `lib/`。
- 实现行为未改：`carrierModelsOf` 与 `eventText.ts` 的实际逻辑保持原样（后者仅临时变异取证后按原字节还原）；`redlineChannel.ts` 仅删死代码/更新悬空注释。

## 1. 审查项修复与可观察结果

| 审查项 | 修复位置 | 可观察结果 / 守卫 |
| --- | --- | --- |
| 1 [P2] 丢失 `events.spec.ts:22-72` 的 8 条 makeEventText 行为守卫 | `tests/client-ui/event-text-module.spec.ts:147-208`：从基线逐条迁入 2 个 describe / 8 个 test（eventLabel 6 条：compaction 缺省计数归 0、prune 固定标签、model 双向 `?` 插值、mode 按名解析与缺名回落原始键、skill 缺名 `?`、plain inject 的 form/name/detail 拼接；eventAt 2 条：同轮/跨轮/单点/半 from 回落、缺 turn/step 为 null 与非边界单点）；用真实 `makeEventText(makeTranslate('en'))` 与真实词典 | 不依赖已删组件/样式/DOM；8 条迁入用例全绿（该文件 12 tests）；变异 prune 标签→红（见 §3 E） |
| 2 [P2] 丢失唯一 `carrierModelsOf` 畸形目录校验 | `tests/client-logic/redline-channel.spec.ts:68-100`：恢复基线完整断言（有效模型+过滤非法 effort `{id:1}` + `null` 项 + 空 `provider` 整条丢弃 + 保留 `defaultEffort:'high'`），并补正反例：非数组 `undefined`/`null`/对象→`[]`；`efforts` 非数组、空 provider、空 model、缺 providerName/modelName 全丢弃；efforts 内 `null`/字符串/空 id/非字符串 name 全过滤且非字符串 defaultEffort 不搭车 | 先按当前实现确认行为再断言；实现零改动；2 条测试全绿；变异去掉空 provider 校验→2 条红（见 §3 E） |
| 3 [P3] donut 死规则 | `src/client/styles/tailwind.css:64-74`：删除 `--animate-redline-donut-in`（原 :69）与 `@keyframes redline-donut-in`（原 :72），保留 stacked/bar 动画 | 全仓（排除 `node_modules/.git/lib`）`rg 'redline-donut-in|animate-redline-donut'` 仅命中这两行（修复前），修复后全仓 0 命中；`css-closure` exit 0 |
| 4 [P3] 悬空/过时注释 | `src/client/services.ts:47-49` 删 `{@link SidebarTabsFace}`，改为“界面边界可选，调用方运行时复证并回落系统打开器”；`services.ts:87-88` 删 `(agentTree.ts)`，改为“本文件内部记录守卫，供 rpcCallOf/openPathVia/openResourceVia/openSessionVia 共用”；`src/client/redlineChannel.ts:937` 的 `{@link supervisorOf}` 改为 `{@link mergeAppliedFor}`；`src/client/styles/sharedModal.css:1` 改为“WP2 迁出的共享弹窗样式：worktreeMerge 的 portal 弹窗使用”；`tests/client-logic/worktree-merge.spec.ts:19` 删 `supervisorOf` 提法 | 对应符号/文件已不存在（`SidebarTabsFace`、`agentTree`、`supervisorOf`、旧面板）；仅注释改动，无代码/值变化；`rg` 上述悬空名 0 命中（exit 1） |
| 5 [P3] 死字段 `SupervisorSnapshot.sessionId` 与夸大注释 | `src/client/redlineChannel.ts:560-566`：最小方案——删除仅赋值后丢弃的 `SupervisorSnapshot` 接口与内部 `readSupervisorSnapshot` helper，`readSupervisor` 直接 `call({op:'guard.supervisor', sessionId})` 后 `supervisorSummaryOf(answer.value)`；返回类型仍为 `RedlineResult<SupervisorStatusSummary \| null>`；`tests/client-logic/supervisor-status.spec.ts:5-6` 头注释改为“客户端解析摘要；迟到防线在 Dock 的观察代次/会话校验（见 supervisor-dock.spec.tsx）” | `rg --pcre2 '\b(SupervisorSnapshot\|readSupervisorSnapshot\|supervisorOf)\b' src tests` 0 命中（exit 1）；`pnpm run typecheck` exit 0 证明零引用；幸存 `readSupervisor` 调用方（Dock/Action Card/测试 stub）类型与用法未变；Dock 迟到防线由 `tests/client-ui/supervisor-dock.spec.tsx:792-890,1182-1290` 覆盖且全绿 |

## 2. 探针命令、退出码与计数（最终状态）

```bash
# A
./node_modules/.bin/vitest run --project client-ui --project client-logic
# exit 0；Test Files 27 passed (27)；Tests 510 passed (510)（原 500，+10：8 条 event-text + 2 条 carrierModelsOf）
# 注：stderr 有既有 handoff-action-card.spec.tsx 的 React act(...) warning，测试全绿、exit 0

# B
./node_modules/.bin/vitest run --project client
# exit 0；Test Files 6 passed (6)；Tests 56 passed (56)

# C
pnpm run typecheck
# exit 0（tsc --noEmit 无输出）；证明删 SupervisorSnapshot/readSupervisorSnapshot 后零引用

# D
node scripts/css-closure.mjs
# exit 0；8 份样式 259 个类；色板声明 12 / 读取 3；工具类作用域化 8 表 24 条、未收缩 0；共享变量 0；cursor:help 0；组件用 223 个 redline- 类全部自足
# 口径校正：原记「28 条」为笔误；donut 死动画规则删除后当前实测口径为 24 条（wp5-p3-cleanup 复测 24 条）
# （本次输出未打印产物级检查行；lib/client.js 现为 00:58 旧构建，本轮按范围未重建）
```

## 3. E · 变异证据（故意破坏关键守卫 → 变红 → 原字节还原）

还原基线哈希：`src/client/redlineChannel.ts = 550b2014fa0f8239050d412b11bebcdedaba320fb75aa7c14a4d14abb3caa942`；`src/client/components/eventText.ts = 4136fd8b3fbda2c62a8f25ef3662c50f237dda68bcdd0c843cbfa809febcd889`。

| 变异 | 命令 | 结果 | 还原验证 |
| --- | --- | --- | --- |
| `carrierModelsOf` 去掉 `model.provider === ''` 校验（放行空 provider） | `./node_modules/.bin/vitest run --project client-logic tests/client-logic/redline-channel.spec.ts` | exit 1；Tests 2 failed / 14 passed (16)——恢复的基线用例与新增反例均变红 | 从备份还原；`shasum -a 256` 与变异前一致；目标 spec 重跑全绿 |
| `eventText.ts` 的 prune 标签改为 `t('ev.prune') + '!'` | `./node_modules/.bin/vitest run --project client-ui tests/client-ui/event-text-module.spec.ts` | exit 1；Tests 1 failed / 11 passed (12)——迁移的 `prune has a fixed label` 变红 | 从备份还原；`shasum -a 256` 与变异前一致 |

还原后定向重跑：`./node_modules/.bin/vitest run --project client-ui tests/client-ui/event-text-module.spec.ts --project client-logic tests/client-logic/redline-channel.spec.ts` → exit 0；Test Files 2 passed (2)，Tests 28 passed (28)。

## 4. 残留问题

- 本轮只修 5 项审查发现；WP4 范围（namespace-contract / i18n-orphans / check-docs / symbol-index 锚点 / lint 既有 7 错）保持原状，仍按 `wp3.md` §5 留给 WP4/后续。
- `lib/` 为旧构建（00:58），未在本轮 `pnpm run build`；探针 A–D 均针对当前源码且 exit 0。
- 无新增未解决问题。

## 5. 复审 P3 清理（仅文档/注释，2026-12-18）

- 1) [P3] `evidence/redline-panel-retirement/wp3.md:40,48,126,147`：保留 WP3 当时的事实并标注“WP3-fix 后”的现状——`SupervisorSnapshot` 与内部 helper `readSupervisorSnapshot` 已删除，`readSupervisor` 直接 `call({op:'guard.supervisor', sessionId})` 后调 `supervisorSummaryOf(answer.value)`（`src/client/redlineChannel.ts:560-564`，对应本文件审查项 5）；`redlineChannel.ts` 当前 1377 行。与现状及本文件不再矛盾。
- 2) [P3] `src/client/index.ts:37-42`：注释拆分为“弹窗壳样式：仅 worktreeMerge 的 portal 弹窗使用”（`sharedModal.css`）与“工作树合并区样式：由 SupervisorDock 挂载的 WorktreeMergeArea 使用”（`worktreeMerge.css`）；导入顺序与任何规则未变（`sharedModal.css` → `sharedButtons.css` → `worktreeMerge.css`）。
- 探针：`pnpm run typecheck` → exit 0（`tsc --noEmit` 无输出）。本轮仅改 2 个注释/文档文件及本证据文件；未重跑其他门禁，未 commit/push/install/build。
