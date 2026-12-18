# WP4-FIX 证据：文档收尾修复（审查 P3×2 + Notes×2 + 残留扫描）

- 时间线：`tree=tree-1cdd3c73e1a5bee5`；任务：`wp4`（WP4 文档收尾修复，子会话 wp4-fix）。
- 工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`；基线 HEAD `ad6632982c162bfcaab31dbb4b58a02f9a48a458` 未动（未 commit/push/tag）。
- 边界：只改文档（docs/12、19、26、27 与本草稿）；未改代码 / 测试 / 脚本 / i18n / README。

## 1. 审查项 → 修复映射（行号均为修复后实测）

| 审查项 | 修复结果（最终文件:行） | 事实核验 |
| --- | --- | --- |
| 1) [P3] docs/19 §8「尚未接诊断决定」过时 | `docs/19-context-diagnostics-v1.md:185` 改为「当前 plan 已接线诊断决定（见 §6.4）」并给出真实锚点：`redline-carrier-ops.ts` 的 `readDiagnosticDecisions` L150–166、`appliedDecisionsOf` L179–206、`prepareCarrierPlan` L548–564、`planCarrier` L750–791、`startCarrier` L859–869；`redline-channel.ts` 现 182 行、诊断 op 注册在 L118–123。`docs/19:59` 的 carrier 落点补上 `redline-carrier-ops.ts`；`docs/19:184` manifest 行改为「已由 carrier.plan / carrier.start 接线，当前无诊断 UI 入口」；`docs/19:183` 的过时「正式 carrier 创建」锚点 `L184-L277` 校正为 `redline-session-control.ts#L828-L836`（`agents.create` 结构无 `seed`，全文 grep `seed` 0 命中）。 | 代码逐行读取：`planCarrier` :750-791 调用 `prepareCarrierPlan`，后者 :549 读决定、:551 折算、:554-564 传入 `buildManifest` 的 trimmed/kept；`planCarrier` :787 把 `diagnosticRevision` 编入 token；`startCarrier` :859-869 拒绝版本不符的旧确认；`redline-channel.ts` `wc -l`=182，`OPS` :88-116、诊断 op 注册 :118-123。 |
| 2) [P3] docs/27 已闭合的洞 13 仍描述两个已删对话框与 L5–L6 | `docs/27-rule-enforcement-table.md:72-83` 重写「已闭合的洞 13」：当前幸存路径为 Action Card 点击「发车 / 预检并创建」与定时调度（`scheduleExamRefusalOf` 写记录前拒绝、`frozen.exam` 到点读出），红灯禁用「发车 / 定时」；明确旧面板两个对话框及其红灯逻辑已于 2026-12-18 删除。测试引用改为 `tests/channel/guard-preflight.spec.ts` 的 L1–L4（含 L4b–L4d）、`tests/channel/redline-action-card-host.spec.ts` 的 P1-1 / P2-1、`tests/channel/card-schedule-host.spec.ts` 的 R4、`tests/client-ui/handoff-action-card.spec.tsx` 的「体检 8 项上卡」；已删除 `tests/client-ui/guard-upgrade.spec.tsx` 的 L5–L6 断言引用。 | `tests/client-ui/guard-upgrade.spec.tsx` 已重写为 183 行（口径校正：原记「34 行」是 diff hunk 行数，文件实际为 183 行；保留 supervisorControls / supervisorDock 守卫，无 L5–L6、无 exam）；`guard-preflight.spec.ts:2289-2395` 有 L1/L2/L3/L4/L4b/L4c/L4d，:2300-2378 实际 grep 命中；`redline-action-card-host.spec.ts:470,490,509,630` 有 P1-1/P2-1；`card-schedule-host.spec.ts:876-964` 有 R4；`handoff-action-card.spec.tsx:1054+` 有「体检 8 项上卡」。`src/host/redline-guard-ops.ts:469` 错误文案逐字匹配。 |
| 3) [Notes] docs/12 缺全角右括号 | `docs/12-user-guide.md:13` 改为「（见 [docs/29](<29-card-schedule.md>)）。」；:106 的诊断确认框改述为「行内确认框（非模态，不是旧面板弹窗），展示精确来源身份与可展开的完整正文，确认后经 `diagnostic.decide` 保存」。 | 实读 :13/:106 修正后行；`diagnostics.tsx:259-313` `redline-diag-trim-confirm` / `aria-modal:false` / `diagnostics.decide('trim', { findingId, key })`。 |
| 4) [Notes] docs/19 §4.1/§6.4 仍以旧「确认框」描述 V1 交互 | `docs/19-context-diagnostics-v1.md:73` 说明诊断卡使用行内确认框（嵌在 finding 下方、`role="dialog"` 且 `aria-modal="false"`，`diagnostics.tsx:259-313`），按 `confirm.findingId === finding.id && confirm.key === key` 隔离；`:82` §4.1 第三层改为「最终确认的精确正文是唯一投递权威（`carrier.start` 仍接受可选 `finalText`，见 `redline-carrier-ops.ts:877-909`）；旧面板最终全文确认框 2026-12-18 下线，当前无 L0 迁移界面入口」；`:163-165` §6.4 实施补充改为 `carrier.plan` 以 `decisionSnapshot` 返回（`redline-carrier-ops.ts:593-629`），旧确认框已下线、当前无界面呈现但宿主字段保留；`:175` §7 同步为行内确认框 + `diagnostic.decide`；`:34` 「最终全文仍可自由编辑」改为 `carrier.start` 可选 `finalText` 覆盖且旧编辑入口已下线。 | `diagnostics.tsx:83,141-144,259-313`；`diagnostics.tsx:146-178` `onLocate` 缺省时 :152-166 直接按身份 `loadInto` 读全文（默认 `readRow` :107-113）；`redline-carrier-ops.ts:595-629` `decisionSnapshot` 投影并冻结进 `executionInput`，:877 `finalText` 读取；`:73`、`:175` 已与代码一致。 |
| 5) [扫描] 旧界面指引残留 | `docs/26-action-card-first.md:8` 原句称「迁移、锚定、目标守卫开关、确认框」保留并由 Action Card/SupervisorDock 承载，改为按 §二十四 落点：建会话与预检/发车由 Action Card、督导能力由 SupervisorDock；旧弹窗确认框与设置卡已删除，L0 迁移/锚定只保留宿主兼容壳（无界面入口）。`docs/12`、`docs/17`、`docs/19`、`docs/26` 其余旧 tab / 右侧栏 / `/redline` / 旧确认框 / 旧设置卡表述均为「已下线 / 历史说明」并已核验；`docs/27` 除洞 13 外均已标注「旧面板对话框已随 2026-12-18 下线删除」；`README.md` 与 `README.zh.md` 已为当前状态说明（旧入口只在「已下线」段出现），无相对链接，未改。 | 扫描命令：`grep -n "上下文批改\|右侧栏\|/redline\|弹窗\|确认框\|设置卡\|conversation.view\|sidebar.right\|assistant-actions\|input.overlay\|settingsCard\|旧面板\|对话框"` 覆盖 docs/12、17、19、26、27、README.md、README.zh.md；`src/client/index.ts` 仅注册词典 / viewKit / `SupervisorDock`（:71-76）/ `actionCards`（:80-103）；`src/client/components/diagnostics.tsx` 为唯一诊断卡且未在 index.ts 挂载。 |

