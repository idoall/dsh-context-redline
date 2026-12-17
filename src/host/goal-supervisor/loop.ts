/**
 * One turn-stopping audit: run the declared probes and decide task acceptance.
 *
 * Task-level acceptance is DETERMINISTIC (v2): a fixed list of checks and nothing
 * else — the canonical keys and their order live in
 * `shared/redline-acceptance-checklist.ts`, and the self-contained copy is the
 * `taskAcceptanceOf` docblock below.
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
 *   - the progress fuse only fires after `progressFuseLimitOf(kind)` consecutive
 *     audits that produced nothing new: no change to the worktree/commit diff, no
 *     new evidence-file content and no new command record. Any one of the three
 *     resets it; `notes.md` is not one of them and never resets the fuse.
 */

import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { open, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Attempt, EvidenceRef, GuardEvent, GuardState, GuardTask, ProbeDef, ProbeResult, RollbackResidueEntry } from './schema'
import { orderedByCompletion } from './schema'
import { taskKindOf } from '../../shared/redline-action-card'
import { acceptanceEvidenceRefsOf, acceptanceFilePathsOf } from '../../shared/redline-acceptance-paths'
import type { AcceptanceCheckKey } from '../../shared/redline-acceptance-checklist'
import { isDocsTaskChangeAllowed, TASK_KIND_LABELS } from '../../shared/redline-card-plan'
import { normalizeScopePath } from '../../shared/redline-scope'
import { checkpointRefOf, guardHashOf, probeSeedOf, taskKindSeedOf } from './create'
import {
  amendPaths, changedPaths, changedPathsSince, commitPaths, committedPathsSince, hasGit, hasRef, headBlob, headCommit,
  ignoredScopeSnapshot, matchesTaskBaseline, pathInScope, resetPaths, revertCommit,
  scopesOverlap, tagCheckpoint,
} from './git'
import { isNetworkUse, PROBE_CONCURRENCY, runCommand as runProbeCommand, runProbe, runWithConcurrency, type ProbeOutcome } from './probes'
import {
  applyAutoTestScope, decideAutoTestScope, processScopeRequests, takeUnreportedInvalid, writeAutoTestScopeAudit,
  type ScopeOutcome,
} from './scope'
import { commentRunIssue, createRunIssue, type MirrorConfig } from './mirror'
import { reviewFindingsOf, reviewMilestone } from './milestone'
import type { GuardStore } from './store'
import { goalBudgetLow, goalRounds, nextGoalRounds } from './budget'
import { nextProgressOf, progressFuseLimitOf, type ProgressSignals } from './progress'
import { phaseOfRunState } from './run-phase'
import { spendDecisionOf, spendPolicyOf } from './spend'
import { attributionLineOf, recordedAttributionOf, stopAttributionOf } from './attribution'
import {
  attemptLimitCopyOf, blockedStopCopyOf, progressFuseCopyOf, reviewBlockedCopyOf, type StopCopy,
} from './runtime-copy'

/** A task that cannot make progress after this many attempts needs a human. */
export const ATTEMPT_LIMIT = 50
/**
 * 里程碑审阅打回后，同一次审阅最多自动返工几轮。
 *
 * 审阅缺陷属于实现问题时，把报告交回主会话自动修，不把运行停给人工；用完这个
 * 次数仍未通过才落回 `blocked`，并保留人工放行/回退出口，避免一个修不动的缺陷
 * 无限烧预算。
 */
export const MILESTONE_REWORK_LIMIT = 5
/**
 * 旧名字（等于 {@link PROGRESS_FUSE_LIMIT}），只保留给既有导入。
 *
 * 旧语义（diff 哈希 + 探针结果连续 3 轮完全不变）已经在 `progress.ts` 里迁移成
 * 三类信号（改动 / 证据 / 命令）；阈值不在这里写死，由
 * `progressFuseLimitOf(kind)` 决定（普通任务连续 2 轮都没有、`experiment` 任务
 * 连续 4 轮都没有才熔断），仓库里没有第二套判定。
 */
export { PROGRESS_FUSE_LIMIT, STALL_LIMIT } from './progress'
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

/** `scopeFingerprint` 在“一处改动也没有”时返回的稳定值；用它区分“空 diff”。 */
const EMPTY_SCOPE_FINGERPRINT = digest('')

/**
 * Tasks this turn is actually working on: every live id, not just the first.
 *
 * A parallel batch has more than one, and the tool guard must accept each of
 * their scopes — checking only `activeTaskIds[0]` rejected every sibling's
 * writes.
 */
export function runningTasks(state: GuardState): GuardTask[] {
  // 返工期间的任务来自已经通过的批次；它们仍是 DONE（不重新跑确定性验收），
  // 但写域护栏必须把它们的 scope 当成当前可写范围，否则主会话与子会话都会被
  // 当成「没有在途任务」而无权修改报告点名的文件。
  if (state.reviewRework !== undefined) {
    const ids = new Set(state.reviewRework.taskIds)
    const repairing = state.tasks.filter(task => ids.has(task.id))
    if (repairing.length > 0) return repairing
  }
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
    // 证据身份用内容哈希，不用文件名里的时钟：同一个探针重复跑出同样的输出
    // 不算“新证据文件”，否则效率熔断会被每轮新建的日志文件永久顶住。
    sha256: outcome.sha256 ?? digest(body),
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
  // run whose ONLY change was the smoke verdict kept the same probe hash and was
  // declared "not moving" even though the tree had just started building.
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
  let attribution = next.attribution
  let reviewRework = next.reviewRework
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
      attribution = current.attribution
      reviewRework = current.reviewRework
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
    ...(attribution === undefined ? { attribution: undefined } : { attribution }),
    reviewRework,
    evaluator: current.evaluator,
    evaluatorFallback: current.evaluatorFallback,
    executor: current.executor,
    executorFallback: current.executorFallback,
    activeExecutor: current.activeExecutor,
    visual: current.visual,
    // 子代理台账是另一条独立的写入路径（派发 / 收口 / 处置），审计的 `next` 快照里
    // 根本没有它。这里必须从锁内最新台账取，否则一次审计会把刚记下的子代理抹掉。
    subagents: current.subagents,
  }
}

async function persist(
  deps: LoopDeps,
  next: GuardState,
  events: readonly GuardEvent[] = [],
  mergeOptions?: { readonly base?: GuardState; readonly auditedTaskId?: string },
): Promise<GuardState | null> {
  const saved = await deps.store.mutate(current => ({
    state: mergeRuntimeConfig(next, current, mergeOptions),
    ...(events.length === 0 ? {} : { events }),
  }))
  if (saved !== null) await syncRunPhase(deps.store, saved)
  return saved
}

/**
 * 把台账的「已阻塞 / 运行中」同步到 `run.json.phase`。
 *
 * 只在 `ready` / `running` / `blocked` 之间移动：`paused` / `completed` /
 * `creating` / `aborted` / `setup-failed` 是更强的状态，只有各自的入口能改写
 * （`pauseRunOf` / `markRunCompleted` / 发车流程）。任务级 BLOCKED 也写成
 * `blocked`，因为界面要能回答「为什么现在没在跑」。
 */
export async function syncRunPhase(
  store: Pick<GuardStore, 'updateMeta'>,
  state: Pick<GuardState, 'status' | 'tasks'>,
): Promise<void> {
  const desired = phaseOfRunState(state)
  if (desired !== 'running' && desired !== 'blocked') return
  await store.updateMeta((current) => {
    if (current.phase === desired) return null
    if (current.phase !== 'ready' && current.phase !== 'running' && current.phase !== 'blocked') return null
    return { ...current, phase: desired, updatedAt: Date.now() }
  }).catch(() => undefined)
}

function blockedTask(copy: StopCopy): GuardTask['blocked'] {
  return {
    reason: copy.reason,
    next: copy.next,
    remainingCandidates: [],
    at: Date.now(),
    // 归因随停机一起落盘；只抄档位，整行文案已经在 reason 末尾。
    attribution: copy.attribution.kind,
  }
}

/** Next attempt index; the window on `attempts` must never hide the 50-attempt ceiling. */
function nextAttemptIndex(task: GuardTask): number {
  return (task.attempts.at(-1)?.index ?? 0) + 1
}

function asRecordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

