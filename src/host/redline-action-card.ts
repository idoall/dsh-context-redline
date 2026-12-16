/**
 * The supervised-handoff Action Card — Host half.
 *
 * DSH admits a model-written ` ```action-card ` block, validates `details` with
 * this kind's schema before every user action, and hands the click to {@link act}.
 * The card is a THIN front for the pipeline the confirmation dialog already owns:
 *
 *     guard.preflight (read-only)  →  guard.prepare  →  anchor.plan  →  anchor.start
 *
 * Nothing is re-implemented here: every step is the same `RedlineOpHandler` the
 * panel's dialog calls, called with the same wire shape. That is the whole point
 * of the feature (zero copy-paste), not a second dispatch path.
 *
 * ── The three red lines, and where they are enforced ────────────────────────
 *   1. `strict` is read from the human's `payload.strict` ONLY. A card's
 *      `recommendations.wantStrict` is a hint for the UI, never a mode switch.
 *   2. `launch` runs the read-only pre-flight FIRST; a red light records
 *      `preflight-failed` and returns before `guardPrepare`, so no ledger, no
 *      worktree and no session exist for a card the pre-flight refused.
 *   3. A card whose phase is `launched` settles on its recorded decision: a
 *      second click can never create a second conversation. The operation id is
 *      derived from the card id PLUS the attempt number (`docs/26` §十九), so a
 *      retried `launching` resumes the SAME deterministic session while a retry
 *      after `failed` is a brand-new identity — new run id, new operation id,
 *      new carrier id. A failure never donates its workspace to the next try.
 *
 * ── Optional by contract ────────────────────────────────────────────────────
 * `actionCards` is a HOST ability that some compositions do not have. It is
 * injected defensively (`ctx.inject`), never added to the module-level `inject`,
 * so a harness without it starts this plugin exactly as before and the panel
 * keeps working; only the automatic card rendering is absent.
 */

import type { Context } from '@deepseek-ai/cordis'
import { DANGER_FULL_ACCESS } from '../shared/redline-permission'
import type { RedlineCall } from '../shared/redline-route'
import {
  OPEN_PHASES,
  SUPERVISED_HANDOFF_ACTION,
  handoffBlockedByOf,
  handoffPreflightProbesOf,
  handoffPreflightTasksOf,
  supervisedHandoffDetailsSchema,
  supervisedHandoffPayloadSchema,
  supervisedHandoffPlanOf,
  type HandoffCheckSummary,
  type HandoffComparablePlan,
  type HandoffComparableTask,
  type SupervisedHandoffDetails,
  type SupervisedHandoffPayload,
  type SupervisedHandoffPlan,
} from '../shared/redline-action-card'
import {
  CARD_SCHEDULE_CANCEL_VERB,
  CARD_SCHEDULE_OPEN_PHASES,
  cardSchedulePayloadSchema,
  cardScheduleProblemOf,
  type CardSchedulePayload,
} from '../shared/redline-card-schedule'
import { anchorPlan } from './redline-anchor-ops'
import { CardScheduleStoreError } from './redline-card-schedule-store'
import {
  CardScheduleExamRefusedError,
  cancelCardSchedule,
  createHandoffConversation,
  nudgeCardSchedules,
  openCardScheduleOfDb,
  scheduleNoticeOf,
  writeCardSchedule,
  type CarryInDigestRow,
} from './redline-card-schedule'
import { guardPreflightWithExam } from './preflight-exam'
import { examReportOf, type ExamReport } from '../shared/redline-exam'

/** The card's own effect label; one constant so a test can find the registration. */
export const CARD_EFFECT_LABEL = 'dsh-context-redline: supervised handoff card'

/** The live agent a card's action runs under (`agent.id` is the Session id). */
export interface HandoffCardAgent {
  readonly id: string
  readonly session: unknown
}

/** One admitted proposal, with `details` already validated by the schema below. */
interface HandoffCardProposal {
  readonly cardId: string
  readonly action: string
  readonly details: SupervisedHandoffDetails
}

/** One recorded decision; `data` is kind-defined JSON. */
export interface HandoffCardDecision {
  readonly cardId: string
  readonly action: string
  readonly phase: string
  readonly data?: Readonly<Record<string, unknown>>
}