## 2. 探针命令与结果（最终状态实测）

| 命令 | exit | 输出 |
| --- | --- | --- |
| `node scripts/check-docs.mjs` | 0 | `✅ 文档一致性检查通过（17 份当前文档、本地链接、双语章节、历史档案清零）` |
| `node scripts/check-release-ready.mjs` | 0 | `✅ 发布就绪检查通过（临时探针已清零、发布前提齐备）` |
| `grep -c '^## ' README.md README.zh.md` | 0 | `README.md:11`、`README.zh.md:11`（README 本轮未改） |

## 3. 残留问题（未在本任务范围修改，如实上报）

- `docs/30-preflight-exam.md` 不在本次列出的扫描清单内，但仍有旧面板对话框作为当前路径的表述：`:69` 表格行「新建带规则对话 / 迁移 L2 对话框」、`:76` 「客户端顺序（对话框）」、`:87-89` 「对话框没有 `cardId`…」段。当前代码中这两条对话框已删除；Action Card 点击路径与定时调度路径仍如该表第 :67-68 行所述有效。`docs/27:83` 引用的 docs/30「生产发车路径怎么带报告」指向该节，建议后续单独派单校正 docs/30（本轮严守清单未改；随后已在 §4 收口）。
- 未重启生产 `dsh web`、未做人工视觉/真机验收（不在权限内，如实保留）；未执行 commit/push/tag。

## 4. 独立复审 P3 收口：docs/30 的旧对话框现行指引（2026-12-18 追加，wp4-doc30-fix）

