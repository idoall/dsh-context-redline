# 长任务督导（Goal Supervisor）v2 参考

> [!NOTE]
> **参考文档，非运行期约束。** 运行期只认两样东西：本次 run 冻结的目标卡，以及
> `${runDir}/tasks.json`。本文与代码不一致时，以代码为准。
> 历史设计（含已废除的 8 KB 判官压缩阶梯、3 步工具限制、2400 B 锚点上限、旁路评估）
> 保存在 [docs/archive/17-goal-supervisor-design-history.md](<archive/17-goal-supervisor-design-history.md>)。

## 1. 一个 run 的构成

| 位置 | 角色 |
| --- | --- |
| `${runDir}/tasks.json` | **唯一机器真相源**：目标卡三字段、目标哈希、任务表、探针结果、验收结论 |
| `${runDir}/state.jsonl` | 只追加的审计流水（任务开始/完成、探针、验收、导航、审阅、提交、回滚、处置溯源） |
| `${runDir}/run.json` | 挂载与镜像元数据（sessionId、phase、worktree、mirror） |
| `${runDir}/TASKS.md` | `tasks.json` 的人读渲染，永不回读 |
| `${runDir}/tasks/<ID>/notes.md` | 自由记录的笔记，**不参与判定** |
| `${runDir}/tasks/<ID>/evidence/` | 探针与冒烟命令的真实输出文件 |
| `${runDir}/review/round-<n>.md` | 里程碑 / 最终收口的审阅报告 |

仓库内新 run 默认把台账写到插件数据目录；`workspace-ignored`（`.guard/runs/<id>`）与
`legacy-docs`（`docs/guard/<id>`）仍可读，历史 run 不会失效。

## 2. 注入：一张冻结卡 + 一条导航

- **冻结卡**（目标 / 验收 / 纪律）以 `systemPrompt.section` 注入一次，全文逐字、不截断、
  全程字节不变。它是 provider 前缀缓存可复用的部分。
- **导航消息**只在两个时刻追加到会话末尾：当前任务切换、确定性验收打回。内容只有
  任务 ID、下一步指引与文件路径指针，不复述冻结卡、不复制大段内容。
  证据指针**从任务自己的验收声明派生**（与验收器、卡片预检共用同一份判据 `src/shared/redline-acceptance-paths.ts`）：验收点名
  `evidence/<主题>/<任务>/report.json`，导航就指 `evidence/<主题>/<任务>/`；一条都没点名
  时明说「不需要额外造证据」，绝不编一个目录。验收点名的名字能在写域里解析到一个文件时，
  导航不指向仓库根目录——那是执行者照做就越界的那条路。托管说明写明主会话只做规划 / 分派 / 审查 /
  笔记 / 扩域申请，不改业务代码、不跑命令。
- 宿主 `<goal_round>` 续轮提示保持字节不变，只在其后追加一条**静态**托管说明
  （纠正「自行调用 `update_goal(complete)`」），因此每轮字节一致。
- 若在途任务声明了探针，导航把**冻结探针命令**逐条列出（命令来自发车时的
  `probes/<任务>.json`，单任务一条、并行每条任务一行；非命令型探针只给 id 指针）。
  「下一步」要求派发时把本任务验收与这些命令原话一并交给子会话，让它在**当前回合内**
  跑完探针与关键自测、同一轮里改到自验全过再交差；只有人类决策 / 权限 / 探针本身坏了
  才算真阻塞。笔记提示同时写明按「本轮假设 / 实测证据 / 差距分析 / 下轮调整」四行滚动
  记录迭代账本。`humanOnly` 打回的「下一步」逐字不变，绝不叫子会话去补。

历史做法（每步通过 `systemPrompt.context` 重发一份随时变化的动态状态块）已删除：它每步
改写前缀、破坏缓存，且推理时并无新信息。

## 3. 任务级验收：六条确定性检查

插件自己跑、自己判，**不调用任何模型**：

1. 改动未越出本任务声明的 `scope`（同批兄弟任务、未开始的后续任务、回滚残留按各自规则豁免）；
2. 验收项里点名的证据文件**存在且非空**（删除类条目不做存在性要求；一条验收里的多个路径都要查到）。
   判定**只看写域、不看动词**：名字能解析到写域里的文件（同名唯一，或写域目录 + 相对路径）就查**那个文件**
   ——`app-shell.tsx` 指的是 `apps/web/app/app-shell.tsx`，不会去仓库根目录找同名幻影；解析不到才回到
   “运行目录 / 仓库根目录”的历史口径。命令参数（`find … -name page.tsx`）不是欠下的证据；