/** `redlineTimeline.cost` → 全部 provider/model/时段桶的 token 总数；读不到 = undefined。 */
function billedTokensOf(value: unknown): number | undefined {
  const state = asRecordOf(value)
  const cost = state === null ? null : asRecordOf(state.cost)
  if (cost === null) return undefined
  let total = 0
  let seen = false
  for (const models of Object.values(cost)) {
    const modelBag = asRecordOf(models)
    if (modelBag === null) continue
    for (const usage of Object.values(modelBag)) {
      const periods = asRecordOf(usage)
      if (periods === null) continue
      for (const period of Object.values(periods)) {
        const buckets = asRecordOf(period)
        if (buckets === null) continue
        for (const key of ['uncached', 'cacheRead', 'cacheWrite', 'output']) {
          const count = buckets[key]
          if (typeof count === 'number' && Number.isFinite(count) && count >= 0) {
            total += count
            seen = true
          }
        }
      }
    }
  }
  return seen ? total : undefined
}

/**
 * 本会话累计的账单 token。
 *
 * 首选 `sessionProjections.stateOf(session, 'redlineTimeline')`（同进程、零 I/O），
 * 读不到再退回 `sessionQuery.observeSession` 的投影。两条都读不到 = undefined，
 * 绝不记 0：未知花费不能证明超限，也就不能停机。
 */
async function billedTokensOfSession(deps: LoopDeps): Promise<number | undefined> {
  try {
    const projections = deps.ctx.get('sessionProjections') as
      | { stateOf?(session: unknown, key: string): unknown }
      | undefined
    const sessions = deps.ctx.get('sessions') as { get?(id: string): unknown } | undefined
    if (typeof projections?.stateOf === 'function' && typeof sessions?.get === 'function') {
      const session = sessions.get(deps.agent.id)
      if (session !== undefined) {
        const total = billedTokensOf(projections.stateOf(session, 'redlineTimeline'))
        if (total !== undefined) return total
      }
    }
  } catch { /* fall through to the observation path */ }
  try {
    const query = deps.ctx.get('sessionQuery') as
      | { observeSession?(id: string, options?: unknown): Promise<unknown> }
      | undefined
    if (typeof query?.observeSession !== 'function') return undefined
    const observation = asRecordOf(await query.observeSession(deps.agent.id, { projectionMode: 'all' }))
    const projections = observation === null ? null : asRecordOf(observation.projections)
    const values = projections === null ? null : asRecordOf(projections.values)
    const timeline = asRecordOf(values?.redlineTimeline) ?? asRecordOf(projections?.redlineTimeline)
    return billedTokensOf(timeline)
  } catch {
    return undefined
  }
}

interface SpendRound {
  readonly record: NonNullable<GuardState['spend']>
  readonly alertEvent?: GuardEvent
  readonly stop?: StopCopy
}

/**
 * 读一次花费并给出本轮要落盘的事实。
 *
 * 卡里既没有预估也没有上限时整个返回 undefined：没有花费口径的 run 台账逐字不变。
 * 实际花费未知时同样不写、不停。
 */
