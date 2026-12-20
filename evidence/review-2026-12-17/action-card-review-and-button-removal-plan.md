# dsh-context-redline 全量审查与「上下文批改」按钮删除调研

- 日期：2026-12-17
- 基线：分支 `dsh-fd566a76-1eb7`，HEAD `4a1cea1`（版本 0.10.1），审查开始时工作区干净（仅审查后安装的忽略产物 `node_modules/`、`lib/`）。
- 方式：主会话拆任务并派发 7 个 fresh 子代理（当前模型 `magpie/dim-oauth/deepseek-v4.1-flash`、effort=high）只读审查 + 1 个 fresh 最终验收子代理交叉核验；未修改任何生产代码。
- 已运行的基线测试（子代理只读执行）：`tests/shared/redline-exam.spec.ts` + `tests/channel/preflight-exam.spec.ts` 26/26 通过；`tests/client-ui/handoff-action-card.spec.tsx` 53/53 通过。其余未运行；测试全绿不代表下述缺陷不存在（有多条测试反而把缺陷钉成预期）。
- 原始报告分级合计：P0=0，P1 原始 14 条（去重后 13 条），P2/P3 分别 58/39 条（跨面有重复，下文按主题合并）。最终验收子代理建议将「最终验收 insufficient 仍 completed 并可合并」这一 fail-open 单列并提升为 P0 级风险。

## 一句话结论

Action Card 的顺利路径已经能完成「出卡 → 预检 → 创建新会话 → 督导执行 → 任务探针验收 → 提交 → 评审/有限返工 → 合并/清理」，但还不能承诺「一次性完成」；异常/重试/评审兜底路径存在 9 个直接落在 Action Card 链路上的 P1 缺陷，其中评审不可用（insufficient）仍照常 completed 并可进入合并是需要单列的最高风险 fail-open。持续改进机制有骨架（最多 5 轮自动返工 + 停机卡），但运行期没有 P0–P3 分级归零的强制机制，且返工后不重跑探针。删除顶部「上下文批改」按钮本身是小改动，但当前 Action Card 只承载 L2 督导发车，尚未承载 L0 迁移与上下文编辑/诊断界面，且督导 Dock 反向依赖面板文件，直接删面板会破坏保留功能。

## 二、Action Card 前期调研 / 出卡链路

### 2.1 已成立的部分

- 卡片 schema、计划纯函数、`guard.preflight` 的 8 项体检（`runExam`）、自检 CLI `--json-card` 的 schema+体检路径共用同一份 `src/shared/redline-exam.ts` / `redline-card-plan.ts`；`guard.prepare` 对带 `cardId` 的发车强制要求完整 `exam`，缺报告/指纹不符/有红在 `prepareGuardRun` 之前拒绝，不写运行目录。定时排期写记录前也过同一道 `examGateOf`。
- 黄灯不阻断、红灯退出 1/拒绝发车的口径在 CLI 与网关一致；成功发车会把 `preflight.json`/`preflight.md` 写进运行目录。
- 上一张同类卡对比、排期（docs/29）与立即发车共用 `createHandoffConversation`；`scheduled` 态宿主拒绝 launch，`launched` 为终态。

### 2.2 P1（出卡链路，去重后 5 条）

1. **宿主 act 只看旧 `checks`、不看 `exam` 红灯** — `src/host/redline-action-card.ts:634-639`：`const blocked = handoffBlockedByOf(preflight.checks)`；`verb === 'preflight' || blocked` 时记 `preflight-failed`/`preflight-ok`。缺 `costEstimate`、目标过短、验收无锚点等仅 `exam` 红的卡点「仅预检」会显示预检通过；点发车先写 `launching` 再到 `guard.prepare` 失败，用户看到错误阶段与错误原因。宿主 `guard.prepare` 双绿门与客户端 `recordExamRed` 仍会拦红卡，不会真正发出坏卡。建议：`blocked` 纳入 `preflight.exam` 红灯与不可读；补「仅 exam 红、checks 绿」宿主测试。
2. **卡片挂载自动预检读错输入 + 漏传 `goal`** — `src/client/components/handoffActionCard.tsx:459-476` 传的是 `handoffPreflightTasksOf(details.tasks)`、`details.probes`（卡片原探针）、`recommendations?.wantWorktree`（卡片推荐），没有 `goal: details.goal`，也没有用户编辑后的 `editedProbes` 与本地 `worktree` 勾选。触发：(a) 目标过短时自动预检 `goal.readable` 灰，卡面显示「静态预检已通过」且按钮可点，宿主才红；(b) 卡片推荐 `wantWorktree:true` 但工作树服务不可用/源仓脏 → 自动预检红禁按钮，用户取消勾选也不重算；(c) 探针写错改对后红灯不消失，必须手动点「仅预检」刷新。另 `src/client/redlineChannel.ts:1642-1652` 的 `preflight()` 丢 `kind`，refactor/experiment 缺探针在自动预检沉默。
3. **自动预检 RPC 失败被静默吞掉** — `handoffActionCard.tsx:477` `if (autoPreflightGeneration.current !== mine || !answer.ok) return`：不显示错误、不禁用按钮，上一轮旧红灯/旧结论保留。与 docs/30「预检 RPC 失败/超时禁用发车（fail-closed）」和仓库「不要把可操作错误折叠成沉默」相反；宿主点击时会再预检所以不会真放行坏卡，但诊断不可信。
4. **用户编辑的探针/成本会被父组件重渲染重置** — `handoffActionCard.tsx:343-347` 的 effect 依赖 `[details.costEstimate, details.probes, proposal.cardId]`，而每次渲染 `HandoffActionCardBody` 都重新 `safeParse(props.proposal.details)`（`:258-262`）产生新数组引用 → 任何决策写入/父级重渲染都会把 `editedProbes`、`costEstimate` 重置回卡片原值。后果：「改探针 → 点仅预检变绿 → 探针被重置 → 再点预检并创建又红」，或被重置成本导致缺成本转红而禁按钮。建议 effect 只依赖 `proposal.cardId` 或内容指纹。
5. **自检 CLI 与宿主/技能口径不同源** — `src/cli/guard-card-lint.ts:295-332` 的 `examOfJsonCard` 只跑 `runExam`，不查宿主 `tasks.plan` 的 `carryIn` 来源可读性、基线落点冲突与大小写语义（宿主见 `src/host/redline-preflight-ops.ts:1026,1907-1912`）；`carryIn.from` 不存在/是符号链接、落点在 HEAD 已存在且内容不同、macOS 大小写不同落点冲突时 CLI 可退出 0 而发车红；`--base` 参数对 `--json-card` 无效。`guard-card-lint.ts:866-891` 的 `--card` 模式完全不跑体检 8 项（测试 `tests/channel/guard-card-lint.spec.ts:1394-1401` 钉住 `exam === undefined`），但技能 `src/host/handoff-skill.ts:252` 要求 `--card` 退出码必须为 0 → 缺成本/验收不可机的 Markdown 卡 CLI 绿、发车红。`actionCardJsonTextOf`（`:227-235`）用 `indexOf` 取围栏，回答正文先提到 action-card 围栏时会把之后真围栏截错，产生 CLI 红而宿主能解析的「CLI 红、发车绿」。

