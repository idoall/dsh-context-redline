/**
 * 严格模式由**系统判定**，人不再勾选（`docs/26` §十七）。
 *
 * 为什么把开关撤掉：人无从判断「什么时候该开严格模式」——同一个勾选框在两种完全
 * 不同的卡上意义不同。勾重了，主会话连 `pwd` 都跑不了（enforce 拒绝一切命令）；
 * 勾轻了，越界写入要到任务执行时才炸（warn-only 只警告）。所以判定收敛成这一个
 * 纯函数：卡片只读显示结论，宿主照此发车 —— 一处规则、两个消费者，不可能出现
 * 「界面说 A、宿主做 B」。
 *
 * 判定只看**卡片的形状**，不看人按了什么：形状决定风险，风险决定模式。
 * - 有 `carryIn`：要把别的检出里的文件搬进运行目录，落点与写域都必须被守住；
 * - 任务数 ≥ 2：多任务意味着跨任务写域与提交顺序，必须按任务卡写域；
 * - 用隔离工作树：运行目录不是发起检出，越界写入会污染一棵独立的树；
 * - 都不成立（单任务、无引入、不用工作树）：只警告，别把简单卡卡死。
 *
 * 优先级即上面的顺序：三种风险同时存在时，`reason` 报最靠前的那一个，
 * 因为它才是这张卡「为什么需要严格模式」的答案。
 */

export type StrictModeReason = 'carry-in' | 'multi-task' | 'worktree' | 'single-task'

export interface StrictModeDecision {
  readonly enforce: boolean
  readonly reason: StrictModeReason
}

/** 判定只需要两件事：卡片的任务（含引入声明）与是否用隔离工作树。 */
export interface StrictModeShape {
  readonly tasks: readonly { readonly carryIn?: readonly unknown[] }[]
  readonly useWorktree: boolean
}

/** 唯一的判定：enforce 与否，以及为什么。 */
export function strictModeDecisionOf(shape: StrictModeShape): StrictModeDecision {
  // 引入声明的条数：空数组与「没有这个字段」都是 0 条，不许把 `[]` 读成一条。
  const carryInCount = shape.tasks.reduce((sum, task) => sum + (task.carryIn?.length ?? 0), 0)
  if (carryInCount > 0) return { enforce: true, reason: 'carry-in' }
  if (shape.tasks.length >= 2) return { enforce: true, reason: 'multi-task' }
  if (shape.useWorktree) return { enforce: true, reason: 'worktree' }
  return { enforce: false, reason: 'single-task' }
}
