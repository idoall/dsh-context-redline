/**
 * Attach the supervisor to one freshly mounted session.
 *
 * Responsibilities here are deliberately small and observable:
 *   - register the ONE dynamic state block from the live ledger;
 *   - install the tool guard the run's enforcement mode asks for;
 *   - on each turn stop, audit the current task's probes and persist results;
 *   - on each step, stop a blocked run and navigate a host goal round without
 *     rewriting the message the round driver reserved.
 *
 * Creating the host goal is NOT part of this module's attach step: `setup` runs
 * before the agent enters the registry, and the goal service rejects any call
 * for an agent that is not live yet. `armSupervisorGoal` therefore runs from the
 * session-control path *after* `agents.create`/`resume` resolves, and is also
 * what a cold start uses to restore a run that was mounted in a previous
 * process.
 */

import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GuardState, GuardTask, ModelRoute, RunMeta } from './schema'
import { failureAction } from './failure-policy'
import { judgeRouteLabel } from './judge-runtime'
import { resolveEvaluatorRoutes } from './evaluator'
import { SideEvalController } from './side-eval'
import type { LiveActivitySnapshot, SideEvalEvent, SideEvalFrozenCard, SideEvalLlm, SideEvalTaskCard } from './side-eval'
import { clipBytes, renderAnchorDetailed, renderAnchorParts } from './anchor'
import { initialGoalRounds, nextGoalRounds, goalExhausted, GOAL_ROUNDS_INITIAL } from './budget'
import { RUNTIME_ANCHOR_NAME, RUNTIME_ANCHOR_ORDER } from '../../shared/redline-carrier'
import { changedPaths, hashPath, pathInScope } from './git'
import { REDLINE_DATA_DIR_NAME } from '../../shared/redline-paths'
import { auditTurn, runningTasks } from './loop'
import { detectMirror, type MirrorConfig } from './mirror'
import { GuardStore, SerialLock } from './store'
import { guardDirRelOf, locateRunRoot, runDirLabel, scanRuns, type StorageMode } from './run-location'
import { notesSnapshot } from './evidence'
import { rememberSupervisorRun } from './status'
import { destructiveGitProgramDenial, installSubagentGuard, resolveSupervisedAncestor } from './subagent-guard'
import { effectiveCwdOf } from '../effective-cwd'
import { isPtcPreset } from '../redline-domain'
import { AnchorStoreError, createRedlineAnchorStore } from '../redline-anchor-store'
import type { AnchorRecord, RedlineAnchorStore } from '../redline-anchor-store'

/**
 * The one dynamic state block: current task, scope, acceptance, the rules that
 * must not bend and the stop conditions.
 *
 * The historical composition registered the SAME text twice
 * (`…-head` at order 90 and `…-tail` at order 900), so every step carried two
 * identical `<system-reminder>` blocks and two independent truncation events
 * for zero extra information.
 */
export const SUPERVISOR_ANCHOR_STATE = 'redline:goal-supervisor-state'
/** Rendered late, so the state block sits next to the newest turn. */
export const SUPERVISOR_ANCHOR_STATE_ORDER = 900

/** The appended navigation message a host goal round carries. */
export const SUPERVISOR_ROUND_OVERRIDE_OPEN = '<supervisor_round_override>'
export const SUPERVISOR_ROUND_OVERRIDE_CLOSE = '</supervisor_round_override>'
/** Byte budget for that appended message; it rides every driven round. */
export const ROUND_OVERRIDE_BUDGET_BYTES = 1200

/**
 * The only hard tool rule an L1 rule conversation keeps (docs/21 §4.1).
 *
 * L1 has no task ledger, no scope and no probe audit, so the model's one
 * forbidden move is rewriting the card it was created with. Business writes and
 * shell calls stay the session's own business — that is exactly what separates
 * L1 from L2's enforce mode.
 */
export const L1_GOAL_DENIAL = 'guard: L1 规则会话不允许自改目标；变更目标请由用户重新发起对话。'

/** Writes the main session may make inside its own run directory. */
const GUARD_WRITABLE = [
  /^tasks\/[A-Za-z0-9_-]+\/notes\.md$/,
  /^review\/[^/]+\.md$/,
  /^requests\/[^/]+\.json$/,
]

/** Tools that would sidestep the write-scope rules; denied in enforce mode. */
const DENIED_IN_ENFORCE = new Set(['apply_patch', 'str_replace_editor', 'pwsh'])
/**
 * Shell-shaped tools; the supervisor's whole point is that probes, not the
 * model, run commands.
 *
 * The installed DSH terminal plugin registers `terminal_open` / `terminal_send` /
 * `terminal_signal`, not `terminal` — matching only the bare name left a full
 * shell reachable in strict mode.
 */
const SHELL_TOOLS = new Set(['bash', 'run_code', 'shell', 'exec', 'terminal'])

function isShellTool(name: string): boolean {
  return SHELL_TOOLS.has(name) || /^terminal(?:_|$)/.test(name)
}

/**
 * A destructive git write command found in a PTC program's source text.
 *
 * The nested `tools.*` calls are guarded one by one; this is the extra layer
 * for a program that hands the command to something the tool guard never sees.
 */
const PTC_RUN_CODE_GIT_DENIAL
  = 'guard: run_code 内禁止执行破坏性 git 写命令（commit/push/tag/reset --hard 等）；提交与打标签由督导负责。'

/** The `agent.model.select` surface the fallback listener calls (DSH owns the type). */
interface SupervisorModelFace {
  select?(selection: {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
  }): void
  /**
   * The route in force right now.
   *
   * L1 has no ledger to compare against, so the executor-fallback listener reads
   * the live session selection directly; L2 keeps its ledger snapshot.
   */
  current?(): {
    readonly provider?: string
    readonly model?: string
    readonly reasoningEffort?: string
  } | undefined
}

/**
 * The message both `steer` and `inject` accept.
 *
 * The measured host signature is `steer(message: UserMessage): void` /
 * `inject(message: UserMessage): void` (docs/22 §7.1): a structured user
 * message, not a string. `dsh-agent` is not a dependency of this repository, so
 * the shape is taken structurally from the constructor this module already uses
 * — no harness type import.
 */
type UserMessageLike = ReturnType<typeof createUserMessage>

export interface SupervisorAgentFace {
  readonly id: string
  /**
   * The live session handle.
   *
   * `header.agentPreset` is what tells the tool guard whether this session runs
   * in PTC (Code Mode); `header.cwd` is read by the carrier/breathe paths. `id`
   * is declared so every narrower live-agent fixture stays structurally
   * assignable without a cast.
   */
  readonly session?: SupervisorSessionFace
  /**
   * Queue one user message for the next step and WAKE an idle session.
   *
   * This is the only way a listener can keep a turn alive:
   * `agent/turn-stopping` has no return channel, so the loop re-reads its inbox
   * after the listeners resolve and continues only when something was queued
   * with a wakeup.
   */
  steer?(message: UserMessageLike): void
  /** Queue one user message for the next step WITHOUT waking the session. */
  inject?(message: UserMessageLike): void
}

/**
 * A live session as the fallback listener sees it.
 *
 * Kept separate from {@link SupervisorAgentFace}: the real agent object is also
 * passed to `auditTurn` and to the session-control path, which each declare
 * their own, incompatible `model` face. Narrowing to the one method this module
 * calls keeps all three compositions type-checking without a shared union.
 */
export interface ExecutorFallbackAgent {
  readonly model?: SupervisorModelFace
}

/** The session fields this module reads, as the host publishes them. */
export interface SupervisorSessionFace {
  readonly id?: string
  readonly header?: {
    readonly cwd?: string
    readonly agentPreset?: string
  }
}

/** The live agent as the channel sees it: identity plus its session header. */
export type SupervisorAgent = SupervisorAgentFace

interface SystemPromptFace {
  context?(contribution: {
    readonly name: string
    readonly order: number
    readonly text: string | (() => string)
    readonly interpolate: boolean
    readonly required: boolean
  }): unknown
  /**
   * A system-prompt section: written into the prompt itself (once, and again
   * only after compaction), unlike a runtime context that is re-sent as a
   * user-role message on every step. The frozen card belongs here.
   */
  section?(contribution: {
    readonly name: string
    readonly order: number
    readonly text: string | (() => string)
    readonly interpolate?: boolean
  }): unknown
}

interface GoalRef {
  readonly id: string
  readonly revision: number
}

/** The host `GoalView` fields this plugin reads; all optional for older hosts. */
interface GoalViewFace extends GoalRef {
  readonly phase?: string
  readonly activation?: string
  readonly roundsStarted?: number
  readonly maxGoalRounds?: number
  readonly blockedReason?: { readonly code?: string; readonly message?: string }
}

interface GoalsFace {
  get?(agent: SupervisorAgentFace): GoalViewFace | undefined
  create?(agent: SupervisorAgentFace, request: { readonly objective: string; readonly maxGoalRounds?: number }): unknown
  edit?(
    agent: SupervisorAgentFace,
    ref: GoalRef,
    request: { readonly objective?: string; readonly maxGoalRounds?: number },
  ): GoalViewFace | undefined
  complete?(agent: SupervisorAgentFace, ref: GoalRef): unknown
  block?(agent: SupervisorAgentFace, ref: GoalRef, reason: { readonly code: string; readonly message: string }): unknown
  resume?(agent: SupervisorAgentFace, ref: GoalRef): unknown
}

/**
 * Raise an exhausted round cap and resume with the NEW revision.
 *
 * `GoalService.resume` refuses a goal whose `roundsStarted >= maxGoalRounds`,
 * and its own error says to raise the cap first. `edit` accepts a `blocked`
 * goal and bumps `revision`, so resume must use the revision `edit` returned.
 */
async function extendAndResume(goals: GoalsFace, agent: SupervisorAgentFace, view: GoalViewFace): Promise<boolean> {
  if (goals.edit === undefined || goals.resume === undefined) return false
  const rounds = typeof view.roundsStarted === 'number' && typeof view.maxGoalRounds === 'number'
    ? { started: view.roundsStarted, max: view.maxGoalRounds }
    : null
  const target = nextGoalRounds(rounds === null ? GOAL_ROUNDS_INITIAL : rounds.max)
  const edited = goals.edit(agent, { id: view.id, revision: view.revision }, { maxGoalRounds: target })
  if (edited !== undefined && typeof edited.revision !== 'number') return false
  const revision = typeof edited?.revision === 'number' ? edited.revision : view.revision + 1
  await goals.resume(agent, { id: view.id, revision })
  return true
}

export interface SupervisorDeps {
  readonly ctx: { get(name: string): GoalsFace | { (name: string): string } | undefined }
  readonly agentCtx: {
    get?(name: string): SystemPromptFace | undefined
    on?(name: string, handler: (...args: unknown[]) => unknown): unknown
  }
  readonly agent: SupervisorAgentFace
  readonly runId: string
  readonly cwd: string
  /** Override the remote-probe budget; tests use it to prove the degrade path fast. */
  readonly mirrorProbeMs?: number
}

export interface AttachedSupervisor {
  readonly store: GuardStore
  readonly state: GuardState
  readonly handler: () => Promise<void>
  /** Re-read the ledger so a rollback done elsewhere is visible to anchors and guards. */
  readonly refresh: () => Promise<void>
  /** The tool guard's decision for one call; exported for the tests. */
  readonly checkTool: (exec: Record<string, unknown>) => string | undefined
  /** The exact live agent object this attachment belongs to. */
  readonly agent: SupervisorAgentFace
  /**
   * This session's bypass observer (M2).
   *
   * One controller per attached session: it owns the live activity window, the
   * deterministic nudges and the asynchronous verdict, and it is the object
   * `agent/disposed` disposes.
   */
  readonly sideEval: SideEvalController
  /** Release the attachment: abort any in-flight bypass call and drop listeners. */
  readonly detach: () => void
}

export interface ArmGoalDeps {
  readonly ctx: { get(name: string): GoalsFace | undefined }
  readonly agent: SupervisorAgentFace
  readonly cwd: string
  readonly runId: string
}

/** Live attachments in this process, keyed by session + workspace + run. */
const ATTACHED = new Map<string, AttachedSupervisor>()

function attachKey(sessionId: string, cwd: string, runId: string): string {
  return `${sessionId}\u0000${cwd}\u0000${runId}`
}

export function attachedSupervisorFor(sessionId: string, runId?: string): AttachedSupervisor | undefined {
  for (const [key, value] of ATTACHED) {
    const [session, , run] = key.split('\u0000')
    if (session !== sessionId) continue
    if (runId !== undefined && run !== runId) continue
    return value
  }
  return undefined
}

export function forgetSupervisor(sessionId: string, cwd: string, runId: string): void {
  const key = attachKey(sessionId, cwd, runId)
  // Dispose BEFORE dropping the slot: a bypass call still in flight must be
  // aborted, or its late verdict would be delivered into a dead session.
  ATTACHED.get(key)?.detach()
  ATTACHED.delete(key)
}

/**
 * Drop every attachment owned by one session id (used on `agent/disposed`).
 *
 * This is also the `agent/disposed` hook the bypass controller needs: dropping
 * the map entry alone left the controller alive with a pending request.
 */