interface HandoffCardView {
  readonly proposals: Readonly<Record<string, unknown>>
  readonly decisions: Readonly<Record<string, unknown>>
}

/** What a kind's handler may answer (the `settled` / `refused` half of `ActionCardResult`). */
type HandoffCardResult =
  | { readonly status: 'settled'; readonly decision: HandoffCardDecision }
  | { readonly status: 'refused'; readonly reason: string }

/** The Host `actionCards` service, as far as this plugin consumes it. */
interface ActionCardsHostFace {
  register(kind: {
    readonly action: string
    readonly details: typeof supervisedHandoffDetailsSchema
    readonly verbs: Readonly<Record<string, { readonly writes?: true }>>
    readonly openPhases: readonly string[]
    readonly statusGuidance?: string
    readonly statusFields?: readonly string[]
    readonly act: (
      agent: HandoffCardAgent,
      proposal: HandoffCardProposal,
      verb: string,
      payload: Readonly<Record<string, unknown>> | undefined,
    ) => Promise<HandoffCardResult>
  }): () => void
  record(agent: HandoffCardAgent, decision: HandoffCardDecision): void
  view(session: unknown): HandoffCardView
}

/**
 * The verbs the card offers. `launch` and `cancel-schedule` write, so DSH applies
 * its own checks; `preflight` stays read-only.
 *
 * `cancel-schedule` 的拼写来自共享契约（`CARD_SCHEDULE_CANCEL_VERB`），卡片 UI 与
 * Host 用的是同一个常量，不可能是两个词。
 */
const VERBS = { preflight: {}, launch: { writes: true }, [CARD_SCHEDULE_CANCEL_VERB]: { writes: true } } as const

/**
 * 卡片仍可点的 phase：卡片自己的三种未决 + 排期族里**非终态**的三种。
 * `cancelled` 与 `launched` 是终态，DSH 不再为它保留控件。
 */
const OPEN_PHASE_LIST: readonly string[] = [...OPEN_PHASES, ...CARD_SCHEDULE_OPEN_PHASES]

/** Records one decision and returns it as the settled result. */
function recordOf(
  cards: ActionCardsHostFace,
  agent: HandoffCardAgent,
  proposal: HandoffCardProposal,
  phase: string,
  data?: Record<string, unknown>,
): HandoffCardResult {
  const decision: HandoffCardDecision = {
    cardId: proposal.cardId,
    action: SUPERVISED_HANDOFF_ACTION,
    phase,
    ...(data === undefined ? {} : { data }),
  }
  cards.record(agent, decision)
  return { status: 'settled', decision }
}

function refused(reason: string): HandoffCardResult {
  return { status: 'refused', reason }
}

/** The card's own recorded decision, or undefined for an unstarted card. */
function decisionOf(view: HandoffCardView, cardId: string): HandoffCardDecision | undefined {
  const raw = Object.hasOwn(view.decisions, cardId) ? view.decisions[cardId] : undefined
  if (raw === null || typeof raw !== 'object') return undefined
  const bag = raw as { cardId?: unknown; action?: unknown; phase?: unknown; data?: unknown }
  if (typeof bag.cardId !== 'string' || typeof bag.action !== 'string' || typeof bag.phase !== 'string') return undefined
  return {
    cardId: bag.cardId,
    action: bag.action,
    phase: bag.phase,
    ...(bag.data !== null && typeof bag.data === 'object' && !Array.isArray(bag.data)
      ? { data: bag.data as Record<string, unknown> }
      : {}),
  }
}

/**
 * 这一次点击是这张卡的第几次发车尝试（`docs/26` §十九 G11–G13）。
 *
 * 为什么必须有一个显式的次数：`operationId` 决定锚定会话的确定性 id，所以它必须同时
 * 满足两个相反的愿望 —— 「同一次点击的幂等重试要落到同一个会话」和「失败之后的重试
 * 必须是一个全新身份，绝不继承上次的现场」。两者只差一个数字：
 *
 *   · `launching` / `preflight-ok` / `preflight-failed`：不动（同一次发车）；
 *   · `failed`：加一（上一次已经确定失败，下次是新现场）；
 *   · 没有记录：1。
 *
 * 读不到或非正整数的 `attempt`（手改过的决策、历史卡片）按 1 处理再加一 —— 绝不
 * 猜一个更大的数字，也绝不退回 1（那会让失败之后的点击复用上一次的会话 id）。
 */
