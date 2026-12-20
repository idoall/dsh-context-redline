# 定时启动一张 Action Card（仅一次）

> 需求判定表 + 状态迁移。这是实现与评审的唯一口径；代码与本文冲突时以代码为准，并回头改本文。
> 决策来源：2026-12-11 的 grill 访谈（7 轮），用户逐条确认。

## 一、需求判定表

| # | 输入 / 状态 | 期望结果（可观察） | 现状（实现前） |
|---|---|---|---|
| R1 | 卡片确认态，选「立即执行」 | 与今天逐字节一致：建会话 + 首条消息；不写任何排期记录 | 已实现：`src/host/redline-action-card.ts:545`（`anchor.start`） |
| R2 | 卡片确认态，选「仅一次定时执行」并给出时刻 T | 走同一套预检；**不建会话**；插件数据目录写一条待执行记录；卡片 phase=`scheduled` | 未实现 |
| R3 | 排期成功 | **卡片状态行**显示 `任务已改成定时启动，启动时间 · YYYY-MM-DD HH:mm（UTC±HH:MM）`，且不触发任何模型调用。句子由 Host 的 `scheduleNoticeOf` 生成、客户端逐字渲染（单一真相源在 Host） | 已实现。源会话不写消息：已装 DSH 里可渲染的消息事件都会进模型上下文，`session.append` 写不出纯展示件（2026-12-11 核实，见 §六） |
| R4 | T 已过 / 超出 30 天 / 格式非法 | 拒绝，卡片文本说明原因；不写记录 | 未实现 |
| R5 | 已有待执行记录，再点定时 | 拒绝并提示先取消 | 未实现 |
| R6 | 排期中（phase=`scheduled`） | 卡片只给「取消排期」，不给「预检并创建」；Host 侧对 `launch` 也拒绝 | 未实现 |
| R7 | 取消 | 删记录；不产生会话/台账/worktree/tag；phase=`cancelled`；卡片提示「要重新创建，请回到这张卡之前的那轮对话，点击「在新对话中分支」」 | 未实现 |
| R8 | 宿主在 T 时运行，且源会话未归档、cwd 存在可写 | 调与 R1 同一条 `anchor.start`（同一 operationId、同一冻结文本/模型）；phase=`launched` | 未实现 |
| R9 | 宿主在 T 时运行，但源会话已归档/删除 | 不创建；phase=`missed`；源会话不可写则不回消息 | 未实现 |
| R10 | 宿主在 T 时未运行 | **不补跑**；下次启动把过期记录标 `missed`；卡片给「立即执行」 | 未实现 |
| R11 | 创建进行中宿主崩溃（记录 `firing`，会话未成或首消息未发） | 重启后**补做一次**；仍失败 → phase=`launch-failed`，给「立即执行」 | 未实现 |
| R12 | 督导运行 + 定时 | run 目录/worktree 在 T 时才建（不是排期时）；严格模式/隔离 worktree 规则不变；不自动 merge | 未实现 |
| R13 | 进程在 T 前重启 | 重新 arm，到点照常触发 | 未实现 |
| R14 | 卡片 phase=`launched` | 显示 `✔ 已启动` + 打开会话；不再提供任何创建按钮 | 未实现 |

## 二、状态迁移

```
open(preflight-ok / preflight-failed / failed)
  ├─ launch(mode=immediate) ─────────────→ launched
  ├─ launch(mode=once, T 合法) ──────────→ scheduled   [写记录]
  └─ launch(mode=once, T 非法/已占用) ───→ refused（phase 不变）
scheduled
  ├─ cancel ─────────────────────────────→ cancelled   [删记录]
  ├─ 到点且可创建 ───────────────────────→ launched
  ├─ 到点但源会话已归档 ─────────────────→ missed
  └─ 到点但创建失败 ─────────────────────→ launch-failed [给立即执行]
cancelled / launched / missed / launch-failed → 终态（missed / launch-failed 可再点「立即执行」= 一次新的 launch）
```

**记录内部状态**（插件数据目录，非卡片 phase）：`pending → firing → fired | failed | missed | cancelled`。`firing` 遗留 = R11 的补做对象。

## 三、冻结清单（写入记录的字段，排期时一次定死）

卡片正文逐字节（firstTask / goal / acceptance / discipline / tasks / probes）、两个指纹（snapshot / request）、执行模型 + 推理档、督导选项（含 worktree 意愿与 from）、权限预设、源会话 id、workspaceId、cwd、`scheduledAt`（UTC ISO）、时区显示值（仅展示）。

## 四、不做

重复排期、错峰自动挪、出现在 DSH「自动化任务」列表、原地改期、排期后改卡、新增宿主消息协议。

## 五、2026-12-11 评审轮的事实修正

- **R3 的落点**：`session.append` 只能写「可渲染但会进模型上下文」的消息事件，所以「源会话里出现一条不花钱的状态」做不到。改为卡片状态行，句子仍只由 Host 生成一次、客户端逐字渲染。
- **取消失效的顺序**：先取消、再立即执行，中间没有过渡态——所以拒绝语不能教人「取消后再点立即执行」。

## 六、术语

- **待执行记录**：插件数据目录里的一条 JSON，含冻结清单 + 记录状态 + `scheduledAt`。
- **到点**：`scheduledAt <= now` 且记录 `pending`。
- **补做**：同一条记录用同一个 `operationId` 再调一次 `anchor.start`（幂等，不会生出第二个会话）。
