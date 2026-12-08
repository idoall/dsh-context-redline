/**
 * One turn-stopping audit: run the declared probes and decide task acceptance.
 *
 * Task-level acceptance is DETERMINISTIC (v2): the plugin checks four things and
 * nothing else —
 *   ① every changed path stays inside the task's declared `scope`;
 *   ② every acceptance item that names an evidence file has one, non-empty;
 *   ③ every configured probe was run by the plugin and exited 0;
 *   ④ the frozen goal card hash is unchanged.
 * There is no per-task model call: a strong model judges at MILESTONE / final
 * acceptance only, where it can read the diff, the evidence files and the
 * screenshots itself.
 *
 * The loop is deliberately sequential unless the run declared parallelism; the
 * parallel path is only safe because every task's write scope is pairwise
 * disjoint (see `selectBatch`) and each commit names its own paths.
 *
 * Two invariants matter more than any single branch here:
 *   - the ledger is written BEFORE the commit and rolled back to IN_PROGRESS
 *     when the commit or the checkpoint tag fails, so a `DONE` row always has a
 *     matching commit and tag behind it;
 *   - the stall fuse only fires on a REAL loop: three consecutive audits in
 *     which both the `git diff` hash and the probe results are byte-identical.
 *     Any single round with a real change resets it.
 */

import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Attempt, EvidenceRef, GuardEvent, GuardState, GuardTask, ProbeDef, ProbeResult, RollbackResidueEntry } from './schema'
import { orderedByCompletion } from './schema'
import { checkpointRefOf, guardHashOf } from './create'
import {
  changedPaths, changedPathsSince, commitPaths, committedPathsSince, hasGit, hasRef, headBlob, headCommit,
  ignoredScopeSnapshot, matchesTaskBaseline, pathInScope, resetPaths, revertCommit,
  scopesOverlap, tagCheckpoint,
} from './git'
import { isNetworkUse, PROBE_CONCURRENCY, runCommand as runProbeCommand, runProbe, runWithConcurrency, type ProbeOutcome } from './probes'
import {
  applyAutoTestScope, decideAutoTestScope, processScopeRequests, takeUnreportedInvalid, writeAutoTestScopeAudit,
} from './scope'
import { commentRunIssue, createRunIssue, type MirrorConfig } from './mirror'
import { reviewMilestone } from './milestone'
import type { GuardStore } from './store'
import { goalBudgetLow, goalRounds, nextGoalRounds } from './budget'

/** A task that cannot make progress after this many attempts needs a human. */
export const ATTEMPT_LIMIT = 50
/**
 * The real-stall fuse: consecutive audits in which the `git diff` hash AND the
 * probe results are BOTH byte-identical.
 *
 * This replaces the old attempt/progress/idle kills, which fired on slow work.
 * It can only fire on a genuine loop: any single round that changes a byte or
 * flips a probe result resets the streak to zero.
 */
export const STALL_LIMIT = 3
const MIRROR_RETRY_MS = 60_000

export interface LoopAgent {
  readonly id: string
  model?: { current?(): { provider?: string; model?: string } | undefined }
  options?: { provider?: string; model?: string }
}

interface GoalRef {
  readonly id: string
  readonly revision: number
}

interface GoalBlockReason {
  readonly code: string
  readonly message: string
}

interface GoalViewFace extends GoalRef {
  readonly phase?: string
  readonly activation?: string
  readonly roundsStarted?: number
  readonly maxGoalRounds?: number
}

interface GoalsFace {
  get?(agent: LoopAgent): GoalViewFace | undefined
  edit?(agent: LoopAgent, ref: GoalRef, request: { readonly maxGoalRounds?: number }): GoalViewFace | undefined
  complete?(agent: LoopAgent, ref: GoalRef): unknown
  block?(agent: LoopAgent, ref: GoalRef, reason: GoalBlockReason): unknown
}

export interface LoopDeps {
  readonly ctx: { get(name: string): unknown }
  readonly agent: LoopAgent
  readonly cwd: string
  readonly runId: string
  readonly store: GuardStore
  readonly mirror?: MirrorConfig
  /**
   * Workspace-relative ledger directory, or `''` when the ledger lives outside
   * the checkout (plugin-data). Every git reader excludes it so the ledger's own
   * churn never reads as the task's work.
   */
  readonly guardDir?: string
  /** Path label the model may be shown for record files (never hard-code docs/guard). */
  readonly runLabel?: string
  /**
   * When true (live attached sessions), mirror CLI calls run on a per-run
   * background serial queue instead of blocking `auditTurn`.
   */
  readonly mirrorAsync?: boolean
}

/** Per-audit memoization of expensive git/filesystem snapshots within one `auditTask`. */
interface AuditCache {
  hasGit?: Promise<boolean>
  taskPaths?: Promise<string[]>
  ignoredScope?: ReturnType<typeof ignoredScopeSnapshot>
  notesText?: string
}

function cachedHasGit(cwd: string, cache?: AuditCache): Promise<boolean> {
  if (cache === undefined) return hasGit(cwd)
  cache.hasGit ??= hasGit(cwd)
  return cache.hasGit
}

function cachedIgnoredScope(
  cwd: string,
  scope: readonly string[],
  guardDir: string,
  cache?: AuditCache,
): ReturnType<typeof ignoredScopeSnapshot> {
  if (cache === undefined) return ignoredScopeSnapshot(cwd, scope, guardDir)
  if (cache.ignoredScope === undefined) {
    cache.ignoredScope = ignoredScopeSnapshot(cwd, scope, guardDir)
  }
  return cache.ignoredScope
}

/** The ledger directory to exclude from every change view, defaulting to the old layout. */
function guardDirOf(deps: LoopDeps): string {
  return deps.guardDir ?? `docs/guard/${deps.runId}`
}

/** The path label shown to the model, defaulting to the old layout. */
function runLabelOf(deps: LoopDeps): string {
  return deps.runLabel ?? `docs/guard/${deps.runId}`
}

