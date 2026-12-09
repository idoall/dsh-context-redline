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
 *      derived from the card id, so even a retried `launching` resumes the SAME
 *      deterministic session instead of minting a new one.
 *
 * ── Optional by contract ────────────────────────────────────────────────────
 * `actionCards` is a HOST ability that some compositions do not have. It is
 * injected defensively (`ctx.inject`), never added to the module-level `inject`,
 * so a harness without it starts this plugin exactly as before and the panel
 * keeps working; only the automatic card rendering is absent.
 */

import type { Context } from '@deepseek-ai/cordis'
import { stableFingerprint } from '../redline/manifest'
import { DANGER_FULL_ACCESS } from '../shared/redline-permission'
import type { RedlineCall } from '../shared/redline-route'
import {
  OPEN_PHASES,
  SUPERVISED_HANDOFF_ACTION,
  handoffBlockedByOf,
  handoffPreflightProbesOf,
  handoffPreflightTasksOf,
  handoffProbeDefsOf,
  handoffTaskTableOf,
  supervisedHandoffDetailsSchema,
  supervisedHandoffPayloadSchema,
  supervisedHandoffPlanOf,
  type HandoffCheckSummary,
  type SupervisedHandoffDetails,
} from '../shared/redline-action-card'
import { anchorPlan, anchorStart } from './redline-anchor-ops'
import { guardPrepare } from './redline-guard-ops'
import { guardPreflight } from './redline-preflight-ops'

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

/** The two verbs the card offers. `launch` writes, so DSH applies its own checks. */
const VERBS = { preflight: {}, launch: { writes: true } } as const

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

/** 一条引入来源的指纹，按 `任务 + 来源 + 落点` 索引（F33）。 */
interface CarryInDigestRow {
  readonly taskId: string
  readonly from: string
  readonly path: string
  readonly sha256: string
}

type PreflightOutcome =
  | {
    readonly ok: true
    readonly checks: HandoffCheckSummary[]
    readonly elapsedMs: number
    /** 这次预检看到的来源指纹；发车时原样带回，用来证明来源没被改过。 */
    readonly digests: readonly CarryInDigestRow[]
  }
  | { readonly ok: false; readonly reason: string }

/**
 * The read-only pre-flight for this click: the SAME op the dialog calls, with the
 * same rows. It writes nothing and creates nothing.
 */
