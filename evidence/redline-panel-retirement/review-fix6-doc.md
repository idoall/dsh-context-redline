# Review Fix 6 — docs/12 文案与实现/i18n 对齐（tree-15af4f4ba1029ca3 / task fix-loop）

日期：2026-12-18（Asia/Shanghai）
工作树：`/Volumes/SSD/Home/lionm4/my_project/_dsh/idoall/dsh-context-redline/.agents/worktrees/dsh-5ddb699a-172f`

## 唯一 P3 与修复映射

- 问题：`docs/12-user-guide.md:46`、`:49` 旧句把宿主以 `redline/turn-open` 拒绝写动作描述成与 `turnOpen` 状态提示相同的本地化文案。实现并非如此：`src/client/components/supervisorControls.tsx:214-220` 的 `supervisorActionErrorTextOf` 在 `error.code === REDLINE_ERROR.turnOpen` 时取 `t('redline.err.turn-open')`，而状态提示取 `t('supervisor.turnOpenNote')`（`src/client/components/supervisorDock.tsx:704,944-948`）。
- i18n 实值核对（`src/client/i18n.ts`）：
  - `supervisor.turnOpenNote` 中文 :86 =「当前回合仍在执行 —— 继续、回退与换模型只能等这一轮结束后操作。」；英文 :447 = `This turn is still running — continue, rollback and model switches wait until it ends.`
  - `redline.err.turn-open` 中文 :167 =「当前轮次还没结束 —— 改动只能在轮次边界提交」；英文 :581 = `This turn has not finished — edits can only be committed on a turn boundary`
  - `supervisor.actionFailedDetail` 中文 :93 = `{action}：{reason}`；英文 :508 = `{action}: {reason}`
  - 动作标题中文 :30,:88,:89,:90 = 换气失败 / 回退失败 / 继续运行失败 / 切换模型失败
  - docs/12 只引用中文文案，未新增或编造英文原文；英文值仅在此核对留档。
- 测试核对：`tests/client-ui/wp2-supervisor-dock-parity.spec.tsx:458-470` 与 `tests/client-ui/supervisor-dock.spec.tsx:403-415` 都断言 `DICT_EN['supervisor.actionFailedDetail']` 的 `{reason}` 为 `DICT_EN['redline.err.turn-open']`，不是 `turnOpenNote`。
- 修复（仅 `docs/12-user-guide.md:46,49`）：
  - :46 写明 `turnOpen` 状态禁用写动作并显示 `supervisor.turnOpenNote` 中文原文；竞态被 `redline/turn-open` 拒绝时错误区显示本地化原因「当前轮次还没结束 —— 改动只能在轮次边界提交」，并明确“不是上面的 `turnOpen` 提示”。
  - :49 改为「原因默认就是宿主 `message`，只有已知的 `redline/turn-open` 拒绝码会把原因替换为本地化文案『当前轮次还没结束 —— 改动只能在轮次边界提交』，其余错误码不单独展示」，并按实际 i18n 列出动作标题示例与 `{动作}：{原因}` 格式。

## 复审 Notes（:46 首句选择器行）与 :35-60 整段审计