function digest(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * Tasks this turn is actually working on: every live id, not just the first.
 *
 * A parallel batch has more than one, and the tool guard must accept each of
 * their scopes — checking only `activeTaskIds[0]` rejected every sibling's
 * writes.
 */
export function runningTasks(state: GuardState): GuardTask[] {
  const live = state.activeTaskIds
    .map(id => state.tasks.find(task => task.id === id))
    .filter((task): task is GuardTask => task !== undefined)
  if (live.length > 0) return live
  const inFlight = state.tasks.filter(task => task.status === 'IN_PROGRESS')
  if (inFlight.length > 0) return inFlight
  // Nothing is running: only a task whose dependencies are all DONE can start,
  // so a blocked batch does not hand its scope to an unreachable task.
  const done = new Set(state.tasks.filter(task => task.status === 'DONE').map(task => task.id))
  const startable = state.tasks.find(task =>
    task.status === 'TODO' && task.dependsOn.every(dep => done.has(dep)))
  return startable === undefined ? [] : [startable]
}

export function currentTask(state: GuardState): GuardTask | undefined {
  return runningTasks(state).at(0)
}

function goalsOf(ctx: LoopDeps['ctx']): GoalsFace | undefined {
  return ctx.get('goals') as GoalsFace | undefined
}

/** Content hash of one workspace file; `'deleted'` when it cannot be read. */
async function hashOf(cwd: string, path: string): Promise<string> {
  try {
    return digest(await readFile(join(cwd, path)))
  } catch {
    return 'deleted'
  }
}

/** True when `path` still matches the hash captured when the run started. */
async function unchangedSinceBaseline(cwd: string, state: GuardState, task: GuardTask, path: string): Promise<boolean> {
  return await matchesTaskBaseline(cwd, state.baselineDirty, task.baselineDirty, path)
}

/** Drop paths that are still byte-identical to the run-start baseline (batched). */
async function excludeBaseline(
  cwd: string,
  state: GuardState,
  task: GuardTask,
  paths: readonly string[],
): Promise<string[]> {
  const kept: string[] = []
  const chunk = 32
  for (let start = 0; start < paths.length; start += chunk) {
    const slice = paths.slice(start, start + chunk)
    const flags = await Promise.all(slice.map(path => unchangedSinceBaseline(cwd, state, task, path)))
    slice.forEach((path, index) => { if (!flags[index]) kept.push(path) })
  }
  return kept
}

/**
 * Paths this task is responsible for: everything changed since its own base
 * commit (a subagent may have committed its work), minus files that were already
 * dirty when the run started. A sibling's own `guard(<run>): <task> DONE`
 * commit inside that range belongs to the sibling, not to this task.
 *
 * A path another (still open) task's rollback moved is also excluded: reopening
 * a `DONE` task deliberately leaves its committed files as uncommitted work in
 * the shared tree, and HEAD still contains them. That residue belongs to the
 * reopened task, not to whoever retries first — unless the file no longer has
 * the recorded content, which means somebody actually wrote it.
 */
async function taskPaths(
  deps: LoopDeps,
  state: GuardState,
  guardDir: string,
  task: GuardTask,
  cache?: AuditCache,
): Promise<string[]> {
  if (cache?.taskPaths !== undefined) return await cache.taskPaths
  const compute = async (): Promise<string[]> => {
    const raw = task.baseCommit === undefined
      ? await changedPaths(deps.cwd, guardDir)
      : await changedPathsSince(deps.cwd, task.baseCommit, guardDir, { runId: deps.runId, taskId: task.id })
    const nonBaseline = await excludeBaseline(deps.cwd, state, task, raw)
    const kept: string[] = []
    for (const path of nonBaseline) {
      if (await explainedByRollbackResidue(deps.cwd, state, task, path)) continue
      kept.push(path)
    }
    return kept
  }
  const promise = compute()
  if (cache !== undefined) cache.taskPaths = promise
  return await promise
}

/**
 * True when another open task's rollback, not this task, owns `path` now.
 *
 * Both halves of the residue record must still match: the HEAD blob (a later DONE
 * commit took ownership of the path, so the record is stale) and the worktree
 * content (somebody actually wrote it). Checking only the worktree hash let a
 * task that re-created the same deleted content excuse a genuine out-of-scope
 * deletion.
 */
async function explainedByRollbackResidue(
  cwd: string,
  state: GuardState,
  task: GuardTask,
  path: string,
): Promise<boolean> {
  // A path inside this task's own scope is always this task's business.
  if (pathInScope(path, task.scope)) return false
  const owners = state.tasks.filter(other =>
    other.id !== task.id
    && other.status !== 'DONE'
    && other.rollbackResidue !== undefined
    && Object.hasOwn(other.rollbackResidue, path))
  if (owners.length === 0) return false
  const current = await hashOf(cwd, path)
  const atHead = await headBlob(cwd, path)
  return owners.some((other) => {
    const entry = other.rollbackResidue?.[path]
    return entry !== undefined && entry.headBlob === atHead && entry.worktreeHash === current
  })
}

/**
 * Drop the rollback residue a DONE task has taken over.
 *
 * Two independent proofs of staleness; either one is enough:
 *
 *   - `committed` names the paths this completion settled (its own commit, or a
 *     path a subagent had already committed), so every other task's record for
 *     them is stale. `changed` is the whole changed set, not just the dirty one:
 *     a self-committed path is clean, and the old `staged`-only cleanup kept its
 *     record forever while a later out-of-scope deletion still matched it.
 *
 *   - a path whose recorded worktree content or HEAD blob no longer matches is
 *     stale even when nothing is dirty at all. A retry can legitimately ship the
 *     path BACK to the very blob HEAD holds: git then reports no change
 *     (`baseCommit === HEAD`, clean worktree), `committed` is empty, and the old
 *     `changed.length > 0` guard skipped the cleanup entirely. That stale record
 *     excused a later out-of-scope deletion of the same path forever.
 *
 * The staleness check is deliberately NOT limited to the finishing task's scope:
 * a residue restored to HEAD (by `git checkout HEAD -- path` or a warn-only
 * rollback) is objectively invalid for every task, and a task that does not own
 * the path would otherwise keep the dead record alive until an out-of-scope
 * deletion matched it again. Content, never intent: an entry whose hash and blob
 * still match is left alone, so a path the reopened task still owns keeps its
 * exemption no matter who finishes first.
 */
async function settleResidue(
  deps: LoopDeps,
  state: GuardState,
  taskId: string,
  committed: readonly string[],
): Promise<GuardState> {
  const settled = new Set(committed)
  let changed = false
  const tasks: GuardTask[] = []
  for (const task of state.tasks) {
    if (task.id === taskId || task.rollbackResidue === undefined) {
      tasks.push(task)
      continue
    }
    const kept: [string, RollbackResidueEntry][] = []
    for (const [path, entry] of Object.entries(task.rollbackResidue)) {
      // Committed by this task: HEAD now carries the ownership, nothing to check.
      if (settled.has(path)) continue
      // Otherwise the record only dies when the tree proves it stale — for ANY
      // task, not just the one whose scope mentions the path.
      const current = await hashOf(deps.cwd, path)
      const atHead = await headBlob(deps.cwd, path)
      if (current !== entry.worktreeHash || atHead !== entry.headBlob) continue
      kept.push([path, entry])
    }
    if (kept.length === Object.keys(task.rollbackResidue).length) {
      tasks.push(task)
      continue
    }
    changed = true
    tasks.push({ ...task, rollbackResidue: kept.length === 0 ? undefined : Object.fromEntries(kept) })
  }
  return changed ? { ...state, tasks, updatedAt: Date.now() } : state
}

/**
 * Persist one probe's output under the task's evidence directory.
 *
 * Only failing or heavy probes carry output, and the list is capped, so a long
 * run cannot fill the ledger with logs. The evaluator may read the summary; a
 * human can open the file.
 */
async function recordProbeEvidence(
  deps: LoopDeps,
  taskId: string,
  probeId: string,
  outcome: ProbeOutcome,
  at: number,
): Promise<EvidenceRef | undefined> {
  // Silent commands (e.g. `tsc --noEmit` exiting 0) produce empty stdout/stderr;
  // still write a minimal deterministic log so every heavy/failed probe has a
  // traceable evidence file and never looks "missing" to reviewers.
  const body = outcome.output !== undefined && outcome.output !== ''
    ? outcome.output
    : `${outcome.detail}\n(no stdout/stderr)\n`
  const name = `${probeId}-${at}.log`
  try {
    await writeFile(deps.store.evidencePath(taskId, name), body, 'utf8')
  } catch {
    return undefined
  }
  return {
    id: `probe-${probeId}-${at}`,
    kind: 'probe',
    path: `tasks/${taskId}/evidence/${name}`,
    probeId,
    ...(outcome.sha256 === undefined ? {} : { sha256: outcome.sha256 }),
    ...(outcome.exitCode === undefined ? {} : { exitCode: outcome.exitCode }),
    summary: outcome.detail.slice(0, 200),
    at,
  }
}

/** Fingerprint of the current task's changed files, used to decide whether to re-probe. */
async function scopeFingerprint(
  deps: LoopDeps,
  state: GuardState,
  guardDir: string,
  task: GuardTask,
  cache?: AuditCache,
): Promise<string> {
  const [rawChanged, ignored] = await Promise.all([
    taskPaths(deps, state, guardDir, task, cache),
    cachedIgnoredScope(deps.cwd, task.scope, guardDir, cache),
  ])
  const changed = rawChanged.filter(path => pathInScope(path, task.scope)).sort()
  const hashed = await runWithConcurrency(changed, 16, async path => `${path}:${await hashOf(deps.cwd, path)}`)
  const parts: string[] = [...hashed]
  for (const file of ignored) parts.push(`ignored:${file.path}:${file.fingerprint}`)
  return digest(parts.join('\n'))
}

function probeVector(task: GuardTask, results: Readonly<Record<string, ProbeResult>>): Record<string, ProbeResult> {
  const vector: Record<string, ProbeResult> = {}
  for (const id of task.probes) vector[id] = results[id] ?? 'unknown'
  // The project-level smoke command is a required check too: without it here, a
  // stalled run whose ONLY change was the smoke verdict kept the same probe hash
  // and was declared "not moving" even though the tree had just started building.
  if (Object.hasOwn(results, 'smoke')) vector.smoke = results.smoke
  return vector
}

function updateTask(state: GuardState, id: string, patch: Partial<GuardTask>): GuardTask[] {
  return state.tasks.map(task => task.id === id ? { ...task, ...patch } : task)
}

/**
 * Fields an operator can switch while one audit is running.
 *
 * An audit reads `tasks.json`, then spends seconds on probes and one evaluator
 * call. Writing its whole snapshot back erased a `guard.switch` that landed in
 * between — the ledger showed the old evaluator/activeExecutor while the event
 * log said it had been switched. These fields always come from the CURRENT
 * ledger; everything else is what this audit computed.
 */
export function mergeRuntimeConfig(
  next: GuardState,
  current: GuardState,
  options?: { readonly base?: GuardState; readonly auditedTaskId?: string },
): GuardState {
  const base = options?.base
  const auditedTaskId = options?.auditedTaskId
  let tasks = next.tasks
  let status = next.status
  let activeTaskIds = next.activeTaskIds
  let doneOrder = next.doneOrder
  let goalBlocked = next.goalBlocked
  let goalBlockKind = next.goalBlockKind
  if (base !== undefined && auditedTaskId !== undefined && current.updatedAt !== base.updatedAt) {
    const baseById = new Map(base.tasks.map(task => [task.id, task]))
    const currentById = new Map(current.tasks.map(task => [task.id, task]))
    tasks = next.tasks.map((nextTask) => {
      const baseTask = baseById.get(nextTask.id)
      const currentTask = currentById.get(nextTask.id)
      if (currentTask === undefined || baseTask === undefined) return nextTask
      if (nextTask.id !== auditedTaskId) {
        // Preserve any concurrent human mutation (rollback, unblock, scope approval) on sibling tasks.
        const humanChanged = currentTask.status !== baseTask.status
          || currentTask.reopenedAt !== baseTask.reopenedAt
          || currentTask.scopeApprovedCount !== baseTask.scopeApprovedCount
          || currentTask.scope.length !== baseTask.scope.length
          || currentTask.checkpointRef !== baseTask.checkpointRef
        return humanChanged ? currentTask : nextTask
      }
      // If a human rolled back the audited task while this audit was in flight, do not clobber the rollback.
      if (currentTask.reopenedAt !== baseTask.reopenedAt) return currentTask
      // Preserve any concurrent human scope widening on the audited task.
      if (currentTask.scopeApprovedCount > nextTask.scopeApprovedCount) {
        return {
          ...nextTask,
          scope: [...new Set([...nextTask.scope, ...currentTask.scope])],
          scopeApprovedCount: currentTask.scopeApprovedCount,
        }
      }
      return nextTask
    })
    const currentAudited = currentById.get(auditedTaskId)
    const baseAudited = baseById.get(auditedTaskId)
    if (currentAudited !== undefined && baseAudited !== undefined && currentAudited.reopenedAt !== baseAudited.reopenedAt) {
      status = current.status
      activeTaskIds = current.activeTaskIds
      doneOrder = current.doneOrder
      goalBlocked = current.goalBlocked
      goalBlockKind = current.goalBlockKind
    }
  }
  return {
    ...next,
    tasks,
    status,
    activeTaskIds,
    ...(doneOrder === undefined ? {} : { doneOrder }),
    ...(goalBlocked === undefined ? { goalBlocked: undefined } : { goalBlocked }),
    ...(goalBlockKind === undefined ? { goalBlockKind: undefined } : { goalBlockKind }),
    evaluator: current.evaluator,
    evaluatorFallback: current.evaluatorFallback,
    executor: current.executor,
    executorFallback: current.executorFallback,
    activeExecutor: current.activeExecutor,
    visual: current.visual,
  }
}

async function persist(
  deps: LoopDeps,
  next: GuardState,
  events: readonly GuardEvent[] = [],
  mergeOptions?: { readonly base?: GuardState; readonly auditedTaskId?: string },
): Promise<GuardState | null> {
  return await deps.store.mutate(current => ({
    state: mergeRuntimeConfig(next, current, mergeOptions),
    ...(events.length === 0 ? {} : { events }),
  }))
}

function blockedTask(reason: string, next: string): GuardTask['blocked'] {
  return { reason, next, remainingCandidates: [], at: Date.now() }
}

/** Next attempt index; the window on `attempts` must never hide the 50-attempt ceiling. */
function nextAttemptIndex(task: GuardTask): number {
  return (task.attempts.at(-1)?.index ?? 0) + 1
}

/** Per-run serial background queues for async mirror syncing. */
const MIRROR_QUEUES = new Map<string, Promise<void>>()

/** One-way mirror: create the issue once, then append a status comment. Best effort. */
async function syncMirrorNow(deps: LoopDeps, state: GuardState, note: string): Promise<void> {
  const config = deps.mirror
  if (config?.mode !== 'auto') return
  const meta = await deps.store.readMeta()
  if (meta === null) return
  // Only the retry-window check uses the pre-call instant. Every timestamp this
  // function PERSISTS is taken after the CLI call it describes: a comment that
  // takes 60s used to write `updatedAt`/`nextRetryAt` from before the call, so
  // `updatedAt` moved backwards past a concurrent write and the retry window was
  // already partly spent when it was stored.
  if (meta.mirror.nextRetryAt !== undefined && Date.now() < meta.mirror.nextRetryAt) return
  const runDir = runLabelOf(deps)
  let issueNumber = meta.mirror.issueNumber
  let issueUrl = meta.mirror.issueUrl
  if (issueNumber === undefined) {
    const created = await createRunIssue(config, deps.cwd, state, runDir)
    if (created.issueNumber === undefined) {
      const doneAt = Date.now()
      const reason = created.error ?? 'issue create failed'
      // Everything below merges into the LATEST meta under the store lock: the
      // `gh` call above can take seconds, and the first turn's first-message
      // marker (or a concurrent arm's provider/host) must survive it.
      await deps.store.updateMeta(current => ({
        ...current,
        mirror: { ...current.mirror, lastError: reason, nextRetryAt: doneAt + MIRROR_RETRY_MS },
        updatedAt: doneAt,
      }))
      await deps.store.appendEvents([{ type: 'mirror.failed', at: doneAt, reason }])
      return
    }
    issueNumber = created.issueNumber
    issueUrl = created.issueUrl
    const createdAt = Date.now()
    await deps.store.updateMeta(current => ({
      ...current,
      mirror: {
        ...current.mirror,
        ...(config.provider === undefined ? {} : { provider: config.provider }),
        ...(config.host === undefined ? {} : { host: config.host }),
        issueNumber,
        ...(issueUrl === undefined ? {} : { issueUrl }),
      },
      updatedAt: createdAt,
    }))
  }
  const error = await commentRunIssue(config, deps.cwd, issueNumber, note)
  const commentedAt = Date.now()
  if (error !== null) {
    await deps.store.updateMeta(current => ({
      ...current,
      mirror: {
        ...current.mirror,
        issueNumber,
        // The create call may have JUST produced the URL; dropping it here would
        // lose the link the card shows when the very first comment fails.
        ...(issueUrl === undefined ? {} : { issueUrl }),
        lastError: error,
        nextRetryAt: commentedAt + MIRROR_RETRY_MS,
      },
      updatedAt: commentedAt,
    }))
    await deps.store.appendEvents([{ type: 'mirror.failed', at: commentedAt, reason: error }])
    return
  }
  // A successful sync clears the error the card was showing; otherwise the old
  // failure stays visible forever.
  await deps.store.updateMeta(current => ({
    ...current,
    mirror: {
      ...current.mirror,
      issueNumber,
      ...(issueUrl === undefined ? {} : { issueUrl }),
      lastError: undefined,
      nextRetryAt: undefined,
    },
    updatedAt: commentedAt,
  }))
  await deps.store.appendEvents([{ type: 'mirror.synced', at: commentedAt }])
}

/** Dispatch mirror sync either inline (tests/direct callers) or on a per-run background queue (live sessions). */
async function syncMirror(deps: LoopDeps, state: GuardState, note: string): Promise<void> {
  if (deps.mirror?.mode !== 'auto') return
  if (deps.mirrorAsync !== true) {
    await syncMirrorNow(deps, state, note)
    return
  }
  const key = deps.store.root
  const previous = MIRROR_QUEUES.get(key) ?? Promise.resolve()
  const next = previous
    .catch(() => undefined)
    .then(() => syncMirrorNow(deps, state, note))
    .catch(() => undefined)
    .finally(() => {
      if (MIRROR_QUEUES.get(key) === next) MIRROR_QUEUES.delete(key)
    })
  MIRROR_QUEUES.set(key, next)
}

/** Mark `run.json` completed once every task is DONE and final milestone review passed. */
async function markRunCompleted(deps: LoopDeps): Promise<void> {
  await deps.store.updateMeta(current => ({
    ...current,
    phase: 'completed',
    updatedAt: Date.now(),
  })).catch(() => undefined)
}

/**
 * Has the PERIODIC milestone review for `round` already run, and is that record
 * still CURRENT?
 *
 * The answer comes from `state.jsonl` in append order — never from the report
 * file on disk. The report is written BEFORE the verdict event and before the
 * blocked ledger, so a crash in between left `review/round-<n>.md` behind for
 * three different realities: the review failed, the reviewed work was rolled
 * back, or the run simply died. "The file exists" cannot tell them apart, and a
 * `blocking: true` event must never answer `true` (that marked a failed run
 * `completed`), so the file is not evidence at all. It is also the one record a
 * human rollback cannot retract.
 *
 * Two append-only facts invalidate every earlier verdict, which is why the scan
 * keeps a running flag instead of returning on the first match:
 *   - `task.done`: a new completion changes the batch that was reviewed;
 *   - `task.reopened`: the reviewed work was rolled back and its repair has not
 *     been reviewed yet.
 *
 * A review event counts only when it is not the FINAL acceptance: `round-final-1`
 * and periodic `round-1` carry the same `round` number (the completed count), so
 * without this exclusion a closing gate could silence a periodic review.
 *
 * A `blocking: true` verdict answers `false` — the run stopped on it and the
 * repair still has to be reviewed. A missing or unreadable ledger answers
 * `false`: an absent record is never a pass. `true` only ever skips a duplicate
 * review, which is the safe direction: a review repeated is noise, a review
 * skipped is an unreviewed completion.
 */
async function milestoneReviewRecorded(deps: LoopDeps, round: number): Promise<boolean> {
  let text: string
  try {
    text = await readFile(deps.store.eventsPath, 'utf8')
  } catch {
    return false
  }
  let passed = false
  for (const line of text.split('\n')) {
    if (line === '') continue
    let event: unknown
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event === null || typeof event !== 'object') continue
    const row = event as {
      readonly type?: unknown
      readonly round?: unknown
      readonly path?: unknown
      readonly blocking?: unknown
      readonly final?: unknown
    }
    if (row.type === 'task.done' || row.type === 'task.reopened') {
      passed = false
      continue
    }
    if (row.type !== 'review.milestone') continue
    // The closing acceptance is not the periodic review of its round number.
    if (row.final === true) continue
    if (typeof row.path === 'string' && row.path.includes('round-final-')) continue
    if (row.round !== round) continue
    passed = row.blocking !== true
  }
  return passed
}