3. 配置的探针全部由插件判定为通过：本轮执行或沿用的最近一次结果退出码为 0（工作区没变的重复审计沿用上一轮结论，不重跑）；
4. 目标卡声明的项目级冒烟命令（如有）退出码为 0；
5. 冻结卡哈希未变（创建时把原始任务表一并入账，复算同一哈希）；
6. 本任务在 `evidence/` 之外至少留下一条真实改动；声明 `kind:'docs'` 的任务，每一处改动只能是 `.md` 文件或落在 `evidence/` 里（不是只挡 `src/**`、`tests/**` 两层目录）
   （一处也没改的任务不在这里判红：收尾 / 重试把文件恢复成 HEAD 内容时 diff 为空，判定权归探针与验收文件）。

`kind:'experiment'`（实验/调优）不放松任何一条：它只把效率熔断阈值放宽到 4 轮，
并要求卡片里至少声明一条探针（与 `refactor` 同一条判定、同一份纯函数），否则
「这一轮更好」没有任何东西能证明。

六条都过才 `DONE`：先写台账、再按任务 scope 提交、打 `guard/<run-id>/<task>` 检查点。
任一不过则任务保持 `IN_PROGRESS`，并把「哪一条、缺什么」写进 `lastAcceptance` 与
`state.jsonl`，同时追加一条导航消息。

## 4. 效率熔断（普通任务 2 轮、实验/调优 4 轮没有新东西）

一轮结束只看三类信号，任一出现即算有进展：

1. 工作区/提交 diff 的内容指纹变了（`changeHash`）；
2. 出现新的证据内容（探针证据与验收点名的证据都按**内容指纹**）：往同一个验收证据
   文件里写进新一轮实测数据算进展，原地重复写相同内容不算；
3. 出现新的命令执行记录（`probeId:result` / `smoke:result`）。

- 第一轮没有信号记 1 连击；连续 `progressFuseLimitOf(task.kind)` 轮都没有 → 任务
  `BLOCKED`，运行在 `settle` 里写成 `blocked`，并追加 `stall.paused` 事件；
  普通任务阈值 `PROGRESS_FUSE_LIMIT = 2`，`kind:'experiment'` 阈值
  `EXPERIMENT_PROGRESS_FUSE_LIMIT = 4`（多轮对比调参的正常形态，不被 2 轮预算拦腰截断）；
- 任意一轮有一类新信号 → 连击归零。
- 只改 `notes.md` **不是**逃生通道：台账目录既不在工作区 diff 里，也不在证据集合里，
  写多少笔记都不会重置连击；续命只能靠新的证据内容、新的命令结果或真实代码改动。

它不是「尝试次数上限」，也不是「多久没说话」：正常开发和调试永远不会触发。
旧的 `STALL_LIMIT` 只作为 `PROGRESS_FUSE_LIMIT` 的别名保留；旧语义（diff 哈希 +
探针结果连续 3 轮完全不变）已经迁移到 `progress.ts` 的三类信号，代码里没有第二套判定。

## 5. 里程碑与最终收口：强模型验收

- 每完成 `milestoneEvery` 个任务触发一次里程碑审阅；整次 run 的最后一批评审若不是整除
  里程碑，则在写下 `completed` **之前**强制补一次「最终收口」验收。
- 验收模型**可以自己查证**：`read_file_range`、`search_in_scope`、`read_probe_log`、
  `read_git_diff(taskId)`。**没有步数、行数、字节或命中数上限**，唯一的界是进程超时
  （单步静默超时 + 整次调用墙钟）。越界路径、敏感文件（`.env`、私钥等，含改名两端）与
  二进制一律硬拒。
- 提示词要求站在**用户 / 产品经理**视角对照目标卡挑刺：哪里只是测试凑绿、哪里用户实际
  用不了、漏了哪些异常输入 / 兼容性 / 关键交互。审阅模型不可用或无法解析时一律
  `insufficient`，绝不降级成 `pass`。
- 审阅 `fail` 且属真实功能缺陷 → 进入**有界自动返工**：运行保持 `active`，已完成
  批次的任务写域临时开放，把 `review/round-<n>.md` 与点名缺陷注入会话，下一回合结束
  重审同一轮；同一轮连续 5 次仍未通过才落为里程碑阻塞等人处理。只有流程 / 文档口径问题记为
  `advisory`，不阻断。
- 周期里程碑只验收本批已完成任务；未开始的后续任务作为 `pending_tasks` 随 MATERIAL
  交给审阅者，明确不算本批缺陷。最终收口（没有 `pending_tasks`）才按整张目标卡终验。
