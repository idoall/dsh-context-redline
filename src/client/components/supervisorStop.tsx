/**
 * 「已停止」「花费异常」「子代理被销毁」三块必须被看见的事实。
 *
 * 判据只有摘要字段：`phase` / `spend` / `subagent*` / `blockingReview`。
 * 停机原因与「下一步」来自宿主 `runtime-copy.ts` 的同一份 copy；审阅停机时，
 * 卡片额外展示宿主摘要里的结构化审阅发现（审阅人原文，客户端只排版）。
 *
 * 旧摘要把这些键删掉了 = 老宿主：三块都不画，卡片保持原样（缺省 ≠ 0）。
 */

import { createElement as h, type ReactElement } from 'react'
import type { Translate } from '../i18n'
import type { SupervisorStatusSummary } from '../redlineChannel'
import {
  reviewFindingHeadlineOf,
  type SupervisorBlockingReview,
  type SupervisorReviewFinding,
} from '../../shared/redline-supervisor'

/** 宿主 `runtime-copy.ts` 的 `compose()` 分段标记（唯一一份格式在这个词上）。 */
const NEXT_MARKER = '下一步：'

/** 停机原因来自哪一层：任务级优先于运行级，用于界面去重。 */
export type SupervisorStopReasonSource = 'task' | 'run' | 'spend' | 'none'

/** 停机区的三行：停在哪条任务 / 为什么停 / 怎么继续。 */
export interface SupervisorStopNotice {
  readonly taskLabel?: string
  /** 宿主 copy 的「发生了什么…缺什么…」；没有记录时缺省（不编造原因）。 */
  readonly reason?: string
  /** 宿主 copy 的「下一步」；没有这一段的旧文案缺省。 */
  readonly next?: string
  readonly reasonSource: SupervisorStopReasonSource
  /** 审阅停机时的结构化发现（从审阅报告的裁决段提取，缺省=旧宿主/无报告）。 */
  readonly review?: SupervisorBlockingReview
}