/**
 * Close the run: the acceptance gate first, `status: 'completed'` second.
 *
 * Every path that ends a supervised run funnels through here so the ledger can
 * never say "completed" while a review is still running, and never says it at
 * all when that review failed. The completion write happens ONLY after the gate
 * lets the run through; a `null` means the ledger vanished and nothing is done.
 *
 * `periodicReviewed` tells this gate that the caller has ALREADY run the
 * periodic review for this exact completed count (`finishTask` does, right
 * before calling here). The resume paths (`settle`, `auditTask`) did not, so a
 * run interrupted between "last task DONE" and "milestone reviewed" must run
 * that review now or it would be completed without ever being reviewed.
 */
async function finalizeCompletion(
  deps: LoopDeps,
  current: GuardState,
  options: { readonly periodicReviewed?: boolean } = {},
): Promise<GuardState | null> {
  const every = Math.max(1, current.milestoneEvery)
  const completedNow = current.tasks.filter(item => item.status === 'DONE').length
  if (completedNow > 0 && completedNow % every !== 0) {
    // A run ending on a PARTIAL batch has never had its last batch reviewed.
    const closing = await maybeMilestoneReview(deps, current, { final: true })
    if (closing === null) return null
    if (closing.status === 'blocked') return closing
  } else if (completedNow > 0 && options.periodicReviewed !== true) {
    // The run ends exactly ON a milestone. `finishTask` already ran that review;
    // every other caller (a resumed run whose ledger is suddenly all DONE) has
    // not, and its report (if any) is the only proof it ever ran.
    const round = completedNow / every
    if (!(await milestoneReviewRecorded(deps, round))) {
      const reviewed = await maybeMilestoneReview(deps, current)
      if (reviewed === null) return null
      if (reviewed.status === 'blocked') return reviewed
    }
  }
  // The review can take minutes. A human rollback (or an external completion)
  // that lands meanwhile must win: the check and the write are therefore ONE
  // locked read-modify-write. A separate read followed by a persist left a
  // window in which a rollback reverted a task while this path still wrote
  // `completed` over it.
  const saved = await deps.store.mutate((latest) => {
    if (latest.status !== 'active') return latest
    if (latest.tasks.length === 0) return latest
    if (!latest.tasks.every(task => task.status === 'DONE')) return latest
    return {
      ...latest,
      status: 'completed',
      activeTaskIds: [],
      goalBlocked: undefined,
      goalBlockKind: undefined,
      updatedAt: Date.now(),
    }
  })
  if (saved === null) return null
  // Only a ledger that this call actually completed may close the run: when the
  // concurrent rollback won the lock, `mutate` answers the untouched ledger and
  // neither side effect may run.
  if (saved.status !== 'completed') return saved
  // `run.json.phase` must not stay `running` forever once the ledger is done:
  // the card and the cold start both read the phase, and a completed run that
  // still claims to be running is a state nobody can reconcile.
  await markRunCompleted(deps)
  completeGoal(deps)
  return saved
}

/** Mark the host goal complete; a missing or failing goal service never fails the ledger. */
function completeGoal(deps: LoopDeps): void {
  const goals = goalsOf(deps.ctx)
  if (goals?.get === undefined || goals.complete === undefined) return
  try {
    const ref = goals.get(deps.agent)
    if (ref !== undefined) goals.complete(deps.agent, { id: ref.id, revision: ref.revision })
  } catch { /* the ledger is still complete */ }
}

/** Ask the host goal to stop; a valid `{ code, message }` is mandatory. */
function blockGoal(deps: LoopDeps, reason: string): void {
  const goals = goalsOf(deps.ctx)
  if (goals?.get === undefined || goals.block === undefined) return
  try {
    const ref = goals.get(deps.agent)
    if (ref === undefined) return
    goals.block(deps.agent, { id: ref.id, revision: ref.revision }, { code: 'supervisor-blocked', message: reason })
  } catch { /* an already paused or blocked goal is not an error */ }
}

/**
 * Roll the host goal's round budget forward while the run is making progress.
 *
 * Only a RUN WITH NO STALLED TASK earns an extension: a non-zero `stall.streak`
 * means the last audits saw the same diff and the same probe results, so growing
 * the budget would just pay for more spinning. A run at the stall limit is paused
 * by the audit itself.
 *
 * Best effort: a host without `edit` keeps its original cap, and the ledger is
 * the authority either way.
 */