### 2.3 P2/P3 关键项（出卡链路）

- `src/host/handoff-skill.ts:246-256` 的模板没有 `## 产品场景矩阵`，但 `--card` 强制要求（`guard-card-lint.ts:729,842-843`），照技能模板自检必然退出 1。
- `handoff-skill.ts:174` 的 UI 验收示例（用户勾选后预检出现黄色行）不带可复核锚点，照抄进验收会被体检第 2 项判红；`:130` 的 psql 示例因命令在反引号内可通过。`:128` 说按 `；` 分条，但 Action Card JSON 的 `tasks[].acceptance` 每项禁止含 `；`、`|`、引号、换行（`src/shared/redline-action-card.ts:85,132-134`），技能未说明应拆成多个数组元素。
- 独立调研协议 `src/shared/redline-research.ts`（五问提示词 + 六段严格解析）只有测试引用，`src/` 无任何运行时调用方；docs/31 描述的五问/六段/三种结论没有接入技能与发车闸机。
- 功能点/影响面卡（docs/28）在 `src/` 无 schema 字段、无计算、无闸机；探针出卡前真跑（体检第 6 项 `dryRun`）在生产路径默认灰、无人传 `true`；体检第 8 项 `criteria.same-source` 在卡片路径无 `expectedFingerprint` 调用方、即时发车恒绿；第 5 项 `human.steps` 不扫 `firstTask`/`discipline`/`task.title`（`src/host/preflight-exam.ts:286-292`），首条任务让会话点按钮仍可发车；`guard.preflight` 传 `goal: ''` 会被当成未提供而记灰（`redline-preflight-ops.ts:483`）。
- 上一张卡对比投影只含 `goal/acceptance/discipline/tasks(id,title,scope,dependsOn,carryIn)/probes`（`src/shared/redline-action-card.ts:564-581`），不含任务内 `acceptance`、`costEstimate`、`kind`、`recommendations`；按体检红改任务验收或补成本后新卡仍显示「与上一张计划一致」；旧 `failed/preflight-failed` 卡仍可点击，不会因新卡出现而作废。
- 定时到点只传冻结的 `exam`，不重跑轻量预检；排期后模型下线/源仓变脏只能在到点失败成 `launch-failed`。
- `docs/30:112`「自检 CLI 与发车预检逐字相同」、`:24`「卡上自带指纹时同样比对」与代码事实不符；技能头描述承诺模型/回退/严格模式建议但 schema 无字段且正文禁止写 strict。

## 三、Action Card 新会话创建 / 执行 / 评审 / 收口闭环

### 3.1 已成立的顺利路径（一次性完成的基础）

1. 点击载荷经 `splitSchedulePayload` + strict schema + `supervisedHandoffPlanOf` → `guard.preflight`（红灯止步）→ 记 `launching` → `guard.prepare`（准备台账/工作树，带体检双绿门）→ `anchor.plan` 重算指纹 → `anchor.start`（确定性 sessionId、固定 promptRequestId、创建工作树/会话、首条消息 flush 后冷读逐字校验、挂督导守卫、arm 宿主 goal）。
2. 回合结束审计：跑探针/冒烟、scope/证据/冻结卡哈希/真实改动检查 → 写 DONE → 按任务声明 scope 提交并打 `guard/<runId>/<task>` tag；任一不过保持 IN_PROGRESS 并注入导航。
3. 每 `milestoneEvery`（卡默认 3）个 DONE 或收口时调用评审（3 审阅者 + 裁决）；真实功能缺陷 `fail` 进入最多 5 轮自动返工（`MILESTONE_REWORK_LIMIT = 5`），返工期间写域收窄到本批任务；次数用尽落 `blocked` + 停机卡（回退重开 / 人工放行）。
4. 全部 DONE 且过收口评审才写 `completed`；合并与清理只能显式触发（`guard.merge.preview/apply`、`guard.cleanup`），合并有 token/CAS 校验，清理有四道闸门（合并记录与祖先校验、无进行中回合、检出来源、干净/force）。

### 3.2 P1（执行链路，4 条）

1. **评审 `insufficient` 被当非阻断，运行仍 `completed` 并可合并（最终验收建议按 P0 级 fail-open 对待）** — `src/host/goal-supervisor/milestone.ts:433-442` `if (verdict !== 'fail') return false`；`loop.ts:1240-1241` `if (!review.blocking) { if (state.reviewRework === undefined) return state }`；无模型/超时/不可解析/视觉取证不可用都记 `insufficient`（`loop.ts:1210-1216`），`finalizeCompletion`（`loop.ts:917-933`）仍写 `completed`。`tests/channel/goal-supervisor-v2-determinism.spec.ts:532-544` 甚至断言 insufficient 后 `status === 'completed'`，与 AGENTS 产品契约「missing model or unparseable reply is insufficient, never pass」及 docs/17「全部 DONE 且过完收口验收才 completed」冲突。后果：未经验收的产出可进入合并（`merge.ts:348-362` 只要求 completed）；重启后 `blocking !== true`（含 insufficient）被当成已审阅跳过重审；再叠加 3.2 第 2 条（返工不重跑探针）风险更高。建议：insufficient 至少不得写 `completed`、不得解锁合并；同步改测试契约。
2. **自动返工重审通过后不重跑受影响任务的确定性探针/验收** — `loop.ts:1313-1335` 重审非阻断后 `commitPaths` 直接提交返工改动，`settle` 的返工分支（`loop.ts:1476-1497`）只做重审；整个过程没有 `auditTask`/`taskAcceptanceOf`/`runProbe`。评审 MATERIAL 的 `probeSummaryOf` 读 `task.probeResults`（`milestone.ts:270-285`），显示的是返工前旧绿结果。后果：返工可能把编译/测试改坏或越界改动一并提交，后续合并基于旧探针全绿；prompt 里「当前回合内自验」不产生插件探针记录。建议：重审通过后重跑受影响任务的审计（探针、scope、证据、冻结卡），再用新结果判 pass；补「返工修好缺陷但弄坏探针不得通过」用例。
3. **最终验收阻塞的「人工放行并继续」不生效** — `loop.ts:1706-1713` `resumeBlockedRun` 的 `overrideMilestone` 只清 `status/goalBlocked/reviewRework` 等标志，不持久化「本轮已放行」；全部任务 DONE 后 `settle`/`finalizeCompletion`（`loop.ts:893-909`）仍会在下一轮重审该收口，再次 fail 又进入 5 轮自动返工再 blocked。UI 文案（`i18n.ts:335`、`runtime-copy.ts:150-152`）承诺「跳过这次验收，继续后面的任务」。测试 `tests/channel/goal-supervisor-loop.spec.ts:3229-3270` 只断言状态变 active，未驱动下一轮审计，因此没拦住。建议：持久化本轮 override，重审/收口跳过该轮阻断（仍写审计事件）；补最终验收 override 后下一轮必须 completed 的测试。
4. **清理闸门的 `git status --porcelain` 解析吃掉未暂存修改路径首字符，且失败被当干净** — `src/host/goal-supervisor/git.ts:2039-2052`：先 `map(line => line.trim())` 再 `line.slice(3)`。` M foo.txt` trim 成 `M foo.txt` 后 `slice(3)` 得 `oo.txt`（实测 ` M a.txt` → `.txt`）；`cleanup.ts:126-133` 用这个 `dirtyFiles` 返回给用户确认，用户看到错误路径清单、无法按名字找到文件。另 `if (result.code !== 0) return []` 把 index.lock/权限错误当干净；非 force 下 `git worktree remove` 本身仍会拒绝脏树，但如果用户刚看过脏清单后带 `force:true` 重试而此时 status 失败，`worktree remove --force` 可能删除未提交内容。真正修好的 `dirtyPathsStrict` 在 `merge.ts:231-275`，清理侧未复用。建议：复用 `dirtyPathsStrict`（`git status --porcelain=v1 -z`），非零退出拒绝并回报原文；补 ` M foo.txt`、重命名、status 失败用例。

