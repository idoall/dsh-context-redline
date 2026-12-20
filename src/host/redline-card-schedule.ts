/**
 * 一次性排期：把「这张卡什么时候开跑」变成一条插件数据目录里的记录，
 * 到点再用**与点击完全相同**的发车函数创建会话（`docs/29` R2–R13）。
 *
 * ── 为什么发车函数必须共用 ────────────────────────────────────────────────
 * 定时不是第二条创建路径。`createHandoffConversation` 就是卡片点击走到的那四步：
 * `guard.prepare → anchor.plan → anchor.start`（operationId 由卡片 + attempt 派生），
 * 排期只多了一层「记录什么时候轮到它」。点击与到点因此不可能冻结出两个不同的会话：
 * 同一份卡片正文、同一份点击选择、同一组指纹、同一个 attempt。
 *
 * ── 零模型调用 ────────────────────────────────────────────────────────────
 * 等待期只有插件自己的 `setTimeout`（`unref`）与启动补扫，没有 `agent.followup`，
 * 也没有任何一轮对话：排期成功的「状态消息」走卡片的状态字段（R3 的退路），
 * 不写源会话。
 *
 * ── 依赖方向 ──────────────────────────────────────────────────────────────
 * 这个模块**不** import `redline-action-card`（卡片侧 import 它）。卡片注册表的面
 * 在这里只以一个最小接口出现：宿主没有 `actionCards` 时，记录照常到点创建会话，
 * 只是没有卡片可以被改状态。
 */

import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { DANGER_FULL_ACCESS } from '../shared/redline-permission'
import type { RedlineCall } from '../shared/redline-route'
import type { CardSchedulePhase } from '../shared/redline-card-schedule'
import { examGateOf, examReportOf, type ExamReport } from '../shared/redline-exam'
import {
  SUPERVISED_HANDOFF_ACTION,
  handoffProbeDefsOf,
  handoffTaskTableOf,
  supervisedHandoffPlanOf,
  type SupervisedHandoffDetails,
  type SupervisedHandoffPayload,
  type SupervisedHandoffPlan,
} from '../shared/redline-action-card'
import { stableFingerprint } from '../redline/manifest'
import { anchorPlan, anchorStart } from './redline-anchor-ops'
import { REDLINE_DATA_DIR_NAME } from '../shared/redline-paths'
import { dshHomeOf } from './redline-domain'
import { guardPrepare } from './redline-guard-ops'
import {
  CARD_SCHEDULE_DIR_NAME,
  createCardScheduleStore,
  type CardScheduleRecord,
  type CardScheduleStore,
  type CarryInDigestRecord,
} from './redline-card-schedule-store'

/** The effect label one test can find the registration by. */
export const CARD_SCHEDULE_EFFECT_LABEL = 'dsh-context-redline: card schedule timer'

/**
 * `setTimeout` 的上限（大致 24.8 天）。排期最长 30 天，所以更远的记录先睡满
 * 这一段再重新计算：一次性长睡会被运行时按 32 位截断成 1ms，变成忙循环。
 */
export const MAX_TIMER_DELAY_MS = 2_147_000_000

/**
 * The shortest wake-up for a record that is already due.
 *
 * 一个到期却没能落定的记录若被安排成 0ms，`tick` 会在事件循环里空转；给一秒的
 * 下限让任何异常记录最多每秒重试一次，而不是把进程钉死。
 */
export const MIN_RETRY_DELAY_MS = 1000

/** R3 的那一句话；卡片状态行、记录与结论共用这一个拼写。 */
export function scheduleNoticeOf(label: string): string {
  return '任务已改成定时启动，启动时间 · ' + label
}

// ── the frozen digests ──────────────────────────────────────────────────────

/** 一条引入来源的指纹，按 `任务 + 来源 + 落点` 索引（F33）。 */
export type CarryInDigestRow = CarryInDigestRecord

// ── the ONE creation function (click and clock share it) ────────────────────

/** Everything the creation path needs, frozen the moment the human clicked. */
export interface FrozenHandoffLaunch {
  readonly sessionId: string
  readonly cardId: string
  readonly attempt: number
  readonly details: SupervisedHandoffDetails
  readonly payload: SupervisedHandoffPayload
  /** Present when the launch was scheduled: the fingerprints must still match. */
  readonly snapshotFingerprint?: string
  readonly requestFingerprint?: string
  /**
   * 体检报告（双绿门）：卡片点击与到点发车读的是同一份。
   *
   * 点击路径把它原样交给 `guard.prepare`；排期路径把它冻进记录，到点再读回来。
   * 缺失 = 没有可证明的体检（老记录）—— 宿主会按「这张卡还没体检」拒绝，绝不静默
   * 放行，也绝不在这里补一份假报告。
   */
  readonly exam?: ExamReport
  /** A run `guard.prepare` already minted for this launch; a retry must reuse it (R11). */
  readonly runId?: string
  /**
   * Persist the run id the instant `guard.prepare` answers, BEFORE any session is
   * created. A crash between the two would otherwise mint a second run on retry.
   */
  readonly onPrepared?: (runId: string) => Promise<void>
  readonly digests: readonly CarryInDigestRow[]
}