async function extendGoalBudget(deps: LoopDeps, state: GuardState): Promise<void> {
  if (state.status !== 'active') return
  // The surviving stall signal: a task whose diff and probes stopped moving.
  if (state.tasks.some(task => (task.stall?.streak ?? 0) > 0)) return
  const goals = goalsOf(deps.ctx)
  if (goals?.get === undefined || goals.edit === undefined) return
  let view: GoalViewFace | undefined
  try {
    view = goals.get(deps.agent)
  } catch {
    return
  }
  if (view === undefined || view.phase !== 'active' || view.activation !== 'armed') return
  if (!goalBudgetLow(view)) return
  const rounds = goalRounds(view)
  const target = nextGoalRounds(rounds === null ? 0 : rounds.max)
  try {
    goals.edit(deps.agent, { id: view.id, revision: view.revision }, { maxGoalRounds: target })
  } catch {
    return
  }
  await deps.store.appendEvents([{
    type: 'goal.extended',
    at: Date.now(),
    from: rounds === null ? 0 : rounds.max,
    to: target,
    roundsStarted: rounds === null ? 0 : rounds.started,
  }]).catch(() => undefined)
}

/** Settle the run, then give a still-active goal enough rounds to keep going. */
async function finishTurn(deps: LoopDeps, state: GuardState): Promise<GuardState | null> {
  const settled = await settle(deps, state)
  if (settled !== null) await extendGoalBudget(deps, settled)
  return settled
}

/** Create an empty checkpoint commit; a failure keeps the historical shape (no tag). */
function commitEmpty(cwd: string, message: string): Promise<{ readonly created: boolean; readonly sha: string | null }> {
  return new Promise((resolve) => {
    execFile('git', ['commit', '--allow-empty', '-q', '-m', message], {
      cwd,
      timeout: 30_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true' },
    }, (error) => {
      if (error !== null) {
        resolve({ created: false, sha: null })
        return
      }
      void headCommit(cwd).then((sha) => { resolve({ created: sha !== null, sha }) }, () => { resolve({ created: false, sha: null }) })
    })
  })
}

/** Undo one just-created commit so the ledger and the history cannot disagree. */
/**
 * Commit the task's scope plus the ledger, tag it, then record the commit.
 *
 * `doneState` has already been written to disk (so `task.done` and the rendered
 * page travel with the commit). Any failure restores `rollbackState`, which is
 * the same ledger with the task still IN_PROGRESS and no checkpoint reference.
 */
async function finishTask(
  deps: LoopDeps,
  doneState: GuardState,
  rollbackState: GuardState,
  task: GuardTask,
  changed: readonly string[],
  allDone: boolean,
): Promise<GuardState | null> {
  /**
   * Closing acceptance: a run that ends on a PARTIAL milestone has never had its
   * last batch reviewed (`completed % milestoneEvery !== 0`), so the final
   * delivery is gated by one more full-panel review of exactly that batch. It
   * reuses `maybeMilestoneReview`'s blocking rule — a `fail` stops the run, an
   * `insufficient` is recorded and does not.
   *
   * The completion write lives INSIDE `finalizeCompletion`, after the gate:
   * `doneState` (already on disk at this point) deliberately stays `active`.
   *
   * `periodicReviewed: true` because BOTH branches below call
   * `maybeMilestoneReview` immediately before closing: the closing gate must not
   * pay for (or re-block on) the same milestone round twice.
   */
  const closeOut = async (current: GuardState): Promise<GuardState | null> =>
    await finalizeCompletion(deps, current, { periodicReviewed: true })
  const guardDir = guardDirOf(deps)
  // Stage only what is DIRTY right now. `changed` also names work the task (or a
  // subagent) already committed; a path that no longer exists in the worktree or
  // the index makes `git add -A -- <path>` fail with "pathspec did not match",
  // which used to bounce a task that had actually finished back to IN_PROGRESS on
  // every single turn.
  const dirtyNow = new Set(await changedPaths(deps.cwd, guardDir))
  const staged = changed.filter(path => dirtyNow.has(path))
  // A ledger inside the checkout travels with the commit; a plugin-data ledger is
  // outside it and must never be named (an empty pathspec would break `git add`).
  const ledgerDir = guardDir === '' ? undefined : guardDir
  const paths = [...new Set(ledgerDir === undefined ? staged : [...staged, ledgerDir])]
  const failCommit = async (message: string, reason: string): Promise<GuardState | null> => {
    await resetPaths(deps.cwd, paths)
    return await persist(deps, rollbackState, [
      { type: 'commit.failed', at: Date.now(), taskId: task.id, message },
      { type: 'task.reopened', at: Date.now(), taskId: task.id, reason },
    ])
  }
  if (!(await hasGit(deps.cwd))) {
    await deps.store.appendEvents([{ type: 'commit.done', at: Date.now(), taskId: task.id, sha: '', checkpointRef: '' }])
    // No repository means no commit and no tag — but the milestone review does
    // not depend on git, so skipping it here would silently drop a safety gate.
    await syncMirror(deps, doneState, `${task.id} ${task.title} DONE（无 git，未提交）${allDone ? '（全部完成）' : ''}`)
    const reviewedNoGit = await maybeMilestoneReview(deps, doneState)
    if (reviewedNoGit === null) return null
    if (reviewedNoGit.status === 'blocked') return reviewedNoGit
    if (allDone) return await closeOut(reviewedNoGit)
    return reviewedNoGit
  }
  if (task.checkpointRef !== undefined && await hasRef(deps.cwd, task.checkpointRef)) {
    return await failCommit(`checkpoint ${task.checkpointRef} already exists`, 'checkpoint tag already exists')
  }
  const message = `guard(${deps.runId}): ${task.id} DONE`
  let committed: { readonly created: boolean; readonly sha: string | null }
  try {
    committed = await commitPaths(deps.cwd, paths, message)
    // The ledger used to guarantee a commit on every completion, and a DONE row
    // without a checkpoint could not be rolled back. With the ledger outside the
    // repository a task that only changed already-committed files would leave no
    // ref at all, so the checkpoint is anchored on an explicit empty commit.
    if (!committed.created) committed = await commitEmpty(deps.cwd, message)
  } catch (error) {
    return await failCommit(error instanceof Error ? error.message : 'commit failed', 'commit failed')
  }
  const at = Date.now()
  const sha = committed.sha ?? ''
  if (committed.created && sha !== '' && task.checkpointRef !== undefined) {
    try {
      await tagCheckpoint(deps.cwd, task.checkpointRef, `${task.id} ${task.title}`)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'tag failed'
      const undone = await revertCommit(deps.cwd, sha)
      return await failCommit(
        undone ? message : `${message}（提交 ${sha.slice(0, 8)} 未能回退）`,
        'checkpoint tag failed',
      )
    }
  }
  // The commit moved HEAD for these paths, so any other task's rollback residue
  // that names one of them is stale. Persist the cleanup before the review reads
  // the ledger. `changed` is the task's whole changed set, including work a
  // subagent already committed itself; a path the task restored to the very byte
  // content HEAD already held changes nothing for git and is still taken over (the
  // residue's recorded hash no longer describes the tree). Neither case may wait
  // for `changed.length > 0`.
  const settled = await settleResidue(deps, doneState, task.id, changed)
  // The returned state carries the runtime fields merged from the lock-time
  // ledger; the review below must read THAT, not the stale snapshot.
  const settledSaved = settled === doneState ? settled : await persist(deps, settled)
  if (settledSaved === null) return null
  await deps.store.appendEvents([{
    type: 'commit.done', at, taskId: task.id, sha, checkpointRef: task.checkpointRef ?? '',
  }])
  await syncMirror(deps, settledSaved, `${task.id} ${task.title} DONE${allDone ? '（全部完成）' : ''}`)
  // The review runs BEFORE the goal is completed: a failing final milestone must
  // be able to stop the run instead of being skipped because everything is DONE.
  const reviewed = await maybeMilestoneReview(deps, settledSaved)
  if (reviewed === null) return null
  if (reviewed.status === 'blocked') return reviewed
  if (allDone) return await closeOut(reviewed)
  return reviewed
}

/**
 * Every `milestoneEvery` completed tasks, three reviewers plus one adjudicator
 * look at the batch. A `fail` stops the run for a human; `insufficient` is
 * recorded and the run keeps going (nothing is marked done by a review).
 *
 * `final` is the closing acceptance at the end of a run whose last batch never
 * formed a full milestone: same panel, same blocking rule, numbered by the
 * completed count and written to a distinguishable `review/round-final-<n>.md`.
 */
async function maybeMilestoneReview(
  deps: LoopDeps,
  state: GuardState,
  options: { readonly final?: boolean } = {},
): Promise<GuardState | null> {
  const every = Math.max(1, state.milestoneEvery)
  const doneTasks = state.tasks.filter(task => task.status === 'DONE')
  const completed = doneTasks.length
  const final = options.final === true
  if (completed === 0) return state
  if (!final && completed % every !== 0) return state
  const round = final ? completed : completed / every
  // Completion order, shared with the rollback path: a duplicated `doneOrder` id
  // ranks by its LAST occurrence and every task appears exactly once, so the batch
  // can neither review the same task twice nor drop a genuinely completed one.
  const batch = orderedByCompletion(state, doneTasks).slice(-Math.min(every, completed))
  const review = await reviewMilestone(deps.ctx, deps.agent, state, batch, round, deps.store, {
    cwd: deps.cwd,
    guardDir: guardDirOf(deps),
    ...(final ? { final: true } : {}),
  })
  if (review !== null) {
    for (const fallback of review.fallbacks ?? []) {
      await deps.store.appendEvents([{
        type: 'eval.fallback', at: Date.now(), role: 'milestone',
        from: fallback.from, to: fallback.to, code: fallback.code,
      }])
    }
    // The witness ran for this batch, so its observation must reach `state.jsonl`
    // as a first-class event: the status card counts `visual.witness` rows, and
    // without this the configuration stayed an inert toggle (witness ran, count
    // stayed 0). `insufficient`-grade outcomes are recorded too — a missing
    // witness is evidence about the batch, not an absence of one.
    const witnesses = review.visualWitnesses ?? []
    if (witnesses.length > 0) {
      await deps.store.appendEvents(witnesses.map((entry): GuardEvent => ({
        type: 'visual.witness',
        at: Date.now(),
        taskId: entry.taskId,
        model: entry.witness.model ?? '',
        images: entry.witness.images,
        result: entry.witness.result,
        findings: entry.witness.result === 'ok' ? entry.witness.findings.length : 0,
        ...(entry.witness.result === 'unavailable' ? { reason: entry.witness.reason } : {}),
        ...(entry.witness.result === 'ok' && entry.witness.artifact !== undefined
          ? { artifact: entry.witness.artifact }
          : {}),
      })))
    }
  }
  if (review === null) {
    // No evaluator model: record the skip with its cause instead of pretending it passed.
    await deps.store.appendEvents([{
      type: 'review.milestone', at: Date.now(), round, verdict: 'insufficient', reason: '审阅模型不可用',
      ...(final ? { final: true } : {}),
    }])
    return state
  }
  await deps.store.appendEvents([{
    type: 'review.milestone',
    at: Date.now(),
    round,
    verdict: review.verdict,
    path: review.path,
    severity: review.severity,
    blocking: review.blocking,
    // The closing gate is not the periodic review of the same number.
    ...(final ? { final: true } : {}),
    ...(review.reason === undefined ? {} : { reason: review.reason }),
  }])
  await syncMirror(
    deps,
    state,
    `${final ? '最终验收' : `里程碑 ${round}`}：${review.verdict}${review.severity === 'advisory' ? '（非阻断告警）' : ''}（${review.path}）`,
  )
  // Only a BLOCKING outcome may stop the run. When every required probe in the
  // batch passed and the reviewers only cited process/format issues, the report
  // is kept for a human but the tasks and the completion merge stay unlocked
  // (docs/17 §23.3 M1).
  if (!review.blocking) return state
  const reason = final
    ? `最终验收未通过（${String(completed)} 个任务已完成）：见 ${review.path}`
    : `里程碑审阅未通过（第 ${round} 轮）：见 ${review.path}`
  const blocked: GuardState = {
    ...state,
    status: 'blocked',
    goalBlocked: reason,
    goalBlockKind: 'milestone',
    updatedAt: Date.now(),
  }
  // Persist FIRST: stopping the host goal is a consequence of a recorded block.
  // If the ledger vanished, there is no block to enforce and the goal must stay
  // untouched instead of being stopped by a write that never happened.
  const blockedSaved = await persist(deps, blocked, [{ type: 'run.blocked', at: Date.now(), reason }])
  if (blockedSaved === null) return null
  blockGoal(deps, reason)
  return blockedSaved
}