async function spendRoundOf(deps: LoopDeps, state: GuardState): Promise<SpendRound | undefined> {
  const policy = spendPolicyOf([state.goal, state.acceptance, state.discipline].join('\n'))
  if (policy.estimate === undefined && policy.limit === undefined) return undefined
  const actual = await billedTokensOfSession(deps)
  if (actual === undefined) return undefined
  const decision = spendDecisionOf(policy, actual)
  const at = Date.now()
  const record: NonNullable<GuardState['spend']> = {
    actual,
    ...(policy.estimate === undefined ? {} : { estimate: policy.estimate }),
    ...(policy.limit === undefined ? {} : { limit: policy.limit }),
    ...(decision.alert === undefined ? {} : { alert: decision.alert }),
    ...(decision.stop === undefined ? {} : { stopReason: decision.stop.reason }),
    at,
  }
  const alertEvent: GuardEvent | undefined = decision.alert !== undefined && state.spend?.alert === undefined
    ? { type: 'spend.alert', at, actual, estimate: policy.estimate ?? 0, message: decision.alert }
    : undefined
  return {
    record,
    ...(alertEvent === undefined ? {} : { alertEvent }),
    ...(decision.stop === undefined ? {} : { stop: decision.stop }),
  }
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
  options: { readonly periodicReviewed?: boolean; readonly finalReviewed?: boolean } = {},
): Promise<GuardState | null> {
  const every = Math.max(1, current.milestoneEvery)
  const completedNow = current.tasks.filter(item => item.status === 'DONE').length
  if (completedNow > 0 && completedNow % every !== 0 && options.finalReviewed !== true) {
    // A run ending on a PARTIAL batch has never had its last batch reviewed.
    const closing = await maybeMilestoneReview(deps, current, { final: true })
    if (closing === null) return null
    if (closing.status === 'blocked') return closing
    if (closing.reviewRework !== undefined) return closing
  } else if (completedNow > 0 && options.periodicReviewed !== true) {
    // The run ends exactly ON a milestone. `finishTask` already ran that review;
    // every other caller (a resumed run whose ledger is suddenly all DONE) has
    // not, and its report (if any) is the only proof it ever ran.
    const round = completedNow / every
    if (!(await milestoneReviewRecorded(deps, round))) {
      const reviewed = await maybeMilestoneReview(deps, current)
      if (reviewed === null) return null
      if (reviewed.status === 'blocked') return reviewed
      if (reviewed.reviewRework !== undefined) return reviewed
    }
  }
  // The review can take minutes. A human rollback (or an external completion)
  // that lands meanwhile must win: the check and the write are therefore ONE
  // locked read-modify-write. A separate read followed by a persist left a
  // window in which a rollback reverted a task while this path still wrote
  // `completed` over it.
  const completedAt = Date.now()
  const saved = await deps.store.mutate((latest) => {
    if (latest.status !== 'active') return latest
    if (latest.tasks.length === 0) return latest
    if (latest.reviewRework !== undefined) return latest
    if (!latest.tasks.every(task => task.status === 'DONE')) return latest
    return {
      ...latest,
      status: 'completed',
      activeTaskIds: [],
      goalBlocked: undefined,
      goalBlockKind: undefined,
      attribution: undefined,
      reviewRework: undefined,
      updatedAt: completedAt,
      completedAt,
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
 * Only a run with NO task already on a no-progress streak earns an extension: a
 * non-zero `stall.streak` means the last audits produced no new change, evidence or
 * command, so growing the budget would just pay for more empty rounds. A run at
 * the fuse limit is paused by the audit itself.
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
    if (reviewedNoGit.reviewRework !== undefined) return reviewedNoGit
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
  if (reviewed.reviewRework !== undefined) return reviewed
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
    ...(review.judgedBy === undefined ? {} : { judgedBy: review.judgedBy }),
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
  if (!review.blocking) {
    if (state.reviewRework === undefined) return state
    // 返工后的重审通过了（或只剩非阻断流程瑕疵）：先把返工修复提交，再清除返工态，
    // 后续任务与收口都从干净的工作区开始，合并也不会丢掉这些修复。
    const rework = state.reviewRework
    const guardDir = guardDirOf(deps)
    const repairing = runningTasks(state)
    const at = Date.now()
    const commitMessage = `guard(${deps.runId}): review ${final ? 'final' : `round-${round}`} rework`
    const commitTaskId = rework.taskIds.at(-1) ?? ''
    const git = await hasGit(deps.cwd)
    if (!git) return await persist(deps, { ...state, reviewRework: undefined, updatedAt: at })
    const rawDirty = await changedPaths(deps.cwd, guardDir)
    const dirty: string[] = []
    for (const path of rawDirty) {
      let unchanged = false
      for (const task of repairing) {
        if (await matchesTaskBaseline(deps.cwd, state.baselineDirty, task.baselineDirty, path)) {
          unchanged = true
          break
        }
      }
      if (!unchanged) dirty.push(path)
    }
    const outside = dirty.filter(path => !repairing.some(task => pathInScope(path, task.scope)))
    const restoreRework = async (detail: string): Promise<GuardState | null> => {
      const defects = [...new Set([...rework.defects, detail])].slice(0, 8)
      return await persist(deps, {
        ...state,
        reviewRework: { ...rework, defects, at: Date.now() },
        updatedAt: Date.now(),
      }, [{ type: 'commit.failed', at: Date.now(), taskId: commitTaskId, message: detail }])
    }
    if (outside.length > 0) {
      const scopes = [...new Set(repairing.flatMap(task => task.scope))]
      const detail = `返工改动超出允许写域：${outside.slice(0, 5).join('、')}`
        + `${outside.length > 5 ? ` 等 ${outside.length} 个文件` : ''}（只允许改：${scopes.join('、') || '（无）'}）`
      const nextAttempt = rework.attempt + 1
      if (nextAttempt <= MILESTONE_REWORK_LIMIT) {
        const defects = [...new Set([...rework.defects, detail])].slice(0, 8)
        const saved = await persist(deps, {
          ...state,
          status: 'active',
          reviewRework: { ...rework, attempt: nextAttempt, defects, at },
          updatedAt: at,
        }, [{
          type: 'review.rework', at, round, ...(final ? { final: true } : {}),
          attempt: nextAttempt, path: review.path, taskIds: rework.taskIds,
        }])
        if (saved === null) return null
        return saved
      }
      const copy = reviewBlockedCopyOf({
        final, round, completed, path: review.path, findings: reviewFindingsOf(review),
        autoReworkAttempts: MILESTONE_REWORK_LIMIT,
      })
      const reason = `${copy.reason}\n${detail}`
      const blocked: GuardState = {
        ...state,
        status: 'blocked',
        goalBlocked: reason,
        goalBlockKind: 'milestone',
        attribution: copy.attribution.kind,
        reviewRework: undefined,
        updatedAt: at,
      }
      const blockedSaved = await persist(deps, blocked, [{
        type: 'run.blocked', at, reason, attribution: copy.attribution.kind,
      }])
      if (blockedSaved === null) return null
      blockGoal(deps, reason)
      return blockedSaved
    }
    const clearedState: GuardState = { ...state, reviewRework: undefined, updatedAt: at }
    const paths = guardDir === '' ? dirty : [...new Set([...dirty, guardDir])]
    const saved = await persist(deps, clearedState)
    if (saved === null) return null
    let sha = ''
    if (paths.length > 0) {
      try {
        const committed = await commitPaths(deps.cwd, paths, commitMessage)
        sha = committed.sha ?? ''
      } catch (error) {
        const detail = `返工改动提交失败：${error instanceof Error ? error.message : 'commit failed'}`
        return await restoreRework(detail)
      }
    }
    await deps.store.appendEvents([{
      type: 'commit.done', at, taskId: commitTaskId, sha, checkpointRef: '',
    }])
    if (guardDir !== '') {
      try {
        await amendPaths(deps.cwd, [guardDir])
      } catch { /* the rework commit already landed; the ledger diff stays visible */ }
    }
    return saved
  }
  // 实现类返工先自动回到主会话，不立刻停给人工。只信任这条审阅链自己的计数：
  // 同一轮（周期/收口分开）连续自动返工超过上限才落回 blocked。
  const priorRework = state.reviewRework !== undefined
    && state.reviewRework.round === round
    && state.reviewRework.final === final
    ? state.reviewRework.attempt
    : 0
  const reworkAttempt = priorRework + 1
  if (reworkAttempt <= MILESTONE_REWORK_LIMIT) {
    const listed = [
      ...(review.adjudicator?.defects ?? []),
      ...review.reviewers.filter(item => item.verdict !== 'pass').flatMap(item => item.defects ?? []),
    ]
    const defects = [...new Set(listed.map(defect => defect.detail.trim()).filter(detail => detail !== ''))].slice(0, 8)
    // 返工写域只属于本次送审的这一批任务，不能放开更早轮次已锁定的任务。
    const taskIds = batch.map(task => task.id)
    const at = Date.now()
    const reworking: GuardState = {
      ...state,
      status: 'active',
      goalBlocked: undefined,
      goalBlockKind: undefined,
      attribution: undefined,
      reviewRework: {
        round,
        final,
        attempt: reworkAttempt,
        reportPath: review.path,
        defects,
        taskIds,
        at,
      },
      updatedAt: at,
    }
    const saved = await persist(deps, reworking, [{
      type: 'review.rework',
      at,
      round,
      ...(final ? { final: true } : {}),
      attempt: reworkAttempt,
      path: review.path,
      taskIds,
    }])
    if (saved === null) return null
    return saved
  }
  const copy = reviewBlockedCopyOf({
    final, round, completed, path: review.path,
    findings: reviewFindingsOf(review),
    autoReworkAttempts: MILESTONE_REWORK_LIMIT,
  })
  const reason = copy.reason
  const blocked: GuardState = {
    ...state,
    status: 'blocked',
    goalBlocked: reason,
    goalBlockKind: 'milestone',
    attribution: copy.attribution.kind,
    reviewRework: undefined,
    updatedAt: Date.now(),
  }
  // Persist FIRST: stopping the host goal is a consequence of a recorded block.
  // If the ledger vanished, there is no block to enforce and the goal must stay
  // untouched instead of being stopped by a write that never happened.
  const blockedSaved = await persist(deps, blocked, [{
    type: 'run.blocked', at: Date.now(), reason, attribution: copy.attribution.kind,
  }])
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
    // 任务自己的 blocked.reason 已经是「发生了什么 + 缺什么 + 下一步」的完整文案；
    // 运行级只点名是哪几条任务，不再复述一遍。
    const detail = first.blocked === undefined ? '原因见 tasks.json' : first.blocked.reason
    return `${blocked.map(task => task.id).join('、')} 已阻塞：${detail}`
  }
  const waiting = state.tasks.filter(task => task.status === 'TODO' && !depsDone(state, task))
  if (waiting.length > 0) {
    return `可执行任务的前置依赖还没完成：${waiting.map(task => task.id).join('、')}。`
      + '下一步：先完成依赖，或改任务表后重新发车'
  }
  return state.tasks.length === 0
    ? '任务表为空。下一步：补一条可执行任务后重新发车'
    : '没有可执行的任务。下一步：检查依赖与任务表后重新发车'
}

/**
 * Reconcile the run with its goal after every audit: complete, blocked, or
 * running. Keeps `goalBlocked` idempotent so a blocked run does not call the
 * host goal again on every turn.
 */
async function settle(deps: LoopDeps, state: GuardState): Promise<GuardState | null> {
  if (state.status !== 'active') return state
  // 自动返工期间不跑下一格、也不重算旧任务的确定性验收；每次回合结束只让同一轮
  // 审阅重新看一遍修复结果。重审通过后再回到正常的任务调度/收口。
  if (state.reviewRework !== undefined) {
    const wasFinal = state.reviewRework.final
    const reviewed = await maybeMilestoneReview(deps, state, wasFinal ? { final: true } : {})
    if (reviewed === null) return null
    if (reviewed.status !== 'active' || reviewed.reviewRework !== undefined) return reviewed
    // 收口验收刚在同一轮通过：不能再走一遍 final review（否则会白调一次
    // 审阅者，还可能因为一次瞬时失败把已经通过的收口退回去）。
    if (wasFinal) {
      const finalized = await finalizeCompletion(deps, reviewed, { finalReviewed: true })
      if (finalized === null) return null
      // finalizeCompletion writes the completed ledger after the rework commit;
      // fold that ledger write into the same commit so HEAD keeps the rework and
      // the worktree is clean for merge/next step.
      const guardDir = guardDirOf(deps)
      if (finalized.status === 'completed' && guardDir !== '' && await hasGit(deps.cwd)) {
        try {
          await amendPaths(deps.cwd, [guardDir])
        } catch { /* the rework commit already landed; the ledger diff stays visible */ }
      }
      return finalized
    }
    const settled = await settle(deps, reviewed)
    if (settled !== null && settled.status === 'completed') {
      const guardDir = guardDirOf(deps)
      if (guardDir !== '' && await hasGit(deps.cwd)) {
        try {
          await amendPaths(deps.cwd, [guardDir])
        } catch { /* the rework commit already landed; the ledger diff stays visible */ }
      }
    }
    return settled
  }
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
    const cleared: GuardState = {
      ...state, goalBlocked: undefined, goalBlockKind: undefined, attribution: undefined, updatedAt: Date.now(),
    }
    return await persist(deps, cleared)
  }
  const firstBlocked = state.tasks.find(task => task.status === 'BLOCKED')
  // 有 BLOCKED 任务时，stuckReason 已经把任务那句（含归因行）逐字带出来；
  // 没有任务行（空任务表 / 依赖未完成）时才由这里补一行归因。
  const attribution = firstBlocked === undefined
    ? stopAttributionOf({ reason: stuckReason(state) }).kind
    : recordedAttributionOf(firstBlocked.blocked)
  const reason = firstBlocked === undefined
    ? `${stuckReason(state)}\n${attributionLineOf(attribution)}`
    : stuckReason(state)
  if (state.goalBlocked === reason) return state
  // Same status the milestone block writes. Leaving the run `active` while its
  // goal was stopped made the card show "in progress + blocked" at once.
  const blocked: GuardState = {
    ...state,
    status: 'blocked',
    goalBlocked: reason,
    goalBlockKind: 'unrunnable',
    attribution,
    updatedAt: Date.now(),
  }
  // Persist FIRST: a host-side block is only honest once the ledger records it.
  // The old order stopped the goal even when the write answered null (a ledger
  // that vanished mid-audit), leaving a dead goal with a live-looking run.
  const blockedSaved = await persist(deps, blocked, [{
    type: 'run.blocked', at: Date.now(), reason, attribution,
  }])
  if (blockedSaved === null) return null
  blockGoal(deps, reason)
  await syncMirror(deps, blockedSaved, `运行暂停：${reason}`)
  return blockedSaved
}

/** Audit every runnable task in this turn's batch (one task unless parallel > 1). */
export async function auditTurn(deps: LoopDeps): Promise<GuardState | null> {
  const initial = await deps.store.readState()
  if (initial === null || initial.status !== 'active') return initial
  if (initial.reviewRework !== undefined) return await finishTurn(deps, initial)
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
  // 最后一格完成时已经跑过审阅；审阅打回进入自动返工或真正阻塞都在这次
  // auditTask 的返回里，同一个 handler 里再 settle 一次会立刻重审、白烧一次
  // 自动返工计数。
  if (state.status !== 'active' || state.reviewRework !== undefined) return state
  return await finishTurn(deps, state)
}

export interface ProgressDecision {
  readonly attempt: Attempt
  /** `null` means "keep going"; otherwise the task blocks with this reason. */
  readonly blockedReason: string | null
  readonly blockedNext: string
}

/** Why a resume was refused, machine-readable so callers never parse prose. */
export type ResumeBlockedCode = 'missing' | 'completed' | 'not-blocked' | 'milestone-pending' | 'spend-limit'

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
  // 花费硬上限不是一句“继续”能解除的：上限还在，继续只会立刻再次停机。
  if (state.goalBlockKind === 'spend-limit') {
    return {
      ok: false,
      code: 'spend-limit',
      reason: '花费超过卡里写的上限：先由发车人提高上限或拆小任务后重新发车，不能直接继续',
    }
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
        attribution: undefined,
        reviewRework: undefined,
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
              // The progress fuse counts CONSECUTIVE empty rounds. A human
              // "继续" is a fresh decision, so the streak has to start over:
              // keeping it re-blocked the run on the very next empty round with
              // the same no-progress reason the human had just cleared.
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
  // 台账已经回到 active / 没有 BLOCKED 行；run.json 必须同时回到 running，
  // 否则卡片会继续拿旧 phase 说这个 run 还没在跑。
  await syncRunPhase(store, next)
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
  copy: StopCopy,
  events: GuardEvent[],
  attempts?: readonly Attempt[],
  mergeOptions?: { readonly base?: GuardState; readonly auditedTaskId?: string },
): Promise<GuardState | null> {
  const blocked: GuardState = {
    ...state,
    tasks: updateTask(state, task.id, {
      status: 'BLOCKED',
      ...(attempts === undefined ? {} : { attempts }),
      blocked: blockedTask(copy),
    }),
    activeTaskIds: state.activeTaskIds.filter(id => id !== task.id),
    updatedAt: Date.now(),
  }
  events.push({
    type: 'task.blocked', at: Date.now(), taskId: task.id, reason: copy.reason, attribution: copy.attribution.kind,
  })
  return await persist(deps, blocked, events, mergeOptions)
}

/**
 * 验收里「点名了一个要产出的文件」的判据：唯一一份在
 * `shared/redline-acceptance-paths`（白名单、两条正则、分词都在那里）。
 *
 * 这里只保留审计这一侧的名字：三个读者（审计、导航、卡片预检）调的是同一份规则，
 * 所以不会再出现「审计说它不是文件、导航却叫它写到仓库根目录」这种两句话。
 */
export { acceptanceFilePathsOf as acceptancePathsOf } from '../../shared/redline-acceptance-paths'

/** The item's first path token; kept for callers that only need one. */
export function acceptancePathOf(item: string): string | undefined {
  return acceptanceFilePathsOf(item)[0]
}

/**
 * 文件里**真的**有内容：至少一个非空白字符。
 *
 * 判定表 R11-b：`size > 0` 只证明字节存在 —— 一行空格、一句占位话都能
 * 过关，所以这里读内容判 /\S/。不存在、是目录、读不动，一律 `false`。
 *
 * 大文件不读全：按块读，见到第一个非空白字符就返回。跨块的多字节字符用
 * `TextDecoder` 的 `stream: true` 拼回来 —— 块边界上的半个字符会被解成 U+FFFD，
 * 那是一个「非空白字符」，会让一个只装了全角空格的证据文件误判成绿。
 */
async function nonEmptyFile(path: string): Promise<boolean> {
  try {
    const info = await stat(path)
    if (!info.isFile()) return false
    const handle = await open(path, 'r')
    try {
      const buffer = Buffer.alloc(64 * 1024)
      const decoder = new TextDecoder('utf-8')
      let position = 0
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
        if (bytesRead === 0) return false
        position += bytesRead
        if (/\S/u.test(decoder.decode(buffer.subarray(0, bytesRead), { stream: true }))) return true
      }
    } finally {
      await handle.close()
    }
  } catch {
    return false
  }
}

