/**
 * Context tab root: renders the `redlineTimeline` projection and composes stats, composition, history, events and messages.
 * The data plane is the harness's projection pipeline end to end; the one addition is the split generation's on-demand
 * detail read (timelineSource.ts) — the pushed wire value is the slim head, and the heavy collections arrive from the
 * host's detail endpoint only while the tab (or modal) is open.
 */

import { createElement as h, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type ReactElement } from 'react'
import type { ContextEventRecord, RequestRecord, SurfaceNode } from '../../shared/types'
import type { DiagnosticSourceKey } from '../../shared/redline-diagnostics'
import { briefNodes, briefOf } from '../brief'
import type { ContextViewProps } from '../services'
import { conversationNodesOf, headersOf, imageLoaderOf, openFileVia, openSessionVia, projectionOf, unsupportedOf } from '../services'
import type { ClientCtx, ConversationNodeLike } from '../services'
import { makeContentFetcher, makeHeaderFetcher, useHistoryFace } from '../historyPage'
import { useTimelineSource } from '../timelineSource'
import { makeDetailNote } from './detailNote'
import type { ContextSettings } from '../settings'
import type { ViewKit } from '../viewkit'
import { makeContextBrowser } from './browser'
import { makeDiagnosticsCard } from './diagnostics'
import { useRedlineDrafts } from '../redlineDrafts'
import {
  applyMerge, breatheSupervisor, cleanupRun, planChild, previewMerge, readCarrierModels, readSupervisor,
  resumeSupervisor, rollbackSupervisor, startChild, switchSupervisor, preflight as runPreflight,
} from '../redlineChannel'
import type {
  CarrierAnchorMode, ChildPlan, ChildStarted, GuardPreflightInput, RedlineResult, SupervisorBlockCategory,
  SupervisorStatusSummary,
} from '../redlineChannel'
import type { GuardTier } from '../../shared/redline-guard-tier'
import type { SupervisorSummary } from '../../shared/redline-supervisor'
import { REDLINE_ERROR } from '../../shared/redline-errors'
import { useChildSessions } from '../childSessions'
import { makeChildCard } from './childCard'
import { SupervisorDisposedNoticeView, SupervisorSpendAlertView, SupervisorStopNoticeView, supervisorStopNoticeOf } from './supervisorStop'
import { SupervisorCompletionSummaryView } from './supervisorCompletion'
import { WorktreeMergeArea, WorktreeMissingNotice } from './worktreeMerge'
import {
  beginSummaryObservation, claimSummaryObservation, endMergeAction, mergeActionBusyOf,
  observeMergeActionSummaryRun, startMergeAction, useMergeActionBusy, useMergeActionRefresh,
  useMergeActionStart, type MergeActionToken,
} from './mergeActionBus'
// 过渡期保留 re-export：现有测试与调用方仍可从 contextView 导入工作树合并件。
export { WorktreeMergeArea, WorktreeMissingNotice, mergeSectionOf } from './worktreeMerge'
export type { WorktreeMergeAreaProps, WorktreeMergeSummary } from './worktreeMerge'
import { makeEventList } from './events'
import { makeUpgradeGate } from './upgradeGate'
import { makeRequestDetail } from './requestDetail'
import { countsOfRecords, makeStatsContext } from './statsContext'
import { assemble, stepStatsOf } from '../assemble'
import { makeStackedBar } from './stackedBar'
import { aggregateByTurn, attachMarkers, jumpTargetOf, makeTrendChart, turnStepsOf } from './trendChart'
import { modeAfterDnaChange, trendBandsOf } from '../dna'

import { subscribeContextFocus, takeContextFocus } from '../viewFocus'
import { useSurfaceVisibility } from '../surfaceVisibility'
import { revealInScrollParent } from '../revealScroll'
import { makeErrorBoundary } from './errorBoundary'

// The context page scrolls inside the conversation's shared `[data-conversation-scroll]` container, which the chat bottom-anchors — mirror
// the chat's chatScroll pattern: a module-level per-session position ledger (survives tab remounts), restored once content renders; first
// visits start at the top.
const viewScroll = new Map<string, number>()

const EVENT_KINDS = ['inject', 'compaction', 'prune', 'model', 'mode'] as const

/**
 * 「为什么停了」+ 一键修复（U18）。
 *
 * 六类分类各有**固定文案**；动作只认 `suggestedActionId`（switch-evaluator /
 * switch-executor / resume / rollback / review），**不解析文案**。未知分类或未知
 * 动作 id 降级成只读文案：宁可少一个按钮，也不给一个按下去不知道会发生什么的按钮。
 */
export const SUPERVISOR_BLOCK_ACTIONS: readonly string[] = Object.freeze([
  'switch-evaluator',
  'switch-executor',
  'resume',
  'rollback',
  'review',
])

const SUPERVISOR_BLOCK_CATEGORY_SET = new Set<string>([
  'infra-timeout',
  'infra-quota',
  'evidence-gap',
  'drift-detected',
  'scope-violation',
  'human-gate',
])

/**
 * 换气按钮：把一个正在长跑的 L2 指挥会话交接到干净的新会话。
 *
 * 两次点击确认（第一次只上膛），因为点下去会新建一个会话并停掉旧会话的宿主
 * goal；文案明确说“保留 runId / 工作树 / 台账”，避免被读成“重新开始”。
 */
export interface SupervisorBreatheButtonProps {
  readonly t: ViewKit['t']
  readonly armed: boolean
  readonly busy?: boolean
  readonly disabled?: boolean
  readonly onClick?: () => void
}

export function SupervisorBreatheButton(props: SupervisorBreatheButtonProps): ReactElement {
  return h('button', {
    type: 'button',
    className: 'redline-confirm-btn redline-confirm-btn-ok',
    'data-redline-supervisor-breathe': '1',
    disabled: props.busy === true || props.disabled === true,
    onClick: props.onClick,
  }, props.armed ? props.t('supervisor.breatheArmed') : props.t('supervisor.breathe'))
}

/**
 * Whether the card may offer a handoff at all.
 *
 * Kept as a pure predicate so the negative states (L1 card, failed setup, a
 * run-level block, a vanished worktree) are testable without mounting the
 * whole panel. The host op repeats the decisive checks; this only avoids
 * offering a button the host is guaranteed to refuse.
 */
export function canBreatheSupervisor(
  summary: Pick<SupervisorSummary, 'status' | 'phase' | 'blockedReason' | 'worktreeMissing'>,
  l1Card: boolean,
): boolean {
  return summary.status === 'active'
    && summary.phase !== 'setup-failed'
    && summary.blockedReason === undefined
    && summary.worktreeMissing !== true
    && !l1Card
}

/** 上一动作提示所依赖的运行进度基线（status + 已完成数）。 */
export interface ActionNoticeBaseline {
  readonly status: SupervisorSummary['status']
  readonly done: number
}

/** 一次宿主摘要回答是否让上一动作的提示过期/解除阻塞。 */
export interface ActionNoticeExpiry {
  readonly stale: boolean
  readonly unblocked: boolean
}

/**
 * 旧动作提示是否过期：轮询与显式刷新共用同一份纯判据（review-execution-r6 P3-1）。
 *
 * stale：运行消失、已完成，或 done 前进（或阻塞被解除）都会让上一动作的提示过期；
 * unblocked：上一次基线是 blocked，而这次回答既非 blocked 又没有 blockedReason/
 * BLOCKED 任务，说明阻塞被别的标签页或在位动作解除，拒绝提示必须清掉。
 * stale 与 unblocked 是两个互相独立的判定维度（正交），可以同时为真；调用方
 * 分别决定清哪个提示，不互为前提，也不因一个为真而否决另一个。
 * 读取失败（answer 被丢弃）不会走到这里，因此不会误清提示。
 */
export function expireActionNoticesOf(
  previous: ActionNoticeBaseline | null,
  value: SupervisorStatusSummary | null,
): ActionNoticeExpiry {
  const stale = value === null || value.status === 'completed'
    || (previous !== null && value.done > previous.done)
  const unblocked = value !== null
    && value.status !== 'blocked'
    && value.blockedReason === undefined
    && !value.tasks.some(task => task.status === 'BLOCKED')
    && previous?.status === 'blocked'
  return { stale, unblocked }
}

export interface SupervisorBlockRowProps {
  readonly category?: SupervisorBlockCategory
  readonly suggestedAction?: string
  readonly suggestedActionId?: string
  readonly t: ViewKit['t']
  readonly disabled?: boolean
  readonly onAct?: (actionId: string) => void
}

export function SupervisorBlockRow(props: SupervisorBlockRowProps): ReactElement | null {
  const { t } = props
  const category = props.category
  const actionId = props.suggestedActionId
  const knownCategory = category !== undefined && SUPERVISOR_BLOCK_CATEGORY_SET.has(category)
  const knownAction = actionId !== undefined && SUPERVISOR_BLOCK_ACTIONS.includes(actionId)
  if (category === undefined && actionId === undefined) return null
  return h('div', {
    className: 'redline-guard-block',
    ...(knownCategory ? { 'data-redline-supervisor-block-category': category } : {}),
    ...(knownCategory ? {} : { 'data-redline-supervisor-block-unknown': '1' }),
  },
  knownCategory
    ? h('div', { className: 'redline-guard-block-copy' }, t('supervisor.block.' + category))
    : h('div', { className: 'redline-guard-block-copy' }, t('supervisor.block.unknown')),
  props.suggestedAction === undefined
    ? null
    : h('div', { className: 'redline-guard-block-suggestion' }, props.suggestedAction),
  knownAction && props.onAct !== undefined
    ? h('button', {
      type: 'button',
      className: 'redline-confirm-btn redline-confirm-btn-ok',
      'data-redline-supervisor-block-action': actionId,
      'aria-label': t('supervisor.block.action.' + actionId),
      disabled: props.disabled === true,
      onClick: () => { props.onAct?.(actionId) },
    }, t('supervisor.block.action.' + actionId))
    : h('span', { className: 'redline-guard-block-readonly', 'data-redline-supervisor-block-readonly': '1' },
      actionId === undefined ? t('supervisor.block.noAction') : t('supervisor.block.unknownAction')))
}