### 3.3 P2（执行链路关键项，共 11 条原始，合并重复后列 10 类）

1. **立即发车没有持久化 runId 与陈旧 launching 对账**：`redline-action-card.ts:662-677` 在 `guard.prepare` 前只记 `launching`（不含 runId），崩溃/刷新后卡片永久「创建中」，客户端 `handoffActionCard.tsx:658,758` 锁死全部按钮；从 RPC 重试会为新 runId 再铸台账，与已建会话分叉（`create.ts:799-801`）。`tests/channel/redline-action-card-host.spec.ts:788-804` 只测纯函数 `attemptOfDecision`，不测真实幂等。
2. **并发双击/两个标签页同时发车无 per-card 单飞锁**：`redline-action-card.ts:576-581,662-677` 仅把 `launched` 当终态；两个请求都通过预检 → 各自 `guard.prepare` 铸 R1/R2，却用同一 operationId/会话 id；可能导致孤儿 run、卡片指向 R2 而督导挂在 R1，dsh 路径同一会话挂两个督导。
3. **定时卡崩溃重试与 firing 取消竞态**：`create.ts:869-873` 已存在带 sessionId 的 run 时抛 `run already exists`；`redline-card-schedule.ts:789` 重试带旧 runId 但 prepare 不幂等 → 落 `launch-failed`；`attemptOfDecision` 只对 `failed` 加一，`launch-failed` 点「立即执行」沿用同一 attempt/operationId/会话 id 配新 runId。`redline-card-schedule-store.ts:407-413` 的 `removeOpenRecords` 把 `firing` 也当 open 删除；取消后创建仍成功，但卡片被标 `cancelled`，用户失去控制入口。到点激活失败且无 live agent 时 `settleFailed` 的 `agent` 为 undefined，`recordDecision` 直接 return，卡片永远「已排期」。
4. **返工提交持续失败形成无界循环**：`loop.ts:1265-1272` 的 `restoreRework` 保留同一 `reviewRework.attempt`，`loop.ts:1318-1325` commit 失败反复回到重审；`loop.ts:979-1007` 的 `extendGoalBudget` 还会自动延长 goals 预算；attach 的 `reworkChanged`（`attach.ts:1600-1604`）不注入新导航。git 身份/hook/权限导致 commit 持续失败时会无限烧评审调用。
5. **返工先清态后提交的崩溃窗口**：`loop.ts:1313-1326` 先 `persist({reviewRework: undefined})` 再 `commitPaths`；期间崩溃会丢返工态、留下未提交修复，后续任务按 `baseCommit` 把修复算越界或合并被 `source-dirty` 拒。
6. **审阅返回用旧快照覆盖并发人工写入**：`loop.ts:1313-1315,1371-1379,1401-1403` 三处 `persist` 未传 `mergeOptions`/未在 `store.mutate` 内复核最新台账；数分钟评审期间若发生人工回退/恢复/扩域，旧 `tasks/status/reviewRework` 会被写回。`mergeRuntimeConfig` 只在 `auditTask` 分支（`loop.ts:472`）保留并发写入。
7. **宿主 goal 武装失败被吞**：`redline-session-control.ts:1118-1126,1199` 的 `armIfSupervised` 不接收/不检查 `armSupervisorGoal` 的布尔结果（失败只写 run.json `setup-failed` 并返回 false，见 `attach.ts:2260-2261,2339-2347`）；`control.start` 仍返回 ok，卡片显示 launched，但首轮之后没有 goal 驱动，会话静默停住。
8. **worktree 预热阻塞发车且超时不升级 SIGKILL**：`redline-session-control.ts:950` `await warmupWorktree(...)`；`worktree-warmup.ts:114-132` 超时只 `child.kill('SIGTERM')`，`finish` 只在 error/close 触发；pnpm 或 hook 忽略 SIGTERM 时会话创建永久挂起（默认超时 120s 也会白等）。文件头却写 `always fail-open — warmup never blocks session launch`。
9. **清理入口被合并探测挡住，幂等与冷启动不可达**：`redline-guard-ops.ts:1094-1113` 的 `cleanupMergedRun` 先调 `mergeRunTargetOf`；`1028-1030` 无 live agent 返回 `notLive`，`1063-1065` 检出缺失返回 merge 文案错误。清理成功后重点一次或重启未打开执行会话时，`runCleanup` 中的 `state.cleaned` 幂等分支到不了（docs/26 §二十三 R8-P0-1/1b 已记待办）；`cleanup.ts:140` 的 `dirtyFiles.length > 0` 分支在拒绝分支之后不可达。
10. **自动预检失败静默、定时终态落卡不完整等 UI 状态问题**见第四节。

### 3.4 「持续改进」到底强不强

- **由代码强制的**：功能缺陷 `fail` 会阻断并进入最多 5 轮自动返工（`MILESTONE_REWORK_LIMIT=5`）；返工期间写域收窄；评审 `pass/fail/insufficient` 枚举解析严格（无法解析不判 pass）；子代理/主会话写域护栏在 enforce 模式生效；冻结卡/探针定义被改会打回 `humanOnly`（但不改 status，运行不会真停）。
- **只写在提示词的**：运行期评审没有 P0–P3 分级，只有 `functional`/`process`；`process` 缺陷只记 advisory、不阻断也不触发返工（`milestone.ts:433-442`）。因此「P0–P3 归零」在当前实现里不存在；「派发 fresh subagent 修复」「子会话当前回合内自验并跑完相关探针」「不删测试/不改探针凑绿」都是 `renderReviewRework` 的提示词（`anchor.ts:341`），代码不强制 fresh、不校验自验、不重跑探针（P1 第 2 条）。
- **结论**：持续改进目前是「有界的功能缺陷自动返工 + 人工停机卡」，不是「缺陷清零保证」。要让它真正支撑「更完美完成」，先修 3.2 的 4 条 P1 与返工提交/并发类 P2，再决定是否把 P0–P3 分级纳入审阅协议与闸机。

## 四、Action Card 前端与调度视图（UI）

P1 已并入上文（自动预检错误输入/漏 goal + 用户编辑被重置）。关键 P2/P3：