export function attemptOfDecision(current: HandoffCardDecision | undefined): number {
  const raw = current?.data?.attempt
  const recorded = typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 ? raw : 1
  return current?.phase === 'failed' ? recorded + 1 : recorded
}

const LEVELS = new Set(['green', 'yellow', 'red', 'gray'])

/**
 * Strictly read the pre-flight checks out of the host answer.
 *
 * `null` means the report is unreadable, and an unreadable report is NEVER a
 * green light — that would be a silent launch (the same rule the client's own
 * parser follows).
 */
function checksOf(raw: unknown): HandoffCheckSummary[] | null {
  if (!Array.isArray(raw)) return null
  const checks: HandoffCheckSummary[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') return null
    const bag = item as Record<string, unknown>
    if (typeof bag.id !== 'string' || bag.id === '') return null
    if (typeof bag.level !== 'string' || !LEVELS.has(bag.level)) return null
    if (typeof bag.title !== 'string' || typeof bag.detail !== 'string') return null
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

type PreflightOutcome =
  | {
    readonly ok: true
    readonly checks: HandoffCheckSummary[]
    readonly elapsedMs: number
    /** 这次预检看到的来源指纹；发车时原样带回，用来证明来源没被改过。 */
    readonly digests: readonly CarryInDigestRow[]
    /**
     * 本会话上一张同类卡的可比投影（`docs/26` §二十一）。
     *
     * 原样转进决策数据：手动点「仅预检」也要能看见那句对比，而不是只有卡片挂载时
     * 自动跑的那一次才看得到。
     */
    readonly previousPlan?: HandoffComparablePlan
    /** 体检 8 项（additive）：卡片预检与对话框读的是同一份判据。 */
    readonly exam?: ExamReport
  }
  | { readonly ok: false; readonly reason: string }

/**
 * The read-only pre-flight for this click: the SAME op the dialog calls, with the
 * same rows. It writes nothing and creates nothing.
 */
async function preflightOf(
  ctx: Context,
  sessionId: string,
  cardId: string,
  details: SupervisedHandoffDetails,
  plan: ReturnType<typeof supervisedHandoffPlanOf>,
): Promise<PreflightOutcome> {
  if (!plan.ok) return { ok: false, reason: plan.reason }
  const call: RedlineCall = {
    op: 'guard.preflight',
    sessionId,
    // 让宿主知道"我在哪一张卡上"：它据此找到本会话里排在它之前的那一张同类卡
    // （`docs/26` §二十一）。这个字段只影响那条只读对比，不参与任何判定。
    ...(cardId === '' ? {} : { cardId }),
    tasks: handoffPreflightTasksOf(plan.plan.tasks),
    probes: handoffPreflightProbesOf(plan.plan.probes),
    ...(plan.plan.evaluator === undefined ? {} : { evaluator: plan.plan.evaluator }),
    ...(plan.plan.evaluatorFallback === undefined ? {} : { evaluatorFallback: plan.plan.evaluatorFallback }),
    // The host reads `visual.enabled`; a bare boolean would be silently ignored.
    visual: { enabled: plan.plan.visualEnabled },
    // The seventh row (`worktree.service`): this is an L2 run, and turning the
    // option off is itself a fact the pre-flight should report on.
    worktree: plan.plan.useWorktree,
    ...(plan.plan.worktreeFrom === undefined ? {} : { worktreeFrom: plan.plan.worktreeFrom }),
    acceptance: details.acceptance,
    // 体检 8 项的两项新输入：目标原文与预估花费。卡片永远有目标；成本是可选字段，
    // 缺省时第 7 项在自己的判据里记红（不是在这里补一个假值）。
    // 成本读的是**合并后**的计划：人工在卡上补/改的值优先于卡里模型写的值。
    goal: details.goal,
    ...(plan.plan.costEstimate === undefined ? {} : { costEstimate: plan.plan.costEstimate }),
    // A card always launches an L2 supervised run, so the tier row is exact.
    guardTier: 'supervised',
    // 权限那一行（`permission.ledger`）依赖人的勾选：运行的台账在工作区**之外**
    // （`plugin-data`），没有这个预设，主会话根本写不了它。没勾时整个字段省略
    // （绝不给 `undefined`），与对话框自己的预检完全一致。
    ...(plan.plan.dangerFullAccess ? { permissionPreset: DANGER_FULL_ACCESS } : {}),
  }
  const answer = await guardPreflightWithExam({ ctx, call })
  if (!answer.ok) return { ok: false, reason: `${answer.error.code}: ${answer.error.message}` }
  const report = answer.value
  if (report === null || typeof report !== 'object') return { ok: false, reason: 'the pre-flight answer is unreadable' }
  const checks = checksOf((report as { checks?: unknown }).checks)
  if (checks === null) return { ok: false, reason: 'the pre-flight answer is unreadable' }
  const elapsedMs = (report as { elapsedMs?: unknown }).elapsedMs
  // 体检报告读不懂就**丢掉这一条**，不让整份预检失效：checks 才是发车判据，exam 是
  // 新增的 8 项汇总。这与客户端对 previousPlan 的宽容一致（多一句信息，不改结论）。
  const exam = examReportOf((report as { exam?: unknown }).exam)
  return {
    ok: true,
    checks,
    elapsedMs: typeof elapsedMs === 'number' && Number.isFinite(elapsedMs) ? elapsedMs : 0,
    digests: digestsOf((report as { carryInDigests?: unknown }).carryInDigests),
    ...(exam === null ? {} : { exam }),
    ...(previousPlanOf((report as { previousPlan?: unknown }).previousPlan) === undefined
      ? {}
      : { previousPlan: previousPlanOf((report as { previousPlan?: unknown }).previousPlan) }),
  }
}

/**
 * 读回宿主给出的「上一张卡的可比投影」；形状不成立就整块丢弃。
 *
 * 丢一条对比只意味着卡片少说一句话，绝不该让整次预检失败 —— 一次只读体检的结论
 * 比一句"和上一版比怎样"重要得多（`docs/26` §二十一 K10）。
 */
function previousPlanOf(raw: unknown): HandoffComparablePlan | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const bag = raw as Record<string, unknown>
  if (typeof bag.goal !== 'string' || typeof bag.acceptance !== 'string' || typeof bag.discipline !== 'string') {
    return undefined
  }
  if (!Array.isArray(bag.tasks) || !Array.isArray(bag.probes)) return undefined
  const tasks: HandoffComparableTask[] = []
  for (const item of bag.tasks) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return undefined
    const task = item as Record<string, unknown>
    if (typeof task.id !== 'string' || typeof task.title !== 'string') return undefined
    if (!Array.isArray(task.scope) || !task.scope.every(entry => typeof entry === 'string')) return undefined
    if (!Array.isArray(task.dependsOn) || !task.dependsOn.every(entry => typeof entry === 'string')) return undefined
    if (!Array.isArray(task.carryIn)) return undefined
    const carryIn: { from: string; path: string }[] = []
    for (const entry of task.carryIn) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return undefined
      const shaped = entry as Record<string, unknown>
      if (typeof shaped.from !== 'string' || typeof shaped.path !== 'string') return undefined
      carryIn.push({ from: shaped.from, path: shaped.path })
    }
    tasks.push({ id: task.id, title: task.title, scope: task.scope, dependsOn: task.dependsOn, carryIn })
  }
  const probes: { taskId: string; command: string }[] = []
  for (const item of bag.probes) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return undefined
    const probe = item as Record<string, unknown>
    if (typeof probe.taskId !== 'string' || typeof probe.command !== 'string') return undefined
    probes.push({ taskId: probe.taskId, command: probe.command })
  }
  return { goal: bag.goal, acceptance: bag.acceptance, discipline: bag.discipline, tasks, probes }
}

