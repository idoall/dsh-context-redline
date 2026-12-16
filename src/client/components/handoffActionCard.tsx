/**
 * The supervised-handoff Action Card — client body.
 *
 * DSH renders the card frame (title, folded brief, "Not now") and hands this body
 * `{ proposal, decision, sessionId, summary, fallback, Folded, act, t }`. The body
 * owns ONLY the controls and the status the frame cannot know:
 *
 *   · collapsed (default): goal summary, task/probe counts, the two model
 *     dropdowns, the three switches, and 「预检并创建」;
 *   · expanded: the full task table, the probes, the fallback/visual models and
 *     the read-only pre-flight report;
 *   · launched: the run id, the branch, and 「打开督导会话」 — never a second create.
 *
 * Two rules the code below must keep:
 *   1. `strict` starts FALSE and is only ever set by the human's tick. A card's
 *      `recommendations.wantStrict` is deliberately not read for it.
 *   2. A `details` object the shared schema rejects renders `props.fallback`
 *      (the frame's title + Not now) — never a blank card and never a crash.
 *   3. `dangerFullAccess` 默认是 TRUE（见 `HANDOFF_DANGER_FULL_ACCESS_DEFAULT`）：
 *      运行的台账在工作区之外，所以不勾的框会让主会话想写的第一条笔记就停住。
 *      取消勾选时仍然从 `anchor.start` 里**省略**这个预设，因为「关」绝不能被
 *      悄悄当成「开」。
 *
 * The model catalogue comes from the host's own `carrier.models` op through
 * {@link readCarrierModels}, and the last pick is remembered per browser in a
 * namespaced localStorage key ({@link HANDOFF_PREFS_KEY}).
 */

