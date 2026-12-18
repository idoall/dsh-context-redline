# Review Fix 7 — docs/12:46 模型选择行渲染条件与 turnOpen 门控措辞对齐（tree-15af4f4ba1029ca3 / task fix-loop）

日期：2026-12-18（Asia/Shanghai）
工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`

## 唯一 P3：选择行渲染条件过窄

- 复审问题：`docs/12-user-guide.md:46` 首句写「当前运行阻塞且模型目录非空时，Dock 渲染评估模型选择行」，把渲染条件误写成阻塞态。
- 实现：选择行只判 `switchModels.length === 0 ? null : ...`（`src/client/components/supervisorDock.tsx:963-965`），只要目录非空就渲染，与当前是否阻塞无关；目录加载 effect 只在 `blockedRun && !supervisorAgentDown && sessionId !== ''` 且 `catalogOwnerKeyOf` 匹配时发请求（`:609-640`，helper `:70-73`）；阻塞解除不清空目录（effect 只在阻塞时发请求，无清空分支；注释 `:612-614`）；会话切换 effect 清空 `switchModels`/`switchTarget`/`switchEffort`（`:536-554`）；`applySnapshot` 仅在 `previousRunId !== nextRunId` 时清空三者（`:245-253`）。
- 修改前首句：`当前运行阻塞且模型目录非空时，Dock 渲染评估模型选择行（与阻塞原因是否建议切换无关）：`
- 修改后首句：`模型目录已加载且非空时，Dock 渲染评估模型选择行（加载只在当前运行阻塞且 agent 存活时发起；与阻塞原因是否建议切换无关）：`
- 同时把目录生命周期分句由「已加载的模型目录在阻塞解除后保留，直到切换会话或 run 才清空」改为「阻塞解除后目录与选择行保留，直到切换会话或 run 才清空」，明确保留的不只是目录数据还包括选择行。

## 复审 Notes：turnOpen 禁用范围不得含换气

- 实现：`writeBlocked = mergeActionBusy || summary.agentLive === false || turnOpen`（`supervisorDock.tsx:678`），用于通用继续/人工放行按钮（`:753,765`）、回退模型通用切换行（`:780,787`）、通用回退（`:795`）、阻塞原因行按钮（`:843`）、评估模型下拉/推理等级下拉/应用按钮（`:969,984,991`）；审阅停机动作 `actionsDisabled` 同样由 `mergeActionBusy || agentLive === false || turnOpen` 得到（`:680,701`）。
- 换气不在此列：换气按钮 `disabled: summary.agentLive === false`，`busy: mergeActionBusy`（`supervisorDock.tsx:951-960`），`SupervisorBreatheButton` 只看 `busy || disabled`（`supervisorControls.tsx:49-53`）；宿主 `breatheSupervisorRun` 只查 `anchorGate`、agent 存活、台账存在、`ownershipGate`、`status === 'active' && goalBlocked === undefined`、配置与工作树可用性，不查 `turnOpen`（`src/host/redline-carrier-ops.ts:1105-1234`）。
- 提示文案：`supervisor.turnOpenNote` 中文 =「当前回合仍在执行 —— 继续、回退与换模型只能等这一轮结束后操作。」（英文 `This turn is still running — continue, rollback and model switches wait until it ends.`）；`turnOpen` 时 Dock 渲染该提示（`supervisorDock.tsx:944-948`），审阅停机路径在 `disabledNote` 使用同一 key（`:704`）。
- 修改前分句：`回合进行中（\`turnOpen\`）禁用写动作并写明「当前回合仍在执行 —— 继续、回退与换模型只能等这一轮结束后操作」；`
- 修改后分句：`回合进行中（\`turnOpen\`）禁用继续、回退与模型切换等写动作并显示提示「当前回合仍在执行 —— 继续、回退与换模型只能等这一轮结束后操作」；`
- 不再声称换气被 `turnOpen` 禁用；`redline/turn-open` 拒绝时错误区仍显示本地化原因「当前轮次还没结束 —— 改动只能在轮次边界提交」，不是上面的 `turnOpen` 提示（`supervisorControls.tsx:214-220`，`supervisorDock.tsx:739-745,944-948`）。

## :35-60 逐句复核（只读）

