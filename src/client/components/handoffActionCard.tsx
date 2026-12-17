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
  handoffGuardPreflightFieldsOf,
  handoffComparisonOf,
  supervisedHandoffDetailsSchema,
  supervisedHandoffPayloadSchema,
  supervisedHandoffPlanOf,
  type HandoffCheckSummary,
  type HandoffComparablePlan,
  type SupervisedHandoffDetails,
} from '../../shared/redline-action-card'
import { HANDOFF_DANGER_FULL_ACCESS_DEFAULT } from '../../shared/redline-permission'
import { CARD_SCHEDULE_CANCEL_VERB, cardScheduleProblemOf } from '../../shared/redline-card-schedule'
import { examReportOf, type ExamReport } from '../../shared/redline-exam'
import { REDLINE_ERROR } from '../../shared/redline-errors'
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
  readSupervisor, type CarrierModelOption, type GuardPreflightInput, type HandoffSessionModel, type SupervisorStatusSummary,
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
   * 为什么要读它：`checks` 非空且未编辑控件时以决策记录为权威、不重跑自动预检；
   * `checks` 为空时挂载/编辑后按当前 plan 自动预检（无需编辑也可运行并覆盖空
   * `checks` 的旧错误）；`checks` 非空时仅 `editedSinceDecision && costSettled` 才
   * 重跑。仅当 `autoPreflightState === 'ok'`、`autoChecks.length > 0`、
   * `autoResultDecisionKey === decisionRecordKey`，且 `checkList` 为空或
   * `editedSinceDecision` 时，才由 `recordOverridden` 覆盖记录；空报告不覆盖。
   * `recordExamIssues` 仅在 `checkList` 非空且 `!recordOverridden` 时按 id 去重
   * 追加/展示。过去只读 `checks` 的卡片因此 **丢了**记录里那份红灯结论 —— 一张
   * 失败重试过的卡会把「发车/定时」重新放开。
   * `undefined` = 历史记录没带体检，行为与改动前一致。
   */
  readonly exam?: ExamReport
  /** 由记录里的体检派生的红/黄项（与 `checks` 同形，供同一份清单渲染）。 */
  readonly examIssues: readonly HandoffCheckSummary[]
  /** 记录里的体检有没有红灯（`exam` 缺失时恒 false）。 */
  readonly recordExamRed: boolean
  /**
   * 记录里的 `exam` 键存在但读不懂（畸形/残缺/非对象）。
   *
   * 与 `exam === undefined`（旧记录根本没有这个键）是两件事：旧记录兼容；存在却
   * 读不懂是 fail-closed —— 必须展示错误并禁用发车，绝不能被 `?? undefined` 静默吞掉。
   */
  readonly examUnreadable: boolean
}

/**
 * 卡片挂载时自动预检的可观察状态。
 *
 * `ok` 只表示「预检 RPC 成功且报告可读」，不代表没有红灯（红灯由 checks/exam 判定）；
 * `failed` 表示 RPC 失败或报告不可读，按 docs/30 fail-closed：禁用主按钮、显示错误并可重试。
 */
type AutoPreflightState = 'idle' | 'pending' | 'ok' | 'failed'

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
  // 体检报告读不懂不能静默当成「没有体检」：键缺席（旧记录）才是 undefined；键存在
  // 但 examReportOf 读不懂时标记 examUnreadable，由卡片展示错误并禁用发车。
  const rawExam = data?.exam
  const exam = rawExam === undefined ? undefined : examReportOf(rawExam) ?? undefined
  const examUnreadable = rawExam !== undefined && exam === undefined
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
    examUnreadable,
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