/** 一条真实存在的验收证据：给人读的路径 + 文件内容指纹。 */
interface PresentAcceptanceEvidence {
  readonly path: string
  /** SHA-256 内容指纹；读取失败时是稳定占位 `unreadable`（绝不用时钟或随机数）。 */
  readonly fingerprint: string
}

/**
 * 一个证据文件的内容指纹。
 *
 * 为什么必须是内容而不是路径：实验/调优任务会**往同一个验收证据文件里**写入新一轮
 * 的实测数据。只记路径时，这个动作永远不算进展，正常的实验链会被熔断误杀；而
 * 「原地重复写相同内容」必须仍然算没有进展，所以这里读内容算 SHA-256。读不到
 * （与前面的非空检查之间被删/被占用）时回退到一个稳定占位：那既不是新内容，也
 * 不会每轮变成「新指纹」而悄悄续命。
 */
async function contentFingerprintOf(path: string): Promise<string> {
  try {
    return digest(await readFile(path))
  } catch {
    return 'unreadable'
  }
}

/**
 * 验收点名的证据里，磁盘上真实存在且非空的那几条（相对路径 + 内容指纹）。
 *
 * 用于效率熔断的“新证据”信号：探针证据与验收证据都用内容身份。只读，不改任何判定。
 */
async function presentAcceptanceEvidenceOf(
  task: GuardTask,
  runRoot: string,
  cwd: string,
): Promise<PresentAcceptanceEvidence[]> {
  const found = new Map<string, string>()
  for (const item of task.acceptance) {
    for (const ref of acceptanceEvidenceRefsOf(item, task.scope)) {
      for (const candidate of evidenceCandidatesOf(ref, runRoot, cwd)) {
        if (await nonEmptyFile(candidate)) {
          found.set(ref.scopedPath ?? ref.token, await contentFingerprintOf(candidate))
          break
        }
      }
    }
  }
  return [...found]
    .map(([path, fingerprint]) => ({ path, fingerprint }))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
}

/**
 * Check ④: the frozen goal card hash still describes THIS ledger.
 *
 * `create.ts` owns the one hash function (`guardHashOf`), and the raw task table
 * it folded in is stored on the ledger as `taskTable`, so a hand-edited goal,
 * acceptance or discipline line is detected instead of silently becoming the new
 * "frozen" card. A ledger written before `taskTable` existed has no frozen seed
 * to compare against; it is not treated as tampered with.
 *
 * `probeSeed` 是本次审计从 `probes/<任务>.json` 实际读到的定义文本。台账冻结过
 * 探针定义时（`state.probeSeed`），两者必须逐字相同 —— 手改探针文件同样是改冻结
 * 卡。省略它 = 这次没读到定义：对冻结过探针的台账一律判不一致（未知不等于通过）；
 * 没有这个字段的老台账不折不存在的种子，哈希与改动前逐字相同。
 */