import {
  createElement as h, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type ComponentType, type CSSProperties, type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import {
  DISMISSED_PHASE,
  SUPERVISED_HANDOFF_ACTION,
  comparablePlanOf,
  compareHandoffPlans,
  handoffComparisonOf,
  handoffPreflightProbesOf,
  handoffPreflightTasksOf,
  supervisedHandoffDetailsSchema,
  type HandoffCheckSummary,
  type HandoffComparablePlan,
  type SupervisedHandoffDetails,
} from '../../shared/redline-action-card'
import { DANGER_FULL_ACCESS, HANDOFF_DANGER_FULL_ACCESS_DEFAULT } from '../../shared/redline-permission'
import { CARD_SCHEDULE_CANCEL_VERB, cardScheduleProblemOf } from '../../shared/redline-card-schedule'
import { examReportOf, type ExamReport } from '../../shared/redline-exam'
import { strictModeDecisionOf } from '../../shared/redline-strict-mode'
import {
  browserStorageOf, preselectExecutorOf, readModelPrefs, resolveEffortForModel, resolvePrefsAgainstCatalog,
  withoutExecutor, writeModelPrefs, type HandoffModelPrefs, type HandoffRoutePref,
} from '../actionCardPrefs'
import { handoffCollapsedLineOf, handoffCollapsesForRun } from '../handoffCardCollapse'
import {
  scheduleBoundsOf, scheduleInstantOf, scheduleLabelOfDate, scheduleTimeZoneName, utcOffsetTextOf,
} from '../cardScheduleView'
import type { Translate } from '../i18n'
import {
  carrierModelsOf, carrierSessionModelOf, comparablePlanOfWire, preflight as preflightGuard, readCarrierModels,
  readSupervisor, type CarrierModelOption, type HandoffSessionModel, type SupervisorStatusSummary,
} from '../redlineChannel'
import { openSessionVia, type ClientCtx } from '../services'

/** What the frame hands a body (only the fields this card reads). */
export interface HandoffCardFrameProps {
  readonly proposal: {
    readonly cardId: string
    readonly action: string
    readonly title: string
    readonly brief: string
    readonly details: Readonly<Record<string, unknown>>
  }
  readonly decision: { readonly cardId: string; readonly phase: string; readonly data?: Readonly<Record<string, unknown>> } | undefined
  readonly sessionId: string
  readonly summary: unknown
  readonly fallback: unknown
  readonly Folded: ComponentType<{ readonly text: string; readonly expandLabel: string; readonly collapseLabel: string }>
  readonly act: (verb: string, payload?: Record<string, unknown>) => Promise<unknown>
  readonly t: Translate
}

/** One recorded decision's `data`, narrowed field by field (never trusted). */
interface LaunchedData {
  readonly sessionId?: string
  readonly runId?: string
  readonly branch?: string
  readonly error?: string
  readonly stage?: string
  readonly checks: readonly HandoffCheckSummary[]
  /**
   * 决策记录里的体检报告（宿主 `record(...)` 写回的 `exam`）。
   *
   * 为什么要读它：`checks` 非空时自动预检会被跳过（避免两套结论同屏），过去只读
   * `checks` 的卡片因此**丢了**那份红灯结论 —— 一张失败重试过的卡会把「发车/定时」
   * 重新放开。`undefined` = 历史记录没带体检，行为与改动前一致。
   */
  readonly exam?: ExamReport
  /** 由记录里的体检派生的红/黄项（与 `checks` 同形，供同一份清单渲染）。 */
  readonly examIssues: readonly HandoffCheckSummary[]
  /** 记录里的体检有没有红灯（`exam` 缺失时恒 false）。 */
  readonly recordExamRed: boolean
}

/** 体检报告 → 卡片清单里的一行（只挑红/黄：灰=未启用，绿不展示）。 */
export function examIssuesOf(report: ExamReport | undefined): HandoffCheckSummary[] {
  if (report === undefined) return []
  return report.items
    .filter(item => item.level === 'red' || item.level === 'yellow')
    .map(item => ({
      id: item.id,
      level: item.level,
      title: item.title,
      detail: item.detail,
      ...(item.fix === undefined ? {} : { fix: item.fix }),
    }))
}

const LEVELS = new Set(['green', 'yellow', 'red', 'gray'])

/**
 * 成本输入进自动预检前的停顿窗口（毫秒）。
 *
 * 为什么只对成本输入单独定一个窗口：它是一个**逐字**变化的 text input，而每次自动
 * 预检都要读盘、解析探针、跑依赖检查。不防抖时「约 25 万 tokens / 半天」这样一句话
 * 会连发约 20 次 `guard.preflight`（卡界面、白烧宿主 IO）。探针编辑、worktree、权限
 * 勾选都是一次操作，沿用即时重算，不套这个窗口（`docs/30` 客户端顺序）。
 */
export const COST_ESTIMATE_DEBOUNCE_MS = 400

/** Strictly read the checks list out of a decision's data; `[]` when unreadable. */
export function checksOfData(data: Readonly<Record<string, unknown>> | undefined): HandoffCheckSummary[] {
  if (data === undefined || !Array.isArray(data.checks)) return []
  const checks: HandoffCheckSummary[] = []
  for (const item of data.checks) {
    if (item === null || typeof item !== 'object') continue
    const bag = item as Record<string, unknown>
    if (typeof bag.id !== 'string' || typeof bag.level !== 'string' || !LEVELS.has(bag.level)) continue
    if (typeof bag.title !== 'string' || typeof bag.detail !== 'string') continue
    checks.push({
      id: bag.id,
      level: bag.level as HandoffCheckSummary['level'],
      title: bag.title,
      detail: bag.detail,
      ...(typeof bag.fix === 'string' && bag.fix !== '' ? { fix: bag.fix } : {}),
    })
  }
  return checks
}

/** The launch receipt a `launched` decision carries. */
export function launchedOfData(data: Readonly<Record<string, unknown>> | undefined): LaunchedData {
  const text = (key: string): string | undefined => {
    const value = data?.[key]
    return typeof value === 'string' && value !== '' ? value : undefined
  }
  // 体检报告读不懂就整块丢掉：多一句信息不该让整张卡变成 fallback。历史记录没有这个键
  // 时结果是 undefined —— 与改动前逐字相同的路径。
  const exam = examReportOf(data?.exam) ?? undefined
  return {
    ...(text('sessionId') === undefined ? {} : { sessionId: text('sessionId') }),
    ...(text('runId') === undefined ? {} : { runId: text('runId') }),
    ...((text('worktreeBranch') ?? text('preparedBranch')) === undefined
      ? {}
      : { branch: text('worktreeBranch') ?? text('preparedBranch') }),
    ...(text('error') === undefined ? {} : { error: text('error') }),
    ...(text('stage') === undefined ? {} : { stage: text('stage') }),
    checks: checksOfData(data),
    ...(exam === undefined ? {} : { exam }),
    examIssues: examIssuesOf(exam),
    recordExamRed: exam !== undefined && exam.items.some(item => item.level === 'red'),
  }
}

/** 一条排期决定的展示字段（`CardScheduleDecisionData` 的可见部分 + 失败原因）。 */
interface ScheduleData {
  readonly scheduleId?: string
  readonly scheduledAt?: string
  readonly label?: string
  /** R3 的那句状态文案：由 Host 的 `scheduleNoticeOf` 生成，客户端只原样上屏。 */
  readonly notice?: string
  readonly reason?: string
}

/**
 * 逐字段读一条排期决定的 `data`（线上来的，绝不信任）。
 *
 * `label` 由发车时的那一端算好（时区换算只做一次）；只有它缺失时才用同一个格式化器
 * 从 `scheduledAt` 重算，绝不写第二种时区写法。原因只认 `error` / `reason` 这两种
 * 已有拼写，读不到就让面板说该 phase 的固定句子。
 */
export function scheduleOfData(data: Readonly<Record<string, unknown>> | undefined): ScheduleData {
  const text = (key: string): string | undefined => {
    const value = data?.[key]
    return typeof value === 'string' && value !== '' ? value : undefined
  }
  const scheduleId = text('scheduleId')
  const scheduledAt = text('scheduledAt')
  const at = scheduledAt === undefined ? undefined : new Date(scheduledAt)
  const label = text('label')
    ?? (at === undefined || !Number.isFinite(at.getTime()) ? undefined : scheduleLabelOfDate(at))
  // R3 的句子（`任务已改成定时启动，启动时间 · <label>`）SSOT 在 Host：客户端**不拼**，
  // 只把 `notice` 原样读出来；缺失时面板才回退到自己的 `⏱ 已排期 · label`。
  const notice = text('notice')
  const reason = text('error') ?? text('reason')
  return {
    ...(scheduleId === undefined ? {} : { scheduleId }),
    ...(scheduledAt === undefined ? {} : { scheduledAt }),
    ...(label === undefined ? {} : { label }),
    ...(notice === undefined ? {} : { notice }),
    ...(reason === undefined ? {} : { reason }),
  }
}

/** The label key of a recorded phase; null for a phase this card does not know. */
export function phaseKeyOf(phase: string): string | null {
  if (phase === 'preflight-ok') return 'handoff.phase.preflightOk'
  if (phase === 'preflight-failed') return 'handoff.phase.preflightFailed'
  if (phase === 'launching') return 'handoff.phase.launching'
  if (phase === 'launched') return 'handoff.phase.launched'
  if (phase === 'failed') return 'handoff.phase.failed'
  if (phase === DISMISSED_PHASE) return 'handoff.phase.dismissed'
  // 排期家族的四个 phase（`docs/29` §二）：它们与上面五个并列，不替换任何一个。
  if (phase === 'scheduled') return 'handoff.phase.scheduled'
  if (phase === 'missed') return 'handoff.phase.missed'
  if (phase === 'launch-failed') return 'handoff.phase.launchFailed'
  if (phase === 'cancelled') return 'handoff.phase.cancelled'
  return null
}

/** `provider/model` of a catalogue row, the one spelling used in every label. */
function labelOf(model: CarrierModelOption | undefined): string {
  return model === undefined ? '' : `${model.provider}/${model.model}`
}

/** One model route for the payload, or undefined when the row is "follow". */
function routeOf(models: readonly CarrierModelOption[], index: number, effort: string): Record<string, string> | undefined {
  // `-1` means "follow the session": `Array.prototype.at(-1)` would read the LAST
  // row instead, so the sentinel is refused before any lookup.
  const model = index < 0 ? undefined : models.at(index)
  if (model === undefined) return undefined
  return {
    provider: model.provider,
    model: model.model,
    ...(effort === '' ? {} : { reasoningEffort: effort }),
  }
}

/** The index of a remembered route, or -1 when the catalogue no longer lists it. */
function indexOfRoute(models: readonly CarrierModelOption[], route: HandoffRoutePref | undefined): number {
  if (route === undefined) return -1
  return models.findIndex(model => model.provider === route.provider && model.model === route.model)
}

/** Parse-or-fallback wrapper: hooks may only run when `details` is valid. */
export function HandoffActionCardBody(props: HandoffCardFrameProps): ReactNode {
  const parsed = supervisedHandoffDetailsSchema.safeParse(props.proposal.details)
  // A card whose details fail the schema shows the frame's own fallback
  // (title + Not now) instead of a blank body or a crash.
  if (!parsed.success) return props.fallback as ReactNode
  return h(HandoffCardView, { ...props, details: parsed.data })
}

interface HandoffCardViewProps extends HandoffCardFrameProps {
  readonly details: SupervisedHandoffDetails
}

function HandoffCardView(props: HandoffCardViewProps): ReactNode {
  // `sessionId` is consumed by the frame's own layout; the body does not need it.
  const { act, decision, details, Folded, proposal, sessionId, summary, t, ctx } = props as HandoffCardViewProps & { ctx?: ClientCtx }
  const domPrefix = useId()
  const recommendations = details.recommendations
  const phase = decision?.phase
  const data = launchedOfData(decision?.data)

  const [models, setModels] = useState<readonly CarrierModelOption[]>([])
  const [catalogFailed, setCatalogFailed] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [execIndex, setExecIndex] = useState(-1)
  const [execEffort, setExecEffort] = useState(recommendations?.executorEffort ?? '')
  /** 发起会话此刻的模型（宿主随目录一起回答）；读不到就是 undefined。 */
  const [sessionModel, setSessionModel] = useState<HandoffSessionModel | undefined>(undefined)
  /** true = 执行模型没有显式偏好，正跟着发起会话走（`docs/26` §二十 E9）。 */
  const [execFollowing, setExecFollowing] = useState(true)
  /** true = 会话模型读到了但目录里没有：必须请人手动选，绝不乱选第一个。 */
  const [execSessionUnavailable, setExecSessionUnavailable] = useState(false)
  const [evalIndex, setEvalIndex] = useState(-1)
  const [evalEffort, setEvalEffort] = useState(recommendations?.evaluatorEffort ?? '')
  const [execFallbackIndex, setExecFallbackIndex] = useState(-1)
  const [execFallbackEffort, setExecFallbackEffort] = useState('')
  const [evalFallbackIndex, setEvalFallbackIndex] = useState(-1)
  const [evalFallbackEffort, setEvalFallbackEffort] = useState('')
  const [visualIndex, setVisualIndex] = useState(-1)
  const [visualEffort, setVisualEffort] = useState('')
  // 严格模式没有本地状态：判定只看卡片形状与是否用工作树（`docs/26` §十七），
  // 所以它是一份派生值，跟着 `worktree` 勾选实时变化，界面上只读显示。
  const [worktree, setWorktree] = useState(recommendations?.wantWorktree === true)
  const [visualEnabled, setVisualEnabled] = useState(false)
  // 默认开：台账和证据文件都在代码工作区之外，只给工作区权限的会话在写第一条
  // 笔记时就被宿主的审批门挡住。人仍然可以关掉它，关掉之后就是真的关。
  const [dangerFullAccess, setDangerFullAccess] = useState(HANDOFF_DANGER_FULL_ACCESS_DEFAULT)
  const [editedProbes, setEditedProbes] = useState(() => details.probes.map(probe => ({ ...probe })))
  const [checksStale, setChecksStale] = useState(false)
  const [prefsNotice, setPrefsNotice] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** 确认态的二选一（`docs/29` R1 / R2）：默认「立即执行」，与今天的请求同形。 */
  const [scheduleMode, setScheduleMode] = useState<'immediate' | 'once'>('immediate')
  /** 定时执行的本地墙钟取值；空串 = 人还没选（不替他预填一个「差不多」的时刻）。 */
  const [scheduleDate, setScheduleDate] = useState('')
  const [scheduleTime, setScheduleTime] = useState('')
  /** 本会话已有的督导运行（只读一次）；`undefined` = 还没读到。 */
  const [priorRun, setPriorRun] = useState<SupervisorStatusSummary | null | undefined>(undefined)
  /** 收起态只由「本会话已有已完成并合并的运行」自动打开，人点开后就归人。 */
  const [collapsed, setCollapsed] = useState(false)
  /** 卡片挂载时自动静默跑的一次纯静态预检（零模型 ping、零写入），提前暴露探针/scope/工作区问题。 */
  const [autoChecks, setAutoChecks] = useState<readonly HandoffCheckSummary[]>([])
  /**
   * 这次自动预检的体检 8 项里有没有红灯（只读 `exam.items[].level`，不重判）。
   *
   * 为什么与 `autoChecks` 分开存：合并后的清单里红灯可能来自预检行、也可能来自
   * 体检项，而卡面上要说的那句话不一样 —— 体检红灯要改的是**卡**（补成本量级、把
   * 验收写成可机器判），不是探针或工作区。`docs/30`：客户端只读等级，不复制词表。
   */
  const [autoExamRed, setAutoExamRed] = useState(false)
  /**
   * 卡片上的人工成本量级（体检第 7 项）。
   *
   * 默认值 = 模型写进卡里的 `details.costEstimate`（模型漏写就是空串，**绝不**替人
   * 编一个值）。人改动后它随载荷送出，宿主按「人工值（非空）优先，否则卡里的值」
   * 合并 —— 所以卡上改完，体检与发车用的是同一个值。
   */
  const [costEstimate, setCostEstimate] = useState(details.costEstimate ?? '')
  /**
   * 本会话上一张同类卡的可比投影（`docs/26` §二十一）。
   *
   * `undefined` = 没有可比对象（全新会话、会话里没有那张卡、宿主没有 `actionCards` 服务）：
   * 那就是 `fresh` —— 卡面什么都不显示，绝不产生红/黄灯，也绝不预填任何控件。
   */
  const [previousPlan, setPreviousPlan] = useState<HandoffComparablePlan | undefined>(undefined)

  useEffect(() => {
    setEditedProbes(details.probes.map(probe => ({ ...probe })))
    setChecksStale(false)
    setCostEstimate(details.costEstimate ?? '')
  }, [details.costEstimate, details.probes, proposal.cardId])

  /** 体检第 7 项真正吃到的值：人工填了就用人工的，否则回落到卡里的值。 */
  const effectiveCostEstimate = useMemo(
    () => (costEstimate.trim() !== '' ? costEstimate.trim() : details.costEstimate?.trim() ?? ''),
    [costEstimate, details.costEstimate],
  )

  /**
   * 自动预检实际看到的那份成本值：只在输入停顿 {@link COST_ESTIMATE_DEBOUNCE_MS} 后才跟上。
   *
   * 输入框自己吃的是 `costEstimate`（受控，立即回显，不掉字）；这里只是把「逐字」
   * 压成「停顿后一次」。初始值取挂载时的值，所以没输入成本时第一次预检照旧立即跑。
   */
  const [settledCostEstimate, setSettledCostEstimate] = useState(effectiveCostEstimate)
  useEffect(() => {
    // 值没变（挂载首帧、或人把输入删回原值）：不排队，也就不白跑一次预检。
    if (settledCostEstimate === effectiveCostEstimate) return
    // trailing timer：依赖变化/卸载时清掉旧 timer，最后一次输入由新 timer 接手 ——
    // 连续敲字只会有一次「停顿后的值」落地，且这最后一次绝不会丢。
    const timer = setTimeout(() => { setSettledCostEstimate(effectiveCostEstimate) }, COST_ESTIMATE_DEBOUNCE_MS)
    return () => { clearTimeout(timer) }
  }, [effectiveCostEstimate, settledCostEstimate])

  const probesEdited = useMemo(() => (
    editedProbes.length !== details.probes.length
    || editedProbes.some((probe, index) => (
      probe.taskId !== details.probes[index]?.taskId || probe.command !== details.probes[index]?.command
    ))
  ), [details.probes, editedProbes])

  const markDirty = useCallback(() => {
    if (data.checks.length > 0 || autoChecks.length > 0) setChecksStale(true)
  }, [autoChecks.length, data.checks.length])

  // A generation counter, not a `let alive`: the lint cannot see a closure
  // assignment, so a boolean would be read as "always true" (the same idiom the
  // panel's own hooks use).
  const catalogGeneration = useRef(0)
  useEffect(() => {
    catalogGeneration.current += 1
    const mine = catalogGeneration.current
    void (async () => {
      // 带上发起会话的 id：宿主据此回答"这个会话此刻用哪个模型"，卡片才能默认跟随它
      // （`docs/26` §二十 E5）。不带就只是目录，形状与历史逐字相同（E6）。
      const answer = await readCarrierModels(typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined)
      if (catalogGeneration.current !== mine) return
      if (!answer.ok) {
        setCatalogFailed(true)
        return
      }
      const list = carrierModelsOf((answer.value as { models?: unknown }).models)
      setModels(list)
      const answeredSessionModel = carrierSessionModelOf((answer.value as { sessionModel?: unknown }).sessionModel)
      setSessionModel(answeredSessionModel)
      const resolved = resolvePrefsAgainstCatalog(readModelPrefs(browserStorageOf()), list)
      // 执行模型只有四档优先级，判定全在 `preselectExecutorOf` 里（`docs/26` §二十 E1–E4）：
      // 这里只把结果放进状态并渲染，不再写第二份 if/else。
      const execPreselect = preselectExecutorOf({
        models: list,
        prefs: resolved,
        sessionModel: answeredSessionModel,
        ...(recommendations?.executorEffort === undefined ? {} : { suggestedEffort: recommendations.executorEffort }),
      })
      setExecIndex(execPreselect.index)
      setExecEffort(execPreselect.effort)
      setExecFollowing(execPreselect.following)
      setExecSessionUnavailable(execPreselect.sessionModelUnavailable)
      const nextEvalIndex = indexOfRoute(list, resolved.prefs.evaluator)
      const nextEvalFallbackIndex = indexOfRoute(list, resolved.prefs.evaluatorFallback)
      const nextExecFallbackIndex = indexOfRoute(list, resolved.prefs.executorFallback)
      const nextVisualIndex = indexOfRoute(list, resolved.prefs.visual)
      setEvalIndex(nextEvalIndex)
      setEvalEffort(resolved.prefs.evaluatorEffort ?? recommendations?.evaluatorEffort ?? '')
      setEvalFallbackIndex(nextEvalFallbackIndex)
      setEvalFallbackEffort(resolveEffortForModel(list, nextEvalFallbackIndex, resolved.prefs.evaluatorFallbackEffort ?? '', ''))
      setExecFallbackIndex(nextExecFallbackIndex)
      setExecFallbackEffort(resolveEffortForModel(list, nextExecFallbackIndex, resolved.prefs.executorFallbackEffort ?? '', ''))
      setVisualIndex(nextVisualIndex)
      setVisualEffort(resolveEffortForModel(list, nextVisualIndex, resolved.prefs.visualEffort ?? '', ''))
      if (resolved.stale.length > 0) {
        setPrefsNotice(t('handoff.stalePref', { models: resolved.stale.join('、') }))
      }
    })()
  }, [recommendations?.evaluatorEffort, recommendations?.executorEffort, sessionId, t])

  // 本会话是否已经有「已完成并合并」的督导运行：有则把这张卡收成一行，
  // 免得和下方的督导运行状态卡同屏重复。读失败 = 当作没有（功能不被藏起来）。
  const supervisorGeneration = useRef(0)
  useEffect(() => {
    supervisorGeneration.current += 1
    const mine = supervisorGeneration.current
    if (typeof sessionId !== 'string' || sessionId === '') return
    void (async () => {
      const answer = await readSupervisor(sessionId)
      if (supervisorGeneration.current !== mine || !answer.ok) return
      setPriorRun(answer.value)
      if (handoffCollapsesForRun(answer.value)) setCollapsed(true)
    })()
  }, [sessionId])

  // 卡片展示时自动做一次纯静态预检（不传评估模型，零 token、纯本地只读），
  // 让探针/scope/工作区问题在点击「预检并创建」前就能被看到并处理。
  const autoPreflightGeneration = useRef(0)
  // 排期中也跑静态预检没有意义：R6 已经说明这一状态下不会建任何东西。
  const isTerminalOrBusy = phase === 'launched' || phase === DISMISSED_PHASE || phase === 'launching'
    || phase === 'scheduled' || phase === 'cancelled'
  useEffect(() => {
    autoPreflightGeneration.current += 1
    const mine = autoPreflightGeneration.current
    if (isTerminalOrBusy || data.checks.length > 0 || typeof sessionId !== 'string' || sessionId === '') return
    void (async () => {
      const answer = await preflightGuard(sessionId, {
        tasks: handoffPreflightTasksOf(details.tasks),
        probes: handoffPreflightProbesOf(details.probes),
        worktree: recommendations?.wantWorktree === true,
        acceptance: details.acceptance,
        guardTier: 'supervised',
        // 告诉宿主"我在哪一张卡上"：它据此找到本会话里排在我之前的那一张同类卡
        // （`docs/26` §二十一）。这个字段只影响那条只读对比，不参与任何判定。
        cardId: proposal.cardId,
        // 体检第 7 项（成本量级）的输入就是卡上的这个字段：不传它，一张写好了
        // `costEstimate` 的卡会在这里被自己的预检判红（"卡里没有预估花费"）。
        // 人工值优先：在卡上改完成本，输入停顿后这次预检按新值重算（防抖只作用于
        // 成本输入；探针/worktree/权限勾选仍在依赖变化时立即重算）。
        ...(settledCostEstimate === '' ? {} : { costEstimate: settledCostEstimate }),
        // 这个勾选是真正的预检输入：不勾时台账就在工作区之外，那一行必须在
        // 启动**之前**把这件事说清楚。
        ...(dangerFullAccess ? { permissionPreset: DANGER_FULL_ACCESS } : {}),
      })
      if (autoPreflightGeneration.current !== mine || !answer.ok) return
      // 体检 8 项（`docs/30`）：只把红/黄并进同一份清单 —— 它们与预检行同形
      // （id/level/title/detail/fix），所以卡片不必长第二套渲染；红灯随后由
      // `autoHasRed` 生效，禁用「发车」与「定时」。灰 = 未启用/未配置，不展示。
      const exam = answer.value.exam
      const examIssues = exam === undefined
        ? []
        : exam.items
          .filter(item => item.level === 'red' || item.level === 'yellow')
          .map(item => ({
            id: item.id,
            level: item.level,
            title: item.title,
            detail: item.detail,
            ...(item.fix === undefined ? {} : { fix: item.fix }),
          }))
      setAutoExamRed(exam !== undefined && exam.items.some(item => item.level === 'red'))
      setAutoChecks([...answer.value.checks, ...examIssues])
      // 每次预检都按当前卡重算，不跨卡缓存（K8）：`undefined` 也要写回去，否则一张
      // 曾经有过对比的卡会一直挂着上一张的结论。
      setPreviousPlan(answer.value.previousPlan)
    })()
  }, [
    dangerFullAccess, data.checks.length, details.acceptance, settledCostEstimate, details.probes,
    details.tasks, isTerminalOrBusy, proposal.cardId, recommendations?.wantWorktree, sessionId,
  ])

  const effortOptions = useCallback((index: number): readonly { id: string; name: string }[] => {
    return index < 0 ? [] : models.at(index)?.efforts ?? []
  }, [models])

  const payloadOf = useCallback((): Record<string, unknown> => {
    const executor = routeOf(models, execIndex, execEffort)
    const evaluator = routeOf(models, evalIndex, evalEffort)
    const executorFallback = routeOf(models, execFallbackIndex, execFallbackEffort)
    const evaluatorFallback = routeOf(models, evalFallbackIndex, evalFallbackEffort)
    const visual = routeOf(models, visualIndex, visualEffort)
    return {
      // 三个显式开关：宿主会拒收缺少其中任何一个的载荷。`strict` 不再发送 ——
      // 严格模式由宿主按卡片形状判定，载荷里那个旧字段即使到了也会被忽略。
      useWorktree: worktree,
      visualEnabled,
      dangerFullAccess,
      ...(executor === undefined ? {} : { executor }),
      ...(evaluator === undefined ? {} : { evaluator }),
      ...(executorFallback === undefined ? {} : { executorFallback }),
      ...(evaluatorFallback === undefined ? {} : { evaluatorFallback }),
      ...(visualEnabled && visual !== undefined ? { visual } : {}),
      ...(probesEdited ? { probes: editedProbes.map(probe => ({ taskId: probe.taskId, command: probe.command })) } : {}),
      // 空串 = 人把人工值清掉了，**不写空键**：宿主据此回落到卡里的值（老卡指纹不变）。
      ...(costEstimate.trim() === '' ? {} : { costEstimate: costEstimate.trim() }),
    }
  }, [
    costEstimate, editedProbes, evalEffort, evalFallbackEffort, evalFallbackIndex, evalIndex, execEffort, execFallbackEffort,
    dangerFullAccess, execFallbackIndex, execIndex, models, probesEdited, visualEffort, visualEnabled,
    visualIndex, worktree,
  ])

  /**
   * 记住人**显式**选中的执行模型（`docs/26` §二十 E7）。
   *
   * 只有控件被人动过才调用这里：自动跟随不写偏好，否则"跟随"就变成了"钉死当时那个模型"。
   * 写的时候连同 effort 一起写，读的时候也一起读回来（`resolvePrefsAgainstCatalog` 校验）。
   */
  const rememberExecutor = useCallback((index: number, effort: string): void => {
    const storage = browserStorageOf()
    const previous = readModelPrefs(storage) ?? {}
    const model = index < 0 ? undefined : models.at(index)
    if (model === undefined) return
    writeModelPrefs(storage, {
      ...previous,
      executor: { provider: model.provider, model: model.model },
      ...(effort === '' ? {} : { executorEffort: effort }),
    })
  }, [models])

  /**
   * 回到「跟随当前会话」（`docs/26` §二十 E8）。
   *
   * 两件事必须同时发生：存储里那一对偏好被清掉，界面上**立刻**回到会话模型。只做前一件
   * 会让人以为点了没反应；只做后一件会让下一次打开又回到那个被"取消"的模型上。
   */
  const followSessionModel = useCallback((): void => {
    const storage = browserStorageOf()
    const previous = readModelPrefs(storage)
    if (previous !== null) writeModelPrefs(storage, withoutExecutor(previous))
    const suggested = recommendations?.executorEffort
    const chosen = preselectExecutorOf({
      models,
      prefs: { prefs: {}, stale: [] },
      sessionModel,
      ...(suggested === undefined ? {} : { suggestedEffort: suggested }),
    })
    setExecIndex(chosen.index)
    setExecEffort(chosen.effort)
    setExecFollowing(true)
    setExecSessionUnavailable(chosen.sessionModelUnavailable)
    markDirty()
  }, [markDirty, models, recommendations?.executorEffort, sessionModel])

  /** Remember the human's model picks after the host accepted the click. */
  const remember = useCallback((): void => {
    const routeAt = (index: number): HandoffRoutePref | undefined => {
      const model = index < 0 ? undefined : models.at(index)
      return model === undefined ? undefined : { provider: model.provider, model: model.model }
    }
    const evaluator = routeAt(evalIndex)
    const evaluatorFallback = routeAt(evalFallbackIndex)
    const executorFallback = routeAt(execFallbackIndex)
    const visual = routeAt(visualIndex)
    // 执行模型那一对偏好由控件自己拥有：这里原样带过，绝不用"当前控件值"覆盖它 ——
    // 一个自动跟随的会话模型不是人的选择（`docs/26` §二十 E9）。
    const owned = readModelPrefs(browserStorageOf())
    const prefs: HandoffModelPrefs = {
      ...(owned?.executor === undefined ? {} : { executor: owned.executor }),
      ...(owned?.executorEffort === undefined ? {} : { executorEffort: owned.executorEffort }),
      ...(evaluator === undefined ? {} : { evaluator }),
      ...(evaluator === undefined || evalEffort === '' ? {} : { evaluatorEffort: evalEffort }),
      ...(evaluatorFallback === undefined ? {} : { evaluatorFallback }),
      ...(evaluatorFallback === undefined || evalFallbackEffort === '' ? {} : { evaluatorFallbackEffort: evalFallbackEffort }),
      ...(executorFallback === undefined ? {} : { executorFallback }),
      ...(executorFallback === undefined || execFallbackEffort === '' ? {} : { executorFallbackEffort: execFallbackEffort }),
      ...(visual === undefined ? {} : { visual }),
      ...(visual === undefined || visualEffort === '' ? {} : { visualEffort }),
    }
    writeModelPrefs(browserStorageOf(), prefs)
  }, [
    evalEffort, evalFallbackEffort, evalFallbackIndex, evalIndex,
    execFallbackEffort, execFallbackIndex, models, visualEffort, visualIndex,
  ])

  /** 预检结果清单的 DOM 句柄：拿到新结果后把它滚进可视区。 */
  const checksRef = useRef<HTMLUListElement | null>(null)
  /**
   * 「这次结果是人为点出来的」标记。
   *
   * 卡片挂载时还会静默跑一次静态预检（autoChecks）；那次不该抢滚动条，
   * 只有人点了「仅预检 / 预检并创建」才值得把结果送到眼前。
   */
  const askedByHuman = useRef(false)

  const launched = phase === 'launched'
  const dismissed = phase === DISMISSED_PHASE
  const launching = phase === 'launching'
  /** 已经排上、还没到点：卡片只剩「取消排期」（`docs/29` R6）。 */
  const scheduling = phase === 'scheduled'
  /** 排期已经结束、但现在还能补发一次（`docs/29` R10 / R11）。 */
  const resumable = phase === 'missed' || phase === 'launch-failed'
  /** 取消之后是只读终态：不再提供任何动作（`docs/29` R7）。 */
  const cancelledPhase = phase === 'cancelled'
  // 控件整体隐藏的状态：已发车、已忽略、已取消，以及**已经排上** —— 排期中不许有第二个
  // 创建入口（R6）。`scheduling` 不进 run() 的那层判断：「取消排期」必须仍然可用。
  const closed = launched || dismissed || cancelledPhase || scheduling
  /** 连动词都不再接受的状态；`scheduled` 不在此列 —— 它唯一还允许的动词就是取消。 */
  const verbsClosed = launched || dismissed || cancelledPhase

  /** 本地墙钟 → 瞬时；缺字段或越界时是 null（不猜一个替代时刻）。 */
  const scheduleInstant = useMemo(
    () => scheduleInstantOf({ date: scheduleDate, time: scheduleTime }),
    [scheduleDate, scheduleTime],
  )
  /** 同一时刻的人类可读写法：`2026-12-13 00:30（UTC+08:00）`。 */
  const scheduleLabel = scheduleInstant === null ? null : scheduleLabelOfDate(scheduleInstant)
  /**
   * 空 = 可以发车；否则就是卡片上要写的那句原因。
   *
   * 整句判定来自共享函数（缺字段 / 已过去 / 超 30 天），卡片只把它显示出来并禁用按钮 ——
   * 这里绝不再写一遍阈值（`docs/29` R4 的单一真相源）。
   */
  const scheduleProblem = scheduleMode !== 'once'
    ? null
    : (scheduleInstant === null || scheduleLabel === null
      ? t('handoff.schedule.needTime')
      : cardScheduleProblemOf({ mode: 'once', scheduledAt: scheduleInstant.toISOString(), label: scheduleLabel }))
  const scheduleBlocked = scheduleMode === 'once' && scheduleProblem !== null

  /**
   * 发一个动词。`payload` 原样送出：`undefined` 表示这个动词不带载荷（`dismiss` /
   * `cancel-schedule`），带了载荷才写回模型偏好（只有 launch / preflight 值得记）。
   */
  const run = useCallback(async (verb: string, payload?: Record<string, unknown>): Promise<void> => {
    if (busy !== null || launching || verbsClosed) return
    setBusy(verb)
    setError(null)
    setChecksStale(false)
    try {
      const result = await act(verb, payload)
      if (result === undefined) {
        setError(t('handoff.transport'))
        return
      }
      const answer = result as { status?: unknown; reason?: unknown; decision?: { data?: Record<string, unknown> } }
      // 手动"仅预检/预检并创建"也带回同一份投影：两条路径说的是同一件事（K8）。
      if (answer.decision?.data !== undefined) {
        setPreviousPlan(comparablePlanOfWire(answer.decision.data.previousPlan))
      }
      if (answer.status === 'refused' || answer.status === 'unconfirmed') {
        setError(typeof answer.reason === 'string' && answer.reason !== ''
          ? answer.reason
          : t('handoff.unavailable'))
        return
      }
      if (payload !== undefined) remember()
    } catch (caught) {
      setError(caught instanceof Error && caught.message !== '' ? caught.message : t('handoff.unavailable'))
    } finally {
      setBusy(null)
    }
  }, [act, busy, launching, remember, t, verbsClosed])

  /**
   * `launch` 的载荷：两种模式各自原样带上自己的字段（`docs/29` §三）。
   *
   * · 立即执行：多带一个 `mode`，**不带**任何定时字段（多带就是调用方搞错了）；
   * · 定时执行：把浏览器算好的 UTC 瞬时与 label 一起送出 —— 宿主不再做第二次时区换算。
   */
  const launchPayloadOf = useCallback((): Record<string, unknown> => {
    const base = payloadOf()
    if (scheduleMode !== 'once' || scheduleInstant === null || scheduleLabel === null) {
      return { ...base, mode: 'immediate' }
    }
    return { ...base, mode: 'once', scheduledAt: scheduleInstant.toISOString(), label: scheduleLabel }
  }, [payloadOf, scheduleInstant, scheduleLabel, scheduleMode])

  const launch = useCallback(() => {
    // 定时输入不合法时主按钮是禁用的；这里再挡一次，免得程序化点击绕过禁用态。
    if (scheduleBlocked) return
    askedByHuman.current = true
    void run('launch', launchPayloadOf())
  }, [launchPayloadOf, run, scheduleBlocked])

  /** 已错过 / 启动失败后的「立即执行」：一次全新的立即发车，不带任何定时字段（R10 / R11）。 */
  const launchNow = useCallback(() => {
    askedByHuman.current = true
    void run('launch', { ...payloadOf(), mode: 'immediate' })
  }, [payloadOf, run])

  const preflight = useCallback(() => {
    askedByHuman.current = true
    void run('preflight', payloadOf())
  }, [payloadOf, run])
  const dismiss = useCallback(() => { void run('dismiss') }, [run])
  /** 取消排期：动词拼写来自共享常量，界面与 Host 不会各写一份（`docs/29` R7）。 */
  const cancelSchedule = useCallback(() => { void run(CARD_SCHEDULE_CANCEL_VERB) }, [run])

  const createdSessionId = data.sessionId
  const openSession = useCallback(() => {
    if (ctx === undefined || createdSessionId === undefined) return
    openSessionVia(ctx, createdSessionId)
  }, [createdSessionId, ctx])

  const phaseLabel = useMemo(() => {
    if (phase === undefined) return null
    const key = phaseKeyOf(phase)
    return key === null ? phase : t(key)
  }, [phase, t])

  const checkList = data.checks
  const redBlocked = checkList.some(check => check.level === 'red')
  /**
   * 决策记录里的体检项（红/黄）追加进清单：`checks` 非空时自动预检被跳过，那份
   * 记录是**唯一**的红灯来源。按 id 去重 —— 同一项绝不画两遍。
   */
  const recordExamIssues = useMemo(() => {
    if (checkList.length === 0) return [] as readonly HandoffCheckSummary[]
    const seen = new Set(checkList.map(check => check.id))
    return data.examIssues.filter(check => !seen.has(check.id))
  }, [checkList, data.examIssues])
  const autoIssues = useMemo(
    () => (checkList.length === 0 ? autoChecks.filter(check => check.level === 'red' || check.level === 'yellow') : []),
    [autoChecks, checkList.length],
  )
  const autoHasRed = autoIssues.some(check => check.level === 'red')
  /** 两处来源合并的「体检红灯」：自动预检那份 + 决策记录里那份。 */
  const examRed = autoExamRed || data.recordExamRed
  const autoPassed = checkList.length === 0 && autoChecks.length > 0 && autoIssues.length === 0 && !data.recordExamRed
  const shownChecks = checkList.length > 0 ? [...checkList, ...recordExamIssues] : autoIssues
  const decisionError = (phase === 'failed' || (phase === 'preflight-failed' && checkList.length === 0))
    ? (data.error ?? null)
    : null
  const displayError = error ?? decisionError
  const controlsLocked = busy !== null || launching
  const execSuggested = recommendations?.executorEffort ?? ''
  const evalSuggested = recommendations?.evaluatorEffort ?? ''
  const execHint = execIndex < 0 && execSuggested !== ''
    ? `${t('handoff.execModelHint')} ${t('handoff.effortSuggested', { effort: execSuggested })}`
    : t('handoff.execModelHint')
  const evalHint = evalIndex < 0 && evalSuggested !== ''
    ? `${t('handoff.evalModelHint')} ${t('handoff.effortSuggested', { effort: evalSuggested })}`
    : t('handoff.evalModelHint')

  /**
   * 新结果到达后把清单滚进可视区。
   *
   * 为什么需要：展开「展开细看」后，验收标准 / 任务表 / 探针 / 高级模型会把卡片拉得很长，
   * 而操作按钮在最底部；清单若还留在顶部，人点完「仅预检」只会看到“按钮变了一下”，
   * 那些红灯黄灯（比如「会话权限」）就永远在屏幕外。`block: 'nearest'` 让已经在视野里
   * 的清单保持不动，不会造成跳动。
   */
  useEffect(() => {
    if (!askedByHuman.current) return
    if (busy !== null) return
    const node = checksRef.current
    if (node === null) return
    if (typeof node.scrollIntoView !== 'function') return
    node.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    askedByHuman.current = false
  }, [busy, checkList.length, autoChecks.length, phase])

  /**
   * 与「本会话上一张同类卡」的三态比对（`docs/26` §二十一）。
   *
   * 纯函数、每次渲染都从当前 `details` 重算：`fresh` 不显示任何东西，`same` 一行，
   * `diff` 逐项列类别。**它绝不影响发车** —— 差异是信息，不是红灯。
   *
   * 位置在"收成一行"那次提前返回**之前**：hooks 的数量不能随渲染分支变化。
   */
  const comparison = useMemo(
    () => handoffComparisonOf(previousPlan, comparablePlanOf(details)),
    [details, previousPlan],
  )

  // 本会话已有「已完成并合并」的督导运行：收成一行，只留标题、一行事实与「展开」。
  const collapsedLine = handoffCollapsedLineOf(priorRun)
  if (collapsed && !closed) {
    return h('div', {
      className: 'redline-handoff redline-handoff-collapsed',
      'data-redline-handoff-collapsed': '1',
    },
    h('div', { className: 'redline-handoff-collapsed-head' },
      h('div', { className: 'redline-handoff-frame-summary' }, summary as ReactNode),
      h('button', {
        type: 'button',
        className: 'redline-handoff-secondary',
        onClick: () => { setCollapsed(false) },
      }, t('handoff.expandCard'))),
    collapsedLine === null
      ? null
      : h('p', { className: 'redline-handoff-collapsed-note' },
        t('handoff.collapsedMerged', { detail: collapsedLine })))
  }

  /**
   * 预检/点击结果的整块反馈：错误、过期提示、通过提示、逐条检查、红线说明。
   *
   * 只用已有 class，不新增样式钩子（CSS 闭包门禁要求每个 redline- 类都在样式里），
   * 顺序保持「错误 → 过期 → 通过 → 检查清单 → 拦截说明」。
   */
  const preflightResult = [
    displayError === null ? null : h('p', { className: 'redline-handoff-error', role: 'alert' }, displayError),

    checksStale && shownChecks.length > 0 && !closed
      ? h('p', { className: 'redline-handoff-note', role: 'note' }, t('handoff.checksStale'))
      : null,

    autoPassed && !closed
      ? h('p', { className: 'redline-handoff-note', role: 'note' }, t('handoff.autoPreflightOk'))
      : null,

    shownChecks.length === 0 ? null : h('ul', {
      className: 'redline-handoff-checks',
      ref: checksRef,
      'data-redline-handoff-checks': shownChecks.length,
    },
    shownChecks.map(check => h('li', {
      key: check.id,
      className: 'redline-handoff-check',
      'data-redline-handoff-level': check.level,
    },
    h('span', { className: 'redline-handoff-check-dot', 'data-redline-handoff-level': check.level, 'aria-hidden': 'true' }),
    h('span', { className: 'redline-handoff-check-body' },
      h('span', { className: 'redline-handoff-check-title' }, check.title),
      h('span', { className: 'redline-handoff-check-detail' }, check.detail),
      check.fix === undefined ? null : h('span', { className: 'redline-handoff-check-fix' }, check.fix))))),

    phase === 'preflight-failed' && redBlocked && !closed
      ? h('p', { className: 'redline-handoff-note', role: 'note' }, t('handoff.blockedHint'))
      : ((autoIssues.length > 0 || data.recordExamRed) && !closed
        ? h('p', { className: 'redline-handoff-note', role: 'note' },
          // 三种说法对应三种改法：体检红灯改卡、预检红灯改探针/工作区、黄灯只提醒。
          t(examRed
            ? 'handoff.examRedBlocked'
            : autoHasRed ? 'handoff.autoPreflightBlocked' : 'handoff.autoPreflightWarn'))
        : null),
  ]

  // 严格模式判定（只读展示）：与宿主同一个函数、同一份输入，界面说的就是发车时会做的。
  const strictMode = strictModeDecisionOf({ tasks: details.tasks, useWorktree: worktree })

  /**
   * 排期与三种终态的展示（`docs/29` R6 / R7 / R10 / R11）。
   *
   * 每一块只说一件事：现在是什么状态、唯一还能做的是什么。排期中**根本不渲染**创建
   * 入口 —— 不是把它藏起来，是这个状态本就没有第二个入口（Host 侧还会再拒一次）。
   */
  const scheduleData = scheduleOfData(decision?.data)
  /**
   * 这次 launched 是不是**排期来的**（`docs/29` R14 只覆盖「定时到点创建」的那张卡）。
   *
   * 判据只用卡片上本来就有的排期证据（`scheduleId` 或 Host 写的 `notice`），不新增协议
   * 字段。从没排期、走「立即执行」直接创建的卡保持今天的观感：已创建 + 打开会话。
   */
  const launchedFromSchedule = launched && (scheduleData.scheduleId !== undefined || scheduleData.notice !== undefined)
  const schedulePanel = !scheduling ? null : h('div', {
    className: 'redline-handoff-schedule-panel',
    'data-redline-handoff-scheduled': '1',
  },
  // 这一行是这张卡唯一的状态突变（`docs/29` R3）：给它自己的类与钩子，样式在 CSS 里
  // 一处定义，折叠状态下也能一眼看出「已经排上了」。
  h('p', { className: 'redline-handoff-launched-line redline-handoff-schedule-status', role: 'status', 'data-redline-handoff-schedule-status': '1' },
    // 顺序就是优先级：Host 的 R3 句子在前，本地回退只在前者缺失时出现。
    scheduleData.notice ?? t('handoff.schedule.scheduledLine', { label: scheduleData.label ?? '—' })),
  h('p', { className: 'redline-handoff-note' }, t('handoff.schedule.scheduledHint')),
  h('button', {
    type: 'button',
    className: 'redline-handoff-secondary',
    disabled: busy !== null,
    'data-redline-handoff-cancel-schedule': '1',
    onClick: cancelSchedule,
  }, busy === CARD_SCHEDULE_CANCEL_VERB ? t('handoff.schedule.cancelling') : t('handoff.schedule.cancel')))

  const cancelledPanel = !cancelledPhase ? null : h('p', {
    className: 'redline-handoff-note',
    role: 'note',
    'data-redline-handoff-cancelled': '1',
  }, t('handoff.schedule.cancelledNote'))

  const resumablePanel = !resumable ? null : h('p', {
    className: scheduleData.reason === undefined ? 'redline-handoff-note' : 'redline-handoff-error',
    role: scheduleData.reason === undefined ? 'note' : 'alert',
    'data-redline-handoff-schedule-reason': phase,
  }, scheduleData.reason ?? t(phase === 'missed' ? 'handoff.schedule.missedReason' : 'handoff.schedule.failedReason'))

  /** 日期输入的上下限与只读时区行：都跟着「选中的时刻」走，不另设一份状态。 */
  const scheduleBounds = scheduleBoundsOf()
  const scheduleZoneName = scheduleTimeZoneName()
  const scheduleZoneOffset = utcOffsetTextOf(scheduleInstant ?? new Date())
  const scheduleFields = scheduleMode !== 'once' ? null : h('div', {
    className: 'redline-handoff-schedule',
    'data-redline-handoff-schedule-fields': '1',
  },
  h('div', { className: 'redline-handoff-schedule-row' },
    h('label', { className: 'redline-handoff-schedule-label', htmlFor: `${domPrefix}-redline-handoff-schedule-date` },
      t('handoff.schedule.date')),
    h('input', {
      id: `${domPrefix}-redline-handoff-schedule-date`,
      className: 'redline-handoff-schedule-input',
      type: 'date',
      value: scheduleDate,
      // 浏览器先把明显越界的日期灰掉；真正判定仍在共享函数里（`docs/29` R4）。
      min: scheduleBounds.min,
      max: scheduleBounds.max,
      disabled: controlsLocked,
      'data-redline-handoff-schedule-date': '1',
      onChange: (event: { target: { value: string } }) => { setScheduleDate(event.target.value) },
    }),
    h('label', { className: 'redline-handoff-schedule-label', htmlFor: `${domPrefix}-redline-handoff-schedule-time` },
      t('handoff.schedule.time')),
    h('input', {
      id: `${domPrefix}-redline-handoff-schedule-time`,
      className: 'redline-handoff-schedule-input',
      type: 'time',
      value: scheduleTime,
      disabled: controlsLocked,
      'data-redline-handoff-schedule-time': '1',
      onChange: (event: { target: { value: string } }) => { setScheduleTime(event.target.value) },
    })),
  h('p', { className: 'redline-handoff-schedule-zone', 'data-redline-handoff-schedule-zone': '1' },
    t('handoff.schedule.timeZone', {
      zone: scheduleZoneName === '' ? t('handoff.schedule.zoneUnknown') : scheduleZoneName,
      offset: scheduleZoneOffset,
    })),
  scheduleProblem === null ? null : h('p', {
    className: 'redline-handoff-error',
    role: 'alert',
    'data-redline-handoff-schedule-problem': '1',
  }, scheduleProblem))

  /** 「立即执行 / 仅一次定时执行」二选一：紧贴主按钮上方（`docs/29` R1 / R2）。 */
  const modeChooser = h('div', {
    className: 'redline-handoff-switches redline-handoff-schedule',
    role: 'radiogroup',
    'aria-label': t('handoff.schedule.modeAria'),
    'data-redline-handoff-schedule-mode': scheduleMode,
  },
  modeRow({
    domPrefix,
    id: 'immediate',
    checked: scheduleMode === 'immediate',
    disabled: controlsLocked,
    label: t('handoff.schedule.modeImmediate'),
    hint: t('handoff.schedule.modeImmediateHint'),
    onChange: () => { setScheduleMode('immediate') },
  }),
  modeRow({
    domPrefix,
    id: 'once',
    checked: scheduleMode === 'once',
    disabled: controlsLocked,
    label: t('handoff.schedule.modeOnce'),
    hint: t('handoff.schedule.modeOnceHint'),
    onChange: () => { setScheduleMode('once') },
  }),
  scheduleFields)

  const actionsNode = h('div', { className: 'redline-handoff-actions' },
    h('button', {
      type: 'button',
      className: 'redline-handoff-primary',
      // 定时输入不合法时禁用；「已错过 / 启动失败」的「立即执行」不看定时输入。
      // 体检/预检有红灯同样禁用：这一个按钮同时是「发车」与「定时执行」的入口，
      // 红灯卡两件事都不该发生（宿主还会在 guard.prepare / 定时创建处再拒一次）。
      disabled: controlsLocked || autoHasRed || data.recordExamRed || (!resumable && scheduleBlocked),
      onClick: resumable ? launchNow : launch,
    }, busy === 'launch' || launching
      ? t(resumable ? 'handoff.schedule.launchingNow' : 'handoff.launching')
      : t(resumable ? 'handoff.schedule.launchNow' : 'handoff.launch')),
    h('button', {
      type: 'button',
      className: 'redline-handoff-secondary',
      disabled: busy !== null,
      onClick: () => { setExpanded(current => !current) },
    }, expanded ? t('handoff.collapse') : t('handoff.expand')),
    // 排期已经结束、现在补一次「立即执行」的卡不再提供「暂不创建」：这条路径要么发车，
    // 要么留在原地 —— 把人引去忽略，会让他以为这次排期还在（R10 / R11）。
    resumable ? null : h('button', {
      type: 'button',
      className: 'redline-handoff-ghost',
      disabled: controlsLocked,
      onClick: dismiss,
    }, t('handoff.dismiss')),
    expanded && !resumable
      ? h('button', {
        type: 'button',
        className: 'redline-handoff-ghost',
        disabled: controlsLocked,
        onClick: preflight,
      }, busy === 'preflight' ? t('handoff.checking') : t('handoff.preflightOnly'))
      : null)

  return h('div', { className: 'redline-handoff', 'data-redline-handoff-phase': phase ?? 'new' },
    h('div', { className: 'redline-handoff-head' },
      h('div', { className: 'redline-handoff-frame-summary' }, summary as never),
      phaseLabel === null ? null : h('span', { className: 'redline-handoff-phase', role: 'status' }, phaseLabel)),

    h('dl', { className: 'redline-handoff-facts' },
      h('div', { className: 'redline-handoff-fact' },
        h('dt', { className: 'redline-handoff-fact-label' }, t('handoff.goal')),
        h('dd', { className: 'redline-handoff-fact-value' }, details.goal)),
      h('div', { className: 'redline-handoff-fact' },
        h('dt', { className: 'redline-handoff-fact-label' }, t('handoff.tasks')),
        h('dd', { className: 'redline-handoff-fact-value' }, String(details.tasks.length))),
      h('div', { className: 'redline-handoff-fact' },
        h('dt', { className: 'redline-handoff-fact-label' }, t('handoff.probes')),
        h('dd', { className: 'redline-handoff-fact-value' }, String(editedProbes.length)))),

    closed ? null : h('div', { className: 'redline-handoff-models' },
      h(ModelPickerRow, {
        t,
        domPrefix,
        idPrefix: 'eval',
        label: t('handoff.evalModel'),
        hint: evalHint,
        models,
        index: evalIndex,
        disabled: controlsLocked,
        onIndex: (next) => {
          setEvalIndex(next)
          setEvalEffort(resolveEffortForModel(models, next, evalEffort, evalSuggested))
          markDirty()
        },
        effort: evalEffort,
        efforts: effortOptions(evalIndex),
        onEffort: (next) => { setEvalEffort(next); markDirty() },
      }),
      h(ModelPickerRow, {
        t,
        domPrefix,
        idPrefix: 'exec',
        label: t('handoff.execModel'),
        hint: execHint,
        models,
        index: execIndex,
        disabled: controlsLocked,
        // 选菜单顶部的「跟随当前会话」= 清偏好并立刻回到会话模型（E8）；选一个具体模型
        // = 显式意图，立刻记下来（E7）。
        followLabel: t('handoff.followCurrentSession'),
        onFollow: () => { followSessionModel() },
        onIndex: (next) => {
          const effort = resolveEffortForModel(models, next, execEffort, execSuggested)
          setExecIndex(next)
          setExecEffort(effort)
          setExecFollowing(false)
          setExecSessionUnavailable(false)
          rememberExecutor(next, effort)
          markDirty()
        },
        effort: execEffort,
        efforts: effortOptions(execIndex),
        onEffort: (next) => { setExecEffort(next); rememberExecutor(execIndex, next); markDirty() },
      }),
      // 跟随 / 不可用各是一句可见的事实：默认值不隐藏，失效也不静默。
      execSessionUnavailable
        ? h('p', {
          className: 'redline-handoff-note',
          role: 'note',
          'data-redline-exec-session-model': 'unavailable',
        }, t('handoff.execSessionModelUnavailable'))
        : (execFollowing && execIndex >= 0
          ? h('p', {
            className: 'redline-handoff-note',
            role: 'note',
            'data-redline-exec-session-model': 'following',
          }, t('handoff.execFollowSession'))
          : null),
      h(ModelPickerRow, {
        t,
        domPrefix,
        idPrefix: 'visual',
        label: t('handoff.visualModel'),
        hint: t('handoff.visualModelHint'),
        models,
        index: visualIndex,
        disabled: controlsLocked || !visualEnabled,
        onIndex: (next) => {
          setVisualIndex(next)
          setVisualEffort(resolveEffortForModel(models, next, visualEffort, ''))
          markDirty()
        },
        effort: visualEffort,
        efforts: effortOptions(visualIndex),
        onEffort: (next) => { setVisualEffort(next); markDirty() },
      }),
      catalogFailed ? h('p', { className: 'redline-handoff-note', role: 'note' }, t('handoff.catalogFailed')) : null,
      prefsNotice === null ? null : h('p', { className: 'redline-handoff-note', role: 'note' }, prefsNotice)),

    closed ? null : h('div', { className: 'redline-handoff-switches' },
      switchRow({
        domPrefix,
        id: 'danger-full-access',
        label: t('handoff.dangerFullAccess'),
        hint: t('handoff.dangerFullAccessHint'),
        checked: dangerFullAccess,
        disabled: controlsLocked,
        onChange: (next) => { setDangerFullAccess(next); markDirty() },
      }),
      // 严格模式不再是勾选框（`docs/26` §十七）：人判断不了什么时候该开，判定交给
      // 宿主按卡片形状做。这里只把**结论**只读显示出来 —— 模式仍然不静默启动，
      // 人看到的字与 `tasks.json` 里的 `enforcement` 出自同一个函数。
      h('p', {
        className: 'redline-handoff-note',
        role: 'note',
        id: `${domPrefix}-redline-handoff-strict-mode`,
        'data-redline-strict-mode': strictMode.enforce ? 'enforce' : 'warn-only',
      }, t(strictMode.enforce ? 'handoff.strictModeOn' : 'handoff.strictModeOff', {
        why: t(`handoff.strictModeWhy.${strictMode.reason}`),
      })),
      switchRow({
        domPrefix,
        id: 'worktree',
        label: t('handoff.worktree'),
        hint: t('handoff.worktreeHint'),
        checked: worktree,
        disabled: controlsLocked,
        onChange: (next) => { setWorktree(next); markDirty() },
      }),
      switchRow({
        domPrefix,
        id: 'visual',
        label: t('handoff.visual'),
        hint: t('handoff.visualHint'),
        checked: visualEnabled,
        disabled: controlsLocked,
        onChange: (next) => { setVisualEnabled(next); markDirty() },
      })),

    // 成本量级的人工入口（体检第 7 项）：模型写的值作默认，人可以在卡上补/改；
    // 输入框本身**立即**回显（受控 `costEstimate`），体检在停顿 400ms 后重算一次
    // （effect 依赖 `settledCostEstimate`）；发车载荷直接读 `costEstimate` 当前值，
    // 所以点下去的那一刻永远是最新输入，不是 timer 捕获的旧值。
    // 输入沿用既有排期输入样式（不新增无样式类）。
    closed ? null : h('div', { className: 'redline-handoff-schedule-row' },
      h('label', {
        className: 'redline-handoff-schedule-label',
        htmlFor: `${domPrefix}-redline-handoff-cost`,
      }, t('handoff.costEstimate')),
      h('input', {
        id: `${domPrefix}-redline-handoff-cost`,
        type: 'text',
        className: 'redline-handoff-schedule-input',
        value: costEstimate,
        maxLength: 200,
        disabled: controlsLocked,
        placeholder: t('handoff.costEstimatePlaceholder'),
        'aria-label': t('handoff.costEstimate'),
        'data-redline-handoff-cost': '1',
        onChange: (event: { target: { value: string } }) => {
          setCostEstimate(event.target.value)
          markDirty()
        },
      })),

    expanded ? h('div', { className: 'redline-handoff-detail' },
      h('div', { className: 'redline-handoff-section-title' }, t('handoff.acceptance')),
      h('div', { className: 'redline-handoff-frozen' },
        h(Folded, { text: details.acceptance, expandLabel: t('handoff.expandText'), collapseLabel: t('handoff.collapseText') })),
      h('div', { className: 'redline-handoff-section-title' }, t('handoff.discipline')),
      h('div', { className: 'redline-handoff-frozen' },
        h(Folded, { text: details.discipline, expandLabel: t('handoff.expandText'), collapseLabel: t('handoff.collapseText') })),
      h('div', { className: 'redline-handoff-section-title' }, t('handoff.taskTable')),
      h('div', { className: 'redline-handoff-tasks' },
        h('div', { className: 'redline-handoff-task-row redline-handoff-task-head' },
          h('span', { className: 'redline-handoff-cell redline-handoff-cell-id' }, t('handoff.colId')),
          h('span', { className: 'redline-handoff-cell' }, t('handoff.colTitle')),
          h('span', { className: 'redline-handoff-cell' }, t('handoff.colScope'))),
        details.tasks.map(task => h('div', { key: task.id, className: 'redline-handoff-task-row' },
          h('span', { className: 'redline-handoff-cell redline-handoff-cell-id' }, task.id),
          h('span', { className: 'redline-handoff-cell' },
            h('span', { className: 'redline-handoff-task-title' }, task.title),
            h('span', { className: 'redline-handoff-task-acceptance' }, task.acceptance.join(t('handoff.listSep')))),
          h('span', { className: 'redline-handoff-cell redline-handoff-cell-scope' }, task.scope.join(t('handoff.scopeSep')))))),
      h('div', { className: 'redline-handoff-probe-head' },
        h('div', { className: 'redline-handoff-section-title' }, t('handoff.probeTable')),
        probesEdited && !closed
          ? h('button', {
            type: 'button',
            className: 'redline-handoff-probe-reset',
            disabled: controlsLocked,
            onClick: () => { setEditedProbes(details.probes.map(probe => ({ ...probe }))); markDirty() },
          }, t('handoff.probeReset'))
          : null),
      editedProbes.length === 0
        ? h('p', { className: 'redline-handoff-note' }, t('handoff.noProbes'))
        : h('ul', { className: 'redline-handoff-probes' },
          editedProbes.map((probe, index) => h('li', { key: `${probe.taskId}-${index}`, className: 'redline-handoff-probe' },
            h('span', { className: 'redline-handoff-probe-task' }, probe.taskId),
            h('input', {
              type: 'text',
              className: 'redline-handoff-probe-input',
              value: probe.command,
              disabled: closed || controlsLocked,
              'aria-label': t('handoff.probeCommandAria', { taskId: probe.taskId }),
              onChange: (event: { target: { value: string } }) => {
                const nextCommand = event.target.value
                setEditedProbes(current => current.map((item, at) => (
                  at === index ? { ...item, command: nextCommand } : item
                )))
                markDirty()
              },
            })))),
      closed ? null : h('div', { className: 'redline-handoff-section-title' }, t('handoff.advanced')),
      closed ? null : h(ModelPickerRow, {
        t,
        domPrefix,
        idPrefix: 'eval-fallback',
        label: t('handoff.evalFallback'),
        hint: t('handoff.fallbackHint'),
        models,
        index: evalFallbackIndex,
        disabled: controlsLocked,
        onIndex: (next) => {
          setEvalFallbackIndex(next)
          setEvalFallbackEffort(resolveEffortForModel(models, next, evalFallbackEffort, ''))
          markDirty()
        },
        effort: evalFallbackEffort,
        efforts: effortOptions(evalFallbackIndex),
        onEffort: (next) => { setEvalFallbackEffort(next); markDirty() },
      }),
      closed ? null : h(ModelPickerRow, {
        t,
        domPrefix,
        idPrefix: 'exec-fallback',
        label: t('handoff.execFallback'),
        hint: t('handoff.fallbackHint'),
        models,
        index: execFallbackIndex,
        disabled: controlsLocked,
        onIndex: (next) => {
          setExecFallbackIndex(next)
          setExecFallbackEffort(resolveEffortForModel(models, next, execFallbackEffort, ''))
          markDirty()
        },
        effort: execFallbackEffort,
        efforts: effortOptions(execFallbackIndex),
        onEffort: (next) => { setExecFallbackEffort(next); markDirty() },
      }),
      recommendations?.notes === undefined
        ? null
        : h('p', { className: 'redline-handoff-note' }, t('handoff.cardNotes', { notes: recommendations.notes }))) : null,

    // 预检结果贴着操作按钮渲染：展开「展开细看」后，验收标准/任务表/高级模型会把
    // 顶部推得很远，若结果留在顶部，人点完「仅预检」根本看不到——这里让它出现在
    // 按钮正上方，并在拿到新结果时自动滚到可见位置（见 scrollChecksIntoView）。
    preflightResult,

    // 排期 / 终态先说话：这一刻卡片是什么、唯一还能做什么（R6 / R7 / R10 / R11）。
    schedulePanel,
    cancelledPanel,
    resumablePanel,

    // 与上一张卡的比对：只读信息，紧贴预检结果（两者都是"关于这张卡本身"的说明）。
    closed ? null : comparisonViewOf(comparison, t),

    launched
      ? h('div', { className: 'redline-handoff-launched' },
        launchedFromSchedule
          ? h('p', { className: 'redline-handoff-launched-line', role: 'status', 'data-redline-handoff-launched': '1' },
            t('handoff.schedule.launchedLine'))
          : null,
        h('p', { className: 'redline-handoff-launched-line' }, t('handoff.created')),
        data.runId === undefined ? null : h('p', { className: 'redline-handoff-launched-line' }, t('handoff.runId', { runId: data.runId })),
        data.branch === undefined ? null : h('p', { className: 'redline-handoff-launched-line' }, t('handoff.branch', { branch: data.branch })),
        createdSessionId === undefined || ctx === undefined
          ? null
          : h('button', {
            type: 'button',
            className: 'redline-handoff-primary',
            onClick: openSession,
          }, t('handoff.openSession')))
      : null,

    // 二选一紧贴主按钮上方（R1 / R2）；排期中（已进 closed）、已忽略与两种终态都不给（R6 / R7）。
    closed || resumable ? null : modeChooser,
    closed ? null : actionsNode,

    h('p', { className: 'redline-handoff-footnote' }, t('handoff.footnote')))
}

/**
 * 「与上一张卡」的三态渲染（`docs/26` §二十一 K1–K3）。
 *
 * `fresh` 返回 `null`：没有上一张卡就**什么都不显示** —— 一句"本会话还没有上一张卡"
 * 只是在提醒人这里本来什么都没有。
 */
function comparisonViewOf(
  comparison: ReturnType<typeof compareHandoffPlans>,
  t: Translate,
): ReactNode {
  if (comparison.kind === 'fresh') return null
  if (comparison.kind === 'same') {
    return h('p', {
      className: 'redline-handoff-note',
      role: 'note',
      'data-redline-card-comparison': 'same',
    }, t('handoff.sameAsPrevious'))
  }
  return h('div', { 'data-redline-card-comparison': 'diff' },
    h('p', { className: 'redline-handoff-note', role: 'note' }, t('handoff.diffFromPrevious')),
    h('ul', { className: 'redline-handoff-probes' },
      comparison.fields.map(field => h('li', { key: field, className: 'redline-handoff-probe' },
        h('span', { className: 'redline-handoff-probe-task', 'data-redline-card-diff': field },
          t(`handoff.diffField.${field}`))))))
}

interface ModelRowOptions {
  readonly t: Translate
  readonly domPrefix: string
  readonly idPrefix: string
  readonly label: string
  readonly hint: string
  readonly models: readonly CarrierModelOption[]
  readonly index: number
  readonly disabled: boolean
  readonly onIndex: (index: number) => void
  readonly effort: string
  readonly efforts: readonly { readonly id: string; readonly name: string }[]
  readonly onEffort: (effort: string) => void
  /** 「不固定」这一项在**这个**控件上的说法；缺省用通用的「跟随主会话」。 */
  readonly followLabel?: string
  /** 「不固定」被选中时做什么；缺省是把下标设成 `-1`。 */
  readonly onFollow?: () => void
}

interface ModelGroupBucket {
  readonly key: string
  readonly title: string
  readonly items: readonly { readonly model: CarrierModelOption; readonly index: number }[]
}

/** Group catalogue rows by provider (preserving host order), filtered by query. */
function groupModels(models: readonly CarrierModelOption[], query: string): ModelGroupBucket[] {
  const needle = query.trim().toLowerCase()
  const buckets = new Map<string, { title: string; items: { model: CarrierModelOption; index: number }[] }>()
  for (let index = 0; index < models.length; index += 1) {
    const model = models[index]
    if (needle !== '') {
      const hay = `${model.provider} ${model.providerName} ${model.model} ${model.modelName}`.toLowerCase()
      if (!hay.includes(needle)) continue
    }
    let bucket = buckets.get(model.provider)
    if (bucket === undefined) {
      bucket = { title: model.providerName === '' ? model.provider : model.providerName, items: [] }
      buckets.set(model.provider, bucket)
    }
    bucket.items.push({ model, index })
  }
  return [...buckets.entries()].map(([key, value]) => ({ key, title: value.title, items: value.items }))
}

/**
 * Conversation-style model + reasoning-effort picker row: trigger pill with
 * provider-grouped searchable menu, plus a paired effort pill when supported.
 */
function ModelPickerRow(options: ModelRowOptions): ReactNode {
  const { t, domPrefix, idPrefix, label, hint, models, index, disabled, onIndex, effort, efforts, onEffort } = options
  const { followLabel, onFollow } = options
  const [openMenu, setOpenMenu] = useState<'model' | 'effort' | null>(null)
  const [query, setQuery] = useState('')
  const rootRef = useRef<HTMLDivElement | null>(null)
  const modelTriggerRef = useRef<HTMLButtonElement | null>(null)
  const effortTriggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({ visibility: 'hidden' })

  useEffect(() => {
    if (disabled) setOpenMenu(null)
  }, [disabled])

  useLayoutEffect(() => {
    if (openMenu === null) return undefined
    const positionMenu = (): void => {
      const trigger = openMenu === 'model' ? modelTriggerRef.current : effortTriggerRef.current
      if (trigger === null) return
      const rect = trigger.getBoundingClientRect()
      const viewportWidth = window.innerWidth
      const viewportHeight = window.innerHeight
      const margin = 8
      const minW = openMenu === 'model' ? 232 : 144
      const maxW = openMenu === 'model'
        ? Math.min(320, Math.max(160, viewportWidth - margin * 2))
        : Math.min(200, Math.max(120, viewportWidth - margin * 2))
      const width = Math.min(Math.max(minW, rect.width), maxW)
      const left = Math.min(Math.max(margin, rect.right - width), Math.max(margin, viewportWidth - width - margin))
      const spaceBelow = viewportHeight - rect.bottom - 12
      const spaceAbove = rect.top - 12
      if (spaceBelow >= 220 || spaceBelow >= spaceAbove) {
        setMenuStyle({
          left,
          width,
          top: rect.bottom + 5,
          maxHeight: Math.min(280, Math.max(120, spaceBelow)),
        })
      } else {
        setMenuStyle({
          left,
          width,
          bottom: viewportHeight - rect.top + 5,
          maxHeight: Math.min(280, Math.max(120, spaceAbove)),
        })
      }
    }
    positionMenu()
    const onScroll = (event: Event): void => {
      const target = event.target as Node | null
      if (target !== null && menuRef.current !== null && menuRef.current.contains(target)) return
      positionMenu()
    }
    window.addEventListener('resize', positionMenu)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('resize', positionMenu)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [openMenu])

  useEffect(() => {
    if (openMenu === null) return undefined
    const onPointerDown = (event: Event) => {
      const target = event.target as Node | null
      if (target === null) return
      if (rootRef.current?.contains(target) === true || menuRef.current?.contains(target) === true) return
      setOpenMenu(null)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpenMenu(null)
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [openMenu])

  const selectId = `${domPrefix}-redline-handoff-${idPrefix}-model`
  const effortId = `${domPrefix}-redline-handoff-${idPrefix}-effort`
  const selectedModel = index < 0 ? undefined : models.at(index)
  const modelDisplay = selectedModel === undefined
    ? t('handoff.followSession')
    : (selectedModel.modelName === '' ? labelOf(selectedModel) : selectedModel.modelName)
  const selectedEffort = efforts.find(level => level.id === effort)
  const effortDisplay = selectedEffort === undefined ? t('handoff.effortDefault') : selectedEffort.name
  const groups = useMemo(() => groupModels(models, query), [models, query])
  const showSearch = models.length > 6
  const portalMenu = openMenu === null || typeof document === 'undefined'
    ? null
    : createPortal(
      openMenu === 'model'
        ? h('div', {
          ref: menuRef,
          className: 'redline-handoff-picker-menu',
          style: menuStyle,
          role: 'listbox',
          'aria-label': label,
          'data-redline-handoff-menu': idPrefix,
          'data-redline-handoff-menu-kind': 'model',
        },
        showSearch
          ? h('div', { className: 'redline-handoff-picker-search-wrap' },
            h('input', {
              type: 'search',
              className: 'redline-handoff-picker-search',
              value: query,
              placeholder: t('handoff.searchModels'),
              'aria-label': t('handoff.searchModels'),
              onChange: (event: { target: { value: string } }) => { setQuery(event.target.value) },
            }))
          : null,
        h('div', { className: 'redline-handoff-picker-list' },
          query.trim() === ''
            ? h('button', {
              type: 'button',
              role: 'option',
              'aria-selected': index === -1,
              'data-redline-handoff-option': '-1',
              className: index === -1
                ? 'redline-handoff-picker-item redline-handoff-picker-item-active'
                : 'redline-handoff-picker-item',
              onClick: () => {
                setOpenMenu(null)
                if (onFollow !== undefined) onFollow()
                else onIndex(-1)
              },
            },
            h('span', { className: 'redline-handoff-picker-item-text' }, followLabel ?? t('handoff.followSession')),
            index === -1 ? h('span', { className: 'redline-handoff-picker-check', 'aria-hidden': 'true' }, '✓') : null)
            : null,
          groups.length === 0 && query.trim() !== ''
            ? h('div', { className: 'redline-handoff-picker-empty' }, t('handoff.noModelsMatch'))
            : groups.map(group => h('div', { key: group.key },
              h('div', { className: 'redline-handoff-picker-group' }, group.title),
              group.items.map(entry => h('button', {
                key: `${entry.model.provider}/${entry.model.model}`,
                type: 'button',
                role: 'option',
                'aria-selected': index === entry.index,
                'data-redline-handoff-option': String(entry.index),
                className: index === entry.index
                  ? 'redline-handoff-picker-item redline-handoff-picker-item-active'
                  : 'redline-handoff-picker-item',
                onClick: () => { onIndex(entry.index); setOpenMenu(null) },
              },
              h('span', { className: 'redline-handoff-picker-item-text' },
                entry.model.modelName === '' ? entry.model.model : entry.model.modelName,
                h('span', { className: 'redline-handoff-picker-item-sub' }, labelOf(entry.model))),
              index === entry.index
                ? h('span', { className: 'redline-handoff-picker-check', 'aria-hidden': 'true' }, '✓')
                : null))))))
        : h('div', {
          ref: menuRef,
          className: 'redline-handoff-picker-menu redline-handoff-picker-menu-effort',
          style: menuStyle,
          role: 'listbox',
          'aria-label': `${label} · ${t('handoff.effort')}`,
          'data-redline-handoff-menu': idPrefix,
          'data-redline-handoff-menu-kind': 'effort',
        },
        h('div', { className: 'redline-handoff-picker-list' },
          h('button', {
            type: 'button',
            role: 'option',
            'aria-selected': effort === '',
            'data-redline-handoff-effort-option': '',
            className: effort === ''
              ? 'redline-handoff-picker-item redline-handoff-picker-item-active'
              : 'redline-handoff-picker-item',
            onClick: () => { onEffort(''); setOpenMenu(null) },
          },
          h('span', { className: 'redline-handoff-picker-item-text' }, t('handoff.effortDefault')),
          effort === '' ? h('span', { className: 'redline-handoff-picker-check', 'aria-hidden': 'true' }, '✓') : null),
          efforts.map(level => h('button', {
            key: level.id,
            type: 'button',
            role: 'option',
            'aria-selected': effort === level.id,
            'data-redline-handoff-effort-option': level.id,
            className: effort === level.id
              ? 'redline-handoff-picker-item redline-handoff-picker-item-active'
              : 'redline-handoff-picker-item',
            onClick: () => { onEffort(level.id); setOpenMenu(null) },
          },
          h('span', { className: 'redline-handoff-picker-item-text' }, level.name),
          effort === level.id
            ? h('span', { className: 'redline-handoff-picker-check', 'aria-hidden': 'true' }, '✓')
            : null)))),
      document.body)

  return h('div', { className: 'redline-handoff-model' },
    h('div', { className: 'redline-handoff-model-meta' },
      h('label', { className: 'redline-handoff-model-label', htmlFor: selectId }, label),
      h('span', { className: 'redline-handoff-model-hint' }, hint)),
    h('div', { className: 'redline-handoff-model-controls', ref: rootRef },
      h('div', { className: 'redline-handoff-picker' },
        h('button', {
          ref: modelTriggerRef,
          id: selectId,
          type: 'button',
          className: 'redline-handoff-picker-trigger',
          disabled,
          'data-redline-handoff-picker': idPrefix,
          'data-redline-handoff-value': String(index),
          'aria-haspopup': 'listbox',
          'aria-expanded': openMenu === 'model',
          title: selectedModel === undefined ? t('handoff.followSession') : labelOf(selectedModel),
          onClick: () => {
            setQuery('')
            setOpenMenu(current => (current === 'model' ? null : 'model'))
          },
        },
        h('span', { className: 'redline-handoff-picker-label' }, modelDisplay),
        h('span', {
          className: openMenu === 'model'
            ? 'redline-handoff-picker-chevron redline-handoff-picker-chevron-open'
            : 'redline-handoff-picker-chevron',
          'aria-hidden': 'true',
        }, '▾'))),
      efforts.length === 0
        ? null
        : h('div', { className: 'redline-handoff-picker' },
          h('button', {
            ref: effortTriggerRef,
            id: effortId,
            type: 'button',
            className: 'redline-handoff-picker-trigger redline-handoff-picker-trigger-effort',
            disabled,
            'data-redline-handoff-effort': idPrefix,
            'data-redline-handoff-value': effort,
            'aria-label': `${label} · ${t('handoff.effort')}`,
            'aria-haspopup': 'listbox',
            'aria-expanded': openMenu === 'effort',
            onClick: () => { setOpenMenu(current => (current === 'effort' ? null : 'effort')) },
          },
          h('span', { className: 'redline-handoff-picker-label' }, effortDisplay),
          h('span', {
            className: openMenu === 'effort'
              ? 'redline-handoff-picker-chevron redline-handoff-picker-chevron-open'
              : 'redline-handoff-picker-chevron',
            'aria-hidden': 'true',
          }, '▾')))),
    portalMenu)
}

interface ModeRowOptions {
  readonly domPrefix: string
  readonly id: string
  readonly checked: boolean
  readonly disabled: boolean
  readonly label: string
  readonly hint: string
  readonly onChange: () => void
}

/**
 * 「什么时候开跑」的一行 radio。
 *
 * DOM id / name 都带卡片前缀（`useId`）：同一会话里两张卡并排时，radio 不会互相串组。
 */
function modeRow(options: ModeRowOptions): ReactNode {
  const { domPrefix, id, checked, disabled, label, hint, onChange } = options
  const inputId = `${domPrefix}-redline-handoff-schedule-mode-${id}`
  return h('label', { className: 'redline-handoff-switch', htmlFor: inputId },
    h('input', {
      id: inputId,
      className: 'redline-handoff-checkbox',
      type: 'radio',
      name: `${domPrefix}-redline-handoff-schedule-mode`,
      value: id,
      checked,
      disabled,
      'data-redline-handoff-schedule-mode-option': id,
      onChange: () => { onChange() },
    }),
    h('span', { className: 'redline-handoff-switch-text' },
      h('span', { className: 'redline-handoff-switch-label' }, label),
      h('span', { className: 'redline-handoff-switch-hint' }, hint)))
}

interface SwitchRowOptions {
  readonly domPrefix: string
  readonly id: string
  readonly label: string
  readonly hint: string
  readonly checked: boolean
  readonly disabled: boolean
  readonly onChange: (checked: boolean) => void
}

/** One compact checkbox row; the input keeps the native toggle semantics. */
function switchRow(options: SwitchRowOptions): ReactNode {
  const { domPrefix, id, label, hint, checked, disabled, onChange } = options
  const inputId = `${domPrefix}-redline-handoff-switch-${id}`
  return h('label', { className: 'redline-handoff-switch', htmlFor: inputId },
    h('input', {
      id: inputId,
      className: 'redline-handoff-checkbox',
      type: 'checkbox',
      checked,
      disabled,
      onChange: (event: { target: { checked: boolean } }) => { onChange(event.target.checked) },
    }),
    h('span', { className: 'redline-handoff-switch-text' },
      h('span', { className: 'redline-handoff-switch-label' }, label),
      h('span', { className: 'redline-handoff-switch-hint' }, hint)))
}

/**
 * Bind the body to the client context.
 *
 * `openSessionVia` needs the context, and the frame does not pass one, so the
 * registration closes over it exactly like every other card in this plugin.
 */
export function makeHandoffActionCard(ctx: ClientCtx): ComponentType<HandoffCardFrameProps> {
  const Bound = (props: HandoffCardFrameProps): ReactNode => HandoffActionCardBody({ ...props, ctx } as HandoffCardFrameProps)
  return Bound
}

export { SUPERVISED_HANDOFF_ACTION }