- 恢复路径（重启后 `settle` / 无任务可跑）同样要过这道门：以 `state.jsonl` 顺序为准，
  `task.done` / `task.reopened` 会重置「已审阅」状态，最终收口与周期审阅的轮次号互不混用，
  失败记录不能被当成通过。

## 6. 扩域申请：落盘即审批

子会话对台账没有写权，扩范围只能由主会话写 `requests/<名字>.json`。申请文件一落盘就触发
确定性审批（`processScopeRequests`），**不等**子会话退出：任务切换与验收审计在子会话运行
期间会被跳过，如果审批也排在那条路径上，双方就会互等。批准结果立刻写回 `tasks.json` 并记
`scope.approved` 事件，主会话收到一条人话通知；子会话护栏通过同进程的台账发布序列**同步**
读到新范围，下一次工具调用即放行，不再有 1 秒旧快照误拦。读不懂的申请文件（缺字段、格式错、
路径非法）不会静默丢弃：它带着明确原因记进 `state.jsonl`，并把「最小合法格式」（与校验共用
同一份常量）注入给主会话。

扫描要区分三种文件，不能一律当成坏文件：

- **待审批**：`status: "pending"` 且 `taskId` 是当前在跑的任务，才进入审批；
- **跳过**：已经有结论的（`approved` / `rejected`，写回的就是同一个文件，自动适配审计也写
  `approved`），以及属于本次 run 里**其他**合法任务的申请（并行或历史任务）——它们既不是本
  任务的申请，也不是错误，静默跳过，不重复审批、不报错；
- **非法**：真正读不懂的（坏 JSON、缺字段、未知 `status`、完全不属于本次 run 的 `taskId`、
  非法路径）才记 `setup.failed` 并注入原因。

转人工审批的申请（敏感路径、整仓通配、与并行任务 scope 相交、本任务已扩域三次）同样会被扫描
到：主会话收到一条「已转人工审批，等待人工确认」的通知，其中点名哪条任务、哪些路径、为什么
要人点头；同一条申请只提醒一次，人的决定落盘后自然不再命中。

## 7. 续跑、暂停与人工介入

- 存在未完成任务时，由宿主 goal 驱动下一轮；全部 `DONE` 且过完收口验收才 `completed`，
  之后工具守卫退场，会话回到普通对话（用户的新需求不受影响）。
- **重启即暂停**：进程恢复 / 会话重开后不自动续跑，等用户点「继续运行」或明确指令。
 - **重启即暂停**：这里说的“重启”只认**宿主进程代次**（`run.json.bootId`）：同一个进程里
  会话被重开（打开会话、回收后重建、插件热重载）只是重建 agent，不算重启——把 goal 重新
  武装即可，绝不把运行停掉；换了进程才暂停。老台账没有 `bootId`，按重启处理一次并补上。
  反过来，**已经暂停**的 run 不会因为重建而自动恢复：暂停的解除只走下面两条入口。
 - **两条等价的恢复入口**：SupervisorDock 上的「继续运行」（`guard.continue`）与会话里发一条消息
   （`reviveRunFromConversation`：新回合触发；插件的导航用 `inject`，而 `inject` 不唤醒会话，所以
   新回合只可能来自人）。两者走同一条转换；能解除的是 `paused` 与**任务级** `blocked`
   （停顿熔断、任务被判阻塞），**里程碑/最终验收阻塞**（自动返工次数已用尽）仍必须显式放行——那是人的决定，一句消息不能替代。
  暂停是**一次台账提交**，而不是一个孤立事件：`tasks.json.status` 从 `active` 改成 `paused`、
  `run.json.phase` 改成 `paused`、同一次提交里追加 `run.paused`，`TASKS.md` 随之渲染成
  「状态：paused」。用户点「继续运行」时反向写成 `active` / `running` 并追加 `run.resumed`。
  只写 `run.paused` 而不动台账是过去的状态不一致：磁盘上三处还写着「进行中」，只有会话卡
  知道真相；任何新入口都必须走同一对函数（`pauseRunOf` / `resumeRunOf`）。
- 实现缺陷的 `fail` 先自动返工（最多 5 次）；次数用尽后仍 `fail` 的里程碑门禁只能由用户显式放行。
- 督导会话内**禁止提问工具**（`ask_user_question` / `elicitation` / `request_user_input`）：
  必须基于现有证据推进；确实阻塞就把原因写进任务笔记并停下。

### 7.1 谁能把运行改成「暂停 / 阻塞」

`run.status` 只有四个值：`active` / `paused` / `completed` / `blocked`。目前有五个入口会把它从「进行中」
推开，**恢复者的身份不同，不能混成一条规则**：

