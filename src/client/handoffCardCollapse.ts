/**
 * 发车卡（方案 A）的「默认收起」判定 —— 纯逻辑，两个 lane 都能测。
 *
 * 产品理由（2026-12-07 用户反馈）：督导运行完成并合并到 dev 之后，会话里
 * 已经有「督导运行 · 已完成 · 已合并」的状态卡（supervisor dock）。此时再让
 * 一张发车卡完整展开，两张卡会在同一屏重复占位，读起来像两件互不相干的事。
 * 所以：**本会话存在「已完成且已合并」的督导运行**时，发车卡默认收成一行，
 * 由人点「展开」再看控件。
 *
 * 只认两个事实：`status === 'completed'` 且 `merged` 有目标分支。
 * 不猜、不看写死的分支名 —— 合并到 main 或 dev 都算「已经合并过」。
 */

import type { SupervisorStatusSummary } from './redlineChannel'

/** 本会话是否已有「已完成并合并」的督导运行（决定发车卡是否默认收起）。 */
export function handoffCollapsesForRun(summary: SupervisorStatusSummary | null | undefined): boolean {
  if (summary === null || summary === undefined) return false
  if (summary.status !== 'completed') return false
  const merged = summary.merged
  return merged !== undefined && typeof merged.to === 'string' && merged.to !== ''
}

/** 收起条上的一行事实：`runId → 目标分支`；没有可说的字段时返回 null。 */
export function handoffCollapsedLineOf(summary: SupervisorStatusSummary | null | undefined): string | null {
  if (!handoffCollapsesForRun(summary)) return null
  const merged = summary?.merged
  if (merged === undefined) return null
  const runId = summary?.runId ?? ''
  return runId === '' ? merged.to : `${runId} → ${merged.to}`
}