function depsDone(state: GuardState, task: GuardTask): boolean {
  return task.dependsOn.every(dep => state.tasks.find(item => item.id === dep)?.status === 'DONE')
}


/** Up to `limit` runnable tasks with pairwise-disjoint write scopes. */
function selectBatch(state: GuardState, limit: number): GuardTask[] {
  const active = state.activeTaskIds.map(id => state.tasks.find(task => task.id === id))
  const ready = state.tasks.filter(task => task.status === 'TODO' && depsDone(state, task))
  const chosen: GuardTask[] = []
  for (const task of [...active, ...ready]) {
    if (task === undefined) continue
    if (task.status === 'DONE' || task.status === 'BLOCKED') continue
    if (chosen.some(other => scopesOverlap(task.scope, other.scope))) continue
    chosen.push(task)
    if (chosen.length >= limit) break
  }
  return chosen
}

async function runSmoke(cwd: string, smoke: NonNullable<GuardState['smokeCommand']>): Promise<{ ok: boolean; detail: string }> {
  // The smoke command is configured by the run, so it gets the same network
  // refusal and process-group timeout cleanup as a probe.
  if (isNetworkUse(smoke.cmd, smoke.args)) {
    return { ok: false, detail: 'smoke command would use the network' }
  }
  const outcome = await runProbeCommand(smoke.cmd, smoke.args, cwd, smoke.timeoutMs ?? 120_000, 8 * 1024 * 1024)
  if (outcome.kind === 'ok') {
    if (outcome.code === 0) return { ok: true, detail: 'smoke ok' }
    const detail = (outcome.stderr.trim() || outcome.stdout.trim() || `smoke exited ${outcome.code}`).slice(0, 300)
    return { ok: false, detail }
  }
  if (outcome.kind === 'timeout') return { ok: false, detail: 'smoke timed out' }
  if (outcome.kind === 'missing') return { ok: false, detail: `${smoke.cmd} is unavailable` }
  if (outcome.kind === 'overflow') return { ok: false, detail: 'smoke output exceeded the buffer' }
  return { ok: false, detail: outcome.detail.slice(0, 300) }
}

/** Why the run cannot advance without a human. */
function stuckReason(state: GuardState): string {
  const blocked = state.tasks.filter(task => task.status === 'BLOCKED')
  if (blocked.length > 0) {
    const first = blocked[0]
    const detail = first.blocked === undefined ? '' : `：${first.blocked.reason}`
    return `${blocked.map(task => task.id).join('、')} 已阻塞${detail}`
  }
  const waiting = state.tasks.filter(task => task.status === 'TODO' && !depsDone(state, task))
  if (waiting.length > 0) {
    return `${waiting.map(task => task.id).join('、')} 的依赖未完成`
  }
  return state.tasks.length === 0 ? '任务表为空' : '没有可执行的任务'
}

/**
 * Reconcile the run with its goal after every audit: complete, blocked, or
 * running. Keeps `goalBlocked` idempotent so a blocked run does not call the
 * host goal again on every turn.
 */
async function settle(deps: LoopDeps, state: GuardState): Promise<GuardState | null> {
  if (state.status !== 'active') return state
  if (state.tasks.length > 0 && state.tasks.every(task => task.status === 'DONE')) {
    // A ledger that is already all-DONE but still `active` is a run whose last
    // `finishTask` was interrupted; the same closing gate must run before this
    // path may write `completed` either.
    const doneSaved = await finalizeCompletion(deps, state)
    if (doneSaved === null) return null
    await syncMirror(deps, doneSaved, '全部任务完成')
    return doneSaved
  }
  const runnable = state.activeTaskIds.some(id => state.tasks.some(task => task.id === id))
    || state.tasks.some(task => task.status === 'TODO' && depsDone(state, task))
  if (runnable) {
    if (state.goalBlocked === undefined) return state
    // A run that has work again is not blocked any more, whatever stopped it
    // before: leaving the kind behind made a later block look like the old one.
    const cleared: GuardState = { ...state, goalBlocked: undefined, goalBlockKind: undefined, updatedAt: Date.now() }
    return await persist(deps, cleared)
  }
  const reason = stuckReason(state)
  if (state.goalBlocked === reason) return state
  // Same status the milestone block writes. Leaving the run `active` while its
  // goal was stopped made the card show "in progress + blocked" at once.
  const blocked: GuardState = {
    ...state,
    status: 'blocked',
    goalBlocked: reason,
    goalBlockKind: 'unrunnable',
    updatedAt: Date.now(),
  }
  // Persist FIRST: a host-side block is only honest once the ledger records it.
  // The old order stopped the goal even when the write answered null (a ledger
  // that vanished mid-audit), leaving a dead goal with a live-looking run.
  const blockedSaved = await persist(deps, blocked, [{ type: 'run.blocked', at: Date.now(), reason }])
  if (blockedSaved === null) return null
  blockGoal(deps, reason)
  await syncMirror(deps, blockedSaved, `运行暂停：${reason}`)
  return blockedSaved
}

/** Audit every runnable task in this turn's batch (one task unless parallel > 1). */
export async function auditTurn(deps: LoopDeps): Promise<GuardState | null> {
  const initial = await deps.store.readState()
  if (initial === null || initial.status !== 'active') return initial
  const limit = initial.parallel > 1 && (await hasGit(deps.cwd)) ? initial.parallel : 1
  const batch = selectBatch(initial, limit)
  let state: GuardState = initial
  if (batch.length === 0) return await finishTurn(deps, state)
  for (const task of batch) {
    const latest = await deps.store.readState()
    if (latest === null) return null
    if (latest.status !== 'active') return latest
    // `auditTask` answers null when its own persist lost the ledger. Falling back
    // to `latest` here disguised that as a successful audit and let `settle`
    // report the stale pre-audit snapshot as the turn's outcome.
    const audited = await auditTask(deps, task.id, batch.map(item => item.id))
    if (audited === null) return null
    state = audited
  }
  return await finishTurn(deps, state)
}

export interface ProgressDecision {
  readonly attempt: Attempt
  /** `null` means "keep going"; otherwise the task blocks with this reason. */
  readonly blockedReason: string | null
  readonly blockedNext: string
}

/** Why a resume was refused, machine-readable so callers never parse prose. */
export type ResumeBlockedCode = 'missing' | 'completed' | 'not-blocked' | 'milestone-pending'

/** A refusal that is a property of the ledger, not of the store. */
export type ResumeRefusalCode = Exclude<ResumeBlockedCode, 'missing'>

/** Pure resume gate: "may this ledger be cleared and driven again?" */
export type ResumeEligibility =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: ResumeRefusalCode; readonly reason: string }

export type ResumeBlockedOutcome =
  | { readonly ok: true; readonly state: GuardState }
  | { readonly ok: false; readonly code: ResumeBlockedCode; readonly reason: string }

/** The one sentence a failed milestone gate answers with. */
const MILESTONE_REFUSAL = '里程碑审阅未通过：请先回退并重开相关任务修复缺陷，不能直接继续'

/**
 * Decide whether a run may be resumed, WITHOUT touching the store.
 *
 * Pure on purpose: `guard.switch` needs the same verdict BEFORE it performs any
 * side effect (a model select or a ledger write), or a refused resume left half
 * a decision committed. It is also the single place that knows how a run-level
 * block is classified:
 *
 *   - a failed milestone review is a safety gate. `maybeMilestoneReview` writes
 *     `goalBlockKind: 'milestone'`; a ledger from before that field existed is
 *     recognised by its reason text or by an all-DONE table. None of these are
 *     resumable: the next audit would finish the run without the review ever
 *     having passed.
 *   - every other run-level block (`unrunnable`) is an ordinary stall a human
 *     may clear.
 */
/** Options for clearing a blocked run. */
export interface ResumeBlockedOptions {
  /**
   * Explicit human override for a failed milestone safety gate.
   * Default `false`: ordinary `guard.continue` / `guard.switch(resume:true)`
   * never bypasses a failed milestone review.
   */
  readonly overrideMilestone?: boolean
}

export function canResume(
  state: Pick<GuardState, 'status' | 'tasks' | 'goalBlocked' | 'goalBlockKind'>,
  options?: ResumeBlockedOptions,
): ResumeEligibility {
  if (state.status === 'completed') return { ok: false, code: 'completed', reason: 'run 已全部完成，无需继续' }
  const blockedTasks = state.tasks.filter(task => task.status === 'BLOCKED')
  // The card treats `status: 'blocked'` as blocked and offers "continue"; a
  // ledger that is blocked without a reason string or a BLOCKED row must not be
  // answered with `not-blocked` (that made the button a permanent no-op).
  if (state.status !== 'blocked' && state.goalBlocked === undefined && blockedTasks.length === 0) {
    return { ok: false, code: 'not-blocked', reason: 'run 当前没有被阻断' }
  }
  // The milestone gate is a RUN-level fact. Checking it only when no task is
  // BLOCKED let a parallel batch bypass it: a failed review alongside a blocked
  // sibling looked resumable, and continuing reopened that sibling while the
  // review that failed was never re-run.
  // A mid-run milestone failure leaves later tasks TODO (only a FINAL failure
  // is all-DONE), so the all-DONE leg alone is not enough either.
  const legacyMilestone = state.goalBlocked?.includes('里程碑审阅未通过') === true
  const allDone = state.tasks.length > 0 && state.tasks.every(task => task.status === 'DONE')
  if ((state.goalBlockKind === 'milestone' || legacyMilestone || allDone) && options?.overrideMilestone !== true) {
    return { ok: false, code: 'milestone-pending', reason: MILESTONE_REFUSAL }
  }
  return { ok: true }
}