/**
 * 读回预检回答里的指纹。
 *
 * 形状不成立的行**静默丢弃**：预检与发车在同一次 `act` 里前后脚发生，丢一条指纹
 * 只意味着这一条少了「来源没被改过」的证明，不该让整张卡发不出去。
 */
function digestsOf(raw: unknown): CarryInDigestRow[] {
  if (!Array.isArray(raw)) return []
  const rows: CarryInDigestRow[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const bag = item as Record<string, unknown>
    if (typeof bag.taskId !== 'string' || bag.taskId.trim() === '') continue
    if (typeof bag.from !== 'string' || bag.from.trim() === '') continue
    if (typeof bag.path !== 'string' || bag.path.trim() === '') continue
    if (typeof bag.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(bag.sha256)) continue
    rows.push({ taskId: bag.taskId.trim(), from: bag.from.trim(), path: bag.path.trim(), sha256: bag.sha256 })
  }
  return rows
}

/** A string field of a host answer, or undefined when it is not a non-empty string. */
function textOf(value: unknown, key: string): string | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const field = (value as Record<string, unknown>)[key]
  return typeof field === 'string' && field !== '' ? field : undefined
}

/**
 * 把一次点击拆成「卡片控件」与「排期请求」两部分。
 *
 * 两种线上形状都接受，因为两者是同一组键、同一份共享校验，结论不可能不一致：
 *
 *   · `{ ...controls, schedule: { mode, scheduledAt?, label? } }`（卡片 UI 的规范形状）
 *   · `{ ...controls, mode, scheduledAt?, label? }`（同一组键平铺在控件旁边）
 *
 * 缺省 = `immediate`：重启前已经加载在浏览器里的旧卡片不带任何排期字段，
 * 它必须与改动前逐字节同形地发车。
 */