/** 卡片身份 key：cardId + sessionId；任一变化都让内层重新挂载（r6 P2-1 / P2-4 / P2-5）。 */
function cardIdentityKeyOf(cardId: string, sessionId: string): string {
  return `${cardId}\n${sessionId}`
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

/** 一次模型控件状态的重新派生结果（挂载/目录到达/重试时派生）。 */
interface ModelSelections {
  readonly execIndex: number
  readonly execEffort: string
  readonly execFollowing: boolean
  readonly execSessionUnavailable: boolean
  readonly evalIndex: number
  readonly evalEffort: string
  readonly execFallbackIndex: number
  readonly execFallbackEffort: string
  readonly evalFallbackIndex: number
  readonly evalFallbackEffort: string
  readonly visualIndex: number
  readonly visualEffort: string
  readonly stale: readonly string[]
}

/**
 * 从本地偏好 + 当前目录 + 发起会话模型重新派生全部模型控件状态。
 *
 * 为什么不能只靠挂载时的 state：目录到达/重试（以及重试成功后）都要按当前目录
 * 重新派生，人上一张卡选了却没点击的评估/回退/视觉模型不在 localStorage 里
 * （只有点击成功才 remember），详情变化或迟到的目录响应若沿用旧 state 就会被
 * 带进自动预检与发车载荷（review-action-card-r4 P2-1）。r6 起换卡由 cardIdentityKey
 * 重新挂载，不再复用同一实例；挂载后目录异步到达仍走这份派生，结果与「新挂载一个
 * 实例」逐字一致。执行模型由 rememberExecutor 立即持久化，按存储重新派生即保留
 * 人的显式选择。
 */
function modelSelectionsOf(
  models: readonly CarrierModelOption[],
  sessionModel: HandoffSessionModel | undefined,
  recommendations: SupervisedHandoffDetails['recommendations'],
): ModelSelections {
  const resolved = resolvePrefsAgainstCatalog(readModelPrefs(browserStorageOf()), models)
  // 执行模型只有四档优先级，判定全在 `preselectExecutorOf` 里（`docs/26` §二十 E1–E4）：
  // 这里只把结果放进状态并渲染，不再写第二份 if/else。
  const execPreselect = preselectExecutorOf({
    models,
    prefs: resolved,
    sessionModel,
    ...(recommendations?.executorEffort === undefined ? {} : { suggestedEffort: recommendations.executorEffort }),
  })
  const evalIndex = indexOfRoute(models, resolved.prefs.evaluator)
  const evalFallbackIndex = indexOfRoute(models, resolved.prefs.evaluatorFallback)
  const execFallbackIndex = indexOfRoute(models, resolved.prefs.executorFallback)
  const visualIndex = indexOfRoute(models, resolved.prefs.visual)
  return {
    execIndex: execPreselect.index,
    execEffort: execPreselect.effort,
    execFollowing: execPreselect.following,
    execSessionUnavailable: execPreselect.sessionModelUnavailable,
    evalIndex,
    evalEffort: resolved.prefs.evaluatorEffort ?? recommendations?.evaluatorEffort ?? '',
    evalFallbackIndex,
    evalFallbackEffort: resolveEffortForModel(models, evalFallbackIndex, resolved.prefs.evaluatorFallbackEffort ?? '', ''),
    execFallbackIndex,
    execFallbackEffort: resolveEffortForModel(models, execFallbackIndex, resolved.prefs.executorFallbackEffort ?? '', ''),
    visualIndex,
    visualEffort: resolveEffortForModel(models, visualIndex, resolved.prefs.visualEffort ?? '', ''),
    stale: resolved.stale,
  }
}

/** Parse-or-fallback wrapper: hooks may only run when `details` is valid. */
export function HandoffActionCardBody(props: HandoffCardFrameProps): ReactNode {
  const parsed = supervisedHandoffDetailsSchema.safeParse(props.proposal.details)
  // A card whose details fail the schema shows the frame's own fallback
  // (title + Not now) instead of a blank body or a crash.
  if (!parsed.success) return props.fallback as ReactNode
  // 换卡（cardId 或 sessionId 变化）用 key 让内层整个重新挂载：上一张卡的
  // priorRun / collapsed / 目录 / 自动预检 / 未提交控件全部自然回到首次挂载值，
  // 绝不残留。也比在渲染期清 ref 更符合 React 并发渲染的纯渲染要求——被丢弃的
  // 渲染不会漏改任何 ref 或抑制标记（review-action-card-r6 P2-1 / P2-4 / P2-5）。
  const cardIdentityKey = cardIdentityKeyOf(props.proposal.cardId, props.sessionId)
  return h(HandoffCardView, { ...props, key: cardIdentityKey, details: parsed.data })
}

/**
 * 自动预检请求 = 当前点击载荷经共享 plan 派生后的同一份输入。
 *
 * 点击路径：`payloadOf()` → 宿主 `supervisedHandoffPlanOf` → `preflightOf` 的
 * `guard.preflight` 请求。自动预检在客户端提前算同一份 plan，再按同一字段形状发出：
 * evaluator / evaluatorFallback 及其 effort、tasks（含 kind/carryIn）、probes、
 * worktree、visual、acceptance、goal、costEstimate、guardTier、权限、cardId 一个不少。
 * 绝不再手写第二份字段清单 —— 漏一个字段就会让自动预检与点击/宿主给出相反结论。
 */
export function autoPreflightInputOf(
  details: SupervisedHandoffDetails,
  payload: Record<string, unknown>,
  cardId: string,
): { readonly ok: true; readonly input: GuardPreflightInput } | { readonly ok: false; readonly reason: string } {
  const parsed = supervisedHandoffPayloadSchema.safeParse(payload)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return {
      ok: false,
      reason: `the current controls do not match the card contract: ${issue.path.join('.')} ${issue.message}`.trim(),
    }
  }
  const merged = supervisedHandoffPlanOf(details, parsed.data)
  if (!merged.ok) return { ok: false, reason: merged.reason }
  const plan = merged.plan
  // 与宿主 preflightOf 共用同一份 plan→guard.preflight 字段派生；客户端只多带 cardId。
  return {
    ok: true,
    input: { ...handoffGuardPreflightFieldsOf(plan, details), cardId },
  }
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
  /** 目录是否已属于当前卡：pending = 等新目录，ready = 可派生，failed = 失败提示。 */
  const [catalogStatus, setCatalogStatus] = useState<'pending' | 'ready' | 'failed'>('pending')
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
  /** 决策记录（checks 非空）写入后，人是否又改过影响预检的控件（P2-1）。 */
  const [editedSinceDecision, setEditedSinceDecision] = useState(false)
  const [prefsNotice, setPrefsNotice] = useState<string | null>(null)
  /**
   * 在途动词带「所属卡片内容 key」：内容变化提交后按 key 派生为 null，
   * 不在渲染期 setBusy(null)（那会污染并发渲染队列的 eager state，导致
   * 迟到回执 setBusy(null) 被跳过、busy 卡死，r6 P2-4）。
   */
  const [busyState, setBusyState] = useState<{ readonly verb: string; readonly cardKey: string } | null>(null)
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
  /** 自动预检 RPC 状态与可观察错误（保留宿主 code/message，绝不静默吞掉）。 */
  const [autoPreflightState, setAutoPreflightState] = useState<AutoPreflightState>('idle')
  const [autoPreflightError, setAutoPreflightError] = useState<{ readonly code: string; readonly message: string } | null>(null)
  /** 点「重试」时递增，驱动自动预检 effect 重新跑一次。 */
  const [autoPreflightNonce, setAutoPreflightNonce] = useState(0)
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

  /**
   * 卡片内容指纹：cardId + 解析后 details 的稳定序列化。
   *
   * 父组件每次渲染都会重新 `safeParse` 出新的 `details.probes` / `details.costEstimate`
   * 引用；旧 effect 依赖这些引用，导致同一张卡在决策写入或父级重渲染时把用户编辑的
   * 探针与成本重置回卡片原值（审查 §2.2 第 4 条）。只在真正换卡/内容变化时初始化。
   */
  const cardContentKey = `${proposal.cardId}\n${JSON.stringify(details)}`
  /** 当前内容的在途动词：旧内容的在途标记在新内容提交前后都不算数。 */
  const busy = busyState !== null && busyState.cardKey === cardContentKey ? busyState.verb : null
  const [syncedCardKey, setSyncedCardKey] = useState(cardContentKey)
  /** 当前卡身份：cardId + sessionId。内容更新（同身份）不重取目录、不清模型选择。 */
  const cardIdentityKey = cardIdentityKeyOf(proposal.cardId, sessionId)
  /**
   * 决策记录代次指纹（r5 P2-1）：phase / error / attempt / checks / exam / previousPlan。
   * 宿主在自动预检绿之后写回 preflight-failed（空 checks）时，旧自动结果必须作废，
   * 只有记录之后重新跑出的自动结果（记录代次一致）才允许覆盖记录。
   */
  const decisionRecordKey = JSON.stringify({
    phase: decision?.phase ?? null,
    error: decision?.data?.error ?? null,
    attempt: decision?.data?.attempt ?? null,
    checks: decision?.data?.checks ?? null,
    exam: decision?.data?.exam ?? null,
    previousPlan: decision?.data?.previousPlan ?? null,
  })
  /**
   * 「上一次已提交的决策记录 key」放 state（官方 derived-state reset 模式）：
   * 渲染期只做 state key 与当前 key 的比较，不再写 ref，渲染被 React 并发丢弃时
   * 重置与抑制标记一并丢弃，不会污染已提交的卡（review-action-card-r6 P2-4）。
   */
  const [syncedDecisionKey, setSyncedDecisionKey] = useState(decisionRecordKey)
  const decisionChanged = syncedDecisionKey !== decisionRecordKey
  /** 记录写回后抑制自动预检，直到人再次编辑控件或点重试；记录之后的新结果才允许覆盖。 */
  const [autoSuppressed, setAutoSuppressed] = useState(false)
  /** 最近一次被接受的自动预检结果对应的决策记录代次。 */
  const [autoResultDecisionKey, setAutoResultDecisionKey] = useState<string | null>(null)
  /** 卡代次：只在提交阶段（layout effect 与卸载清理）递增，异步响应回来时比对（r6 P2-4）。 */
  const cardGeneration = useRef(0)
  /**
   * 自动预检代次：与卡代次分开；只在提交阶段（layout effect / effect cleanup / 事件回调）
   * 递增，绝不在可能被丢弃的渲染期递增，保证旧响应被丢弃且 busy 不会卡死（r6 P2-4）。
   */
  const autoPreflightGeneration = useRef(0)
  /** 模型目录请求代次：提交阶段递增，旧卡迟到目录响应一律丢弃。 */
  const catalogGeneration = useRef(0)
  /** 最新已提交的决策记录 key（仅供异步回调比对；只由 layout effect 更新，不参与渲染判断）。 */
  const decisionKeyRef = useRef(decisionRecordKey)
  /** 目录读取失败后点「重试」递增，驱动目录 effect 重新请求。 */
  const [catalogNonce, setCatalogNonce] = useState(0)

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

  // 记录写回（同一张卡）：旧自动预检结果晚于它就会盖住新记录的错误，必须同步作废。
  // 只调整 state（官方 derived-state reset 模式）：渲染被并发丢弃时这些重置与
  // autoSuppressed 一并丢弃；换卡则由外层 key 重新挂载，新卡不会把既有决定当「刚写回」。
  if (decisionChanged) {
    setSyncedDecisionKey(decisionRecordKey)
    setAutoChecks([])
    setAutoExamRed(false)
    setAutoPreflightError(null)
    setAutoPreflightState('idle')
    setAutoResultDecisionKey(null)
    setPreviousPlan(comparablePlanOfWire(decision?.data?.previousPlan))
    setAutoSuppressed(true)
  }

  // 同身份内容变化时用 state-derived reset 重置按卡派生状态（换卡已由 key 重新挂载）。
  // 渲染被立即重来，提交到 DOM 的已是新卡的成本/探针/settledCostEstimate/自动预检状态，
  // 不会出现「旧 editedProbes + 旧 settledCostEstimate 先发一次自动预检」的提交。
  if (syncedCardKey !== cardContentKey) {
    // 同一次更新里若还写回了决策记录，记录优先（保持作废旧自动结果的抑制）。
    setAutoSuppressed(decisionChanged)
    setSyncedCardKey(cardContentKey)
    setEditedProbes(details.probes.map(probe => ({ ...probe })))
    setChecksStale(false)
    setEditedSinceDecision(false)
    setWorktree(recommendations?.wantWorktree === true)
    setVisualEnabled(false)
    setDangerFullAccess(HANDOFF_DANGER_FULL_ACCESS_DEFAULT)
    setScheduleMode('immediate')
    setScheduleDate('')
    setScheduleTime('')
    // 按卡状态（开关、权限、定时模式与日期、错误/忙碌、自动预检结论）一并重置，
    // 否则同一挂载实例收到新卡会把旧卡开关或定时日期带进新卡的发车请求（P2-2）。
    setError(null)
    setCostEstimate(details.costEstimate ?? '')
    // 同步重置防抖后的成本：新卡首帧就是新卡有效成本，绝不沿用旧卡 settled 值。
    setSettledCostEstimate(details.costEstimate?.trim() ?? '')
    // 旧卡的自动预检结论/状态一并作废；新卡重新跑完之前保持 fail-closed（pending/idle）。
    setAutoChecks([])
    setAutoExamRed(false)
    setAutoPreflightState('idle')
    setAutoPreflightError(null)
    setAutoPreflightNonce(0)
    setAutoResultDecisionKey(null)
    setPreviousPlan(comparablePlanOfWire(decision?.data?.previousPlan))
  }
  // 提交阶段推进代次与权威 key（r6 P2-4）：被丢弃的渲染不会执行 layout effect，
  // 因此不会推进代次、也不会让旧卡的迟到响应误判失效或让 busy 卡死。
  // layout effect 在 DOM 提交后同步执行，旧卡在途 Promise 的微任务不可能抢在它之前。
  useLayoutEffect(() => {
    autoPreflightGeneration.current += 1
    decisionKeyRef.current = decisionRecordKey
  }, [decisionRecordKey, cardContentKey])
  useLayoutEffect(() => {
    cardGeneration.current += 1
    // 内容变化提交后在提交阶段清掉旧内容的在途标记（WIP 渲染绝不碰这里）。
    setBusyState(null)
  }, [cardContentKey])
  // 卸载（包括换卡 key 重挂载）时让旧实例的全部在途响应作废。
  useLayoutEffect(() => () => {
    cardGeneration.current += 1
    autoPreflightGeneration.current += 1
    catalogGeneration.current += 1
  }, [])

  const probesEdited = useMemo(() => (
    editedProbes.length !== details.probes.length
    || editedProbes.some((probe, index) => (
      probe.taskId !== details.probes[index]?.taskId || probe.command !== details.probes[index]?.command
    ))
  ), [details.probes, editedProbes])

  const markDirty = useCallback(() => {
    setEditedSinceDecision(true)
    setAutoSuppressed(false)
    if (data.checks.length > 0 || autoChecks.length > 0) setChecksStale(true)
  }, [autoChecks.length, data.checks.length])

  // 目录只在卡身份变化或重试（catalogNonce）时重取；不随 cardContentKey / 推荐档变化。
  // t 放 ref，避免父组件每次重渲染的新翻译函数触发无意义目录重取。
  const tRef = useRef(t)
  useLayoutEffect(() => { tRef.current = t })
  /** 目录读取失败后的重试入口：回到 pending 并重新发起同一条只读目录请求。 */
  const retryCatalog = useCallback(() => {
    setCatalogFailed(false)
    setCatalogStatus('pending')
    setCatalogNonce(current => current + 1)
  }, [])
  useEffect(() => {
    catalogGeneration.current += 1
    const mine = catalogGeneration.current
    const cancelled = { value: false }
    void (async () => {
      // 带上发起会话的 id：宿主据此回答"这个会话此刻用哪个模型"，卡片才能默认跟随它
      // （`docs/26` §二十 E5）。不带就只是目录，形状与历史逐字相同（E6）。
      const answer = await readCarrierModels(typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined)
      if (cancelled.value || catalogGeneration.current !== mine) return
      if (!answer.ok) {
        setCatalogFailed(true)
        setCatalogStatus('failed')
        return
      }
      const list = carrierModelsOf((answer.value as { models?: unknown }).models)
      setModels(list)
      const answeredSessionModel = carrierSessionModelOf((answer.value as { sessionModel?: unknown }).sessionModel)
      setSessionModel(answeredSessionModel)
      setCatalogFailed(false)
      setCatalogStatus('ready')
      const selections = modelSelectionsOf(list, answeredSessionModel, recommendations)
      setExecIndex(selections.execIndex)
      setExecEffort(selections.execEffort)
      setExecFollowing(selections.execFollowing)
      setExecSessionUnavailable(selections.execSessionUnavailable)
      setEvalIndex(selections.evalIndex)
      setEvalEffort(selections.evalEffort)
      setEvalFallbackIndex(selections.evalFallbackIndex)
      setEvalFallbackEffort(selections.evalFallbackEffort)
      setExecFallbackIndex(selections.execFallbackIndex)
      setExecFallbackEffort(selections.execFallbackEffort)
      setVisualIndex(selections.visualIndex)
      setVisualEffort(selections.visualEffort)
      setPrefsNotice(selections.stale.length > 0
        ? tRef.current('handoff.stalePref', { models: selections.stale.join('、') })
        : null)
    })()
    return () => {
      cancelled.value = true
      catalogGeneration.current += 1
    }
  // 目录属于会话本身，不随 cardContentKey / 推荐档变化额外读取（r5 P2-3）。
  }, [cardIdentityKey, catalogNonce])

  // 本会话是否已经有「已完成并合并」的督导运行：有则把这张卡收成一行，
  // 免得和下方的督导运行状态卡同屏重复。读失败 = 当作没有（功能不被藏起来）。
  const supervisorGeneration = useRef(0)
  /** 人已展开过卡片：晚到的已合并运行结论不得再把他收回去（区分自动收起与人手动展开）。 */
  const collapseTouchedRef = useRef(false)
  useEffect(() => {
    supervisorGeneration.current += 1
    const mine = supervisorGeneration.current
    if (typeof sessionId !== 'string' || sessionId === '') return
    const cancelled = { value: false }
    void (async () => {
      const answer = await readSupervisor(sessionId)
      if (cancelled.value || supervisorGeneration.current !== mine || !answer.ok) return
      setPriorRun(answer.value)
      // 新结论是非合并运行时不残留自动收起态；人手动展开过则不再自动改。
      if (!collapseTouchedRef.current) setCollapsed(handoffCollapsesForRun(answer.value))
    })()
    return () => {
      cancelled.value = true
      supervisorGeneration.current += 1
    }
  }, [sessionId])

  /**
   * 点击载荷的唯一派生：发车、仅预检、定时与自动预检都从这一份函数取值。
   *
   * `costValue` 默认读输入框当前值（点击那一刻必须是最新输入）；自动预检传
   * `settledCostEstimate`，只把「逐字变化」压成停顿后一次，不改变值本身。
   */
  const payloadOf = useCallback((costValue: string = costEstimate): Record<string, unknown> => {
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
      ...(costValue.trim() === '' ? {} : { costEstimate: costValue.trim() }),
    }
  }, [
    costEstimate, editedProbes, evalEffort, evalFallbackEffort, evalFallbackIndex, evalIndex, execEffort, execFallbackEffort,
    dangerFullAccess, execFallbackIndex, execIndex, models, probesEdited, visualEffort, visualEnabled,
    visualIndex, worktree,
  ])

  const effortOptions = useCallback((index: number): readonly { id: string; name: string }[] => {
    return index < 0 ? [] : models.at(index)?.efforts ?? []
  }, [models])

  // 卡片展示时自动做一次只读预检，让探针/scope/工作区/模型探活问题在点击「预检并创建」
  // 前就能被看到并处理。请求输入与点击共用 payloadOf → 共享 plan 派生，模型选择
  // （evaluator / evaluatorFallback 及其 effort）变了，请求指纹随之变化并重算。
  // 排期中也跑静态预检没有意义：R6 已经说明这一状态下不会建任何东西。
  const isTerminalOrBusy = phase === 'launched' || phase === DISMISSED_PHASE || phase === 'launching'
    || phase === 'scheduled' || phase === 'cancelled'
  /** 成本输入已停顿到当前有效值（防抖窗口内不触发记录卡的首次重算）。 */
  const costSettled = settledCostEstimate === effectiveCostEstimate
  /**
   * 需要自动预检的卡：未到终态/忙碌态、有会话 id，且满足以下之一：
   * · 决策里 `checks` 为空（挂载/编辑后按当前 plan 自动预检，无需编辑也可运行，
   *   有效非空结果可覆盖空 `checks` 的旧错误）；
   * · `checks` 非空时仅 `editedSinceDecision && costSettled` 才按当前 plan 重跑。
   */
  const autoPreflightNeeded = !isTerminalOrBusy
    && (data.checks.length === 0 || (editedSinceDecision && costSettled))
    && typeof sessionId === 'string' && sessionId !== ''
  /**
   * 自动预检请求与点击/宿主同源：payloadOf（settled 成本）→ 共享 supervisedHandoffPlanOf
   * → 与宿主 preflightOf 逐字段同形的 guard.preflight 输入。整个请求对象序列化后作
   * 依赖指纹，任何影响 plan 的状态（含模型选择/effort）变化都会重算。
   */
  const autoPreflightRequest = autoPreflightInputOf(details, payloadOf(settledCostEstimate), proposal.cardId)
  const autoPreflightRequestKey = autoPreflightRequest.ok
    ? JSON.stringify(autoPreflightRequest.input)
    : `invalid:${autoPreflightRequest.reason}`
  const autoPreflightRequestRef = useRef(autoPreflightRequest)
  // 不在渲染期写 ref：每次提交后同步到 ref，供 effect 回调按 key 变化读取（r6 P2-4）。
  useLayoutEffect(() => { autoPreflightRequestRef.current = autoPreflightRequest })
  useEffect(() => {
    autoPreflightGeneration.current += 1
    const mine = autoPreflightGeneration.current
    if (!autoPreflightNeeded) {
      // 不再需要自动预检时清空全部自动预检派生状态：终态/忙碌态（launched/dismissed/launching/cancelled）
      // 或排期中（scheduled）、无会话 id，或记录已有 checks 且尚未满足 editedSinceDecision &&
      // costSettled（未编辑，或成本仍在 400ms 防抖窗口内）。只回到 idle 会把旧卡的清单/对比/错误
      // 留在新卡或终态卡上（P2-3 / P3-1）。
      setAutoChecks([])
      setAutoExamRed(false)
      setAutoPreflightError(null)
      // 但记录自己的 previousPlan 是当前决策的权威来源（手动「仅预检」也会由
      // run() 写回它）；无条件 undefined 会把刚写回的新对比擦掉（r4 P2-2）。
      // 缺失/畸形才回到 fresh；旧自动预检的对比在这里被当前记录覆盖。
      setPreviousPlan(comparablePlanOfWire(decision?.data?.previousPlan))
      setAutoPreflightState('idle')
      return
    }
    // 宿主刚写回决策记录（或 run() 收到 settled decision）：旧自动结果已作废，
    // 记录带 error 时优先展示失败/禁用；只有人再次编辑控件或重试后才重新发起自动预检。
    if (autoSuppressed) {
      setAutoChecks([])
      setAutoExamRed(false)
      setAutoPreflightError(null)
      setAutoPreflightState('idle')
      return
    }
    const request = autoPreflightRequestRef.current
    if (!request.ok) {
      // 当前控件合并不出合法 plan：与 RPC 失败同一条 fail-closed 路径。
      setAutoChecks([])
      setAutoExamRed(false)
      setAutoPreflightError({ code: REDLINE_ERROR.internal, message: request.reason })
      setAutoPreflightState('failed')
      return
    }
    setAutoPreflightState('pending')
    setAutoPreflightError(null)
    const requestDecisionKey = decisionKeyRef.current
    void (async () => {
      try {
        const answer = await preflightGuard(sessionId, request.input)
        if (autoPreflightGeneration.current !== mine) return
        // 记录在请求在途期间又被写回：这份自动结果晚于它的前一份，必须丢弃。
        if (decisionKeyRef.current !== requestDecisionKey) return
        if (!answer.ok) {
          // RPC 失败/报告不可读：保留 code/message，清掉旧结论并按 fail-closed 禁用发车。
          setAutoChecks([])
          setAutoExamRed(false)
          setAutoResultDecisionKey(null)
          setAutoPreflightError({ code: answer.code, message: answer.message })
          setAutoPreflightState('failed')
          return
        }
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
        const nextAutoChecks = [...answer.value.checks, ...examIssues]
        setAutoChecks(nextAutoChecks)
        // 新结果真正能覆盖展示（有任一行：checks 或 exam 红黄项，红灯仍在也算当前结论）时才清掉过期提示；
        // 空报告（无 checks 且无 exam 红黄项）既不覆盖记录，也不能让人误以为记录已刷新。
        if (nextAutoChecks.length > 0) setChecksStale(false)
        // 每次预检都按当前卡重算，不跨卡缓存（K8）：`undefined` 也要写回去，否则一张
        // 曾经有过对比的卡会一直挂着上一张的结论。
        setPreviousPlan(answer.value.previousPlan)
        setAutoResultDecisionKey(requestDecisionKey)
        setAutoPreflightError(null)
        setAutoPreflightState('ok')
      } catch (caught) {
        if (autoPreflightGeneration.current !== mine) return
        if (decisionKeyRef.current !== requestDecisionKey) return
        setAutoChecks([])
        setAutoExamRed(false)
        setAutoResultDecisionKey(null)
        setAutoPreflightError({
          code: REDLINE_ERROR.internal,
          message: caught instanceof Error ? caught.message : String(caught),
        })
        setAutoPreflightState('failed')
      }
    })()
    return () => { autoPreflightGeneration.current += 1 }
  }, [autoPreflightNeeded, autoPreflightNonce, autoPreflightRequestKey, autoSuppressed, cardContentKey, decisionRecordKey, sessionId])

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
    // 无档位/回到默认档时必须把旧 executorEffort 从存储里剔除（不能靠 spread 保留）：
    // 否则换回支持档位的模型或下一张卡会静默套用上次的 high（P2-2）。
    const { executorEffort: _staleExecutorEffort, ...rest } = previous
    writeModelPrefs(storage, {
      ...rest,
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
    // 目录未就绪（挂起/失败）时控件是 -1 占位，绝不能用它重建并覆盖 localStorage 里
    // 仍然合法的 evaluator/evaluatorEffort/fallback/visual 偏好（r6 P2-3）：
    // 此时不写，等目录重试成功并按目录恢复后再由下一次点击写回。
    if (catalogStatus !== 'ready') return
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
    // 但已失效的执行档不得透传：旧存储里的 executorEffort 必须仍然属于当前目录里的
    // 执行模型（P2-2）；目录不在/模型不支持就丢弃，不把未选择的档位带回下一张卡。
    const ownedExecutorIndex = owned?.executor === undefined ? -1 : indexOfRoute(models, owned.executor)
    const ownedExecutorEffort = ownedExecutorIndex < 0 || owned?.executorEffort === undefined
      ? undefined
      : resolveEffortForModel(models, ownedExecutorIndex, owned.executorEffort, '')
    const prefs: HandoffModelPrefs = {
      ...(owned?.executor === undefined ? {} : { executor: owned.executor }),
      ...(ownedExecutorEffort === undefined || ownedExecutorEffort === '' ? {} : { executorEffort: ownedExecutorEffort }),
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
    catalogStatus, evalEffort, evalFallbackEffort, evalFallbackIndex, evalIndex,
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
    const mine = cardGeneration.current
    setBusyState({ verb, cardKey: cardContentKey })
    setError(null)
    setChecksStale(false)
    try {
      const result = await act(verb, payload)
      // 等待期间父组件可能已换到另一张卡：旧卡响应不得写新卡的 previousPlan/error/busy，
      // 也不得用旧闭包写模型偏好（P2-3）。
      if (cardGeneration.current !== mine) return
      if (result === undefined) {
        setError(t('handoff.transport'))
        return
      }
      const answer = result as { status?: unknown; reason?: unknown; decision?: { data?: Record<string, unknown> } }
      // 手动"仅预检/预检并创建"也带回同一份投影：两条路径说的是同一件事（K8）。
      if (answer.decision?.data !== undefined) {
        setPreviousPlan(comparablePlanOfWire(answer.decision.data.previousPlan))
      }
      // 收到 settled decision（宿主已写回记录）：立即作废之前的自动预检绿灯，
      // 不让旧「已通过」压住随后写回的 preflight-failed 错误（r5 P2-1）。
      if (answer.decision !== undefined) {
        autoPreflightGeneration.current += 1
        setAutoSuppressed(true)
        setAutoChecks([])
        setAutoExamRed(false)
        setAutoPreflightError(null)
        setAutoPreflightState('idle')
        setAutoResultDecisionKey(null)
      }
      if (answer.status === 'refused' || answer.status === 'unconfirmed') {
        setError(typeof answer.reason === 'string' && answer.reason !== ''
          ? answer.reason
          : t('handoff.unavailable'))
        return
      }
      if (payload !== undefined) {
        remember()
        // 新的决策记录已落地：记录里若带 checks，应重新成为权威，直到人再次编辑。
        setEditedSinceDecision(false)
      }
    } catch (caught) {
      if (cardGeneration.current !== mine) return
      setError(caught instanceof Error && caught.message !== '' ? caught.message : t('handoff.unavailable'))
    } finally {
      if (cardGeneration.current === mine) setBusyState(null)
    }
  }, [act, busy, cardContentKey, launching, remember, t, verbsClosed])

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
  /** 自动预检失败后的重试：不改任何用户编辑，只让 effect 按当前 plan 再跑一次。 */
  const retryAutoPreflight = useCallback(() => {
    setAutoSuppressed(false)
    setAutoPreflightNonce(current => current + 1)
  }, [])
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
   * 记录是否已被当前 plan 的有效自动预检结果覆盖（P2-1）：
   * · 记录 checks 为空（例如宿主预检 RPC 失败/超时/畸形 exam 只留下 error）时，
   *   自动预检本来就会按当前 plan 在挂载/编辑后重跑；只要报告有效且非空就能覆盖；
   * · 记录 checks 非空时只在人改过控件、重新跑出有效非空结果后覆盖；
   * · 空报告（无 checks 且无 exam 红黄项）不算有效结论，绝不覆盖记录（继续 fail-closed）。
   */
  const recordOverridden = autoPreflightState === 'ok' && autoChecks.length > 0
    && autoResultDecisionKey === decisionRecordKey
    && (checkList.length === 0 || editedSinceDecision)
  /**
   * 决策记录里的体检项（红/黄）追加进清单：`checkList` 非空且未编辑时以记录为
   * 权威、不重跑自动预检；`checkList` 为空时挂载/编辑后按当前 plan 自动预检（无需
   * 编辑也可运行并覆盖空 `checks` 的旧错误）；`checkList` 非空时仅
   * `editedSinceDecision && costSettled` 才重跑。仅 `autoPreflightState === 'ok'`、
   * `autoChecks.length > 0`、`autoResultDecisionKey === decisionRecordKey`，且
   * `checkList` 为空或 `editedSinceDecision` 时，才由 `recordOverridden` 覆盖记录，
   * 空报告不覆盖；`recordExamIssues` 仅在 `checkList` 非空且 `!recordOverridden`
   * 时追加/展示。按 id 去重 —— 同一项绝不画两遍。
   */
  const recordExamIssues = useMemo(() => {
    if (checkList.length === 0 || recordOverridden) return [] as readonly HandoffCheckSummary[]
    const seen = new Set(checkList.map(check => check.id))
    return data.examIssues.filter(check => !seen.has(check.id))
  }, [checkList, data.examIssues, recordOverridden])
  const autoIssues = useMemo(
    () => ((checkList.length === 0 || recordOverridden)
      ? autoChecks.filter(check => check.level === 'red' || check.level === 'yellow')
      : []),
    [autoChecks, checkList.length, recordOverridden],
  )
  const autoHasRed = autoIssues.some(check => check.level === 'red')
  const recordChecksRed = !recordOverridden && redBlocked
  const recordExamRed = !recordOverridden && data.recordExamRed
  /** 两处来源合并的「体检红灯」：自动预检那份 + 决策记录里那份（记录被覆盖后只算新的）。 */
  const examRed = autoExamRed || recordExamRed
  /** 宿主记了 preflight-failed 且带 error：未被新自动预检结果覆盖时展示并禁用发车。 */
  const preflightFailedWithError = phase === 'preflight-failed' && data.error !== undefined && !recordOverridden
  const recordExamUnreadable = data.examUnreadable && !recordOverridden
  // 失败原因绝不因为 checks 非空而被隐藏：全绿 checks 但 exam 指纹不符/缺 exam 时，
  // data.error 是唯一说明「为什么不能发车」的地方（fail-closed）。
  const decisionError = (phase === 'failed' || phase === 'preflight-failed') && !recordOverridden
    ? (data.error ?? null)
    : null
  const displayError = error ?? decisionError
  /** 自动预检未完成（pending/idle）或失败时都按 fail-closed 处理：不显示通过、不放行主按钮。 */
  const autoPreflightNotReady = autoPreflightNeeded && autoPreflightState !== 'ok'
  /** 自动通过提示必须与任何错误/不可读/失败记录互斥，绝不能同屏显示「已通过」。 */
  const autoPassed = (checkList.length === 0 || recordOverridden) && autoPreflightState === 'ok'
    && autoResultDecisionKey === decisionRecordKey
    && autoChecks.length > 0 && autoIssues.length === 0 && !examRed
    && !preflightFailedWithError && !recordExamUnreadable && displayError === null
  const shownChecks = checkList.length > 0 && !recordOverridden
    ? [...checkList, ...recordExamIssues]
    : autoIssues
  const controlsLocked = busy !== null || launching
  /** 目录未就绪（pending/failed）时模型选择器禁用：绝不在没有新目录时沿用旧卡选项。 */
  const modelControlsDisabled = controlsLocked || catalogStatus !== 'ready'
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
        onClick: () => {
          // 人手动展开过：晚到的已合并运行结论不得再把他自动收回去。
          collapseTouchedRef.current = true
          setCollapsed(false)
        },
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

    // 决策记录里的 exam 键存在但畸形：不是「旧记录没带体检」，而是不可读 = fail-closed。
    recordExamUnreadable && !closed
      ? h('p', {
        className: 'redline-handoff-error',
        role: 'alert',
        'data-redline-handoff-exam-unreadable': '1',
      }, t('handoff.examUnreadable'))
      : null,

    // 自动预检 RPC 失败/报告不可读：可观察状态 + 保留 code/message + 可重试；
    // 与后端正常返回的 preflight 红灯（上面 checks/exam 清单）是两件事。
    autoPreflightError !== null && autoPreflightNeeded && !closed
      ? h('p', {
        className: 'redline-handoff-error',
        role: 'alert',
        'data-redline-handoff-auto-preflight-error': autoPreflightError.code,
      }, t('guard.preflight.error', {
        reason: `${autoPreflightError.code}: ${autoPreflightError.message}`,
      }))
      : null,

    autoPreflightError !== null && autoPreflightNeeded && !closed
      ? h('button', {
        type: 'button',
        className: 'redline-handoff-secondary',
        disabled: controlsLocked,
        'data-redline-handoff-auto-retry': '1',
        onClick: retryAutoPreflight,
      }, t('error.retry'))
      : null,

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

    recordChecksRed && !closed
      ? h('p', { className: 'redline-handoff-note', role: 'note' }, t('handoff.blockedHint'))
      : ((autoIssues.length > 0 || recordExamRed) && !closed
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
      disabled: controlsLocked || autoHasRed || recordChecksRed || recordExamRed || autoPreflightNotReady
        || preflightFailedWithError || recordExamUnreadable
        || (!resumable && scheduleBlocked),
      onClick: resumable ? launchNow : launch,
    }, busy === 'launch' || launching
      ? t(resumable
        ? 'handoff.schedule.launchingNow'
        : (scheduleMode === 'once' ? 'handoff.schedule.launching' : 'handoff.launching'))
      : t(resumable
        ? 'handoff.schedule.launchNow'
        : (scheduleMode === 'once' ? 'handoff.schedule.launch' : 'handoff.launch'))),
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

  return h('div', {
    className: 'redline-handoff',
    'data-redline-handoff-phase': phase ?? 'new',
    'data-redline-handoff-auto-preflight': autoPreflightState,
  },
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
      disabled: modelControlsDisabled,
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
      disabled: modelControlsDisabled,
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
      disabled: modelControlsDisabled || !visualEnabled,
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
    catalogFailed
      ? h('button', {
        type: 'button',
        className: 'redline-handoff-secondary',
        disabled: controlsLocked,
        'data-redline-handoff-catalog-retry': '1',
        onClick: retryCatalog,
      }, t('error.retry'))
      : null,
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
      disabled: modelControlsDisabled,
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
      disabled: modelControlsDisabled,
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
