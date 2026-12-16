/**
 * 「已停止」「花费异常」「子代理被销毁」三块必须被看见的事实。
 *
 * 判据只有摘要字段：`phase` / `spend` / `subagent*`。文案不是这里写的 ——
 * 停机原因和「下一步」都来自宿主 `runtime-copy.ts` 的同一份 copy（`compose()`
 * 把它拼成「发生了什么…缺什么…下一步：…」），客户端只做**排版**：把最后一段
 * 拆成「怎么继续」单独一行。任何新增的停机判据都必须回宿主，不在这里复制。
 *
 * 旧摘要把这些键删掉了 = 老宿主：三块都不画，卡片保持原样（缺省 ≠ 0）。
 */

import { createElement as h, type ReactElement } from 'react'
import type { Translate } from '../i18n'
import type { SupervisorStatusSummary } from '../redlineChannel'

/** 宿主 `runtime-copy.ts` 的 `compose()` 分段标记（唯一一份格式在这个词上）。 */
const NEXT_MARKER = '下一步：'

/** 停机区的三行：停在哪条任务 / 为什么停 / 怎么继续。 */
export interface SupervisorStopNotice {
  readonly taskLabel?: string
  /** 宿主 copy 的「发生了什么…缺什么…」；没有记录时缺省（不编造原因）。 */
  readonly reason?: string
  /** 宿主 copy 的「下一步」；没有这一段的旧文案缺省。 */
  readonly next?: string
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === '' ? undefined : value
}

/**
 * 摘要里的 `phase`：老宿主/老回答根本没有这个键，缺省既不是 running 也不是 blocked。
 * 类型上它是必填的，所以只能按不可信输入读一次。
 */
export function supervisorPhaseOf(summary: SupervisorStatusSummary): string | undefined {
  const value = (summary as { readonly phase?: unknown }).phase
  return typeof value === 'string' ? value : undefined
}

/**
 * 从宿主 copy 里拆出「为什么停」与「怎么继续」。
 * 只认 `compose()` 的分段标记；标记不在（旧台账的短原因）就整句当原因，不补下一步。
 */
function splitStopCopy(text: string): { readonly reason: string; readonly next?: string } {
  const at = text.indexOf(NEXT_MARKER)
  if (at < 0) return { reason: text }
  const next = text.slice(at + NEXT_MARKER.length).trim()
  const reason = text.slice(0, at).trim()
  return {
    reason: reason === '' ? text : reason,
    ...(next === '' ? {} : { next }),
  }
}

/**
 * 这一轮「已停止」了吗：`phase === 'blocked'` 是唯一判据。
 * 任务级阻塞、熔断、尝试上限、硬上限都写进 `phase`（宿主 `run-phase.ts`），
 * 客户端不按状态码或文案再判一次。
 */
export function supervisorStopNoticeOf(summary: SupervisorStatusSummary): SupervisorStopNotice | undefined {
  if (supervisorPhaseOf(summary) !== 'blocked') return undefined
  const blockedTask = summary.tasks.find(task => task.status === 'BLOCKED')
  const reason = nonEmpty(blockedTask?.blockedReason)
    ?? nonEmpty(summary.blockedReason)
    ?? nonEmpty(summary.spend?.stopReason)
  const task = blockedTask ?? summary.tasks.find(item => item.id === summary.currentTaskId)
  const taskLabel = task === undefined ? undefined : task.id + ' · ' + task.title
  const parts = reason === undefined ? {} : splitStopCopy(reason)
  return {
    ...(taskLabel === undefined ? {} : { taskLabel }),
    ...parts,
  }
}

/**
 * 花费提醒的原文：只有宿主判定「超预估但没停」时才写 `spend.alert`。
 * 客户端不拿 estimate/actual 自己再算一个倍数 —— 那是第二份判据。
 */
export function supervisorSpendAlertOf(summary: SupervisorStatusSummary): string | undefined {
  return nonEmpty(summary.spend?.alert)
}