export type HandoffCreation =
  | {
    readonly ok: true
    readonly sessionId: string
    readonly runId: string
    readonly title?: string
    readonly mode?: string
    readonly worktreeBranch?: string
    readonly preparedBranch?: string
  }
  | {
    readonly ok: false
    readonly stage: 'plan' | 'prepare' | 'freeze' | 'start'
    readonly code?: string
    readonly error: string
    readonly runId?: string
    readonly useWorktree: boolean
    readonly worktreeBranch?: string
  }

/**
 * The `guard.prepare` call: the frozen card, exactly as the dialog freezes it.
 */
export function prepareCallOf(
  sessionId: string,
  details: SupervisedHandoffDetails,
  plan: SupervisedHandoffPlan,
  digests: readonly CarryInDigestRow[] = [],
  runId?: string,
  cardId?: string,
  exam?: ExamReport,
): RedlineCall {
  return {
    op: 'guard.prepare',
    sessionId,
    // 卡片身份是宿主兜底门的分支键：带了它，宿主就要求这份载荷必须带 exam。
    // 到点发车与点击发车必须发同一个键，否则定时会绕开双绿门。
    ...(cardId === undefined || cardId === '' ? {} : { cardId }),
    ...(exam === undefined ? {} : { exam }),
    ...(runId === undefined ? {} : { runId }),
    task: details.firstTask,
    goal: details.goal,
    acceptance: details.acceptance,
    discipline: details.discipline,
    tasks: handoffTaskTableOf(plan.tasks),
    probes: handoffProbeDefsOf(plan.probes),
    ...(plan.tasks.some(task => task.kind !== undefined)
      ? {
        taskKinds: Object.fromEntries(plan.tasks.flatMap(task => (task.kind === undefined
          ? []
          : [[task.id, task.kind] as const]))),
      }
      : {}),
    ...(plan.tasks.every(task => (task.carryIn ?? []).length === 0)
      ? {}
      : {
        carryIn: plan.tasks.flatMap(task => (task.carryIn ?? [])
          .map(entry => ({
            taskId: task.id,
            from: entry.from,
            path: entry.path,
            ...digestForOf(digests, task.id, entry.from, entry.path),
          }))),
      }),
    ...(plan.strictMode.enforce ? { enforcement: 'enforce' as const } : {}),
    ...(plan.useWorktree ? { worktree: true } : {}),
    ...(plan.useWorktree && plan.worktreeFrom !== undefined ? { worktreeFrom: plan.worktreeFrom } : {}),
    ...(plan.executor === undefined ? {} : { executor: plan.executor }),
    ...(plan.executorFallback === undefined ? {} : { executorFallback: plan.executorFallback }),
    ...(plan.evaluator === undefined ? {} : { evaluator: plan.evaluator }),
    ...(plan.evaluatorFallback === undefined ? {} : { evaluatorFallback: plan.evaluatorFallback }),
    ...(plan.visualEnabled
      ? {
        visual: {
          enabled: true,
          ...(plan.visual === undefined ? {} : { route: plan.visual }),
        },
      }
      : {}),
  }
}

/**
 * This pre-flight's fingerprint for one introduction, or `{}` (the field is
 * omitted entirely when there is none, so the wire shape is byte-identical).
 *
 * Matched on `task + source + destination`: source alone would attribute one
 * file to two tasks that carry it in, and the destination is exactly what tells
 * two introductions of the same source apart.
 */
function digestForOf(
  digests: readonly CarryInDigestRow[],
  taskId: string,
  from: string,
  path: string,
): { readonly sha256?: string } {
  const hit = digests.find(row => row.taskId === taskId && row.from === from && row.path === path)
  return hit === undefined ? {} : { sha256: hit.sha256 }
}

function textOf(value: unknown, key: string): string | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const field = (value as Record<string, unknown>)[key]
  return typeof field === 'string' && field !== '' ? field : undefined
}

/**
 * Create the anchored conversation this click/firing asked for.
 *
 * This is the ONLY creation path: an immediate click and a clock firing both
 * reach `anchor.start` through here with the same operation id, the same frozen
 * text and the same model configuration.
 *
 * @param ctx - the host context the plugin was applied to.
 * @param input - everything frozen at confirmation time.
 */