export function frozenCardOk(state: GuardState, probeSeed?: string): boolean {
  if (state.taskTable === undefined) return true
  const frozenProbeSeed = state.probeSeed
  if (frozenProbeSeed !== undefined && probeSeed !== frozenProbeSeed) return false
  return guardHashOf({
    goal: state.goal,
    acceptance: state.acceptance,
    discipline: state.discipline,
    tasks: state.taskTable,
    // kind 属于卡片内容，所以它必须在冻结哈希里：台账里被手改的 kind 与卡里写的那份
    // 一不一致，由这一个种子回答。没有声明过 kind 的台账，种子是空串、不参与哈希，
    // 与改动前逐字相同。
    kinds: taskKindSeedOf(state.tasks),
    // 探针定义同理：冻结过就必须与磁盘上的那份逐字相同。
    ...(frozenProbeSeed === undefined ? {} : { probes: frozenProbeSeed }),
  }) === state.goalHash
}

interface ProbeSeedGroup {
  readonly taskId: string
  readonly probes: readonly ProbeDef[]
}

/**
 * 本次审计里 `probes/<任务>.json` 实际是什么：按台账顺序拼成 {@link probeSeedOf} 的
 * 分组，并记下哪条任务的文件形状不对。
 *
 * 读不到（缺失、解析失败）与形状不对的那条任务都按「没有定义」参与种子：它与发车时
 * 冻结的 `state.probeSeed` 不同，冻结卡判定因此不一致 —— 这正是删掉/改坏探针文件
 * 要被抓到的地方。形状不对还会单独记下来，`taskAcceptanceOf` 用更具体的话说清。
 */
async function probeSeedGroupsOfStore(
  store: GuardStore,
  tasks: readonly GuardTask[],
): Promise<{ readonly groups: ProbeSeedGroup[]; readonly malformed: ReadonlySet<string> }> {
  const malformed = new Set<string>()
  const groups = await Promise.all(tasks.map(async (task): Promise<ProbeSeedGroup> => {
    const file = await store.readProbeFileState(task.id).catch(() => null)
    if (file?.kind === 'malformed') malformed.add(task.id)
    return { taskId: task.id, probes: file?.kind === 'ok' ? file.file.probes : [] }
  }))
  return { groups, malformed }
}

/**
 * 冻结种子逐行比对，指出是哪几条任务的探针文件变了。
 *
 * 种子文本每行是 `${taskId}:...`，顺序就是台账顺序。整串比较只能回答「变了」，
 * 而执行者拿到「probes/<任务>.json 被改过」时无从定位 —— 正在跑的 T1 会去查自己
 * 那份完好的文件（review-1 P3-8）。逐行比对不新增字段，也不改冻结哈希。
 */
function probeChangedTaskIdsOf(
  frozenSeed: string,
  groups: readonly ProbeSeedGroup[],
): string[] {
  const frozenByTask = new Map<string, string>()
  for (const line of frozenSeed.split('\n')) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    frozenByTask.set(line.slice(0, colon), line)
  }
  return groups
    .filter(group => probeSeedOf([group]) !== (frozenByTask.get(group.taskId) ?? ''))
    .map(group => group.taskId)
}

export interface TaskAcceptance {
  readonly passed: boolean
  /** The first failed check, in the order `taskAcceptanceOf` tests them. */
  readonly reason: string
  /**
   * 这条打回属于规范清单里的哪一项（键来自 `shared/redline-acceptance-checklist`）。
   *
   * 存在的理由不是记录，而是让「代码新增第七类检查、七份拷贝却还是六项」变成红灯：
   * 新分支想填一个新键，必须先往类型里加；加了类型，漂移 spec 的「恰好六项」与
   * 「六个键各被打回过一次」立刻红。通过的那条判定没有这一位。
   *
   * 多对一是有意的：探针文件形状不对、探针定义读不到，说的都是 ③。
   */
  readonly check?: AcceptanceCheckKey
  /**
   * Concrete items still open (probe ids, acceptance files, or the card hash).
   *
   * 改动路径**不**进这里：`missing` 的读法是「还差这一项，去补上」，而「只写了证据」
   * 与「docs 越界」这两类失败要补的是「改回来」，多改的路径塞进来会让导航叫模型去补
   * 自己刚写完的文件（review-1 P3-6）。那两类失败只给 reason，改法写在文案里。
   */
  readonly missing: readonly string[]
  /**
   * 这条打回只能由发车人处理（改卡重新发车 / 补回探针文件），不交给子会话去补。
   *
   * 三类事实走这一位：冻结卡被改动、探针文件读不到、探针文件形状不对。它们都不是
   * 「这条任务还差点什么」，missing 也因此必须为空 —— 卡不会因为「补一项」变回来，
   * 运行目录里的探针文件也不在子会话允许改的路径里。
   *
   * 名字故意不提「已停」：打回仍走普通落盘，任务还是 IN_PROGRESS，审计会一轮轮
   * 继续跑（子会话每改一次文件，stall 的 streak 还会归零）。要让运行真停，得改
   * supervisor 的 status 语义，那是另一条任务；在那之前，文案只许陈述「这条过不了
   * 验收」，不许承诺停机（review-3 T1）。
   *
   * 打回导航读它来决定「下一步」是说给谁的（review-4 W1）。
   */
  readonly humanOnly?: true
  /** Changed paths outside the declared scope; the accept path needs them. */
  readonly outsideScope: readonly string[]
}

/**
 * 证据目录：`evidence/<主题>/<任务>/` 的落点（`docs/26` 域 A）。
 *
 * 只写这里不算做了任务 —— 它不是代码，也不是产品文档的正式位置。
 */
const EVIDENCE_SCOPE = ['evidence/**'] as const

// `kind:'docs'` 的判定不在这里：唯一那份白名单是 `shared/redline-card-plan` 的
// `isDocsTaskChangeAllowed`（每条改动要么是 `.md` 文档，要么落在 `evidence/` 里）。
// 旧的 `src/**`、`tests/**` 黑名单只挡两层目录，`scripts/**`、`package.json`、
// `demo/**` 这些同样是产品代码的改动会全部放行（review-1 P3-5）。

/**
 * 「改动全在 evidence/ 里」怎么改：按这条任务自己的 kind 说清它该动什么。
 *
 * 文案要求（R1）：必须点名「只改了 evidence/，没有产品改动」。改法必须分叉：非 docs
 * 的任务有两条路（去改代码，或在卡里声明成 docs），已经声明 docs 的任务却只剩一条
 * —— 它越过的是 docs 的白名单，缺的是 .md 文档；再叫它「去声明成 docs」等于叫它去改
 * 一张跑起来就冻结的卡（review-2 新发现 3）。
 */
function noRealChangeReason(changed: readonly string[], task: Pick<GuardTask, 'kind' | 'scope'>): string {
  const head = '只改了 evidence/，没有产品改动（只有证据、没有代码改动）：这次任务的 '
    + String(changed.length) + ' 条改动全在 evidence/ 里。'
  if (taskKindOf(task) === 'docs') {
    return head
      + `这条任务的 kind 就是 'docs'（${TASK_KIND_LABELS.docs}），它越过的是 docs 的白名单：只落了证据、没有 .md 文档。`
      + '怎么改：把文档写成 .md，且落在本任务 scope 里的路径上；只当证据的那份改动删掉，别拿它冒充产出。'
  }
  // 只给「改代码」不给路径，对一张 scope 里根本没有源码、只有一份 .md 的卡是死路：
  // 它既不能改 scope（卡已冻结），也没被告知自己还有哪条路可走。所以把 scope 里
  // 非证据的路径点名出来 —— scope 只有 evidence/ 加一份 .md、验收却只要求 evidence/
  // 的卡正是这种。（交接技能那张基线任务的验收本轮已补上 docs/baseline.md，不再是它。）
  const nonEvidenceScope = task.scope
    .map(entry => normalizeScopePath(entry))
    .filter(entry => entry !== 'evidence' && !entry.startsWith('evidence/'))
    .slice(0, 3)
  const hint = nonEvidenceScope.length === 0
    ? ''
    : `（本任务 scope 里非证据的路径：${nonEvidenceScope.join('、')} —— 把产出落在这些路径上）`
  return head
    + '怎么改：要么去改代码或测试，把真正的产出落在 evidence/ 之外；'
    + `要么在卡里把这条任务声明成 kind:'docs'（${TASK_KIND_LABELS.docs}）——卡跑起来就冻结，改 kind 要发车人改卡并重新发车——把文档写成 .md（例如 docs/…）`
    + hint
}