| # | 入口 | 判据 | 写到 | 恢复者 |
| --- | --- | --- | --- | --- |
| 1 | 效率熔断 | 连续 `progressFuseLimitOf(kind)` 轮没有新改动 / 新证据内容 / 新命令记录（普通 2、experiment 4） | `blocked` | 人点「继续」或会话里说一句（先补一件真东西） |
| 2 | 等扩域批准 | 越界改动不能自动并入 | `blocked` | 人批准 / 拒绝 |
| 3 | 人工暂停 | SupervisorDock 或指令 | `paused` | 人点「继续」 |
 | 4 | 重启 | 换了宿主进程（`bootId` 变） | `paused`（台账 + `run.json.phase` + `run.paused`） | 人点「继续」或会话里说一句 |
| 5 | 卡被手改（**不写 `status`**） | 冻结卡哈希或探针种子对不上 | 只判红 + `humanOnly` 打回 | 发车人改卡或重建运行 |

第 5 条**故意不写 `status`**：它是「这一轮什么都别再干」的止血（不跑探针与冒烟、不自动扩域、不处理
扩域申请），不是「这次运行结束」。要把它升级成真停机，先定三件事：

1. **谁能把 `paused` 改回 `active`。** 现在「继续」是人的动作；若第 5 条也写 `paused` 而恢复仍要人，
   「改卡 → 自动恢复」就会变成一条绕过路径，所以恢复**必须保持为人**。
2. **暂停不等于停止调度。** 第 1 条的 `paused` 是「人尚未确认」，审计循环仍在；第 5 条要真停的是**调度**
   （本轮直接返回、不再排下一轮）——只写 `status` 而没有停调度等于什么都没做。
3. **两条暂停同时成立时谁赢。** 熔断与卡被改可能落在同一轮；必须收敛到**同一处写入、按优先级取一个原因**，
   不能两个地方各写一次。

## 8. 三个写域

| 域 | 内容 | 谁能写 |
| --- | --- | --- |
| A · 仓库内 | `src/`、`tests/`、`docs/<topic>/`、`evidence/<主题>/<任务ID>/` | 任务按自身 `scope` 写；持久证据随合并保留 |
| B · 运行台账 | `${runDir}` 全部内容 | 只有插件（与主会话的 `notes.md`）；子会话物理禁写 |
| C · 跨仓只读 | 外部仓库与参考实现 | 只读，写绝对路径并标注「只读参考」，不进 scope |

## 9. 已删除的机制（不要复活）

| 机制 | 为什么删 |
| --- | --- |
| 旁路评估 `side-eval.ts` | 每步一次旁路模型调用 + 提醒注入，制造噪音与卡顿，且与确定性验收重复 |
| 判官 8 KB payload 与 11 档压缩阶梯 | 靠截断换 token，逼出「insufficient 循环」；验收模型现在自己读磁盘 |
| `MAX_TOOL_STEPS = 3` | 证据没读完就被迫作答，等于逼模型猜 |
| `ANCHOR_BUDGET_BYTES` / `ANCHOR_PREFIX_BUDGET_BYTES` / `ROUND_OVERRIDE_BUDGET_BYTES` | 人造小上限；冻结卡全文注入 + 静态轮次说明不需要它们 |
| `notes.md` 的 `## 完成声明` 与 `claim.json` | 模型写一段仪式化文字换「通过」，既不证明产物、又反复重写；验收改为确定性检查 |
| 任务级模型判官 / 进展判官 | 任务级只做确定性核对；模型只在里程碑与收口出现 |
| `scripts/replay-guard.mjs`（M5 真实台账回放门禁）与 `tests/fixtures/guard-replay/` | 它回放的是旁路评估的证据/候选/判官管道；旁路评估删除后夹具与 `EVAL_INITIAL_PAYLOAD_BUDGET` 一起没了，门禁只剩「找不到入口」。回放守护的证据不变量现由确定性验收（点名文件非空 + `git status` 全量对账）承担 |

## 10. 已知边界

- `read_git_diff` 取 `baseCommit..HEAD`：后续任务改同一 `scope` 内文件时，会把后来的改动
  算进前一个任务的 diff。
- 单评估路由且无回退时，一次截断即 `insufficient`（不再做同路由降 effort 重试）。
- 超过 2 MB 的 `git diff` 整体拒绝而不是截断；需要时用 `read_file_range` 按文件读。
- 文本工具无法「看」图：截图只能给路径。开启视觉取证后，里程碑与最终收口会对「验收含视觉判据」
  或「产出截图」的任务调用独立的视觉取证模型（只观察、不给结论）；观察结果以 `visual.witness`
  事件落盘（SupervisorDock 据此计数），并通过 `visual_witnesses` 字段与 `- 视觉取证：` 摘要随 MATERIAL
  交给审阅者与裁决者。视觉验收没有可用取证时，插件自己把 `pass` 改判 `insufficient`，不靠提示词
  自觉；未开启视觉取证时完全不调用，也不会把视觉规则注入审阅提示词。