- `src/client/components/supervisorDock.tsx:303-313` 输入框上方督导卡不读 `summary.hostGoal`：宿主 goal 已暂停/阻塞/解除武装时仍显示「进行中」，不展开、无「继续运行」入口；面板计划退役后 in-chat 将没有恢复入口（contextView 里有按 `suggestedActionId` 绑定的恢复按钮，Dock 未复用）。
- `handoffActionCard.tsx:541-550` 换到没有推理档的模型时旧 `executorEffort` 在 localStorage 残留，之后换到支持该档的模型会被静默套用。
- `handoffActionCard.tsx:477` 自动预检 RPC 失败静默（见 2.2 第 3 条）；`:734-753,1271` 已 dismiss/cancelled 的卡仍显示自动预检红黄清单；`:673-678` DSH 核心拒绝 token（`read-only`/`not-live-root`/`access-denied` 等）原样上屏，`unconfirmed` 落回「请稍后重试或用面板发车」的误导文案。
- `i18n.ts:781` 脚注仍说「严格模式与 worktree 只按你在这里的勾选生效」，与严格模式改系统判定（无勾选框）矛盾；`handoffActionCard.tsx:983-993` 选「仅定时执行」后主按钮仍叫「预检并创建」；模型目录读取失败提示可重试但卡片无刷新按钮；`supervisorCompletion.tsx:38-40` `percentOf` 两个分支相同（死分支）。
- 测试缺口：`handoff-action-card.spec.tsx` 的预检桩返回固定答案，不按请求体校验 `goal/kind/tasks/probes/worktree`，也没有「编辑后 decision 更新重渲染输入仍在」的用例，所以 53/53 全绿仍拦不住本报告的 P1；F14 通道测试只守 carryIn/acceptance 不守 kind。

## 五、插件其余功能审查摘要

### 5.1 核心红线后端（迁移/锚定/诊断/草稿/载体）— P1=1，P2=7，P3=6

- **P1 诊断扫描整本原始日志而非 current surface** — `src/host/redline-diagnostics.ts:633-640` 取 `observation.events`（DSH `SessionObservation.events` 是 `snapshotEvents(0, seq)` 全量日志，当前模型 surface 需经 `currentSurfaceEvents` 过滤）；`observe(..., {projectionMode:'all'})`（`:598-601`）。长会话/压缩/替换后，已不在当前上下文的旧事件仍计入条目、D2/D3/D5/D6/覆盖上限；旧压缩附件会报假 `unsupported-media`，事件超 2000/4MiB 会 `complete=false/readOnly=true`，已接受的 trim 决定被当过期而不生效，把用户明确不迁移的正文重新带进交付。测试 `tests/channel/diagnostic-capture.spec.ts:149-163` 直接把 surface 数组当 `observation.events`，拦不住。docs/19 §4.3 自身也把 `observation.events` 写成取 surface 的方式，需要同步修正。
- **P2 捕获/并发**：`redline-diagnostics.ts:553-576` 的 in-flight capture 合并会把较早捕获交给较晚的 `carrier.plan`/`read`；`captureOnce` 先读 drafts 再 observe，无同一把会话锁；`diagnostic.decide/clear`（`redline-diagnostic-ops.ts:298-316`）不拿 `withSessionLock`，而 `carrier.plan/start` 在锁内（`redline-carrier-ops.ts:835-917`）重验后又 await 授权写盘，决定可在重验后偷换，旧交付正文被冻结。
- **P2 `anchor.start` 未透传 `guardTier`**：`redline-anchor-ops.ts:516-534` 固定带 `runtimeAnchor` 而不传 `guardTier`；`redline-session-control.ts:741` 用 `request.guardTier !== 'none'` 判断，导致显式 L0（`guardTier:'none'`）仍注册运行时规则；`supervised` 但无 `guardRunId` 静默退化成 L1。
- **P2 L1 规则卡写盘失败仍返回成功**：`redline-anchor-ops.ts:543-559` 在 `persistL1AnchorCard` 失败时无条件 `return redlineOk`，会话无持久 L1 卡与目标改写工具规则，调用方只看到成功。
- **P2 `guard.breathe` 暂停/阻塞旧 goal 失败被吞**：`redline-carrier-ops.ts:1072-1097` 的 `pauseGoalOf` 吞掉 goals 服务异常后仍继续换绑新会话，旧 goal 可继续驱动同一 run，与新 session 双驱动。
- **P2 载体恢复**：`redline-carrier-recovery.ts:62-66` 的 `request === null` 或 `control.start` 失败静默 return 无日志；`:86-92` `await store.listOperationIds()` 在 try/catch 之外，一份损坏 `redline-carrier-*.json` 会让启动恢复 IIFE 未处理拒绝并阻断全部恢复。
- **P3**：`redline-diagnostics.ts:641-657` 空会话 cursor=-1 被判身份不可核验（恒报 incomplete/readOnly）；`redline-carrier-ops.ts:877-881` 非字符串 `finalText`/非对象 `config` 静默回退预览值；`manifest.ts:215` `entry.cat === 'tools'` 不可达；`handoff-skill.ts:236`/`execution-skill.ts:36` 把 section 注入说成只是 `systemPrompt.context`；`redline-carrier-runner.ts:208-211` `max-tokens` 被当终态 failed 而 docs/15 说保持待核实；载体 `waiting-user` 状态不可达；L0/L1 档位与 L1 写失败缺可观察结果。

### 5.2 宿主服务 / 门禁 / 文档 — P1=2，P2=11，P3=11