- 时间线/任务：`tree=tree-1cdd3c73e1a5bee5`；任务 `wp4`。边界：只改 `docs/30-preflight-exam.md` 与本证据文件；未改 `scripts/check-docs.mjs`、代码、测试、脚本、i18n、README。
- 核实结论：旧面板的「新建带规则对话」/「迁移 L2」两个对话框已删除（工作树 `git status` 显示 `src/client/components/redlineEdit.tsx`、`contextModal.tsx`、`childCard.tsx` 等旧面板组件为 `D`；`docs/27:78` 也声明删除）。当前客户端只注册 `SupervisorDock`（`src/client/index.ts:71-76`）与 Action Card body（`src/client/index.ts:80-103`）。
- 现行预检/发车路径（逐行核验）：
  - Action Card 点击「预检并创建」/「预检并排期」：`src/host/redline-action-card.ts:595-596` 对 `preflight` 与 `launch` 两个动词都跑 `preflightOf`（定义 :252-302，内部 :273 调 `guardPreflightWithExam`，:268 带 `cardId`）；红灯/体检拒绝在 :603-620；点击发车 :642-652 用 `createHandoffConversation` 带 `cardId` + 本轮 `exam`；排期 :623-633 把 `exam` 交给 `scheduleOnce`，`:448-462` 调 `writeCardSchedule` 写入 `frozen.exam`。
  - 定时创建门：`scheduleExamRefusalOf`（`src/host/redline-card-schedule.ts:396-411`）调 `examGateOf`；`writeCardSchedule`（:468-474）在落盘前拒绝缺报告/红灯，:491 冻进 `frozen.exam`；到点 `fireCardSchedule`（:776-792）用 `examReportOf(claimed.frozen.exam)` 读出后交给同一个 `createHandoffConversation`（:223-236 调 `guardPrepare`，`prepareCallOf` :139-145 带 `cardId`+`exam`）。
  - 发车口硬门：`src/host/redline-guard-ops.ts:466-480` 对带 `cardId` 的 `guard.prepare` 强制要求 `exam`（缺失文案在 :469），随后校验 8 项齐全、指纹/版本同源、无红灯。
  - 客户端（Action Card）：`src/client/components/handoffActionCard.tsx:753-877` 自动只读预检（挂载时记录无 `checks`，编辑后按当前 plan 在成本防抖停顿后重跑）；:839-852 只读 `exam.items[].level` 并合并 `checks`/`exam` 行；:1441-1443 主按钮在自动红灯、记录 checks/exam 红、自动预检未就绪、`preflight-failed` 带错误、记录 `exam` 存在但读不懂（:1156 `examUnreadable`）时禁用；按钮文案 `handoff.launch`=「预检并创建」、`handoff.schedule.launch`=「预检并排期」（i18n 词典）。成本输入 :1625-1642 立即回显、:476-543 约 400ms 防抖；发车/定时载荷 :722-747、:1070-1076 读点按钮那一刻的当前值。
- docs/30 改动（修复后行号）：`:65-68` 明确只 Action Card 是当前入口，旧面板两个对话框已随 2026-12-18 下线删除；`:70-74` 表格重写为 Action Card 点击「预检并创建」、Action Card「预检并排期」/定时到点、非 Action Card 老调用方兼容路径，删除旧对话框行；`:76-78` 定时独立门补 `writeCardSchedule` 调用链；`:80-95` 「客户端顺序（对话框）」改为「客户端顺序（Action Card）」，如实描述自动预检、红灯禁用主按钮、失败 fail-closed、成本防抖、客户端不复制判据；`:97-103` 把「对话框没有 `cardId`」段改为 Action Card `cardId` 硬门，并明确旧对话框逻辑已删、无 `cardId`/`exam` 的老调用方仅是脚本/旧版本兼容路径，不再是界面路径或兜底。
- 全文扫描：`grep -nE '对话框|面板|弹窗|确认框|新建带规则|迁移 L2|旧客户端|老客户端|旧版' docs/30-preflight-exam.md` 只命中 :50（老客户端空值兼容说明）、:66-67（旧面板对话框已删的历史说明）、:74（非 Action Card 老调用方兼容行）、:100-102（旧对话框历史说明与老调用方兼容说明）；无其他现行旧面板/旧对话框指引。
- 验证（最终状态实测）：

| 命令 | exit | 输出 |
| --- | --- | --- |
| `node scripts/check-docs.mjs` | 0 | `✅ 文档一致性检查通过（17 份当前文档、本地链接、双语章节、历史档案清零）` |
| `node scripts/check-release-ready.mjs` | 0 | `✅ 发布就绪检查通过（临时探针已清零、发布前提齐备）` |
| `git diff --stat -- docs/30-preflight-exam.md` | 0 | `docs/30-preflight-exam.md | 38 ++++++++++++++++++++++++++------------`（`1 file changed, 26 insertions(+), 12 deletions(-)`） |

- 未改 `scripts/check-docs.mjs`（范围外；docs/30 已被其 17 份当前文档检查覆盖并通过本地链接/双语章节检查）；未执行 commit/push/tag，未重启生产 `dsh web`。
