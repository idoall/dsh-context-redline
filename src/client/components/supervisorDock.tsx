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
 *   - WP2: the Dock also owns the former status-card supervisor capabilities (block row,
 *     hostGoal display, model switch/fallback, breathe handoff, generic rollback, action
 *     failure notices, shared merge-action lock / armed-state clearing).
 */

import { createElement as h, useCallback, useEffect, useRef, useState, type ChangeEvent, type ReactElement } from 'react'
import type { SessionStandardProps } from '../services'
import type { ViewKit } from '../viewkit'
import {
  applyMerge as defaultApplyMerge,
  breatheSupervisor as defaultBreatheSupervisor,
  cleanupRun as defaultCleanupRun,
  previewMerge as defaultPreviewMerge,
  readCarrierModels as defaultReadCarrierModels,
  readSupervisor as defaultReadSupervisor,
  resumeSupervisor as defaultResumeSupervisor,
  rollbackSupervisor as defaultRollbackSupervisor,
  switchSupervisor as defaultSwitchSupervisor,
  type CarrierModelOption,
  type MergeAppliedSnapshot,
  type MergePreviewSnapshot,
  type RedlineResult,
  type SupervisorBreatheResult,
  type SupervisorStatusSummary,
  type SupervisorSwitchInput,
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
import {
  SupervisorBlockRow, SupervisorBreatheButton, canBreatheSupervisor, expireActionNoticesOf,
  supervisorActionErrorTextOf, supervisorBlockedRunOf, supervisorEffectiveStatusOf,
  supervisorHostGoalOf, supervisorHostStoppedOf, supervisorL1CardOf, supervisorReviewGateStateOf,
  type ActionNoticeBaseline, type SupervisorActionError,
} from './supervisorControls'

const DOCK_POLL_MS = 3_000

/** 写动作抛出的原因：Error 取 message，非 Error 用 String(error) 保留可操作原因（不得变成空串）。 */
function supervisorActionErrorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 模型目录归属键：只有当前摘要阻塞且 agent 存活时才属于某个可加载目录的会话/run。 */
function catalogOwnerKeyOf(ownerSessionId: string, value: SupervisorStatusSummary | null): string | null {
  if (value === null || value.agentLive === false || !supervisorBlockedRunOf(value)) return null
  return `${ownerSessionId}\u0000${value.runId}`
}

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
  /** WP2：模型切换、换气、评估模型目录与换气后的会话跳转。 */
  readonly switchSupervisor?: (
    sessionId: string,
    input: SupervisorSwitchInput,
  ) => Promise<RedlineResult<SupervisorStatusSummary | null>>
  readonly breatheSupervisor?: (
    sessionId: string,
    runId: string,
  ) => Promise<RedlineResult<SupervisorBreatheResult>>
  readonly readCarrierModels?: () => Promise<RedlineResult<{ readonly models: readonly CarrierModelOption[] }>>
  readonly openSession?: (sessionId: string) => void
  readonly pollMs?: number
}

interface SwitchModelOption {
  readonly provider: string
  readonly model: string
  readonly label: string
  readonly efforts: readonly { readonly id: string; readonly name: string }[]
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
  const runSwitchSupervisor = deps.switchSupervisor ?? defaultSwitchSupervisor
  const runBreatheSupervisor = deps.breatheSupervisor ?? defaultBreatheSupervisor
  const fetchCarrierModels = deps.readCarrierModels ?? defaultReadCarrierModels
  const openSession = deps.openSession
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
    // 模型目录请求代次与归属键：切会话/切 run/阻塞解除/agentDown/卸载都推进代次，
    // 旧 run 的迟到目录回包不得写回新摘要的界面（review-fix3 P2）。
    const catalogGenRef = useRef(0)
    const catalogOwnerKeyRef = useRef<string | null>(null)
    const prevAutoExpandRef = useRef<boolean | null>(null)
    // 回退、人工放行与换气共用互斥确认态：任一写动作开始/完成或快照切换都一起清零。
    const [overrideArmed, setOverrideArmed] = useState(false)
    const [rollbackArmed, setRollbackArmed] = useState(false)
    const [breatheArmed, setBreatheArmed] = useState(false)
    // Which action failed, so the card never labels a failed continue as a failed rollback.
    const [supervisorError, setSupervisorError] = useState<SupervisorActionError | null>(null)
    // `goalResumed:false` / `resumeRefused` are ACTION results, not durable ledger facts.
    const [goalResumeHint, setGoalResumeHint] = useState(false)
    const [resumeRefused, setResumeRefused] = useState<string | null>(null)
    // 上一动作提示所依赖的运行进度基线：轮询/刷新据此清掉过期动作提示。
    const lastProgressRef = useRef<ActionNoticeBaseline | null>(null)
    // 显式评估模型选择器：目录只属于触发它加载的 blocked run/会话。
    const [switchModels, setSwitchModels] = useState<readonly SwitchModelOption[]>([])
    const [switchTarget, setSwitchTarget] = useState('')
    const [switchEffort, setSwitchEffort] = useState('')
    // 同一会话任一挂载面/实例的宿主写动作在途（当前 UI 只有 Dock，WorktreeMergeArea
    // 也经同一总线）：Dock 的写动作必须一起禁用并清零确认态（review-execution-r8 P2-2）。
    const mergeActionBusy = useMergeActionBusy(sessionId)

