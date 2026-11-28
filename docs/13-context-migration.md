# 上下文迁移合同

## 目标

迁移器从来源会话的一次稳定 surface 读取中构造候选材料，经本地编辑 / 删除决定生成清单，再序列化为零历史普通会话的第一条用户消息。

来源会话日志永不改写。删除表示该来源身份不进入 delivery set。

## 来源身份

事件材料使用完整身份：

```text
event:<sourceSessionId>:<seq>:<eventType>
```

身份不能由正文推断。跨会话相同 seq、相同正文的不同事件都必须保持独立。

每次捕获记录完整来源 session ID、`capturedThroughSeq`、完整 surface 指纹，以及候选的稳定顺序、原角色、全文、可公开 reasoning、错误状态与工具调用配对。

确认前来源版本或草稿版本变化，会使旧确认失效。

## 可迁移角色

| 来源 | 迁移方式 |
|---|---|
| user | 普通迁移文本，标明原角色 |
| inject / skill | 普通迁移文本，明确它不是目标会话系统层 |
| assistant | 编辑迁移副本；旧 assistant/message 不变 |
| tool result | 必须匹配 call ID、工具名与参数摘要，并保留 `isError=true/false` |
| system material | 只可作为有来源标签的普通迁移材料；不冒充目标系统提示词 |
| tool schema | 不作为可编辑迁移正文；由目标预设生成 |

孤立工具结果会拒绝迁移。

## 图片和附件

- `image` 块不复制到新会话。
- 混合文字 / 图片消息继续迁移全部文字，并累计遗漏图片数。
- 纯图片消息不生成空白候选，但累计遗漏图片数。
- 确认框必须显示「图片 N 个未迁移」。
- surface 指纹仍覆盖完整原始事件，包括图片附件身份；图片变化会使旧确认失效。
- `file`、`file-ref`、`attachment` 和未知富媒体仍拒绝。

这保证“暂不迁移图片”不会退化成静默丢数据，也不会让一张图片阻断整次文字迁移。

## 决策清单与投递集合

一次纯函数计算同时产出：

1. **decision manifest**：所有候选及其 `keep | edited | deleted | trimmed` 动作；
2. **delivery set**：只含 `keep | edited`。

优先级：

```text
用户删除 > 用户明确保留（拒绝裁剪建议）> 人工编辑 > 已接受的裁剪 > 默认保留
```

删除标记和编辑正文独立保存。已编辑再删除时，编辑正文留在 decision manifest；取消删除后原样恢复。

## 体检决定与裁剪

`trimmed` 只可能来自**用户逐条明确接受**的体检裁剪决定（[上下文体检 V1 合同](<19-context-diagnostics-v1.md>) §6.1）。合并仍然只有一处算法：`buildManifest`。

- 未处理的发现、以及只被「忽略」的发现，都**不进入** manifest，也不改变 delivery；忽略只影响报告的显示。
- 体检决定按会话保存在插件数据目录（独立于草稿 v1 文件）。来源、草稿或规则版本任一变化后，旧决定整体过期；过期决定**不参与合并**（等同未处理），界面会明说它们不生效。
- 同一条既有人工编辑、又被接受裁剪时，**人工编辑生效**，裁剪不生效，并在统计里注明「被人工编辑覆盖」。
- 接受裁剪不清空编辑、原文或删除墓碑；删除墓碑（只有删除标记、没有正文）不算人工编辑正文。
- 只有真正存在编辑正文时，人工编辑才覆盖候选文本。
- 无论条目如何折叠，最终确认框里的「最终发送全文」仍是唯一投递权威；条目统计只描述默认方案。

## 最终发送全文

manifest 先生成默认文本：

```text
<用户任务>

<迁移说明>

【来源身份 / 原角色】
<完整正文>
```

确认框中的“最终发送全文”随后成为权威值。用户可以删段、改字或重排。

确认时必须冻结：

- `deliveryContent` 和内容指纹；
- 来源 / manifest 指纹；
- 工作区与 cwd；
- 目标 preset / provider / model / reasoning effort；
- 来源会话回程恢复配置；
- 附件引用集合（当前必须为空）。

未编辑最终文本时，默认 manifest 文本与实际投递逐字一致；编辑后，确认框文本、`executionInput.deliveryContent`、实际 followup 和恢复重放必须逐字一致。