- **P1 冷历史回填在已安装受支持的 DSH 0.3.0-rc.3 上静默不执行** — `src/host/backfill.ts:283-285` 要求 `sessionProjectionCache.cachedSnapshot && coldSnapshot`，而当前安装的 `dsh-session-projection-cache` 只有 `checkpointRowsForHeader/checkpointRowsFor/write`（实测 dsh 版本 0.3.0-rc.3）；guard 直接 `return` 且无日志，旧/空闲会话不会补活动/时间线数据，热力图与 KPI 少算或长期无数据。`tests/host/backfill.spec.ts:156,180,...` 用自造旧 API 桩使测试全绿。
- **P1 >16KB 工具参数被截断成非法 JSON，文件活动整条丢失** — `src/host/fold.ts:1000-1001` 把 `argsRaw` 截到 16_384 字符，结果期 `src/shared/fileOps.ts:229,277` `parseCallArgs` 返回 null → `[]`；大文件 `write` 或 `edit`（old+new 合计 >16KB）的操作在文件活动卡中连 path 都不显示。应改为先解析并持久化派生字段（path/kind/added/removed）或显式保留 truncated 标记。
- **P2 构建会用 `clean:true` 删除已有 `lib/client.js`** — `tsdown.config.ts:250` host 配置 `clean: true`（client 是 `clean: false`，`:266`）；已 link 的 profile 上 host 构建先清空 lib，client 构建失败/中断就丢掉原本可用的客户端包，违反 AGENTS「已有 bundle 必须保留、仓库脚本不得删除它」。
- **P2 余额空串当 0** — `src/host/balance.ts:81-84` `Number('')`/`Number('   ')` 为 0，被当成有效金额参与求和，违反「unknown is never 0」；失败全部折叠为 `null` 且无日志，余额跨凭据的模块级 `inFlight` 也可能串账号。
- **P2 工具名原型链键** — `toolSources.ts:50`、`fileOps.ts:48`、`providers.ts:24` 用普通对象下标，`constructor`/`__proto__` 等工具名命中原型链函数，可导致投影 schema 校验失败/该会话推送缓存卡死；应改 `Object.hasOwn`/`Map`。
- **P2 其他**：`fold.ts:613` 只读 V4 `message.isError`，V3 `content[0].isError` 工具失败不置表面节点 `err`；`detail.ts:145-154` 冷会话 events 非数组或 getter 抛错时未释放 observation lease；`fold.ts:394,1522-1524` `systems` 无界增长；`worktree-warmup.ts:114-132` 同步 await 且只 SIGTERM（见 3.3 第 8 条）；`activity.ts` 与 `fold.ts` 的计费时段/seed/路由语义分叉。
- **P2 门禁**：`scripts/css-closure.mjs:174-176` 在没有 `lib/client.js` 时只记 note 跳过、仍退出 0，而 `package.json:68` 与 CI 都把 css-closure 放在 build 之前 → 全新 checkout/CI 永远不跑产物级闭包检查；`scripts/check-docs.mjs:18-36` 的 `REQUIRED_DOCS` 不含 docs/26、29、30、31，Action Card 主路径文档删除/断链/占位不会被门禁发现；`tests/edit/release-check.spec.ts:39-47` 的退出码/判定行断言是装饰性测试。
- **P3 文档漂移**：中英文 README `:39,184` 仍写「7 行决策表含严格模式」，`:186` 仍让用户选择严格模式/`.guard/worktrees` 路径；`:245` 写「本插件有意不调用 LLM/embedding」与 L2 评审/视觉取证/模型探活矛盾；`docs/12:150` 督导卡位置写成面板下方双击（实际输入框上方再点一次确认）；`:236` 仍称检查已退役的 docs/23/24 字符预算；README 8 个 GitHub 绝对链接指向已迁入 `docs/archive/` 的文档（404），`check-docs` 跳过 http 绝对链接；`CHANGELOG.md:5` 称 package.json 仍 0.10.0（实际 0.10.1）、0.10.0 空节 + 0.10.1 日期/README 发布口径矛盾（npm 实际发布状态未核实）；多处注释引用不存在的 `cost.ts`/`modelPrices.ts`/旧版本；`REDLINE_UTILITY_ROOTS` 在删面板根后需复核。

### 5.3 非 Action Card 客户端（面板/诊断/编辑器/时间线）— P1=1，P2=13，P3=4

- **P1 确认框「最终发送全文」手改被任何重预览覆盖** — `src/client/components/childCard.tsx:2087` `setFinalText(answer.value.prompt ?? '')` 无条件执行（在 220ms 防抖重预览后），手改全文被默认 `plan.prompt` 覆盖且无提示；`finalEdited`（`:2129`）只用于降级统计。违反 docs/19「确认框最终全文是唯一权威」。该文件正是拟退役的旧面板确认框。
- **P2 诊断客户端**：`redlineDiagnostics.ts:190-197` 的 trim 覆盖判据用 `edit.text.trim() !== ''`，与宿主 `src/shared/redline-drafts.ts:95-97` 的 `hasEditBody`（`text !== '' || reasoning !== ''`）不一致，思考文本编辑/空白编辑时宿主按编辑交付而卡片仍显示「本次不迁移」；`diagnostics.tsx:399` 确认框只按 sourceKey 匹配忽略 findingId，D02/D03 共享 sourceKey 时出现两个确认框并记错归属；`redlineDiagnostics.ts:227-246` 草稿变化后不重读/不标 stale；`:261-327` run 与 decide/clear 共用 generation，loading 中可点决定导致旧报告覆盖或永久 loading；`diagnostics.tsx:161,363-381` dismiss 只加标签不隐藏（与文案「只隐藏」不符）；`contextView.tsx:1787-1802` 默认 turn 粒度下诊断定位误报失败。
- **P2 草稿/编辑器**：`redlineDrafts.ts:85-86` `draft.list` 失败只存 `rowError({seq:-1})`，UI 只按行 seq 显示，用户看到「没有本地改动」；`:74-92` 切会话/关闭弹窗不复位 `busySeq`，新会话同 seq 行永久禁用；`redlineEdit.tsx:153-157` Cmd/Ctrl+Enter 不看 busy/blocked，可重复提交或在只读状态发请求（宿主随后会拒 turnOpen/notLive，但界面会产生虚假失败/重复请求）；`timelineSource.ts:224-236,170-178` 已有详情后连续失败 5 次静默陈旧且 `retry()` 在 detail 非空时直接 return；`:156-167,204-213` rev 重折（rev 下降）时旧在途回包被接受、不再重取新 rev。
- **P2 主题/样式**：`base.css:94-107`、`diagnostics.css:24-32` 用 `@media (prefers-color-scheme: dark)`，而宿主 DSH 主题由用户偏好写 `body[data-ds-dark-theme]`；用户深色偏好 + 浅色系统时出现浅色卡片 + 深色主题浅色文字不可读；测试 `diagnostics.spec.tsx:676-685` 把错误机制钉住。
- **P2 测试/门禁**：`vitest.config.ts:47` 明确 `client` lane 为 NOT a gate，`tests/client`（contextView/browser/contextModal/timelineSource/settings/i18n/placement/sidebar/command/index 及 `tests/client/components/*`）均不在 `pnpm verify`；`useDiagnostics`/`useRedlineDrafts` 无直接测试；`diagnostics.spec.tsx:427-448` 的「重复点击只写一次」只验证 disabled，未触及 inflight 守卫。
- **P3**：`settingsJump.ts:85-125` 的 `openPluginSettings` 无生产调用方；`contextView.tsx:2084` 把删除墓碑计入「已带入的本地改动」；`services.ts:552,619,727` 三个洞察导出无生产调用方；`diagnostics.css:107-112` 含 `.redline-plan-*` 与注释不符。

## 六、删除顶部「上下文批改」按钮调研（不影响 Action Card）

### 6.1 入口与现状

- 顶部按钮是 `src/client/index.ts:99-109` 的 `ctx.slots.inject('conversation.view', ...)` / `ctx.slots.register({ name:'conversation.view', id:'redline', order:20, label: () => t('tab') }, props => h(ContextView, props))`；`tab` 文案在中文 `src/client/i18n.ts:9`「上下文批改」/英文 `:823`「Context Redline」。不是已删除的 overview 入口（`index.ts:151-164` 注释显示 overview 已于 2026-10-05 删除）。
- 同一 `tab` 键还被右侧栏 tab（`sidebar.ts:78`）、`/redline` 弹窗标题（`contextModal.tsx:128`）、聊天动作跳转回退（`contextJump.tsx:75`）、侧栏 chip（`icon.tsx:62`）共用，不能误删 `tab` 键。
- 它打开 `ContextView`（`contextView.tsx:837`）：含督导状态卡、上下文浏览/编辑、诊断卡、旧确认框 `childCard.tsx`、统计/趋势/事件、升级门 `upgradeGate`，以及 `WorktreeMergeArea`/`WorktreeMissingNotice`（`:281-835`）。其他入口：右侧栏 tab、`/redline` slash 命令 + input overlay 弹窗（简化 modal，仅当前组成 + 上下文浏览器）、助手回复动作行跳转按钮（`index.ts:115-135`）。
- `docs/26` 已决定「面板下线、顶部按钮不再需要，能力由 Action Card 承载」，但明确本阶段只记录不执行，清单尚未落地。当前 `docs/26` §十七 的过渡边界仍保留旧面板确认框的 `supervisorEnforce` 严格模式勾选（`childCard.tsx:753,1329,1769-1774`），Action Card 已改为 `strictModeDecisionOf` 只读显示。