function splitSchedulePayload(payload: Readonly<Record<string, unknown>> | undefined):
  | { readonly handoff: Record<string, unknown>; readonly schedule: CardSchedulePayload }
  | { readonly error: string } {
  const rest: Record<string, unknown> = { ...(payload ?? {}) }
  const nested = rest.schedule
  delete rest.schedule
  let raw: unknown = nested
  if (raw === undefined && (Object.hasOwn(rest, 'mode') || Object.hasOwn(rest, 'scheduledAt') || Object.hasOwn(rest, 'label'))) {
    raw = {
      ...(Object.hasOwn(rest, 'mode') ? { mode: rest.mode } : {}),
      ...(Object.hasOwn(rest, 'scheduledAt') ? { scheduledAt: rest.scheduledAt } : {}),
      ...(Object.hasOwn(rest, 'label') ? { label: rest.label } : {}),
    }
  }
  delete rest.mode
  delete rest.scheduledAt
  delete rest.label
  if (raw === undefined) return { handoff: rest, schedule: { mode: 'immediate' } }
  const parsed = cardSchedulePayloadSchema.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return { error: `the clicked schedule does not match the card contract: ${issue.path.join('.')} ${issue.message}`.trim() }
  }
  return { handoff: rest, schedule: parsed.data }
}

interface ScheduleOnceInput {
  readonly schedule: CardSchedulePayload
  readonly attempt: number
  readonly plan: SupervisedHandoffPlan
  readonly payload: SupervisedHandoffPayload
  readonly checks: readonly HandoffCheckSummary[]
  readonly elapsedMs: number
  readonly digests: readonly CarryInDigestRow[]
  /** 这次点击产出的体检报告：冻进记录，到点原样带进 `guard.prepare`。 */
  readonly exam?: ExamReport
}

/**
 * R2: 预检通过之后，把卡片冻成一条待执行记录，到此为止。
 *
 * 这里**不**碰 `guard.prepare` / `anchor.start`：run 目录、工作树、会话都只在到点
 * 那一刻才出现（R12）。写进记录的是 `docs/29` §三 的一次定死清单 —— 卡片正文、
 * 点击选择、两个指纹、引入证明、源会话身份 —— 而不是任何会话内容。
 */
