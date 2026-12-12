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
| 2 | `acceptance.machine` | 每条验收按 `；` 与标点切句；每句要么含主观词（红），要么至少一个可复核锚点：反引号代码、路径、已知命令、退出码、带单位的数字、文件名 | 「验收“页面体验流畅”只有主观描述“体验流畅”，机器判不了」；「验收“把界面改好”没有任何可复核的锚点」 |
| 3 | `scope.writable` | 验收点名要写的路径必须在该任务写域内；写域不能是整仓通配、`.git/`、或上级已是文件的路径 | 「任务 T1 的验收要求写入“evidence/x/r.md”，但它不在该任务的写域内（写域：src/**）」；「scope“a/b/”的上级 a 已经是文件」 |
| 4 | `deps.available` | 探针命令在 `probeEnv()` 的 PATH 里能解析、脚本/脚本名真实存在；已算过的模型探活结论一并归并（只归并，不重算） | 「在 probeEnv() 的 PATH 里找不到命令：xxx；该任务永远无法通过自己的探针」——补不齐就标「这张卡做不了」 |
| 5 | `human.steps` | 目标/验收/任务文本按分句扫确定性词表：发布、部署、上线、审批、点按钮/点确认、提 PR/MR、合并到 main、打 tag、人工确认/操作、deploy to production | 「“部署到生产并点确认”里有“部署”」——把这段拆出卡外，写成交接说明 |
| 6 | `probes.ran` | 默认**不真跑**（零副作用，记灰并写「未真跑」）；显式 `dryRun: true` 才逐条执行，单条 20s、整轮 60s 上限，退出码非 0 / 命令不存在 / 超时都判红 | 「探针 T1（node probe.mjs）退出码 1：boom」——跑不过就不发车 |
| 7 | `cost.estimate` | 卡上必须有预估花费字段（一句量级即可，如「约 20 万 tokens / 半天」） | 「卡里没有预估花费」——只提醒补一个数；**不设上限，不影响发车预算** |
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

| 路径 | 谁跑预检 | 谁把 `exam` 交给 `guard.prepare` |
| --- | --- | --- |
| Action Card 点击「发车」 | 宿主 `redline-action-card` 的 `guard.preflight` | 同一个 `act` 里的 `createHandoffConversation`：带 `cardId` + 本轮 `exam` |
| Action Card 定时到点 | 点击排期那一刻的 `guard.preflight` | `exam` 冻进排期记录的 `frozen.exam`，到点原样读出；缺报告的老记录由宿主按「这张卡还没体检」拒绝 |
| 新建带规则对话 / 迁移 L2 对话框 | 对话框先 `guard.preflight`（准备台账时一次、发车前一次） | 准备台账的 `guard.prepare` 带本轮 `exam`；红灯或预检失败不建台账 |
| 老调用方（脚本/旧客户端） | 不跑 | 不带 `cardId`、不带 `exam`，历史行为不变 |

**客户端顺序（对话框）**：`guard.preflight` → 看 `exam.items[].level` → 有红灯就把
「发车」按钮禁用，并在按钮上方逐条列出红灯（标题 + 一句怎么改）→ 无红灯才
`guard.prepare` 并带上本轮报告（含指纹）。预检 RPC 失败/超时同样禁用发车（fail-closed）。
客户端**不复制** 8 项词表、也不自己判红：它只读 `ExamReport.items[].level`，判据仍然只有
`src/shared/redline-exam.ts` 一份。

对话框没有 `cardId`（它不是 Action Card），所以宿主对它的兜底是「带了 `exam` 就校验」；
真正的硬门在 Action Card 路径的卡片身份上。预检报告缺失时对话框同样不发车——
拿不到 8 项结论就不能自证通过。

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
| 自检 CLI（`cli/guard-card-lint`） | `cardPlanProblemsOf` / `acceptanceScopeProblemsOf` | 与发车预检逐字相同 |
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