### 6.2 两种方案与工作量（静态估算）

| 方案 | 范围 | 估算 | 说明 |
| --- | --- | --- | --- |
| A 仅移除顶部按钮 | 删 `conversation.view` 注册；改 placement/defaultPlacement/settings/config/types/i18n/tests/namespace-contract/文档 | 约 0.5–1 人日，10–15 文件 | 右侧栏、`/redline`、聊天跳转仍在；持久化 `defaultPlacement:'tab'` 的用户会失去入口，必须迁移；不满足 docs/26「面板页面不再需要」 |
| B 顶部按钮 + 面板 UI 完整下线（推荐分阶段） | 先解耦共享件，再处理 L0 迁移/编辑/诊断能力去留，最后删除面板/弹窗/确认框/控制器与测试 | 约 5–10 人日，30–40+ 源/测文件（后端清理另计） | 必须先通过 Phase 0–2 的产品决策与解耦，Action Card 全程可保持绿色 |

### 6.3 Action Card 当前依赖（删除时必须保留 / 不可断）

- **Action Card 客户端不导入任何面板组件**：`handoffActionCard.tsx:39-64` 只导入共享 schema/permission/schedule/exam/strict-mode、`actionCardPrefs`、`handoffCardCollapse`、`cardScheduleView`、`i18n`、`redlineChannel` 的 `carrierModelsOf/carrierSessionModelOf/comparablePlanOfWire/preflight/preflightReportOf/readCarrierModels/readSupervisor`、`services` 的 `openSessionVia`；Action Card 注册在 `index.ts:188-211`，独立于 `watchPlacement`/sidebar/command/jump。
- **宿主独立注册**：`host/index.ts:68` 在任何投影/基线门之前调用 `registerSupervisedHandoffActionCard(ctx)`，`:72` 启动 `watchCardSchedules`；`redline-action-card.ts:713-729` 可选注入 `actionCards` 防御式注册；kind verbs 为 `preflight/launch/cancel-schedule`，固定走 `guard.prepare → anchor.plan → anchor.start`（L2 督导）。
- **共享宿主函数（只一套后端，不能随面板删）**：`redline-preflight-ops.ts`、`preflight-exam.ts`、`card-lint.ts`、`redline-guard-ops.ts`（`guardPreflightWithExam/guardPrepare/readSupervisor/previewMergedRun/applyMergedRun/cleanupMergedRun/resumeSupervisor/guardRollback`）、`redline-anchor-ops.ts`、`redline-carrier-ops.ts` 的 `readCarrierModels`、`redline-domain.ts`、`redline-card-schedule.ts`/`redline-card-schedule-store.ts`、`redline-action-card.ts`、`redline-channel.ts` 共享 OPS 与 `asRedlineCall` 信封。
- **共享 schema/模块**：`shared/redline-action-card.ts`、`redline-card-schedule.ts`、`redline-exam.ts`、`redline-strict-mode.ts`、`redline-permission.ts`、`redline-card-plan.ts`、`redline-scope.ts`、`redline-route.ts`、`redline-errors.ts`、`redline-guard-tier.ts`、`redline-supervisor.ts`、`redline-card-budget.ts`、`redline-json.ts`；`shared/redline-drafts.ts`/`redline-diagnostics.ts` 的后端部分（carrier/迁移仍用 `redline-carrier-ops.ts:89-90`、`redline-domain.ts`、`redline/manifest.ts`）。
- **Dock（保留）**：`index.ts:140-149` → `supervisorDock.tsx:100-406`，依赖 `supervisorStop.tsx`、`supervisorCompletion.tsx`、`WorktreeMergeArea`/`WorktreeMissingNotice`、`redlineChannel` 的 `readSupervisor/previewMerge/applyMerge/cleanupRun/resumeSupervisor/rollbackSupervisor`。docs/17:234 要求 Dock 与面板共用同一份 `supervisorStop.tsx`。
- **其它保留**：`settingsCard.tsx`/`settings.ts`/`viewkit.ts`/`format.ts`/`primitives.ts`/`services.ts` 共享导出（`ClientCtx/openSessionVia/openFileVia`）；`base.css` 的 `--redline-dlg-*`、`stats.css` 的 `redline-supervisor-dock*`/`guard-*`/`completion-*`、`handoffActionCard.css`、`settings.css`、`tailwind.css`；从 `childCard.css:176-182` 抽出的 `redline-confirm-btn*`；`goal-supervisor/*`、`mirror.ts`、`redline-carrier*` 回传/恢复、`handoff-skill.ts`、`execution-skill.ts`、`cli/guard-card-lint.ts`；`lib/client.js` 文件本身（存在的 bundle 必须保留，后续由授权构建更新，不得删）。

### 6.4 朴素删除会破坏的共享耦合（必须先解耦）

1. `supervisorDock.tsx:31` 从 `./contextView` 导入 `WorktreeMergeArea`、`WorktreeMissingNotice`；直接删 `contextView.tsx` 会让 Dock 编译失败或失去合并/清理唯一 UI 入口（`docs/26` §二十二 Q12 要求只有显式 `guard.cleanup` 才清理，不能丢入口）。需抽到独立 `worktreeMerge.tsx`，`contextView` 过渡期 re-export。
2. `supervisorStop.tsx:157` 使用 `redline-confirm-btn redline-confirm-btn-ok`，这些类只在 `childCard.css:176-182` 定义；删 `childCard.css` 会丢样式并可能触发 `css-closure`。需先迁到共享 CSS。
3. `viewkit.ts:5` 从 `events.tsx:27` 导入 `makeEventText`；删 `events.tsx` 会让 Dock/设置卡依赖的 `makeViewKit` 断裂。需抽出 `eventText.ts`。
4. `redlineChannel.ts` 不能整文件删除：Action Card/Dock 依赖上列函数与类型；面板独有方法可最后删除或拆出 `panelChannel.ts` 过渡。
5. `tsdown.config.ts:110` 的 `REDLINE_UTILITY_ROOTS = ['.redline-root', '.redline-modal-backdrop', '.redline-jump']` 只覆盖面板根；删面板根后要复核保留组件（如 `settingsCard.tsx:52` 的 Tailwind 类）是否仍有工具类作用域。`base.css:268-283` 的宿主隐藏规则随面板删除变死代码，但 `base.css` 中令牌仍被保留组件使用，不能整文件删。
6. `scripts/namespace-contract.mjs:280,296,341-360` 当前强制 `index.ts` 有 `id:'redline'`、`/redline` 和 `tab`/`ov.entry`/`ov.title` 入口键；只删按钮不更新门禁，`pnpm verify` 的 `namespace-contract` 会红。`scripts/check-docs.mjs` 的 `REQUIRED_DOCS` 不含 docs/26/29/30/31；`i18n-orphans` 把 tests 也算引用者，删 UI 不改/删测试会留下死键或报错。
7. `defaultPlacement` 旧值 `'tab'`/`'all'`（`shared/types.ts:159`、`host/config.ts:96` 默认 `'all'`、`settings.ts:81,115`、`settingsCard.tsx:77-87`）：只删顶部 tab 后 `'tab'` 用户无任何入口；`viewFocus.ts:72-80`/`contextJump.tsx:75` 在侧栏不可用时调用 `activateContextTab(t('tab'))` 的回退会静默失效并残留 `pendingFocus`。需迁移语义（`'tab'` → `'sidebar'`）或随面板删 jump/设置行。
8. `i18n.ts:758,1552` 的 `handoff.unavailable` 仍让用户「打开上下文批改面板用确认框发车」，面板删除后必须改为不指向已删入口的兜底文案。