export async function createHandoffConversation(
  ctx: Context,
  input: FrozenHandoffLaunch,
): Promise<HandoffCreation> {
  const merged = supervisedHandoffPlanOf(input.details, input.payload)
  if (!merged.ok) return { ok: false, stage: 'plan', error: merged.reason, useWorktree: false }
  const plan = merged.plan

  const prepared = await guardPrepare({
    ctx,
    // A frozen run id is handed back so a retry lands on the SAME ledger (and the
    // same checkout): `prepareGuardRun` is idempotent for an unbound run.
    call: prepareCallOf(input.sessionId, input.details, plan, input.digests, input.runId, input.cardId, input.exam),
  })
  if (!prepared.ok) {
    return {
      ok: false,
      stage: 'prepare',
      code: prepared.error.code,
      error: prepared.error.message,
      useWorktree: plan.useWorktree,
    }
  }
  const runId = textOf(prepared.value, 'runId')
  if (runId === undefined) {
    return {
      ok: false,
      stage: 'prepare',
      error: 'guard.prepare returned no run id',
      useWorktree: plan.useWorktree,
    }
  }
  const worktreePath = textOf(prepared.value, 'worktreePath')
  const preparedBranch = textOf(prepared.value, 'worktreeBranch')

  // Freeze the run id NOW: everything below (plan, start) may be interrupted, and
  // a retry that cannot name this run would create a second one (R11).
  if (input.onPrepared !== undefined && input.runId !== runId) {
    try {
      await input.onPrepared(runId)
    } catch (error) {
      return {
        ok: false,
        stage: 'freeze',
        error: error instanceof Error ? error.message : String(error),
        runId,
        useWorktree: plan.useWorktree,
      }
    }
  }

  const draft = {
    task: input.details.firstTask,
    goal: input.details.goal,
    acceptance: input.details.acceptance,
    discipline: input.details.discipline,
  }
  // The fingerprints `anchor.start` re-proves are computed from the draft alone;
  // planning with the same bytes keeps "what the human saw" honest.
  const planned = await anchorPlan({ ctx, call: { op: 'anchor.plan', sessionId: input.sessionId, ...draft } })
  if (!planned.ok) {
    return {
      ok: false,
      stage: 'plan',
      code: planned.error.code,
      error: planned.error.message,
      runId,
      useWorktree: plan.useWorktree,
    }
  }
  const snapshotFingerprint = textOf(planned.value, 'snapshotFingerprint')
  const requestFingerprint = textOf(planned.value, 'requestFingerprint')
  if (snapshotFingerprint === undefined || requestFingerprint === undefined) {
    return {
      ok: false,
      stage: 'plan',
      error: 'anchor.plan returned no fingerprints',
      runId,
      useWorktree: plan.useWorktree,
    }
  }
  // A scheduled launch froze these bytes at confirmation time. If they no longer
  // match, the card the human confirmed is not the card on disk any more: refuse
  // instead of silently creating a conversation from the wrong text.
  if ((input.snapshotFingerprint !== undefined && input.snapshotFingerprint !== snapshotFingerprint)
    || (input.requestFingerprint !== undefined && input.requestFingerprint !== requestFingerprint)) {
    return {
      ok: false,
      stage: 'plan',
      code: 'draftsChanged',
      error: 'the frozen card changed after it was scheduled',
      runId,
      useWorktree: plan.useWorktree,
    }
  }

  const started = await anchorStart({
    ctx,
    call: {
      op: 'anchor.start',
      sessionId: input.sessionId,
      // Deterministic per CARD and attempt: an idempotent retry resumes the SAME
      // session while a retry after a definite failure is a brand-new identity.
      operationId: 'handoff-' + stableFingerprint(input.cardId) + '-' + String(input.attempt),
      ...draft,
      guardRunId: runId,
      ...(worktreePath === undefined ? {} : { guardWorktreePath: worktreePath }),
      ...(plan.dangerFullAccess ? { permissionPreset: DANGER_FULL_ACCESS } : {}),
      ...(plan.useWorktree ? { worktree: true } : {}),
      ...(plan.useWorktree && plan.worktreeFrom !== undefined ? { worktreeFrom: plan.worktreeFrom } : {}),
      ...(plan.executor === undefined ? {} : { config: plan.executor }),
      snapshotFingerprint,
      requestFingerprint,
    },
  })
  if (!started.ok) {
    return {
      ok: false,
      stage: 'start',
      code: started.error.code,
      error: started.error.message,
      runId,
      useWorktree: plan.useWorktree,
      ...(preparedBranch === undefined ? {} : { worktreeBranch: preparedBranch }),
    }
  }
  const createdSessionId = textOf(started.value, 'sessionId')
  if (createdSessionId === undefined) {
    return {
      ok: false,
      stage: 'start',
      error: 'anchor.start returned no session id',
      runId,
      useWorktree: plan.useWorktree,
    }
  }
  return {
    ok: true,
    sessionId: createdSessionId,
    runId,
    ...(textOf(started.value, 'title') === undefined ? {} : { title: textOf(started.value, 'title') }),
    ...(textOf(started.value, 'mode') === undefined ? {} : { mode: textOf(started.value, 'mode') }),
    ...(textOf(started.value, 'worktreeBranch') === undefined ? {} : { worktreeBranch: textOf(started.value, 'worktreeBranch') }),
    ...(preparedBranch === undefined ? {} : { preparedBranch }),
  }
}

