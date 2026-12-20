# 发车前体检：8 项判据与发车双绿门

> 用途：发车前用**一套**判据回答「这张卡能不能发车」。判据只有一份
> （`src/shared/redline-exam.ts`），出卡预检、`guard.preflight`、发车入口与运行期读
> 的都是同一个版本常量与同一份指纹。本文只讲判法与红灯长什么样；规则是否被机器执行，
> 记在 [docs/27](27-rule-enforcement-table.md)。

## 一句话

体检 8 项，**有红不发车**；黄/灰只提醒，不阻塞。卡带着体检报告到发车口时，宿主先核对
「判据指纹一致」+「8 项无红」，两条都过才建运行目录。

## 8 项判法

| # | id | 判法（机器） | 红的样子 |
| --- | --- | --- | --- |
| 1 | `goal.readable` | 目标非空、至少 8 个字、卡上至少一条验收；短目标还要能指认对象（文件/命令/标识符/数字） | 「目标为空」「目标只有 3 个字」「没有任何验收」——目标不清就回去改目标，不换别的灯糊过去 |
| 2 | `acceptance.machine` | 每条验收按 `；` 与标点切句；每句要么含主观词（红），要么至少一个可复核锚点：反引号代码、路径、已知命令、退出码、带单位的数字（`375px`、`5 秒`、`2 条`、`1%`；中文数字的时间量 `十分钟` 同算）、文件名 | 「验收“页面体验流畅”只有主观描述“体验流畅”，机器判不了」；「验收“把界面改好”没有任何可复核的锚点」 |
| 3 | `scope.writable` | 验收点名要写的路径必须在该任务写域内；写域不能是整仓通配、`.git/`、或上级已是文件的路径 | 「任务 T1 的验收要求写入“evidence/x/r.md”，但它不在该任务的写域内（写域：src/**）」；「scope“a/b/”的上级 a 已经是文件」 |
| 4 | `deps.available` | 探针命令在 `probeEnv()` 的 PATH 里能解析、脚本/脚本名真实存在；已算过的模型探活结论一并归并（只归并，不重算） | 「在 probeEnv() 的 PATH 里找不到命令：xxx；该任务永远无法通过自己的探针」——补不齐就标「这张卡做不了」 |
| 5 | `human.steps` | 目标/验收/任务文本按分句扫确定性词表：发布、部署、上线、审批、点按钮/点确认、提 PR/MR、合并到 main、打 tag、人工确认/操作、deploy to production | 「“部署到生产并点确认”里有“部署”」——把这段拆出卡外，写成交接说明 |
| 6 | `probes.ran` | 默认**不真跑**（零副作用，记灰并写「未真跑」）；显式 `dryRun: true` 才逐条执行，单条 20s、整轮 60s 上限，退出码非 0 / 命令不存在 / 超时都判红 | 「探针 T1（node probe.mjs）退出码 1：boom」——跑不过就不发车 |
| 7 | `cost.estimate` | 卡上**必须**有预估花费字段（一句量级即可，如「约 20 万 tokens / 半天」，最长 200 字） | 「卡里没有预估花费」——**必须填**；等级是红（人判断值不值的前提）。它**不设上限、不影响发车预算**，但缺它不能发车、也不能定时创建 |
| 8 | `criteria.same-source` | 报告的 `version + fingerprint` 必须等于运行期常量；卡上自带指纹时同样比对 | 「卡上的判据指纹 abcd1234 与运行期 ef567890 不一致」——用当前版本重新体检 |

### 第 5 项的否定句规则（防误判）

- 先按分句切（`，,。；;、\n！!？?`），**否定只豁免它自己那一句**。
- 命中词前 6 个字内出现否定词（不 / 没 / 无 / 非 / 禁止 / 不得 / 不要 / 无需 / 不用 / 勿 /
  严禁 / 避免 / 不做 / 不含 / 免于 / 不必），且否定词与命中词之间没有另一个分句 → 豁免。
- 例：`不发布，仅本地验证` 绿；`禁止部署到生产` 绿；`不发布，但部署到测试环境` 里的
  `部署` 仍然红（否定不管下一句）。
- `发布说明` / `发布记录` / `发布日志` / `发布文档` 是文档名词，不是发版动作。

## 判据指纹与版本

- 版本常量：`REDLINE_EXAM_VERSION`（唯一一份）。
- 指纹：`examFingerprint()` 把「版本 + 8 项标题 + 第 2/5 项词表 + 阈值 + 落盘文件名」序列化后
  取内容哈希（与冻结卡同一个 `carrierContentFingerprint`），64 位十六进制。
- 卡上带的就是这个值。运行期再算一次：不一致 = 这张卡是按另一套判据出的，必须重新体检。

## 双绿门（发车入口）

`guard.prepare` 先看**这次发车来自哪里**，再看报告：

1. **卡片身份**：请求里带 `cardId`（Action Card 的真实字段，`guard.preflight` 早就在读它）
   = 这是一张卡的发车。此时`exam` **必填**；缺失直接拒绝，文案是
   `这张卡还没体检：先跑一次发车体检，8 项没有红灯才能发车`，且拒绝发生在
   `prepareGuardRun` 之前 —— 不建运行目录、不建台账、不建工作树。
   空串/全空白视同没带（老客户端的空值不算一张卡）；非字符串或超过 200 字是调用方的错。
2. `examReportOf` 严格读回：必须 8 项齐全、id 唯一、等级合法；读不懂 → 拒绝
   （少一项不等于绿）。
3. `examGateOf`：指纹/版本不一致 → 拒绝，文案形如
   `体检规则版本不一致（体检 1:abcd1234 / 运行 1:ef567890），请重新体检`；
   8 项有红 → 拒绝，点名是哪几项。
4. 只有全部通过，才走原有的 `prepareGuardRun`，报告随后落进运行目录。

**兼容**：不带卡片身份、也不带 `exam` 的老调用方一个字节都不走这里，发车行为与今天
逐字相同；也**不会**多写体检文件。带卡片身份的新路径必须带报告；带 `exam` 的旧调用方
仍然按上面的 2–4 条校验。`guard.preflight` 的回答恒定多一个 `exam` 字段（additive），
旧字段一个不动。

## 生产发车路径怎么带报告

当前客户端入口只有 **Action Card**：`src/client/index.ts` 只向 `actionCards` 注册
`dsh-context-redline:supervised-handoff` 卡片 body，并挂载 `SupervisorDock`；旧面板的
「新建带规则对话」/「迁移 L2」两个对话框已随 2026-12-18 旧面板下线删除，不再是发车路径。
幸存的发车路径如下：

| 路径 | 谁跑预检 | 谁把 `exam` 交给 `guard.prepare` |
| --- | --- | --- |
| Action Card 点击「预检并创建」 | 宿主 `redline-action-card` 的 `act` 在 `preflight` / `launch` 两个动词上都先跑 `guard.preflight`（带 `cardId`） | 同一个 `act` 里的 `createHandoffConversation`：带 `cardId` + 本轮 `exam` |
| Action Card 「预检并排期」/ 定时到点 | 点击排期那一刻宿主 `act` 的 `guard.preflight`（与点击发车同一段）；到点不再重跑 | `exam` 冻进排期记录的 `frozen.exam`，到点由 `fireCardSchedule` 原样读出并交给同一个 `createHandoffConversation`；缺报告或读不懂的老记录按「这张卡还没体检」拒绝 |
| 非 Action Card 的老调用方（脚本 / 旧版本集成） | 不跑 | 不带 `cardId`、不带 `exam`，历史行为不变（宿主兼容路径，不是当前界面入口） |

**定时创建是独立的一道门**：写排期记录之前先过同一道双绿门（`writeCardSchedule` 调
`scheduleExamRefusalOf`，后者调 `examGateOf`）——`exam` 有红（或缺报告）直接拒绝，**不落盘**，原因逐条列出红灯
`id`/标题/怎么改。这样红灯卡不会冻进记录等到点才失败（2026-12-16 的定时卡事故）。

**客户端顺序（Action Card）**：卡片挂载（记录尚无 `checks`）或编辑控件后，客户端按当前
plan 自动发一次只读 `guard.preflight`，把回答里的 `exam.items[].level` 与 `checks` 合并显示
（记录已有 `checks` 且未编辑时以记录为权威，不重跑）；它只用于展示，点击/排期时宿主 `act`
会自己再跑一次。有红灯就把主按钮禁用——同一个主按钮按模式分别是
「预检并创建」或「预检并排期」，红灯卡两个动作都不会发生——并在卡上逐条列出红/黄项
（标题 + 说明 + 一句怎么改）。预检 RPC 失败/超时/报告读不懂时显示错误与重试，并按
fail-closed 禁用主按钮；决策记录里的 `exam` 存在但读不懂（`examUnreadable`）、
`preflight-failed` 带错误、或需要自动预检但尚未完成/失败时同样禁用主按钮。无红灯才由按钮触发
`act('launch', …)`，宿主重新预检通过后进 `guard.prepare` 并带上本轮 `exam`。
成本量级在卡上有人工输入框：模型写进 `details.costEstimate` 的值作默认，人可以在
卡上补/改。成本输入有约 400ms 防抖：输入框自己立即回显，体检在**停顿后**才重算一次
（逐字触发会连发十几次 `guard.preflight`，每次都读盘、解析探针、跑依赖检查）；探针
编辑、worktree、权限勾选的时序不变。发车与定时载荷读点按钮那一刻的当前输入值
（人工值非空时优先，否则用卡里的），不会带防抖前的旧值。
客户端**不复制** 8 项词表、也不自己判红：它只读 `ExamReport.items[].level`，判据仍然只有
`src/shared/redline-exam.ts` 一份。

Action Card 的点击与排期都带 `proposal.cardId`，所以卡片身份是宿主硬门的分支键：
`guard.prepare` 见到 `cardId` 却没收 `exam` 就直接拒绝（「这张卡还没体检」），且拒绝发生在
`prepareGuardRun` 之前；收到 `exam` 还要 8 项齐全、指纹与版本同源、无红灯（`examGateOf`）。
定时到点也用同一个 `createHandoffConversation` 带 `cardId` + 冻结的 `exam`，不绕开双绿门。
历史上两个旧面板对话框没有 `cardId`，它们的发送逻辑与红灯禁用已删除；「带了 `exam` 就校验、
不带 `cardId` 也不带 `exam` 则保持历史行为」只作为宿主对脚本/旧版本调用的兼容路径保留，
不是界面路径，也不再是任何正式发车路径的兜底。

## 报告落盘

发车成功后，体检报告写进**运行目录**（`guard.prepare` 返回的 `root`：

- 插件数据布局：`<DSH home>/dsh-context-redline/runs/<runId>/`
- 历史布局：`docs/guard/<runId>/` 或 `.guard/runs/<runId>/`（取决于组合）

两个文件：

| 文件 | 读者 | 形状 |
| --- | --- | --- |
| `preflight.json` | 机器 | `{ version, fingerprint, ok, items: [{ id, level, title, detail, fix?, evidence? }] }`，`evidence` 固定字段：`path/paths/command/exitCode/match/output/skipped` |
| `preflight.md` | 人 | 中文，标题 + 版本/指纹/结论，然后每条一行：序号、结论（绿/黄/红/灰）、项目、说明、证据、怎么改 |

文件名常量是 `EXAM_REPORT_JSON` / `EXAM_REPORT_MD`（`src/shared/redline-exam.ts`），
测试与文档都从那里读，不各写一份。

## 同一份判据的四个入口

| 入口 | 读什么 | 结论 |
| --- | --- | --- |
| 自检 CLI（`cli/guard-card-lint`） | `--json-card`：JSON 语法 + `supervisedHandoffCardSchema`，再跑 `runExam`（输入按 `guard.preflight` 的同一份载荷行）与 `preflightPlanAuditOf`（引入来源可读性、落点 vs 基线/`--base`、本机大小写语义、写域/依赖/验收越界）；`--card` 旧 Markdown 卡可选兼容路径只验正文/预算/探针/产品场景矩阵，不跑体检 8 项 | 与发车预检同源（同一组纯函数与 `runExam` / `preflightPlanAuditOf`，不是第二套规则）；红退出 1；黄逐条 `⚠` 提醒、退出 0（黄 = 无法确认，只提醒不阻断，与发车门只拦红一致）；零模型调用、不执行探针 |
| 卡片预检（Action Card 的 preflight verb） | 同一个 `guard.preflight` 组合入口 | 回答里同样带 `exam` |
| 发车预检（`guard.preflight`） | `runPreflight` + `runExam`（同一份解析结果） | `checks` + `exam` |
| 体检 / 发车入口 | `runExam` + `examGateOf` | 双绿门 |

第 3/4/6 项需要 IO，但判定函数与自检 CLI 共用（`preflightProbeCheck`、`scopePathStateOf`、
`cardPlanProblemsOf`），不存在第二套「什么样的 scope 算不可写」。

## 已知边界

- 第 1 项的「外人能听懂」没有机器判据，只判可指认的机器代理（空/太短/无验收/短目标无可指认对象）。
- 第 2 项的词表是确定性白名单：新主观词需要加一行（会改变指纹，旧卡因此要求重新体检）。
- 第 5 项只扫卡面文本，不扫探针命令本身；探针里写 `git push` 由运行期权限与写域处理。
- 第 6 项真跑会执行卡上确认过的命令；默认关闭，开关由调用方显式给出。
- 自检 CLI 的 `--json-card` 保持零模型调用、不执行探针：第 4 项只按探针解析判，第 6 项
  真跑只按调用方显式给出的开关判；不含 `guard.preflight` 里那些模型探活结论（那部分要
  真发请求，不是出卡自检该做的事）。因此两处结论可能不同（例如模型此刻不可用：发车
  预检判红，CLI 看不到、仍是绿）。CLI 能证明的是「不依赖模型的那几项」；它自己对黄
  只打印 `⚠` 提醒、退出 0（未知不等于通过，但黄与发车门一样不阻断）；红仍退出 1。
- 计划一致性（`preflightPlanAuditOf`）与发车预检同源：carryIn 来源可读性、落点 vs 基线
  （`--base <分支>` 对应发车时选定的基础分支 `worktreeFrom`，不传按 `HEAD`）、本机大小写
  语义（仅大小写不同的落点按磁盘事实判）、写域/依赖/验收越界。CLI 不复制第二套规则。
- 工作树权限、源仓是否脏、基础分支是否存在、宿主工作树服务等环境事实仍由宿主
  `guard.preflight` 判；`--json-card` 只证明不依赖模型/环境执行的那部分，所以 CLI 可能绿
  而宿主红（例如源仓有未提交改动、缺少工作树权限或模型此刻不可用）。
- `--card` / `--tasks` / `--probes` 是旧 Markdown 卡的可选兼容路径：只验正文/预算/探针/
  产品场景矩阵（以及 Markdown 计划规则），不跑体检 8 项；Action Card 一律走 `--json-card`。