export function forgetSessionAttachments(sessionId: string): void {
  for (const key of [...ATTACHED.keys()]) {
    const [session] = key.split('\u0000')
    if (session !== sessionId) continue
    ATTACHED.get(key)?.detach()
    ATTACHED.delete(key)
  }
  // L1 has no attach slot of its own: its listeners and bypass controller are the
  // only live state, and a disposed session must not keep a timers/inject path.
  const l1 = ATTACHED_L1.get(sessionId)
  if (l1 !== undefined) {
    l1.detach()
    ATTACHED_L1.delete(sessionId)
  }
}

/** The plugin's data directory, or null when the harness home is not composed. */
function homeDirOf(ctx: SupervisorDeps['ctx']): string | null {
  const home = ctx.get('dshHomePath')
  if (typeof home !== 'function') return null
  try {
    return join(home(REDLINE_DATA_DIR_NAME), 'supervisor')
  } catch {
    return null
  }
}

/**
 * The harness home itself (`~/.dsh`), or `null` when the host service is absent.
 *
 * `null` is meaningful: a run is only looked up in plugin data when a home is
 * actually known, so a bare test composition cannot accidentally adopt a ledger
 * from the real user home.
 */
function dshHomeOf(ctx: { get?(name: string): unknown }): string | null {
  const home = ctx.get?.('dshHomePath')
  if (typeof home !== 'function') return null
  try {
    const value = (home as () => unknown)()
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
  } catch {
    return null
  }
}

/** Root + layout of an existing run, whichever layout holds it. */
async function locateRunOf(
  ctx: { get(name: string): unknown },
  cwd: string,
  runId: string,
): Promise<{ root: string; mode: StorageMode } | null> {
  return await locateRunRoot({ cwd, runId, home: dshHomeOf(ctx), workspace: cwd })
}

/** Store of an existing run, or the historical path so a missing ledger still reads as missing. */
async function storeForRun(
  ctx: { get(name: string): unknown },
  cwd: string,
  runId: string,
): Promise<{ store: GuardStore; root: string; mode: StorageMode }> {
  const located = await locateRunOf(ctx, cwd, runId)
  return located === null
    ? { store: new GuardStore(join(cwd, 'docs', 'guard', runId)), root: join(cwd, 'docs', 'guard', runId), mode: 'legacy-docs' }
    : { store: new GuardStore(located.root), root: located.root, mode: located.mode }
}

function systemPromptOf(agentCtx: SupervisorDeps['agentCtx']): SystemPromptFace | undefined {
  return agentCtx.get?.('systemPrompt')
}

/**
 * The frozen goal card a run was created with. The ledger stores exactly the
 * three fields the card was composed from, so a cold start can re-declare the
 * same text the original session saw.
 */
export function frozenCardText(state: GuardState): string {
  return `目标：${state.goal}\n\n验收：${state.acceptance}\n\n纪律：${state.discipline}`
}

/**
 * Re-declare the frozen card after a process restart.
 *
 * Without it the model only sees the supervisor's short state block (first goal
 * line, current task) and silently loses the acceptance criteria and the
 * discipline it was created with. It is a SECTION, not a runtime context: the
 * card never changes for the life of the run, so it belongs in the prompt
 * (written once, rebuilt after compaction) instead of being re-sent as a
 * user-role message on every single step.
 *
 * A callback, not a string: a rebuilt prompt re-evaluates it against the live
 * ledger and gets byte-identical text for the same state.
 */
function restoreFrozenCard(agentCtx: SupervisorDeps['agentCtx'], state: GuardState): void {
  const systemPrompt = systemPromptOf(agentCtx)
  if (typeof systemPrompt?.section !== 'function') return
  systemPrompt.section({
    name: RUNTIME_ANCHOR_NAME,
    order: RUNTIME_ANCHOR_ORDER,
    text: () => frozenCardText(state),
    interpolate: false,
  })
}

function goalsOf(ctx: SupervisorDeps['ctx']): GoalsFace | undefined {
  const goals = ctx.get('goals')
  return typeof goals === 'function' ? undefined : goals
}

/** Tool arguments are `unknown`; a JSON string is accepted defensively. */
function argsOf(raw: unknown): Record<string, unknown> {
  if (raw !== null && typeof raw === 'object') return raw as Record<string, unknown>
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown
      return parsed !== null && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
    } catch {
      return {}
    }
  }
  return {}
}

/** Budget for the one shell-out on the mount path (gh/glab auth check). */
const MIRROR_PROBE_MS = 5_000

/** Resolve `task`, or reject after `ms`; the loser is discarded, not awaited. */
function withTimeout<T>(task: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error(`timed out after ${ms}ms`)) }, ms)
    task.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

/**
 * Candidate roots of the workspace: the path the caller named and its REAL path.
 *
 * macOS `/tmp` (and therefore every `mkdtemp(tmpdir())` workspace) is itself a
 * symlink, so a tool that reports the canonical `/private/tmp/...` path used to
 * be rejected as "outside the workspace" although the same file was inside it.
 */
function workspaceRoots(cwd: string): string[] {
  const roots = [cwd]
  try {
    // `.native` reports the DISK's own spelling, which is what makes a
    // case-mismatched path (`docs/GUARD/...` on APFS) recognizably different from
    // the declared one. Plain `realpathSync` echoes the caller's case, so the
    // equality check below could never fire.
    const real = nativeRealpath(cwd)
    if (real !== cwd) roots.push(real)
  } catch { /* a missing workspace fails the lexical check below anyway */ }
  return roots
}

/**
 * `realpathSync.native`, or plain `realpathSync` when the runtime has no native
 * variant (a non-Node launcher). The native form is required for the
 * case-insensitive-filesystem check: it resolves to the name on disk.
 */
function nativeRealpath(path: string): string {
  const native = (realpathSync as unknown as { native?: (value: string) => string }).native
  return typeof native === 'function' ? native(path) : realpathSync(path)
}

/**
 * Workspace-relative path, or `null` when it escapes the workspace.
 *
 * Both sides go through `realpath` first, so a symlink inside the workspace that
 * points at the ledger (or outside the checkout) cannot be written through its
 * innocent-looking name.
 */
function relativePathOf(cwd: string, declared: string): string | null {
  for (const root of workspaceRoots(cwd)) {
    const absolute = isAbsolute(declared) ? declared : join(root, declared)
    const path = relative(root, absolute)
    if (path === '') return '.'
    if (path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) continue
    const relativePart = path.split(sep).join('/')
    const real = realPathOrNull(root, absolute)
    if (real === null) return null
    if (real !== relativePart) return null
    return relativePart
  }
  return null
}

/**
 * True only when `probe` genuinely does not exist yet.
 *
 * `realpathSync` fails identically for a missing path and for a DANGLING symlink:
 * treating both as "does not exist yet" appended the link's own name and let a
 * `write` create its target outside the workspace through `O_CREAT`. A symlink
 * (any link, dangling or not) and every other stat error are refusals; only
 * `ENOENT` climbs to the parent.
 */
function missingEntry(probe: string): boolean {
  try {
    lstatSync(probe)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
}

/**
 * The real, workspace-relative form of `absolute`, or `null` when it resolves
 * outside the workspace.
 *
 * A path that does not exist yet is fine: the nearest existing ancestor is
 * resolved and the remaining segments are appended, which is what a `write` to a
 * new file needs while still catching a symlinked parent.
 */
function realPathOrNull(cwd: string, absolute: string): string | null {
  let realCwd: string
  try {
    realCwd = nativeRealpath(cwd)
  } catch {
    return null
  }
  let probe = absolute
  const tail: string[] = []
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      // Native resolution: a caller-supplied uppercase spelling of an existing
      // path is NOT the same string, and must not be accepted as the real path.
      const real = nativeRealpath(probe)
      const resolved = tail.length === 0 ? real : join(real, ...tail.reverse())
      const rel = relative(realCwd, resolved)
      if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null
      return rel.split(sep).join('/')
    } catch {
      if (!missingEntry(probe)) return null
      const parent = dirname(probe)
      if (parent === probe) return null
      tail.push(basename(probe))
      probe = parent
    }
  }
  return null
}

/**
 * True when the current sequential task has written a fresh `## 完成声明` past
 * `lastEvalOffset` that has not been audited yet.
 */
function pendingCompletionTaskSync(store: GuardStore, state: GuardState): GuardTask | undefined {
  if (state.status !== 'active' || state.parallel !== 1) return undefined
  const task = runningTasks(state).at(0)
  if (task === undefined || task.status === 'DONE' || task.status === 'BLOCKED') return undefined
  try {
    const text = readFileSync(store.notesPath(task.id), 'utf8')
    if (task.lastEvalDeclarationHash === undefined) {
      // Ledger from the previous build: keep the offset rule rather than
      // pretending a hash exists.
      const tail = text.slice(task.lastEvalOffset ?? 0)
      return /##\s*完成声明/.test(tail) ? task : undefined
    }
    const snapshot = notesSnapshot(text)
    return snapshot.declarationHash !== '' && snapshot.declarationHash !== task.lastEvalDeclarationHash
      ? task
      : undefined
  } catch {
    return undefined
  }
}

/**
 * True when this run must not take another model step: a run-level red line
 * (`goalBlocked`, a `blocked` status), a blocked current task, or a batch where
 * every task that is not DONE is BLOCKED.
 *
 * A COMPLETED run is deliberately not rejected: it is an ordinary conversation
 * again, and rejecting its steps would lock the session the human just got back.
 */
function stepRejected(state: GuardState): boolean {
  if (state.status === 'completed') return false
  if (state.goalBlocked !== undefined) return true
  if (state.status === 'blocked') return true
  if (runningTasks(state).some(task => task.status === 'BLOCKED')) return true
  const open = state.tasks.filter(task => task.status !== 'DONE')
  return open.length > 0 && open.every(task => task.status === 'BLOCKED')
}

/** The `messages` of an `agent/pre-step` payload, defensively. */
function stepMessages(payload: unknown): readonly unknown[] {
  if (payload === null || typeof payload !== 'object') return []
  const list = (payload as { readonly messages?: unknown }).messages
  return Array.isArray(list) ? list as readonly unknown[] : []
}

/** How many host `<goal_round>` continuation messages this step carries. */
function goalRoundCount(messages: readonly unknown[]): number {
  let count = 0
  for (const message of messages) {
    const source = (message as { readonly source?: unknown } | null | undefined)?.source
    if (source === null || typeof source !== 'object') continue
    const face = source as { readonly kind?: unknown; readonly round?: unknown }
    if (face.kind === 'goal' && typeof face.round === 'number' && face.round > 0) count += 1
  }
  return count
}

/** The messages a waterfall decision already carries, when it is an `enter`. */
function enteredMessages(decision: unknown): readonly unknown[] | undefined {
  if (decision === null || typeof decision !== 'object') return undefined
  const face = decision as { readonly kind?: unknown; readonly messages?: unknown }
  return face.kind === 'enter' && Array.isArray(face.messages) ? face.messages as readonly unknown[] : undefined
}

function rejectsStep(decision: unknown): boolean {
  return decision !== null && typeof decision === 'object'
    && (decision as { readonly kind?: unknown }).kind === 'reject'
}

/**
 * The appended navigation message for one host goal round.
 *
 * `goal-round-driver` reserves the `<goal_round>` message it queued and re-checks
 * it with `isDeepStrictEqual(content, attempt.content)` after `next()` resolves
 * (`validReservation`). Rewriting that message makes the step be rejected and
 * the goal blocked (`prompt-rejected`), so the supervisor leaves it
 * byte-identical and appends this message instead: the generic round
 * instruction ("call update_goal(complete)") contradicts the run's own
 * completion protocol, and only the run knows which task is in front.
 */
export function supervisorRoundOverrideText(state: GuardState, runLabel: string): string {
  const tasks = runningTasks(state)
  const sole = tasks.length === 1 ? tasks[0] : undefined
  const current = sole !== undefined
    ? [
      `当前任务：${sole.id} | ${sole.title}`,
      ...(sole.acceptance.length === 0 ? [] : [`本任务验收：${sole.acceptance.join('；')}`]),
      ...(sole.scope.length === 0 ? [] : [`本任务 scope：${sole.scope.join('、')}`]),
    ]
    : tasks.length > 1
      ? [
        `并行在途 ${tasks.length} 条：${tasks.map(task => task.id).join('、')}`,
        ...tasks.map(task => `- ${task.id} 验收：${task.acceptance.join('；')}`),
      ]
      : ['当前任务：（无在途任务，等待督导收口）']
  const doneTasks = state.tasks.filter(task => task.status === 'DONE')
  const open = state.tasks.filter(task => task.status !== 'DONE')
  const done = doneTasks.length
  const remaining = open.length === 0
    ? `剩余验收：无（${done}/${state.tasks.length} 已完成）`
    : `剩余验收：${done}/${state.tasks.length} 已完成；未完成 ${open.slice(0, 8).map(task => task.id).join('、')}${open.length > 8 ? ' 等' : ''}`
  const timelineSync = done === 0
    ? []
    : open.length === 0
      ? ['若启用了时间线，请用 timeline_tasks 将全部已完成项标为 done。']
      : [`若启用了时间线，请先用 timeline_tasks 将已完成项（${doneTasks.slice(0, 8).map(task => task.id).join('、')}${doneTasks.length > 8 ? ' 等' : ''}）标为 done、当前项标为 active。`]
  const lines = [
    '本会话由 Goal Supervisor 托管：上面通用的 <goal_round> 只是宿主 goal 的续轮提示，其中「自行调用 update_goal(complete) 即可结束」的指引不适用于本会话，请不要执行。',
    ...current,
    remaining,
    ...timelineSync,
    `完成后只做一件事：在 ${runLabel}/tasks/<本任务ID>/notes.md 追加「## 完成声明」，然后立刻结束本回合——不要调用 update_goal(complete)，也不要同回合派发下一个任务；探针、评估与锚点切换由督导负责。`,
  ]
  const wrapperBytes = Buffer.byteLength(SUPERVISOR_ROUND_OVERRIDE_OPEN, 'utf8')
    + Buffer.byteLength(SUPERVISOR_ROUND_OVERRIDE_CLOSE, 'utf8') + 2
  const body = clipBytes(lines.join('\n'), ROUND_OVERRIDE_BUDGET_BYTES - wrapperBytes)
  return `${SUPERVISOR_ROUND_OVERRIDE_OPEN}\n${body}\n${SUPERVISOR_ROUND_OVERRIDE_CLOSE}`
}