export function makeContextView(
  ctx: ClientCtx,
  kit: ViewKit,
  settings: ContextSettings,
): (props: ContextViewProps) => ReactElement {
  const { t } = kit
  const StackedBar = makeStackedBar(kit)
  const TrendChart = makeTrendChart(kit)
  const RequestDetail = makeRequestDetail(kit, StackedBar)
  const EventList = makeEventList(kit)
  // One page-scope cold-head cache serves both subagent-data readers: the
  const StatsContext = makeStatsContext(kit)
  const UpgradeGate = makeUpgradeGate(kit)
  const DetailNote = makeDetailNote(kit)
  const ContextBrowser = makeContextBrowser(kit, StackedBar, settings)
  // 「上下文体检」卡（docs/19 §7）：只读报告 + 逐项本地决定，夹在浏览器与承载会话卡之间。
  const DiagnosticsCard = makeDiagnosticsCard(kit)
  const ErrorBoundary = makeErrorBoundary(t)
  const openPath = openFileVia(ctx)

  // The body renders under the error boundary: a corrupt projection value (past the timelineOf shape guard) degrades to a styled error
  // card, not a white screen; the boundary itself has NO hooks, so the body's hook order and loading/data flow stay unchanged.
  function ContextViewBody(props: ContextViewProps): ReactElement {
    const sessionId = props.sessionId
    // The right Sidebar's panel is a narrow column: it drops the two head cards
    // that only pay off on the full-width tab (context stats, plugin info).
    const inSidebar = props.host === 'sidebar'
    // The timeline source (timelineSource.ts): the pushed value on the inline
    // generation, or the slim head merged with the on-demand detail on the
    // split generation. `detailState`/`retryDetail` drive the detail cards'
    // loading/failed notes.
    const source = useTimelineSource(ctx, props)
    const data = source.data
    // Official token-meter `contextPressure` projection — the same key the chat's context ring reads; token-meter owns estimation, the Host
    // no longer mirrors it. Absent → derived fallback.
    // Official token-meter `contextBreakdown` projection — the exact rows the chat ring's click-open panel shows, so the overview legend
    // reads identically by construction; absent → the fold's own same-estimator sums inside headlineOf.
    // Legacy fork rows remain readable from the platform catalog; ordinary carrier rows come from `carrier.list`.
    const childCatalog = projectionOf(props, 'subagentCatalog', raw => (Array.isArray(raw) ? raw : null))
    // `redlineHeaders` companion projection (full system prompt + tool schemas) for the Context browser; absent key = older Host half →
    // those sections degrade to tokens-only with a note.
    const headers = projectionOf(props, 'redlineHeaders', headersOf)
    const [selectedSeq, setSelectedSeq] = useState<number | null>(null)
    const [hoveredSeq, setHoveredSeq] = useState<number | null>(null)
    const [hoverTurn, setHoverTurn] = useState<number | null>(null)
    // Mount-time default from the plugin settings card; in-chart toggling stays mount-local and never writes back.
    const [granularity, setGranularity] = useState<'step' | 'turn'>(() => settings.defaultGranularity())
    // 'total' plots each request's cumulative composition, 'delta' its incremental change vs the previous one;
    // like granularity, the default is read at mount and in-chart toggling never writes back.
    const [trendMode, setTrendMode] = useState<'total' | 'delta'>(() => settings.defaultTrendMode())
    // Adaptive scale (the title-adjacent toggle): the trend bars rescale to the visible window; like the two
    // toggles above, mount-local and never written back.
    const [adaptive, setAdaptive] = useState(false)
    const [durationCurve, setDurationCurve] = useState(true)
    // DNA mode is shared by the trend bars and the browser's composition strip:
    // one switch, both cards move. It forces total semantics (the bands are the
    // composition), so turning it on parks the Total/Delta switch at total.
    const [dna, setDna] = useState(false)
    // U17/U18 的协议字段（guardTier/blockCategory/suggestedActionId）
    // 由客户端严格解析后随摘要一起到达；状态用扩展类型，旧摘要仍然结构兼容。
    const [supervisor, setSupervisor] = useState<SupervisorStatusSummary | null>(null)
    // 任一督导宿主写动作在途（跨挂载面共享，按会话）：任一挂载面开始回退/放行/
    // 继续/换气/切模型/合并/清理，本卡立即禁用所有写动作并清零确认态
    // （review-execution-r8 P2-2；合并/清理与督导写动作共用同一个共享写锁）。
    const mergeActionSessionId = typeof sessionId === 'string' ? sessionId : ''
    const mergeActionBusy = useMergeActionBusy(mergeActionSessionId)
    // Only needed when a blocked run has no configured fallback: the ledger still
    // accepts an explicit route, so the card can offer one.
    const [switchModels, setSwitchModels] = useState<{
      readonly provider: string
      readonly model: string
      readonly label: string
      readonly efforts: readonly { readonly id: string; readonly name: string }[]
    }[]>([])
    const [switchTarget, setSwitchTarget] = useState('')
    // The chosen route's reasoning level; empty means "the adapter's default".
    // It resets whenever the model or the session changes.
    const [switchEffort, setSwitchEffort] = useState('')
    const [rollbackArmed, setRollbackArmed] = useState(false)
    const [overrideArmed, setOverrideArmed] = useState(false)
    const [breatheArmed, setBreatheArmed] = useState(false)
    /** 回退、人工放行与换气共用互斥确认态：任一写动作开始、完成或快照切换都一起清零。 */
    const resetConfirmArmed = useCallback((): void => {
      setRollbackArmed(false)
      setOverrideArmed(false)
      setBreatheArmed(false)
    }, [])
    // 另一挂载面（Dock/状态卡）发起任一写动作时，本卡挂载的确认态必须立刻清零；
    // 不能等快照刷新（完成态轮询已停），也不依赖动作最终成功与否。这里只用
    // 同步 action-start 通知，不依赖渲染后 effect 观察布尔中间态（r8 P2-3）。
    useMergeActionStart(mergeActionSessionId, resetConfirmArmed)
    // Which action failed, so the card never labels a failed "continue" as a
    // failed rollback.
    const [supervisorError, setSupervisorError] = useState<{
      readonly action: 'rollback' | 'resume' | 'switch' | 'breathe'
      readonly message: string
      /** The host's refusal code, so a known one can be shown in the UI language. */
      readonly code?: string
    } | null>(null)
    // `goalResumed:false` is an ACTION result, not a durable ledger fact, so it
    // lives beside the polled summary: the 3-second poll replaces `supervisor`
    // with the disk snapshot, which must not erase the warning. It is cleared by
    // a session switch, by the next action, or once a poll shows the run
    // finished (or moved on), which makes the old warning stale.
    const [goalResumeHint, setGoalResumeHint] = useState(false)
    // A switch whose resume half was refused: the model DID change, so this is
    // shown as its own notice instead of a "model switch failed" error.
    const [resumeRefused, setResumeRefused] = useState<string | null>(null)
    /** Bumped on every session change so a late rollback reply is dropped. */
    const rollbackGeneration = useRef(0)
    /**
     * Bumped when an action is dispatched and again when its answer is applied.
     * A poll that started before either carries an older generation: its answer
     * describes a ledger the card no longer shows, so it is dropped instead of
     * overwriting the action result and clearing its warning.
     */
    const supervisorPollGen = useRef(0)
    // 最新会话标识：显式刷新回包也要复核当前会话，防止切会话 effect 前旧回包落到新会话。
    const supervisorSessionIdRef = useRef(sessionId)
    supervisorSessionIdRef.current = sessionId
    // 卸载标记：卸载后的迟到刷新/写回包不得继续 claim/observe、setState 或通知其它面（r12 P2）。
    const mountedRef = useRef(true)
    /**
     * Last observed run progress. The goal-resume warning and the resume
     * refusal are ACTION results, not ledger facts; a poll that shows the run
     * completed (or further along) proves them stale.
     */
    const lastProgress = useRef<{ readonly status: SupervisorSummary['status']; readonly done: number } | null>(null)
    // 最新摘要所属 runId：同一会话内 runId 变化即换了一代，写动作回包必须与它
    // 仍相等，否则丢弃（review-execution-r9 P2-1）。
    const currentSummaryRunIdRef = useRef<string | null>(null)
    useEffect(() => {
      mountedRef.current = true
      return () => {
        mountedRef.current = false
        // 卸载也推进本地代次，任何未及复核 mountedRef 的旧回调都已失效。
        supervisorPollGen.current += 1
      }
    }, [])
    const applySupervisorSnapshot = useCallback((
      ownerSessionId: string,
      value: SupervisorStatusSummary | null,
      observation: number,
    ): boolean => {
      if (!mountedRef.current) return false
      const previousRunId = currentSummaryRunIdRef.current
      const nextRunId = value?.runId ?? null
      // 同一会话内摘要 runId 变化（含 old→null→new）：共享总线按 per-session 记录
      // 直接作废旧 run 的在途写 token（r10 P2-2）。不能只靠 WorktreeMergeArea 的
      // 挂载 effect：摘要为 null 时状态卡卸载它，重挂后 scopeRef 为空；切会话再
      // 切回时它的上一轮 scope 也属于别的会话。切走会话不会调用本函数，所以
      // 切回同 runId 时在途 token 仍保留到请求自身 finally（r9 P2-2）。
      // r11 P2：先按读取发起序列裁决；过期快照整份丢弃，不覆盖本卡摘要，也不
      // 倒退 lastSummaryRunId 或作废其它挂载面当前 run 的在途 token。
      if (!observeMergeActionSummaryRun(ownerSessionId, nextRunId, observation)) return false
      currentSummaryRunIdRef.current = nextRunId
      if (previousRunId !== nextRunId) {
        // 同一会话内 runId 切换：旧 run 的在途刷新与写回包都不能再落回本卡。
        supervisorPollGen.current += 1
      }
      setSupervisor(value)
      return true
    }, [])
    // One handler for both DNA switches: opening DNA from the browser must also
    // park the trend's Total/Delta switch at Total, or the chart plots total
    // while the Delta segment still looks selected.
    const setDnaMode = (next: boolean): void => {
      setDna(next)
      setTrendMode(mode => modeAfterDnaChange(next, mode))
    }
    // Strip-clicked turn: chart switches to turn granularity and scroll-centers that turn's bar, then clears via onFocusTurnHandled.
    const [focusTurn, setFocusTurn] = useState<number | null>(null)
    // Chat → Context jump: the assistant-action relay's one-shot request, held until the projection data is in, then resolved into a
    // turn-level pin below (mirrors the strip-click's consume-once focus flow).
    const [jumpSeq, setJumpSeq] = useState<number | null>(null)
    const [hoverCat, setHoverCat] = useState<string | null>(null)
    // The browser's open category: the trend card focuses its bars on it (collapsing the category restores all).
    const [focusCat, setFocusCat] = useState<string | null>(null)
    const [pickedKinds, setPickedKinds] = useState<string[]>([...EVENT_KINDS])
    const toggleKind = (k: string) => {
      setPickedKinds((p) => {
        if (p.length === EVENT_KINDS.length) return [k]
        if (!p.includes(k)) return [...p, k]
        return p.length === 1 ? [...EVENT_KINDS] : p.filter(x => x !== k)
      })
    }
    // Step-brief → browser reveal bridge: one-shot focus request consumed by the Context browser.
    const [nodeFocus, setNodeFocus] = useState<{ step: number | 'live'; seq: number; cat: SurfaceNode['cat'] } | null>(null)
    const clearNodeFocus = useCallback(() => { setNodeFocus(null) }, [])

    // Session-authorized durable-image loader for the browser's attachment cards, resolved through the harness `uiConversation` service
    // (`imageUrl`); absent service/session degrades the cards to metadata-only, never an error.
    const loadImage = useMemo(
      () => imageLoaderOf(ctx, typeof sessionId === 'string' ? sessionId : undefined),
      [ctx, sessionId],
    )

    // The gateway page face, as a React seat: the first render can race the
    // declared inject (a watch rebuild remounts this view before the fiber
    // re-fires), and both fetchers below must rebuild — not stick to the
    // static degradation — when the face lands or is revoked.
    const historyFace = useHistoryFace()

    // Targeted full-content fetch for browser nodes outside the conversation window (one seq-anchored history read per expanded row);
    // absent face/session degrades to the static hint — never an error.
    const fetchContent = useMemo(
      () => (typeof sessionId === 'string' && sessionId !== '' && historyFace !== undefined
        ? makeContentFetcher(sessionId)
        : undefined),
      [sessionId, historyFace],
    )
    // On-demand header epoch content (system prompt text, tool schemas) for the Context browser — one seq-anchored history read per
    // opened epoch; the `redlineHeaders` projection carries metadata only. Same degradation shape as fetchContent.
    const fetchHeader = useMemo(
      () => (typeof sessionId === 'string' && sessionId !== '' && historyFace !== undefined
        ? makeHeaderFetcher(sessionId)
        : undefined),
      [sessionId, historyFace],
    )

    const rootRef = useRef<HTMLDivElement | null>(null)
    const scrollerRef = useRef<HTMLElement | null>(null)
    // The session whose position was already applied this mount — re-applying on re-renders would yank the reader's scroll.
    const restoredRef = useRef<string | null>(null)

    // 只在面板真的可见时，让那两条改**宿主**元素的 CSS 生效（见 surfaceVisibility.ts）。
    useSurfaceVisibility(rootRef)

    // Restore the saved position (or the top on first visit) in a layout effect, so the chat's bottom-anchored position never flashes in
    // first.
    useLayoutEffect(() => {
      if (typeof sessionId !== 'string' || sessionId === '' || data === null) return
      if (restoredRef.current === sessionId) return
      restoredRef.current = sessionId
      /* v8 ignore next 3 -- a layout effect body only runs while mounted and
         both render paths attach rootRef, so the null arm cannot fire. */
      const scroller = rootRef.current !== null
        ? rootRef.current.closest('[data-conversation-scroll]')
        : null
      if (scroller === null) return
      scrollerRef.current = scroller as HTMLElement
      scroller.scrollTop = viewScroll.get(sessionId) ?? 0
    }, [sessionId, data])

    // Save the position on unmount/session change — a layout-effect cleanup, so it fires before the incoming view's own layout effects
    // re-scroll the shared container.
    useLayoutEffect(() => {
      return () => {
        if (typeof sessionId !== 'string' || sessionId === '') return
        const scroller = scrollerRef.current
        if (scroller === null) return
        viewScroll.set(sessionId, scroller.scrollTop)
      }
    }, [sessionId])

    // No locale subscription here: the harness slot outlet subscribes the
    // LocaleFace revision and re-renders every entry on a locale switch, and
    // the kit's bound `t` reads the active locale at call time.

    // Hooks stay unconditional (Rules of Hooks): the projection value can arrive AFTER a loading first render, and an early return above
    // these useMemos would grow the hook count between renders (React #310); fall back to empty collections and keep the loading return
    // below the last hook.
    const requests = data ? data.requests : []
    const events = data ? data.events : []
    // The stats board's count figures — the split head's precomputed tallies, or
    // the collections' own derivation on the inline generation. Shared by the
    // stats card's shape cells and the events card's kind-filter counts.
    const counts = data?.counts ?? countsOfRecords(requests, events)
    // The per-kind tallies that ride the filter buttons: only the three priced
    // kinds the host counts (model/mode switches carry no tally, hence undefined).
    const kindCounts: Record<string, number | undefined> = { inject: counts.injects, compaction: counts.compactions, prune: counts.prunes }
    const shownEvents = pickedKinds.length === EVENT_KINDS.length ? events : events.filter(e => pickedKinds.includes(e.kind))
    // Per-step bars, or one per turn (each turn's LAST step's record); memoized so hover-driven re-renders keep bar props identity-stable —
    // the chart's memoized bars then skip reconciliation (turn-mode aggregation allocates).
    const displayRequests = useMemo(
      () => (granularity === 'turn' ? aggregateByTurn(requests) : requests),
      [requests, granularity],
    )
    // The step labels' per-turn totals ("第 s 步 (共 n 步)"), tallied over the RAW step records — turn-mode
    // aggregates read their own stepCount instead.
    const stepsOf = useMemo(() => turnStepsOf(requests), [requests])
    const markers = useMemo(() => attachMarkers(displayRequests, events), [displayRequests, events])
    // DNA mode's per-bar bands: one assemble() per displayed record, memoized on
    // the timeline so hover-driven re-renders never reassemble.
    const dnaBands = useMemo(
      () => (dna && data !== null ? displayRequests.map(req => trendBandsOf(assemble(data, headers, req.seq))) : null),
      [dna, data, headers, displayRequests],
    )

    // Supervisor run status: a per-session polling read; a session without a run
    // answers `null` and renders no card, so ordinary conversations stay untouched.
    useEffect(() => {
      // A pending second click belongs to the session it was armed in, and so
      // does the card: showing session A's run while session B is selected is
      // worse than showing nothing.
      setRollbackArmed(false)
      setBreatheArmed(false)
      setOverrideArmed(false)
      setSupervisorError(null)
      currentSummaryRunIdRef.current = null
      setSupervisor(null)
      // The explicit judge pick belongs to the session it was made in.
      setSwitchTarget('')
      setSwitchEffort('')
      // The catalog belongs to the blocked run of the previous session; keeping
      // it would paint that session's models into the next one's picker.
      setSwitchModels([])
      setGoalResumeHint(false)
      setResumeRefused(null)
      lastProgress.current = null
      rollbackGeneration.current += 1
      // A poll of the previous session must never land on this one either.
      supervisorPollGen.current += 1
      if (typeof sessionId !== 'string' || sessionId === '') return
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
        const generation = supervisorPollGen.current
        // r11 P2：轮询登记跨挂载面的观察序列，迟到旧轮询不得覆盖新摘要或作废新 run token。
        const observation = beginSummaryObservation(sessionId)
        void readSupervisor(sessionId).then((answer) => {
          inFlight = false
          if (!mountedRef.current || cancelled || supervisorPollGen.current !== generation) return
          if (supervisorSessionIdRef.current !== sessionId) return
          if (!claimSummaryObservation(sessionId, observation)) return
          // On a transient transport error, keep the currently rendered card
          // (and any open merge dialog) intact instead of unmounting it.
          if (!answer.ok) return
          const value = answer.value
          const previous = lastProgress.current
          // A finished run cannot still be waiting to be resumed, and a run that
          // advanced to another task has already been driven again: both make
          // the previous action's notice stale. A FAILED poll proves neither, so
          // it leaves the notice alone.
          const expiry = expireActionNoticesOf(previous, value)
          if (expiry.stale) {
            setGoalResumeHint(false)
            setResumeRefused(null)
          }
          // A refusal describes a BLOCKED run. A poll that shows it unblocked
          // proves the notice stale even when `done` did not move: another tab's
          // `guard.continue` or fallback switch clears a block in place, and a
          // multi-tab rollback can even lower `done` — neither is visible to the
          // progress comparison above. The baseline's status is what makes this
          // a real transition: without one there is no notice to clear.
          if (expiry.unblocked) setResumeRefused(null)
          lastProgress.current = value === null ? null : { status: value.status, done: value.done }
          // Once a supervised run has completed, stop 3-second polling so the
          // host is not repeatedly spawning git probes while the tab sits idle.
          if (value !== null && value.status === 'completed') stopPolling()
          const serialized = JSON.stringify(value)
          if (serialized !== lastSerialized) {
            lastSerialized = serialized
            resetConfirmArmed()
            applySupervisorSnapshot(sessionId, value, observation)
          }
        }, () => {
          inFlight = false
        })
      }
      load()
      timer = setInterval(load, 3000)
      const onVisibility = (): void => {
        if (typeof document !== 'undefined' && !document.hidden) load()
      }
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', onVisibility)
      }
      return () => {
        cancelled = true
        stopPolling()
        if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
          document.removeEventListener('visibilitychange', onVisibility)
        }
      }
    }, [sessionId, resetConfirmArmed])

    // A blocked run without a configured fallback is the zenspace case: the card
    // must still be able to name a judge, so load the catalog on demand. The
    // dependency is the BLOCK itself, not the run status: a task can flip to
    // BLOCKED while the run-level status stays `active`, and watching only
    // `supervisor?.status` left the picker empty for exactly that transition.
    const blockedRun = supervisor !== null
      && (supervisor.blockedReason !== undefined
        || supervisor.status === 'blocked'
        || supervisor.tasks.some(task => task.status === 'BLOCKED'))
    // An L1 rule session (`side-eval`, `runId: 'l1:…'`) owns no run a host goal
    // could drive. The host no longer attaches one, but the card must not trust
    // that: a stale host (or a cached reply) would otherwise render the L2
    // "继续运行" button, which posts `guard.continue` with `runId: 'l1:…'` — a
    // call `isSafeRunId` is guaranteed to reject. Two independent guards, and
    // this is the second one.
    const l1Card = supervisor !== null
      && (supervisor.guardTier === 'side-eval' || supervisor.runId.startsWith('l1:'))
    // The ledger and the host goal disagree when the driver stopped without a
    // supervisor block: a round-limit stop or the session-start disarm leaves
    // `tasks.json` saying `active` while nothing will run another turn. That is
    // a real state the card must show, and 继续 is how a human repairs it.
    const hostGoal = l1Card ? undefined : supervisor?.hostGoal
    const hostStopped = supervisor !== null && supervisor.status === 'active'
      && hostGoal !== undefined
      && (hostGoal.phase !== 'active' || hostGoal.activation !== 'armed')
    // A paused LEDGER is the same "nothing drives another turn" fact, and it is
    // what this plugin's own restart rule writes now. `hostStopped` only covers
    // the SPLIT state (ledger active, host stopped), so without this the run that
    // recorded its own pause lost the one action a human needs: 继续运行.
    const ledgerPaused = supervisor !== null && supervisor.status === 'paused'
    const recoverable = blockedRun || hostStopped || ledgerPaused
    const effectiveStatus = supervisor === null || supervisor.status !== 'active' || hostGoal === undefined
      ? supervisor?.status ?? 'active'
      : hostGoal.phase === 'blocked'
        ? 'blocked'
        : hostGoal.phase === 'complete'
          ? 'completed'
          : hostGoal.phase === 'paused' || hostGoal.activation === 'disarmed'
            ? 'paused'
            : 'active'
    // A run read from disk while its session is unloaded cannot be acted on:
    // loading the catalog would offer a switch that the host must refuse.
    const supervisorAgentDown = supervisor !== null && supervisor.agentLive === false
    // The host refuses every writing action while a turn is open
    // (`redline/turn-open`), so the buttons must not promise an action that can
    // only come back as a refusal. `undefined` (the host could not read the log)
    // is NOT `false`: an older host keeps the historical enabled buttons.
    const turnOpen = supervisor !== null && supervisor.turnOpen === true
    /** Busy, unloaded, or mid-turn: one reason set for every write action. */
    const writeBlocked = mergeActionBusy
      || supervisor === null
      || supervisor.agentLive === false
      || turnOpen
    useEffect(() => {
      if (!blockedRun || supervisorAgentDown || typeof sessionId !== 'string' || sessionId === '') return
      let cancelled = false
      void readCarrierModels().then((answer) => {
        if (cancelled || !answer.ok) return
        setSwitchModels(answer.value.models.map(model => ({
          provider: model.provider,
          model: model.model,
          label: `${model.provider}/${model.model}`,
          efforts: model.efforts,
        })))
      })
      return () => { cancelled = true }
    }, [blockedRun, supervisorAgentDown, supervisor?.runId, sessionId])

    // One place for every action answer: the summary replaces the polled one and
    // the two action-only notices are re-derived from THIS reply, so a later
    // poll cannot silently drop the warning.
    const applySupervisorAnswer = (
      ownerSessionId: string,
      value: SupervisorStatusSummary | null,
      observation: number,
    ): void => {
      if (!mountedRef.current) return
      resetConfirmArmed()
      if (!applySupervisorSnapshot(ownerSessionId, value, observation)) return
      // Any poll still in flight read a ledger older than this reply.
      supervisorPollGen.current += 1
      setGoalResumeHint(value?.goalResumed === false)
      setResumeRefused(value?.resumeRefused ?? null)
      // The reply's progress is the baseline the next poll compares against;
      // otherwise a poll that repeats the reply's own numbers would look like
      // progress and clear a warning the action just raised.
      lastProgress.current = value === null ? null : { status: value.status, done: value.done }
    }

    /**
     * 合并成功后的状态刷新：只重新读一次宿主摘要，**绝不**在本地伪造 `merged`
     * （`docs/23` §4.6-2 第 3 条）。迟到的回答按既有轮询代次丢弃。
     */
    const refreshSupervisorNow = (): void => {
      if (typeof sessionId !== 'string' || sessionId === '' || !mountedRef.current) return
      // 动作已启动：先清零确认态，不依赖随后的读回成功与否（失败/传输异常同样
      // 不能把已武装的不可逆按钮留给下一次单击）——review-execution-r6 P2-1。
      resetConfirmArmed()
      // 合并/清理成功后的显式刷新比任何在途轮询都新：推进代次，让旧轮询回答作废。
      supervisorPollGen.current += 1
      const generation = supervisorPollGen.current
      // r11 P2：显式刷新同样登记观察序列；另面已观察更新摘要时旧刷新回包整份丢弃。
      const observation = beginSummaryObservation(sessionId)
      void readSupervisor(sessionId).then((answer) => {
        if (!mountedRef.current) return
        if (supervisorPollGen.current !== generation || supervisorSessionIdRef.current !== sessionId) return
        if (!claimSummaryObservation(sessionId, observation)) return
        if (!answer.ok) return
        const value = answer.value
        const previous = lastProgress.current
        // 与轮询路径共用同一份「旧动作提示过期」纯判据（expireActionNoticesOf）。
        const expiry = expireActionNoticesOf(previous, value)
        // 合并/清理成功也是快照切换。完成的运行早已停止轮询（见上面的 completed
        // 分支），这里不清零的话残留的 rollbackArmed/overrideArmed/breatheArmed
        // 会让用户再点一次就直接执行不可逆动作。
        resetConfirmArmed()
        if (!applySupervisorSnapshot(sessionId, value, observation)) return
        if (expiry.stale) {
          setGoalResumeHint(false)
          setResumeRefused(null)
        }
        if (expiry.unblocked) setResumeRefused(null)
        lastProgress.current = value === null ? null : { status: value.status, done: value.done }
      }, () => {
        // 传输拒绝不能让刷新变成未处理拒绝：保留当前卡片，下一次轮询/刷新重试。
      })
    }
    // 其它挂载面写动作成功后（合并/清理/督导写动作）的摘要刷新通知：本卡重读一次；
    // 自己发起的动作已直接应用回包，由 hook 返回的通知函数自动跳过自身订阅（r9 P1）。
    const notifyOtherSurfaces = useMergeActionRefresh(mergeActionSessionId, refreshSupervisorNow)

    /**
     * 所有督导宿主写动作（回退/放行/继续/换气/切模型）共用的 token 化派发：
     * 入口先同步复查共享写锁（不只依赖上一帧 disabled），拿到 token 后无论成功、
     * 失败、transport reject 还是同步 throw，都在请求自身 finally 里按 owner token 结算；
     * 旧会话/旧 run 的迟到 finally 由总线代次校验拒绝，不会解开新动作的禁用（r8 P2-2）。
     */
    const runSupervisorWrite = <T,>(
      action: 'rollback' | 'resume' | 'switch' | 'breathe',
      runId: string,
      invoke: () => Promise<RedlineResult<T>>,
      onAnswer: (answer: RedlineResult<T>, observation: number) => void,
    ): void => {
      if (typeof sessionId !== 'string' || sessionId === '' || !mountedRef.current) return
      if (mergeActionBusyOf(sessionId)) return
      const token: MergeActionToken = startMergeAction(sessionId, runId)
      const ownerRunId = runId
      supervisorPollGen.current += 1
      // r11 P2：动作回包也是摘要来源；动作发起时登记观察序列，迟到旧回包整份丢弃。
      const observation = beginSummaryObservation(sessionId)
      setSupervisorError(null)
      setGoalResumeHint(false)
      setResumeRefused(null)
      const generation = rollbackGeneration.current
      // 回包落到卡片前必须同时仍是同一会话、且当前摘要的 runId 仍是发起时的 runId
      // （review-execution-r9 P2-1）；不匹配则成功/失败/拒绝整份丢弃。
      const stillOwns = (): boolean => mountedRef.current
        && rollbackGeneration.current === generation
        && supervisorSessionIdRef.current === sessionId
        && currentSummaryRunIdRef.current === ownerRunId
      let request: Promise<RedlineResult<T>>
      try {
        request = invoke()
      } catch (error) {
        if (stillOwns() && claimSummaryObservation(sessionId, observation)) {
          setSupervisorError({ action, message: error instanceof Error ? error.message : String(error) })
        }
        endMergeAction(token)
        return
      }
      void Promise.resolve(request).then((answer) => {
        if (!stillOwns()) return
        if (!claimSummaryObservation(sessionId, observation)) return
        onAnswer(answer, observation)
        if (answer.ok) notifyOtherSurfaces()
        // 共享刷新：任一写动作（回退/放行/继续/换气/切模型）成功后，同一会话的
        // 其它挂载面（Dock）必须重读摘要，完成态轮询已停也不依赖轮询；本卡已经
        // 应用了动作回包，跳过自身的刷新订阅（r9 P1）。
      }).catch((error: unknown) => {
        if (!stillOwns()) return
        if (!claimSummaryObservation(sessionId, observation)) return
        setSupervisorError({ action, message: error instanceof Error ? error.message : String(error) })
      }).finally(() => {
        // 只结算本次请求的 owner token；旧代/旧 run 的迟到 finally 由总线拒绝。
        endMergeAction(token)
      })
    }

    // Rollback is destructive (it reverts commits and restores the reopened
    // task's scope to the checkpoint): arm on the first click, execute on the
    // second, so a stray click never rewrites history.
    const rollbackSupervisorRun = (): void => {
      if (supervisor === null || typeof sessionId !== 'string' || sessionId === '') return
      if (mergeActionBusyOf(sessionId)) return
      if (!rollbackArmed) { resetConfirmArmed(); setRollbackArmed(true); return }
      resetConfirmArmed()
      const runId = supervisor.runId
      const ownerSession = sessionId
      runSupervisorWrite('rollback', runId, () => rollbackSupervisor(ownerSession, runId), (answer, observation) => {
        if (answer.ok) { applySupervisorAnswer(ownerSession, answer.value, observation); return }
        // A failed rollback is actionable: the host says which checkpoint or
        // file is in the way, so surface it instead of going silent. Keep the raw
        // message (an empty one must render the title alone, not the title twice);
        // the localized template is applied at render time.
        setSupervisorError({ action: 'rollback', message: answer.message, code: answer.code })
      })
    }

    // A blocked run is one click away from continuing: the block exists to stop
    // an unusable judge from passing anything, not to make the human roll the
    // task back (which would reopen it and lose its base commit).
    // 审阅闸门分两种：fail（返工耗尽）是安全闸门，需要二次确认才发
    // `overrideMilestone: true` 人工放行；insufficient 只是「未证明」（模型不可用/
    // 证据不足），普通继续即可重试审阅，绝不能发 override 永久跳过重审
    // （review-execution P2-2）。旧台账没有 reviewGate 时保持原安全语义。
    const reviewRetryable = supervisor?.reviewGate?.outcome === 'insufficient'
    const milestoneBlocked = supervisor !== null && !reviewRetryable
      && (supervisor.goalBlockKind === 'milestone'
        || supervisor.blockedReason?.includes('里程碑审阅未通过') === true
        || supervisor.blockedReason?.includes('最终验收未通过') === true)

    const resumeSupervisorRun = (): void => {
      if (supervisor === null || typeof sessionId !== 'string' || sessionId === '') return
      if (mergeActionBusyOf(sessionId)) return
      if (milestoneBlocked && !overrideArmed) { resetConfirmArmed(); setOverrideArmed(true); return }
      resetConfirmArmed()
      const runId = supervisor.runId
      const ownerSession = sessionId
      runSupervisorWrite('resume', runId,
        () => resumeSupervisor(ownerSession, runId, milestoneBlocked ? { overrideMilestone: true } : undefined),
        (answer, observation) => {
          if (answer.ok) { applySupervisorAnswer(ownerSession, answer.value, observation); return }
          setSupervisorError({ action: 'resume', message: answer.message, code: answer.code })
        })
    }

    /**
     * 显式人工放行本轮（insufficient 的第二条动作）：与 fail 一样需要二次确认，
     * 第二次点击才发送 overrideMilestone: true；首次点击只进入确认态。
     */
    const overrideSupervisorRun = (): void => {
      if (supervisor === null || typeof sessionId !== 'string' || sessionId === '') return
      if (mergeActionBusyOf(sessionId)) return
      if (!overrideArmed) {
        resetConfirmArmed()
        setOverrideArmed(true)
        setSupervisorError(null)
        return
      }
      resetConfirmArmed()
      const runId = supervisor.runId
      const ownerSession = sessionId
      runSupervisorWrite('resume', runId,
        () => resumeSupervisor(ownerSession, runId, { overrideMilestone: true }),
        (answer, observation) => {
          if (answer.ok) { applySupervisorAnswer(ownerSession, answer.value, observation); return }
          setSupervisorError({ action: 'resume', message: answer.message, code: answer.code })
        })
    }

    // A blocked run may be blocked BECAUSE the judge is unusable: switching to the
    // configured fallback is the recovery, and it resumes in the same action.
    const switchSupervisorModel = (role: 'executor' | 'evaluator'): void => {
      if (supervisor === null || typeof sessionId !== 'string' || sessionId === '') return
      if (mergeActionBusyOf(sessionId)) return
      resetConfirmArmed()
      const runId = supervisor.runId
      const ownerSession = sessionId
      runSupervisorWrite('switch', runId,
        () => switchSupervisor(ownerSession, { runId, role, resume: true }),
        (answer, observation) => {
          if (answer.ok) { applySupervisorAnswer(ownerSession, answer.value, observation); return }
          setSupervisorError({ action: 'switch', message: answer.message, code: answer.code })
        })
    }

    /**
     * 换气：把长跑交接到干净新会话（两次点击确认）。
     *
     * 成功后新会话已拥有 runId；旧会话的卡片不再有意义，所以停轮询、清卡片并
     * 直接跳到新会话。失败时保留原卡片与可读原因，绝不假装交接成功。
     */
    const breatheSupervisorRun = (): void => {
      if (supervisor === null || typeof sessionId !== 'string' || sessionId === '') return
      if (mergeActionBusyOf(sessionId)) return
      if (supervisor.agentLive === false) return
      if (!breatheArmed) { resetConfirmArmed(); setBreatheArmed(true); return }
      resetConfirmArmed()
      const runId = supervisor.runId
      const ownerSession = sessionId
      runSupervisorWrite('breathe', runId, () => breatheSupervisor(ownerSession, runId), (answer, observation) => {
        if (!answer.ok) {
          setSupervisorError({ action: 'breathe', message: answer.message, code: answer.code })
          return
        }
        // The answer's session owns the run now. Clearing the old card prevents a
        // stale 3-second poll from repainting a run this session no longer owns.
        applySupervisorSnapshot(ownerSession, null, observation)
        openSessionVia(ctx, answer.value.sessionId)
      })
    }

    // Explicit judge switch for a run whose configured routes are unusable — the
    // card must keep offering it even when a fallback is configured.
    const switchEvaluatorTo = (): void => {
      if (supervisor === null || switchTarget === '' || typeof sessionId !== 'string' || sessionId === '') return
      if (mergeActionBusyOf(sessionId)) return
      const picked = switchModels.find(model => `${model.provider}/${model.model}` === switchTarget)
      if (picked === undefined) return
      // Only a level this model actually advertises; a stale selection from the
      // previous model must not reach the host.
      const effort = picked.efforts.some(level => level.id === switchEffort) ? switchEffort : ''
      resetConfirmArmed()
      const runId = supervisor.runId
      const ownerSession = sessionId
      runSupervisorWrite('switch', runId, () => switchSupervisor(ownerSession, {
        runId,
        role: 'evaluator',
        route: {
          provider: picked.provider,
          model: picked.model,
          ...(effort === '' ? {} : { reasoningEffort: effort }),
        },
        resume: true,
      }), (answer, observation) => {
        if (answer.ok) { applySupervisorAnswer(ownerSession, answer.value, observation); setSwitchTarget(''); setSwitchEffort(''); return }
        setSupervisorError({ action: 'switch', message: answer.message, code: answer.code })
      })
    }

    /**
     * 一键修复只按 id 派发，绝不解析宿主文案（文案一改就断，是隐藏的耦合）。
     * `review` 也落回「继续运行」：人工红线处理完之后，走的就是同一条恢复路径。
     */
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

    const supervisorCard = supervisor === null ? null : (() => {
      const currentTask = supervisor.tasks.find(task => task.id === supervisor.currentTaskId)
      const blocked = supervisor.tasks.find(task => task.status === 'BLOCKED')
      // 停机块（phase=blocked）：同一句原因不再用旧的两行重复一遍；
      // 运行级原因与任务级原因不同（里程碑 + 任务阻塞）时两行都留。
      const stopNotice = supervisorStopNoticeOf(supervisor)
      const pickedSwitch = switchModels.find(model => `${model.provider}/${model.model}` === switchTarget)
      // Once a role already runs on its fallback route, "switch to the fallback"
      // is a no-op button that only looks like a recovery action.
      const executorOnFallback = supervisor.activeExecutorModel !== undefined
        && supervisor.activeExecutorModel === supervisor.executorFallbackModel
      const evaluatorOnFallback = supervisor.evaluatorModel !== undefined
        && supervisor.evaluatorModel === supervisor.evaluatorFallbackModel
      const chip = `redline-guard-chip redline-guard-chip-${effectiveStatus}`
      // A host-side stop (round limit / paused / disarmed) is the OTHER way a run
      // goes quiet while the ledger still says `active`; without this row the
      // card rendered a dead run as "running" forever.
      // 停机区已经把停止原因说清楚时，宿主目标的同一条阻塞原因不再作为第二个红框重复一遍；
      // 台账进行中但宿主目标停下的「不同步」状态仍然照旧显示（下面那一支）。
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
      return h('div', { className: 'redline-card redline-guard-card', 'data-redline-supervisor-card': '1' },
        // Header: what this is, whether it is stuck, and how far it got.
        h('div', { className: 'redline-guard-head' },
          h('span', { className: 'redline-guard-title' }, t('supervisor.title')),
          h('span', { className: chip }, t(`supervisor.status.${effectiveStatus}`)),
          h('span', { className: 'redline-guard-progress' }, `${supervisor.done}/${supervisor.total}`)),
        h('div', { className: 'redline-guard-run', title: supervisor.runId }, t('supervisor.run', { runId: supervisor.runId })),
        h(SupervisorCompletionSummaryView, { summary: supervisor, t }),
        // 停机 / 花费异常 / 子代理被销毁：三块可见事实，文案全部来自宿主同一份 copy。
        h(SupervisorStopNoticeView, { summary: supervisor, t, sessionId, ...(openPath === undefined ? {} : { openPath }) }),
        h(SupervisorSpendAlertView, { summary: supervisor, t }),
        h(SupervisorDisposedNoticeView, { summary: supervisor, t }),
        // 工作树被外部移除 / 归档回收：醒目只读提示，且合并区与回滚按钮都消失
        // （`docs/23` §4.6-2 第 5 条）——对不存在的目录做合并/回滚只会更糟。
        h(WorktreeMissingNotice, { summary: supervisor, t }),
        // 档位：旧台账没有记录就如实说"未分级"，绝不替它猜一个 L0/L2。
        h('div', {
          className: 'redline-guard-eval',
          'data-redline-supervisor-tier': supervisor.guardTier ?? 'unknown',
        }, supervisor.guardTier === undefined
          ? t('supervisor.tier.unknown')
          : t('supervisor.tier', { tier: t('guard.tier.' + supervisor.guardTier + '.label') })),
        // 「为什么停了」：六类固定文案 + 按 suggestedActionId 绑定的唯一按钮。
        h(SupervisorBlockRow, {
          ...(supervisor.blockCategory === undefined ? {} : { category: supervisor.blockCategory }),
          ...(supervisor.suggestedAction === undefined ? {} : { suggestedAction: supervisor.suggestedAction }),
          ...(supervisor.suggestedActionId === undefined ? {} : { suggestedActionId: supervisor.suggestedActionId }),
          t,
          // L1 has no block-level action of its own: every id this row can
          // dispatch (`guard.continue` / `guard.switch` / `guard.rollback`)
          // addresses a real run id, and `l1:` is not one.
          disabled: writeBlocked || l1Card,
          onAct: actOnSupervisorBlock,
        }),
        currentTask === undefined ? null : h('div', { className: 'redline-guard-task' },
          t(stopNotice !== undefined && currentTask.status === 'TODO' ? 'supervisor.nextTask' : 'supervisor.task', {
            id: currentTask.id, title: currentTask.title,
          })),
        // A block is the one thing a human must act on: give it a callout, not a
        // red sentence lost among the metadata rows.
        blocked === undefined || stopNotice !== undefined ? null : h('div', { className: 'redline-guard-alert redline-guard-alert-error', role: 'alert' },
          t('supervisor.blocked', { reason: blocked.blockedReason ?? '' })),
        // A run-level block is the plugin telling the host goal to stop; without
        // it on the card a stalled run looks identical to an idle one. A BLOCKED
        // sibling is a DIFFERENT fact (a parallel batch can have both), so only
        // hide this line when it would repeat the same sentence.
        hostGoalRow,
        ledgerPaused
          ? h('div', {
            className: 'redline-guard-note', role: 'status', 'data-redline-supervisor-ledger-paused': '1',
          }, t('supervisor.pausedNote'))
          : null,
        supervisor.blockedReason === undefined
          || blocked?.blockedReason === supervisor.blockedReason
          || (stopNotice !== undefined && stopNotice.reason === supervisor.blockedReason)
          ? null
          : h('div', { className: 'redline-guard-alert redline-guard-alert-error', role: 'status' },
            h('div', { className: 'redline-guard-alert-body' }, t('supervisor.runBlocked', { reason: supervisor.blockedReason }))),
        supervisor.setupError === undefined
          ? null
          : h('div', { className: 'redline-guard-alert redline-guard-alert-warn', role: 'alert' }, t('supervisor.setupError', { reason: supervisor.setupError })),
        supervisorError === null ? null : h('div', { className: 'redline-guard-alert redline-guard-alert-error', role: 'alert' },
          supervisorError.message.trim() === ''
            ? t(`supervisor.${supervisorError.action}Failed`)
            : t('supervisor.actionFailedDetail', {
              action: t(`supervisor.${supervisorError.action}Failed`),
              // A known code owns its wording: the host's refusal text is
              // English (`the session has an open turn`) and must not leak into
              // a card that speaks the UI language everywhere else.
              reason: supervisorError.code === REDLINE_ERROR.turnOpen
                ? t('redline.err.turn-open')
                : supervisorError.message,
            })),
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
        supervisor.mirror?.issueUrl === undefined ? null : h('div', { className: 'redline-guard-eval' },
          h('a', { href: supervisor.mirror.issueUrl, target: '_blank', rel: 'noreferrer' }, t('supervisor.mirror'))),
        // An isolated run commits to its own branch and nothing merges it back,
        // so the card has to name the branch a human still has to merge.
        supervisor.worktreeBranch === undefined
          ? null
          : h('div', { className: 'redline-guard-eval', 'data-redline-supervisor-branch': '1' },
            t('supervisor.worktreeBranch', { branch: supervisor.worktreeBranch })),
        // 完工「合并确认」区：只在 `docs/23` §4.6-2 的准入条件下渲染（组件内部再判一次）。
        // 两个通道函数是本卡唯一能触达本地合并的入口；`applyMerge` 只在人点过确认后才被调用。
        h(WorktreeMergeArea, {
          sessionId: typeof sessionId === 'string' ? sessionId : '',
          summary: supervisor,
          t,
          previewMerge,
          applyMerge,
          cleanup: cleanupRun,
          // 刷新走共享总线通知（Dock / 状态卡任一挂载面完成都同步刷新本卡）；
          // 确认态清理由 onActionStart 与同步 action-start 订阅共同保证。
          onActionStart: () => { resetConfirmArmed() },
        }),
        supervisor.evaluatorModel === undefined
          ? null
          : h('div', { className: 'redline-guard-eval', 'data-redline-supervisor-evaluator': '1' },
            t('supervisor.evaluator', { model: supervisor.evaluatorModel })),
        supervisor.evaluatorFallbackModel === undefined
          ? null
          : h('div', { className: 'redline-guard-eval', 'data-redline-supervisor-evaluator-fallback': '1' },
            t('supervisor.evaluatorFallback', { model: supervisor.evaluatorFallbackModel })),
        supervisor.executorModel === undefined
          ? null
          : h('div', { className: 'redline-guard-eval', 'data-redline-supervisor-executor': '1' },
            t('supervisor.executor', { model: supervisor.executorModel })),
        supervisor.activeExecutorModel === undefined || supervisor.activeExecutorModel === supervisor.executorModel
          ? null
          : h('div', { className: 'redline-guard-eval', 'data-redline-supervisor-active-executor': '1' },
            t('supervisor.activeExecutor', { model: supervisor.activeExecutorModel })),
        supervisor.executorModel?.startsWith('antigravity/') === true
          ? h('div', {
            className: 'redline-guard-note', 'data-redline-supervisor-executor-bridge': '1',
          }, t('supervisor.executorBridgeWarn'))
          : null,
        supervisor.visualWitness === true
          ? h('div', { className: 'redline-guard-eval', 'data-redline-supervisor-visual': '1' },
            supervisor.visualWitnessCount === undefined
              ? t('supervisor.visual')
              : supervisor.visualWitnessCount === 0
                ? t('supervisor.visual.none')
                : t('supervisor.visual.count', { count: supervisor.visualWitnessCount }))
          : null,
        // The run was read from disk because this session is not loaded: say so
        // instead of hiding the card, or a restart reads as "my run vanished".
        supervisor.agentLive === false
          ? h('div', { className: 'redline-guard-note', role: 'status', 'data-redline-supervisor-down': '1' },
            t('supervisor.agentDown'))
          : null,
        // A running turn is not an error: it is a boundary. Say it once, above
        // the buttons it disables, instead of letting the click explain it.
        turnOpen
          ? h('div', {
            className: 'redline-guard-note', role: 'status', 'data-redline-supervisor-turn-open': '1',
          }, t('supervisor.turnOpenNote'))
          : null,
        !recoverable
          ? null
          : h('div', { className: 'redline-guard-actions' },
            // Recovery first; destructive last.
            h('button', {
              type: 'button', className: 'redline-confirm-btn redline-confirm-btn-ok', 'data-redline-supervisor-resume': '1',
              ...(milestoneBlocked ? { 'data-redline-supervisor-override': '1' } : {}),
              disabled: writeBlocked, onClick: resumeSupervisorRun,
            }, milestoneBlocked
              ? (overrideArmed ? t('supervisor.stopped.review.overrideArmed') : t('supervisor.stopped.review.override'))
              : reviewRetryable ? t('supervisor.stopped.review.retry') : t('supervisor.resume')),
            // insufficient 的第二条动作：显式「人工放行本轮」（二次确认，发送
            // overrideMilestone: true）；普通「继续运行（重试审阅）」仍走上面
            // 的一次点击、不带 override 的 resume 按钮。
            reviewRetryable && (supervisor.status === 'blocked' || supervisorStopNoticeOf(supervisor) !== undefined)
              ? h('button', {
                type: 'button', className: 'redline-confirm-btn redline-confirm-btn-ok',
                'data-redline-supervisor-override': '1',
                disabled: writeBlocked, onClick: overrideSupervisorRun,
              }, overrideArmed
                ? t('supervisor.stopped.review.overrideArmed')
                : t('supervisor.stopped.review.override'))
              : null,
            supervisor.executorFallbackModel === undefined || executorOnFallback
              ? null
              : h('button', {
                type: 'button', className: 'redline-confirm-btn redline-confirm-btn-cancel', 'data-redline-supervisor-switch-executor': '1',
                disabled: writeBlocked,
                onClick: () => { switchSupervisorModel('executor') },
              }, t('supervisor.switchExecutor')),
            supervisor.evaluatorFallbackModel === undefined || evaluatorOnFallback
              ? null
              : h('button', {
                type: 'button', className: 'redline-confirm-btn redline-confirm-btn-cancel', 'data-redline-supervisor-switch-evaluator': '1',
                disabled: writeBlocked,
                onClick: () => { switchSupervisorModel('evaluator') },
              }, t('supervisor.switchEvaluator')),
            null),
        // Rollback is not a recovery: it is offered whenever this run has any
        // recorded state, and stays usable when a run is read from disk.
        // A checkout that no longer exists cannot be rolled back either
        // (`docs/23` §4.6-2 第 5 条): hide the destructive action with the merge area.
        supervisor.tasks.some(task => task.status !== 'TODO') && supervisor.worktreeMissing !== true
          ? h('div', { className: 'redline-guard-actions' },
            h('button', {
              type: 'button', className: 'redline-confirm-btn redline-confirm-btn-danger', 'data-redline-supervisor-rollback': '1',
              disabled: writeBlocked, onClick: rollbackSupervisorRun,
            }, rollbackArmed ? t('supervisor.rollbackArmed') : t('supervisor.rollback')))
          : null,
        // 长跑换气：只对进行中的 L2 运行开放；L1 没有 runId 可交接，完成/阻塞的
        // 运行没有“继续跑”的语义。两次点击确认，成功后跳到新会话。
        canBreatheSupervisor(supervisor, l1Card)
          ? h('div', { className: 'redline-guard-actions' },
            h(SupervisorBreatheButton, {
              t,
              armed: breatheArmed,
              busy: mergeActionBusy,
              disabled: supervisor.agentLive === false,
              onClick: breatheSupervisorRun,
            }))
          : null,
        // The configured fallback may itself be the unusable route, so the
        // explicit picker is offered whenever the catalog is known — never
        // hidden just because a fallback exists. Same picker style as the
        // creation dialog, so model + reasoning level read the same everywhere.
        switchModels.length === 0
          ? null
          : h('div', { className: 'redline-guard-switch' },
            h('select', {
              className: 'redline-guard-select', 'data-redline-supervisor-switch-target': '1',
              value: switchTarget, 'aria-label': t('supervisor.switchEvaluatorPick'),
              disabled: writeBlocked,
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
                disabled: writeBlocked,
                onChange: (event: ChangeEvent<HTMLSelectElement>) => { setSwitchEffort(event.target.value) },
              },
              h('option', { value: '' }, t('supervisor.switchEffortDefault')),
              ...pickedSwitch.efforts.map(level => h('option', { key: level.id, value: level.id }, level.name))),
            h('button', {
              type: 'button', className: 'redline-confirm-btn redline-confirm-btn-ok', 'data-redline-supervisor-switch-apply': '1',
              disabled: writeBlocked || switchTarget === '',
              onClick: switchEvaluatorTo,
            }, t('supervisor.switchApply'))))
    })()

    // Chat → Context jump, leg 1: pick up the assistant-action relay's request for this session —
    // once per mount, and again on every later record (the sidebar landing keeps this view mounted
    // while the user jumps between replies).
    useEffect(() => {
      if (typeof sessionId !== 'string' || sessionId === '') return
      const take = (): void => {
        const seq = takeContextFocus(sessionId)
        if (seq !== null) setJumpSeq(seq)
      }
      take()
      return subscribeContextFocus(take)
    }, [sessionId])

    // Leg 2: the action row belongs to the reply that CLOSED a turn, so the jump is turn-level — flip the chart to turn bars, pin that
    // turn's aggregate (the relayed seq is the turn's last request, exactly the aggregate's record), and center it: the same flow as a
    // turn-strip click. An aged-out turn clamps to the oldest retained bar. The landing then reveals the Current Composition card, so
    // the card and the pinned turn's trend chart share the scrollport (revealScroll.ts; no scrollable ancestor → a quiet no-op).
    // The split generation waits for the detail read first: the relayed seq resolves against the served request records, so the
    // one-shot request must not be consumed while the collections are still pending (it re-fires when they land).
    const detailReady = source.detailState === 'ready' || source.detailState === 'legacy'
    useEffect(() => {
      if (jumpSeq === null || data === null || !detailReady) return
      setJumpSeq(null)
      const target = jumpTargetOf(aggregateByTurn(requests), jumpSeq)
      if (target === null) return
      setGranularity('turn')
      setSelectedSeq(target.seq)
      setFocusTurn(target.turn ?? 0)
      // The restore layout effect already applied the saved position on this same data render
      // (layout effects precede this one); the reveal overrides it wherever it landed.
      /* v8 ignore next 2 -- the effect only fires while mounted, and both render paths attach
         rootRef and render the composition card. */
      const anchor = rootRef.current?.querySelector('[data-redline-current]') ?? null
      if (anchor !== null) revealInScrollParent(anchor)
    }, [jumpSeq, data, requests, detailReady])

    // Step-brief raw material: every served node seq-sorted (live tail + archive), and the conversation-snapshot
    // join the brief uses for call-argument enrichment (same join the Context browser builds).
    const briefList = useMemo(() => (data ? briefNodes(data) : []), [data])
    // The conversation-window join, from the `useChat` seat. The seat is a
    // real hook — invoked unconditionally per render (stable order);
    // undefined join = render without it, never an error.
    const convNodes = conversationNodesOf(props)
    const bySeq = useMemo(() => {
      const m = new Map<number, ConversationNodeLike>()
      for (const n of convNodes ?? []) m.set(n.seq, n)
      return m
    }, [convNodes])

    // Active bar / pin lookup — derived BEFORE the loading-return so the hooks below stay unconditional (React #310).
    let pinnedIdx = -1
    for (let i = 0; i < displayRequests.length; i++) if (displayRequests[i].seq === selectedSeq) pinnedIdx = i
    const pinnedReq = pinnedIdx >= 0 ? displayRequests[pinnedIdx] : null
    let activeIdx = -1
    if (hoveredSeq !== null) {
      for (let i = 0; i < displayRequests.length; i++) if (displayRequests[i].seq === hoveredSeq) { activeIdx = i; break }
    }
    if (activeIdx < 0) activeIdx = pinnedIdx
    if (activeIdx < 0 && displayRequests.length > 0) activeIdx = displayRequests.length - 1
    const activeReq = activeIdx >= 0 ? displayRequests[activeIdx] : null
    // The active bar's semantic identity ("what this step was about"); pure derivation over the served nodes, null when nothing is known.
    const brief = useMemo(
      () => (activeReq !== null ? briefOf(briefList, displayRequests, activeIdx) : null),
      [activeReq, briefList, displayRequests, activeIdx],
    )
    const convOf = useCallback((seq: number): ConversationNodeLike | undefined => bySeq.get(seq), [bySeq])

    // File activity follows the same active bar: the op-log generation reads the fold-derived records (full
    // session-log coverage); older hosts keep the conversation-window derivation. Recomputed when the brief
    // source, the conversation join, or the upper bound moves — hover/select elsewhere (composition chips,
    // kind filters) leaves every input reference untouched, so the walk is skipped on those renders.
    // The session's workspace root — './'-relative row paths when known; read per
    // render (an observable snapshot), so the next projection push re-renders with it.
    // The system-opener affordance rides the same ctx; both resolve before the early return.
    // The capability is an RPC answer now (the synchronous host-description fact is gone),
    // so it lands in state once the probe settles — inert file names until then; the
    // effect's cleanup drops an answer that arrives after the view unmounted.
    // The right-Sidebar preview opener (the same optional column the Context
    // tab itself registers into): resolved off `ctx` at mount, the face
    // re-proved per call, so an HMR reload's revocation never leaves a stale
    // opener. Absent face = no `onPreview` at all, and the card keeps its
    // system-open affordance untouched.
    // A brief row's reveal target: inputs/opener live in the picked step's OWN assembled surface; the response node (seq === the
    // request's) first appears in the NEXT step's surface — or the live surface when the last bar is picked.
    const locateNode = useCallback((node: SurfaceNode, isResponse: boolean): void => {
      /* v8 ignore next 1 -- locateNode is only wired to brief rows, and
         brief !== null guarantees activeReq !== null in the same closure. */
      if (activeReq === null) return
      const next = isResponse && activeIdx + 1 < displayRequests.length ? displayRequests[activeIdx + 1] : null
      const step: number | 'live' = isResponse ? (next !== null ? next.seq : 'live') : activeReq.seq
      setNodeFocus({ step, seq: node.seq, cat: node.cat })
    }, [activeReq, activeIdx, displayRequests])

    // 体检卡的「定位」：把一条来源身份在上下文浏览器里展开（复用上面的 nodeFocus 桥）。
    // 只有这一条**真的**落在某个已服务表面里才返回 true；否则返回 false，让卡片如实解释
    // （保留范围外/已被替换）并回退到"按身份读全文"，绝不把失败写成已定位。
    const locateDiagnosticSource = useCallback((sourceKey: DiagnosticSourceKey): boolean => {
      if (data === null || sourceKey.kind !== 'event') return false
      const node = briefList.find(candidate => candidate.seq === sourceKey.seq)
      if (node === undefined) return false
      for (const request of [...displayRequests].reverse()) {
        if (assemble(data, headers, request.seq).nodes.some(candidate => candidate.seq === sourceKey.seq)) {
          setNodeFocus({ step: request.seq, seq: sourceKey.seq, cat: node.cat })
          return true
        }
      }
      if (assemble(data, headers, null).nodes.some(candidate => candidate.seq === sourceKey.seq)) {
        setNodeFocus({ step: 'live', seq: sourceKey.seq, cat: node.cat })
        return true
      }
      return false
    }, [briefList, data, displayRequests, headers])

    // Hooks must remain above the loading return: one mounted view may move from undefined projection to ready data.
    const redline = useRedlineDrafts(typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined)
    const children = useChildSessions(
      typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined,
      childCatalog,
    )
    /**
     * 迁移路径的护栏档位（U18）。
     *
     * `useChildSessions` 的 plan/start 还是 3/6 参数的老形状（那一层不在本卡写域内），
     * 所以 L1/L2 直接走通道、把档位当最后一个参数送进确认指纹；L0 原样转给
     * `children.start`，连索引刷新的行为都不变。
     */
    const planChildWithTier = useCallback(async (
      humanTask: string,
      anchor?: string,
      anchorMode?: CarrierAnchorMode,
      guardTier?: GuardTier,
      guardRunId?: string,
      worktree?: { readonly worktree?: boolean; readonly worktreeFrom?: string },
    ): Promise<RedlineResult<ChildPlan>> => {
      if (typeof sessionId !== 'string' || sessionId === '') {
        return { ok: false, code: 'redline/not-live', message: 'no session' }
      }
      // 工作树意图（`docs/23` §4.4.3）：迁移新建 L2 的检出由台账决定，这份参数只是
      // 让人在确认前就能看见的那一份意图；缺省即旧形状。
      return await planChild(sessionId, humanTask, anchor, anchorMode, guardTier, guardRunId, worktree)
    }, [sessionId])
    const startChildWithTier = useCallback(async (
      humanTask: string,
      confirmationToken: string,
      finalText?: string,
      config?: { provider: string; model: string; reasoningEffort?: string },
      anchor?: string,
      anchorMode?: CarrierAnchorMode,
      guardTier?: GuardTier,
      guardRunId?: string,
      worktree?: { readonly worktree?: boolean; readonly worktreeFrom?: string },
    ): Promise<RedlineResult<ChildStarted>> => {
      if (guardTier === undefined || guardTier === 'none') {
        return await children.start(humanTask, confirmationToken, finalText, config, anchor, anchorMode)
      }
      if (typeof sessionId !== 'string' || sessionId === '') {
        return { ok: false, code: 'redline/not-live', message: 'no session' }
      }
      return await startChild(
        sessionId, humanTask, confirmationToken, finalText, config, anchor, anchorMode, guardTier, guardRunId,
        worktree,
      )
    }, [children.start, sessionId])
    const childPreflight = useCallback(async (input: GuardPreflightInput) => {
      if (typeof sessionId !== 'string' || sessionId === '') {
        return { ok: false as const, code: 'redline/not-live', message: 'no session' }
      }
      return await runPreflight(sessionId, input)
    }, [sessionId])

    if (!data) {
      return <div className="redline-root" ref={rootRef}><div className="redline-empty">{t('loading')}</div></div>
    }

    const markerOf = (req: RequestRecord): ContextEventRecord | undefined => {
      const i = displayRequests.indexOf(req)
      /* v8 ignore next 1 -- the only caller passes displayRequests[activeIdx],
         an element of the very array indexOf scans. */
      return i >= 0 ? markers[i] : undefined
    }

    // Provider-anchored CURRENT occupancy (contextPressure.projectedTokens): the headline, because the fixed 4-chars/token heuristic
    // undercounts CJK by ~10–15% — proportions stay heuristic but are anchored to the real billed total. Shared with the /redline popup
    // (headline.ts); composition rides the official `contextBreakdown` rows.

    // Turn highlight is hover-only: the turn strip hover wins, then the hovered bar's turn — no fallback, so a pinned or default selection
    // never keeps a turn glowing.
    let activeTurn: number | null = hoverTurn
    if (activeTurn === null && hoveredSeq !== null) {
      for (const req of displayRequests) if (req.seq === hoveredSeq) { activeTurn = req.turn ?? null; break }
    }

    // The trend card mirrors the SAME shared category hover the browser's live link uses: the overview's 'free' key drops
    // (no segment in the chart or the detail bar), and every bar + the detail bar light that category's segment.
    const trendHoverCat = hoverCat !== null && hoverCat !== 'free' ? hoverCat : null

    // The cost cell prices in the active locale (zh → CNY, else USD), read at render time — the locale subscription above already
    // The host's baseline gate (host/fallback.ts): the cards below render
    // the fallback's zeroed data while the modal names both versions and
    // urges the upgrade. Absent record = a supported harness, no gate.
    const gate = unsupportedOf(data.unsupported)

    // The three main-row cards, built once and laid out by the shared
    // arrangement below (every host uses the same row).
    const trendCard = (
      <div className="redline-card">
        <div className="redline-card-title">
          <span className="redline-card-title-text">{t('trend.title')}</span>
          {/* 规模读数（`docs/03` R1.5，与 demo 的 `granLabel` 同一句）：`按轮次（共 N 轮）` / `按步骤（共 N 次请求）`。
              单独一个 class：`.redline-card-sub` 是**聚焦**那一行，两者语义不同（混用会让"没聚焦⇒没有副标题"的契约失真）。 */}
          {/* Display modifiers ride the title's right as one segmented group: Adaptive rescales the bars to
              the visible window, Duration overlays each step's active time as a curve. */}
          <span className="redline-gran redline-trend-mods" role="group">
            <button
              type="button"
              className={'redline-gran-btn' + (dna ? ' redline-gran-on' : '')}
              title={t('trend.dnaTip')}
              onClick={() => { setDnaMode(!dna) }}
            >{t('trend.dna')}</button>
            <button
              type="button"
              className={'redline-gran-btn' + (adaptive ? ' redline-gran-on' : '')}
              title={t('trend.adaptiveHint')}
              onClick={() => { setAdaptive(on => !on) }}
            >{t('trend.adaptive')}</button>
            <button
              type="button"
              className={'redline-gran-btn' + (durationCurve ? ' redline-gran-on' : '')}
              title={t('trend.durationHint')}
              onClick={() => { setDurationCurve(on => !on) }}
            >{t('trend.duration')}</button>
          </span>
          <div className="redline-trend-ctl">
            <div className="redline-gran">
              <button
                className={'redline-gran-btn' + (granularity === 'step' ? ' redline-gran-on' : '')}
                onClick={() => { setGranularity('step') }}
              >{t('gran.step')}</button>
              <button
                className={'redline-gran-btn' + (granularity === 'turn' ? ' redline-gran-on' : '')}
                onClick={() => { setGranularity('turn') }}
              >{t('gran.turn')}</button>
            </div>
            <div className="redline-gran" title={t('gran.modeHint')}>
              <button
                className={'redline-gran-btn' + (trendMode === 'total' ? ' redline-gran-on' : '')}
                onClick={() => { setTrendMode('total') }}
              >{t('gran.total')}</button>
              <button
                className={'redline-gran-btn' + (trendMode === 'delta' ? ' redline-gran-on' : '')}
                disabled={dna}
                onClick={() => { setTrendMode('delta') }}
              >{t('gran.delta')}</button>
            </div>
          </div>
        </div>
        {displayRequests.length === 0
          // Split generation, first detail read pending or failed: say
          // so instead of claiming the session has no history.
          ? (detailReady
            ? <div className="redline-empty">{t('trend.empty')}</div>
            : <DetailNote state={source.detailState === 'failed' ? 'failed' : 'loading'} onRetry={source.retryDetail} />)
          : (
            <div>
              <TrendChart
                // Remount per session: switching sessions re-anchors the chart at the newest bars instead of inheriting stale scroll
                // state.
                key={sessionId}
                // Render ALL retained requests (bounded by the host's maxKeptTurns/maxRequestSteps config) so earlier turns/steps
                // stay reachable via horizontal scroll.
                requests={displayRequests}
                markers={markers}
                selectedSeq={pinnedReq ? pinnedReq.seq : null}
                hoveredSeq={hoveredSeq}
                activeTurn={activeTurn}
                granularity={granularity}
                mode={trendMode}
                focusTurn={focusTurn}
                hoverCat={trendHoverCat}
                focusCat={focusCat}
                adaptive={adaptive}
                durationCurve={durationCurve}
                dna={dnaBands}
                onSelect={setSelectedSeq}
                onHover={setHoveredSeq}
                onHoverTurn={setHoverTurn}
                onPickTurn={(turn) => { setGranularity('turn'); setFocusTurn(turn) }}
                onFocusTurnHandled={() => { setFocusTurn(null) }}
              />
              <RequestDetail
                request={activeReq}
                // Delta mode pairs the detail with the SAME previous record the chart diffs against (first bar: null).
                prev={trendMode === 'delta' && activeIdx >= 0 ? (activeIdx > 0 ? displayRequests[activeIdx - 1] : null) : undefined}
                /* v8 ignore next 1 -- RequestDetail renders only when
                   displayRequests.length > 0, which forces activeReq
                   non-null via the activeIdx fallback above. */
                marker={activeReq !== null ? markerOf(activeReq) : undefined}
                brief={brief}
                convOf={convOf}
                stepsOf={stepsOf}
                onLocate={locateNode}
                hoverKey={trendHoverCat}
              />
            </div>
          )}
      </div>
    )
    const browserCard = (
      <ContextBrowser
        key={sessionId ?? ''}
        redline={redline}
        data={data}
        headers={headers}
        convNodes={convNodes}
        fetchContent={fetchContent}
        fetchHeader={fetchHeader}
        previewSeq={hoveredSeq}
        pinSeq={pinnedReq !== null ? pinnedReq.seq : null}
        hoverKey={hoverCat}
        onHoverKey={setHoverCat}
        onOpenCat={setFocusCat}
        nodeFocus={nodeFocus}
        onNodeFocusHandled={clearNodeFocus}
        loadImage={loadImage}
        detailState={source.detailState}
        onDetailRetry={source.retryDetail}
        dna={dna}
        onDnaChange={setDnaMode}
      />
    )

    // 统计卡那 3 格的数据：`assemble()` 给出"这一步的列表"（含在那一步还活着、如今已被接替的原文），
    // 三个数字由纯函数 `stepStatsOf()` 从同一张列表里数出来 —— 与浏览器卡片列出的行**同一个来源**。
    const stepStats = stepStatsOf(assemble(data, headers, activeReq !== null ? activeReq.seq : null))
    return (
      <div className="redline-root" ref={rootRef}>

        {/* 两列各自从顶部向下排：左边看趋势/发生了什么，右边看上下文/改完后开子会话。
            不把另一列的高度带进定位，避免传统行式布局造成的顶部空洞；窄处自动成一列。
            统计卡是**左列第一张卡**（demo 的顺序），不再是顶部整宽横幅 —— 整宽时它的三格
            会被拉成三大行，既不像 demo 也浪费首屏。右侧栏面板（窄列）不放它（`docs/03` R5.1）。 */}
        <div className="redline-masonry">
          <div className="redline-masonry-col">
            {supervisorCard}
            {inSidebar ? null : (
              <StatsContext stats={stepStats} turn={activeReq?.turn} step={activeReq?.step}
                live={activeReq === null} ready={source.detailState === 'ready' || source.detailState === 'legacy'} />
            )}
            {trendCard}
            <div className="redline-card">
              <div className="redline-card-title">
                <span className="redline-card-title-text">{t('events.title')}</span>
                <div className="redline-kinds @max-[380px]/redline-card:flex-wrap">
                  {EVENT_KINDS.map((k) => {
                    const n = kindCounts[k]
                    return (
                      <button
                        key={k}
                        data-redline-kind={k}
                        className={'redline-gran-btn' + (pickedKinds.includes(k) ? ' redline-gran-on redline-kind-' + k : '')}
                        onClick={() => { toggleKind(k) }}
                      >
                        {t('kind.' + k)}
                        {n !== undefined ? <span className="redline-kind-n">{kit.fmt(n)}</span> : null}
                      </button>
                    )
                  })}
                </div>
              </div>
              <EventList events={shownEvents} state={source.detailState} onRetry={source.retryDetail} />
            </div>
          </div>

          <div className="redline-masonry-col">
            {browserCard}
            {/* 「上下文体检」卡（`docs/19` §7）：在当前上下文浏览器**下**、承载会话卡**上**。
                只读报告 + 逐项本地决定；定位复用上面的 nodeFocus 桥，写走现有 channel。 */}
            <DiagnosticsCard
              sessionId={sessionId}
              drafts={redline.table}
              onLocate={locateDiagnosticSource}
            />
            {/* 第 5 张卡（`docs/10` M3-16/17，随 M5 落地）：子会话索引 + 开子会话。
                它是**本面板唯一会写会话的入口**，所以按钮的门禁与 `保存` 完全一致（`live` / `turnOpen`）。 */}
            <ChildCard
              sessionId={sessionId}
              rows={children.rows}
              capacity={children.capacity}
              originsKnown={children.originsKnown}
              originsError={children.originsError}
              models={children.models}
              live={redline.turn.known}
              turnOpen={redline.turn.open}
              carriedCount={Object.keys(redline.table).length}
              plan={planChildWithTier}
              start={startChildWithTier}
              preflight={childPreflight}
              planAnchor={children.planAnchor}
              readRepo={children.readRepo}
              prepareGuard={children.prepareGuard}
              startAnchor={children.startAnchor}
              openSession={(id) => { openSessionVia(ctx, id) }}
            />
          </div>
        </div>


        <div className="redline-foot">{t('footer')}</div>

        {gate !== null && (
          <UpgradeGate sessionId={sessionId} current={gate.current} minimum={gate.minimum} />
        )}
      </div>
    )
  }

  const ChildCard = makeChildCard(kit)

  return function ContextView(props: ContextViewProps): ReactElement {
    return h(ErrorBoundary, null, h(ContextViewBody, props))
  }
}