// ── the record side: write / find / cancel ──────────────────────────────────

/**
 * 一张带红灯的卡被拿来排期时抛出的拒绝（R4）。
 *
 * 为什么用异常而不是返回一个空洞记录：`writeCardSchedule` 的回答只有一个形状
 * （落盘的那条记录）。一次拒绝没有记录可交，硬造一条就等于让磁盘上多出一条
 * 「等着到点失败」的排期 —— 那正是 2026-12-16 的事故现场。调用方据此回一句可读
 * 原因，卡面显示在既有错误位置。
 */
export class CardScheduleExamRefusedError extends Error {
  readonly code = 'exam.refused'

  constructor(message: string) {
    super(message)
    this.name = 'CardScheduleExamRefusedError'
  }
}

/**
 * 这张卡的体检允许它被排期吗？`null` = 允许，否则返回逐条列出红灯的可读原因。
 *
 * 判据只有一处：`examGateOf`（与 `guard.prepare` 的双绿门同一个函数）。缺报告
 * 也拒绝 —— 「没体检」不是通过，到点会变成一次谁也解释不清的失败。
 * 文案与 `guard.prepare` 的拒绝口径一致（同一句话 + 逐条 id/标题/怎么改）。
 */
export function scheduleExamRefusalOf(exam: ExamReport | null | undefined): string | null {
  if (exam === null || exam === undefined) {
    // 旧客户端缓存与老宿主的两种现场都会落到这里，所以文案必须能照着做：
    // 先刷新卡片（重开页面）排除「这次回答不带体检」的旧缓存，仍然出现就是宿主太老。
    return '这张卡没有可用的体检报告：先刷新卡片（重开页面）再试一次；'
      + '刷新后仍然出现，说明这份预检回答本身不带体检（老宿主），需要升级宿主后再定时创建'
  }
  const gate = examGateOf(exam)
  if (gate === null) return null
  const reds = exam.items
    .filter(item => item.level === 'red')
    .map(item => item.id + '「' + item.title + '」'
      + (item.fix === undefined || item.fix.trim() === '' ? '' : '：' + item.fix.trim()))
  return '这张卡不能定时创建：' + gate.message
    + (reds.length === 0 ? '' : '。红灯：' + reds.join('；'))
}

/** The card registry, as far as the clock consumes it. */
interface CardDecisionRecorder {
  record(
    agent: unknown,
    decision: { readonly cardId: string; readonly action: string; readonly phase: string; readonly data?: Record<string, unknown> },
  ): void
}

interface CardRegistryFace extends Partial<CardDecisionRecorder> {
  view?(session: unknown): { readonly decisions: Readonly<Record<string, unknown>> }
}

interface SourceAgentFace {
  readonly id: string
  readonly session: unknown
}

/** What a scheduling click hands to the store (already validated by the card). */
export interface CardScheduleWrite {
  readonly scheduledAt: string
  readonly label: string
  readonly sourceSessionId: string
  readonly workspaceId: string
  readonly cwd: string
  readonly cardId: string
  readonly attempt: number
  readonly details: SupervisedHandoffDetails
  readonly payload: SupervisedHandoffPayload
  readonly snapshotFingerprint: string
  readonly requestFingerprint: string
  readonly digests: readonly CarryInDigestRow[]
  /**
   * 发车口要的双绿证明。**缺省 / 有红 = 不许排期**（{@link scheduleExamRefusalOf}）：
   * 红灯卡在创建处就被拒绝，而不是冻进记录等到点再炸（2026-12-16 的事故）。
   */
  readonly exam?: ExamReport
}

/** The record still waiting for its moment: `pending` (or a crash leftovers). */
export function openCardScheduleOf(
  records: readonly CardScheduleRecord[],
  filter: { readonly cardId: string; readonly sourceSessionId: string },
): CardScheduleRecord | undefined {
  return records.find(record => record.cardId === filter.cardId
    && record.sourceSessionId === filter.sourceSessionId
    && (record.state === 'pending' || record.state === 'firing'))
}

/**
 * Write one pending record; the caller nudges the scheduler afterwards.
 *
 * 创建前的体检闸机就在这里（而不是只在卡片的 `act` 里）：这是**唯一**写排期记录
 * 的入口，任何将来的调用方都绕不过去。读取历史记录（`list` / `openCardScheduleOfDb`）
 * 完全不看体检 —— 已经排上、已经失败的卡必须照样能读、能取消。
 */