async function scheduleOnce(
  ctx: Context,
  agent: HandoffCardAgent,
  proposal: HandoffCardProposal,
  input: ScheduleOnceInput,
  record: (phase: string, data?: Record<string, unknown>) => HandoffCardResult,
): Promise<HandoffCardResult> {
  const { scheduledAt, label } = input.schedule
  if (scheduledAt === undefined || label === undefined) return refused('定时执行缺少时间')
  // 只读：`anchor.plan` 不建会话、不写台账；它给出的两个指纹就是到点时要复验的那两个。
  const planned = await anchorPlan({
    ctx,
    call: {
      op: 'anchor.plan',
      sessionId: agent.id,
      task: proposal.details.firstTask,
      goal: proposal.details.goal,
      acceptance: proposal.details.acceptance,
      discipline: proposal.details.discipline,
    },
  })
  if (!planned.ok) {
    return record('failed', {
      stage: 'plan',
      code: planned.error.code,
      error: planned.error.message,
      useWorktree: input.plan.useWorktree,
      checks: input.checks,
    })
  }
  const snapshotFingerprint = textOf(planned.value, 'snapshotFingerprint')
  const requestFingerprint = textOf(planned.value, 'requestFingerprint')
  const workspaceId = textOf(planned.value, 'workspaceId')
  const cwd = textOf(planned.value, 'cwd')
  if (snapshotFingerprint === undefined || requestFingerprint === undefined
    || workspaceId === undefined || cwd === undefined) {
    return record('failed', {
      stage: 'plan',
      error: 'anchor.plan returned no fingerprints',
      useWorktree: input.plan.useWorktree,
      checks: input.checks,
    })
  }
  let written
  try {
    written = await writeCardSchedule(ctx, {
      scheduledAt,
      label,
      sourceSessionId: agent.id,
      workspaceId,
      cwd,
      cardId: proposal.cardId,
      attempt: input.attempt,
      details: proposal.details,
      payload: input.payload,
      snapshotFingerprint,
      requestFingerprint,
      digests: input.digests,
      ...(input.exam === undefined ? {} : { exam: input.exam }),
    })
  } catch (error) {
    // R4：体检有红（或缺报告）的卡不许排期。拒绝发生在任何记录落盘之前，文案逐条
    // 列出红灯 id / 标题 / 怎么改，卡片在既有的错误位置显示它。
    if (error instanceof CardScheduleExamRefusedError) return refused(error.message)
    // The store refuses a second OPEN record for the same card inside its own lock
    // (R5). Two concurrent clicks both pass the pre-check above, so the loser must
    // read as "refused", never as a generic failure.
    if (error instanceof CardScheduleStoreError && error.code === 'conflict') return refused(error.message)
    return record('failed', {
      stage: 'schedule',
      error: error instanceof Error ? error.message : String(error),
      useWorktree: input.plan.useWorktree,
      checks: input.checks,
    })
  }
  // 记录已经落盘：计时器现在就要知道它，而不是等下一次重启补扫。
  nudgeCardSchedules(ctx)
  return record('scheduled', {
    scheduleId: written.scheduleId,
    scheduledAt: written.scheduledAt,
    label: written.label,
    notice: scheduleNoticeOf(written.label),
    checks: input.checks,
    elapsedMs: input.elapsedMs,
  })
}

/**
 * R7: 删掉那条记录，落到 `cancelled`。
 *
 * 取消不产生会话、台账、工作树或 tag：它只删自己那条 JSON。没有记录、卡片也不在
 * `scheduled` 时拒绝 —— 一次误点不该改写一张从没排过期的卡。
 */
