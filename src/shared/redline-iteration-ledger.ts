/**
 * 迭代实验账本的**唯一**字段表。
 *
 * 为什么单独一个共享模块：同一组四个字段被两个运行时读者读到——执行纪律技能
 * （`host/execution-skill` 的正文）与督导导航（`host/goal-supervisor/anchor` 的
 * 笔记提示）。在两处各写一遍就是「一个事实加一份拷贝」，改一处忘另一处时，模型
 * 会拿到两套互相矛盾的账本格式。这里只放词表，不读盘、不碰 `node:*`。
 */
export const ITERATION_LEDGER_FIELDS = ['本轮假设', '实测证据', '差距分析', '下轮调整'] as const

/** 一条给人读的账本格式提示，例如「本轮假设 / 实测证据 / 差距分析 / 下轮调整」。 */
export function iterationLedgerHintOf(): string {
  return ITERATION_LEDGER_FIELDS.join(' / ')
}