export async function writeCardSchedule(
  ctx: Context,
  input: CardScheduleWrite,
  now: number = Date.now(),
): Promise<CardScheduleRecord> {
  const refusal = scheduleExamRefusalOf(input.exam)
  if (refusal !== null) throw new CardScheduleExamRefusedError(refusal)
  const store = createCardScheduleStore(ctx)
  return await store.create({
    scheduledAt: input.scheduledAt,
    label: input.label,
    sourceSessionId: input.sourceSessionId,
    workspaceId: input.workspaceId,
    cwd: input.cwd,
    cardId: input.cardId,
    attempt: input.attempt,
    frozen: {
      details: input.details,
      payload: input.payload,
      snapshotFingerprint: input.snapshotFingerprint,
      requestFingerprint: input.requestFingerprint,
      carryInDigests: [...input.digests],
      // 报告不是卡片正文：单独进冻结块，但不参与冻结哈希（哈希由 details/payload 派生）。
      ...(input.exam === undefined ? {} : { exam: input.exam }),
    },
    now,
  })
}

/** The open record of one card, or undefined when nothing is waiting. */
export async function openCardScheduleOfDb(
  ctx: Context,
  filter: { readonly cardId: string; readonly sourceSessionId: string },
): Promise<CardScheduleRecord | undefined> {
  return openCardScheduleOf(await createCardScheduleStore(ctx).list(), filter)
}

/**
 * Delete the open record of one card; returns what was removed.
 *
 * A missing record is not an error: the handler still records `cancelled`, so a
 * hand-edited card can always be parked.
 */
export async function cancelCardSchedule(
  ctx: Context,
  filter: { readonly cardId: string; readonly sourceSessionId: string },
): Promise<{ readonly scheduleId?: string; readonly scheduleIds: readonly string[]; readonly removed: boolean }> {
  const store = createCardScheduleStore(ctx)
  // By CARD, not by record: one leftover pending row would still fire at T, so a
  // cancel has to sweep every open row of this card in ONE lock.
  const scheduleIds = await store.removeOpen(filter)
  const first = scheduleIds.at(0)
  return {
    scheduleIds,
    ...(first === undefined ? {} : { scheduleId: first }),
    removed: scheduleIds.length > 0,
  }
}

// ── the clock ───────────────────────────────────────────────────────────────

/** A timer handle: `unref` keeps the host free to exit while a schedule waits. */
export interface CardScheduleTimer {
  unref?(): void
  cancel?(): void
}

export interface CardSchedulerOptions {
  /** Epoch milliseconds; injectable so the requirement table, not the wall clock, decides. */
  readonly now?: () => number
  /** Timer factory; injectable for the same reason. */
  readonly setTimer?: (delayMs: number, run: () => void) => CardScheduleTimer
  /** The record store; injectable so a test can make one read fail. */
  readonly store?: () => CardScheduleStore
}

export interface CardScheduleScheduler {
  /** Startup pass: mark what the host slept through, retry a crash, arm the next timer. */
  start(): Promise<void>
  /** Fire every record whose moment has come, then re-arm. */
  tick(): Promise<void>
  /** Recompute the timer from disk without firing anything. */
  arm(): void
  dispose(): void
}

/**
 * One scheduler per plugin data directory.
 *
 * Keyed by the harness home, not by the Cordis context object: `apply` receives a
 * fiber-bound context while a caller (and a test) holds the root one, so object
 * identity would hand out nothing at all.
 */
const SCHEDULERS = new Map<string, CardScheduleScheduler>()

function schedulerKeyOf(ctx: Context): string | null {
  const home = dshHomeOf(ctx)
  // 数据目录由 `REDLINE_DATA_DIR_NAME` 一处决定（`namespace-contract` 面 7 校验）：
  // 这里拼的是它下面的子目录，不是第二份目录名。
  return home === null ? null : join(home, REDLINE_DATA_DIR_NAME, CARD_SCHEDULE_DIR_NAME)
}

/** The scheduler armed for one host context (test and inspection handle). */
export function cardSchedulerOf(ctx: Context): CardScheduleScheduler | undefined {
  const key = schedulerKeyOf(ctx)
  return key === null ? undefined : SCHEDULERS.get(key)
}

/** Ask the armed scheduler to re-arm after a record was written or deleted. */
export function nudgeCardSchedules(ctx: Context): void {
  const key = schedulerKeyOf(ctx)
  if (key === null) return
  SCHEDULERS.get(key)?.arm()
}

function archivedSessionIdsOf(ctx: Context): readonly string[] {
  const registry = ctx.get('workspaceRegistry') as { archivedSessionIds?: unknown } | undefined
  const ids = registry?.archivedSessionIds
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : []
}

/**
 * Resolve the source session's live agent, activating a persisted one.
 *
 * R9 needs a definite answer, and "the tab is closed" is not "the session is
 * gone": `sessionController.resolveAgent` resumes a persisted session and answers
 * `session/not-found` for an archived or deleted one. Without that service the
 * live registry is the only witness, and a missing one counts as gone.
 */
interface SourceResolution {
  readonly ok: boolean
  readonly agent?: SourceAgentFace
  readonly missing?: boolean
  readonly detail?: string
}