| 文档位置 | 旧描述问题 | 实现证据 | 修改后落点 |
|---|---|---|---|
| :46 首句 | 旧句把评估模型选择行限定为阻塞原因建议切换时，且称可选择执行模型 / 评估模型 | 选择器行只判 `switchModels.length === 0 ? null : ...`（`supervisorDock.tsx:963-965`），与阻塞原因是否建议切换无关；目录加载条件为当前 run 阻塞且 agent 存活（`:609-640`）；该行只选评估模型与推理等级并提交 `role: 'evaluator'`（`:966-993,472-500`）；执行 / 评估一键切换来自阻塞原因绑定动作（`:525-533`）与回退模型通用切换行（`:770-788`） | :46 改为「当前运行阻塞且模型目录非空时，Dock 渲染评估模型选择行（与阻塞原因是否建议切换无关）：可从目录选择评估模型与推理等级，点「应用并继续」提交；执行 / 评估模型的一键切换另由阻塞原因行绑定的切换动作或摘要给出回退模型时的通用切换行提供」 |
| :41 | 旧句称顶部栏显示当前任务，但展开态顶部栏不画当前任务 | 收起态顶部栏 `!expanded && currentTask`（`supervisorDock.tsx:812-815`）；展开后正文 `supervisor.task`（`:854-859`）与 `runId`、护栏档位、模型、视觉取证、分支（`:827-844,895-926`） | :41 改为「顶部栏显示状态与 `done/total`（收起时另显示当前任务）；展开后正文显示…」 |
| :42 | 旧句称未知分类只显示通用文案、不猜按钮，未说明按钮判据是动作 id 是否被客户端认识 | 未知分类文案 `supervisor.block.unknown`（`supervisorControls.tsx:132-134`）；按钮仅 `knownAction && onAct`（`:125,138-146`），否则只读文案（`:147-148`） | :42 改为「未知分类显示通用文案；按钮只在宿主绑定了客户端认识的建议动作时渲染，不猜动作」 |
| :43 | 原因可用者的措辞不清；未说明「下一步」分段条件；停机原因缺省引文少了后缀 | 原因依次取 `blockedTask.blockedReason`、`summary.blockedReason`、`spend.stopReason` 第一个非空者（`supervisorStop.tsx:88-108`）；仅当宿主 copy 含「下一步：」才显示 next（`:72-80,321-324`）；`supervisor.stopped.noReason` 中文 :109 =「宿主没有记录停机原因（旧台账）」 | :43 改为「依次取…第一个非空者…；宿主文案带「下一步：」分段时再显示怎么继续」「宿主没有记录停机原因（旧台账）」 |
| :48 | 旧句只列「已阻塞 / 已暂停」与「继续运行」，遗漏 hostGoal `complete` 时芯片为「已完成」、恢复入口因审阅停机可能不是「继续运行」 | `supervisorEffectiveStatusOf`（`supervisorControls.tsx:174-183`）把 `complete` 映射为 `completed`；`supervisorHostStoppedOf`（`:164-171`）；宿主 goal 行 `supervisorDock.tsx:714-733`；通用恢复入口 `:749-769`、审阅停机动作 `supervisorStop.tsx:166-215` | :48 改为「宿主 goal 停止（`blocked` / `paused` / 未激活 / 已完成）时，状态芯片按宿主 goal 显示「已阻塞 / 已暂停 / 已完成」而不是「进行中」，并给出恢复入口（普通情形为「继续运行」）」 |
| :50 | 旧句称 `status === 'completed'` 后即显示完成汇总，遗漏 `completionSummary` 缺失时不渲染 | `SupervisorCompletionSummaryView` 仅在 `summary.completionSummary !== undefined` 时渲染（`supervisorCompletion.tsx:199-206`） | :50 改为「运行 `status === 'completed'` 且摘要带 `completionSummary` 时显示…」 |
| :51 | 旧句把合并卡条件写成「全部任务 DONE 且 completed」，未写隔离分支 / 工作树 / 非 L1 条件；重建提醒写成合并成功即出现；清理条件过宽 | `mergeSectionOf`（`worktreeMerge.tsx:103-113`）要求 `status === 'completed'`、工作树未缺失、`worktreeBranch` 非空、非 side-eval/none、非 `l1:` runId；重建提醒仅 `libRebuildRequired`（`:344-345,627-633`）；清理仅已合并、未清理且有工作树信息（`:359-361`） | :51 改为「运行 `completed` 且存在隔离分支（工作树未缺失、非 L1）时显示…；目标仓库含 `lib/` 构建产物时给出…提醒；已合并且未清理的隔离工作树运行可显式清理…」 |
| :52 | 旧句称轮询时清零二次确认态；实现仅在轮询得到新摘要（序列化变化）时走 `applySnapshot` 清零 | 动作开始 `supervisorDock.tsx:318`；刷新 `:289`；`applySnapshot` `:254`；折叠/展开 `:822`；轮询仅 `serialized !== lastSerialized` 时调用 `applySnapshot`（`:586-590`） | :52 改为「展开 / 折叠 / 轮询到新摘要 / 切换会话或 run / 动作开始时清零所有二次确认态」 |

## :49 错误区其余事实核对（保留并写明）

- 普通态错误节点 `data-redline-supervisor-error`（`supervisorDock.tsx:739-745`）；审阅停机路径 `data-redline-supervisor-stopped-error` 位于停机动作区内（`supervisorStop.tsx:209-215`）。
- 宿主 `message` 为空（trim 后）只显示动作标题（`supervisorControls.tsx:214-216`）；非空按 `{action}：{reason}`（`:217-220`，i18n 中文 :93）。
- 回调同步抛错 / Promise 拒绝 / onAnswer 抛错都经 `supervisorActionErrorMessageOf` 保留 Error.message 或 String(error)（`supervisorDock.tsx:64-67,333-345,356-367`）。
- 轮询与迟到回包按 `pollGenRef`、会话 id、run id、观察序列校验丢弃（`supervisorDock.tsx:280-286,322-333,346-370,569-577`）。

## 验证

- `node scripts/check-docs.mjs` → `✅ 文档一致性检查通过（17 份当前文档、本地链接、双语章节、历史档案清零）`；exit **0**。
- grep 旧错误措辞（docs/12-user-guide.md）：4 个旧短语模式均 0 条（把 turn-open 拒绝说成与 turnOpen 相同的本地化文案、把 turn-open 原因写成 turnOpen 提示、选择行仅限建议切换时、原因可用者旧措辞）。
- grep 新文案（docs/12-user-guide.md）：`当前轮次还没结束 —— 改动只能在轮次边界提交` 命中 :46、:49；`与阻塞原因是否建议切换无关` 命中 :46；`不是上面的 \`turnOpen\` 提示` 命中 :46。
- 仅修改 `docs/12-user-guide.md` 与本证据文件；未改代码 / 测试 / i18n；未 commit / push / install / 重启。
