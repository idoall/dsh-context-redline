/**
 * Supervisor Dock — mounts the supervised run card into DSH's `conversation.input.dock`
 * slot (directly above the composer input box at the bottom of the chat).
 *
 * Behavior contract:
 *   - Ordinary (non-supervised) sessions receive `null` from `readSupervisor` and render nothing.
 *   - Active / paused runs start collapsed into a sleek single-line bar so they do not crowd
 *     the transcript while running.
 *   - Completed runs (ready for merge confirmation) and blocked / worktree-missing runs
 *     auto-expand so the human can inspect and act right above the input box.
 *   - Any fixed confirmation modal (`WorktreeMergeArea`) portals to `document.body` so it
 *     escapes the sticky composer's compositor layer.
 */

import { createElement as h, useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import type { SessionStandardProps } from '../services'
import type { ViewKit } from '../viewkit'
import {
  applyMerge as defaultApplyMerge,
  cleanupRun as defaultCleanupRun,
  previewMerge as defaultPreviewMerge,
  readSupervisor as defaultReadSupervisor,
  resumeSupervisor as defaultResumeSupervisor,
  rollbackSupervisor as defaultRollbackSupervisor,
  type MergeAppliedSnapshot,
  type MergePreviewSnapshot,
  type RedlineResult,
  type SupervisorStatusSummary,
} from '../redlineChannel'
import { handoffCollapsesForRun } from '../handoffCardCollapse'
import { WorktreeMergeArea, WorktreeMissingNotice, type WorktreeMergeAreaProps } from './contextView'
import {
  SupervisorDisposedNoticeView,
  SupervisorSpendAlertView,
  SupervisorStopNoticeView,
  supervisorDisposedNoticeOf,
  supervisorSpendAlertOf,
  supervisorStopNoticeOf,
} from './supervisorStop'
import { SupervisorCompletionSummaryView } from './supervisorCompletion'

const DOCK_POLL_MS = 3_000

/**
 * Pure policy: whether the dock should auto-expand for a given supervisor snapshot.
 *
 * Blocked / missing-worktree runs and a finished run that still needs the human's
 * merge confirmation demand immediate attention. A finished run that was ALREADY
 * merged does not: reopening the session must not expand it again (2026-12-07 user
 * request — otherwise the run card and a launch card compete for the same screen).
 * Active/paused runs stay compact until the user clicks Expand.
 */
export function shouldAutoExpandSupervisorDock(summary: SupervisorStatusSummary): boolean {
  if (summary.worktreeMissing === true) return true
  // 停机 / 花费异常 / 子代理被销毁：这三件事必须当场可见，不能只躺在展开后的正文里。
  // 判据只读摘要字段（与卡片渲染同一份），展开后不会再一次次抢回焦点（只展开一次）。
  if (supervisorStopNoticeOf(summary) !== undefined) return true
  if (supervisorSpendAlertOf(summary) !== undefined) return true
  if (supervisorDisposedNoticeOf(summary) !== undefined) return true
  if (summary.blockedReason !== undefined) return true
  if (summary.tasks.some(task => task.status === 'BLOCKED')) return true
  if (summary.status === 'blocked') return true
  if (summary.status === 'completed') {
    // One predicate for both the run dock and the launch card: merged ⇒ folded.
    return !handoffCollapsesForRun(summary)
  }
  return false
}

export interface SupervisorDockDeps {
  /** 打开审阅报告等宿主侧文件；缺省 = 不渲染可点击入口（旧宿主/测试）。 */
  readonly openPath?: (path: string, sessionId?: string) => void
  readonly readSupervisor?: (sessionId: string) => Promise<RedlineResult<SupervisorStatusSummary | null>>
  readonly previewMerge?: (
    sessionId: string,
    input: { readonly runId: string; readonly targetBranch: string },
  ) => Promise<RedlineResult<MergePreviewSnapshot>>
  readonly applyMerge?: (
    sessionId: string,
    input: { readonly runId: string; readonly targetBranch: string; readonly mergeToken: string },
  ) => Promise<RedlineResult<MergeAppliedSnapshot>>
  /** 合并之后的显式清理（`docs/26` §二十二）；缺省用真实通道。 */
  readonly cleanup?: (
    sessionId: string,
    input: { readonly runId: string; readonly force?: boolean },
  ) => Promise<RedlineResult<{ readonly alreadyClean: boolean }>>
  /** 审阅停机卡片上的两类人工选择；缺省走真实的 guard.continue / guard.rollback。 */
  readonly resumeSupervisor?: (
    sessionId: string,
    runId: string,
    options?: { readonly overrideMilestone?: boolean },
  ) => Promise<RedlineResult<SupervisorStatusSummary | null>>
  readonly rollbackSupervisor?: (
    sessionId: string,
    runId: string,
  ) => Promise<RedlineResult<SupervisorStatusSummary | null>>
  readonly pollMs?: number
}

export function makeSupervisorDock(
  kit: ViewKit,
  deps: SupervisorDockDeps = {},
): (props: SessionStandardProps) => ReactElement | null {
  const { t } = kit
  const fetchSupervisor = deps.readSupervisor ?? defaultReadSupervisor
  const fetchPreviewMerge = deps.previewMerge ?? defaultPreviewMerge
  const runApplyMerge = deps.applyMerge ?? defaultApplyMerge
  const runCleanup: WorktreeMergeAreaProps['cleanup'] = deps.cleanup ?? defaultCleanupRun
  const runResumeSupervisor = deps.resumeSupervisor ?? defaultResumeSupervisor
  const runRollbackSupervisor = deps.rollbackSupervisor ?? defaultRollbackSupervisor
  const pollMs = deps.pollMs ?? DOCK_POLL_MS
  const openPath = deps.openPath

  return function SupervisorDock(props: SessionStandardProps): ReactElement | null {
    const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
    const [summary, setSummary] = useState<SupervisorStatusSummary | null>(null)
    const [expanded, setExpanded] = useState(false)
    const pollGenRef = useRef(0)
    const prevAutoExpandRef = useRef<boolean | null>(null)
    const [busy, setBusy] = useState(false)
    const [overrideArmed, setOverrideArmed] = useState(false)
    const [rollbackArmed, setRollbackArmed] = useState(false)
    const [actionError, setActionError] = useState<string | null>(null)

    const applySnapshot = useCallback((value: SupervisorStatusSummary | null): void => {
      setSummary(value)
      if (value === null) {
        prevAutoExpandRef.current = null
        setExpanded(false)
        return
      }
      const auto = shouldAutoExpandSupervisorDock(value)
      const prev = prevAutoExpandRef.current
      if (prev === null) {
        // First snapshot for this session: follow the default policy.
        setExpanded(auto)
      } else if (!prev && auto) {
        // Transitioned into completed / blocked: surface the card automatically.
        setExpanded(true)
      }
      prevAutoExpandRef.current = auto
    }, [])

    const refreshNow = useCallback((): void => {
      if (sessionId === '') return
      const generation = pollGenRef.current
      void fetchSupervisor(sessionId).then((answer) => {
        if (pollGenRef.current !== generation || !answer.ok) return
        applySnapshot(answer.value)
      }, () => { /* transport errors are swallowed; next poll retries */ })
    }, [sessionId, applySnapshot])

    const errorTextOf = useCallback((action: 'resume' | 'rollback', message: string): string => {
      const reason = message.trim()
      if (reason === '') return t(`supervisor.${action}Failed`)
      return t('supervisor.actionFailedDetail', {
        action: t(`supervisor.${action}Failed`),
        reason,
      })
    }, [t])

    /** 人工放行：首次点击只进入确认态，第二次才发 overrideMilestone: true。 */
    const overrideMilestone = useCallback((runId: string): void => {
      if (sessionId === '' || busy) return
      if (!overrideArmed) {
        setRollbackArmed(false)
        setActionError(null)
        setOverrideArmed(true)
        return
      }
      setOverrideArmed(false)
      setBusy(true)
      setActionError(null)
      void runResumeSupervisor(sessionId, runId, { overrideMilestone: true }).then((answer) => {
        setBusy(false)
        if (!answer.ok) {
          setActionError(errorTextOf('resume', answer.message))
          return
        }
        if (answer.value !== null) applySnapshot(answer.value)
        else refreshNow()
      }, () => {
        setBusy(false)
        setActionError(t('supervisor.resumeFailed'))
      })
    }, [sessionId, busy, overrideArmed, runResumeSupervisor, applySnapshot, refreshNow, errorTextOf, t])

    /** 回退并重开最近完成的任务（同一 guard.rollback）：同样需要两次点击确认。 */
    const rollbackTask = useCallback((runId: string): void => {
      if (sessionId === '' || busy) return
      if (!rollbackArmed) {
        setOverrideArmed(false)
        setActionError(null)
        setRollbackArmed(true)
        return
      }
      setRollbackArmed(false)
      setBusy(true)
      setActionError(null)
      void runRollbackSupervisor(sessionId, runId).then((answer) => {
        setBusy(false)
        if (!answer.ok) {
          setActionError(errorTextOf('rollback', answer.message))
          return
        }
        if (answer.value !== null) applySnapshot(answer.value)
        else refreshNow()
      }, () => {
        setBusy(false)
        setActionError(t('supervisor.rollbackFailed'))
      })
    }, [sessionId, busy, rollbackArmed, runRollbackSupervisor, applySnapshot, refreshNow, errorTextOf, t])

    useEffect(() => {
      pollGenRef.current += 1
      prevAutoExpandRef.current = null
      setSummary(null)
      setExpanded(false)
      setBusy(false)
      setOverrideArmed(false)
      setRollbackArmed(false)
      setActionError(null)
      if (sessionId === '') return undefined
      let cancelled = false
      let inFlight = false
      let lastSerialized: string | null = null
      let timer: ReturnType<typeof setInterval> | null = null
      const stopPolling = (): void => {
        if (timer !== null) {
          clearInterval(timer)
          timer = null
        }
      }
      const load = (): void => {
        if (cancelled || inFlight) return
        if (typeof document !== 'undefined' && document.hidden) return
        inFlight = true
        const generation = pollGenRef.current
        void fetchSupervisor(sessionId).then((answer) => {
          inFlight = false
          if (cancelled || pollGenRef.current !== generation) return
          if (!answer.ok) return
          const value = answer.value
          if (value !== null && value.status === 'completed') stopPolling()
          const serialized = JSON.stringify(value)
          if (serialized !== lastSerialized) {
            lastSerialized = serialized
            applySnapshot(value)
          }
        }, () => {
          inFlight = false
        })
      }
      load()
      if (pollMs > 0) timer = setInterval(load, pollMs)
      const onVis = (): void => {
        if (typeof document !== 'undefined' && !document.hidden) load()
      }
      if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis)
      return () => {
        cancelled = true
        stopPolling()
        if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis)
      }
    }, [sessionId, applySnapshot])

    if (sessionId === '' || summary === null) return null

    const currentTask = summary.tasks.find(task => task.id === summary.currentTaskId)
    const blockedTask = summary.tasks.find(task => task.status === 'BLOCKED')
    // 停机块是更具体的说法：同一句原因不再用旧的两行重复一遍；
    // 运行级原因与任务级原因不同（里程碑 + 任务阻塞）时两行都留。
    const stopNotice = supervisorStopNoticeOf(summary)
    const stopped = stopNotice !== undefined
    // 里程碑/最终审阅阻塞才需要「回退重开 / 人工放行」这两类选择；普通熔断或
    // 任务级阻塞照旧只读，不能把普通停机误画成可一键放行。
    const reviewBlocked = stopped && (
      summary.blockingReview !== undefined
      || summary.goalBlockKind === 'milestone'
      || summary.blockedReason?.includes('里程碑审阅未通过') === true
      || summary.blockedReason?.includes('最终验收未通过') === true
    )
    const actionsDisabled = busy || summary.agentLive === false || summary.turnOpen === true
    const stopActions = reviewBlocked
      ? {
        busy,
        overrideArmed,
        rollbackArmed,
        showRollback: summary.worktreeMissing !== true,
        error: actionError ?? undefined,
        disabled: actionsDisabled,
        ...(summary.agentLive === false
          ? { disabledNote: t('supervisor.agentDown') }
          : summary.turnOpen === true ? { disabledNote: t('supervisor.turnOpenNote') } : {}),
        onOverride: () => { overrideMilestone(summary.runId) },
        onRollback: () => { rollbackTask(summary.runId) },
      }
      : undefined
    const chip = stopped
      ? 'redline-guard-chip redline-guard-chip-blocked'
      : `redline-guard-chip redline-guard-chip-${summary.status}`

    return h('div', {
      className: expanded ? 'redline-supervisor-dock redline-supervisor-dock-open' : 'redline-supervisor-dock',
      'data-redline-supervisor-dock': '1',
      'data-redline-supervisor-dock-expanded': expanded ? '1' : '0',
    },
    h('div', { className: 'redline-supervisor-dock-bar' },
      h('span', { className: 'redline-guard-title' }, t('supervisor.title')),
      h('span', {
        className: chip,
        ...(stopped ? { 'data-redline-supervisor-dock-stopped': '1' } : {}),
      }, t(stopped ? 'supervisor.stopped' : `supervisor.status.${summary.status}`)),
      h('span', { className: 'redline-guard-progress' }, `${summary.done}/${summary.total}`),
      !expanded && currentTask !== undefined
        ? h('span', { className: 'redline-supervisor-dock-brief', title: `${currentTask.id} ${currentTask.title}` },
          `${currentTask.id} · ${currentTask.title}`)
        : null,
      h('button', {
        type: 'button',
        className: 'redline-supervisor-dock-toggle',
        'data-redline-supervisor-dock-toggle': '1',
        'aria-expanded': expanded ? 'true' : 'false',
        onClick: () => { setExpanded(prev => !prev) },
      }, t(expanded ? 'supervisor.dock.collapse' : 'supervisor.dock.expand'))),
    !expanded
      ? null
      : h('div', { className: 'redline-supervisor-dock-body', 'data-redline-supervisor-dock-body': '1' },
        h('div', { className: 'redline-guard-run', title: summary.runId }, t('supervisor.run', { runId: summary.runId })),
        h(SupervisorCompletionSummaryView, { summary, t }),
        // 三块「看得见」的事实放在正文最前面：停在哪、为什么停、怎么继续；
        // 花费提醒与子代理销毁各自独立，都不是停机（不画成「已停止」）。
        h(SupervisorStopNoticeView, {
          summary, t, sessionId,
          ...(openPath === undefined ? {} : { openPath }),
          ...(stopActions === undefined ? {} : { actions: stopActions }),
        }),
        h(SupervisorSpendAlertView, { summary, t }),
        h(SupervisorDisposedNoticeView, { summary, t }),
        h(WorktreeMissingNotice, { summary, t }),
        h('div', {
          className: 'redline-guard-eval',
          'data-redline-supervisor-dock-tier': summary.guardTier ?? 'unknown',
        }, summary.guardTier === undefined
          ? t('supervisor.tier.unknown')
          : t('supervisor.tier', { tier: t('guard.tier.' + summary.guardTier + '.label') })),
        currentTask === undefined
          ? null
          : h('div', { className: 'redline-guard-task' },
            t(stopped && currentTask.status === 'TODO' ? 'supervisor.nextTask' : 'supervisor.task', {
              id: currentTask.id, title: currentTask.title,
            })),
        blockedTask === undefined || stopped
          ? null
          : h('div', { className: 'redline-guard-alert redline-guard-alert-error', role: 'alert' },
            t('supervisor.blocked', { reason: blockedTask.blockedReason ?? '' })),
        summary.blockedReason === undefined
          || blockedTask?.blockedReason === summary.blockedReason
          || (stopped && stopNotice.reasonSource === 'run')
          ? null
          : h('div', { className: 'redline-guard-alert redline-guard-alert-error', role: 'status', 'data-redline-supervisor-run-blocked': '1' },
            h('div', { className: 'redline-guard-alert-body' }, t('supervisor.runBlocked', { reason: summary.blockedReason }))),
        summary.setupError === undefined
          ? null
          : h('div', { className: 'redline-guard-alert redline-guard-alert-warn', role: 'alert' },
            t('supervisor.setupError', { reason: summary.setupError })),
        summary.mirror?.issueUrl === undefined
          ? null
          : h('div', { className: 'redline-guard-eval' },
            h('a', { href: summary.mirror.issueUrl, target: '_blank', rel: 'noreferrer' }, t('supervisor.mirror'))),
        summary.worktreeBranch === undefined
          ? null
          : h('div', { className: 'redline-guard-eval', 'data-redline-supervisor-dock-branch': '1' },
            t('supervisor.worktreeBranch', { branch: summary.worktreeBranch })),
        h(WorktreeMergeArea, {
          sessionId,
          summary,
          t,
          previewMerge: fetchPreviewMerge,
          applyMerge: runApplyMerge,
          cleanup: runCleanup,
          onRefresh: refreshNow,
          portalDialog: true,
        }),
        summary.evaluatorModel === undefined
          ? null
          : h('div', { className: 'redline-guard-eval' }, t('supervisor.evaluator', { model: summary.evaluatorModel })),
        summary.executorModel === undefined
          ? null
          : h('div', { className: 'redline-guard-eval' }, t('supervisor.executor', { model: summary.executorModel })),
        // 切换过执行模型之后，真正在跑的不是冻结值。只显示 executorModel 会让卡片
        // 说出一个已经不存在的路由；两值相同就不重复画，旧摘要（没有 active 值）
        // 的渲染逐字不变。两处标签都带推理等级（`status.routeLabel`），不是第二套字段。
        summary.activeExecutorModel === undefined || summary.activeExecutorModel === summary.executorModel
          ? null
          : h('div', { className: 'redline-guard-eval', 'data-redline-supervisor-dock-active-executor': '1' },
            t('supervisor.activeExecutor', { model: summary.activeExecutorModel })),
        summary.visualWitness === true
          ? h('div', { className: 'redline-guard-eval', 'data-redline-supervisor-dock-visual': '1' },
            summary.visualWitnessCount === undefined
              ? t('supervisor.visual')
              : summary.visualWitnessCount === 0
                ? t('supervisor.visual.none')
                : t('supervisor.visual.count', { count: summary.visualWitnessCount }))
          : null))
  }
}