## 11. 运行期纪律：2 轮熔断 / 花费只提醒 / 硬上限默认关 / phase 语义

| 主题 | 代码 | 契约 |
| --- | --- | --- |
| 效率熔断 | `progress.ts` 的 `nextProgressOf` / `progressFuseLimitOf`；`loop.ts` 的 rejected 分支 | 一轮三类信号（改动 / 证据内容 / 命令）任一新增 = 有进展；第一轮没有信号记 1；连续达到该任务 kind 的阈值（普通 2、experiment 4）→ `blockTask` + `stall.paused`。旧 `STALL_LIMIT` 只是别名。 |
| 停机文案 | `runtime-copy.ts` | 熔断 / 尝试上限 / 普通阻塞 / 里程碑 / 花费上限都走 `StopCopy`，格式是「发生了什么 + 缺什么 + 下一步怎么办」；`state.jsonl` 的 `task.blocked.reason`、台账 `blocked.reason`、摘要 `blockedReason` 读同一句。`stopCopyProblemsOf` 是词表闸门，禁止「原地打转」「stall」「unknown」「spinning」。 |
| 花费只提醒 | `spend.ts` + `loop.ts` 的 `spendRoundOf` | 卡里写 `预估花费 N` / `预计成本 N` / `预算 N` 时，实际账单 token 超过 2 倍 → 台账 `spend.alert` + 一次 `spend.alert` 事件；运行继续，phase 不变。没有预估就不提醒。 |
| 硬上限默认关 | `spend.ts` 的 `spendPolicyOf` / `spendDecisionOf` | 只有 `最多花 N` / `花费上限 N` / `成本上限 N` 才产生 `limit`；没有写 → 永远不因花费停（10 倍也不停）。命中上限 → `status: blocked`、`goalBlockKind: 'spend-limit'`、`run.blocked`；`canResume` 拒绝普通「继续」。 |
| 花费读不到 | `billedTokensOfSession` | 读 `redlineTimeline.cost`；读不到 = `undefined`，不写 `spend`、不停机（未知不是 0）。 |
| phase 语义 | `run-phase.ts` 的 `phaseOfRunState`；`loop.ts` 的 `syncRunPhase`；`attach.ts` 的 `mountPhaseOf` / `nextRunPhase` | `run.json.phase` 在 run 级或任务级阻塞时为 `blocked`，恢复后回 `running`；`paused` / `completed` / `creating` / `aborted` / `setup-failed` 不被审计改写。`state.jsonl` 只追加，旧行不改写。 |

### 11.1 界面：停机与异常必须看得见

运行期纪律算得再对，只要界面上只剩「暂停/继续」，人仍然不知道发生了什么。客户端契约只有一条：
**读摘要字段，不复制判据，不另写文案**。

| 事实 | 摘要字段（唯一判据） | 卡片上的样子 |
| --- | --- | --- |
| 已停止 | `phase === 'blocked'` | 「已停止」区域：停在 `T2 · 标题`、为什么停（`task.blockedReason` → `blockedReason` → `spend.stopReason` 的第一句可用者）、怎么继续。一般停机的原因与下一步**逐字**来自宿主 `runtime-copy.ts` 的 `StopCopy`（客户端只在「下一步：」处换行）；摘要没有原因时说「宿主没有记录停机原因」，不编。里程碑阻塞且摘要带 `reviewReportPath` 时额外显示可点击的「查看审阅报告」按钮：经宿主文件打开器打开（`openFileVia`；宿主未提供时不给按钮）。 |
| 花费异常 | `spend.alert` | 一条警告：预估 vs 实际 + 「运行不会因为这条提醒停下」。客户端不拿 `estimate/actual` 自己算倍数。 |
| 子代理被销毁 | `subagentDisposed`（`true`，或未来直接给条数） | 一条警告：「有 N 个子代理被销毁，它们的会话已结束；台账里有调用栈」。宿主今天只知道「有」，此时不编造 N。 |