async function resolveSourceAgent(ctx: Context, sessionId: string): Promise<SourceResolution> {
  const controller = ctx.get('sessionController') as {
    resolveAgent?(id: string): Promise<unknown>
  } | undefined
  if (typeof controller?.resolveAgent === 'function') {
    try {
      const found = await controller.resolveAgent(sessionId) as
        { agent?: SourceAgentFace; error?: { code?: unknown } | null } | null | undefined
      if (found?.error !== undefined && found.error !== null) {
        const code = found.error.code
        return { ok: false, missing: code === 'session/not-found', detail: typeof code === 'string' ? code : undefined }
      }
      if (found?.agent !== undefined) return { ok: true, agent: found.agent }
    } catch (error) {
      return { ok: false, missing: false, detail: error instanceof Error ? error.message : String(error) }
    }
  }
  const live = liveSourceAgentOf(ctx, sessionId)
  if (live !== undefined) return { ok: true, agent: live }
  return { ok: false, missing: true }
}

/**
 * The already-live agent of a session, or undefined.
 *
 * Used as a fallback when ACTIVATION failed: the session may still be open, and a
 * failed activation must not be the reason the card never learns what happened.
 */
function liveSourceAgentOf(ctx: Context, sessionId: string): SourceAgentFace | undefined {
  const agents = ctx.get('agents') as { get?(id: string): unknown } | undefined
  const live = agents?.get?.(sessionId)
  return live !== null && typeof live === 'object' ? live as SourceAgentFace : undefined
}

/** Record one card decision, ignoring a registry that refuses (the record still exists). */
function recordDecision(
  ctx: Context,
  agent: SourceAgentFace | undefined,
  decision: { readonly cardId: string; readonly phase: CardSchedulePhase | 'launched'; readonly data: Record<string, unknown> },
): void {
  if (agent === undefined) return
  const cards = ctx.get('actionCards') as CardRegistryFace | undefined
  if (cards === undefined || typeof cards.record !== 'function') return
  try {
    cards.record(agent, {
      cardId: decision.cardId,
      action: SUPERVISED_HANDOFF_ACTION,
      phase: decision.phase,
      data: decision.data,
    })
  } catch (error) {
    ctx.logger.warn('dsh-context-redline: cannot record the scheduled card decision (' + (error instanceof Error ? error.message : String(error)) + ')')
  }
}

function scheduleDataOf(record: CardScheduleRecord, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    attempt: record.attempt,
    scheduleId: record.scheduleId,
    scheduledAt: record.scheduledAt,
    label: record.label,
    ...extra,
  }
}

/** Terminal record states never fire again. */
function isTerminal(state: CardScheduleRecord['state']): boolean {
  return state === 'fired' || state === 'failed' || state === 'missed' || state === 'cancelled'
}

/**
 * Mark one record missed: nothing was created and nothing ever will be.
 *
 * R9 keeps the sentence out of an unwritable source session: when the session is
 * archived/deleted there is no agent to record on, so the record itself is the
 * only trace (the card cannot be opened either).
 */
async function settleMissed(
  ctx: Context,
  store: CardScheduleStore,
  record: CardScheduleRecord,
  reason: string,
): Promise<void> {
  try {
    await store.update(record.scheduleId, { state: 'missed', error: reason })
  } catch {
    return
  }
  const resolved = await resolveSourceAgent(ctx, record.sourceSessionId).catch(() => undefined)
  recordDecision(ctx, resolved?.ok === true ? resolved.agent : undefined, {
    cardId: record.cardId,
    phase: 'missed',
    data: scheduleDataOf(record, {
      error: reason,
      notice: '这张卡的定时启动没有执行（' + reason + '）。要现在创建，请点「立即执行」。',
    }),
  })
}

/** Mark one record failed (R11's terminal answer): the card offers 立即执行 again. */
async function settleFailed(
  ctx: Context,
  store: CardScheduleStore,
  record: CardScheduleRecord,
  agent: SourceAgentFace | undefined,
  failure: { readonly stage: string; readonly error: string; readonly runId?: string },
): Promise<void> {
  try {
    await store.update(record.scheduleId, { state: 'failed', error: failure.stage + ': ' + failure.error })
  } catch (error) {
    // Swallowing this is what used to keep the record `pending` after a failed
    // activation: every arm then produced a 0ms timer and the tick looped. The
    // card still has to learn the truth, so the failure is logged — never lost.
    ctx.logger.warn('dsh-context-redline: cannot mark the scheduled card failed ('
      + (error instanceof Error ? error.message : String(error)) + ')')
  }
  recordDecision(ctx, agent, {
    cardId: record.cardId,
    phase: 'launch-failed',
    data: scheduleDataOf(record, {
      stage: failure.stage,
      error: failure.error,
      ...(failure.runId === undefined ? {} : { runId: failure.runId }),
      notice: '定时启动失败：' + failure.error + '。要重试，请点「立即执行」。',
    }),
  })
}

/**
 * Fire ONE due record with the frozen launch.
 *
 * The record is claimed (`firing`) BEFORE the creation starts, so a crash in the
 * middle leaves exactly the state R11 retries from. The creation itself is the
 * click's own function, with the frozen operation id.
 */