## 锚定会话（0.4.0）

「新建带规则的对话」是**不迁移上下文**的独立路径，不读取来源会话的 surface，也不写来源会话日志。

- 输入：人写的四段 `task / goal / acceptance / discipline`，逐段去首尾空白，每段最长 4000 字符；任一为空即拒绝。
- 首条消息：`task` 原文。
- 运行时快照：`目标：{goal}\n\n验收：{acceptance}\n\n纪律：{discipline}`；通过 `systemPrompt.context` 注册给新会话，`name=dsh-context-redline:anchor`、`order=10000`、`interpolate=false`、`required=true`。
- 指纹：`snapshotFingerprint` 绑定快照文本；`requestFingerprint` 绑定四段输入（含 task）。`anchor.start` 必须同时匹配，否则 `redline/drafts-changed`。
- 身份：`operationId` 经稳定哈希得到 `session-anchor-<hash>` 与固定 `promptRequestId`；同一 `operationId` 的重试只会创建/投递一次。没有 operation 台账，也没有回程 watcher。
- 失败：`systemPrompt.context` 不可用时拒绝创建（`runtime-context-unavailable`），不静默降级。
- 边界：不迁移条目、不带图片/附件、不继承来源会话的工具输出；不改预设系统提示词或工具定义。

## 锚点与运行时规则（0.2.0 / 0.3.0）

- 输入：人写的可选 `anchor`（去首尾空白，最大 2000 字符）。它不是模型生成内容，不参与候选捕获，也不来自草稿。
- 位置：非空时，首条消息 = `任务` + `【锚点】` + 迁移说明 + 条目 + `【锚点重申】`。没有迁移条目时只保留开头一次，避免相邻重复。
- 指纹：确认令牌覆盖 `任务 + \0 + 锚点`（空锚点时与旧版的 `任务` 指纹一致）。锚点变化 ⟹ 旧确认失效，必须重新预览确认。
- 权威：锚点只通过最终发送全文投递；用户仍可在「最终发送全文」里编辑它。它不进入系统提示词、工具定义或来源会话。
- 生效方式 `anchorMode`：
  - `message`（默认）：锚点进入首条消息首尾，序列化规则同上；
  - `runtime`（0.3.0）：锚点不进入首条消息，而是作为承载会话的运行时上下文注册（`systemPrompt.context`，name `dsh-context-redline:anchor`，order `10000`，`interpolate:false`，`required:true`）。DSH 只在文本变化或压缩折叠后重新落一条 user 快照，并声明取代旧版本。
- 台账：`runtime` 模式的锚点原文与指纹写入 `CarrierExecutionInput.runtimeAnchor` / `runtimeAnchorFingerprint`；指纹不匹配即视为损坏台账。
- 指纹：`message` 模式沿用 `任务 + \0 + 锚点`（空锚点为 `任务`）；`runtime` 模式为 `任务 + \0 + runtime + \0 + 锚点`。改锚点或改生效方式都会使旧确认失效。
- 空锚点：`message` 模式序列化字节与 0.1.3 完全一致；`runtime` 模式要求非空锚点，否则拒绝。

## 不允许的行为

- 使用列表预览代替全文；
- 按正文字符串删除材料；
- 静默截断；
- 将删除项放回投递正文并附“不要采用”说明；
- 把迁移材料表示成目标会话真实系统提示词或工具定义；
- 恢复时重新读取当前草稿并组装另一份输入；
- 静默丢弃文件、未知媒体或孤立工具结果。

## 关键验证

- 相同正文、不同身份互不影响；
- 跨会话相同 seq 互不影响；
- 删除项留在 decision manifest，但不在 delivery set；
- 未处理 / 已忽略的体检建议对 delivery 零影响；
- 已过期的体检决定不参与合并；
- 同一条「人工编辑 + 已接受裁剪」时人工编辑生效、裁剪不计入；
- reasoning 和工具 `isError` 进入正文与指纹；
- 混合文字 / 图片保留文字并计遗漏；
- 纯图片不生成空段；
- 图片引用变化改变来源指纹；
- 文件 / 通用附件继续拒绝；
- 最终文本和实际投递逐字一致；
- 损坏的冻结正文、配置或身份在恢复时拒绝执行。