- 渲染点：会话输入框上方的 SupervisorDock（`supervisorDock.tsx`）通过 `supervisorStop.tsx` 渲染停机与异常；旧面板状态卡已于 2026-12-18 下线，不再有第二个渲染点。
- **SupervisorDock 是唯一督导操作面**：承载阻塞原因行（`supervisorControls.tsx` 的 `SupervisorBlockRow`）、执行/评估模型切换、长跑换气、通用继续与回退、`hostGoal` / 暂停与恢复提示、动作失败错误提示；并复用 `SupervisorCompletionSummaryView`、`WorktreeMergeArea` 展示任务完成汇总与完工合并确认。Dock 的动作入口服从 `mergeActionBus` 并发互斥与武装态清零，旧面板独有能力按 WP2 等价迁入。
- 这三种事实出现时 dock 自动展开一次；用户手动收起后不再抢焦点。
- **审阅停机的人话原因与人工选择**：里程碑 / 最终验收未通过时，宿主摘要额外带一个可选 `blockingReview`（轮次、本批任务、审阅人写下的 functional / process 发现、报告路径），从那次运行的审阅报告裁决段读取；`reviewBlockedCopyOf` 同时把 functional 缺陷的标题写进停机文案，不再只说「见 review/round-1.md」。会话输入框上方的停机卡片直接用这些发现说明「为什么没有通过」（不再显示「停在尚未开始的 T4」），并把两项人工选择放在卡片里：**回退并重开任务**（`guard.rollback`，重开最近完成的任务并修复）与**人工放行本轮**（`guard.continue` 带 `overrideMilestone: true`，跳过本次验收继续后面的任务）。两项都需要两次点击确认，执行中禁用，失败时保留宿主原因；未加载会话或本轮回合未结束时禁用并说明。非审阅停机（熔断、任务阻塞等）不显示这两个选择。旧宿主没有 `blockingReview` 时退回宿主 `StopCopy` 文案，但审阅阻塞仍给出这两个按钮；旧台账的摘要键集只在确实停在审阅闸门时增加。
- 旧摘要没有这些键 = 这三块都不画，卡片保持原历史渲染（`phase` 缺失时绝不按 `status` 猜「已停止」）。
- 回归：`tests/client-ui/supervisor-stop.spec.tsx` 的 P1–P6；宿主侧判据在 `tests/channel/goal-supervisor-runtime-discipline.spec.ts` 的 S1–S9。

### 完成汇总卡（`completionSummary`）

- 只在 `status === 'completed'` 且宿主具备会话读取能力时计算；旧宿主/旧摘要与非完成状态的摘要键集一字不增。`completedAt` 由 `finalizeCompletion` 写入，旧台账用 `updatedAt` 兜底。
- 口径：总耗时 = `completedAt - createdAt`（墙钟，并行子任务不累加）；Token 读取每个会话的 `redlineTimeline.cost`，把全部 provider / model / 计费时段的 `uncached`（输入）、`output`、`cacheRead`、`cacheWrite` 四桶相加，不计算价格。
- 会话范围：主会话 + `subagents.listDescendants` 的递归子会话，并与台账 `subagents` 的 `sessionId` 取并集去重；`listDescendants` 失败时回退台账。元数据优先取台账（name/purpose/startedAt/endedAt），否则取 catalog 的 label/name/createdAt；子任务耗时 = `(endedAt ?? completedAt) - (startedAt ?? catalog.createdAt)`，无起始时间则缺省。
- 读不到投影或 cost 不完整：该行 `tokensAvailable: false`、`complete: false`、`missingSessions` 列出会话 id，且该行不写伪造的 0；主任务读不到时汇总各 Token 字段缺省。
- 渲染：`supervisorDock.tsx` 展开正文使用 `supervisorCompletion.tsx`（`SupervisorCompletionSummaryView`）；旧面板状态卡已下线，不再共用第二个渲染点。旧摘要没有该键或宿主给出非法形状时整块不渲染。
- 回归：`tests/channel/goal-supervisor-completion-summary.spec.ts`、`tests/client-logic/supervisor-completion-summary.spec.ts`、`tests/client-ui/supervisor-completion.spec.tsx`。

## 12. 台账记录一切：子代理 / 销毁溯源 / 判定者

> 2026-12-12 14:40 的事故：宿主被看门狗重启，5 个在跑的子代理同一秒被 disposed，会话日志
> 只有一行 `turn/end · aborted · disposed`，台账上完全看不出它们存在过。这一节的三件事
> 都是为了让「发生过」在磁盘上留痕，而不是只活在会话日志或某个进程的内存里。

### 12.1 子代理（`tasks.json.subagents`）