### 6.5 关键产品缺口（删除面板前必须决策）

- **L0 迁移尚无 Action Card 替代**：Action Card 只有 `SUPERVISED_HANDOFF_ACTION`，固定 `guard.prepare → anchor.plan → anchor.start` L2 路径；普通零历史迁移 L0 仍只有旧面板 `childCard.tsx`/`childSessions.ts` 的 `carrier.plan/carrier.start`。直接删 `childCard.tsx`/`carrier.plan/start` 会丢「把改好的上下文带进零历史普通会话」的能力。需决定：扩展 Action Card 承载 L0，或保留一个最小迁移入口。
- **上下文浏览/编辑、诊断、统计/趋势/事件** 只存在于面板/弹窗（`contextView.tsx`/`browser.tsx`/`diagnostics.tsx`/`contextModal.tsx`）；Action Card 无对应能力，docs/26 保留能力清单也没覆盖它们。需产品决定保留右侧栏/`/redline` 入口，或明确能力退役并同步 docs/19/12/README 与后端清理。
- 旧确认框 `supervisorEnforce` 严格模式开关应在面板退役时一并删（docs/26 §十七.2）；`handoff.unavailable` 文案同步；`defaultPlacement` 旧值迁移语义；面板独有 RPC op（`node.read`/`draft.*`/`diagnostic.*`/`child.*`/`carrier.plan/start/list`/`guard.repo`/`guard.switch/breathe` 等）是保留兼容壳一个发布周期还是确认旧 bundle 退役后删除。
- 本次发现的 `previousPlan` 协议解析有两份独立实现（宿主 `redline-action-card.ts:307-309` 的 `previousPlanOf` 与客户端 `redlineChannel.ts:1558-1597` 的 `comparablePlanOfWire`，包括宿主重复调用两次）— 删除/重构时应收口到 `shared/redline-action-card.ts` 一份并保留 K1–K10 对比测试。

### 6.6 分阶段任务拆解（实施阶段使用；本轮只调研未执行）

| 阶段 | 目标与范围 | 验收探针（预期退出码 0） | 风险/回滚 |
| --- | --- | --- | --- |
| Phase 0 产品决策与基线 | 确定方案 A/B；决定 L0 迁移、编辑/诊断、侧栏/`/redline`/jump 去留、`defaultPlacement` 迁移、旧严格模式开关；记录 HEAD | 基线保留回归：`./node_modules/.bin/vitest run tests/client-ui/handoff-action-card.spec.tsx tests/client-ui/supervisor-dock.spec.tsx tests/client-ui/worktree-merge-ui.spec.tsx tests/channel/redline-action-card-host.spec.ts tests/channel/card-schedule-host.spec.ts` | 无代码改动 |
| Phase 1 解耦共享件（无行为变化） | 新建 `worktreeMerge.tsx` 迁出 `WorktreeMergeArea`/`WorktreeMissingNotice`/类型/辅助，`supervisorDock.tsx` 改导入；抽 `makeEventText` 出 `events.tsx`；把 `redline-confirm-btn*` 从 `childCard.css` 移到共享 CSS；保留 `redlineChannel.ts` 共享函数与 Action Card/Dock/设置导出；收口 `previousPlan` 解析 | `vitest run tests/client-ui/worktree-merge-ui.spec.tsx tests/client-ui/supervisor-dock.spec.tsx tests/client-ui/supervisor-stop.spec.tsx tests/client-ui/supervisor-completion.spec.tsx tests/client/components/settingsCard.spec.ts`；`pnpm run typecheck`；`node scripts/css-closure.mjs`；确认 `supervisorDock.tsx` 不再导入 `contextView` | 抽组件保留 `useEscapeClose`/请求代次/合并状态；回滚仅恢复导入与样式文件 |
| Phase 2 迁移/退役旧能力 | 决定并实现 L0 迁移承载（扩展 Action Card 或保留最小入口）；决定编辑/诊断/浏览入口；删旧确认框 `supervisorEnforce` 及载荷；更新 `handoff.unavailable` 中英文 | `vitest run tests/client-ui/child-card.spec.ts tests/client-ui/handoff-action-card.spec.tsx tests/channel/strict-mode-decision.spec.ts tests/channel/action-card-carry-in.spec.ts tests/channel/guard-preflight.spec.ts tests/channel/preflight-exam.spec.ts` | 未完成 L0 替代前绝不删 `childCard.tsx`/`carrier.plan/start`；回滚恢复原文件/文案 |
| Phase 3 移除顶部按钮（方案 A 可在此收口） | 移除 `index.ts:99-109` 的 `conversation.view` 注册；`watchPlacement` 去 tab 分支或把 `'tab'` 迁移为 `'sidebar'`；同步 `settingsCard`/`settings`/`host/config`/`shared/types`/`viewFocus`/`contextJump`/`scripts/namespace-contract.mjs:280,341-360`；更新 `tests/client/index.spec.ts`/placement/sidebar/contextJump/viewFocus/settingsCard 断言与 docs/26/docs/12/README | `vitest run tests/client/index.spec.ts tests/client/placement.spec.ts tests/client/sidebar.spec.ts tests/client/components/contextJump.spec.ts tests/client/viewFocus.spec.ts tests/client/components/settingsCard.spec.ts`；`node scripts/namespace-contract.mjs`；`node scripts/i18n-orphans.mjs`；`node scripts/check-docs.mjs`；`pnpm run typecheck`；Action Card 回归 `vitest run tests/client-ui/handoff-action-card.spec.tsx tests/client-ui/card-schedule-ui.spec.tsx` | `defaultPlacement:'tab'` 老用户无入口；namespace 门禁红；回滚恢复注册与门禁；`tab` 键若仍被侧栏/弹窗共用不得删除 |
| Phase 4 删除面板 UI（方案 B） | 删除 A 类面板组件/控制器/样式/测试：`contextView`（抽共享后）、`childCard`、`browser`、`redlineEdit`、`diagnostics`、`contextModal`、`contextJump`、`currentComposition`、`trendChart`、`requestDetail`、`events`（仅 makeEventList）、`statsContext`、`stackedBar`、`detailNote`、`upgradeGate`、`errorBoundary`、`nodes`、`images`、`richText`、`fetchOnMiss`；`redlineDrafts`/`redlineDiagnostics`/`childSessions`/`command`/`modalStore`/`sidebar`/`placement`/`surfaceVisibility`/`viewFocus`/`ids`/`revealScroll`/`dockMeasure`/`overscroll`；仅删面板专用 CSS；`index.ts` 去掉 watchPlacement/sidebar/command/modal/jump/historyFaces 注册，保留 locale/viewkit/actionCards/supervisorDock/设置卡；`redlineChannel.ts` 删/拆面板专用方法；`i18n.ts` 按 `node scripts/i18n-orphans.mjs --verbose` 清死键；tsdown roots 复核；同步删除/改写面板测试 | `pnpm run typecheck`；`pnpm run lint`；`node scripts/check-docs.mjs`；`node scripts/namespace-contract.mjs`；`node scripts/css-closure.mjs`；`node scripts/i18n-orphans.mjs`；Action Card/Dock/merge 回归 `vitest run tests/client-ui/handoff-action-card.spec.tsx tests/client-ui/card-schedule-ui.spec.tsx tests/client-ui/supervisor-dock.spec.tsx tests/client-ui/supervisor-stop.spec.tsx tests/client-ui/supervisor-completion.spec.tsx tests/client-ui/worktree-merge-ui.spec.tsx tests/client/components/settingsCard.spec.ts`；宿主回归 `vitest run tests/channel/redline-action-card-host.spec.ts tests/channel/action-card-carry-in.spec.ts tests/channel/card-schedule-host.spec.ts tests/channel/guard-preflight.spec.ts tests/channel/preflight-exam.spec.ts tests/channel/carrier-session-model.spec.ts tests/channel/goal-supervisor-*.spec.ts`；收口 `pnpm verify`（并按需 `pnpm run build`、`bash scripts/verify-carryin.sh`） | 误删共享 CSS/事件文案/services 导出/`redlineChannel` 函数会断 Action Card/Dock；Tailwind 根收缩致设置卡丢样式；回滚整阶段提交 |
| Phase 5 可选后端清理/兼容壳 | 评估并处理面板独有 RPC op（`redline-channel.ts` OPS 表、`redline-draft-ops.ts`/`redline-diagnostic-ops.ts` 仅删接线、`carrier.plan/start` 等）；保留 `guard.preflight/prepare`、`anchor.plan/start`、`carrier.models`、`guard.supervisor/merge/cleanup/continue/rollback` 与共享引擎 | 更新后的 `tests/channel/redline-route.spec.ts`/`redline-ops.spec.ts` 与 Action Card/Dock 回归；`pnpm verify` | 旧浏览器 bundle 仍可能调用已删 op（`unknown redline op`）；至少保留兼容壳一个发布周期；回滚恢复 OPS 表项 |