    useEffect(() => {
      mountedRef.current = true
      return () => {
        mountedRef.current = false
        // 卸载也推进本地代次，任何未及复核 mountedRef 的旧回调都已失效。
        pollGenRef.current += 1
        catalogGenRef.current += 1
      }
    }, [])

    /** 放行、回退与换气共用一组互斥确认态：任何写动作开始/完成或快照切换都一起清零。 */
    const resetArmed = useCallback((): void => {
      setOverrideArmed(false)
      setRollbackArmed(false)
      setBreatheArmed(false)
    }, [])

    // 别的挂载面开始任一写动作时立即清零本面武装态：只用同步 action-start 通知，
    // 不依赖渲染后 effect 观察 mergeActionBusy 中间态（r8 P2-3）；结算后刷新由
    // 共享刷新通知触发，不依赖 Dock 轮询（完成态轮询已停）。
    useMergeActionStart(sessionId, resetArmed)

    const applySnapshot = useCallback((
      ownerSessionId: string,
      value: SupervisorStatusSummary | null,
      observation: number,
    ): boolean => {
      if (!mountedRef.current) return false
      const previousRunId = summaryRunIdRef.current
      const nextRunId = value?.runId ?? null
      // 同一会话内摘要 runId 变化（含 old→null→new）：共享总线按 per-session
      // 记录直接作废旧 run 的在途写 token（r10 P2-2）。
      // r11 P2：先按读取发起序列裁决；过期快照整份丢弃，不覆盖本面摘要。
      if (!observeMergeActionSummaryRun(ownerSessionId, nextRunId, observation)) return false
      summaryRunIdRef.current = nextRunId
      const nextCatalogOwner = catalogOwnerKeyOf(ownerSessionId, value)
      if (catalogOwnerKeyRef.current !== nextCatalogOwner) {
        // 阻塞资格/agentDown/所属会话变化：未回包的目录请求立即失效（不等 passive cleanup）。
        catalogOwnerKeyRef.current = nextCatalogOwner
        catalogGenRef.current += 1
      }
      if (previousRunId !== nextRunId) {
        // 同一会话内 runId 切换：旧 run 的在途刷新与写回包都不能再落回本面。
        pollGenRef.current += 1
        catalogGenRef.current += 1
        // 模型目录与显式评估模型选择只属于加载它的 run；run 真正切换时一起清空。
        setSwitchModels([])
        setSwitchTarget('')
        setSwitchEffort('')
      }
      resetArmed()
      setSummary(value)
      if (value === null) {
        prevAutoExpandRef.current = null
        setExpanded(false)
        return true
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
      return true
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
        const value = answer.value
        const expiry = expireActionNoticesOf(lastProgressRef.current, value)
        resetArmed()
        if (!applySnapshot(sessionId, value, observation)) return
        if (expiry.stale) {
          setGoalResumeHint(false)
          setResumeRefused(null)
        }
        if (expiry.unblocked) setResumeRefused(null)
        lastProgressRef.current = value === null ? null : { status: value.status, done: value.done }
      }, () => { /* transport errors are swallowed; next poll retries */ })
    }, [sessionId, applySnapshot, resetArmed, fetchSupervisor])
    const notifyOtherSurfaces = useMergeActionRefresh(sessionId, refreshNow)

    const errorTextOf = useCallback((error: SupervisorActionError): string => (
      supervisorActionErrorTextOf(t, error)
    ), [t])

    /**
     * Dock 的督导写动作（继续/放行/回退/换气/切模型）共用 token 化派发：入口同步复查共享
     * 写锁（不只依赖 disabled），请求自身 finally 按 owner token 结算；旧会话/
     * 旧 run 的迟到 finally 由总线代次校验拒绝（r8 P2-2）。
     */
    const runDockWrite = useCallback(<T,>(
      action: SupervisorActionError['action'],
      runId: string,
      invoke: () => Promise<RedlineResult<T>>,
      onAnswer: (answer: RedlineResult<T>, observation: number) => void,
    ): void => {
      if (sessionId === '' || !mountedRef.current || mergeActionBusyOf(sessionId)) return
      const token = startMergeAction(sessionId, runId)
      resetArmed()
      setSupervisorError(null)
      setGoalResumeHint(false)
      setResumeRefused(null)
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
      const fail = (message: string, code?: string): void => {
        setSupervisorError({ action, message, ...(code === undefined ? {} : { code }) })
      }
      let request: Promise<RedlineResult<T>>
      try {
        request = invoke()
      } catch (error) {
        if (stillOwns() && claimSummaryObservation(ownerSession, observation)) {
          fail(supervisorActionErrorMessageOf(error))
        }
        endMergeAction(token)
        return
      }
      void Promise.resolve(request).then((answer) => {
        if (!stillOwns()) return
        if (!claimSummaryObservation(ownerSession, observation)) return
        pollGenRef.current += 1
        resetArmed()
        // onAnswer 内的异常（如换气成功后的会话跳转抛错）也必须被捕获并显示为动作错误；
        // 不把异常吞成成功，也不在 onRejected 重复结算/重复报错。
        try {
          onAnswer(answer, observation)
          if (answer.ok) notifyOtherSurfaces()
        } catch (error) {
          if (mountedRef.current && sessionIdRef.current === ownerSession) {
            fail(supervisorActionErrorMessageOf(error))
          }
        }
      }, (error: unknown) => {
        if (!stillOwns()) return
        if (!claimSummaryObservation(ownerSession, observation)) return
        pollGenRef.current += 1
        resetArmed()
        fail(supervisorActionErrorMessageOf(error))
      }).finally(() => {
        // 只结算本次请求的 owner token；旧代/旧 run 的迟到 finally 不会解开新动作。
        endMergeAction(token)
      })
    }, [sessionId, resetArmed, notifyOtherSurfaces])

    const applySummaryAction = useCallback((
      ownerSession: string,
      action: 'resume' | 'rollback' | 'switch',
      answer: RedlineResult<SupervisorStatusSummary | null>,
      observation: number,
    ): void => {
      if (!answer.ok) {
        setSupervisorError({ action, message: answer.message, code: answer.code })
        return
      }
      const value = answer.value
      if (value === null) {
        refreshNow()
        return
      }
      if (!applySnapshot(ownerSession, value, observation)) return
      setGoalResumeHint(value.goalResumed === false)
      setResumeRefused(value.resumeRefused ?? null)
      lastProgressRef.current = { status: value.status, done: value.done }
    }, [applySnapshot, refreshNow])

    /** 普通「继续运行（重试审阅）」：一次点击、不带 overrideMilestone。 */
    const retryReview = useCallback((runId: string): void => {
      if (sessionId === '' || mergeActionBusyOf(sessionId)) return
      runDockWrite('resume', runId, () => runResumeSupervisor(sessionId, runId),
        (answer, observation) => { applySummaryAction(sessionId, 'resume', answer, observation) })
    }, [sessionId, runDockWrite, runResumeSupervisor, applySummaryAction])

    /** 显式人工放行本轮：首次点击只进入确认态，第二次才发 overrideMilestone: true。 */
    const overrideMilestone = useCallback((runId: string): void => {
      if (sessionId === '' || mergeActionBusyOf(sessionId)) return
      if (!overrideArmed) {
        resetArmed()
        setSupervisorError(null)
        setOverrideArmed(true)
        return
      }
      runDockWrite('resume', runId, () => runResumeSupervisor(sessionId, runId, { overrideMilestone: true }),
        (answer, observation) => { applySummaryAction(sessionId, 'resume', answer, observation) })
    }, [sessionId, overrideArmed, runDockWrite, runResumeSupervisor, resetArmed, applySummaryAction])

    /** 回退并重开最近完成的任务（同一 guard.rollback）：同样需要两次点击确认。 */
    const rollbackTask = useCallback((runId: string): void => {
      if (sessionId === '' || mergeActionBusyOf(sessionId)) return
      if (!rollbackArmed) {
        resetArmed()
        setSupervisorError(null)
        setRollbackArmed(true)
        return
      }
      runDockWrite('rollback', runId, () => runRollbackSupervisor(sessionId, runId),
        (answer, observation) => { applySummaryAction(sessionId, 'rollback', answer, observation) })
    }, [sessionId, rollbackArmed, runDockWrite, runRollbackSupervisor, resetArmed, applySummaryAction])

    // 通用恢复按钮（阻塞/宿主目标停止/台账暂停）：一次点击继续，
    // 审阅 fail 闸门（milestoneBlocked）保持二次确认的显式放行语义。
    const resumeSupervisorRun = (): void => {
      if (summary === null || sessionId === '' || mergeActionBusyOf(sessionId)) return
      if (milestoneBlocked && !overrideArmed) {
        resetArmed()
        setOverrideArmed(true)
        return
      }
      resetArmed()
      const runId = summary.runId
      runDockWrite('resume', runId,
        () => runResumeSupervisor(sessionId, runId, milestoneBlocked ? { overrideMilestone: true } : undefined),
        (answer, observation) => { applySummaryAction(sessionId, 'resume', answer, observation) })
    }

    const overrideSupervisorRun = (): void => {
      if (summary === null || sessionId === '' || mergeActionBusyOf(sessionId)) return
      if (!overrideArmed) {
        resetArmed()
        setSupervisorError(null)
        setOverrideArmed(true)
        return
      }
      resetArmed()
      const runId = summary.runId
      runDockWrite('resume', runId,
        () => runResumeSupervisor(sessionId, runId, { overrideMilestone: true }),
        (answer, observation) => { applySummaryAction(sessionId, 'resume', answer, observation) })
    }

    const rollbackSupervisorRun = (): void => {
      if (summary === null) return
      rollbackTask(summary.runId)
    }

    const switchSupervisorModel = (role: 'executor' | 'evaluator'): void => {
      if (summary === null || sessionId === '' || mergeActionBusyOf(sessionId)) return
      resetArmed()
      const runId = summary.runId
      runDockWrite('switch', runId,
        () => runSwitchSupervisor(sessionId, { runId, role, resume: true }),
        (answer, observation) => { applySummaryAction(sessionId, 'switch', answer, observation) })
    }

    const switchEvaluatorTo = (): void => {
      if (summary === null || switchTarget === '' || sessionId === '' || mergeActionBusyOf(sessionId)) return
      const picked = switchModels.find(model => `${model.provider}/${model.model}` === switchTarget)
      if (picked === undefined) return
      // Only a level this model actually advertises; a stale selection must not reach the host.
      const effort = picked.efforts.some(level => level.id === switchEffort) ? switchEffort : ''
      resetArmed()
      const runId = summary.runId
      runDockWrite('switch', runId,
        () => runSwitchSupervisor(sessionId, {
          runId,
          role: 'evaluator',
          route: {
            provider: picked.provider,
            model: picked.model,
            ...(effort === '' ? {} : { reasoningEffort: effort }),
          },
          resume: true,
        }),
        (answer, observation) => {
          if (!answer.ok) {
            applySummaryAction(sessionId, 'switch', answer, observation)
            return
          }
          applySummaryAction(sessionId, 'switch', answer, observation)
          setSwitchTarget('')
          setSwitchEffort('')
        })
    }

    const breatheSupervisorRun = (): void => {
      if (summary === null || sessionId === '' || mergeActionBusyOf(sessionId)) return
      if (summary.agentLive === false) return
      if (!breatheArmed) {
        resetArmed()
        setBreatheArmed(true)
        return
      }
      resetArmed()
      const runId = summary.runId
      const ownerSession = sessionId
      runDockWrite('breathe', runId, () => runBreatheSupervisor(ownerSession, runId), (answer, observation) => {
        if (!answer.ok) {
          setSupervisorError({ action: 'breathe', message: answer.message, code: answer.code })
          return
        }
        // The answer's session owns the run now. Clearing the old card prevents a
        // stale 3-second poll from repainting a run this session no longer owns.
        openSession?.(answer.value.sessionId)
        applySnapshot(ownerSession, null, observation)
      })
    }

    const actOnSupervisorBlock = (actionId: string): void => {
      switch (actionId) {
        case 'switch-evaluator': switchSupervisorModel('evaluator'); break
        case 'switch-executor': switchSupervisorModel('executor'); break
        case 'resume':
        case 'review': resumeSupervisorRun(); break
        case 'rollback': rollbackSupervisorRun(); break
        default: break
      }
    }

    useEffect(() => {
      pollGenRef.current += 1
      catalogGenRef.current += 1
      catalogOwnerKeyRef.current = null
      summaryRunIdRef.current = null
      prevAutoExpandRef.current = null
      lastProgressRef.current = null
      setSummary(null)
      setExpanded(false)
      setOverrideArmed(false)
      setRollbackArmed(false)
      setBreatheArmed(false)
      setSupervisorError(null)
      setGoalResumeHint(false)
      setResumeRefused(null)
      setSwitchModels([])
      setSwitchTarget('')
      setSwitchEffort('')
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
          const expiry = expireActionNoticesOf(lastProgressRef.current, value)
          if (expiry.stale) {
            setGoalResumeHint(false)
            setResumeRefused(null)
          }
          if (expiry.unblocked) setResumeRefused(null)
          lastProgressRef.current = value === null ? null : { status: value.status, done: value.done }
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
    }, [sessionId, applySnapshot, fetchSupervisor, pollMs])

    const blockedRun = summary !== null && supervisorBlockedRunOf(summary)
    const supervisorAgentDown = summary !== null && summary.agentLive === false
    const blockedRunId = summary?.runId
    useEffect(() => {
      // 旧状态卡等价行为：只在阻塞时读取目录，阻塞解除不清空，目录保留到会话/run 真正切换
      // （会话由上方 sessionId effect 清空，run 由 applySnapshot 在 runId 变化时清空）。
      if (!blockedRun || supervisorAgentDown || sessionId === '') return undefined
      const ownerKey = catalogOwnerKeyOf(sessionId, summary)
      // 目录请求只属于 applySnapshot 已登记的当前会话/run；刚切会话但旧摘要尚未清掉的窗口不发请求。
      if (ownerKey === null || catalogOwnerKeyRef.current !== ownerKey) return undefined
      const generation = ++catalogGenRef.current
      const ownerSession = sessionId
      const ownerRunId = blockedRunId ?? null
      let cancelled = false
      void fetchCarrierModels().then((answer) => {
        if (cancelled || !answer.ok) return
        // 迟到回包必须仍属于发起请求时的代次、会话与 run；passive cleanup 之前到达的旧包同样丢弃。
        if (!mountedRef.current || catalogGenRef.current !== generation) return
        if (sessionIdRef.current !== ownerSession || summaryRunIdRef.current !== ownerRunId) return
        if (catalogOwnerKeyRef.current !== ownerKey) return
        setSwitchModels(answer.value.models.map(model => ({
          provider: model.provider,
          model: model.model,
          label: `${model.provider}/${model.model}`,
          efforts: model.efforts,
        })))
      })
      return () => {
        cancelled = true
        if (catalogGenRef.current === generation) catalogGenRef.current += 1
      }
    }, [blockedRun, blockedRunId, supervisorAgentDown, sessionId, fetchCarrierModels])


    // 目录刷新后旧目标/等级可能已不存在：校正选择并让应用按钮禁用，避免干净点击后静默 no-op。
    // 空目录（宿主所有 provider 列举失败或无 provider 时仍返回 ok:true + models:[]）同样必须清零，
    // 否则同一 run 的目录恢复后旧目标/等级会复活并可被直接提交（review-fix4 P2）。
    useEffect(() => {
      if (switchModels.length === 0) {
        if (switchTarget !== '' || switchEffort !== '') {
          setSwitchTarget('')
          setSwitchEffort('')
        }
        return
      }
      if (switchTarget === '') return
      const picked = switchModels.find(model => `${model.provider}/${model.model}` === switchTarget)
      if (picked === undefined) {
        setSwitchTarget('')
        setSwitchEffort('')
        return
      }
      if (switchEffort !== '' && !picked.efforts.some(level => level.id === switchEffort)) {
        setSwitchEffort('')
      }
    }, [switchModels, switchTarget, switchEffort])

    if (sessionId === '' || summary === null) return null

    const currentTask = summary.tasks.find(task => task.id === summary.currentTaskId)
    const blockedTask = summary.tasks.find(task => task.status === 'BLOCKED')
    const stopNotice = supervisorStopNoticeOf(summary)
    const stopped = stopNotice !== undefined
    const l1Card = supervisorL1CardOf(summary)
    const hostGoal = supervisorHostGoalOf(summary)
    const hostStopped = supervisorHostStoppedOf(summary, hostGoal)
    const ledgerPaused = summary.status === 'paused'
    const recoverable = blockedRun || hostStopped || ledgerPaused
    const effectiveStatus = supervisorEffectiveStatusOf(summary, hostGoal)
    const turnOpen = summary.turnOpen === true
    const writeBlocked = mergeActionBusy || summary.agentLive === false || turnOpen
    const { reviewRetryable, milestoneBlocked } = supervisorReviewGateStateOf(summary)
    const reviewBlocked = stopped && (
      summary.blockingReview !== undefined
      || summary.goalBlockKind === 'milestone'
      || summary.reviewGate !== undefined
      || summary.blockedReason?.includes('里程碑审阅未通过') === true
      || summary.blockedReason?.includes('最终验收未通过') === true
    )
    const actionsDisabled = mergeActionBusy || summary.agentLive === false || summary.turnOpen === true
    const errorText = supervisorError === null ? undefined : errorTextOf(supervisorError)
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
        ...(errorText === undefined ? {} : { error: errorText }),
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
      : `redline-guard-chip redline-guard-chip-${effectiveStatus}`
    const chipLabel = stopped ? t('supervisor.stopped') : t(`supervisor.status.${effectiveStatus}`)
    const hostGoalRow = hostGoal === undefined || !hostStopped
      || (stopNotice !== undefined && hostGoal.phase === 'blocked')
      ? null
      : h('div', {
        className: hostGoal.phase === 'blocked'
          ? 'redline-guard-alert redline-guard-alert-error'
          : 'redline-guard-alert redline-guard-alert-warn',
        role: 'alert',
        'data-redline-supervisor-host-goal': hostGoal.phase,
      },
      hostGoal.phase === 'blocked'
        ? t('supervisor.hostGoalBlocked', {
          code: hostGoal.blockedCode ?? hostGoal.phase,
          reason: hostGoal.blockedMessage ?? '',
        })
        : t('supervisor.hostGoalStopped', {
          rounds: hostGoal.roundsStarted === undefined || hostGoal.maxGoalRounds === undefined
            ? ''
            : `（${hostGoal.roundsStarted}/${hostGoal.maxGoalRounds}）`,
        }))
    const executorOnFallback = summary.activeExecutorModel !== undefined
      && summary.activeExecutorModel === summary.executorFallbackModel
    const evaluatorOnFallback = summary.evaluatorModel !== undefined
      && summary.evaluatorModel === summary.evaluatorFallbackModel
    const pickedSwitch = switchModels.find(model => `${model.provider}/${model.model}` === switchTarget)
    const topLevelError = errorText === undefined || stopActions !== undefined
      ? null
      : h('div', {
        className: 'redline-guard-alert redline-guard-alert-error',
        role: 'alert',
        'data-redline-supervisor-error': '1',
      }, errorText)
    // 非审阅停机（熔断/花费/任务级 BLOCKED 等，无 reviewBlocked）没有 stopActions，
    // 这些状态下照常渲染通用「继续/回退」；只有审阅停机由 stopActions
    // 独占续跑/放行/回退，避免两排按钮重复冲突。
    const genericRecoveryRow = recoverable && !l1Card && !reviewBlocked
      ? h('div', { className: 'redline-guard-actions' },
        h('button', {
          type: 'button', className: 'redline-confirm-btn redline-confirm-btn-ok', 'data-redline-supervisor-resume': '1',
          ...(milestoneBlocked ? { 'data-redline-supervisor-override': '1' } : {}),
          disabled: writeBlocked, onClick: resumeSupervisorRun,
        }, milestoneBlocked
          ? (overrideArmed ? t('supervisor.stopped.review.overrideArmed') : t('supervisor.stopped.review.override'))
          : reviewRetryable ? t('supervisor.stopped.review.retry') : t('supervisor.resume')),
        // insufficient 的第二条动作：显式「人工放行本轮」（二次确认，发送
        // overrideMilestone: true）；普通「继续运行（重试审阅）」仍走上面的一次点击按钮。
        reviewRetryable && summary.status === 'blocked'
          ? h('button', {
            type: 'button', className: 'redline-confirm-btn redline-confirm-btn-ok',
            'data-redline-supervisor-override': '1',
            disabled: writeBlocked, onClick: overrideSupervisorRun,
          }, overrideArmed
            ? t('supervisor.stopped.review.overrideArmed')
            : t('supervisor.stopped.review.override'))
          : null)
      : null
    const fallbackSwitchRow = recoverable && !l1Card
      && ((summary.executorFallbackModel !== undefined && !executorOnFallback)
        || (summary.evaluatorFallbackModel !== undefined && !evaluatorOnFallback))
      ? h('div', { className: 'redline-guard-actions' },
        summary.executorFallbackModel === undefined || executorOnFallback
          ? null
          : h('button', {
            type: 'button', className: 'redline-confirm-btn redline-confirm-btn-cancel', 'data-redline-supervisor-switch-executor': '1',
            disabled: writeBlocked,
            onClick: () => { switchSupervisorModel('executor') },
          }, t('supervisor.switchExecutor')),
        summary.evaluatorFallbackModel === undefined || evaluatorOnFallback
          ? null
          : h('button', {
            type: 'button', className: 'redline-confirm-btn redline-confirm-btn-cancel', 'data-redline-supervisor-switch-evaluator': '1',
            disabled: writeBlocked,
            onClick: () => { switchSupervisorModel('evaluator') },
          }, t('supervisor.switchEvaluator')))
      : null
    const genericRollbackRow = !l1Card && !reviewBlocked
      && summary.tasks.some(task => task.status !== 'TODO')
      && summary.worktreeMissing !== true
      ? h('div', { className: 'redline-guard-actions' },
        h('button', {
          type: 'button', className: 'redline-confirm-btn redline-confirm-btn-danger', 'data-redline-supervisor-rollback': '1',
          disabled: writeBlocked, onClick: rollbackSupervisorRun,
        }, rollbackArmed ? t('supervisor.rollbackArmed') : t('supervisor.rollback')))
      : null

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
        ...(hostStopped && !stopped ? { 'data-redline-supervisor-dock-host-stopped': '1' } : {}),
      }, chipLabel),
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
        // 「为什么停了」：六类固定文案 + 按 suggestedActionId 绑定的唯一按钮。
        h(SupervisorBlockRow, {
          ...(summary.blockCategory === undefined ? {} : { category: summary.blockCategory }),
          ...(summary.suggestedAction === undefined ? {} : { suggestedAction: summary.suggestedAction }),
          ...(summary.suggestedActionId === undefined ? {} : { suggestedActionId: summary.suggestedActionId }),
          t,
          disabled: writeBlocked || l1Card,
          onAct: actOnSupervisorBlock,
        }),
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
        hostGoalRow,
        ledgerPaused
          ? h('div', {
            className: 'redline-guard-note', role: 'status', 'data-redline-supervisor-ledger-paused': '1',
          }, t('supervisor.pausedNote'))
          : null,
        topLevelError,
        goalResumeHint
          ? h('div', {
            className: 'redline-guard-note', role: 'status', 'data-redline-supervisor-goal-resume': '1',
          }, t('supervisor.goalNotResumed'))
          : null,
        resumeRefused === null
          ? null
          : h('div', {
            className: 'redline-guard-alert redline-guard-alert-error', role: 'alert', 'data-redline-supervisor-resume-refused': '1',
          }, t('supervisor.resumeRefused', { reason: resumeRefused })),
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
          // 成功刷新走共享总线通知（所有订阅本会话摘要的挂载面都会重读摘要）；
          // 确认态清理由 onActionStart 与同步 action-start 订阅共同保证。
          onActionStart: () => { resetArmed() },
          portalDialog: true,
        }),
        summary.evaluatorModel === undefined
          ? null
          : h('div', { className: 'redline-guard-eval' }, t('supervisor.evaluator', { model: summary.evaluatorModel })),
        summary.evaluatorFallbackModel === undefined
          ? null
          : h('div', { className: 'redline-guard-eval', 'data-redline-supervisor-dock-evaluator-fallback': '1' },
            t('supervisor.evaluatorFallback', { model: summary.evaluatorFallbackModel })),
        summary.executorModel === undefined
          ? null
          : h('div', { className: 'redline-guard-eval' }, t('supervisor.executor', { model: summary.executorModel })),
        // 切换过执行模型之后，真正在跑的不是冻结值。只显示 executorModel 会让卡片
        // 说出一个已经不存在的路由；两值相同就不重复画，旧摘要的渲染逐字不变。
        summary.activeExecutorModel === undefined || summary.activeExecutorModel === summary.executorModel
          ? null
          : h('div', { className: 'redline-guard-eval', 'data-redline-supervisor-dock-active-executor': '1' },
            t('supervisor.activeExecutor', { model: summary.activeExecutorModel })),
        summary.executorModel?.startsWith('antigravity/') === true
          ? h('div', {
            className: 'redline-guard-note', 'data-redline-supervisor-executor-bridge': '1',
          }, t('supervisor.executorBridgeWarn'))
          : null,
        summary.visualWitness === true
          ? h('div', { className: 'redline-guard-eval', 'data-redline-supervisor-dock-visual': '1' },
            summary.visualWitnessCount === undefined
              ? t('supervisor.visual')
              : summary.visualWitnessCount === 0
                ? t('supervisor.visual.none')
                : t('supervisor.visual.count', { count: summary.visualWitnessCount }))
          : null,
        summary.agentLive === false
          ? h('div', { className: 'redline-guard-note', role: 'status', 'data-redline-supervisor-down': '1' },
            t('supervisor.agentDown'))
          : null,
        turnOpen
          ? h('div', {
            className: 'redline-guard-note', role: 'status', 'data-redline-supervisor-turn-open': '1',
          }, t('supervisor.turnOpenNote'))
          : null,
        genericRecoveryRow,
        fallbackSwitchRow,
        genericRollbackRow,
        // 长跑换气：只对进行中的 L2 运行开放；两次点击确认，成功后跳到新会话。
        canBreatheSupervisor(summary, l1Card)
          ? h('div', { className: 'redline-guard-actions' },
            h(SupervisorBreatheButton, {
              t,
              armed: breatheArmed,
              busy: mergeActionBusy,
              disabled: summary.agentLive === false,
              onClick: breatheSupervisorRun,
            }))
          : null,
        switchModels.length === 0
          ? null
          : h('div', { className: 'redline-guard-switch' },
            h('select', {
              className: 'redline-guard-select', 'data-redline-supervisor-switch-target': '1',
              value: pickedSwitch === undefined ? '' : switchTarget, 'aria-label': t('supervisor.switchEvaluatorPick'),
              disabled: writeBlocked || l1Card,
              onChange: (event: ChangeEvent<HTMLSelectElement>) => {
                setSwitchTarget(event.target.value)
                setSwitchEffort('')
              },
            },
            h('option', { value: '' }, t('supervisor.switchEvaluatorPick')),
            ...switchModels.map(model => h('option', {
              key: `${model.provider}/${model.model}`, value: `${model.provider}/${model.model}`,
            }, model.label))),
            pickedSwitch === undefined || pickedSwitch.efforts.length === 0
              ? null
              : h('select', {
                className: 'redline-guard-select', 'data-redline-supervisor-switch-effort': '1',
                value: switchEffort, 'aria-label': t('supervisor.switchEffortPick'),
                disabled: writeBlocked || l1Card,
                onChange: (event: ChangeEvent<HTMLSelectElement>) => { setSwitchEffort(event.target.value) },
              },
              h('option', { value: '' }, t('supervisor.switchEffortDefault')),
              ...pickedSwitch.efforts.map(level => h('option', { key: level.id, value: level.id }, level.name))),
            h('button', {
              type: 'button', className: 'redline-confirm-btn redline-confirm-btn-ok', 'data-redline-supervisor-switch-apply': '1',
              disabled: writeBlocked || l1Card || pickedSwitch === undefined,
              onClick: switchEvaluatorTo,
            }, t('supervisor.switchApply')))),
    )
  }
}
