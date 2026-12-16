/**
 * 运行期停机和花费提醒的**唯一文案来源**。
 *
 * 三条硬规则：
 *   1. 每一条都回答「发生了什么 + 缺什么 + 下一步怎么办」；
 *   2. 不许出现「原地打转」「stall」「unknown」这类内部词（`stopCopyProblemsOf` 是词表闸门）；
 *   3. `state.jsonl` 的 reason、台账里的 `blocked.reason` / `blocked.next`、界面摘要
 *      都从这里的返回值读，不再各写一套；
 *   4. 每条文案末尾都有一行归因（`attribution.ts` 是唯一判据），只报告、不询问。
 */

import { stopAttributionOf, type StopAttribution } from './attribution'
import { reviewFindingHeadlineOf, type SupervisorReviewFinding } from '../../shared/redline-supervisor'

/** 一条停机文案的两个落点：原因与下一步。 */
export interface StopCopy {
  readonly reason: string
  readonly next: string
  /**
   * 这条停机的归因；与 `reason` 末尾那一行是同一份判定（`attribution.ts` 是唯一判据）。
   * 落盘时只抄 `kind`，不把整行再抄一遍。
   */
  readonly attribution: StopAttribution
}

/** 内部词表：只用来判定，不用来生成文案。 */
const STOP_COPY_TERMS: readonly { readonly term: string; readonly pattern: RegExp }[] = [
  { term: '原地打转', pattern: /原地打转/ },
  { term: 'stall', pattern: /\bstall\b/i },
  { term: 'unknown', pattern: /\bunknown\b/i },
  { term: 'spinning', pattern: /\bspinning\b/i },
]

/**
 * 这条文案里出现的内部词；空数组 = 通过。
 * 英文用词边界，避免 `install` 里的 `stall` 被误判。
 */
export function stopCopyProblemsOf(text: string): string[] {
  return STOP_COPY_TERMS.filter(entry => entry.pattern.test(text)).map(entry => entry.term)
}