async function preflightOf(
  ctx: Context,
  sessionId: string,
  details: SupervisedHandoffDetails,
  plan: ReturnType<typeof supervisedHandoffPlanOf>,
): Promise<PreflightOutcome> {
  if (!plan.ok) return { ok: false, reason: plan.reason }
  const call: RedlineCall = {
    op: 'guard.preflight',
    sessionId,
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
    // A card always launches an L2 supervised run, so the tier row is exact.
    guardTier: 'supervised',
    // 权限那一行（`permission.ledger`）依赖人的勾选：运行的台账在工作区**之外**
    // （`plugin-data`），没有这个预设，主会话根本写不了它。没勾时整个字段省略
    // （绝不给 `undefined`），与对话框自己的预检完全一致。
    ...(plan.plan.dangerFullAccess ? { permissionPreset: DANGER_FULL_ACCESS } : {}),
  }
  const answer = await guardPreflight({ ctx, call })
  if (!answer.ok) return { ok: false, reason: `${answer.error.code}: ${answer.error.message}` }
  const report = answer.value
  if (report === null || typeof report !== 'object') return { ok: false, reason: 'the pre-flight answer is unreadable' }
  const checks = checksOf((report as { checks?: unknown }).checks)
  if (checks === null) return { ok: false, reason: 'the pre-flight answer is unreadable' }
  const elapsedMs = (report as { elapsedMs?: unknown }).elapsedMs
  return {
    ok: true,
    checks,
    elapsedMs: typeof elapsedMs === 'number' && Number.isFinite(elapsedMs) ? elapsedMs : 0,
    digests: digestsOf((report as { carryInDigests?: unknown }).carryInDigests),
  }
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

/**
 * 这次预检给这条引入算出的指纹，或 `{}`（没有就整个字段省略，线上形状逐字不变）。
 *
 * 按 `任务 + 来源 + 落点` 三者匹配：只用来源路径会在两条任务引用同一个文件时
 * 张冠李戴，而落点正是「同来源、不同落地位置」唯一能区分它们的东西。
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

/** The `guard.prepare` call: the frozen card, exactly as the dialog freezes it. */
function prepareCallOf(
  sessionId: string,
  details: SupervisedHandoffDetails,
  plan: NonNullable<Extract<ReturnType<typeof supervisedHandoffPlanOf>, { ok: true }>>['plan'],
  reuseRunId?: string,
  digests: readonly CarryInDigestRow[] = [],
): RedlineCall {
  return {
    op: 'guard.prepare',
    sessionId,
    task: details.firstTask,
    goal: details.goal,
    acceptance: details.acceptance,
    discipline: details.discipline,
    tasks: handoffTaskTableOf(plan.tasks),
    probes: handoffProbeDefsOf(plan.probes),
    // 引入既有产物：线上是扁平数组，任务归属在这里拼回去。落点已在第四列写域里，
    // 所以「预检放行」与「发车后真的落地」是同一条声明（docs/26 R1/B1/B4）。
    ...(plan.tasks.every(task => (task.carryIn ?? []).length === 0)
      ? {}
      : {
        carryIn: plan.tasks.flatMap(task => (task.carryIn ?? [])
          .map(entry => ({
            taskId: task.id,
            from: entry.from,
            path: entry.path,
            // 这次预检看到的指纹原样带回：`guard.prepare` 用它证明「人确认之后
            // 来源没被改过」，不一致就在建检出之前拒绝（F33）。
            ...digestForOf(digests, task.id, entry.from, entry.path),
          }))),
      }),
    ...(reuseRunId === undefined ? {} : { runId: reuseRunId }),
    // 严格模式由**形状**判定（`shared/redline-strict-mode`）：载荷里的旧 `strict`
    // 与卡片的 `recommendations.wantStrict` 都不再是输入。卡片上只读显示的是同一个
    // 判定值，所以「界面说严格」与「tasks.json 写 enforce」不可能不一致。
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

/** A string field of a host answer, or undefined when it is not a non-empty string. */
function textOf(value: unknown, key: string): string | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const field = (value as Record<string, unknown>)[key]
  return typeof field === 'string' && field !== '' ? field : undefined
}

/** The host `actionCards` kind for {@link SUPERVISED_HANDOFF_ACTION}. */
function kindOf(ctx: Context, cards: ActionCardsHostFace) {
  return {
    action: SUPERVISED_HANDOFF_ACTION,
    details: supervisedHandoffDetailsSchema,
    verbs: VERBS,
    openPhases: OPEN_PHASES,
    statusGuidance:
      'Supervised handoff cards: preflight-ok means the read-only checks passed and nothing was created yet; '
      + 'preflight-failed carries the red lights, so fix them or change the models and retry; '
      + 'launched means the conversation exists and a second click never creates another; '
      + 'failed keeps the readable reason for a retry; dismissed means the user declined this proposal.',
    statusFields: ['sessionId', 'runId', 'worktreeBranch', 'stage', 'error'],
    async act(
      agent: HandoffCardAgent,
      proposal: HandoffCardProposal,
      verb: string,
      payload: Readonly<Record<string, unknown>> | undefined,
    ): Promise<HandoffCardResult> {
      // ── red line 3: a launched card is terminal ────────────────────────────
      const current = decisionOf(cards.view(agent.session), proposal.cardId)
      if (current?.phase === 'launched') return { status: 'settled', decision: current }
      if (verb !== 'preflight' && verb !== 'launch') return refused(`unknown verb: ${verb}`)

      const parsed = supervisedHandoffPayloadSchema.safeParse(payload ?? {})
      if (!parsed.success) {
        const issue = parsed.error.issues[0]
        return refused(`the clicked controls do not match the card contract: ${issue.path.join('.')} ${issue.message}`.trim())
      }
      const merged = supervisedHandoffPlanOf(proposal.details, parsed.data)
      if (!merged.ok) return refused(merged.reason)
      const plan = merged.plan

      // ── the pre-flight runs for BOTH verbs ────────────────────────────────
      const preflight = await preflightOf(ctx, agent.id, proposal.details, merged)
      if (!preflight.ok) {
        return recordOf(cards, agent, proposal, 'preflight-failed', { error: preflight.reason })
      }
      const blocked = handoffBlockedByOf(preflight.checks)
      if (verb === 'preflight' || blocked) {
        return recordOf(cards, agent, proposal, blocked ? 'preflight-failed' : 'preflight-ok', {
          checks: preflight.checks,
          elapsedMs: preflight.elapsedMs,
          ...(blocked ? { error: 'a red light blocks the launch' } : {}),
        })
      }

      // ── red line 2: only a green pre-flight reaches the write path ────────
      recordOf(cards, agent, proposal, 'launching', { checks: preflight.checks, elapsedMs: preflight.elapsedMs })

      const priorRunId = current?.phase === 'failed' && current.data?.useWorktree === plan.useWorktree
        ? textOf(current.data, 'runId')
        : undefined
      const prepared = await guardPrepare({
        ctx,
        call: prepareCallOf(agent.id, proposal.details, plan, priorRunId, preflight.digests),
      })
      if (!prepared.ok) {
        return recordOf(cards, agent, proposal, 'failed', {
          stage: 'prepare',
          code: prepared.error.code,
          error: prepared.error.message,
          useWorktree: plan.useWorktree,
          checks: preflight.checks,
        })
      }
      const runId = textOf(prepared.value, 'runId')
      if (runId === undefined) {
        return recordOf(cards, agent, proposal, 'failed', {
          stage: 'prepare',
          error: 'guard.prepare returned no run id',
          useWorktree: plan.useWorktree,
          checks: preflight.checks,
        })
      }
      const worktreePath = textOf(prepared.value, 'worktreePath')
      const worktreeBranch = textOf(prepared.value, 'worktreeBranch')

      const draft = {
        task: proposal.details.firstTask,
        goal: proposal.details.goal,
        acceptance: proposal.details.acceptance,
        discipline: proposal.details.discipline,
      }
      // The fingerprints `anchor.start` re-proves are computed from the draft
      // alone; planning with the same bytes keeps "what the human saw" honest.
      const planned = await anchorPlan({ ctx, call: { op: 'anchor.plan', sessionId: agent.id, ...draft } })
      if (!planned.ok) {
        return recordOf(cards, agent, proposal, 'failed', {
          stage: 'plan',
          code: planned.error.code,
          error: planned.error.message,
          runId,
          useWorktree: plan.useWorktree,
          checks: preflight.checks,
        })
      }
      const snapshotFingerprint = textOf(planned.value, 'snapshotFingerprint')
      const requestFingerprint = textOf(planned.value, 'requestFingerprint')
      if (snapshotFingerprint === undefined || requestFingerprint === undefined) {
        return recordOf(cards, agent, proposal, 'failed', {
          stage: 'plan',
          error: 'anchor.plan returned no fingerprints',
          runId,
          useWorktree: plan.useWorktree,
          checks: preflight.checks,
        })
      }

      const started = await anchorStart({
        ctx,
        call: {
          op: 'anchor.start',
          sessionId: agent.id,
          // Deterministic per CARD, so a retried launch resumes the same session
          // (`anchoredIds` mints the id from this string) instead of forking one.
          operationId: `handoff-${stableFingerprint(proposal.cardId)}`,
          ...draft,
          guardRunId: runId,
          ...(worktreePath === undefined ? {} : { guardWorktreePath: worktreePath }),
          // 台账是插件数据（在工作区之外）：没有这个预设，运行自己的主会话每写
          // 一条笔记都要审批一次，回合在第一条笔记上就卡住。
          ...(plan.dangerFullAccess ? { permissionPreset: DANGER_FULL_ACCESS } : {}),
          ...(plan.useWorktree ? { worktree: true } : {}),
          ...(plan.useWorktree && plan.worktreeFrom !== undefined ? { worktreeFrom: plan.worktreeFrom } : {}),
          // Forward the human's chosen executor model + reasoning effort so the
          // created session actually runs with the model selected on the card.
          ...(plan.executor === undefined ? {} : { config: plan.executor }),
          snapshotFingerprint,
          requestFingerprint,
        },
      })
      if (!started.ok) {
        return recordOf(cards, agent, proposal, 'failed', {
          stage: 'start',
          code: started.error.code,
          error: started.error.message,
          runId,
          useWorktree: plan.useWorktree,
          ...(worktreeBranch === undefined ? {} : { worktreeBranch }),
          checks: preflight.checks,
        })
      }
      const createdSessionId = textOf(started.value, 'sessionId')
      if (createdSessionId === undefined) {
        return recordOf(cards, agent, proposal, 'failed', {
          stage: 'start',
          error: 'anchor.start returned no session id',
          runId,
          useWorktree: plan.useWorktree,
          checks: preflight.checks,
        })
      }
      return recordOf(cards, agent, proposal, 'launched', {
        sessionId: createdSessionId,
        runId,
        ...(textOf(started.value, 'title') === undefined ? {} : { title: textOf(started.value, 'title') }),
        ...(textOf(started.value, 'mode') === undefined ? {} : { mode: textOf(started.value, 'mode') }),
        ...(textOf(started.value, 'worktreeBranch') === undefined ? {} : { worktreeBranch: textOf(started.value, 'worktreeBranch') }),
        ...(worktreeBranch === undefined ? {} : { preparedBranch: worktreeBranch }),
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