/** `undefined` when the write is allowed inside the run directory. */
function guardDirDenial(relativeToRun: string, runLabel: string): string | undefined {
  return GUARD_WRITABLE.some(pattern => pattern.test(relativeToRun))
    ? undefined
    : `guard: 记录目录里只允许写 ${runLabel}/tasks/<ID>/notes.md、${runLabel}/review/*.md、${runLabel}/requests/*.json。`
}

/**
 * Path of `absolute` relative to `root`, or `null` when it escapes it.
 *
 * The same nearest-existing-ancestor walk as `realPathOrNull`, but against an
 * arbitrary root: a plugin-data run directory lives OUTSIDE the workspace, so
 * the workspace-relative check can never identify it.
 */
function relativeUnderRoot(root: string, absolute: string): string | null {
  let realRoot: string
  try {
    realRoot = nativeRealpath(root)
  } catch {
    realRoot = root
  }
  let probe = absolute
  const tail: string[] = []
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const real = nativeRealpath(probe)
      const resolved = tail.length === 0 ? real : join(real, ...tail.reverse())
      const rel = relative(realRoot, resolved)
      if (rel === '') return '.'
      if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null
      return rel.split(sep).join('/')
    } catch {
      if (!missingEntry(probe)) return null
      const parent = dirname(probe)
      if (parent === probe) return null
      tail.push(basename(probe))
      probe = parent
    }
  }
  return null
}

function objectiveOf(state: GuardState): string {
  const checklist = state.tasks.map(task => `${task.id} | ${task.title}`).join('\n')
  return `${state.goal}\n\n任务清单：\n${checklist}`
}

/**
 * Locate a run mounted for one session; `null` when this session has none.
 *
 * All three layouts are searched (newest `run.json` wins), so a cold start finds
 * a plugin-data run and an old ledger alike. `home` is explicit: the caller has
 * the host service, and passing `null` keeps a bare test off the real home.
 */
export async function findRunForSession(
  cwd: string,
  sessionId: string,
  home?: string | null,
): Promise<{ runId: string; meta: RunMeta; mode: StorageMode; root: string } | null> {
  const runs = await scanRuns({ cwd, home, workspace: cwd })
  let best: { runId: string; meta: RunMeta; mode: StorageMode; root: string } | null = null
  for (const run of runs) {
    if (run.meta.sessionId !== sessionId) continue
    if (best === null || run.meta.updatedAt >= best.meta.updatedAt) {
      best = { runId: run.runId, meta: run.meta, mode: run.mode, root: run.root }
    }
  }
  return best
}

/**
 * One classified model-request failure, as `agent/request-error` delivers it.
 *
 * Only the fields this routing decision reads are typed: the host owns the real
 * payload shape, and `failure.code` is the provider-neutral value DSH tells
 * consumers to branch on instead of message text.
 */
export interface ExecutorRequestFailure {
  readonly provider?: string
  readonly turn?: number
  readonly step?: number
  readonly failure?: { readonly code?: string; readonly message?: string }
}

/** `{ kind: 'retry' }` hands the SAME step back to the loop; `undefined` delegates. */
type RequestErrorAction = { readonly kind: 'retry' } | undefined
type RequestErrorNext = () => Promise<unknown>

/** Where an automatic executor switch is persisted, and what it records. */
export interface ExecutorFallbackTarget {
  /**
   * The configured fallback route, read at failure time.
   *
   * A getter (not a value) so a rollback or a human switch that rewrote the
   * ledger mid-run is what the very next failure is routed against.
   */
  readonly fallback: () => ModelRoute | undefined
  /** The route in force right now (`activeExecutor` once a switch happened). */
  readonly current: () => ModelRoute | undefined
  /**
   * Whether this run may still switch at all; defaults to "yes".
   *
   * A completed or paused run stands down exactly like the tool guard does: a
   * follow-up conversation in the same session must not silently change the
   * model the finished run was judged on.
   */
  readonly enabled?: () => boolean
  /** Persist the new route AND the `executor.switched` audit line, under the ledger lock. */
  readonly record: (input: {
    readonly from: ModelRoute | undefined
    readonly to: ModelRoute
    readonly reason: string
    readonly at: number
  }) => Promise<void> | void
  /** Append one structured audit line for a failure that stays the host's. */
  readonly note?: (input: {
    readonly at: number
    readonly code: string
    readonly provider: string
    readonly turn: number
    readonly step: number
    readonly why: string
  }) => Promise<void> | void
}

/**
 * Switch the session to `executorFallback` when one failed model request is
 * recoverable, and retry that same step instead of letting it turn terminal.
 *
 * DSH runs `agent/request-error` as a waterfall after a failed model step closes
 * and before its turn closes: a listener that returns `{ kind: 'retry' }`
 * WITHOUT calling `next()` owns the recovery, so the loop retries the step and
 * no `agent/error` is emitted (which is what disarms the goal round driver).
 *
 * Three rules keep that power from becoming a hot retry loop:
 *   - the switch is decided by `failureAction`, so an `AUTH`, an `INVALID_REQUEST`
 *     or a same-provider `QUOTA` is reported rather than hidden behind a model
 *     swap (a different model on an exhausted account changes nothing);
 *   - a session already running on the fallback route is never switched again;
 *   - one (turn, step) may be auto-switched at most ONCE, because the host's
 *     retry loop has no built-in attempt cap (`dsh-llm-retry` only handles the
 *     bounded retryable codes and calls this listener otherwise).
 *
 * Exported for the L1 attach: it needs the same listener with its own
 * persistence target, and duplicating this decision table is how the two tiers
 * would drift. Pass the live agent — a composition whose own `model` face names
 * other methods may cast to {@link ExecutorFallbackAgent}, exactly as
 * `attachSupervisor` does.
 */
export function installExecutorFallback(
  agentCtx: { on?(name: string, handler: (...args: unknown[]) => unknown): unknown },
  agent: ExecutorFallbackAgent,
  target: ExecutorFallbackTarget,
): () => void {
  if (typeof agentCtx.on !== 'function') return () => undefined
  // (turn, step) keys that already consumed their one automatic switch. Bounded:
  // an unbounded set would grow with every step of a very long run.
  const switchedSteps = new Set<string>()
  const off = agentCtx.on('agent/request-error', async (raw: unknown, next: unknown): Promise<RequestErrorAction> => {
    const delegate = async (): Promise<RequestErrorAction> => (
      typeof next === 'function' ? await (next as RequestErrorNext)() as RequestErrorAction : undefined
    )
    const payload = (raw ?? {}) as ExecutorRequestFailure
    const fallback = target.fallback()
    // Not configured: the listener stays registered but does nothing at all —
    // not even an audit line — so an ordinary run pays for no bookkeeping.
    if (fallback === undefined) return await delegate()
    const code = typeof payload.failure?.code === 'string' ? payload.failure.code : ''
    const provider = typeof payload.provider === 'string' && payload.provider !== ''
      ? payload.provider
      : target.current()?.provider ?? ''
    const turn = typeof payload.turn === 'number' ? payload.turn : -1
    const step = typeof payload.step === 'number' ? payload.step : -1
    const current = target.current()
    /** Record why this failure stays the host's, then hand it back untouched. */
    const handOff = async (why: string): Promise<RequestErrorAction> => {
      // An audit write must never change the failure it documents: a broken or
      // locked ledger would otherwise turn a host-terminated step into a throw.
      try {
        await target.note?.({ at: Date.now(), code, provider, turn, step, why })
      } catch {
        /* the code already reached the caller through the delegated failure */
      }
      return await delegate()
    }
    if (target.enabled !== undefined && !target.enabled()) {
      return await handOff('run 非 active，不再自动切换执行模型')
    }
    if (typeof agent.model?.select !== 'function') {
      return await handOff('当前会话不支持 model.select，无法切换执行模型')
    }
    // Already there: the fallback route failing too is the host's failure, and
    // switching to the route that just failed is the ping-pong this prevents.
    if (current !== undefined
      && current.provider === fallback.provider
      && current.model === fallback.model
      && current.reasoningEffort === fallback.reasoningEffort) {
      return await handOff('已在回退路由上；回退路由也失败，交还宿主')
    }
    const key = `${turn}:${step}`
    if (switchedSteps.has(key)) {
      return await handOff('本步骤已自动切换过一次，不再重复切换（防乒乓）')
    }
    // The routing table, not this listener, decides what another route could fix.
    if (failureAction(code, provider, fallback.provider) !== 'switch') {
      return await handOff('该失败码不可通过切换执行模型解决')
    }
    try {
      agent.model.select({
        provider: fallback.provider,
        model: fallback.model,
        ...(fallback.reasoningEffort === undefined ? {} : { reasoningEffort: fallback.reasoningEffort }),
      })
    } catch (error) {
      return await handOff(`切换执行模型失败：${error instanceof Error ? error.message : String(error)}`)
    }
    switchedSteps.add(key)
    if (switchedSteps.size > 8) {
      const oldest = switchedSteps.values().next()
      if (oldest.done !== true) switchedSteps.delete(oldest.value)
    }
    try {
      await target.record({ from: current, to: fallback, reason: `自动回退：${code}`, at: Date.now() })
    } catch {
      // The session ALREADY runs on the fallback route; failing the step because
      // the audit write lost a race would defeat the switch itself.
    }
    return { kind: 'retry' }
  })
  return typeof off === 'function' ? off as () => void : () => undefined
}

/** Per-turn steer ceiling (docs/21 §4.3.4): a steer loop is a hang, not help. */
export const SUPERVISOR_STEER_LIMIT = 2
/** Hard budget for the L1 closing bypass call; a timeout lets the turn end. */
export const L1_CLOSE_EVAL_TIMEOUT_MS = 25_000
/** Characters of real probe output one steer carries per failing probe. */
const STEER_PROBE_TAIL_CHARS = 200
/** How many failing probes one steer names (contract §4.3.4: at most three). */
const STEER_PROBE_LIMIT = 3
/** Wrapping tag, so a steered turn is recognizable in the transcript. */
export const SUPERVISOR_STEER_OPEN = '<supervisor_steer>'
export const SUPERVISOR_STEER_CLOSE = '</supervisor_steer>'

/**
 * The per-turn steer budget.
 *
 * The host's `agent/turn-stopping` payload carries the turn number, so a new
 * turn resets the budget without a second listener: two steers per turn is the
 * contract's ceiling, after which the turn is allowed to end. A payload without
 * a turn (a bare test composition, or an older host) never resets, which makes
 * the budget strictly more conservative rather than less.
 */
class SteerBudget {
  private turn: number | undefined
  private used = 0
  private readonly limit: number

  constructor(limit: number) {
    this.limit = limit
  }

  /** Reset on a new turn; `true` when another steer is still allowed. */
  allow(turn: number | undefined): boolean {
    if (turn !== undefined && turn !== this.turn) {
      this.turn = turn
      this.used = 0
    }
    return this.used < this.limit
  }

  spend(): void {
    this.used += 1
  }
}

/** The `turn` an `agent/turn-stopping` payload carries (docs/22 §7.1). */
function turnOf(payload: unknown): number | undefined {
  if (payload === null || typeof payload !== 'object') return undefined
  const turn = (payload as { readonly turn?: unknown }).turn
  return typeof turn === 'number' && Number.isFinite(turn) ? turn : undefined
}

function steerText(body: readonly string[]): string {
  return [SUPERVISOR_STEER_OPEN, ...body, SUPERVISOR_STEER_CLOSE].join('\n')
}

/**
 * One steered user message.
 *
 * `false` when the agent has no `steer` (a bare test composition) or the host
 * throws: a failed steer must never become an error in the turn it was trying
 * to save.
 */