/**
 * Reopen a blocked run by hand.
 *
 * An evaluator outage is not a task failure: the attempts stay, the scope and
 * `baseCommit` stay, only the block flag and the outage streak are cleared, so
 * the retry continues from the same point instead of forcing a rollback (which
 * would reopen the task and lose the "already started" context). The run-level
 * block is cleared in the same write so the host goal can be armed again.
 *
 * The resume gate is `canResume`: a milestone block is only cleared when the
 * human explicitly passes `{ overrideMilestone: true }`. The state transition
 * and its `task.unblocked` / `run.resumed` events are committed by ONE
 * `store.mutate`, so `state.jsonl` can never describe a resume the ledger does
 * not have.
 */
export async function resumeBlockedRun(
  store: GuardStore,
  reason?: string,
  options?: ResumeBlockedOptions,
): Promise<ResumeBlockedOutcome> {
  const box: { refusal: { readonly code: ResumeRefusalCode; readonly reason: string } | null } = { refusal: null }
  const next = await store.mutate((state) => {
    const eligibility = canResume(state, options)
    if (!eligibility.ok) {
      box.refusal = { code: eligibility.code, reason: eligibility.reason }
      return state
    }
    const isMilestoneBlock = state.goalBlockKind === 'milestone'
      || state.goalBlocked?.includes('里程碑审阅未通过') === true
    const effectiveReason = reason ?? (isMilestoneBlock && options?.overrideMilestone === true
      ? '人工放行里程碑阻塞：清除阻断后继续运行'
      : '人工继续：清除阻断后重试')
    const blockedTasks = state.tasks.filter(task => task.status === 'BLOCKED')
    const at = Date.now()
    return {
      state: {
        ...state,
        status: 'active',
        goalBlocked: undefined,
        goalBlockKind: undefined,
        // Keep any sibling that is still running (parallel batches share the ledger).
        activeTaskIds: [...new Set([
          ...state.activeTaskIds,
          ...blockedTasks.map(task => task.id),
        ])],
        tasks: state.tasks.map(task => (
          task.status === 'BLOCKED'
            ? {
              ...task,
              status: 'IN_PROGRESS' as const,
              blocked: undefined,
              // The stall fuse counts CONSECUTIVE unchanged rounds. A human
              // "继续" is a fresh decision, so the streak has to start over:
              // keeping it re-blocked the run on the very next unchanged round
              // with the same 原地打转 reason the human had just cleared.
              stall: undefined,
            }
            : task
        )),
        updatedAt: at,
      },
      events: [
        ...blockedTasks.map(task => ({ type: 'task.unblocked' as const, at, taskId: task.id, note: effectiveReason })),
        { type: 'run.resumed' as const, at, reason: effectiveReason },
      ],
    }
  })
  if (box.refusal !== null) return { ok: false, ...box.refusal }
  if (next === null) return { ok: false, code: 'missing', reason: 'run ledger is missing' }
  return { ok: true, state: next }
}

/**
 * Write the BLOCKED row; the caller decides what happens to the goal.
 *
 * No patch is captured. Blocking never touches the working tree — the dirty
 * files the task produced are still on disk exactly as they were — so a
 * `blocked-*.patch` only duplicated work nobody had deleted, and a run with
 * dozens of blocked turns filled the repository with them. A backup exists for
 * the one operation that really discards work, a human rollback
 * (`captureRollbackBackup`), and it is written to plugin data.
 */
async function blockTask(
  deps: LoopDeps,
  state: GuardState,
  task: GuardTask,
  reason: string,
  next: string,
  events: GuardEvent[],
  attempts?: readonly Attempt[],
  mergeOptions?: { readonly base?: GuardState; readonly auditedTaskId?: string },
): Promise<GuardState | null> {
  const blocked: GuardState = {
    ...state,
    tasks: updateTask(state, task.id, {
      status: 'BLOCKED',
      ...(attempts === undefined ? {} : { attempts }),
      blocked: blockedTask(reason, next),
    }),
    activeTaskIds: state.activeTaskIds.filter(id => id !== task.id),
    updatedAt: Date.now(),
  }
  events.push({ type: 'task.blocked', at: Date.now(), taskId: task.id, reason })
  return await persist(deps, blocked, events, mergeOptions)
}

/**
 * The path-shaped tokens of one acceptance item.
 *
 * Only a path-shaped token counts: "导出按钮旁显示成功文案" is judged by a probe,
 * while `evidence/export/report.json` is a file this task promised to produce.
 *
 * ALL of an item's paths are returned. The old single-token reader stopped at
 * the first hit, so `修改 src/a.ts，证据落盘到 evidence/t1/report.json` checked
 * only `src/a.ts` and accepted the task with the promised evidence file missing.
 *
 * A clause that promises a file is GONE ("删除 src/old.ts", "remove tools/x.sh")
 * is not evidence: the whole point of that acceptance item is that the path no
 * longer exists, so requiring it to be non-empty rejected correct work. Clauses
 * are split on Chinese and ASCII punctuation and on the connectors 并/且, so a
 * removal clause cannot swallow an evidence clause next to it.
 */
const ACCEPTANCE_REMOVAL = /(?<![不别勿未])(?:删除|移除|删掉|删去|清除)|不存在|\bremove(?:d|s|ing)?\b(?![-\w])|\bdelet(?:e|ed|es|ing)\b(?![-\w])/iu

/**
 * 一条验收里所有「像文件/路径」的 token，去重后按出现顺序返回。
 *
 * 分词规则只在这里定义一次：`acceptancePathsOf`（审计口径）与
 * `anchor.ts` 的根目录文件名读取（导航提示）共用它，避免两处各切一遍词。
 */