/** 卡片上的两类人工选择：都需二次确认；由宿主原来的 guard.continue / guard.rollback 执行。 */
export interface SupervisorStopActions {
  readonly busy?: boolean
  readonly disabled?: boolean
  readonly disabledNote?: string
  /** insufficient 闸门：提供一次点击、不带 overrideMilestone 的普通继续/重试审阅。 */
  readonly showRetry?: boolean
  readonly overrideArmed?: boolean
  readonly rollbackArmed?: boolean
  readonly showRollback?: boolean
  readonly error?: string
  /** 普通继续/重试审阅（不带 override）；只有 showRetry 为真时渲染。 */
  readonly onRetry?: () => void
  readonly onOverride: () => void
  readonly onRollback: () => void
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
  const fromTask = nonEmpty(blockedTask?.blockedReason)
  const fromRun = nonEmpty(summary.blockedReason)
  const fromSpend = nonEmpty(summary.spend?.stopReason)
  const reason = fromTask ?? fromRun ?? fromSpend
  const reasonSource: SupervisorStopReasonSource = fromTask !== undefined
    ? 'task'
    : fromRun !== undefined ? 'run' : fromSpend !== undefined ? 'spend' : 'none'
  const task = blockedTask ?? summary.tasks.find(item => item.id === summary.currentTaskId)
  const taskLabel = task === undefined ? undefined : task.id + ' · ' + task.title
  const parts = reason === undefined ? {} : splitStopCopy(reason)
  const review = summary.blockingReview
  return {
    ...(taskLabel === undefined ? {} : { taskLabel }),
    ...parts,
    reasonSource,
    ...(review === undefined ? {} : { review }),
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

function reviewFindingItemOf(item: SupervisorReviewFinding, index: number): ReactElement {
  const headline = reviewFindingHeadlineOf(item.detail)
  return h('li', { className: 'redline-guard-review-item', key: String(index) },
    h('div', { className: 'redline-guard-review-headline' }, headline),
    headline === item.detail
      ? null
      : h('div', { className: 'redline-guard-review-detail' }, item.detail))
}

function reviewFindingGroupOf(
  items: readonly SupervisorReviewFinding[],
  key: 'functional' | 'process',
  title: string,
): ReactElement | null {
  if (items.length === 0) return null
  return h('div', {
    className: 'redline-guard-review-group',
    'data-redline-supervisor-review': key,
  },
  h('div', { className: 'redline-guard-review-group-title' }, title),
  h('ol', { className: 'redline-guard-review-list' },
    ...items.map((item, index) => reviewFindingItemOf(item, index))))
}

/** 普通重试的可操作指引：只在真实渲染了重试按钮时出现，fail/旧摘要不点名不存在的动作。 */
function retryHintOf(actions: SupervisorStopActions | undefined, t: Translate): ReactElement | null {
  const retryVisible = actions?.showRetry === true && actions.onRetry !== undefined
  return retryVisible
    ? h('div', {
      className: 'redline-guard-alert-body',
      'data-redline-supervisor-stopped-retry-hint': '1',
    }, t('supervisor.stopped.review.retryHint'))
    : null
}

function stopActionsOf(actions: SupervisorStopActions, t: Translate): ReactElement {
  const disabled = actions.busy === true || actions.disabled === true
  const rollbackVisible = actions.showRollback !== false
  const retryVisible = actions.showRetry === true && actions.onRetry !== undefined
  return h('div', { className: 'redline-guard-actions', 'data-redline-supervisor-stop-actions': '1' },
    // insufficient：两条清晰动作——普通「继续运行（重试审阅）」一次点击、不带
    // override；显式「人工放行本轮」仍要二次确认才发送 overrideMilestone: true。
    // fail 耗尽只保留显式放行（二次确认），普通继续会被宿主拒绝。
    !retryVisible
      ? null
      : h('button', {
        type: 'button',
        className: 'redline-confirm-btn redline-confirm-btn-ok',
        'data-redline-supervisor-resume': '1',
        disabled,
        onClick: actions.onRetry,
      }, t('supervisor.stopped.review.retry')),
    h('button', {
      type: 'button',
      className: 'redline-confirm-btn redline-confirm-btn-ok',
      // fail 闸门没有普通重试按钮，保留既有 resume 选择器指向显式放行按钮；
      // insufficient 的重试按钮已占用 resume，显式放行用 override 选择器区分。
      ...(retryVisible ? {} : { 'data-redline-supervisor-resume': '1' }),
      'data-redline-supervisor-override': '1',
      disabled,
      onClick: actions.onOverride,
    }, actions.overrideArmed === true
      ? t('supervisor.stopped.review.overrideArmed')
      : t('supervisor.stopped.review.override')),
    !rollbackVisible
      ? null
      : h('button', {
        type: 'button',
        className: 'redline-confirm-btn redline-confirm-btn-danger',
        'data-redline-supervisor-rollback': '1',
        disabled,
        onClick: actions.onRollback,
      }, actions.rollbackArmed === true
        ? t('supervisor.stopped.review.rollbackArmed')
        : t('supervisor.stopped.review.rollback')),
    disabled && actions.disabledNote !== undefined && actions.disabledNote !== ''
      ? h('div', { className: 'redline-guard-note', role: 'status', 'data-redline-supervisor-stop-disabled-note': '1' }, actions.disabledNote)
      : null,
    actions.error === undefined || actions.error === ''
      ? null
      : h('div', {
        className: 'redline-guard-alert redline-guard-alert-error',
        role: 'alert',
        'data-redline-supervisor-stopped-error': '1',
      }, actions.error))
}

/** 可点击的「查看审阅报告」：宿主给出报告绝对路径且当前部署能打开文件时才画。 */
function reviewReportLinkOf(
  summary: SupervisorStatusSummary,
  t: Translate,
  openPath?: (path: string, sessionId?: string) => void,
  sessionId?: string,
): ReactElement | null {
  const reviewPath = summary.reviewReportPath
  if (reviewPath === undefined || reviewPath.trim() === '' || openPath === undefined) return null
  return h('button', {
    type: 'button',
    className: 'redline-supervisor-report-link',
    title: reviewPath,
    'data-redline-supervisor-review-report': '1',
    onClick: () => { openPath(reviewPath, sessionId) },
  }, t('supervisor.stopped.openReviewReport'))
}

/**
 * 审阅停机卡片：用审阅人原文列出「为什么没通过」，并把人可以做的两类选择
 * 直接放在卡片里。这里不重新判断是否通过——那是宿主摘要与审阅结果的职责。
 */
function reviewStopNoticeOf(
  notice: SupervisorStopNotice,
  review: SupervisorBlockingReview,
  t: Translate,
  actions?: SupervisorStopActions,
  summary?: SupervisorStatusSummary,
  openPath?: (path: string, sessionId?: string) => void,
  sessionId?: string,
): ReactElement {
  const batch = review.batchTaskIds.join('、')
  const where = review.kind === 'final'
    ? t('supervisor.stopped.review.whereFinal')
    : batch === ''
      ? t('supervisor.stopped.review.whereGeneric')
      : t('supervisor.stopped.review.where', { batch, round: String(review.round) })
  const functional = review.findings.filter(item => item.kind === 'functional')
  const process = review.findings.filter(item => item.kind === 'process')
  return h('div', {
    className: 'redline-guard-alert redline-guard-alert-error',
    role: 'alert',
    'data-redline-supervisor-stopped': '1',
    'data-redline-supervisor-stopped-review': review.kind,
  },
  h('div', { className: 'redline-guard-alert-head', 'data-redline-supervisor-stopped-head': '1' },
    t('supervisor.stopped')),
  h('div', { className: 'redline-guard-alert-body', 'data-redline-supervisor-stopped-where': '1' }, where),
  h('div', { className: 'redline-guard-alert-body', 'data-redline-supervisor-stopped-why': '1' },
    t('supervisor.stopped.review.why')),
  review.findings.length === 0
    ? h('div', { className: 'redline-guard-alert-body', 'data-redline-supervisor-stopped-no-findings': '1' },
      t('supervisor.stopped.review.noFindings'))
    : null,
  reviewFindingGroupOf(functional, 'functional',
    t('supervisor.stopped.review.functional', { count: String(functional.length) })),
  reviewFindingGroupOf(process, 'process',
    t('supervisor.stopped.review.process')),
  review.reportPath === undefined
    ? null
    : h('div', {
      className: 'redline-guard-alert-body redline-guard-review-report',
      'data-redline-supervisor-review-report-path': '1',
    }, t('supervisor.stopped.review.report', { path: review.reportPath })),
  summary === undefined ? null : reviewReportLinkOf(summary, t, openPath, sessionId),
  retryHintOf(actions, t),
  h('div', { className: 'redline-guard-alert-body', 'data-redline-supervisor-stopped-next': '1' },
    t('supervisor.stopped.review.next')),
  actions === undefined ? null : stopActionsOf(actions, t))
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
    readonly actions?: SupervisorStopActions
  },
): ReactElement | null {
  const { summary, t, openPath, sessionId, actions } = props
  const notice = supervisorStopNoticeOf(summary)
  if (notice === undefined) return null
  if (notice.review !== undefined) {
    return reviewStopNoticeOf(notice, notice.review, t, actions, summary, openPath, sessionId)
  }
  const task = notice.taskLabel ?? t('supervisor.stopped.task.unknown')
  const reason = notice.reason ?? t('supervisor.stopped.noReason')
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
  reviewReportLinkOf(summary, t, openPath, sessionId),
  notice.next === undefined
    ? null
    : h('div', { className: 'redline-guard-alert-body', 'data-redline-supervisor-stopped-next': '1' },
      t('supervisor.stopped.next', { next: notice.next })),
  // 真实 insufficient 摘要没有 blockingReview，走本通用分支；重试指引同样按真实动作渲染。
  retryHintOf(actions, t),
  actions === undefined ? null : stopActionsOf(actions, t))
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