function steerMessage(agent: SupervisorAgentFace, text: string): boolean {
  if (typeof agent.steer !== 'function') return false
  try {
    agent.steer(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
    return true
  } catch {
    return false
  }
}


/** Declared probe ids of one task that are not passing right now (fail/unknown). */
function failingProbeIds(task: GuardTask): string[] {
  const declared = [...new Set([...task.probes, ...Object.keys(task.probeResults)])]
  return declared.filter(id => task.probeResults[id]?.result !== 'pass')
}

/** Last `max` characters of a text, CRs removed and edges trimmed. */
function tailChars(text: string, max: number): string {
  const flattened = text.replace(/\r/g, '').trim()
  return flattened.length <= max ? flattened : flattened.slice(flattened.length - max).trim()
}

/**
 * The real tail of one probe's recorded output.
 *
 * The ledger keeps only the verdict; the bytes live in the evidence file the
 * audit wrote (`tasks/<id>/evidence/<probe>-<at>.log`, head+tail with an explicit
 * omission marker). Reading its tail is what lets the steer quote
 * `test result: FAILED` instead of a generic "probe failed".
 */
function probeEvidenceTail(store: GuardStore, task: GuardTask, probeId: string): string | undefined {
  let latest: GuardTask['evidence'][number] | undefined
  for (const ref of task.evidence) {
    if (ref.probeId !== probeId) continue
    if (latest === undefined || ref.at >= latest.at) latest = ref
  }
  if (latest === undefined) return undefined
  try {
    const tail = tailChars(readFileSync(join(store.root, latest.path), 'utf8'), STEER_PROBE_TAIL_CHARS)
    if (tail !== '') return tail
  } catch {
    /* an unreadable evidence file falls back to the recorded summary */
  }
  return latest.summary === undefined || latest.summary === ''
    ? undefined
    : tailChars(latest.summary, STEER_PROBE_TAIL_CHARS)
}

/** Body of the L2 "probes still fail" steer, or `undefined` when all pass. */
function probeSteerBody(store: GuardStore, task: GuardTask): string[] | undefined {
  const failing = failingProbeIds(task)
  if (failing.length === 0) return undefined
  const lines = failing.slice(0, STEER_PROBE_LIMIT).map((probeId) => {
    // `Object.hasOwn` rather than a truthiness test: the ledger type is a plain
    // Record, so TS believes every key exists while a probe may never have run.
    const row: GuardTask['probeResults'][string] | undefined = Object.hasOwn(task.probeResults, probeId)
      ? task.probeResults[probeId]
      : undefined
    const result = row === undefined ? 'unknown' : row.result
    const tail = probeEvidenceTail(store, task, probeId)
    return `- ${probeId}（${result}）${tail === undefined ? '' : `：${tail}`}`
  })
  return [
    `任务 ${task.id} 的探针未通过（${failing.length} 条${failing.length > STEER_PROBE_LIMIT ? '，只列前 3 条' : ''}）：`,
    ...lines,
    '请立刻在本回合继续修复上面的失败点；探针由督导执行，不要自己跑命令，修完直接结束本回合。',
  ]
}

/** Body of the L2 "probes pass, completion claim missing" steer. */
function claimSteerBody(task: GuardTask, runLabel: string): string[] {
  return [
    `任务 ${task.id} 的探针已全部通过、本任务 scope 已有改动，但还没有新的「## 完成声明」。`,
    `现在只做一件事：在 ${runLabel}/tasks/${task.id}/notes.md 追加「## 完成声明」，然后立刻结束本回合。`,
    '探针、评估与锚点切换由督导负责；不要调用 update_goal(complete)，也不要在本回合派发下一个任务。',
  ]
}

/**
 * True when the task's notes already carry a REAL `## 完成声明`.
 *
 * `notesSnapshot().declarationState` is the same rule the 0 ms pre-gate uses, so
 * this steer and the audit can never disagree about what counts as written.
 *
 * A pending (un-audited) claim never reaches this check: the caller returns
 * earlier when `pendingCompletionTaskSync` reported one, because that is the
 * audit's business. So "written" here means a claim the audit already consumed —
 * re-nagging for it would be noise, and its `lastEval` gap is what the host round
 * navigation carries.
 */
function declarationWritten(store: GuardStore, task: GuardTask): boolean {
  try {
    const snapshot = notesSnapshot(readFileSync(store.notesPath(task.id), 'utf8'))
    // ONE rule, shared with `auditTask`'s gate: only `real` counts as written.
    // A changed-but-still-template declaration and a declaration buried under a
    // `## 阻塞` section both keep the steer alive instead of pretending the claim
    // exists (P1 review: the old hash+marker test could disagree with the gate).
    return snapshot.declarationState === 'real'
  } catch {
    // An unreadable notes file is not a missing declaration: telling the model
    // to write one it cannot write is noise, and the audit reports the failure.
    return true
  }
}

/**
 * True when the task's own scope really moved since the run was created.
 *
 * Pre-existing dirty paths (`baselineDirty`, captured once at creation) are
 * excluded: a workspace that was already dirty would otherwise look like every
 * task produced work, and the "write your completion claim" steer would fire on
 * an idle turn — exactly the noise §4.3.4 exists to remove.
 */
async function scopeMoved(cwd: string, guardDir: string, state: GuardState, task: GuardTask): Promise<boolean> {
  let changed: readonly string[]
  try {
    changed = await changedPaths(cwd, guardDir)
  } catch {
    return false
  }
  for (const path of changed) {
    if (!pathInScope(path, task.scope)) continue
    const recorded = Object.hasOwn(task.baselineDirty, path)
      ? task.baselineDirty[path]
      : state.baselineDirty !== undefined && Object.hasOwn(state.baselineDirty, path)
        ? state.baselineDirty[path]
        : undefined
    if (recorded !== undefined && recorded === await hashPath(cwd, path)) continue
    return true
  }
  return false
}

/** The mounted `llm` service face this module consumes (structural, no import). */
interface SupervisorLlmFace {
  prepareCall?(
    config: Record<string, unknown>,
    signal?: AbortSignal,
    configure?: (controls: Record<string, unknown>, model: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<{ readonly config: Record<string, unknown>; stream(options: Record<string, unknown>): AsyncIterable<unknown> }>
}

/** The bypass model surface: the mounted service plus the run's evaluator routes. */
function sideEvalLlmOf(
  ctx: SupervisorDeps['ctx'],
  state: GuardState,
  agent: SupervisorAgentFace,
): SideEvalLlm | undefined {
  const service = ctx as unknown as { get?(name: string): unknown }
  if (typeof service.get !== 'function') return undefined
  const llm = service.get('llm') as SupervisorLlmFace | undefined
  if (typeof llm?.prepareCall !== 'function') return undefined
  const routes = resolveEvaluatorRoutes(state, agent)
  if (routes.length === 0) return undefined
  return { prepareCall: llm.prepareCall.bind(llm), routes }
}

/** Default L1 completion-claim scan over the tail of the latest assistant text. */
const L1_COMPLETION_CLAIM = /(?:已完成|全部完成|已经完成|完成声明|收尾|结束本回合|搞定|完工|完成全部|done|finished|complete)/i

/** True when a verdict asks for more work and is confident enough to steer. */
function steersOnVerdict(verdict: { readonly status: string; readonly confidence: string }): boolean {
  if (verdict.confidence === 'low') return false
  return verdict.status === 'missing_verification' || verdict.status === 'drifting'
}

export interface L1TurnStoppingDeps {
  /** The session's own ctx, where `agent/turn-stopping` is dispatched. */
  readonly agentCtx: { on?(name: string, handler: (...args: unknown[]) => unknown): unknown }
  /** The live agent; only `steer` is used, and it must exist to have an effect. */
  readonly agent: SupervisorAgentFace
  /** The bypass controller the caller built from the L1 anchor card. */
  readonly controller: SideEvalController
  /** Where a timed-out closing evaluation is recorded (the caller's store sink). */
  readonly onEvent?: (event: SideEvalEvent) => void
  /** Hard ceiling for one closing evaluation; a timeout lets the turn end. */
  readonly timeoutMs?: number
  /** Defaults to {@link L1_COMPLETION_CLAIM} over the latest assistant text. */
  readonly claimsCompletion?: (snapshot: LiveActivitySnapshot) => boolean
  /** Per-turn steer ceiling; defaults to {@link SUPERVISOR_STEER_LIMIT}. */
  readonly steerLimit?: number
  readonly now?: () => number
}

/**
 * Install the L1 closing pull-back (docs/21 §4.3.4).
 *
 * L1 has no ledger and no probes, so its only in-turn signal is the bypass
 * verdict: when the turn is stopping right after the main line claimed the work
 * is done, one fast bypass call asks whether that claim misses verification. A
 * `drifting` / `missing_verification` verdict with non-low confidence steers the
 * SAME turn back to work instead of ending it and waiting for a host round.
 *
 * Fail-open is the whole contract: a missing claim, a zero-step window, an
 * out-of-budget turn, a timed-out call or a throwing `steer` all mean "let the
 * turn end" — never a throw, never a second call, never a blocked turn.
 *
 * Returns the unsubscribe function the caller should keep for `agent/disposed`.
 */
export function installL1TurnStopping(deps: L1TurnStoppingDeps): () => void {
  if (typeof deps.agentCtx.on !== 'function') return () => undefined
  const budget = new SteerBudget(deps.steerLimit ?? SUPERVISOR_STEER_LIMIT)
  const timeoutMs = deps.timeoutMs ?? L1_CLOSE_EVAL_TIMEOUT_MS
  const now = deps.now ?? Date.now
  const claimsCompletion = deps.claimsCompletion
    ?? ((snapshot: LiveActivitySnapshot): boolean => L1_COMPLETION_CLAIM.test(snapshot.lastAssistantSummary))
  const listener = async (payload: unknown): Promise<void> => {
    const turn = turnOf(payload)
    try {
      if (typeof deps.agent.steer !== 'function') return
      if (!budget.allow(turn)) return
      const snapshot = deps.controller.snapshot()
      // Nothing happened since the last evaluation: there is nothing to judge.
      if (snapshot.stepsSinceLastEval <= 0) return
      if (!claimsCompletion(snapshot)) return
      const outcome = await withTimeout(deps.controller.evaluate('manual'), timeoutMs)
        .catch(() => undefined)
      if (outcome === undefined) {
        // Cancel the timed-out background eval so it does not keep running or
        // inject a stale nudge after the turn has already ended.
        deps.controller.abortInFlight()
        // The bypass missed its budget: record the skip and let the turn end.
        try {
          deps.onEvent?.({
            type: 'side_eval.skipped',
            at: now(),
            trigger: 'manual',
            step: snapshot.step,
            turn: snapshot.turn,
            reason: 'steer-timeout',
            latencyMs: timeoutMs,
          })
        } catch {
          /* the sink is advisory: a broken ledger never keeps a turn open */
        }
        return
      }
      if (!outcome.ok) return
      if (!steersOnVerdict(outcome.verdict)) return
      const nudge = outcome.nudge?.text ?? outcome.verdict.nudge
      if (nudge.trim() === '') return
      if (steerMessage(deps.agent, steerText([nudge]))) budget.spend()
    } catch {
      /* fail-open: a broken bypass must never keep a finished turn open */
    }
  }
  const off = deps.agentCtx.on('agent/turn-stopping', listener)
  return typeof off === 'function' ? off as () => void : () => undefined
}

/**
 * Cold start: re-declare one L1 rule card on a reopened session (docs/21 §4.2.1).
 *
 * L1 has no ledger and no probes, so the card itself is the whole durable state.
 * Everything the session needs is mounted from it here:
 *   - the frozen card, as a SECTION (the prompt, once, rebuilt after compaction)
 *     and only as a CONTEXT on a host without a section face;
 *   - one SideEvalController, the same observer L2 uses, fed by `session/event`;
 *   - the closing pull-back (`installL1TurnStopping`) on the same controller;
 *   - the executor fallback, persisting `activeExecutor` back onto the card so a
 *     second restart resumes on the route the first one switched to.
 *
 * No ledger means no dynamic state block and no probe audit: this attach never
 * registers `SUPERVISOR_ANCHOR_STATE` and never reads git.
 */
export function attachL1Anchor(deps: L1AttachDeps): AttachedL1 {
  // Cold start: the carrier's runtime context died with the old process, so the
  // frozen card must be declared again — as a SECTION, never as a second context.
  return mountL1Attachment({ ...deps, registerCard: true })
}

/**
 * Mount the L1 LIVE runtime on a session that was just created in this process.
 *
 * `anchor.start` freezes the card only after the session exists (the write must
 * never strand a creation), which is later than `agent/created`. Without this
 * entry point the first process of an L1 conversation had no Side-Eval, no
 * turn-stopping and no executor fallback until the next restart.
 *
 * The frozen card is NOT re-declared here: first creation already delivered it
 * through the carrier's runtime context, and a section of the same name would
 * show the model two copies. The module map is what makes the following
 * `agent/created` cold-start branch reuse this mount instead of adding a second
 * controller/listener set.
 */
export async function mountL1AnchorRuntime(
  ctx: SupervisorWatcherContext,
  target: string | L1LiveAgent,
): Promise<AttachedL1 | null> {
  const agent = typeof target === 'string' ? lookupLiveAgent(ctx, target) : target
  if (agent === undefined || typeof agent.id !== 'string') return null
  // Without a live ctx there is no place to register `session/event` or the turn
  // hooks; the caller reports that instead of pretending a mount happened.
  if (agent.ctx === undefined || typeof agent.ctx.on !== 'function') return null
  const existing = ATTACHED_L1.get(agent.id)
  if (existing !== undefined && existing.agent === agent) return existing
  const anchor = await readL1AnchorCard(ctx, agent.id)
  if (anchor === null) return null
  return mountL1Attachment({
    ctx: ctx as never,
    agentCtx: agent.ctx,
    agent,
    anchor,
    cwd: anchor.cwd,
    registerCard: false,
  })
}

/** The live agent an L1 runtime mount needs: identity, prompt ctx and model face. */
export interface L1LiveAgent extends SupervisorAgentFace, ExecutorFallbackAgent {
  readonly ctx?: SupervisorDeps['agentCtx']
  readonly session?: { readonly header?: { readonly cwd?: string } }
}

function lookupLiveAgent(ctx: SupervisorWatcherContext, sessionId: string): L1LiveAgent | undefined {
  const registry = (ctx as { get?(name: string): unknown }).get?.('agents') as { get?(id: string): unknown } | undefined
  const found = registry?.get?.(sessionId)
  return found !== null && typeof found === 'object' ? found as L1LiveAgent : undefined
}

/** Paint the card, then wire the runtime; shared by cold start and first creation. */
function mountL1Attachment(deps: L1AttachDeps & { readonly registerCard: boolean }): AttachedL1 {
  const existing = ATTACHED_L1.get(deps.agent.id)
  if (existing !== undefined && existing.agent === deps.agent) return existing
  existing?.detach()

  let anchor = deps.anchor
  const config = anchor.sideEvalConfig
  const frozenCard: SideEvalFrozenCard = {
    goal: anchor.goal,
    acceptance: anchor.acceptance,
    discipline: anchor.discipline,
    goalHash: anchor.goalHash,
  }
  // A callback, not a string: a rebuilt prompt gets the same bytes from the same
  // card, and an executor switch never changes the frozen text.
  const cardText = (): string => anchorCardText(anchor)
  const systemPrompt = systemPromptOf(deps.agentCtx)
  let surface: AttachedL1['surface'] = 'none'
  let cardDispose: (() => void) | undefined
  if (!deps.registerCard) {
    // First creation: the carrier's runtime context already carries the card.
  } else if (typeof systemPrompt?.section === 'function') {
    surface = 'section'
    cardDispose = disposerOf(systemPrompt.section({
      name: RUNTIME_ANCHOR_NAME,
      order: RUNTIME_ANCHOR_ORDER,
      text: cardText,
      interpolate: false,
    }))
  } else if (typeof systemPrompt?.context === 'function') {
    // Historical surface, for a host without `systemPrompt.section`.
    surface = 'context'
    cardDispose = disposerOf(systemPrompt.context({
      name: RUNTIME_ANCHOR_NAME,
      order: RUNTIME_ANCHOR_ORDER,
      text: cardText,
      interpolate: false,
      required: true,
    }))
  }

  // One route owner: the card's explicit judge route, else the session's own
  // model (the same resolution L2 uses, so the two tiers cannot drift).
  const routes = resolveEvaluatorRoutes(
    { evaluator: config.evaluator, evaluatorFallback: config.evaluatorFallback },
    deps.agent,
  )
  const llm = config.enabled ? sideEvalLlmOfRoutes(deps.ctx, routes) : undefined
  const controller = new SideEvalController({
    ...(llm === undefined ? {} : { llm }),
    frozenCard,
    // Same non-waking delivery as L2: the nudge arrives when the running tool
    // step ends, never in the middle of one.
    deliver: (message: string) => {
      if (typeof deps.agent.inject !== 'function') return
      deps.agent.inject(createUserMessage({ content: [{ type: 'text', text: message }], source: { kind: 'user' } }))
    },
    // L1 has no ledger to append to; the caller may pass a sink, otherwise the
    // observation is dropped (fail-open, exactly like a skipped L2 audit line).
    ...(deps.onEvent === undefined ? {} : { onEvent: deps.onEvent }),
    cooldownMs: config.cooldownMs,
    triggerSteps: config.everySteps,
    idleTimeoutMs: config.idleTimeoutMs,
    totalTimeoutMs: config.totalTimeoutMs,
  })

  let store: RedlineAnchorStore | undefined
  try {
    store = createRedlineAnchorStore({ get: (name: string) => (deps.ctx as unknown as { get(name: string): unknown }).get(name) })
  } catch {
    // A composition without a harness home can still run the card it was given;
    // only persisting an executor switch is unavailable.
    store = undefined
  }

  /** The live session selection, used when the card has never been re-routed. */
  const sessionRoute = (): ModelRoute | undefined => {
    let selection: ReturnType<NonNullable<SupervisorModelFace['current']>>
    try {
      selection = deps.agent.model?.current?.()
    } catch {
      return undefined
    }
    if (selection === undefined || selection.provider === undefined || selection.model === undefined) return undefined
    return {
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    }
  }

  let detached = false
  /**
   * L1's ONLY hard tool rule: no self-rewriting the goal card.
   *
   * Deliberately narrower than the L2 `checkTool`: no scope check, no shell ban,
   * no ledger write ban. A follow-up conversation in an L1 session must stay an
   * ordinary conversation; only `create_goal` and the four self-serving
   * `update_goal` actions are refused. A call attributed to another agent is not
   * ours to judge — same convention as the L2 guard.
   */
  const checkGoalOnly = (exec: Record<string, unknown>): string | undefined => {
    if (detached) return undefined
    const caller = (exec as { agent?: { readonly id?: unknown } }).agent
    if (caller !== undefined && typeof caller.id === 'string' && caller.id !== deps.agent.id) return undefined
    const name = typeof exec.name === 'string' ? exec.name : ''
    if (name === 'create_goal') return L1_GOAL_DENIAL
    if (name !== 'update_goal') return undefined
    const action = argsOf(exec.arguments).action
    if (action === 'complete' || action === 'edit' || action === 'pause' || action === 'blocked') return L1_GOAL_DENIAL
    return undefined
  }

  const offs: (() => void)[] = []
  // Register the goal-only guard on the session's own ctx. The host's `tools`
  // face is optional; a composition without it simply has no tool interposition.
  const toolsFace = (deps.agentCtx as unknown as { get?(name: string): unknown; tools?: unknown }).get?.('tools')
    ?? (deps.agentCtx as unknown as { tools?: unknown }).tools
  const guardFace = (toolsFace as { guard?: unknown } | undefined)?.guard
  if (typeof guardFace === 'function') {
    const dispose = disposerOf(
      (guardFace as (fn: (exec: Record<string, unknown>) => string | undefined) => unknown).call(toolsFace, checkGoalOnly),
    )
    if (dispose !== undefined) offs.push(dispose)
  }
  // A card whose owner turned Side-Eval off still restores its frozen rules and its
  // executor fallback, but it observes nothing: no window, no nudge, no pull-back.
  if (config.enabled && typeof deps.agentCtx.on === 'function') {
    // The host emits `session/event` with TWO positional arguments; wiring the
    // method directly is the exact signature the controller already declares.
    const off = deps.agentCtx.on('session/event', (session: unknown, event: unknown) => controller.handleSessionEvent(session, event))
    if (typeof off === 'function') offs.push(off as () => void)
  }
  if (config.enabled) {
    offs.push(installL1TurnStopping({
      agentCtx: deps.agentCtx,
      agent: deps.agent,
      controller,
      ...(deps.onEvent === undefined ? {} : { onEvent: deps.onEvent }),
    }))
  }
  offs.push(installExecutorFallback(deps.agentCtx, deps.agent, {
    fallback: () => anchor.executorFallback,
    // A restarted card keeps the route the previous process switched to.
    current: () => anchor.activeExecutor ?? sessionRoute(),
    record: async ({ to, at }) => {
      // Strictly newer than the card we loaded: a card rewritten elsewhere in the
      // meantime still wins on `write`, and the next failure re-reads it.
      const next: AnchorRecord = {
        ...anchor,
        activeExecutor: to,
        updatedAt: Math.max(anchor.updatedAt + 1, at, Date.now()),
      }
      anchor = next
      if (store === undefined) return
      try {
        anchor = (await store.write(next)).anchor
      } catch {
        // The session ALREADY runs on the new route; losing the card write must not
        // fail the retried step. `reportAnchorFailure` is the writer path's job.
      }
    },
  }))

  const detach = (): void => {
    // Flip this FIRST: even a host whose `tools.guard` returned no disposer must
    // stop denying the moment the session is released.
    detached = true
    controller.dispose()
    for (const off of offs.splice(0)) {
      try { off() } catch { /* a host disposer that throws must not break disposal */ }
    }
    try { cardDispose?.() } catch { /* same */ }
    if (ATTACHED_L1.get(deps.agent.id) === attached) ATTACHED_L1.delete(deps.agent.id)
  }
  const attached: AttachedL1 = {
    controller,
    get anchor(): AnchorRecord { return anchor },
    surface,
    agent: deps.agent,
    detach,
  }
  ATTACHED_L1.set(deps.agent.id, attached)
  return attached
}

/** The mounted `llm` face for an L1 bypass judge, or `undefined` when unavailable. */
function sideEvalLlmOfRoutes(
  ctx: SupervisorDeps['ctx'],
  routes: ReturnType<typeof resolveEvaluatorRoutes>,
): SideEvalLlm | undefined {
  const service = ctx as unknown as { get?(name: string): unknown }
  if (typeof service.get !== 'function' || routes.length === 0) return undefined
  const llm = service.get('llm') as SupervisorLlmFace | undefined
  if (typeof llm?.prepareCall !== 'function') return undefined
  return { prepareCall: llm.prepareCall.bind(llm), routes }
}


/** The frozen L1 card text: byte-identical to `composeAnchor` on the same draft. */
export function anchorCardText(anchor: {
  readonly goal: string
  readonly acceptance: string
  readonly discipline: string
}): string {
  return `目标：${anchor.goal}\n\n验收：${anchor.acceptance}\n\n纪律：${anchor.discipline}`
}

function disposerOf(value: unknown): (() => void) | undefined {
  return typeof value === 'function' ? value as () => void : undefined
}

export interface L1AttachDeps {
  readonly ctx: SupervisorDeps['ctx']
  readonly agentCtx: SupervisorDeps['agentCtx']
  readonly agent: SupervisorAgentFace & ExecutorFallbackAgent
  readonly anchor: AnchorRecord
  /** The session's effective directory (kept for parity with the L2 attach). */
  readonly cwd: string
  /** Where the three `side_eval.*` observations go; dropped by default. */
  readonly onEvent?: (event: SideEvalEvent) => void
}

export interface AttachedL1 {
  readonly controller: SideEvalController
  /** The card as it stands now: an automatic switch updates `activeExecutor`. */
  readonly anchor: AnchorRecord
  /** Which prompt surface received the frozen card, if any. */
  readonly surface: 'section' | 'context' | 'none'
  /** The exact live agent object this attachment belongs to. */
  readonly agent: SupervisorAgentFace
  /** Release the card contribution, every listener and the bypass controller. */
  readonly detach: () => void
}

/** Live L1 attachments in this process, keyed by session id. */
const ATTACHED_L1 = new Map<string, AttachedL1>()

export function attachedL1For(sessionId: string): AttachedL1 | undefined {
  return ATTACHED_L1.get(sessionId)
}

/**
 * The phase the live closure should carry after one ledger update.
 *
 * `run.json.phase` is sticky only while the run is finished. A rollback turns a
 * completed run back into `active`, and keeping the old `completed` phase would
 * silence side-eval forever (P2 review). Pure so the transition is testable
 * without mounting a whole session.
 */
export function nextRunPhase(
  current: RunMeta['phase'] | undefined,
  status: GuardState['status'],
  observed?: RunMeta['phase'],
): RunMeta['phase'] | undefined {
  // `tasks.json.status === 'completed'` is one half of the OR; a freshly read
  // `run.json.phase` is the other. When both disagree, either one saying
  // completed keeps side-eval silent. A rollback writes `phase: 'running'`, and
  // that observation is what lifts the silence — never infer it from `active`
  // alone, which would also suppress a genuine split state.
  if (status === 'completed') return 'completed'
  if (observed !== undefined) return observed
  return current
}

/**
 * Attach anchors, tool guard and the probe audit; throws only when the run is unusable.
 */
export async function attachSupervisor(deps: SupervisorDeps): Promise<AttachedSupervisor> {
  const key = attachKey(deps.agent.id, deps.cwd, deps.runId)
  const existing = ATTACHED.get(key)
  if (existing !== undefined && existing.agent === deps.agent) return existing
  // A run's layout is a fact on disk, not a guess: resolve it once and use the
  // same root for the store, the guard and every path the model is shown.
  const located = await locateRunOf(deps.ctx, deps.cwd, deps.runId)
  const mode: StorageMode = located?.mode ?? 'legacy-docs'
  const root = located?.root ?? join(deps.cwd, 'docs', 'guard', deps.runId)
  const runLabel = runDirLabel(mode, root, deps.runId)
  const guardDir = guardDirRelOf(mode, deps.runId)
  const store = new GuardStore(root)
  const initial = await store.readState()
  if (initial === null) throw new Error('supervisor run is missing')
  let live = initial
  const anchorOptions = { cwd: deps.cwd, runDir: runLabel }
  /**
   * The frozen prefix is captured ONCE and served byte-for-byte on every step.
   *
   * A prompt cache is a prefix cache, so a single changed byte in the frozen
   * goal card costs the whole cached prefix. Recomputing it from `live` each
   * step would also let a hand-edited ledger silently rewrite bytes the model
   * already saw. It is recomputed only on the one legitimate transition: the
   * run finishing (rules must disappear) or a rollback reopening it.
   */
  let anchorPrefix = renderAnchorParts(initial, anchorOptions).prefix

  const systemPrompt = systemPromptOf(deps.agentCtx)
  const anchorsAvailable = typeof systemPrompt?.context === 'function'
  // Deduplicate `anchor.truncated` across process restarts / re-attaches: only
  // append a new event when the run has not yet recorded truncation, or when
  // the truncated byte shape actually changed.
  let lastRecordedTruncation = await store.readLastAnchorTruncation()
  /**
   * The ONE dynamic block: rebuilt from the live ledger on every step, so a
   * task switch, a new judged gap and a scope change are visible immediately.
   */
  const stateText = (): string => {
    const rendered = renderAnchorDetailed(live, { ...anchorOptions, frozenPrefix: anchorPrefix })
    const sameAsLast = lastRecordedTruncation !== null
      && lastRecordedTruncation.originalBytes === rendered.originalBytes
      && lastRecordedTruncation.keptBytes === rendered.keptBytes
    if (rendered.truncated && !sameAsLast) {
      lastRecordedTruncation = { originalBytes: rendered.originalBytes, keptBytes: rendered.keptBytes }
      void store.appendEvents([{
        type: 'anchor.truncated',
        at: Date.now(),
        // The merged block has no side. The event union still spells the field
        // `head | tail` (schema.ts is another card's write domain), so the single
        // block is recorded under the historical `head` spelling.
        side: 'head',
        originalBytes: rendered.originalBytes,
        keptBytes: rendered.keptBytes,
      }]).catch(() => undefined)
    }
    return rendered.text
  }
  let anchorDispose: (() => void) | undefined
  if (systemPrompt?.context === undefined) {
    // An anchor-less session still gets the audit; record the degraded mount.
    await store.appendEvents([{ type: 'setup.failed', at: Date.now(), step: 'anchors', message: 'systemPrompt.context is unavailable' }])
  } else {
    const contribution = systemPrompt.context({
      name: SUPERVISOR_ANCHOR_STATE,
      order: SUPERVISOR_ANCHOR_STATE_ORDER,
      text: stateText,
      interpolate: false,
      required: true,
    })
    // A handoff (or any release) must remove the anchor from the OLD session, or
    // it keeps re-sending supervisor rules after it no longer owns the run.
    anchorDispose = typeof contribution === 'function'
      ? contribution as () => void
      : contribution !== null && typeof contribution === 'object'
        && typeof (contribution as { dispose?: unknown }).dispose === 'function'
        ? () => { (contribution as { dispose(): void }).dispose() }
        : undefined
  }

  const meta = await store.readMeta()
  // `run.json.phase` and `tasks.json.status` are two independent completion
  // facts (docs/17 §23.2 S1). The controller reads this pair on every event;
  // `status` is always live, the phase is refreshed here when it is first read.
  let runPhase = meta?.phase
  // Probing the remote shells out to gh/glab (`auth status`). It runs inside
  // `setup` and inside the SERIAL `agent/created` dispatch, so a hung CLI would
  // hold up every later session: give the probe its own short budget and fall
  // back to "off" instead of the 60s mirror timeout.
  const mirror = await withTimeout(detectMirror(deps.cwd), deps.mirrorProbeMs ?? MIRROR_PROBE_MS)
    .catch((): MirrorConfig => ({ mode: 'off', reason: 'remote probe timed out' }))
  if (meta !== null) {
    // Merge into the latest meta under the store lock: the probe above shells out
    // to `gh`/`glab` and a concurrent first-message marker must not be erased.
    await store.updateMeta(current => ({
      ...current,
      sessionId: deps.agent.id,
      phase: initial.status === 'completed' ? 'completed' : 'running',
      // A successful mount clears the previous failure: a red "mount incomplete"
      // line that never goes away is worse than no line at all.
      setup: { ...current.setup, anchors: anchorsAvailable, guard: true, failedStep: undefined, errorMessage: undefined },
      mirror: {
        // Keep the durable issue identity and retry state: re-attaching after a
        // restart must not make the next DONE create a second issue.
        ...current.mirror,
        mode: mirror.mode,
        ...(mirror.provider === undefined ? {} : { provider: mirror.provider }),
        ...(mirror.host === undefined ? {} : { host: mirror.host }),
        // A successful probe clears the old failure: a cold start that timed out
        // once kept `'remote probe timed out'` on a healthy `auto` mirror forever.
        ...(mirror.mode === 'auto' ? { reason: undefined } : mirror.reason === undefined ? {} : { reason: mirror.reason }),
      },
      updatedAt: Date.now(),
    }))
  }

  // Remember where this run lives, outside the repository. `guard.supervisor`
  // needs a live agent to learn the workspace, so without this an ordinary
  // restart made the whole card vanish while its ledger sat on disk.
  await rememberSupervisorRun(homeDirOf(deps.ctx), {
    sessionId: deps.agent.id,
    cwd: deps.cwd,
    runId: deps.runId,
  })

  const taskSwitchHook: { reset?: () => void } = {}
  const activeSubagents = new Set<string>()
  const pendingSendMessages = new Map<string, string>()
  /** Abort the side-eval call in flight the moment the run finishes. */
  const sideEvalAbort: { current?: () => void } = {}
  const activeTaskKey = (state: GuardState): string => runningTasks(state).map(task => task.id).join(',')
  const applyLiveState = (next: GuardState | null, observedPhase?: RunMeta['phase']): void => {
    if (next === null) return
    // Finishing and reopening are the only legitimate prefix changes: the
    // frozen card itself must never move while the run is in the same phase.
    if ((next.status === 'completed') !== (live.status === 'completed')) {
      anchorPrefix = renderAnchorParts(next, anchorOptions).prefix
    }
    const switched = activeTaskKey(next) !== activeTaskKey(live)
    live = next
    if (next.status === 'completed') sideEvalAbort.current?.()
    runPhase = nextRunPhase(runPhase, next.status, observedPhase)
    if (switched) {
      activeSubagents.clear()
      pendingSendMessages.clear()
      taskSwitchHook.reset?.()
    }
  }

  const auditLock = new SerialLock()
  // Track when `agent/pre-step` already audited a completion declaration and
  // advanced to a brand-new task in the same turn, so the closing
  // `agent/turn-stopping` does not immediately run failing heavy probes on
  // that untouched next task.
  let preStepAdvancedTo: string | null = null
  const handler = async (): Promise<void> => {
    await auditLock.run(async () => {
      const next = await auditTurn({
        ctx: deps.ctx,
        agent: deps.agent,
        cwd: deps.cwd,
        runId: deps.runId,
        store,
        mirror,
        mirrorAsync: true,
        guardDir,
        runLabel,
      })
      applyLiveState(next)
    })
  }

  const refresh = async (): Promise<void> => {
    // Re-read the phase too: a rollback (or an external completion) writes
    // `run.json`, and a stale local phase would either silence a live run or
    // resurrect noise on a finished one.
    const currentMeta = await store.readMeta()
    const next = await store.readState()
    applyLiveState(next, currentMeta?.phase)
  }

  // ── M2 bypass wiring (U13) ────────────────────────────────────────────────
  //
  // One controller per attached L2 session. The frozen card's three fields are
  // immutable for the life of a run, so they are read once; the CURRENT task is
  // resolved lazily through a getter, which lets a task switch reach the next
  // bypass call without rebuilding the controller (and keeps message 1 of the
  // judge prompt prefix-cacheable between task switches).
  const sideEvalCard: SideEvalFrozenCard = {
    goal: initial.goal,
    acceptance: initial.acceptance,
    discipline: initial.discipline,
    goalHash: initial.goalHash,
    enforcement: initial.enforcement,
    get task(): SideEvalTaskCard | undefined {
      const task = runningTasks(live).at(0)
      return task === undefined
        ? undefined
        : { id: task.id, acceptance: task.acceptance, scope: task.scope }
    },
  }
  const baseSideEvalLlm = sideEvalLlmOf(deps.ctx, initial, deps.agent)
  const sideEvalLlm: SideEvalLlm | undefined = baseSideEvalLlm === undefined
    ? undefined
    : {
      prepareCall: baseSideEvalLlm.prepareCall,
      // Read routes dynamically from `live` so mid-run `guard.switch` updates side-eval too.
      get routes() {
        return resolveEvaluatorRoutes(live, deps.agent)
      },
    }
  const sideEval = new SideEvalController({
    ...(sideEvalLlm === undefined ? {} : { llm: sideEvalLlm }),
    frozenCard: sideEvalCard,
    // The bypass NEVER wakes the session: `inject` is delivered to `next-step`
    // with `wakeup=false`, so the nudge arrives when the running tool step ends.
    // A throwing host is left to the controller, which records it as a
    // `deliver-failed` skip instead of mistaking it for a delivered nudge; a
    // composition with no `inject` face is simply a no-op.
    deliver: (message: string) => {
      if (typeof deps.agent.inject !== 'function') return
      deps.agent.inject(createUserMessage({ content: [{ type: 'text', text: message }], source: { kind: 'user' } }))
    },
    // Fail-open: a broken ledger write must never interrupt the host's bus.
    onEvent: (event: SideEvalEvent) => {
      void store.appendEvents([event]).catch(() => undefined)
    },
    // A finished run is an ordinary conversation again: no evaluation and no
    // process nudge may land on the human's next request (docs/17 §23.2 S1).
    completed: () => live.status === 'completed' || runPhase === 'completed',
  })
  sideEvalAbort.current = () => { sideEval.abortInFlight() }
  taskSwitchHook.reset = () => { sideEval.resetTaskWindow() }
  const trackSubagentEvent = (raw: unknown): void => {
    if (raw === null || typeof raw !== 'object') return
    const record = raw as Record<string, unknown>
    const type = typeof record.type === 'string' ? record.type : ''
    const data = record.data !== null && typeof record.data === 'object' ? record.data as Record<string, unknown> : undefined
    if (data === undefined) return
    if (type === 'subagent/catalog') {
      const name = typeof data.name === 'string' ? data.name.trim() : ''
      if (name !== '') activeSubagents.add(name)
      return
    }
    if (type === 'tool/call' && data.name === 'send_message') {
      const callId = typeof data.callId === 'string' ? data.callId : ''
      const args = argsOf(data.arguments)
      const target = typeof args.agent === 'string' ? args.agent.trim() : ''
      if (callId !== '' && target !== '') pendingSendMessages.set(callId, target)
      return
    }
    // PTC (Code Mode): the same send_message arrives as a nested dispatch keyed
    // by `subCallId`; the start records the target, the settled dispatch proves
    // whether the worker was actually reached.
    if (type === 'tool/ptc-dispatch-start' && data.name === 'send_message') {
      const subCallId = typeof data.subCallId === 'string' ? data.subCallId : ''
      const args = argsOf(data.arguments)
      const target = typeof args.agent === 'string' ? args.agent.trim() : ''
      if (subCallId !== '' && target !== '') pendingSendMessages.set(subCallId, target)
      return
    }
    if (type === 'tool/ptc-dispatch') {
      const subCallId = typeof data.subCallId === 'string' ? data.subCallId : ''
      let target = subCallId === '' ? undefined : pendingSendMessages.get(subCallId)
      if (subCallId !== '') pendingSendMessages.delete(subCallId)
      // A truncated stream can lose the start event; the settled dispatch
      // repeats the arguments, so the target is still recoverable.
      if (target === undefined && data.name === 'send_message') {
        const args = argsOf(data.arguments)
        const recovered = typeof args.agent === 'string' ? args.agent.trim() : ''
        if (recovered !== '') target = recovered
      }
      if (target === undefined) return
      const failed = data.isError === true || data.error !== undefined
      if (!failed) activeSubagents.add(target)
      return
    }
    if (type === 'tool/result') {
      const message = data.message !== null && typeof data.message === 'object' ? data.message as Record<string, unknown> : undefined
      const callId = typeof data.callId === 'string'
        ? data.callId
        : typeof data.toolCallId === 'string'
          ? data.toolCallId
          : typeof message?.toolCallId === 'string'
            ? message.toolCallId
            : ''
      if (callId === '') return
      const target = pendingSendMessages.get(callId)
      if (target === undefined) return
      pendingSendMessages.delete(callId)
      const failed = data.isError === true || data.error !== undefined || message?.isError === true
      if (!failed) activeSubagents.add(target)
      return
    }
    if (type === 'user/message') {
      const content = Array.isArray(data.content) ? data.content : []
      for (const block of content) {
        if (block === null || typeof block !== 'object') continue
        const text = (block as { text?: unknown }).text
        if (typeof text !== 'string') continue
        const match = /^Background subagent ([^\s]+) finished\b/.exec(text)
        if (match?.[1] !== undefined) activeSubagents.delete(match[1])
      }
    }
  }
  let detached = false
  const l2Disposers: (() => void)[] = []
  const registerDisposer = (raw: unknown): void => {
    if (typeof raw === 'function') {
      l2Disposers.push(raw as () => void)
      return
    }
    if (raw !== null && typeof raw === 'object' && typeof (raw as { dispose?: unknown }).dispose === 'function') {
      l2Disposers.push(() => { (raw as { dispose(): void }).dispose() })
    }
  }
  const detach = (): void => {
    if (detached) return
    detached = true
    activeSubagents.clear()
    pendingSendMessages.clear()
    sideEval.dispose()
    try { anchorDispose?.() } catch { /* a host disposer that throws must not break detach */ }
    for (const dispose of l2Disposers.splice(0)) {
      try { dispose() } catch { /* disposer error must not break detach */ }
    }
  }

  const steerBudget = new SteerBudget(SUPERVISOR_STEER_LIMIT)
  /**
   * The L2 closing pull-back (docs/21 §4.3.4).
   *
   * Runs AFTER the audit and only on the ledger the audit just wrote: the
   * probe verdicts are therefore this turn's real ones, not last turn's. Every
   * condition is answered from that ledger (or from `git status` for the scope
   * movement), and a `claimed` completion note means the audit already owns the
   * turn — probes, evaluation and the anchor switch all run there, so steering
   * would only race them.
   */
  const l2Steer = async (claimed: string | undefined, turn: number | undefined): Promise<void> => {
    if (typeof deps.agent.steer !== 'function') return
    if (live.status !== 'active' || live.parallel !== 1) return
    const task = runningTasks(live).at(0)
    if (task === undefined || task.status !== 'IN_PROGRESS') return
    if (!steerBudget.allow(turn)) return
    if (claimed !== undefined) return
    // (a) A failing probe: name the real tail so the same turn keeps fixing it.
    const probeBody = probeSteerBody(store, task)
    if (probeBody !== undefined) {
      if (steerMessage(deps.agent, steerText(probeBody))) steerBudget.spend()
      return
    }
    // (b) Probes pass (the branch above proved it), the task's scope really
    // moved and no declaration exists yet: this is the idle loop that used to
    // burn host rounds until `IDLE_STALL_LIMIT` blocked the task.
    if (task.probes.length === 0 && Object.keys(task.probeResults).length === 0) return
    if (!await scopeMoved(deps.cwd, guardDir, live, task)) return
    if (declarationWritten(store, task)) return
    if (steerMessage(deps.agent, steerText(claimSteerBody(task, runLabel)))) steerBudget.spend()
  }
  /** Audit first (unchanged semantics), then the best-effort pull-back. */
  const turnStopping = async (payload: unknown): Promise<void> => {
    if (detached) return
    let claimed: string | undefined
    try {
      claimed = pendingCompletionTaskSync(store, live)?.id
    } catch {
      claimed = undefined
    }
    // When a background subagent is still running and no completion claim was
    // written, the main session is yielding to wait for the subagent's wakeup:
    // running heavy probes and steering now burns an attempt on empty work.
    if (claimed === undefined && activeSubagents.size > 0) return
    // When `agent/pre-step` just completed the previous task and advanced to
    // a new task in this same turn, and the model merely emitted its closing
    // text without touching the new task yet, skip the premature failing audit.
    const focusNow = runningTasks(live).at(0)?.id
    if (claimed === undefined && preStepAdvancedTo !== null && focusNow === preStepAdvancedTo) {
      preStepAdvancedTo = null
      return
    }
    preStepAdvancedTo = null
    if (claimed !== undefined) activeSubagents.clear()
    await handler()
    try {
      await l2Steer(claimed, turnOf(payload))
    } catch {
      /* a failed steer must never turn a finished turn into an error */
    }
  }

  // Historical path spelling, kept for the case-insensitive APFS alias check. A
  // plugin-data run has nothing inside the workspace, so these never match it.
  const legacyGuardDir = join('docs', 'guard', deps.runId).split(sep).join('/')
  const legacyGuardDirLower = legacyGuardDir.toLowerCase()

  /** The tool guard's decision; `undefined` means the call is allowed. */
  const checkTool = (exec: Record<string, unknown>): string | undefined => {
    if (detached) return undefined
    const caller = (exec as { agent?: { readonly id?: unknown } }).agent
    if (caller !== undefined && typeof caller.id === 'string' && caller.id !== deps.agent.id) return undefined
    // Once the supervised run has completed, stand down completely so follow-up
    // conversation in the same session is not locked read-only forever. A later
    // human rollback calls `refresh()` and reopens `status` to `'active'`,
    // which immediately re-engages every rule below.
    if (live.status === 'completed') return undefined
    const name = typeof exec.name === 'string' ? exec.name : ''
    const args = argsOf(exec.arguments)
    if (name === 'create_goal') {
      return 'guard: 这次运行已经有督导目标；不要另建 goal。'
    }
    if (name === 'update_goal') {
      if (args.action === 'complete') {
        // Name the exact file and the exact next action. The old sentence
        // ("还有任务未通过") was read as "this session has no guard tool" by a
        // bridged model, which then spun `update_goal(complete)` for 200+ rounds.
        const pending = live.tasks.filter(task => task.status !== 'DONE')
        const current = runningTasks(live)
        const focus = (current.length > 0 ? current : pending).slice(0, 3).map(task => task.id)
        const paths = focus.map(id => `${runLabel}/tasks/${id}/notes.md`).join('、')
        const count = `${pending.length}/${live.tasks.length}`
        const where = focus.length === 0 ? '' : `（当前：${focus.join('、')}）`
        return `guard: 还有 ${count} 个任务未通过${where}，不能标记目标完成。请审查产物后在 ${paths} 追加「## 完成声明」（该文件是督导允许主会话写入的例外），然后直接结束本回合，由督导跑探针并切换锚点；不要调用 update_goal(complete)。`
      }
      if (args.action === 'edit') return 'guard: 目标变更必须由用户确认。'
      // `pause` disarms the host goal just like `blocked`: a model-initiated
      // stop leaves the ledger `active` with nothing on the card that explains
      // it. Pausing is the human's decision, from the host UI.
      if (args.action === 'pause') return 'guard: 暂停只能由用户在宿主界面发起；不要自行暂停目标。'
      // `blocked` is recorded only by the supervisor loop, which also writes the
      // reason the card shows.
      if (args.action === 'blocked') {
        const focus = (runningTasks(live).length > 0 ? runningTasks(live) : live.tasks).slice(0, 3).map(task => task.id)
        const paths = focus.map(id => `${runLabel}/tasks/${id}/notes.md`).join('、')
        return `guard: 只有督导循环可以判定阻塞；请把卡点写进 ${paths}（督导允许主会话写入的例外），然后继续尝试。`
      }
      return undefined
    }
    if (name === 'subagent' || name === 'subagent_fork') {
      const claimed = pendingCompletionTaskSync(store, live)
      if (claimed !== undefined) {
        return `guard: 当前任务（${claimed.id}）已写入「## 完成声明」，请先结束本回合让督导完成探针与评估并切换锚点，再派发下一个任务。`
      }
    }
    // DSH 0.2.3-alpha.4 PTC (Code Mode): `run_code` is the only directly
    // callable entry, and every nested `tools.*` call comes back through this
    // guard with a `parent`. Admit the outer program in enforce mode — its
    // nested calls are still guarded one by one — but never one whose own text
    // writes git history: commits and tags belong to the supervisor.
    if (name === 'run_code' && exec.parent === undefined && isPtcPreset(deps.agent.session?.header?.agentPreset ?? '')) {
      if (destructiveGitProgramDenial(typeof args.code === 'string' ? args.code : '') !== undefined) {
        return PTC_RUN_CODE_GIT_DENIAL
      }
      if (live.enforcement === 'enforce') return undefined
    }
    if (live.enforcement !== 'enforce') return undefined
    if (DENIED_IN_ENFORCE.has(name) || isShellTool(name)) {
      return isShellTool(name)
        ? 'guard: 主会话不直接执行命令；交给子会话或插件的探针。'
        : `guard: ${name} 不在严格模式允许的工具内；改用 write/edit，或交子会话。`
    }
    if (name === 'write' || name === 'edit') {
      const raw = typeof args.file_path === 'string' ? args.file_path : ''
      if (raw === '') return 'guard: 写操作缺少文件路径。'
      // The run directory FIRST, wherever it lives: a plugin-data ledger is
      // outside the workspace, so its absolute path must be recognized before
      // the workspace-relative rule rejects it. Its three record files stay the
      // only writable entries — the ledger itself is never the model's to change.
      const absolute = isAbsolute(raw) ? raw : join(deps.cwd, raw)
      const insideRun = relativeUnderRoot(root, absolute)
      if (insideRun !== null) return guardDirDenial(insideRun, runLabel)
      const path = relativePathOf(deps.cwd, raw)
      if (path === null) return 'guard: 只允许写工作区内的文件。'
      // Historical `docs/guard` spelling, including the case-alias form: on APFS
      // `docs/GUARD/...` is the same directory as the plugin's own ledger.
      if (path === legacyGuardDir) return guardDirDenial('', runLabel)
      if (path.startsWith(`${legacyGuardDir}/`)) return guardDirDenial(path.slice(legacyGuardDir.length + 1), runLabel)
      const lower = path.toLowerCase()
      if (lower === legacyGuardDirLower) return guardDirDenial('', runLabel)
      if (lower.startsWith(`${legacyGuardDirLower}/`)) return guardDirDenial(path.slice(legacyGuardDir.length + 1), runLabel)
      const tasks = runningTasks(live)
      if (tasks.some(task => pathInScope(path, task.scope))) return undefined
      const names = tasks.map(task => task.id).join('、')
      return `guard: ${path} 不在当前任务 scope 内${names === '' ? '' : `（${names}）`}；先提交范围变更。`
    }
    return undefined
  }

  const tools = (deps.agentCtx as unknown as { get?(name: string): unknown; tools?: unknown }).get?.('tools')
    ?? (deps.agentCtx as unknown as { tools?: unknown }).tools
  if (typeof (tools as { guard?: unknown } | undefined)?.guard === 'function') {
    registerDisposer((tools as { guard(fn: (exec: Record<string, unknown>) => string | undefined): unknown }).guard(checkTool))
  }

  if (typeof deps.agentCtx.on === 'function') {
    // The host emits `session/event` with TWO positional arguments; wiring the
    // controller method directly keeps that signature without an adapter.
    registerDisposer(deps.agentCtx.on('session/event', (session: unknown, event: unknown) => {
      if (detached) return
      if (event !== null && typeof event === 'object' && (event as { type?: unknown }).type === 'tool/call') {
        preStepAdvancedTo = null
      }
      trackSubagentEvent(event)
      sideEval.handleSessionEvent(session, event)
    }))
    registerDisposer(deps.agentCtx.on('agent/turn-stopping', (payload: unknown) => turnStopping(payload)))
    registerDisposer(deps.agentCtx.on('agent/pre-step', async (payload: unknown, next: unknown) => {
      if (detached) return typeof next === 'function' ? await (next as () => unknown)() : undefined
      // A blocked run must not burn a model round on a step the audit refuses
      // anyway: a milestone rejection, a human red line, a dead batch.
      if (stepRejected(live)) return { kind: 'reject' }
      const pendingClaim = pendingCompletionTaskSync(store, live)
      if (pendingClaim !== undefined) {
        await handler()
        const afterTask = runningTasks(live).at(0)
        if (afterTask !== undefined && afterTask.id !== pendingClaim.id && afterTask.status === 'TODO') {
          preStepAdvancedTo = afterTask.id
        }
      }
      const incoming = stepMessages(payload)
      const base = typeof next === 'function' ? await (next as () => unknown)() : undefined
      // A finished run is an ordinary conversation again: no navigation.
      if (live.status === 'completed' || rejectsStep(base)) return base
      if (goalRoundCount(incoming) === 0) return base
      const override = createUserMessage({
        content: [{ type: 'text', text: supervisorRoundOverrideText(live, runLabel) }],
        source: { kind: 'user' },
      })
      const outbound = enteredMessages(base) ?? incoming
      return { kind: 'enter' as const, messages: [...outbound, override] }
    }))
  }

  // A failed model request is where `executorFallback` used to be a promise with
  // no mechanism: the ledger recorded it and nothing ever selected it. The
  // listener lives on the session's own ctx, so a restart re-installs it from
  // the same attach path.
  registerDisposer(installExecutorFallback(deps.agentCtx, deps.agent as unknown as ExecutorFallbackAgent, {
    // Getter, not a snapshot: a rollback can rewrite the fallback mid-run.
    fallback: () => live.executorFallback,
    current: () => live.activeExecutor ?? live.executor,
    // Same stand-down rule as `checkTool`: only a live run may be re-routed.
    enabled: () => live.status === 'active',
    record: async ({ from, to, reason, at }) => {
      // Under the store lock: an audit racing this switch must not write back a
      // stale `activeExecutor`, and the rendered page must show the new route.
      const next = await store.mutate(current => ({
        state: { ...current, activeExecutor: to, updatedAt: Date.now() },
        events: [{
          type: 'executor.switched' as const,
          at,
          from: from === undefined ? '（未设置）' : judgeRouteLabel(from),
          to: judgeRouteLabel(to),
          reason,
        }],
      }))
      if (next !== null) live = next
    },
    note: async ({ at, code, provider, turn, step, why }) => {
      // The event union has no runtime-failure variant yet (schema.ts belongs to
      // another card), so the structured code rides the append-only audit line
      // whose stage field is free-form and which never touches `run.json`: the
      // card a human reads is unchanged.
      await store.appendEvents([{
        type: 'setup.failed',
        at,
        step: 'executor-fallback',
        message: `自动回退未执行：${code}（provider=${provider}，turn=${turn}，step=${step}）：${why}`,
      }])
    },
  }))

  const attached: AttachedSupervisor = {
    store,
    get state(): GuardState { return live },
    handler,
    refresh,
    checkTool,
    agent: deps.agent,
    sideEval,
    detach,
  }
  ATTACHED.set(key, attached)
  return attached
}

/**
 * Create the host goal for an already-live agent.
 *
 * Must be called after `agents.create`/`resume` resolves: the goal service
 * throws `GOAL_AGENT_NOT_LIVE` for any agent still inside its `setup` callback.
 * A failure is recorded on the run instead of thrown, so a mounted session is
 * never destroyed by a goal-service problem.
 */
export async function armSupervisorGoal(deps: ArmGoalDeps): Promise<boolean> {
  const store = (await storeForRun(deps.ctx, deps.cwd, deps.runId)).store
  const meta = await store.readMeta()
  const state = await store.readState()
  if (meta === null || state === null) return false
  // A finished, paused or stopped run must not grow a fresh goal: opening its
  // session to read the record would otherwise arm a goal that nothing ever
  // completes. A rollback clears `goalBlocked` and sets `active` first.
  if (state.status !== 'active' || state.goalBlocked !== undefined) return false
  const goals = goalsOf(deps.ctx)
  if (goals?.create === undefined) return false
  let existing: GoalViewFace | undefined
  try {
    existing = goals.get?.(deps.agent)
  } catch {
    existing = undefined
  }
  // A completed goal is not "already armed": only `create` replaces it, which is
  // exactly what a rollback back into a finished run needs.
  if (existing !== undefined && existing.phase !== 'complete') {
    // On a cold start the host `GoalService` sets the goal it finds on
    // `agent/created` to `activation: 'disarmed'`. Reporting "already armed" then
    // left the ledger healthy while the round driver saw `activation !== 'armed'`
    // and never drove another turn. A `paused` goal stays paused: that is the
    // human's own pause, and only an explicit rollback may resume it.
    //
    // An exhausted `round-limit` block is different: it was not a human decision
    // and `resume` refuses it, so the cap is raised first. Otherwise reopening
    // this session after a long run leaves a ledger that says "active" with a
    // goal that can never drive another turn.
    const needsResume = (existing.phase === 'active' && existing.activation === 'disarmed')
      || (existing.phase === 'blocked' && goalExhausted(existing))
    if (needsResume) {
      if (goalExhausted(existing)) {
        try {
          if (!await extendAndResume(goals, deps.agent, existing)) {
            await recordGoalFailure(store, 'goal round budget exhausted and the host cannot raise it')
            return false
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : 'goal resume failed'
          await recordGoalFailure(store, message)
          return false
        }
      } else {
        if (goals.resume === undefined) return false
        try {
          await goals.resume(deps.agent, { id: existing.id, revision: existing.revision })
        } catch (error) {
          const message = error instanceof Error ? error.message : 'goal resume failed'
          await recordGoalFailure(store, message)
          return false
        }
      }
    }
    await markGoalReady(store)
    return true
  }
  try {
    goals.create(deps.agent, {
      objective: objectiveOf(state),
      maxGoalRounds: initialGoalRounds(state.tasks.length),
    })
  } catch (error) {
    await recordGoalFailure(store, error instanceof Error ? error.message : 'goal creation failed')
    return false
  }
  await markGoalReady(store)
  return true
}

/** Persist "the goal is armed" onto the latest `run.json` under the store lock. */
async function markGoalReady(store: GuardStore): Promise<void> {
  await store.updateMeta(current => ({
    ...current,
    phase: 'running',
    setup: { ...current.setup, goal: true, failedStep: undefined, errorMessage: undefined },
    updatedAt: Date.now(),
  }))
}

/** Record a goal-service refusal without throwing away the mounted session. */
async function recordGoalFailure(store: GuardStore, message: string): Promise<void> {
  const clipped = message.slice(0, 500)
  await store.updateMeta(current => ({
    ...current,
    phase: 'setup-failed',
    setup: { ...current.setup, goal: false, failedStep: 'goal', errorMessage: clipped },
    updatedAt: Date.now(),
  }))
  await store.appendEvents([{ type: 'setup.failed', at: Date.now(), step: 'goal', message: clipped }])
}

/**
 * Make sure the host goal can continue after a rollback reopened a task.
 *
 * A blocked, paused, disarmed or completed goal does not drive rounds, so the
 * reopened task would never run. The run's own ledger has just been reset to
 * `active`; this brings the host side back in line with it.
 *
 * The ledger gate comes FIRST, exactly like `armSupervisorGoal`: a sibling-only
 * rollback deliberately keeps a milestone block (`status:'blocked'` +
 * `goalBlocked`), and resuming then drove turns that `auditTurn` immediately
 * refuses to supervise — the model wrote files with no audit, probes or
 * evaluator behind it.
 */
export async function resumeSupervisorGoal(deps: ArmGoalDeps): Promise<boolean> {
  const goals = goalsOf(deps.ctx)
  const store = (await storeForRun(deps.ctx, deps.cwd, deps.runId)).store
  const state = await store.readState()
  if (state === null || state.status !== 'active' || state.goalBlocked !== undefined) return false
  let current: GoalViewFace | undefined
  try {
    current = goals?.get?.(deps.agent)
  } catch {
    current = undefined
  }
  // No goal, or a completed one: only `create` can put the run back in motion.
  if (current === undefined || current.phase === 'complete') return await armSupervisorGoal(deps)
  if (current.phase === 'active' && current.activation === 'armed') return true
  if (goals?.resume === undefined) return false
  try {
    // An exhausted round budget is the one case `resume` cannot fix: raise the
    // cap through `edit` and resume on the revision it returns.
    if (goalExhausted(current)) return await extendAndResume(goals, deps.agent, current)
    await goals.resume(deps.agent, { id: current.id, revision: current.revision })
    return true
  } catch {
    return false
  }
}

export interface SupervisorWatcherContext {
  on?(name: string, handler: (payload: { readonly agent: unknown }) => void | Promise<void>): unknown
  get?(name: string): unknown
  /** Advisory diagnostics sink; a broken logger must never fail a cold start. */
  readonly logger?: { warn?(message: string): unknown }
}

/**
 * True when `path` is not a directory on disk right now.
 *
 * Every failure counts as missing: a checkout the restore cannot SEE is not a
 * checkout to mount into. The caller turns that into "skip", never into "run in
 * the source project instead".
 */
async function directoryMissing(path: string): Promise<boolean> {
  try {
    return !(await stat(path)).isDirectory()
  } catch {
    return true
  }
}

/** One advisory warning that can never throw into the session-created dispatch. */
function warnOf(ctx: SupervisorWatcherContext, message: string): void {
  try {
    ctx.logger?.warn?.(message)
  } catch {
    /* the warning is advisory: its own failure must not break the caller */
  }
}

/** Session-id families this plugin mints; only they can own an L1 rule card. */
const PLUGIN_SESSION_PREFIXES = ['session-anchor-', 'session-redline-'] as const

/**
 * True when a session id was minted by this plugin.
 *
 * `anchor.start` always creates `session-anchor-<hash>`, and the carrier path
 * `session-redline-<hash>`. An id outside both families can never own an anchor
 * card (the store is keyed by the exact session id), so an ordinary session pays
 * for no L1 lookup at all — not even a failed read under the harness home.
 */
export function isPluginMintedSessionId(sessionId: string): boolean {
  return PLUGIN_SESSION_PREFIXES.some(prefix => sessionId.startsWith(prefix))
}

/** The durable L1 card, or `null` when missing/unreadable. Never throws. */
async function readL1AnchorCard(ctx: SupervisorWatcherContext, sessionId: string): Promise<AnchorRecord | null> {
  let store: RedlineAnchorStore
  try {
    store = createRedlineAnchorStore({
      get: (name: string) => (ctx as { get?(key: string): unknown }).get?.(name),
    })
  } catch {
    // No harness home in this composition: there is nothing durable to read.
    return null
  }
  try {
    return await store.read(sessionId)
  } catch (error) {
    // A damaged card is not an empty card: skip THIS session and never rewrite
    // it. The failure stays visible instead of reading as "no rules".
    try {
      (ctx as { logger?: { warn?(message: string): unknown } }).logger?.warn?.(
        `dsh-context-redline: L1 rule card for ${sessionId} is unusable (${error instanceof AnchorStoreError ? error.code : 'unknown'}): ${error instanceof Error ? error.message : String(error)}`,
      )
    } catch { /* the warning is advisory */ }
    return null
  }
}

/**
 * Cold start: when a guarded session is reopened (fresh process, or cleared and
 * resumed), re-attach exactly what it was created with.
 *
 * Order matters: an L2 run ledger wins over an L1 card for the same session id,
 * because a supervised session must never come back as a rule-only conversation
 * (its goal and task ledger would silently detach). Only when no run owns the
 * session is the L1 card consulted. A subagent that owns neither still inherits
 * its L2 ancestor's boundary guard (U14).
 *
 * The listener must never fail session creation, so every failure is swallowed
 * after it is recorded where a human can see it.
 */
export function watchSessionGuards(ctx: SupervisorWatcherContext): void {
  if (typeof ctx.on !== 'function') return
  ctx.on('agent/created', async ({ agent }) => {
    const face = agent as {
      readonly id?: unknown
      readonly session?: { readonly header?: { readonly cwd?: string } }
      readonly ctx?: unknown
    }
    if (typeof face.id !== 'string' || face.ctx === undefined) return
    const headerCwd = face.session?.header?.cwd
    if (headerCwd === undefined) return
    // A worktree run keeps its header on the source project and records the
    // checkout as a working-directory change; the ledger lives in the checkout.
    const cwd = effectiveCwdOf(ctx, face.session, headerCwd)
    try {
      // The checkout may be GONE: deleted by hand, archived, or collected by the
      // host's worktree pool. Falling back to `headerCwd` here would mount the run
      // (or its inherited boundary) in the source project — silently executing in
      // a checkout this session never agreed to work in, which the contract
      // forbids. Skip the whole restore instead: the status card still renders
      // from the ledger and marks `worktreeMissing`.
      if (cwd !== headerCwd && await directoryMissing(cwd)) {
        warnOf(ctx, `dsh-context-redline: guard restore skipped for ${face.id}: worktree ${cwd} is missing`)
        return
      }
      const found = await findRunForSession(cwd, face.id, dshHomeOf(ctx))
      if (found === null) {
        // L2 owns this session first; only then may an L1 card mount. A card left
        // behind for a session that became supervised is never mounted beside the
        // run (two controllers would observe, nudge and steer the same turn).
        if (isPluginMintedSessionId(face.id)) {
          const anchor = await readL1AnchorCard(ctx, face.id)
          if (anchor !== null) {
            // The card records the CHECKOUT it was created in. If that directory
            // is gone, mounting the card re-declares rules for a checkout that no
            // longer exists, and scanning `headerCwd` would attach them to the
            // source project — the exact fallback the L2 branch above refuses.
            if (anchor.cwd !== headerCwd && await directoryMissing(anchor.cwd)) {
              warnOf(ctx, `dsh-context-redline: guard restore skipped for ${face.id}: L1 card worktree ${anchor.cwd} is missing`)
              return
            }
            const known = ATTACHED_L1.get(face.id)
            if (known !== undefined && known.agent === face) return
            attachL1Anchor({
              ctx: ctx as never,
              agentCtx: face.ctx as never,
              agent: face as never,
              anchor,
              cwd,
            })
            return
          }
        }
        // U14: 不是主督导会话时，沿 parentSession 继承所属 L2 主会话的边界护栏
        // （resolve 返回 null 时零开销、零注册，普通会话完全不受影响）。
        // 工作树缺失的返回发生在这一句之前，所以子会话不会被错误地装上
        // 「源仓库里那个 run」的边界护栏。
        const ancestor = await resolveSupervisedAncestor(ctx, face as never, cwd)
        if (ancestor !== null) await installSubagentGuard(ctx, face.ctx as never, face as never, ancestor)
        return
      }
      const slot = ATTACHED.get(attachKey(face.id, cwd, found.runId))
      if (slot !== undefined && slot.agent === face) return
      const attached = await attachSupervisor({
        ctx: ctx as never,
        agentCtx: face.ctx as never,
        agent: face as never,
        runId: found.runId,
        cwd,
      })
      await attached.refresh()
      // A cold start must rebuild the rendered page from the ledger: the run may
      // have been changed by another process or interrupted mid-write.
      await attached.store.refreshRendered()
      restoreFrozenCard(face.ctx as SupervisorDeps['agentCtx'], attached.state)
      // `GoalService` also listens on `agent/created` and DISARMS the goal it
      // sees there. Listeners run in registration order, so arming inside this
      // one loses whenever the goal service registered later. Defer past the
      // serial dispatch and re-check that this is still the live agent.
      setImmediate(() => {
        const registry = (ctx as {
          get?(name: string): { get?(id: string): unknown } | undefined
        }).get?.('agents')
        if (registry?.get?.(face.id as string) !== face) return
        // `setImmediate` callbacks cannot reject to anyone: swallow so a goal
        // service failure never becomes an unhandled rejection.
        void armSupervisorGoal({ ctx: ctx as never, agent: face as never, cwd, runId: found.runId })
          .catch(() => undefined)
      })
    } catch (error) {
      // A run or card that cannot be restored must not break the session itself;
      // the reason still belongs somewhere a human can find it.
      warnOf(ctx, `dsh-context-redline: guard restore failed for ${face.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  })
  // A disposed session frees its slot; the next open re-attaches from run.json.
  ctx.on('agent/disposed', ({ agent }) => {
    const id = (agent as { readonly id?: unknown }).id
    if (typeof id === 'string') forgetSessionAttachments(id)
  })
}

/**
 * Historical name, kept so existing callers do not have to change.
 *
 * The behaviour is `watchSessionGuards`: one watcher now recovers both tiers.
 */
export const watchGoalSupervisors = watchSessionGuards