/** 声明与事实不符（docs 卡动了非文档）：说清是改回 behavior 还是把文档写成 .md。 */
function docsTouchedCodeReason(paths: readonly string[]): string {
  const shown = paths.slice(0, 8).join('、')
  const more = paths.length > 8 ? ` 等 ${String(paths.length)} 条` : ''
  return `声明与事实不符：这条任务写着 kind:'docs'（${TASK_KIND_LABELS.docs}），`
    + `但有 ${String(paths.length)} 条改动不是文档：${shown}${more}。`
    + "怎么改：要么把卡里这条任务的 kind 改回 'behavior'（它动了非文档文件，要按改行为写验收）；"
    + '要么把这些改动挪进 .md 文档，或把证据放进 evidence/（非文档的产物不属于只写文档的任务）。'
}

/**
 * 台账说这条任务声明过探针，但 `probes/<任务>.json` 缺失或解析不了。
 *
 * 零条探针从此不再等于「没有要跑的东西」：`?? []` 会让一个声明过探针的任务在一条
 * 探针都没跑的情况下判绿，而人未必会再点开运行目录看那一眼。
 */
function unreadableProbeDefsReason(taskId: string, missing: readonly string[]): string {
  return `探针定义读不到：台账记着这条任务声明过 ${missing.join('、')}，但 probes/${taskId}.json 缺失或解析不了。`
    + '未知不等于通过。'
    + `怎么改：把 probes/${taskId}.json 补回来（内容与发车时确认的探针定义一致），或重建运行重新发车。`
}

/**
 * 探针文件能解析但形状不对（`probes` 不是数组）：与「读不到」同一处置，不许抛。
 *
 * 为什么单独一句：`probes` 是对象/字符串/数字时，下游的 `filter`/`map` 会直接把审计
 * 打崩，会话拿不到任何打回导航；而「缺失或解析不了」这句话又说不中真正的原因。
 */
function probeFileShapeReason(taskId: string): string {
  return `探针文件形状不对（任务 ${taskId}）：probes/${taskId}.json 能解析，但里面的 probes 不是数组，`
    + '没法当成探针定义来读。未知不等于通过。'
    + `怎么改：把 probes/${taskId}.json 改回发车时确认的那份（probes 是数组），或重建运行重新发车。`
}

/**
 * 探针文件被手改过：探针定义属于冻结卡，改它就等于改卡。
 *
 * `taskIds` 是逐行比对算出来的不一致任务（最多展示 3 条），不再是一句占位符：
 * 改的是兄弟任务的文件时，被审计的那条会误以为自己的文件坏了。
 */
function probeDefsChangedReason(taskIds: readonly string[]): string {
  const shown = taskIds.slice(0, 3)
  const names = shown.join('、')
  const where = shown.length === 0
    ? 'probes/<任务>.json 被改过'
    : taskIds.length > shown.length
      ? `任务 ${names} 等 ${String(taskIds.length)} 条的探针文件被改过`
      : `任务 ${names} 的探针文件被改过`
  return `探针定义与冻结卡不一致：${where}（探针的 id、命令或开关都属于冻结卡内容）。`
    + '冻结卡被改动，这条任务按卡无法通过验收。'
    + '怎么改：把探针文件改回发车时确认的那份后重新发车（或重建运行重新发车）。'
}

/**
 * 冻结卡被改动：goal / acceptance / discipline / 任务表 / kind / 探针定义任一被手改。
 *
 * 这不是「还差哪一项」：64 位哈希塞进 missing，导航会印一句「差这一项：073c…」并叫
 * 模型去补 —— 它补不上，也改不了卡。改法只有一个：把卡改回去，重新发车。
 */
const FROZEN_CARD_CHANGED_REASON = '冻结目标卡哈希已变：冻结卡被改动，这条任务按卡无法通过验收。怎么改：把卡改回冻结时的内容后重新发车（删掉这次运行、重新发车），不要按被改过的卡继续改代码。'

/** 探针还没跑就能下的结论。 */
interface PreProbeRejection {
  readonly reason: string
  /** 打回原因属于哪一项规范检查（见 {@link TaskAcceptance.check}）。 */
  readonly check: AcceptanceCheckKey
}

/**
 * 不必跑探针就能作出的打回（R14-A）。
 *
 * 判定表 F1：冻结卡不一致时这一轮不启动任何探针进程 —— 探针跑完也只会拿到同一条
 * 打回，却白花每条探针的整段超时。`auditTask`（跑探针之前）与 `taskAcceptanceOf`
 * 共用这一个函数，所以「提不提早」不改变结论：同一轮判两次也只可能得到同一条理由。
 *
 * 三条的顺序是有意的：形状坏 → 声明过却读不到 → 冻结哈希。文件存在且能解析时说
 * 「缺失或解析不了」会指错方向；文件被删掉时，哈希会把「读不到」读成「没东西要跑」。
 */
function preProbeRejectionOf(input: {
  readonly state: GuardState
  readonly task: GuardTask
  readonly probes: readonly ProbeDef[]
  readonly probeSeed?: string
  readonly probeFileMalformed?: boolean
  readonly probeChangedTaskIds?: readonly string[]
}): PreProbeRejection | undefined {
  // 形状不对的文件不是「没有探针」：先判红，理由能定位到任务与文件。形状不对的探针
  // 文件在运行目录里，子会话改不到它：这条打回交给发车人（review-4 W1）。
  if (input.probeFileMalformed === true) {
    return { reason: probeFileShapeReason(input.task.id), check: 'probes' }
  }
  // 「台账声明过探针、定义却读不到」= 未知，不是「没有探针可跑」。
  const declaredProbeIds = [...new Set([...input.task.probes, ...input.task.requiredProbes])]
  const loadedProbeIds = new Set(input.probes.map(probe => probe.id))
  const unreadableProbes = declaredProbeIds.filter(id => !loadedProbeIds.has(id))
  if (unreadableProbes.length > 0) {
    // 缺的是运行目录里的 probes/<任务>.json，不是「这条任务还差哪一项」：理由里已经
    // 点名了哪几条探针读不到，missing 必须为空，否则导航会叫子会话「只补上面差这一项」
    // —— 它补不上，只会一直改代码烧到 ATTEMPT_LIMIT（review-4 W1）。
    return { reason: unreadableProbeDefsReason(input.task.id, unreadableProbes), check: 'probes' }
  }
  if (!frozenCardOk(input.state, input.probeSeed)) {
    // 探针文件被改与「卡里其它内容被改」用同一份哈希，但说给执行者的话要能直接动手：
    // 读到的定义与冻结的那份不同，就点名探针，而不是只报一句哈希不一致。
    const probeDefsChanged = input.state.probeSeed !== undefined && input.probeSeed !== input.state.probeSeed
    return {
      reason: probeDefsChanged
        ? probeDefsChangedReason(input.probeChangedTaskIds ?? [])
        : FROZEN_CARD_CHANGED_REASON,
      check: 'frozen-card',
    }
  }
  return undefined
}

/**
 * The six deterministic task-level checks, in one place.
 *
 * The keys, their order and their meaning come from
 * `shared/redline-acceptance-checklist.ts` (the canonical list); this is the
 * self-contained copy an implementer reads. The numbering is the order every
 * reader's copy uses, not the order the branches below happen to run in.
 *
 * ① the changed set stays inside the declared scope (computed by the caller:
 *    sibling/upcoming/rollback exclusions live there), ② every acceptance item
 *    that names a file has one that exists and is non-empty (at least one
 *    non-whitespace character), ③ every configured probe is judged as passing —
 *    the results this audit ran, or the last results carried over on an unchanged
 *    workspace, all exited 0 (a repeat audit does not re-run a heavy probe whose
 *    workspace did not move) — and a task that DECLARED a probe whose definition
 *    cannot be read is red, never probe-free (unknown is not a pass), ④ the
 *    project-level smoke command (when the card declares one) passed in THIS
 *    audit, ⑤ the frozen goal-card hash still matches, probe definitions
 *    included, and ⑥ this task really changed something outside `evidence/` —
 *    and a task declared `kind:'docs'` only changed `.md` documents or files
 *    under `evidence/`. A task that changed NOTHING at all (empty diff) is not
 *    red here: a cleanup or retry that restores a file to HEAD still has to pass,
 *    and the probes plus the acceptance files decide that case.
 */