async function cancelScheduleResult(
  ctx: Context,
  agent: HandoffCardAgent,
  proposal: HandoffCardProposal,
  current: HandoffCardDecision | undefined,
  record: (phase: string, data?: Record<string, unknown>) => HandoffCardResult,
): Promise<HandoffCardResult> {
  if (current?.phase === 'cancelled') return { status: 'settled', decision: current }
  let outcome: { readonly scheduleId?: string; readonly removed: boolean }
  try {
    outcome = await cancelCardSchedule(ctx, { cardId: proposal.cardId, sourceSessionId: agent.id })
  } catch (error) {
    return refused(`the plugin data directory is unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!outcome.removed && current?.phase !== 'scheduled') return refused('this card has no pending schedule')
  nudgeCardSchedules(ctx)
  return record('cancelled', outcome.scheduleId === undefined ? {} : { scheduleId: outcome.scheduleId })
}

/** The host `actionCards` kind for {@link SUPERVISED_HANDOFF_ACTION}. */
function kindOf(ctx: Context, cards: ActionCardsHostFace) {
  return {
    action: SUPERVISED_HANDOFF_ACTION,
    details: supervisedHandoffDetailsSchema,
    verbs: VERBS,
    openPhases: OPEN_PHASE_LIST,
    statusGuidance:
      'Supervised handoff cards: preflight-ok means the read-only checks passed and nothing was created yet; '
      + 'preflight-failed carries the red lights, so fix them or change the models and retry; '
      + 'scheduled means the card is waiting for its one-shot time and NOTHING has been created yet — '
      + 'cancel-schedule deletes that record, and a launch click is refused until it is cancelled; '
      + 'missed means the host was not running at the time (never caught up) and the card offers an immediate launch; '
      + 'launch-failed keeps the readable reason from the clock and offers an immediate launch too; '
      + 'cancelled means the schedule was deleted and the card is terminal; '
      + 'launched means the conversation exists and a second click never creates another; '
      + 'failed keeps the readable reason for a retry; dismissed means the user declined this proposal.',
    // 状态行不触发任何一轮模型：这些字段只是下一次 pre-step 的通知文本里的内容。
    // `notice` 就是 R3 的那一句话（宿主没有可渲染的非 turn 消息时的退路）。
    statusFields: ['sessionId', 'runId', 'worktreeBranch', 'stage', 'error', 'scheduleId', 'scheduledAt', 'label', 'notice'],
    async act(
      agent: HandoffCardAgent,
      proposal: HandoffCardProposal,
      verb: string,
      payload: Readonly<Record<string, unknown>> | undefined,
    ): Promise<HandoffCardResult> {
      // ── red line 3: a launched card is terminal ────────────────────────────
      const current = decisionOf(cards.view(agent.session), proposal.cardId)
      if (current?.phase === 'launched') return { status: 'settled', decision: current }

      // 每条记录都带上「这是第几次尝试」：失败之后的点击据此推进，同一次点击的幂等
      // 重试据此保持不变（见 {@link attemptOfDecision}）。
      const attempt = attemptOfDecision(current)
      const record = (phase: string, data: Record<string, unknown> = {}): HandoffCardResult =>
        recordOf(cards, agent, proposal, phase, { attempt, ...data })

      // ── R7: 取消是排期唯一的出口，它不需要任何预检 ────────────────────────
      if (verb === CARD_SCHEDULE_CANCEL_VERB) {
        return await cancelScheduleResult(ctx, agent, proposal, current, record)
      }
      if (verb !== 'preflight' && verb !== 'launch') return refused(`unknown verb: ${verb}`)

      // ── R6: 排期中只给「取消排期」；Host 对 launch 也拒绝 ─────────────────
      // 取消是**终态**：取消之后这张卡不会再有「立即执行」，所以这句话不能指向它。
      // （docs/29 R7 给出的唯一出口是回到这张卡之前的那轮对话。）
      if (current?.phase === 'scheduled') {
        return refused('这张卡已经排期；取消排期会终止这次定时，之后要重新创建，请回到这张卡之前的那轮对话，点击「在新对话中分支」')
      }
      // R7 说得很清楚：取消之后要重新创建，请回到这张卡之前的那轮对话。
      if (current?.phase === 'cancelled') {
        return refused('这张卡已经取消；要重新创建，请回到这张卡之前的那轮对话，点击「在新对话中分支」')
      }

      const split = splitSchedulePayload(payload)
      if ('error' in split) return refused(split.error)
      const schedule = split.schedule

      const parsed = supervisedHandoffPayloadSchema.safeParse(split.handoff)
      if (!parsed.success) {
        const issue = parsed.error.issues[0]
        return refused(`the clicked controls do not match the card contract: ${issue.path.join('.')} ${issue.message}`.trim())
      }
      const merged = supervisedHandoffPlanOf(proposal.details, parsed.data)
      if (!merged.ok) return refused(merged.reason)
      const plan = merged.plan

      // ── R4/R5: 非法时刻与占用在跑探针之前就拒绝（一次非法点击不该跑一遍预检）──
      if (verb === 'launch' && schedule.mode === 'once') {
        const problem = cardScheduleProblemOf(schedule, Date.now())
        if (problem !== null) return refused(problem)
        try {
          const open = await openCardScheduleOfDb(ctx, { cardId: proposal.cardId, sourceSessionId: agent.id })
          if (open !== undefined) {
            return refused(`这张卡已经排期到 ${open.label}；请先「取消排期」，再重新设定时间`)
          }
        } catch (error) {
          return refused(`the plugin data directory is unavailable: ${error instanceof Error ? error.message : String(error)}`)
        }
      }

      // ── the pre-flight runs for BOTH verbs ────────────────────────────────
      const preflight = await preflightOf(ctx, agent.id, proposal.cardId, proposal.details, merged)
      if (!preflight.ok) {
        return record('preflight-failed', { error: preflight.reason })
      }
      const blocked = handoffBlockedByOf(preflight.checks)
      if (verb === 'preflight' || blocked) {
        return record(blocked ? 'preflight-failed' : 'preflight-ok', {
          checks: preflight.checks,
          elapsedMs: preflight.elapsedMs,
          ...(blocked ? { error: 'a red light blocks the launch' } : {}),
          // 上一张同类卡的可比投影随预检一起回来（`docs/26` §二十一）：手动"仅预检"
          // 与卡片挂载时的自动预检因此说的是同一件事。
          ...(preflight.previousPlan === undefined ? {} : { previousPlan: preflight.previousPlan }),
          ...(preflight.exam === undefined ? {} : { exam: preflight.exam }),
        })
      }

      // ── R2: 排期到这里就结束（预检已通过，其余什么都不建）──────────────────
      if (schedule.mode === 'once') {
        return await scheduleOnce(ctx, agent, proposal, {
          schedule,
          attempt,
          plan,
          payload: parsed.data,
          checks: preflight.checks,
          elapsedMs: preflight.elapsedMs,
          digests: preflight.digests,
          ...(preflight.exam === undefined ? {} : { exam: preflight.exam }),
        }, record)
      }

      // ── red line 2: only a green pre-flight reaches the write path ────────
      record('launching', { checks: preflight.checks, elapsedMs: preflight.elapsedMs })

      // 点击与到点是**同一个**发车函数（`createHandoffConversation`）：同一份卡片正文、
      // 同一组指纹、同一个 `handoff-<cardId 指纹>-<attempt>` operationId。失败之后
      // 绝不把上次的现场交回去（`docs/26` §十九 G11）。
      const created = await createHandoffConversation(ctx, {
        sessionId: agent.id,
        cardId: proposal.cardId,
        attempt,
        details: proposal.details,
        payload: parsed.data,
        digests: preflight.digests,
        // 点击发车与到点发车走同一个函数：卡片身份 + 本轮体检报告一起交出去，
        // 宿主据此执行双绿门；少了报告就是「这张卡还没体检」，不会静默放行。
        ...(preflight.exam === undefined ? {} : { exam: preflight.exam }),
      })
      if (!created.ok) {
        return record('failed', {
          stage: created.stage,
          ...(created.code === undefined ? {} : { code: created.code }),
          error: created.error,
          ...(created.runId === undefined ? {} : { runId: created.runId }),
          useWorktree: created.useWorktree,
          ...(created.worktreeBranch === undefined ? {} : { worktreeBranch: created.worktreeBranch }),
          checks: preflight.checks,
          // 失败记录同样带上本轮体检（additive）：卡片据此继续列出红灯并禁用
          // 「发车/定时」，而不是因为「记录里有 checks、没有 exam」把按钮重新放开。
          ...(preflight.exam === undefined ? {} : { exam: preflight.exam }),
        })
      }
      return record('launched', {
        sessionId: created.sessionId,
        runId: created.runId,
        ...(created.title === undefined ? {} : { title: created.title }),
        ...(created.mode === undefined ? {} : { mode: created.mode }),
        ...(created.worktreeBranch === undefined ? {} : { worktreeBranch: created.worktreeBranch }),
        ...(created.preparedBranch === undefined ? {} : { preparedBranch: created.preparedBranch }),
        checks: preflight.checks,
      })
    },
  }
}

/**
 * Arm the supervised-handoff card kind whenever the Host composes `actionCards`.
 *
 * Defensive by contract: no `actionCards` service, a hostile registry or a
 * duplicate action leaves the plugin — and the redline panel — fully working.
 *
 * @param ctx - the host context the plugin was applied to.
 */
export function registerSupervisedHandoffActionCard(ctx: Context): void {
  try {
    ctx.inject(['actionCards'], (c) => {
      const cards = c.get('actionCards') as ActionCardsHostFace | undefined
      if (cards === undefined) return
      if (typeof cards.register !== 'function' || typeof cards.record !== 'function' || typeof cards.view !== 'function') return
      try {
        c.effect(() => cards.register(kindOf(c, cards)), CARD_EFFECT_LABEL)
      } catch {
        // A duplicate action or a registry that refuses must never take the
        // panel down: the card is an enhancement, the panel is the product.
      }
    })
  } catch {
    // A harness without an injectable fiber simply never mounts the card.
  }
}