/**
 * 有子代理被销毁。宿主今天只报 `true`（它只知道「有」，不知道几条）；
 * 将来把条数写进同一个键时，数字同样是事实。其余形状一律不当事实。
 */
export function supervisorDisposedNoticeOf(
  summary: SupervisorStatusSummary,
): { readonly count?: number } | undefined {
  const raw = (summary as { readonly subagentDisposed?: unknown }).subagentDisposed
  if (typeof raw === 'number' && Number.isInteger(raw) && raw > 0) return { count: raw }
  if (raw === true) return {}
  return undefined
}

/** 「已停止」区域：停在哪条任务 / 为什么停 / 怎么继续。 */
export function SupervisorStopNoticeView(
  props: {
    readonly summary: SupervisorStatusSummary
    readonly t: Translate
    /** 打开宿主侧审阅报告文件的动作；没有这个能力时只保留宿主文案里的路径。 */
    readonly openPath?: (path: string, sessionId?: string) => void
    /** 当前会话 id：右侧栏 Markdown 预览按会话作用域解析文件资源地址。 */
    readonly sessionId?: string
  },
): ReactElement | null {
  const { summary, t, openPath, sessionId } = props
  const notice = supervisorStopNoticeOf(summary)
  if (notice === undefined) return null
  const task = notice.taskLabel ?? t('supervisor.stopped.task.unknown')
  const reason = notice.reason ?? t('supervisor.stopped.noReason')
  const reviewPath = summary.reviewReportPath
  const reportLink = reviewPath !== undefined && reviewPath.trim() !== '' && openPath !== undefined
    ? h('button', {
      type: 'button',
      className: 'redline-supervisor-report-link',
      title: reviewPath,
      'data-redline-supervisor-review-report': '1',
      onClick: () => { openPath(reviewPath, sessionId) },
    }, t('supervisor.stopped.openReviewReport'))
    : null
  return h('div', {
    className: 'redline-guard-alert redline-guard-alert-error',
    role: 'alert',
    'data-redline-supervisor-stopped': '1',
  },
  h('div', { className: 'redline-guard-alert-head', 'data-redline-supervisor-stopped-head': '1' },
    t('supervisor.stopped')),
  h('div', { className: 'redline-guard-alert-body', 'data-redline-supervisor-stopped-task': '1' },
    t('supervisor.stopped.task', { task })),
  h('div', { className: 'redline-guard-alert-body', 'data-redline-supervisor-stopped-why': '1' },
    t('supervisor.stopped.why', { reason })),
  reportLink,
  notice.next === undefined
    ? null
    : h('div', { className: 'redline-guard-alert-body', 'data-redline-supervisor-stopped-next': '1' },
      t('supervisor.stopped.next', { next: notice.next })))
}

/** 花费异常提醒：一条警告，不是停机。 */
export function SupervisorSpendAlertView(
  props: { readonly summary: SupervisorStatusSummary; readonly t: Translate },
): ReactElement | null {
  const alert = supervisorSpendAlertOf(props.summary)
  if (alert === undefined) return null
  return h('div', {
    className: 'redline-guard-alert redline-guard-alert-warn',
    role: 'status',
    'data-redline-supervisor-spend-alert': '1',
  }, alert)
}

/** 子代理被销毁：会话已结束，调用栈在台账里。 */
export function SupervisorDisposedNoticeView(
  props: { readonly summary: SupervisorStatusSummary; readonly t: Translate },
): ReactElement | null {
  const notice = supervisorDisposedNoticeOf(props.summary)
  if (notice === undefined) return null
  const { t } = props
  return h('div', {
    className: 'redline-guard-alert redline-guard-alert-warn',
    role: 'status',
    'data-redline-supervisor-subagent-disposed': '1',
    ...(notice.count === undefined ? {} : { 'data-redline-supervisor-subagent-disposed-count': String(notice.count) }),
  }, notice.count === undefined
    ? t('supervisor.subagentDisposed')
    : t('supervisor.subagentDisposed.count', { count: notice.count }))
}
