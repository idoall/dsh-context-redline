# 承载会话生命周期

## 状态机

```text
previewed -> authorized -> creating -> created -> prompted -> running
                                                         -> waiting-user
                                                         -> completed / failed / cancelled
return: not-prepared -> pending-send -> sending -> accepted / uncertain
```

标题状态独立为 `pending | succeeded | failed`，不会伪造成任务状态。

## 持久操作

每个操作使用一个严格 JSON 文件，包含：

- 固定 `opId`、`carrierId`、`promptRequestId`、`returnRequestId`；
- 来源 session ID、surface 版本和 manifest 指纹；
- 计划标题；
- 用户授权时间、来源和回程目标；
- 不可变 `executionInput`；
- 所审体检决定版本（可选字段：没有体检功能之前落盘的旧台账不带它，必须原样可读）；
- 任务、标题和回程状态；
- 绑定的 prompt message、turn 和 assistant message 身份；
- 冻结回程正文及指纹。

写入使用唯一临时文件、文件 fsync、rename 和目录 fsync。空文件、坏 JSON、未知版本、身份错位或指纹不一致会拒绝恢复。

## 授权边界

预览本身没有执行权限。用户点击确认时，授权和执行输入一起落盘，然后才允许创建会话。

`executionInput` 冻结：

- 最终发送全文及指纹；
- **逐条去向清单及指纹**（可选字段，旧台账没有它）：每一条来源这次是带上、被人工改、被删除还是被体检裁剪，以及裁剪的理由。
  它只存身份 + 动作 + 理由，**不存正文**；被改动会被指纹查出来。这样"某一条为什么没进新会话"只凭台账就能回答，
  不必依赖会过期、会被清除的本地决定文件。
- 工作区 ID 与 cwd；
- 新会话 preset / provider / model / reasoning effort；
- 来源会话冷恢复配置及独立指纹；
- 附件引用（当前必须为空）。

授权之后，恢复只能重放这份输入。来源继续聊天或草稿继续变化都不能修改已确认操作。

## 体检决定与确认

体检决定（[合同](<19-context-diagnostics-v1.md>) §6.4）只在**用户逐条明确操作**后落成插件本地文件，并作为 manifest 的输入之一：

- 预览与确认在同一条会话锁内完成捕获、读决定、组 manifest、算指纹，重验到冻结之间没有 await 窗口。
- 确认 token 里带有预览时**有效决定**的版本；确认前决定发生变化（新增、撤销、清除，或由有效变过期）都会拒绝旧确认，必须重新预览。
- 没有任何有效决定时，旧格式确认 token 仍然兼容；一旦出现有效决定，旧 token 就必须重新预览。
- `executionInput` 冻结这次授权所审的决定版本（可选字段）。**恢复只重放它，绝不重跑体检**；此后草稿或决定的任何变化都与恢复投递无关。
- 状态变化（来源 / 草稿 / 规则版本）会使决定整体过期。过期决定**不生效**，不进入 manifest，也不改变 delivery。
- 确认框显示默认方案条目统计：带入 / 删除 / 生效裁剪 / 明确保留。被人工编辑覆盖的裁剪不计入生效裁剪；条目统计不是账单节省，也不对 token 缩减作承诺。最终全文被手工调整后，该统计只针对默认方案。
- 体检读取本身零副作用：它不创建会话、不写会话日志、不改普通草稿。

## 创建普通会话

1. 用固定 `carrierId` 查询：
   - 明确不存在：create；
   - 已持久存在：resume；
   - 查询未知：停止，不猜。
2. 创建 root Agent，不设置 parent / seed / origin / fork 元数据。
3. 挂载冻结 preset，并传入冻结的 per-Agent model options。
4. 核对 Agent 实际配置与冻结配置一致。
5. 附着到冻结工作区；失败时保留固定会话 ID，不换 ID 重建。
6. 尝试命名；命名失败不冒充成功。
7. 用固定 request ID 创建完整 user message，并 `followup`。
8. flush 后冷读；查询投影可能短暂延迟，因此允许**有界重读**（默认 3 次重读、200/500/1000ms 退避，最多约 1.7 秒），遇到冲突立即停止；只有 request ID、用户消息形状和正文逐字一致才算已持久接纳。

   ⚠️ 实测补充（DSH 0.2.1-rc.2，2026-10-20）：`flush` 返回 `true` **不保证**紧接的那次读已经
   看得见刚写入的事件。因此冷读允许**有界重读**（默认 3 次，退避 200/500/1000ms，最多多等 1.7 秒）：
   判据一点没变（仍要求 request ID + 正文逐字一致），只有 `absent` 才重读，`conflict` 立刻停；
   用尽仍看不见就**照旧失败**，绝不把"没看见"当成成功，也绝不因超时重发。

同一 request ID 但正文不同是冲突：停止，不接受、不重发。

## 结果归属

任务结果通过以下持久证据绑定：

```text
promptRequestId
-> inbox splice / claim
-> entered user/message
-> bound turn
-> turn/end
-> visible assistant/message
```

`assistant/attempt` 不是最终结果。多个直接用户输入共享执行、消息未进入步骤或证据冲突时，不取“最后一条回答”兜底。

终态分类：

- completed + 唯一可见 assistant/message：成功；
- blocked / interrupted / error / cancelled：失败类固定通知；
- waiting-user：非终态；
- forked、max-tokens 或归属不明：保持待核实，不冒充成功。

终态、结果身份、回程正文和回程指纹在一次持久转换中冻结。

## 自动回程

回程正文：

```text
【承载会话结果 · <标题> · <完整 carrier id>】
<冻结结果>
```

如果来源 Agent 不在进程中，使用单独冻结的来源配置恢复。新会话改选的模型或推理等级不能泄漏到来源恢复。

回程同样使用固定 request ID、精确正文匹配、flush 和冷读验证（含上面同一条有界重读规则；重读不会重发回程）。

## 三态恢复

每个 create / prompt / return 检查都只能得出：

- **exists**：转到已接纳状态；
- **absent**：用同一固定 ID 受控重试；
- **unknown**：保持当前状态，不重发。

启动恢复扫描所有操作文件：

- `previewed`：不执行，等待重新确认；
- `authorized` 及之后：使用冻结输入恢复；
- `accepted`：不再发送；
- 损坏台账或指纹：停止并报告。

## 并发与所有权

- 操作文件的 mutation 在进程内按 op ID 串行；
- 会话创建 / 投递由共享 AgentRegistry 控制器持有同一把锁；
- 路由与启动恢复共享锁和 AgentHandle；
- 插件保证自身锁内幂等与可恢复，不宣称平台天然 exactly-once。

## 关键验证

- 重复确认只创建一次、投递一次；
- stale task / draft / surface token 在授权前拒绝；
- 确认前体检决定变化（新增 / 撤销 / 清除 / 变过期）使旧确认失效；
- 已授权恢复只重放 `executionInput`，不重跑体检；不带体检字段的旧 ledger 原样可读；
- 过期或未接受的体检建议不改变 delivery；
- 已授权恢复不重读当前草稿；
- selected carrier config 与 source return config 隔离；
- 同 ID 不同正文冲突；
- flush 失败或冷日志缺失保持 unknown；
- 回程正文篡改或指纹篡改拒绝解析；
- 结果只能来自绑定 turn；
- unknown 永不自动重发。