| 文档位置 | 核对结论与实现位置 |
| --- | --- |
| :37 唯一界面/默认收起/自动展开 | Dock 位于输入框上方由宿主挂载；自动展开判据 `shouldAutoExpandSupervisorDock`（`supervisorDock.tsx:84-99`），首次快照按策略展开、手动折叠后不再因同一 auto 状态抢回（`:259-274,822`）。 |
| :41 顶部栏与正文 | 顶部栏状态芯片 + `done/total`，收起时另显示当前任务（`:806-825`）；展开正文 `runId`、护栏档位、模型/回退模型、实际执行模型仅在与冻结执行模型不同时显示、视觉取证仅 `visualWitness === true` 时显示、分支（`:827-930`）。 |
| :42 阻塞原因 | 六类集合 `SUPERVISOR_BLOCK_CATEGORY_SET`（`supervisorControls.tsx:21-28`）；已知分类用对应 key、未知/缺省分类用 `supervisor.block.unknown`（`:132-134`）；按钮仅 `knownAction && onAct`（`:125,138-146`），否则只读文案（`:147-148`）。 |
| :43 为什么停了 | 依次取 `blockedTask.blockedReason` → `summary.blockedReason` → `spend.stopReason` 第一个 trim 后非空者（`supervisorStop.tsx:88-108`）；仅宿主文案含「下一步：」才拆出 next（`:72-80,321-324`）；缺省用 `supervisor.stopped.noReason`「宿主没有记录停机原因（旧台账）」。 |
| :44 通用继续/恢复 | 通用恢复按钮 `guard.continue`（`supervisorDock.tsx:749-769`）；`milestoneBlocked` 时首击进入 `overrideArmed`、二击发 `overrideMilestone: true`（`:432-452,756`）；审阅停机动作区同样提供人工放行与回退（`supervisorStop.tsx:166-215`）。 |
| :45 回退 | 通用与审阅回退均走 `rollbackTask`/`rollbackSupervisorRun` 二次确认（`supervisorDock.tsx:416-426,459-462,790-797`），失败经 `applySummaryAction` 写 `supervisorError`（`:376-382`）。 |
| :46 模型切换与目录 | 本次修改后：选择行只判目录非空；加载条件、阻塞解除保留、会话/run 清空、同 run 再阻塞重读替换、空目录隐藏并清零、非空旧目标失效清零并禁用应用、目录恢复不复活旧选择、`turnOpen` 禁用范围与提示、`redline/turn-open` 错误原因均与实现/i18n一致（见上两节）。 |
| :47 长跑换气 | 按钮仅对进行中的 L2 运行显示：`canBreatheSupervisor` 要求 `status === 'active'`、`phase !== 'setup-failed'`、无 `blockedReason`、工作树未缺失、非 L1（`supervisorControls.tsx:64-73`）；两次点击确认（`supervisorDock.tsx:492-516`）；宿主保留 runId/工作树/`tasks.json`，新会话零历史（`redline-carrier-ops.ts:1105-1234`）。 |
| :48 hostGoal | `supervisorHostGoalOf` 对 L1 返回 undefined（`supervisorControls.tsx:164-166`）；`supervisorHostStoppedOf`（`:168-175`）；`supervisorEffectiveStatusOf` 把 blocked→blocked、complete→completed、paused 或 disarmed→paused（`:177-185`）；hostGoal 行与恢复入口见 `supervisorDock.tsx:714-733,749-769`；台账暂停说明 `:884-889`。 |
| :49 动作失败提示 | 普通态 `data-redline-supervisor-error`（`supervisorDock.tsx:739-745`），审阅停机 `data-redline-supervisor-stopped-error`（`supervisorStop.tsx:209-215`）；空 message 只显示标题、非空按 `{action}：{reason}`，已知 `redline/turn-open` 替换为 `redline.err.turn-open`（`supervisorControls.tsx:214-220`）；动作标题 i18n 实值「继续运行失败」「回退失败」「切换模型失败」「换气失败」；同步抛错/拒绝/非 Error 保留原文（`supervisorDock.tsx:64-67,333-345,356-367`）；代次与所属会话/run 校验（`:280-286,322-333,346-370,569-577`）。 |
| :50 任务完成汇总 | 仅在 `summary.completionSummary !== undefined` 时渲染（`supervisorCompletion.tsx:199-207`）；墙钟耗时 `elapsedMs`、总 Token、不可读标「不可读」并显示「合计可能偏小」（`:95,136,168-177`；i18n `supervisor.completion.unavailable` =「不可读」、`supervisor.completion.incomplete` =「部分子会话用量不可读，合计可能偏小（缺失 {count} 个）」）。 |
| :51 完工合并与清理 | `mergeSectionOf` 要求 `status === 'completed'`、工作树未缺失、`worktreeBranch` trim 后非空、非 `side-eval`/`none`、非 `l1:`（`worktreeMerge.tsx:103-113`）；`libRebuildRequired` 仅来自宿主/回包字段（`:344-345,627-633`）；清理要求已合并、`cleaned === undefined` 且有隔离工作树信息（`:359-361`）；冲突/脏树/令牌过期提示见 `:66-73,712-721`。 |
| :52 并发互斥与武装态 | Dock 写动作入口先查 `mergeActionBusyOf` 再 `startMergeAction`（`supervisorDock.tsx:316-317` 等），`finally` 按 owner token 结算 `endMergeAction`（`:369-372`）；合并区同样走 `startMergeAction`/`endMergeAction`（`worktreeMerge.tsx:217-221`）；展开/折叠、动作开始、切换会话/run、轮询到新摘要时清零武装态（`supervisorDock.tsx:254,318,536-554,569-590,822`）。 |
| :54-60 长跑换气 | 同一 runId/工作树/`tasks.json`，不调用 `prepareGuardRun`、不建第二个 worktree；新会话第一条消息为冷启三步指针；`run.json.sessionId` 切到新会话（`redline-carrier-ops.ts:1009-1024,1105-1234`）。 |

## 验证

- `node scripts/check-docs.mjs` → `✅ 文档一致性检查通过（17 份当前文档、本地链接、双语章节、历史档案清零）`；exit **0**。
- grep 新措辞（`docs/12-user-guide.md`）：`模型目录已加载且非空时`、`加载只在当前运行阻塞且 agent 存活时发起`、`阻塞解除后目录与选择行保留`、`禁用继续、回退与模型切换等写动作并显示提示` 均命中 :46。
- grep 旧措辞：`当前运行阻塞且模型目录非空时`、`已加载的模型目录在阻塞解除后保留`、`禁用写动作并写明` 均 0 条。
- 写域确认：仅修改 `docs/12-user-guide.md` 与本证据文件；未改代码/测试/i18n/其他文档；未 commit/push/tag、未 install、未改 profile、未重启。