export async function fireCardSchedule(ctx: Context, record: CardScheduleRecord): Promise<void> {
  if (isTerminal(record.state)) return
  const store = createCardScheduleStore(ctx)

  // R9: an archived or deleted source session never gets a replacement.
  if (archivedSessionIdsOf(ctx).includes(record.sourceSessionId)) {
    await settleMissed(ctx, store, record, '源会话已归档')
    return
  }
  const resolved = await resolveSourceAgent(ctx, record.sourceSessionId)
  if (!resolved.ok) {
    if (resolved.missing) {
      await settleMissed(ctx, store, record, '源会话不存在')
    } else {
      // The failure is transient (the session may simply not be openable this
      // second), yet the record must still reach a terminal state. When the
      // session is live the card is told too, so it never stays on scheduled.
      await settleFailed(ctx, store, record, liveSourceAgentOf(ctx, record.sourceSessionId), {
        stage: 'activate',
        error: resolved.detail ?? '源会话无法打开',
      })
    }
    return
  }

  let claimed = record
  if (record.state !== 'firing') {
    try {
      claimed = await store.update(record.scheduleId, { state: 'firing' })
    } catch (error) {
      ctx.logger.warn('dsh-context-redline: cannot claim the scheduled card (' + (error instanceof Error ? error.message : String(error)) + ')')
      return
    }
  }

  // 到点发车与点击发车是同一个函数、同一份体检报告：记录里读不懂的报告按「没带」
  // 处理（宿主会用「这张卡还没体检」拒绝），绝不拼一份看起来像绿的报告。
  const frozenExam = examReportOf(claimed.frozen.exam)
  let created
  try {
    created = await createHandoffConversation(ctx, {
      sessionId: claimed.sourceSessionId,
      cardId: claimed.cardId,
      attempt: claimed.attempt,
      details: claimed.frozen.details,
      payload: claimed.frozen.payload,
      snapshotFingerprint: claimed.frozen.snapshotFingerprint,
      requestFingerprint: claimed.frozen.requestFingerprint,
      ...(frozenExam === null ? {} : { exam: frozenExam }),
      // R11: a crash after `guard.prepare` must reuse THIS run, not mint a second.
      ...(claimed.runId === undefined ? {} : { runId: claimed.runId }),
      onPrepared: async (runId: string) => { await store.update(claimed.scheduleId, { runId }) },
      digests: claimed.frozen.carryInDigests,
    })
  } catch (error) {
    created = {
      ok: false as const,
      stage: 'start' as const,
      error: error instanceof Error ? error.message : String(error),
      useWorktree: claimed.frozen.payload.useWorktree,
    }
  }
  if (!created.ok) {
    await settleFailed(ctx, store, claimed, resolved.agent, {
      stage: created.stage,
      error: created.error,
      ...(created.runId === undefined ? {} : { runId: created.runId }),
    })
    return
  }

  try {
    const fired = await store.update(claimed.scheduleId, { state: 'fired', firedAt: Date.now() })
    recordDecision(ctx, resolved.agent, {
      cardId: fired.cardId,
      phase: 'launched',
      data: scheduleDataOf(fired, {
        sessionId: created.sessionId,
        runId: created.runId,
        ...(created.title === undefined ? {} : { title: created.title }),
        ...(created.mode === undefined ? {} : { mode: created.mode }),
        ...(created.worktreeBranch === undefined ? {} : { worktreeBranch: created.worktreeBranch }),
        notice: '定时任务已启动。',
      }),
    })
  } catch (error) {
    // The session EXISTS. A failed state write must never turn into a second
    // creation: the record keeps `firing`, and R11's retry resumes the same
    // deterministic session instead of forking a new one.
    ctx.logger.warn('dsh-context-redline: created the scheduled card but could not record it ('
      + (error instanceof Error ? error.message : String(error)) + ')')
  }
}

/**
 * Arm the once-only schedule clock on this host context.
 *
 * The timer is the only thing the wait costs: no agent, no model call, no
 * session. A missing harness home simply arms nothing (the plugin still works).
 */