/** `1234567` → `1,234,567`；只用于人读文案，不参与判定。 */
export function tokenCountText(value: number): string {
  const rounded = Math.round(value)
  return String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

function compose(
  what: string,
  missing: string,
  next: string,
  attribution: StopAttribution,
): StopCopy {
  return {
    reason: `发生了什么：${what}。缺什么：${missing}。下一步：${next}\n${attribution.line}`,
    next,
    attribution,
  }
}

/** 三类检查结果，S2 的文案必须逐项说清。 */
export interface ProgressFuseFacts {
  readonly rounds: number
  readonly newChange: boolean
  readonly newEvidence: boolean
  readonly newCommand: boolean
  readonly reason: string
  readonly missing: readonly string[]
}

/**
 * 效率熔断的停机文案。
 *
 * 文案只报告**实际触发时的连击数**（`input.rounds`）；阈值由
 * `progressFuseLimitOf(kind)` 决定——普通任务 2 轮、`experiment` 任务 4 轮——
 * 这里不再写死任何一轮数，否则文案会和判定各说一套。
 */
export function progressFuseCopyOf(input: ProgressFuseFacts): StopCopy {
  const checks = '检查结果：① 工作区/提交 diff：' + (input.newChange ? '有新改动' : '没有新改动')
    + '；② 证据文件：' + (input.newEvidence ? '有新增' : '没有新增')
    + '；③ 命令执行：' + (input.newCommand ? '有新记录' : '没有新记录')
  const what = `连续 ${String(input.rounds)} 轮没有产生新东西（${checks}）`
  const missing = input.missing.length > 0
    ? `验收还差：${input.missing.join('、')}`
    : `最近一次打回的原因：${input.reason}`
  const next = '先补一件真东西（改代码、补证据或跑一条新命令），然后在会话里说一句继续；'
    + '如果卡本身要求人来做，先处理卡上写明的前置条件'
  return compose(what, missing, next, stopAttributionOf({
    reason: [what, input.reason, ...input.missing].join('；'),
  }))
}

/** 尝试次数上限的停机文案。 */
export function attemptLimitCopyOf(input: {
  readonly limit: number
  readonly taskId: string
  readonly reason: string
  readonly missing: readonly string[]
}): StopCopy {
  const what = `单任务 ${input.taskId} 的尝试达到 ${String(input.limit)} 次上限`
  const missing = input.missing.length > 0
    ? `验收还差：${input.missing.join('、')}`
    : `还差一个可执行的新办法（最近一次打回：${input.reason}）`
  const next = '检查目标与验收是否可执行，补充新方法；也可以回滚到最近检查点再试，或改卡后重新发车'
  return compose(what, missing, next, stopAttributionOf({
    category: 'attempt-limit',
    reason: input.reason,
    missing: input.missing,
  }))
}

/** 普通任务阻塞（扩域等待、检查点冲突、探针/验收打回）的统一包装。 */
export function blockedStopCopyOf(what: string, next: string, missing: readonly string[] = []): StopCopy {
  const gap = missing.length > 0
    ? missing.join('、')
    : '没有额外缺口；这是卡上写明需要人工处理的前置条件'
  return compose(what, gap, next, stopAttributionOf({
    reason: [what, ...missing].join('；'),
  }))
}

/** 里程碑 / 最终验收未通过的停机文案。 */
export function reviewBlockedCopyOf(input: {
  readonly final: boolean
  readonly round: number
  readonly completed: number
  readonly path: string
  /** 已经自动返工过几轮仍未通过；缺省 = 旧的人工直停文案。 */
  readonly autoReworkAttempts?: number
  /** 审阅人写下的缺陷（来自本次评审结果）；缺省时退回不含细节的通用说明。 */
  readonly findings?: readonly SupervisorReviewFinding[]
}): StopCopy {
  const exhausted = input.autoReworkAttempts !== undefined && input.autoReworkAttempts > 0
  const base = input.final
    ? `最终验收未通过（已完成 ${String(input.completed)} 个任务）：系统在全部任务完成后对照目标卡做了最后检查，发现还有必须修好的问题`
    : `里程碑审阅未通过（第 ${String(input.round)} 轮）：系统每完成一批任务都会对照目标卡自动检查一次，这次检查发现还有必须修好的问题`
  const what = exhausted
    ? `${base}（已自动返工 ${String(input.autoReworkAttempts)} 轮仍未通过）`
    : base
  // 只有 functional 缺陷是停下来的原因；process 提醒不是阻断项，不塞进停机文案。
  // 每条只取审阅人原文的第一小句（标题），完整原文在审阅报告和卡片的结构化发现里。
  const functional = (input.findings ?? [])
    .filter(finding => finding.kind === 'functional')
    .map(finding => reviewFindingHeadlineOf(finding.detail))
    .filter((text, index, all) => text !== '' && all.indexOf(text) === index)
    .slice(0, 3)
  const missing = functional.length > 0
    ? `审阅人指出 ${String(functional.length)} 个必须修好的问题：${functional.map((text, index) => `${String(index + 1)}. ${text}`).join('；')}`
    : '审阅人没有给出可读的具体条目，完整记录在审阅报告里'
  const next = exhausted
    ? '自动返工次数已用完：请人工处理上面的问题，或点「人工放行并继续」；完整审阅报告：' + input.path
    : '在卡片上点「回退并重开任务」，按上面的问题修好后再重新验收；如果你判断这些问题可以留到后面的任务或属于误报，也可以点「人工放行并继续」。完整审阅报告：' + input.path
  return compose(what, missing, next, stopAttributionOf({
    category: 'review-blocked',
    reason: what,
    missing: [missing],
  }))
}

/** 硬上限停机文案：只有卡里显式写了「最多花 N」才会走到这里。 */
export function spendLimitCopyOf(input: { readonly limit: number; readonly actual: number }): StopCopy {
  const what = `花费超过卡里写的上限：上限 ${tokenCountText(input.limit)}，实际已花 ${tokenCountText(input.actual)}`
  const missing = `超出上限 ${tokenCountText(input.actual - input.limit)}`
  // 只报告、不询问：不说「请确认」「要不要」，也不要求人当场回答。
  const next = '上限已用尽，运行保持暂停；提高上限或拆小任务由发车人确认、改卡后重新发车'
  return compose(what, missing, next, stopAttributionOf({ category: 'spend-limit' }))
}

/** 花费异常提醒：只提醒不停，所以它不是 `StopCopy`。 */
export function spendAlertCopyOf(input: { readonly estimate: number; readonly actual: number }): string {
  const ratio = Math.round((input.actual / input.estimate) * 10) / 10
  return `花费异常：卡里预估 ${tokenCountText(input.estimate)}，实际已花 ${tokenCountText(input.actual)}`
    + `（约 ${String(ratio)} 倍）。建议换策略：缩小任务范围、换更便宜的模型，或先把已完成的结论收口。`
    + '运行不会因为这条提醒停下。'
}