## 七、建议的执行顺序（若后续开修复批次）

1. **先修 Action Card 可信度 P1**：评审 insufficient 不得写 completed/解锁合并（最高优先）；宿主 act exam 红灯拦截与错误阶段；自动预检同一份 plan（goal/editedProbes/worktree/kind）与重置 bug；返工后重跑探针/审计；最终 override 持久化；清理 porcelain 严格解析复用 `dirtyPathsStrict`。每条按 TDD：先写会红的测试，再改最小实现，再变异验证。
2. **再修执行健壮性 P2**：launching 持久化 runId + 启动对账 + per-card 单飞锁；定时 firing 不可取消/幂等重试/卡片终态落盘；返工提交失败计数与熔断、先提交后清态；审阅结果 CAS 合并；goal 武装结果上抛；warmup 非阻塞与 SIGKILL；清理幂等入口。
3. **前期调研与 CLI 同源**：`--json-card` 复用 `preflightPlanCheck`/carryIn 来源/落点/大小写检查；`--card` 与技能口径统一（要么跑体检要么明说旧路径）；技能模板/示例/矩阵/验收数组规则修正；决定 `redline-research`/docs/28/四类清单/dryRun 是接入还是降级文档；上一张卡对比纳入 acceptance/costEstimate/kind。
4. **其余功能 P1**：诊断改取同一切面的 current surface（用 `currentSurfaceEvents` 或 `readSurface` 并核对 cursor），同步修 docs/19 §4.3 与测试夹具；anchor.start 透传 guardTier 并严格校验档位组合；backfill 适配 DSH 0.3.0-rc.3 的 `checkpointRowsForHeader/getProjectionsFromCache` 等真实服务并加日志；fold 不再截断 JSON，改存派生字段；tsdown 不再 clean 掉 `lib/client.js`；CSS 闭包移到 build 后并缺产物失败；确认框最终全文不被重预览覆盖（或随面板退役）。
5. **最后执行面板清理**：按 6.6 Phase 0→5，先做产品决策与解耦，再删按钮/面板；Action Card 与 Dock 回归全程保持绿色。

## 八、只看这一列

| 只看这一列 |
| --- |
| 结论一：Action Card 顺利路径能走通，但不能承诺一次完成——出卡/预检/执行/评审有 9 个直接相关 P1（宿主不看 exam 红、自动预检漏 goal/不读当前控件、编辑被重置、CLI 与宿主体检不同源、insufficient 照常 completed、返工不重跑探针、最终验收放行无效、清理路径解析吃字符）。 |
| 结论二：最终验收评审不可用（insufficient）仍 completed 并可合并是最高风险 fail-open（最终验收建议按 P0 级对待）；持续改进只有「最多 5 轮功能缺陷自动返工」的骨架，运行期不存在 P0–P3 分级归零，返工自验靠提示词，且提交持续失败可无限循环。 |
| 结论三：删除顶部「上下文批改」按钮本身约 0.5–1 人日；若连面板 UI 一起下线约 5–10 人日且必须先解耦 Dock（import contextView）、共享 CSS、events.makeEventText、redlineChannel 共享函数与 namespace 门禁。 |
| 结论四：当前 Action Card 只承载 L2 督导发车，L0 迁移与上下文编辑/诊断/浏览界面仍在旧面板；未承载或保留最小入口前不能直接删 childCard/carrier.plan/start。 |
| 结论五：本轮只读审查+调研，未改生产代码；基线测试 26/26 + 53/53 通过但拦不住上述缺陷；完整分阶段任务与探针见前文第六、七节。 |

## 附：子任务与证据来源

- Timeline：tree=`tree-ef40f0e727237f11`；任务：preflight-review、execution-review、card-ui-review、core-redline-review、host-services-review、core-client-review、button-removal-research、final-verification。
- 7 份审查子代理报告 + 最终验收子代理报告（fresh 上下文，当前模型 `dim-oauth/deepseek-v4.1-flash`，effort=high）；主会话对每条 P1 与关键 P2 做了代码抽查；最终验收子代理逐组复核并修正了 psql 示例、清理非 force 后果等表述。
- 审查开始时仓库干净，未提交/推送/发布/重启任何服务；未修改源码或配置。