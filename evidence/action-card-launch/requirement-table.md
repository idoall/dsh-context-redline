# 需求判定表（方案 A · Action Card 一键督导发车）

分支：`feat/action-card-launch`（基线 = dev `1334eff`）
判定口径：每格「输入/状态 → 期望观测」。期望值来自本表与用户指令，**不从实现反推**。

## M1 共享 Schema（SSOT）

| 格 | 需求 | 输入 / 状态 | 期望结果（观测点） | 正例 | 反例（会让错误实现变红） |
| --- | --- | --- | --- | --- | --- |
| S1 | 合法 details 通过 | 完整 `details`（firstTask/goal/acceptance/discipline/tasks/probes） | `safeParse().success === true`，tasks/probes 原样长度 | 2 任务 1 探针 | 缺 `goal` |
| S2 | 任务行安全 | `tasks[]` | 空数组、重复 id、非法 id、标题含 `\|`/换行 → `success === false` | `T1`,`T2` | `T1` 出现两次；标题含 `\|` |
| S3 | scope 必填且合法 | `scope[]` | 空数组、绝对路径、含 `..`、顶层通配 `**` → 拒绝 | `src/x.ts` | `/etc/passwd`、`../x`、`**` |
| S4 | 探针无 shell 语法 | `probes[].command` | 含 `\|`/`>`/`;`/`&`/`$`/引号/反引号/换行 → 拒绝；`taskId` 必须出现在 tasks 中 | `pnpm exec tsc --noEmit` | `pnpm test \| tee log`；未知 taskId |
| S5 | 畸形 JSON 拒绝 | 任意非对象 / 缺字段 / 未知键 | `success === false` | `{}` 被拒 | `null`、`[]`、`"x"` 必须被拒而不是抛错 |
| S6 | payload 显式开关 | `strict` / `useWorktree` / `visualEnabled` | 缺失或非布尔 → 拒绝；只有字面 `true` 才算开启 | `{strict:false,...}` | 缺 `strict`；`strict:"yes"` |
| S7 | payload 路由校验 | 执行/评估/回退/视觉模型 | provider/model 非空且有长度上限，`reasoningEffort` 必须是字符串 | 合法 route | `{provider:"",model:"x"}` |
| S8 | 状态机 | `PHASES` / `OPEN_PHASES` | 含 preflight-ok/preflight-failed/launching/launched/failed；`OPEN_PHASES` 恰为前两者+failed | 断言集合相等 | 把 `launched` 放进 OPEN → 红 |
| S9 | 任务表序列化 SSOT | `tasks[]` → `guardPrepare.tasks` 串 | 每行 `ID \| 标题 \| 验收;验收 \| scope,scope[ \| 依赖]`，可被宿主 `parseSupervisorTasks` 还原 | round-trip 断言 | 标题含 `\|`（序列化前已被 S2 拒） |

## M2 Host Action Card Kind

| 格 | 需求 | 输入 / 状态 | 期望结果（观测点） | 正例 | 反例 |
| --- | --- | --- | --- | --- | --- |
| H1 | 无服务降级 | 宿主无 `actionCards` | 不抛错、不注册、面板其余功能不受影响 | 假 ctx 返回 undefined | 抛错 → 红 |
| H2 | 预检绿灯 | 合法卡片 + 报告全绿 | `record(preflight-ok)`，data 带 checks 摘要 | 全绿报告 | — |
| H3 | 预检红灯 | 报告含 `red` | `record(preflight-failed)`，data 带原因；**不写会话、不建 run** | 一条红灯 | 红灯仍记录 ok → 红 |
| H4 | launch 红灯拦截 | 点「预检并创建」且报告红 | 返回 settled(preflight-failed)，`anchorStart` 调用次数 = 0 | 计数 0 | 删掉红灯判断 → 计数 1 |
| H5 | launch 绿灯创建 | 报告全绿 | 依次 `guardPrepare → anchorPlan → anchorStart`；`record(launched)` 带 sessionId/runId/branch | 计数 1/1/1 | 跳过预检直接建会话 → 红 |
| H6 | strict 只认 payload | details.recommendations.wantStrict=true，payload.strict=false | 传给 `guardPrepare` 的 `enforcement` 为 undefined；payload.strict=true 时才 `'enforce'` | 两次调用对比 | 从 details 读 wantStrict → 红 |
| H7 | 幂等防重发 | 卡片已 `launched` | 再次 launch 返回 settled(launched)，`anchorStart` 仍为 1 次 | 计数 1 | 去掉已在途判断 → 2 次 |
| H8 | 失败可读 | `anchorStart` 返回失败 | `record(failed)`，data.error 保留原文 | 断言原文 | 吞错 → 红 |

## M3 Client 卡片

| 格 | 需求 | 输入 / 状态 | 期望结果（观测点） | 正例 | 反例 |
| --- | --- | --- | --- | --- | --- |
| C1 | 默认折叠态 | 渲染 Body | 目标摘要、任务数、探针数、2 个模型下拉、3 个开关、主按钮「预检并创建」 | 文本断言 | 缺任一 → 红 |
| C2 | 严格模式默认关 | 初始渲染 | 复选框 `checked === false`，即使 details 建议要严格 | 断言 false | 从 details 初始化 true → 红 |
| C3 | 展开态 | 点「展开细看」 | 任务表、探针表、高级模型区、预检结果可见 | 断言节点 | — |
| C4 | 模型目录与偏好 | `readCarrierModels()` + localStorage 记忆 | 目录渲染为下拉；记忆命中即回填；记忆的模型已不在目录 → 回落「跟随主会话」并提示 | 两例 | 不校验存在性 → 红 |
| C5 | 红灯展示 | decision=preflight-failed | 每条 check 的灯色与原因可见，主按钮可重试 | 断言文本 | 只显示「失败」→ 红 |
| C6 | 已创建态 | decision=launched | 创建按钮禁用，显示 runId/分支，「打开督导会话」调用 `openSessionVia(sessionId)` | spy 调用 | 仍可再次创建 → 红 |
| C7 | 畸形 details 兜底 | details 非法 | 渲染 `props.fallback`，不抛错 | 断言 fallback 文本 | 直接读 details → 抛错 |

## M4 Skill 契约

| 格 | 需求 | 输入 / 状态 | 期望结果（观测点） | 正例 | 反例 |
| --- | --- | --- | --- | --- | --- |
| K1 | 篇幅与条款 | `HANDOFF_SKILL_CONTENT` | `length <= 3200`，9 条必选条款标记全在，且不含 4200/8400/7600 | 断言 | 超长或丢条款 |
| K2 | action-card 指令 | 同上 | 含 ` ```action-card ` 指令、`dsh-context-redline:supervised-handoff`、title/brief/details 字段清单 | 断言 | 只写「发卡片」不给 action |
| K3 | 样本双通过 | 由内容约定构造的样本 JSON | 同时通过 DSH 顶层形状（action/title/brief/details 非空）与 `supervisedHandoffDetailsSchema` | 样本测试 | 缺 brief → 红 |