- additive：旧台账没有这个字段，读成空数组；`TASKS.md` 不出现「## 子代理」一节，旧字节不变。
- 一行一条：`name`（宿主报的名字）、`purpose`（派发时的 `description`）、`status`
  （`running` / `settled` / `disposed`）、`sessionId`（有就记）、`startedAt` / `endedAt`、
  `conclusion`（子会话收口正文）、`evidencePaths`（从正文里**抽取**的路径，不验证是否存在）、
  `stopReason`（宿主报告的结束原因）。
- 名字只认宿主：`subagent/catalog.name`，或派发结果里的 `started subagent <name>`；宿主没给
  名字就不建条目，绝不按派发顺序猜一个。用途优先取 catalog 的 `label` —— 那本来就是宿主
  带着派发 `description` 写下的；老宿主没有 label 时才退回派发调用里记下的用途。
- 结论只取 `subagent-settled` 通知里的 closing message；取不到就说「未回传」，渲染时也
  说「未回传」，绝不编一句结论。
- 收口 → `settled`；进程内 `agent/disposed`（且父会话是本会话）→ `disposed`。已经收口的
  记录不会被降级：先正常结束、之后 agent 被回收，第一件事实更准确。
- 有界：最多 64 条，超出先丢最老的 `settled` / `disposed`。写入只经 `GuardStore.mutate`；
  审计保存自己的快照时，`subagents` 永远从锁内最新台账取（`mergeRuntimeConfig`），否则一次
  审计会把刚记下的子代理抹掉。
- 摘要：台账真的带 `subagents` 时才出现 `subagentCount`；有 `disposed` 记录时再出现
  `subagentDisposed: true`。旧台账的摘要键集不增长（N4 向后兼容门）。

### 12.2 销毁溯源（`state.jsonl` 的 `agent.disposed`）

- 触发：主督导会话**自己的** agent 被 disposed，且 `tasks.json.status = active`。暂停 /
  完成 / 阻塞之后的 disposed 不写（正常收尾噪音）。
- 事件字段：`at` / `runId` / `agentId` / `frames` / `trigger`。
- `frames`：`new Error().stack` 只留 `at ...` 行，**最多 20 帧、每帧 ≤200 字符**；不序列化
  整个 `Error`，事件保持小。
- `trigger`：栈里第一个不属于「本插件调度层 / cordis 事件总线 / `dsh-agent` 处置机制 /
  Node 内部」的帧，原样记录；找不到就是 `unknown`，不按时间或情绪猜一个人。
- 边界：这是**尽力**判断。插件监听器若先于 `agent/disposed` 被宿主卸载，这条事件就写不出
  来；它不改变任何处置行为，只是给下一次事故留一条能查的线。

### 12.3 判定者（`lastAcceptance.judgedBy` 与 `review.milestone.judgedBy`）

- 形状：`{ provider, model, effort?, path: 'primary' | 'fallback' }`；`effort` 只在显式指定时出现。
- 里程碑 / 最终收口把**做出结论的那条路由**写进 `review.milestone.judgedBy`：主判官作答 =
  `primary`，主判官不可用、回退模型接手 = `fallback`。裁决失败改由回退路由裁决时，判定者
  记的是回退路由，而不是发起那次评审的主路由。
- 任务级验收是确定性的（§3），当前没有模型参与，所以任务的 `lastAcceptance.judgedBy`
  通常**不存在** = 未记录；`judgeRecordLabel(undefined)` 返回「未记录」。任何读取都把
  「没有判定者记录」当成未记录，绝不当成一次通过。

## 13. 指令编号与取代关系

> 2026-12-12 的事故：一次长跑里同一会话被注入多轮互相矛盾的导航（换任务、打回、暂停恢复），
> 模型按旧指令继续干，人看不出哪条还有效。编号就是为这件事加的。

- **每一条督导指令都带编号**：导航消息与 `injectText` 发出的督导消息（解除暂停、继续运行、
  扩域结论）是同一类指令，共用一条序列；正文第一行固定是 `【第 N 条指令 · 取代之前所有】`。
- **编号来源只有一个**：`state.jsonl` 里**已落盘**的 `navigation.appended` 事件条数 + 1。
  注入时取号，并把逐字相同的消息写进同一事件（`reason: 'switch' | 'rejected' | 'notice'`，带 `seq`）。
- **为什么用磁盘计数，不用进程内计数器**：宿主重启后新进程没有任何历史；从 1 重新编号会让
  两条不同的指令都自称「第 1 条」，模型和人都不知哪条还有效。`state.jsonl` 只追加，数它就是数
  「已经说出去过多少条」；重启后的第一条自然是磁盘上的指令数 + 1。老台账没有这份流水就读成 0，
  第一条仍从 1 开始，不报错。
