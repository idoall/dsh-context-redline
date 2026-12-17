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
import { WorktreeMergeArea, WorktreeMissingNotice, type WorktreeMergeAreaProps } from './worktreeMerge'
import {
  beginSummaryObservation, claimSummaryObservation, endMergeAction, mergeActionBusyOf,
  observeMergeActionSummaryRun, startMergeAction, useMergeActionBusy, useMergeActionRefresh,
  useMergeActionStart,
} from './mergeActionBus'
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
    // 卸载标记：卸载后的迟到刷新/写回包不得继续 claim/observe、setState 或通知其它面（r12 P2）。
    const mountedRef = useRef(true)
    // 最新会话标识：动作回包按「代次 + 会话」双校验，切换会话后的旧回包必须丢弃。
    const sessionIdRef = useRef(sessionId)
    sessionIdRef.current = sessionId
    // 最新摘要所属 runId：写动作回包（成功/失败/拒绝）必须与它仍相等，否则丢弃
    // （review-execution-r9 P2-1）；runId 变化也在此推进代次。
    const summaryRunIdRef = useRef<string | null>(null)
    const prevAutoExpandRef = useRef<boolean | null>(null)
    const [overrideArmed, setOverrideArmed] = useState(false)
    const [rollbackArmed, setRollbackArmed] = useState(false)
    const [actionError, setActionError] = useState<string | null>(null)
    // 同一会话任一挂载面（Dock/状态卡）的任一宿主写动作在途：Dock 的写动作必须
    // 一起禁用并清零确认态（review-execution-r8 P2-2）。
    const mergeActionBusy = useMergeActionBusy(sessionId)

    useEffect(() => {
      mountedRef.current = true
      return () => {
        mountedRef.current = false
        // 卸载也推进本地代次，任何未及复核 mountedRef 的旧回调都已失效。
        pollGenRef.current += 1
      }
    }, [])

    /** 放行与回退共用一组互斥确认态：任何写动作开始/完成或快照切换都一起清零。 */
    const resetArmed = useCallback((): void => {
      setOverrideArmed(false)
      setRollbackArmed(false)
    }, [])

    // 别的挂载面开始任一写动作时立即清零本面武装态：只用同步 action-start 通知，
    // 不依赖渲染后 effect 观察 mergeActionBusy 中间态（r8 P2-3）；结算后刷新由
    // 共享刷新通知触发，不依赖 Dock 轮询（完成态轮询已停）。
    useMergeActionStart(sessionId, resetArmed)

    const applySnapshot = useCallback((
      ownerSessionId: string,
      value: SupervisorStatusSummary | null,
      observation: number,
    ): void => {
      if (!mountedRef.current) return
      const previousRunId = summaryRunIdRef.current
      const nextRunId = value?.runId ?? null
      // 同一会话内摘要 runId 变化（含 old→null→new）：由共享总线按 per-session
      // 记录直接作废旧 run 的在途写 token（r10 P2-2）。不能只靠 WorktreeMergeArea
      // 的挂载 effect：Dock 折叠会卸载它，切会话再切回时它的上一轮 scope 也不是
      // 本会话。切走会话时不会调用本函数，所以切回同 runId 时 token 仍保留（r9）。
      // r11 P2：先按读取发起序列裁决；过期快照整份丢弃，不覆盖本面摘要，也不
      // 倒退 lastSummaryRunId 或作废其它挂载面当前 run 的在途 token。
      if (!observeMergeActionSummaryRun(ownerSessionId, nextRunId, observation)) return
      summaryRunIdRef.current = nextRunId
      if (previousRunId !== nextRunId) {
        // 同一会话内 runId 切换：旧 run 的在途刷新与写回包都不能再落回本面。
        pollGenRef.current += 1
      }
      resetArmed()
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
    }, [resetArmed])

    const refreshNow = useCallback((): void => {
      if (sessionId === '' || !mountedRef.current) return
      // 跨面刷新比任何在途轮询都新：先推进代次，让更早的 poll/refresh 回答全部失效
      // （r10 P2-1）。否则同代次的旧轮询迟到会覆盖本次刷新得到的新摘要。
      pollGenRef.current += 1
      const generation = pollGenRef.current
      // r11 P2：每次读取发起时登记跨挂载面的单调观察序列，回包交给总线裁决。
      const observation = beginSummaryObservation(sessionId)
      void fetchSupervisor(sessionId).then((answer) => {
        if (!mountedRef.current) return
        if (pollGenRef.current !== generation || sessionIdRef.current !== sessionId) return
        if (!claimSummaryObservation(sessionId, observation)) return
        if (!answer.ok) return
        applySnapshot(sessionId, answer.value, observation)
      }, () => { /* transport errors are swallowed; next poll retries */ })
    }, [sessionId, applySnapshot])
    const notifyOtherSurfaces = useMergeActionRefresh(sessionId, refreshNow)

    const errorTextOf = useCallback((action: 'resume' | 'rollback', message: string): string => {
      const reason = message.trim()
      if (reason === '') return t(`supervisor.${action}Failed`)
      return t('supervisor.actionFailedDetail', {
        action: t(`supervisor.${action}Failed`),
        reason,
      })
    }, [t])

    /**
     * Dock 的督导写动作（继续/放行/回退）共用 token 化派发：入口同步复查共享
     * 写锁（不只依赖 disabled），请求自身 finally 按 owner token 结算；旧会话/
     * 旧 run 的迟到 finally 由总线代次校验拒绝（r8 P2-2）。
     */
    const runDockWrite = useCallback((
      action: 'resume' | 'rollback',
      runId: string,
      invoke: () => Promise<RedlineResult<SupervisorStatusSummary | null>>,
    ): void => {
      if (sessionId === '' || !mountedRef.current || mergeActionBusyOf(sessionId)) return
      const token = startMergeAction(sessionId, runId)
      resetArmed()
      setActionError(null)
      // 动作开始即推进代次并记下所属会话：在途轮询/迟到回包都按这一代校验。
      pollGenRef.current += 1
      const generation = pollGenRef.current
      // r11 P2：动作回包也是摘要来源；发起动作时登记观察序列，迟到旧回包整份丢弃。
      const observation = beginSummaryObservation(sessionId)
      const ownerSession = sessionId
      const ownerRunId = runId
      const stillOwns = (): boolean => mountedRef.current
        && pollGenRef.current === generation
        && sessionIdRef.current === ownerSession
        && summaryRunIdRef.current === ownerRunId
      const fail = (message: string): void => { setActionError(errorTextOf(action, message)) }
      let request: Promise<RedlineResult<SupervisorStatusSummary | null>>
      try {
        request = invoke()
      } catch (error) {
        if (stillOwns() && claimSummaryObservation(ownerSession, observation)) {
          fail(error instanceof Error ? error.message : '')
        }
        endMergeAction(token)
        return
      }
      void Promise.resolve(request).then((answer) => {
        if (!stillOwns()) return
        if (!claimSummaryObservation(ownerSession, observation)) return
        pollGenRef.current += 1
        resetArmed()
        if (!answer.ok) {
          fail(answer.message)
          return
        }
        if (answer.value !== null) applySnapshot(ownerSession, answer.value, observation)
        else refreshNow()
        // 共享刷新：同一会话的其它挂载面（状态卡）必须重读摘要，完成态轮询已停也不依赖轮询；
        // 本面已经应用了动作回包，跳过自身的刷新订阅（r9 P1）。
        notifyOtherSurfaces()
      }, (error: unknown) => {
        if (!stillOwns()) return
        if (!claimSummaryObservation(ownerSession, observation)) return
        pollGenRef.current += 1
        resetArmed()
        fail(error instanceof Error ? error.message : '')
      }).finally(() => {
        // 只结算本次请求的 owner token；旧代/旧 run 的迟到 finally 不会解开新动作。
        endMergeAction(token)
      })
    }, [sessionId, resetArmed, errorTextOf, applySnapshot, refreshNow, notifyOtherSurfaces])

    /** 普通「继续运行（重试审阅）」：一次点击、不带 overrideMilestone。 */
    const retryReview = useCallback((runId: string): void => {
      if (sessionId === '' || mergeActionBusyOf(sessionId)) return
      runDockWrite('resume', runId, () => runResumeSupervisor(sessionId, runId))
    }, [sessionId, runDockWrite, runResumeSupervisor])

    /** 显式人工放行本轮：首次点击只进入确认态，第二次才发 overrideMilestone: true。 */
    const overrideMilestone = useCallback((runId: string): void => {
      if (sessionId === '' || mergeActionBusyOf(sessionId)) return
      if (!overrideArmed) {
        setRollbackArmed(false)
        setActionError(null)
        setOverrideArmed(true)
        return
      }
      runDockWrite('resume', runId, () => runResumeSupervisor(sessionId, runId, { overrideMilestone: true }))
    }, [sessionId, overrideArmed, runDockWrite, runResumeSupervisor])

    /** 回退并重开最近完成的任务（同一 guard.rollback）：同样需要两次点击确认。 */
    const rollbackTask = useCallback((runId: string): void => {
      if (sessionId === '' || mergeActionBusyOf(sessionId)) return
      if (!rollbackArmed) {
        setOverrideArmed(false)
        setActionError(null)
        setRollbackArmed(true)
        return
      }
      runDockWrite('rollback', runId, () => runRollbackSupervisor(sessionId, runId))
    }, [sessionId, rollbackArmed, runDockWrite, runRollbackSupervisor])

    useEffect(() => {
      pollGenRef.current += 1
      summaryRunIdRef.current = null
      prevAutoExpandRef.current = null
      setSummary(null)
      setExpanded(false)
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
        if (!mountedRef.current || cancelled || inFlight) return
        if (typeof document !== 'undefined' && document.hidden) return
        inFlight = true
        const generation = pollGenRef.current
        // r11 P2：轮询也登记跨挂载面的观察序列，防止另面已观察新摘要后旧 A 覆盖/作废 token。
        const observation = beginSummaryObservation(sessionId)
        void fetchSupervisor(sessionId).then((answer) => {
          inFlight = false
          if (!mountedRef.current || cancelled || pollGenRef.current !== generation) return
          if (sessionIdRef.current !== sessionId) return
          if (!claimSummaryObservation(sessionId, observation)) return
          if (!answer.ok) return
          const value = answer.value
          if (value !== null && value.status === 'completed') stopPolling()
          const serialized = JSON.stringify(value)
          if (serialized !== lastSerialized) {
            lastSerialized = serialized
            applySnapshot(sessionId, value, observation)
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
      || summary.reviewGate !== undefined
      || summary.blockedReason?.includes('里程碑审阅未通过') === true
      || summary.blockedReason?.includes('最终验收未通过') === true
    )
    const reviewRetryable = summary.reviewGate?.outcome === 'insufficient'
    const actionsDisabled = mergeActionBusy || summary.agentLive === false || summary.turnOpen === true
    const stopActions = reviewBlocked
      ? {
        busy: mergeActionBusy,
        // insufficient 同时给两条动作：普通继续/重试审阅（一次点击、无 override）与
        // 显式人工放行本轮（二次确认、带 overrideMilestone: true）；文案由
        // SupervisorStopNoticeView 的固定 key 渲染，不再用 override 文案冒充普通继续。
        showRetry: reviewRetryable,
        overrideArmed,
        rollbackArmed,
        showRollback: summary.worktreeMissing !== true,
        error: actionError ?? undefined,
        disabled: actionsDisabled,
        ...(summary.agentLive === false
          ? { disabledNote: t('supervisor.agentDown') }
          : summary.turnOpen === true ? { disabledNote: t('supervisor.turnOpenNote') } : {}),
        onRetry: () => { retryReview(summary.runId) },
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
        // 手动折叠/展开也是一次界面动作：与轮询快照、动作回包一致，先清零所有二次确认态。
        onClick: () => { resetArmed(); setExpanded(prev => !prev) },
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
          // 成功刷新走共享总线通知（Dock 与状态卡两侧都会重读摘要）；
          // 确认态清理由 onActionStart 与同步 action-start 订阅共同保证。
          onActionStart: () => { resetArmed() },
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