export function acceptanceTokensOf(item: string): string[] {
  const tokens: string[] = []
  for (const clause of item.split(/[，,；;。！!？?\n]|[并且]/u)) {
    if (ACCEPTANCE_REMOVAL.test(clause)) continue
    for (const raw of clause.split(/[\s（()）、，,；;。:：「」"']+/u)) {
      const token = raw.trim().replace(/[)）,，.。;；:：]+$/u, '')
      if (token === '') continue
      if (!tokens.includes(token)) tokens.push(token)
    }
  }
  return tokens
}

export function acceptancePathsOf(item: string): string[] {
  // 只认「带目录的路径」：判定权在这里，导航只读它，两边不可能各说一套。
  return acceptanceTokensOf(item)
    .filter(token => token.includes('/') && /^[\w.@%+-]+(?:\/[\w.@%+-]+)+\.[A-Za-z0-9]{1,8}$/u.test(token))
}

/** The item's first path token; kept for callers that only need one. */
export function acceptancePathOf(item: string): string | undefined {
  return acceptancePathsOf(item)[0]
}

/** `size > 0` for an existing file; `false` for a directory, a missing path or an empty file. */
async function nonEmptyFile(path: string): Promise<boolean> {
  try {
    const info = await stat(path)
    return info.isFile() && info.size > 0
  } catch {
    return false
  }
}

/**
 * Check ④: the frozen goal card hash still describes THIS ledger.
 *
 * `create.ts` owns the one hash function (`guardHashOf`), and the raw task table
 * it folded in is stored on the ledger as `taskTable`, so a hand-edited goal,
 * acceptance or discipline line is detected instead of silently becoming the new
 * "frozen" card. A ledger written before `taskTable` existed has no frozen seed
 * to compare against; it is not treated as tampered with.
 */
export function frozenCardOk(state: GuardState): boolean {
  if (state.taskTable === undefined) return true
  return guardHashOf({
    goal: state.goal,
    acceptance: state.acceptance,
    discipline: state.discipline,
    tasks: state.taskTable,
  }) === state.goalHash
}

export interface TaskAcceptance {
  readonly passed: boolean
  /** The first failed check, in the fixed order scope → probes → evidence → card. */
  readonly reason: string
  /** Concrete items still open (probe ids, acceptance files, or the card hash). */
  readonly missing: readonly string[]
  /** Changed paths outside the declared scope; the accept path needs them. */
  readonly outsideScope: readonly string[]
}

/**
 * The five deterministic task-level checks, in one place.
 *
 * ① the changed set stays inside the declared scope (computed by the caller:
 *    sibling/upcoming/rollback exclusions live there), ② every acceptance item
 *    that names a file has one that is non-empty, ③ every configured probe ran
 *    and exited 0, ④ the frozen goal-card hash still matches, ⑤ the project-level
 *    smoke command (when the card declares one) passed in THIS audit.
 */
export async function taskAcceptanceOf(input: {
  readonly cwd: string
  /** The run directory: an acceptance item may also name a file inside it. */
  readonly runRoot: string
  readonly state: GuardState
  readonly task: GuardTask
  readonly probes: readonly ProbeDef[]
  readonly results: Readonly<Record<string, ProbeResult>>
  readonly outsideScope: readonly string[]
}): Promise<TaskAcceptance> {
  const { cwd, runRoot, state, task, probes, results, outsideScope } = input
  if (!frozenCardOk(state)) {
    return {
      passed: false,
      reason: '冻结目标卡哈希已变',
      missing: [state.goalHash],
      outsideScope,
    }
  }
  if (outsideScope.length > 0) {
    return {
      passed: false,
      reason: `有 ${String(outsideScope.length)} 个改动不在本任务 scope 内`,
      missing: outsideScope.slice(0, 8),
      outsideScope,
    }
  }
  const enabled = probes.filter(probe => probe.enabled)
  const failedProbes = enabled.filter(probe => results[probe.id] !== 'pass').map(probe => probe.id)
  if (failedProbes.length > 0) {
    return {
      passed: false,
      reason: '探针未全部通过',
      missing: failedProbes,
      outsideScope,
    }
  }
  // A declared smoke command is a required check, not a nicety: `results.smoke`
  // is written only by an audit that actually ran it, so a missing key means the
  // command never ran and silence must never read as a pass.
  if (state.smokeCommand !== undefined && results.smoke !== 'pass') {
    return {
      passed: false,
      reason: '冒烟命令未通过',
      missing: ['smoke'],
      outsideScope,
    }
  }
  const missingFiles: string[] = []
  for (const item of task.acceptance) {
    for (const declared of acceptancePathsOf(item)) {
      const candidates = declared.startsWith('/') ? [declared] : [join(cwd, declared), join(runRoot, declared)]
      let ok = false
      for (const candidate of candidates) {
        if (await nonEmptyFile(candidate)) { ok = true; break }
      }
      if (!ok && !missingFiles.includes(declared)) missingFiles.push(declared)
    }
  }
  if (missingFiles.length > 0) {
    return {
      passed: false,
      reason: '验收项对应的证据文件缺失或为空',
      missing: missingFiles,
      outsideScope,
    }
  }
  return { passed: true, reason: '确定性检查全部通过', missing: [], outsideScope }
}

/**
 * Audit one task.
 *
 * `batchIds` names the tasks audited in the same turn: they share one worktree,
 * so another batch task's declared scope is never "out of scope" for this one.
 */
export async function auditTask(deps: LoopDeps, taskId?: string, batchIds: readonly string[] = []): Promise<GuardState | null> {
  const initial = await deps.store.readState()
  if (initial === null || initial.status !== 'active') return initial
  const guardDir = guardDirOf(deps)
  const task = taskId === undefined
    ? currentTask(initial)
    : initial.tasks.find(item => item.id === taskId)
  if (task === undefined) {
    // No runnable task: only a run with at least one task and every task DONE is
    // complete. An EMPTY table is stuck, not finished (`settle` names it
    //「任务表为空」), a run with only BLOCKED tasks is stuck too, and neither may
    // be written as `completed`.
    if (initial.tasks.length === 0 || !initial.tasks.every(item => item.status === 'DONE')) {
      return await settle(deps, initial)
    }
    return await finalizeCompletion(deps, initial)
  }

  const starting = !initial.activeTaskIds.includes(task.id) && task.status !== 'IN_PROGRESS'
  // `baseCommit` is the commit this task's work is measured FROM, so it is only
  // ever recorded once. Overwriting it on a restart would hide the work done
  // before the block — and, for a task reopened out of DONE, it would move the
  // baseline onto the very commit the rollback just undid, so a later rollback
  // would restore that stale code.
  const head = starting && task.baseCommit === undefined ? await headCommit(deps.cwd) : null
  const base: GuardTask = starting
    ? { ...task, status: 'IN_PROGRESS', ...(head === null ? {} : { baseCommit: head }) }
    : { ...task, status: 'IN_PROGRESS' }
  const events: GuardEvent[] = []
  let state: GuardState = {
    ...initial,
    activeTaskIds: initial.activeTaskIds.includes(task.id) ? initial.activeTaskIds : [...initial.activeTaskIds, task.id],
    tasks: updateTask(initial, task.id, base),
    updatedAt: Date.now(),
  }
  if (starting) {
    events.push({ type: 'task.started', at: Date.now(), taskId: task.id, ...(head === null ? {} : { baseCommit: head }) })
  }
  const cache: AuditCache = {}
  const mergeOptions = { base: initial, auditedTaskId: task.id }
  const probeFile = await deps.store.readProbeFile(task.id)
  const probes = probeFile?.probes ?? []
  const light = probes.filter(probe => probe.enabled && probe.weight === 'light')
  // Measured per probe, not per batch: `durationMs` is what tells a reviewer that
  // a silent probe actually ran. Bounded concurrency keeps independent probes fast.
  const probeDurations: Record<string, number> = {}
  const lightOutcomes: Record<string, ProbeOutcome> = {}
  const lightMeasured = await runWithConcurrency(light, PROBE_CONCURRENCY, async (probe) => {
    const startedAt = Date.now()
    const outcome = await runProbe(deps.cwd, probe)
    return { probe, outcome, durationMs: Date.now() - startedAt }
  })
  for (const entry of lightMeasured) {
    lightOutcomes[entry.probe.id] = entry.outcome
    probeDurations[entry.probe.id] = entry.durationMs
  }
  const outcomes: Record<string, ProbeOutcome | undefined> = { ...lightOutcomes }
  // A sibling audited in this same turn shares the worktree; its scope must not
  // be handed to this task by an auto-approved request.
  const siblingScopesForScope = state.tasks
    .filter(item => item.id !== task.id && (state.activeTaskIds.includes(item.id) || batchIds.includes(item.id)))
    .map(item => item.scope)
  const scopeOutcome = await processScopeRequests(deps.store, state, base, siblingScopesForScope)
  state = scopeOutcome.state
  events.push(...scopeOutcome.events)
  // 一个谁都读不了的申请文件**不等于**「无事可做」：它会被连原因一起记一次，
  // 好让写申请的人知道该修什么，而不是去等一个永远不会发生的批准。
  for (const bad of takeUnreportedInvalid(deps.store.root, scopeOutcome.invalid)) {
    events.push({
      type: 'setup.failed',
      at: Date.now(),
      step: 'scope-request',
      message: `扩域申请 requests/${bad.file} 没读懂：${bad.reason}`,
    })
  }
  if (scopeOutcome.pending.length > 0) {
    const currentTask = state.tasks.find(item => item.id === task.id) ?? base
    return await blockTask(deps, state, currentTask, '范围变更等待人工批准', '在界面上批准或拒绝该请求', events, undefined, mergeOptions)
  }
  const at = Date.now()
  for (const [probeId, outcome] of Object.entries(lightOutcomes)) {
    events.push({
      type: 'probe.run', at, taskId: task.id, probeId, weight: 'light', result: outcome.result,
      ...(outcome.sha256 === undefined ? {} : { sha256: outcome.sha256 }),
    })
  }

  // A session that stopped solely to submit a scope-widening request has not
  // edited any in-scope file yet. Once the request is auto-approved there is
  // nothing to accept, so persist the widened scope and return instead of
  // running heavy probes on an empty workspace.
  if (scopeOutcome.approved.length > 0) {
    const approvedTask = state.tasks.find(item => item.id === task.id) ?? base
    const scopedChanged = (await taskPaths(deps, state, guardDir, approvedTask, cache))
      .filter(path => pathInScope(path, approvedTask.scope))
    if (scopedChanged.length === 0) {
      const resumed: GuardState = {
        ...state,
        tasks: updateTask(state, task.id, { status: 'IN_PROGRESS' }),
        updatedAt: Date.now(),
      }
      return await persist(deps, resumed, events, mergeOptions)
    }
  }

  const lightAllPass = light.every(probe => outcomes[probe.id]?.result === 'pass')
  // Heavy probes are re-run whenever a required probe has not passed yet or the
  // scope fingerprint moved; on an unchanged, already-passing workspace they
  // would only repeat the same verdict.
  const priorRequiredPass = task.requiredProbes.every(id => task.probeResults[id]?.result === 'pass')
  const taskForFingerprint = state.tasks.find(item => item.id === task.id) ?? base
  const earlyFingerprint = (light.length === 0 || (lightAllPass && priorRequiredPass))
    ? await scopeFingerprint(deps, state, guardDir, taskForFingerprint, cache)
    : undefined
  const scopeMoved = earlyFingerprint !== undefined && earlyFingerprint !== task.lastEvalScopeHash
  const runHeavy = !priorRequiredPass || scopeMoved
  if (runHeavy) {
    const heavyProbes = probes.filter(item => item.enabled && item.weight === 'heavy')
    const heavyMeasured = await runWithConcurrency(heavyProbes, PROBE_CONCURRENCY, async (probe) => {
      const startedAt = Date.now()
      const heavy = await runProbe(deps.cwd, probe)
      return { probe, heavy, durationMs: Date.now() - startedAt }
    })
    for (const entry of heavyMeasured) {
      probeDurations[entry.probe.id] = entry.durationMs
      outcomes[entry.probe.id] = entry.heavy
      events.push({
        type: 'probe.run', at, taskId: task.id, probeId: entry.probe.id, weight: 'heavy', result: entry.heavy.result,
        ...(entry.heavy.sha256 === undefined ? {} : { sha256: entry.heavy.sha256 }),
      })
    }
  }

  const results: Record<string, ProbeResult> = {}
  for (const probe of probes) {
    // `Object.hasOwn` rather than a truthiness test: the ledger type is a plain
    // Record, so TS believes every key exists, while a probe may never have run.
    const prior: ProbeResult | undefined = Object.hasOwn(task.probeResults, probe.id)
      ? task.probeResults[probe.id].result
      : undefined
    results[probe.id] = outcomes[probe.id]?.result ?? prior ?? 'unknown'
  }

  // Evidence for failed or heavy probes only; light passing probes leave no file
  // on purpose (a green light probe's exit code is the whole record).
  const evidenceRefs: EvidenceRef[] = []
  for (const probe of probes) {
    const outcome = outcomes[probe.id]
    if (outcome === undefined) continue
    if (outcome.result === 'pass' && probe.weight === 'light') continue
    const ref = await recordProbeEvidence(deps, task.id, probe.id, outcome, at)
    if (ref !== undefined) evidenceRefs.push(ref)
  }
  // Check ⑤: the project-level smoke command the human confirmed on the card.
  //
  // It runs here like any other probe and is recorded the same way, because a
  // green unit suite proves a claim about code, not that the product starts. A
  // run whose smoke command fails is NOT done, however green its probes are.
  let smokeRun: { readonly result: ProbeResult; readonly at: number } | undefined
  // A red light probe already rejects this task, and `taskAcceptanceOf` reports
  // that before it looks at the smoke key. Running the full smoke command on top
  // spends up to its whole timeout (120 s by default) to learn nothing new.
  const probesPassGreen = probes.every(probe => !probe.enabled || results[probe.id] === 'pass')
  if (state.smokeCommand !== undefined && probesPassGreen) {
    const smokeAt = Date.now()
    const smoke = await runSmoke(deps.cwd, state.smokeCommand)
    const smokeResult: ProbeResult = smoke.ok ? 'pass' : 'fail'
    results.smoke = smokeResult
    smokeRun = { result: smokeResult, at: smokeAt }
    events.push({
      type: 'probe.run', at: smokeAt, taskId: task.id, probeId: 'smoke', weight: 'heavy', result: smokeResult,
    })
    const ref = await recordProbeEvidence(deps, task.id, 'smoke', { result: smokeResult, detail: smoke.detail }, smokeAt)
    if (ref !== undefined) evidenceRefs.push(ref)
  }
  const evidenceByProbe = new Map<string, string>()
  for (const ref of evidenceRefs) if (ref.probeId !== undefined) evidenceByProbe.set(ref.probeId, ref.id)
  const probeResults: Record<string, { result: ProbeResult; at: number; evidenceId?: string }> = {}
  for (const probe of probes) {
    const hadPrior = Object.hasOwn(task.probeResults, probe.id)
    const prior = task.probeResults[probe.id]
    if (outcomes[probe.id] === undefined && hadPrior) {
      probeResults[probe.id] = prior
      continue
    }
    const evidenceId = evidenceByProbe.get(probe.id)
    probeResults[probe.id] = { result: results[probe.id] ?? 'unknown', at, ...(evidenceId === undefined ? {} : { evidenceId }) }
  }
  if (smokeRun !== undefined) {
    const evidenceId = evidenceByProbe.get('smoke')
    probeResults.smoke = {
      result: smokeRun.result,
      at: smokeRun.at,
      ...(evidenceId === undefined ? {} : { evidenceId }),
    }
  } else if (Object.hasOwn(task.probeResults, 'smoke')) {
    // The smoke gate was skipped because a light probe failed. Keep its last
    // known verdict on the ledger for display, but `results.smoke` stays unset
    // so this audit can never read "passed" off a run it did not perform.
    probeResults.smoke = task.probeResults.smoke
  }
  const scopedTask = state.tasks.find(item => item.id === task.id) ?? base
  state = {
    ...state,
    tasks: updateTask(state, task.id, {
      status: 'IN_PROGRESS',
      probeResults,
      ...(evidenceRefs.length === 0 ? {} : { evidence: [...scopedTask.evidence, ...evidenceRefs].slice(-20) }),
    }),
  }

  const liveTask = state.tasks.find(item => item.id === task.id) ?? base
  // Tasks audited in the same turn share the worktree; their scopes are not
  // "outside this task" just because they are not ours.
  const siblingScopes = state.tasks
    .filter(item => item.id !== task.id && batchIds.includes(item.id))
    .map(item => item.scope)
  const upcomingScopes = state.tasks
    .filter(item => item.id !== task.id
      && item.status === 'TODO'
      && item.baseCommit === undefined
      && item.reopenedAt === undefined
      && item.scope.length > 0)
    .map(item => item.scope)
  const withSiblingsExcluded = (committedInRange: ReadonlySet<string>) => (path: string): boolean =>
    !pathInScope(path, liveTask.scope)
    && !siblingScopes.some(scope => pathInScope(path, scope))
    && (committedInRange.has(path) || !upcomingScopes.some(scope => pathInScope(path, scope)))

  const diffHash = earlyFingerprint ?? await scopeFingerprint(deps, state, guardDir, liveTask, cache)
  const committedInRange = liveTask.baseCommit === undefined
    ? new Set<string>()
    : new Set(await committedPathsSince(deps.cwd, liveTask.baseCommit, guardDir, { runId: deps.runId, taskId: task.id }))
  const changedAll = await taskPaths(deps, state, guardDir, liveTask, cache)
  const changedInScope = changedAll.filter(path => pathInScope(path, liveTask.scope))
  const outside = changedAll.filter(withSiblingsExcluded(committedInRange))

  // ── deterministic task acceptance ───────────────────────────────────────
  let acceptance = await taskAcceptanceOf({
    cwd: deps.cwd,
    runRoot: deps.store.root,
    state,
    task: liveTask,
    probes,
    results,
    outsideScope: outside,
  })
  // G2: one narrow, auditable automatic adaptation for EXISTING unit tests, and
  // only when every probe already passes. It widens the task's scope by the
  // test files it actually touched, then re-runs the same four checks.
  let changed = changedInScope
  if (!acceptance.passed && acceptance.outsideScope.length > 0 && state.enforcement === 'enforce') {
    events.push({ type: 'scope.violation', at: Date.now(), taskId: task.id, paths: [...outside], enforcement: state.enforcement })
    const probesAllPass = probes.every(probe => !probe.enabled || results[probe.id] === 'pass')
      && (state.smokeCommand === undefined
        || (Object.hasOwn(probeResults, 'smoke') && probeResults.smoke.result === 'pass'))
    const auto = await decideAutoTestScope({
      cwd: deps.cwd,
      task: liveTask,
      tasks: state.tasks,
      paths: outside,
      ...(liveTask.baseCommit === undefined ? {} : { baseCommit: liveTask.baseCommit }),
      probesAllPass,
    })
    if (auto.ok) {
      const request = await writeAutoTestScopeAudit(deps.store, task.id, auto)
      events.push({
        type: 'scope.auto_approved',
        at: Date.now(),
        requestId: request.id,
        taskId: task.id,
        paths: [...auto.paths],
        rule: 'tests-existing',
      })
      state = applyAutoTestScope(state, task.id, auto)
      // The auto-approved files are now part of this task's scope, so the commit
      // must carry them; otherwise the checkpoint claims a pass while leaving the
      // adaptation uncommitted.
      changed = [...new Set([...changed, ...auto.paths])]
      acceptance = await taskAcceptanceOf({
        cwd: deps.cwd,
        runRoot: deps.store.root,
        state,
        task: state.tasks.find(item => item.id === task.id) ?? liveTask,
        probes,
        results,
        outsideScope: [],
      })
    }
  } else if (!acceptance.passed && acceptance.outsideScope.length > 0 && state.enforcement !== 'enforce') {
    events.push({ type: 'scope.violation', at: Date.now(), taskId: task.id, paths: [...outside], enforcement: state.enforcement })
  }

  if (acceptance.passed) {
    const allDone = state.tasks.every(item => item.id === task.id || item.status === 'DONE')
    // A workspace that is not a repository has no commit and no tag. Writing the
    // ref name into the ledger there would be a fiction the rollback path then
    // chases, so it stays undefined.
    const gitRepo = await cachedHasGit(deps.cwd, cache)
    const checkpointRef = checkpointRefOf(deps.runId, task.id)
    if (gitRepo && await hasRef(deps.cwd, checkpointRef)) {
      // `mergeOptions` is mandatory here: this block lands after seconds of
      // probes, so its write must reconcile this audit's snapshot with the
      // ledger it finds under the lock — a human rollback/unblock, a scope
      // widening or a sibling's checkpoint that arrived meanwhile — instead of
      // writing the snapshot back over them.
      return await blockTask(
        deps, state, liveTask,
        `检查点 tag ${checkpointRef} 已存在`,
        '确认后删除旧 tag，或把任务改成新的 id 再重试',
        events,
        undefined,
        mergeOptions,
      )
    }
    events.push({ type: 'acceptance.passed', at: Date.now(), taskId: task.id, reason: acceptance.reason, missing: [] })
    const doneState: GuardState = {
      ...state,
      tasks: updateTask(state, task.id, {
        status: 'DONE',
        ...(gitRepo ? { checkpointRef } : {}),
        // The task's work is committed again, so nothing it left in the worktree
        // still needs to be excluded from a sibling's audit.
        rollbackResidue: undefined,
        stall: undefined,
        lastAcceptance: { passed: true, reason: acceptance.reason, missing: [], at: Date.now() },
        lastEvalScopeHash: diffHash,
        lastEvalAt: Date.now(),
      }),
      activeTaskIds: state.activeTaskIds.filter(id => id !== task.id),
      // Completion order, not table order: a parallel batch finishes out of order
      // and the milestone review must see the tasks that just landed.
      doneOrder: [...(state.doneOrder ?? []).filter(id => id !== task.id), task.id],
      // NOT `completed` even when this is the last task: the closing acceptance
      // in `finishTask` runs after this write, so a `completed` here would put
      // the verdict on disk before the gate that is supposed to produce it.
      status: 'active',
      updatedAt: Date.now(),
    }
    const rollbackState: GuardState = {
      ...state,
      tasks: updateTask(state, task.id, { status: 'IN_PROGRESS', lastEvalAt: Date.now() }),
      status: 'active',
      updatedAt: Date.now(),
    }
    events.push({ type: 'task.done', at: Date.now(), taskId: task.id, checkpointRef: gitRepo ? checkpointRef : '' })
    const persisted = await persist(deps, doneState, events, mergeOptions)
    // The ledger vanished between this audit's read and its write: do NOT
    // commit, tag or complete a task the ledger no longer knows about.
    if (persisted === null) return null
    // If a human concurrently rolled back this task mid-audit, honor the rollback
    // and skip commit/tag.
    if (persisted.tasks.find(item => item.id === task.id)?.status !== 'DONE') return persisted
    return await finishTask(deps, persisted, rollbackState, { ...liveTask, checkpointRef }, changed, allDone)
  }

  // ── rejected: record what is missing, and only pause on a REAL loop ─────
  const probeHash = digest(JSON.stringify(probeVector(liveTask, results)))
  const previous = task.stall
  const streak = previous !== undefined && previous.diffHash === diffHash && previous.probeHash === probeHash
    ? previous.streak + 1
    : 0
  const attempt: Attempt = {
    index: nextAttemptIndex(task),
    at: Date.now(),
    signature: digest(JSON.stringify({ reason: acceptance.reason, missing: acceptance.missing })),
    probeVector: probeVector(liveTask, results),
    evidenceIds: [],
  }
  const attempts = [...task.attempts, attempt].slice(-20)
  events.push({
    type: 'acceptance.rejected', at: Date.now(), taskId: task.id,
    reason: acceptance.reason, missing: acceptance.missing,
  })
  const rejected: GuardState = {
    ...state,
    tasks: updateTask(state, task.id, {
      status: 'IN_PROGRESS',
      attempts,
      lastEvalAt: Date.now(),
      lastEvalScopeHash: diffHash,
      lastAcceptance: { passed: false, reason: acceptance.reason, missing: acceptance.missing, at: Date.now() },
      stall: { diffHash, probeHash, streak, at: Date.now() },
    }),
    updatedAt: Date.now(),
  }
  if (streak >= STALL_LIMIT) {
    events.push({ type: 'stall.paused', at: Date.now(), diffHash, probeHash, streak })
    return await blockTask(
      deps,
      rejected,
      liveTask,
      `连续 ${String(STALL_LIMIT)} 轮 git diff 哈希与探针结果完全未变（${acceptance.reason}）：判定为原地打转`,
      '换一种做法改真实代码或补证据；若确实卡住，把阻塞原因写进任务记录后停下等人工',
      events,
      undefined,
      mergeOptions,
    )
  }
  if (nextAttemptIndex(task) >= ATTEMPT_LIMIT) {
    return await blockTask(
      deps, rejected, liveTask,
      `单任务尝试达到 ${String(ATTEMPT_LIMIT)} 次上限`,
      '检查目标与验收是否可执行，或由用户补充新方法',
      events, attempts, mergeOptions,
    )
  }
  return await persist(deps, rejected, events, mergeOptions)
}