- **旧消息为什么不改**：会话日志与 `state.jsonl` 都只追加。第 N 条的正文用一句人话点名
  「此前第 1..N-1 条已被取代，本条是唯一有效的督导指令」，历史消息一字不动。作废是**新消息的
  声明**，不是对旧消息的修改；两处记录永远能逐字对上。
- **同一回合连发多条**：取号在注入前的同步调用里完成，按实际注入顺序连续编号，不重不跳；
  注入失败（会话收不了消息）不占号，也不写事件。
- **文案边界**：编号消息与停机文案共用同一张内部词表（`runtime-copy.ts` 的 `stopCopyProblemsOf`），
  不许出现「stall」「原地打转」「unknown」「spinning」。

## 14. 停机归因与只报告不询问

> 用户原话：停机只报告原因，**不问人**；要再来一版是用户说「重来」，不是系统来问。
> 体检漏项兜底：运行中理论上不该停；一旦停了，必须说清是**产品需求不完善**、
> **技术调研不完善**，还是**实现问题（正常返工）**。

判据只有一份：`src/host/goal-supervisor/attribution.ts` 的 `stopAttributionOf`（纯函数、
无 IO、确定性）。`runtime-copy.ts` 把它的 `line` 拼到每条停机文案末尾；`schema.ts` 只抄档位；
`status.ts` 只读回档位。任何第二套归类规则都算漂移。

| 归因 | 判定标准（先命中先算） | 文案短名 | 接着补什么 |
| --- | --- | --- | --- |
| 需求不完善 | 验收要的东西拿不到；产出不在写域；冻结卡不可满足；证据缺项；任务表不成形 | `requirement` / 「需求不完善」 | 回去改卡：把产出写进写域，或把做不到的验收改成做得到的，改完重新发车 |
| 技术调研不足 | 缺命令；接口不通；超时；配额/限流；凭据/权限缺失；工作树或检出不可用；预算口径没估准 | `research` / 「技术调研不足」 | 补进发车体检清单：发车前把环境、命令、凭据、权限与预算口径验一遍 |
| 实现问题（正常返工） | 尝试次数上限；目标漂移；效率熔断；探针红；编译错；审阅点名的功能缺陷 | `execution` / 「实现问题（正常返工）」 | 按原「下一步」继续改，不用改卡；不算停机缺陷 |
| 未判定 | 三条都不沾，或旧记录没有归因 | `unknown` / 「未判定」 | 不猜；先按原「下一步」处理，同类原因再出现时补成一条可判定规则 |

### 14.1 只报告，不询问

- 每条停机文案（熔断 / 尝试上限 / 普通阻塞 / 里程碑 / 花费上限）末尾固定一行：
  「这次停机属于：<短名>——<接着补什么>」。
- 文案只陈述事实与下一步，**不出现**「请确认」「请选择」「要不要」「是否继续」这类
  要求人当场回答的话；「由发车人确认……」只说明决定权在谁，不是提问。
- 是否再来一版由用户说「重来」或重新发车；系统不自动追问、不自动续跑。
- 词表闸门 `stopCopyProblemsOf` 继续生效：不许出现「原地打转」「stall」「unknown」「spinning」。

### 14.2 落盘与向后兼容

- 任务记录：`tasks.json` 的 `tasks[].blocked.attribution`；运行记录：`GuardState.attribution`；
  审计流水：`state.jsonl` 的 `task.blocked` / `run.blocked` 事件同名字段（additive）。
- 三处都只写四档字符串，整行文案已经在 `blocked.reason` / 事件 `reason` 末尾，不重复存。
- 旧台账 / 旧事件没有这个字段：`recordedAttributionOf` 一律读成 `unknown`，不抛错；
  SupervisorDock 摘要的 `attribution` 也照此兜底。旧台账的摘要键集在未阻塞时一字不增。
- 解除阻塞（人工继续 / 回滚重开 / 完成）时 `attribution` 与 `goalBlocked` 一起清掉；
  回滚若保留里程碑闸门，则两者一起保留，避免「有原因、没归因」的半截记录。

### 14.3 漏项补进发车体检清单

1. 停机文案给出「技术调研不足」时，把人话里的缺口原样记下来（缺哪条命令、哪个凭据、哪类接口）。
2. 发车前按 [docs/17 §7](17-goal-supervisor-design.md) 的续跑规则重看卡片；缺口属于环境的，
   补进发车体检清单（命令可用、凭据就位、工作树可用、预算口径、模型路由可答），
   属于卡本身的，按「需求不完善」回去改卡。
3. 同一条漏项第二次出现仍判「未判定」时，先补判据（`attribution.ts` 的一条规则），
   再谈别的自动化；不要靠提示词让执行者自己猜。