export function createCardScheduler(ctx: Context, options: CardSchedulerOptions = {}): CardScheduleScheduler {
  const now = options.now ?? (() => Date.now())
  const setTimer = options.setTimer ?? ((delayMs: number, run: () => void): CardScheduleTimer => {
    const timer = setTimeout(run, delayMs)
    // `unref` is what keeps a waiting schedule from pinning the host process.
    timer.unref()
    return { cancel: () => { clearTimeout(timer) } }
  })

  // An object, not a `let`: TypeScript narrows a captured `let` to its initial
  // value inside the closures below, which would make every stop check dead code.
  const state = { stopped: false }
  /** Read through a call so TypeScript never narrows the captured flag to `false`. */
  const isStopped = (): boolean => state.stopped
  let timer: CardScheduleTimer | undefined
  let chain: Promise<void> = Promise.resolve()

  const clear = (): void => {
    timer?.cancel?.()
    timer = undefined
  }

  const openStore = options.store ?? ((): CardScheduleStore => createCardScheduleStore(ctx))

  /**
   * Read every record, or `null` when the read itself failed.
   *
   * `null` is NOT `[]`: an empty answer means "nothing is waiting" and disarms the
   * clock, while a transient IO error must keep the timer that was already armed —
   * otherwise one bad read silently cancels a schedule nobody ever sees again.
   */
  const list = async (): Promise<readonly CardScheduleRecord[] | null> => {
    try {
      return await openStore().list()
    } catch (error) {
      ctx.logger.warn('dsh-context-redline: cannot read the card schedules (' + (error instanceof Error ? error.message : String(error)) + ')')
      return null
    }
  }

  const serial = (task: () => Promise<void>): Promise<void> => {
    const next = chain.then(task, task)
    chain = next.catch(() => undefined)
    return next
  }

  const armNow = async (): Promise<void> => {
    if (isStopped()) return
    const records = await list()
    if (isStopped()) return
    // A failed read keeps the timer that is already armed (see `list`).
    if (records === null) return
    let next: number | undefined
    for (const record of records) {
      // A terminal record — `failed` included — never wakes the clock again.
      if (record.state !== 'pending') continue
      const at = Date.parse(record.scheduledAt)
      if (!Number.isFinite(at)) continue
      if (next === undefined || at < next) next = at
    }
    clear()
    if (next === undefined) return
    const left = next - now()
    // A record that is already due gets a small floor: a 0 ms timer would spin the
    // event loop for as long as one record stays un-settled.
    const delay = left <= 0 ? MIN_RETRY_DELAY_MS : Math.min(left, MAX_TIMER_DELAY_MS)
    timer = setTimer(delay, () => { void scheduler.tick() })
    timer.unref?.()
  }

  const scheduler: CardScheduleScheduler = {
    async start(): Promise<void> {
      if (isStopped()) return
      await serial(async () => {
        if (isStopped()) return
        const records = await list()
        if (records === null) return
        for (const record of records) {
          if (isStopped()) return
          if (record.state === 'firing') {
            // R11: a crash left the claim behind. Retry ONCE, with the same
            // operation id, so a session that already exists is resumed.
            await fireCardSchedule(ctx, record).catch((error: unknown) => {
              ctx.logger.warn('dsh-context-redline: scheduled retry failed (' + (error instanceof Error ? error.message : String(error)) + ')')
            })
            continue
          }
          if (record.state === 'pending' && Date.parse(record.scheduledAt) <= now()) {
            // R10: the host was not running at T. Never catch up.
            await settleMissed(ctx, createCardScheduleStore(ctx), record, '宿主在到点时没有运行')
          }
        }
        await armNow()
      })
    },
    async tick(): Promise<void> {
      if (isStopped()) return
      await serial(async () => {
        if (isStopped()) return
        const records = await list()
        if (records === null) return
        for (const record of records) {
          if (isStopped()) return
          if (record.state !== 'pending') continue
          if (Date.parse(record.scheduledAt) > now()) continue
          await fireCardSchedule(ctx, record).catch((error: unknown) => {
            ctx.logger.warn('dsh-context-redline: scheduled launch failed (' + (error instanceof Error ? error.message : String(error)) + ')')
          })
        }
        await armNow()
      })
    },
    arm(): void {
      if (isStopped()) return
      // The same serial chain as `tick`: a nudge from a click never races a fire.
      void serial(armNow).catch(() => undefined)
    },
    dispose(): void {
      state.stopped = true
      clear()
      const key = schedulerKeyOf(ctx)
      if (key !== null && SCHEDULERS.get(key) === scheduler) SCHEDULERS.delete(key)
    },
  }
  // The factory owns registration: the watcher only starts it, and a test that
  // builds its own scheduler on the same home still receives the clicks' nudges.
  const key = schedulerKeyOf(ctx)
  if (key !== null && !state.stopped) SCHEDULERS.set(key, scheduler)
  return scheduler
}

/**
 * Watch the once-only schedules for the lifetime of this plugin.
 *
 * Defensive by contract: no harness home (or a hostile context) arms nothing and
 * never takes the panel down.
 *
 * @param ctx - the host context the plugin was applied to.
 */
export function watchCardSchedules(ctx: Context): void {
  try {
    ctx.inject(['dshHomePath'], (c) => {
      c.effect(() => {
        const scheduler = createCardScheduler(c)
        void scheduler.start().catch((error: unknown) => {
          c.logger.warn('dsh-context-redline: schedule startup scan failed (' + (error instanceof Error ? error.message : String(error)) + ')')
        })
        return () => { scheduler.dispose() }
      }, CARD_SCHEDULE_EFFECT_LABEL)
    })
  } catch {
    // A harness without an injectable fiber simply never arms the clock.
  }
}