/**
 * 验收点名的一条证据在磁盘上的候选路径（纯、不读盘）。
 *
 * 写域解析得到的那条路径就查它（裸名指向的正是 `apps/web/app/app-shell.tsx` 这种
 * 写域内文件）；解析不到才回到“运行目录 / 仓库根目录”这两个历史候选。
 * 判定（taskAcceptanceOf）与进度快照（presentAcceptanceEvidenceOf）共用这一份。
 */
function evidenceCandidatesOf(
  ref: { readonly token: string; readonly scopedPath?: string },
  runRoot: string,
  cwd: string,
): string[] {
  return ref.scopedPath === undefined
    ? [join(runRoot, ref.token), join(cwd, ref.token)]
    : [join(cwd, ref.scopedPath)]
}

export async function taskAcceptanceOf(input: {
  readonly cwd: string
  /** The run directory: an acceptance item may also name a file inside it. */
  readonly runRoot: string
  readonly state: GuardState
  readonly task: GuardTask
  readonly probes: readonly ProbeDef[]
  readonly results: Readonly<Record<string, ProbeResult>>
  readonly outsideScope: readonly string[]
  /**
   * 本任务**已经算好**的改动路径（audit 的 `changedInScope`）。
   *
   * 复用而不是在这里再算一次 diff：一次审计里「改了哪些路径」只能有一个答案，
   * 否则 scope 判定、提交清单与这里的证据判定会各说一套（台账目录、兄弟任务、
   * 回滚残留的排除规则也会漂移）。
   */
  readonly changed: readonly string[]
  /**
   * 本次审计从 `probes/<任务>.json` 实际读到的定义文本（{@link probeSeedOf}）。
   *
   * 老台账没有冻结探针定义，忽略它；冻结过的台账省略它 = 判不一致（未知不等于通过）。
   */
  readonly probeSeed?: string
  /**
   * 这条任务的探针文件能解析、但形状不对（`probes` 不是数组）。
   *
   * 形状校验在 `GuardStore.readProbeFileState` 一处完成；这里只接收事实并判红，
   * 绝不把 `TypeError` 冒到审计调用方（review-1 P3-7）。
   */
  readonly probeFileMalformed?: boolean
  /**
   * 与冻结种子逐行比对后不一致的任务 id（含正在审计的这条与兄弟任务）。
   *
   * 种子是运行级事实，但说给执行者的话必须能定位到文件；调用方算好传进来，
   * 判定本身不读盘（review-1 P3-8）。
   */
  readonly probeChangedTaskIds?: readonly string[]
}): Promise<TaskAcceptance> {
  const { cwd, runRoot, state, task, probes, results, outsideScope, changed } = input
  // 探针还没跑就能下的结论：形状坏 / 定义读不到 / 冻结卡不一致。三条判定只有一份
  // （preProbeRejectionOf），审计在跑探针之前也用它（R14-A），所以「提不提早」不会
  // 让同一轮判出两种理由。
  const preProbe = preProbeRejectionOf(input)
  if (preProbe !== undefined) {
    // 这三条都不是「还差哪一项」：missing 必须为空，否则导航会叫子会话去补它补不上的东西。
    return { passed: false, reason: preProbe.reason, check: preProbe.check, missing: [], humanOnly: true, outsideScope }
  }
  if (outsideScope.length > 0) {
    return {
      passed: false,
      reason: `有 ${String(outsideScope.length)} 个改动不在本任务 scope 内`,
      check: 'scope',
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
      check: 'probes',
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
      check: 'smoke',
      missing: ['smoke'],
      outsideScope,
    }
  }
  const missingFiles: string[] = []
  for (const item of task.acceptance) {
    for (const ref of acceptanceEvidenceRefsOf(item, task.scope)) {
      const candidates = evidenceCandidatesOf(ref, runRoot, cwd)
      let ok = false
      for (const candidate of candidates) {
        if (await nonEmptyFile(candidate)) { ok = true; break }
      }
      if (!ok && !missingFiles.includes(ref.token)) missingFiles.push(ref.token)
    }
  }
  if (missingFiles.length > 0) {
    return {
      passed: false,
      // 三种都点到：文件不存在、零字节、以及「只有空格也算没写」——不点名第三种，
      // 被打回的人会以为「我明明建了文件」。
      reason: '验收项对应的证据文件缺失、为空、或只有空白字符',
      check: 'evidence-files',
      missing: missingFiles,
      outsideScope,
    }
  }
  // 「只碰证据」判红 —— 不按 kind 分叉：只写证据的任务（哪怕它声明成 docs）同样
  // 什么都没交付。台账目录本身已经在 `taskPaths` 里排除了，所以「只往 .guard/ 或
  // docs/guard/ 写台账」到不了这里，也冒充不了一处真改动。
  //
  // 边界（有意）：一处也没改的任务不在这里判红。它不是「只碰证据」——没有证据可
  // 伪造——而且既有契约里有它的正当用法：把文件恢复成 HEAD 内容的收尾/重试任务
  // diff 为空，仍必须能通过（既有用例 a DONE retry that restores the same blob，
  // 回滚残留的清账就挂在那次通过上）。空改动时判定权仍归探针与验收文件。
  const changedOutsideEvidence = changed.filter(path => !pathInScope(path, EVIDENCE_SCOPE))
  if (changed.length > 0 && changedOutsideEvidence.length === 0) {
    return {
      passed: false,
      reason: noRealChangeReason(changed, task),
      check: 'real-change',
      // 没有「还没做的项」：要补的是「改回来」（去改代码，或按 docs 白名单把文档写成
      // .md），改法都写在 reason 里。
      missing: [],
      outsideScope,
    }
  }
  // 声明与事实不符：卡片说这条任务只写文档与证据，diff 却动了非文档。判定只有
  // 一份（`isDocsTaskChangeAllowed` 的白名单）：`.md` 文档或 `evidence/` 里的文件
  // 之外的任何路径都算越界 —— 包括 `scripts/**`、`package.json`、`demo/**`。
  if (taskKindOf(task) === 'docs') {
    const notDocs = changed.filter(path => !isDocsTaskChangeAllowed(path))
    if (notDocs.length > 0) {
      return {
        passed: false,
        reason: docsTouchedCodeReason(notDocs),
        check: 'real-change',
        // 同上：这些是「多改」的路径，不是「还差」的项。
        missing: [],
        outsideScope,
      }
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
  // 花费口径在跑任何探针之前读一次：硬上限命中时，这一轮不该再花一分钱。
  // 卡里没写预估/上限、或实际花费读不到，都返回 undefined，台账逐字不变。
  const spend = await spendRoundOf(deps, initial)
  if (spend?.stop !== undefined) {
    const blocked: GuardState = {
      ...initial,
      spend: spend.record,
      status: 'blocked',
      goalBlocked: spend.stop.reason,
      goalBlockKind: 'spend-limit',
      attribution: spend.stop.attribution.kind,
      updatedAt: Date.now(),
    }
    const saved = await persist(deps, blocked, [
      { type: 'run.blocked', at: Date.now(), reason: spend.stop.reason, attribution: spend.stop.attribution.kind },
    ])
    if (saved !== null) blockGoal(deps, spend.stop.reason)
    return saved
  }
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
    ...(spend === undefined ? {} : { spend: spend.record }),
    activeTaskIds: initial.activeTaskIds.includes(task.id) ? initial.activeTaskIds : [...initial.activeTaskIds, task.id],
    tasks: updateTask(initial, task.id, base),
    updatedAt: Date.now(),
  }
  if (starting) {
    events.push({ type: 'task.started', at: Date.now(), taskId: task.id, ...(head === null ? {} : { baseCommit: head }) })
  }
  // 提醒只在第一次跨过 2 倍阈值时记一条事件；台账里的 spend.alert 会继续更新数字。
  if (spend?.alertEvent !== undefined) events.push(spend.alertEvent)
  const cache: AuditCache = {}
  const mergeOptions = { base: initial, auditedTaskId: task.id }
  // 探针文件存在却解析不了、或形状不对也是「定义坏掉」，不是「没有探针」。读取处
  // 已经做完形状校验（`readProbeFileState` 一处），这里只把事实交给判定：解析失败
  // 由「声明过探针却读不到」判红，形状不对由 `probeFileMalformed` 判红，都不抛。
  const probeRead = await probeSeedGroupsOfStore(deps.store, state.tasks)
  const probes = probeRead.groups.find(group => group.taskId === task.id)?.probes ?? []
  // 探针定义属于冻结卡：按磁盘上真实读到的那份重算种子，判定时与发车时冻结的定义
  // 逐字对账（手改或删掉 probes/<任务>.json 都会被这一条抓到）。
  const probeSeed = probeSeedOf(probeRead.groups)
  // 种子是运行级的，但打回理由要能定位：逐行比对出到底是哪几条任务的探针文件变了。
  const probeChangedTaskIds = state.probeSeed === undefined
    ? []
    : probeChangedTaskIdsOf(state.probeSeed, probeRead.groups)
  // R14-A：冻结卡（含探针定义）不一致时，这一轮一条探针都不启动 —— 探针跑完也只会
  // 拿到同一条打回，却白花每条探针的整段超时。判定与 taskAcceptanceOf 是同一个函数，
  // 所以提前判不会给出第二种结论。
  const preProbeRejection = preProbeRejectionOf({
    state,
    task,
    probes,
    probeSeed,
    probeFileMalformed: probeRead.malformed.has(task.id),
    probeChangedTaskIds,
  })
  const light = preProbeRejection === undefined
    ? probes.filter(probe => probe.enabled && probe.weight === 'light')
    : []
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
  // 冻结卡打回的一轮（`preProbeRejection`）**不碰**范围申请：
  //
  // `processScopeRequests` 会在这里就把「可自动批准」的申请落成 approved —— 改任务写域、
  // 记一条 `scope.approved`、把申请文件改写成 approved。而这一轮一条探针都没跑，判定只有
  // 「按卡无法通过」一条：让它改掉运行台账里唯一的真相源，等于用一次「本轮无法判定」的
  // 回合替发车人做了扩域决定。下面两个出口（等待人工批准 / 申请刚批完的空工作区 resume）
  // 同样不能执行 —— 否则这一轮要么被一句「范围变更等待人工批准」抢先挡住，要么静默
  // resume 回去，那条 `humanOnly` 打回一条都不会被记，导航还停在上一轮。
  //
  // 申请文件原样留在盘上：把卡改回去之后，下一轮照常处理它们。
  const scopeOutcome: ScopeOutcome = preProbeRejection === undefined
    ? await processScopeRequests(deps.store, state, base, siblingScopesForScope)
    : { state, events: [], pending: [], approved: [], invalid: [] }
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
    return await blockTask(
      deps, state, currentTask,
      blockedStopCopyOf('范围变更等待人工批准', '在界面上批准或拒绝该请求', ['人工批准或拒绝这份扩域申请']),
      events, undefined, mergeOptions,
    )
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
  if (preProbeRejection === undefined && runHeavy) {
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
  // 冻结卡打回的这一轮同样不跑冒烟命令：它的结论也只有「按卡无法通过」一条。
  if (preProbeRejection === undefined && state.smokeCommand !== undefined && probesPassGreen) {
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
  // 冻结卡打回的这一轮一条探针都没跑：不许把「没跑」写成 unknown 的探针结论，也不许
  // 留下证据文件引用（判定表 F1）。打回本身照旧由下面的 rejected 路径记账。
  state = {
    ...state,
    tasks: updateTask(state, task.id, preProbeRejection === undefined
      ? {
        status: 'IN_PROGRESS',
        probeResults,
        ...(evidenceRefs.length === 0 ? {} : { evidence: [...scopedTask.evidence, ...evidenceRefs].slice(-20) }),
      }
      : { status: 'IN_PROGRESS' }),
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
    changed: changedInScope,
    probeSeed,
    probeFileMalformed: probeRead.malformed.has(task.id),
    probeChangedTaskIds,
  })
  // G2: one narrow, auditable automatic adaptation for EXISTING unit tests, and
  // only when every probe already passes. It widens the task's scope by the
  // test files it actually touched, then re-runs the same deterministic checks.
  let changed = changedInScope
  // 冻结卡打回的一轮（`humanOnly`）**不得**自动扩域：这一轮一条探针都没跑，`results`
  // 会回退到台账里上一次的结论（上面的 `?? prior`），所以 `probesAllPass` 仍可能为真，
  // G2 于是把写域改了、写了审批文件、记了 `scope.auto_approved` —— 一条「本轮无法判定、
  // 只能由发车人处理」的轮次单方面改了运行台账里唯一的真相源（评审 P1-1）。
  // 判定只看这一处前置条件，不动 `decideAutoTestScope` 自己的规则。
  if (acceptance.humanOnly !== true
    && !acceptance.passed
    && acceptance.outsideScope.length > 0
    && state.enforcement === 'enforce') {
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
        // 同一次审计的改动集，外加刚刚自动并入写域的测试文件：重新判一遍不能
        // 换一套 diff，否则「重判通过」可能只是因为这次的改动集变小了。
        changed,
        probeSeed,
        probeFileMalformed: probeRead.malformed.has(task.id),
        probeChangedTaskIds,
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
        blockedStopCopyOf(
          `检查点 tag ${checkpointRef} 已存在`,
          '确认后删除旧 tag，或把任务改成新的 id 再重试',
        ),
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
  // ── efficiency fuse: only a round with NOTHING new counts ───────────────
  // 三类信号的身份必须稳定：改动看内容指纹，证据看内容指纹，命令看
  // “命令 id + 结果”。同一个失败探针重复跑出同样的输出，不是新进展；往同一个验收
  // 证据文件里写进新一轮真实数据是**新进展**（路径相同、内容指纹变了），而原地重复
  // 写相同内容仍然不算。
  const changeHash = diffHash === EMPTY_SCOPE_FINGERPRINT ? undefined : diffHash
  const presentEvidence = await presentAcceptanceEvidenceOf(liveTask, deps.store.root, deps.cwd)
  const evidence = [...new Set([
    ...liveTask.evidence.map(ref => `probe:${ref.probeId ?? ref.id}:${ref.sha256 ?? ref.summary ?? ''}`),
    ...presentEvidence.map(ref => `file:${ref.path}:${ref.fingerprint}`),
  ])].sort()
  const commands = [...new Set([
    ...Object.entries(outcomes)
      .filter((entry): entry is [string, ProbeOutcome] => entry[1] !== undefined)
      .map(([id, outcome]) => `${id}:${outcome.result}`),
    ...(smokeRun === undefined ? [] : [`smoke:${smokeRun.result}`]),
  ])].sort()
  const signals: ProgressSignals = {
    ...(changeHash === undefined ? {} : { changeHash }),
    evidence,
    commands,
  }
  const previous = liveTask.stall
  const previousProgress = previous?.signals === undefined
    ? undefined
    : { signals: previous.signals, streak: previous.streak }
  const progress = nextProgressOf(previousProgress, signals)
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
      lastAcceptance: {
        passed: false,
        reason: acceptance.reason,
        missing: acceptance.missing,
        // 「只能由发车人处理」这一事实带着落盘：导航据此决定下一步是说给子会话还是说给发车人。
        ...(acceptance.humanOnly === true ? { humanOnly: true } : {}),
        at: Date.now(),
      },
      stall: { diffHash, probeHash, streak: progress.streak, at: Date.now(), signals },
    }),
    updatedAt: Date.now(),
  }
  // 阈值按任务类型取（唯一判定在 `progress.ts`）：普通任务 2 轮，实验/调优 4 轮。
  // 文案里的轮数就是真实触发时的连击数，不再写死任何一个数字。
  if (progress.streak >= progressFuseLimitOf(liveTask.kind)) {
    events.push({ type: 'stall.paused', at: Date.now(), diffHash, probeHash, streak: progress.streak })
    return await blockTask(
      deps,
      rejected,
      liveTask,
      progressFuseCopyOf({
        rounds: progress.streak,
        newChange: progress.newChange,
        newEvidence: progress.newEvidence,
        newCommand: progress.newCommand,
        reason: acceptance.reason,
        missing: acceptance.missing,
      }),
      events,
      undefined,
      mergeOptions,
    )
  }
  if (nextAttemptIndex(task) >= ATTEMPT_LIMIT) {
    return await blockTask(
      deps, rejected, liveTask,
      attemptLimitCopyOf({
        limit: ATTEMPT_LIMIT,
        taskId: liveTask.id,
        reason: acceptance.reason,
        missing: acceptance.missing,
      }),
      events, attempts, mergeOptions,
    )
  }
  return await persist(deps, rejected, events, mergeOptions)
}
