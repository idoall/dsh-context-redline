/**
 * One turn-stopping audit: run probes, decide whether to evaluate, and when a
 * task passes, commit its scope, tag a checkpoint and advance the ledger.
 *
 * The loop is deliberately sequential unless the run declared parallelism; the
 * parallel path is only safe because every task's write scope is pairwise
 * disjoint (see `selectBatch`) and each commit names its own paths.
 *
 * Two invariants matter more than any single branch here:
 *   - the ledger is written BEFORE the commit and rolled back to IN_PROGRESS
 *     when the commit or the checkpoint tag fails, so a `DONE` row always has a
 *     matching commit and tag behind it;
 *   - the evaluation offset only advances when the evaluator actually ran, so a
 *     completion declaration can never be silently consumed by a turn that did
 *     not look at it.
 */

import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Attempt, EvidenceRef, GuardEvent, GuardState, GuardTask, ProbeDef, ProbeResult, ProbeSpec, RollbackResidueEntry } from './schema'
import { orderedByCompletion } from './schema'
import { evaluateProgress, evaluateTask, type EvalCandidate, type EvalProbeEvidence } from './evaluator'
import { runVisualWitness } from './visual'
import { checkpointRefOf } from './create'
import {
  changedPaths, changedPathsSince, commitPaths, committedPathsSince, hasGit, hasRef, headBlob, headCommit,
  ignoredScopeExcerpt, ignoredScopeSnapshot, matchesTaskBaseline, pathInScope, resetPaths, revertCommit,
  scopeDiffPieces, scopeDiffStat, scopesOverlap, sortIgnoredScopeByRecency, tagCheckpoint, untrackedPaths,
} from './git'
import { mergeCandidatePaths, notesExcerptOf, notesSnapshot, planEvidence, probeOutputExcerpt, type DeclarationState } from './evidence'
import { isNetworkUse, PROBE_CONCURRENCY, runCommand as runProbeCommand, runProbe, runWithConcurrency, type ProbeOutcome } from './probes'
import { applyAutoTestScope, decideAutoTestScope, processScopeRequests, writeAutoTestScopeAudit } from './scope'
import { acceptanceNeedsVisualEvidence, buildClaimPayload } from './run-location'
import { commentRunIssue, createRunIssue, type MirrorConfig } from './mirror'
import { reviewMilestone } from './milestone'
import type { GuardStore } from './store'
import { goalBudgetLow, goalRounds, nextGoalRounds } from './budget'

/** A task that cannot make progress after this many attempts needs a human. */
export const ATTEMPT_LIMIT = 50
/** Identical failed approaches tolerated twice before the task blocks. */
export const EXEMPTION_LIMIT = 2
/** Consecutive identical failures that trigger the light progress evaluation. */
export const STREAK_LIMIT = 3
/**
 * How many times the progress judge may answer `unverifiable` (it cannot tell
 * spinning from "the evidence never arrived"). Each answer buys one more cycle;
 * after this many the task blocks with a reason that names the blindness.
 */
export const UNVERIFIABLE_LIMIT = 1
/** Consecutive evaluator outages (`unavailable`) tolerated before blocking the task. */
export const EVAL_UNAVAILABLE_LIMIT = 3

/**
 * The fix the block card must name for one evaluator outage.
 *
 * The card used to answer every outage with "check the model configuration,
 * network or output format", which is not actionable when the real cause is a
 * judge whose one-shot JSON call exceeds the per-attempt budget: the operator
 * needs to lower the effort, configure a fallback, or pick a faster model — and
 * then press continue. Kept pure so the copy is testable without a live audit.
 */
export function evaluatorBlockHint(reason: string): { readonly suffix: string; readonly next: string } {
  if (reason.includes('MAX_TOKENS')) {
    return {
      suffix: '；把评估等级降到 High（或配置评估回退）后可继续',
      next: '评估器的推理吃满了输出预算：把「独立评估模型」的等级降到 High，或配置评估回退后点「继续运行」',
    }
  }
  if (reason.includes('超时') || reason.includes('TIMEOUT')) {
    return {
      suffix: '；降低评估等级、配置评估回退或换更快的评估模型后可继续',
      next: '评估调用超时：降低评估等级、配置评估回退或换更快的评估模型后点「继续运行」',
    }
  }
  if (reason.includes('EMPTY_RESPONSE')) {
    return {
      suffix: '；换一个评估模型后可继续',
      next: '该模型对一次性 JSON 评估返回空文本：换一个评估模型后点「继续运行」',
    }
  }
  return { suffix: '', next: '检查模型配置、网络或输出格式后点「继续运行」重试' }
}
/**
 * Consecutive audits with nothing to do before the task blocks.
 *
 * A task whose required probes already pass, whose scope fingerprint has not
 * moved and which declared no new `## 完成声明` is spinning: re-probing it on
 * every turn is how a 256-round goal budget burned in half an hour with zero
 * work done. The streak is reset by ANY real progress, so a task that is being
 * written or debugged never reaches it.
 */
export const IDLE_STALL_LIMIT = 5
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

/** Bounded candidate for the evaluator: recent assistant text and tool names only. */
/** The arguments of one tool call, however the provider serialized them. */
function toolArguments(data: Record<string, unknown>): Record<string, unknown> {
  if (typeof data.arguments === 'string') {
    try {
      const parsed: unknown = JSON.parse(data.arguments)
      return parsed !== null && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
    } catch {
      return {}
    }
  }
  return data.arguments !== null && typeof data.arguments === 'object'
    ? data.arguments as Record<string, unknown>
    : {}
}

/**
 * The path a replayed Antigravity activity writes, when it writes one.
 *
 * The `antigravity` provider exposes the external CLI's tool activity as a
 * single `agy_tool` call whose payload is `{ run, step, tool, input }`; without
 * unwrapping it the evaluator saw no `main_write_paths` at all for such a
 * session even though the CLI had written files.
 */
function agyWritePath(args: Record<string, unknown>): string | undefined {
  const tool = typeof args.tool === 'string' ? args.tool : ''
  if (!/write|edit|patch|create|replace/i.test(tool)) return undefined
  const input = args.input
  if (input === null || typeof input !== 'object') return undefined
  for (const key of ['Path', 'path', 'file_path', 'FilePath', 'TargetFile']) {
    const value = (input as Record<string, unknown>)[key]
    if (typeof value === 'string' && value !== '') return value
  }
  return undefined
}

/**
 * Characters of the assistant summary the evaluator reads.
 *
 * Contract §4.9 caps the evaluator's INITIAL payload at 5–8 KB, and the newest
 * reply is the only part of the summary that states what the task just did.
 * The budget is sized so that reply survives verbatim while older rounds fill
 * whatever is left.
 */
const CANDIDATE_SUMMARY_BUDGET = 1_200
const SUMMARY_SEPARATOR = '\n\n---\n\n'

/** Code points in `text`, so a slice never splits a surrogate pair. */
function codePointsOf(text: string): string[] {
  return Array.from(text)
}

function omittedMark(chars: number): string {
  return `[... 省略前 ${chars} 字 ...]\n`
}

/**
 * Recent assistant prose, newest reply first in the budget.
 *
 * The old `slice(-3).join('\n').slice(0, 4000)` spent the budget from the
 * OLDEST reply forward, so two long replies cut the newest one off entirely —
 * the one turn that states what the task just finished. The newest reply now
 * takes the budget first (its tail, when it is longer than the budget leaves
 * room), and older replies fill what is left.
 */
export function assistantSummaryOf(replies: readonly string[], budget: number = CANDIDATE_SUMMARY_BUDGET): string {
  const kept: string[] = []
  let remaining = budget
  for (let index = replies.length - 1; index >= 0; index -= 1) {
    const reply = replies[index] ?? ''
    if (reply === '') continue
    const separator = kept.length === 0 ? 0 : SUMMARY_SEPARATOR.length
    const room = remaining - separator
    if (room <= 0) break
    const chars = codePointsOf(reply)
    if (chars.length <= room) {
      kept.push(reply)
      remaining -= separator + chars.length
      continue
    }
    // Longer than the space left: keep its TAIL (the conclusion is there) and
    // say how much was cut. The marker counts against the same budget.
    let keep = Math.max(1, room - 28)
    let body = `${omittedMark(chars.length - keep)}${chars.slice(chars.length - keep).join('')}`
    while (codePointsOf(body).length > room && keep > 1) {
      keep -= Math.max(1, codePointsOf(body).length - room)
      body = `${omittedMark(chars.length - keep)}${chars.slice(chars.length - keep).join('')}`
    }
    kept.push(body)
    break
  }
  return kept.reverse().join(SUMMARY_SEPARATOR)
}

const SUBAGENT_COLLAB_TOOLS = new Set(['subagent', 'subagent_fork', 'send_message'])

export async function candidateOf(
  ctx: LoopDeps['ctx'],
  sessionId: string,
  options: { readonly sinceMs?: number } = {},
): Promise<EvalCandidate> {
  const query = ctx.get('sessionQuery') as { readSession?(id: string): Promise<{ readonly events: readonly unknown[] }> } | undefined
  if (typeof query?.readSession !== 'function') return { summary: '', tools: [], writePaths: [], subagents: 0 }
  let allEvents: readonly unknown[] = []
  try { allEvents = (await query.readSession(sessionId)).events } catch { return { summary: '', tools: [], writePaths: [], subagents: 0 } }
  const events = allEvents.slice(-80)
  const assistant: string[] = []
  const tools: string[] = []
  const writePaths: string[] = []
  let subagents = 0
  for (const raw of allEvents) {
    if (raw === null || typeof raw !== 'object') continue
    const event = raw as Record<string, unknown>
    if (event.type !== 'tool/call') continue
    if (options.sinceMs !== undefined && typeof event.time === 'number' && event.time < options.sinceMs) continue
    const data = event.data !== null && typeof event.data === 'object' ? event.data as Record<string, unknown> : {}
    const name = typeof data.name === 'string' ? data.name : ''
    if (SUBAGENT_COLLAB_TOOLS.has(name)) subagents += 1
  }
  for (const raw of events) {
    if (raw === null || typeof raw !== 'object') continue
    const event = raw as Record<string, unknown>
    const data = event.data !== null && typeof event.data === 'object' ? event.data as Record<string, unknown> : {}
    if (event.type === 'assistant/message') {
      const message = data.message !== null && typeof data.message === 'object' ? data.message as Record<string, unknown> : {}
      const content = Array.isArray(message.content) ? message.content : []
      const text = content.flatMap(block => block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'text'
        ? [(block as { text?: unknown }).text].filter((item): item is string => typeof item === 'string')
        : []).join('\n')
      if (text !== '') assistant.push(text)
    }
    if (event.type === 'tool/call') {
      const name = typeof data.name === 'string' ? data.name : ''
      if (name !== '') {
        tools.push(name)
        if (name === 'write' || name === 'edit') {
          const args = toolArguments(data)
          if (typeof args.file_path === 'string') writePaths.push(args.file_path.slice(0, 240))
        } else if (name === 'agy_tool') {
          const path = agyWritePath(toolArguments(data))
          if (path !== undefined) writePaths.push(path.slice(0, 240))
        }
      }
    }
  }
  return {
    summary: assistantSummaryOf(assistant),
    tools: tools.slice(-20),
    writePaths: writePaths.slice(-10),
    subagents,
  }
}

function describeProbeSpec(spec: ProbeSpec): string {
  switch (spec.kind) {
    case 'file_exists': return `file_exists: ${spec.path}`
    case 'file_contains': return `file_contains: ${spec.path} /${spec.pattern}/${spec.flags ?? ''}`
    case 'grep': return `grep: /${spec.pattern}/ in ${spec.paths.join(', ')}`
    case 'number_gte': return spec.source.type === 'file'
      ? `number_gte(${spec.threshold}): file ${spec.source.path}`
      : `number_gte(${spec.threshold}): ${spec.source.cmd} ${spec.source.args.join(' ')}`
    case 'command': return `command: ${spec.cmd}${spec.args.length === 0 ? '' : ` ${spec.args.join(' ')}`}`
    case 'scan': return `scan(${spec.scanKind})${spec.paths === undefined ? '' : `: ${spec.paths.join(', ')}`}`
  }
}

/**
 * Probe evidence plus the deterministic output record.
 *
 * `EvalProbeEvidence` is the contract the judge's prompt describes; the extra
 * fields ride along in the same JSON object (`deterministic_evidence.probes`),
 * so the evaluator can compare two runs of the same probe without a second
 * field in the payload.
 */
interface ProbeEvidenceWithOutput extends EvalProbeEvidence {
  readonly exitCode?: number
  readonly durationMs?: number
  readonly sha256?: string
  readonly outputBytes?: number
  readonly outputExcerpt?: string
}

/** Total bytes of in-scope diff evidence the evaluator receives (contract §4.9 budget). */
const DIFF_EXCERPT_BUDGET = 4_000
/** Share of that budget reserved for tracked diffs; untracked files take the rest. */
const EVIDENCE_TRACKED_SHARE = 0.7
/** Every included file gets at least this much; otherwise one large file can still vanish. */
const EVIDENCE_FLOOR = 600
/** No single file may take more than this, or one large file becomes the whole excerpt. */
const EVIDENCE_CAP = 2_400
/** Gitignored in-scope artifacts (screenshots, logs) get their own, smaller budget. */
const IGNORED_EXCERPT_BUDGET = 1_200
/** Bytes of the notes excerpt the judge reads (the latest declaration, not the history). */
const NOTES_EXCERPT_BYTES = 6_000
/** Bytes of one probe payload the judge reads (its tail carries the verdict). */
const PROBE_EXCERPT_BUDGET = 600
/** Longest path label a candidate list may carry; the tail is what identifies it. */
const CANDIDATE_PATH_LIMIT = 160

/**
 * A path label short enough to keep the bounded lists bounded.
 *
 * Generated-artefact prefixes can be arbitrarily long; the file name at the
 * tail is what identifies the artefact, so the middle is what goes.
 */
function candidatePathOf(path: string): string {
  if (path.length <= CANDIDATE_PATH_LIMIT) return path
  const tail = path.slice(-40)
  return `${path.slice(0, CANDIDATE_PATH_LIMIT - 41)}…${tail}`
}

/**
 * Deterministic probe evidence for the evaluator.
 *
 * Every probe is described by its spec, its verdict AND the shape of its own
 * output. `outputExcerpt` carries the first and last bytes of the payload (a
 * 12 KB test log's `test result:` line is the whole point), while
 * `outputBytes`/`exitCode`/`durationMs`/`sha256` stay present even when stdout
 * is empty: an empty `task.evidence` must never be the reason a judge cannot
 * tell whether the probe ran.
 */
export function probeEvidenceOf(
  probes: readonly ProbeDef[],
  outcomes: Readonly<Record<string, ProbeOutcome | undefined>>,
  durations: Readonly<Record<string, number>> = {},
): ProbeEvidenceWithOutput[] {
  return probes.map((probe) => {
    const outcome = outcomes[probe.id]
    const output = outcome?.output ?? ''
    const outputExcerpt = output === '' ? '' : probeOutputExcerpt(output, PROBE_EXCERPT_BUDGET)
    return {
      id: probe.id,
      weight: probe.weight,
      spec: describeProbeSpec(probe.spec).slice(0, 200),
      result: outcome?.result ?? 'unknown',
      ...(outcome?.detail === undefined || outcome.detail === '' ? {} : { detail: outcome.detail.slice(0, 300) }),
      // Raw size BEFORE clipping: a 30 KB transcript must not read as 8 KB.
      outputBytes: outcome?.outputBytes ?? Buffer.byteLength(output, 'utf8'),
      ...(outcome?.exitCode === undefined ? {} : { exitCode: outcome.exitCode }),
      ...(Object.hasOwn(durations, probe.id) ? { durationMs: durations[probe.id] } : {}),
      ...(outcome?.sha256 === undefined ? {} : { sha256: outcome.sha256 }),
      ...(outputExcerpt === '' ? {} : { outputExcerpt }),
    }
  })
}

/**
 * Assemble the bounded candidate + deterministic evidence the evaluator reads.
 *
 * Without probe definitions, in-scope diff and `notes.md`, the evaluator only
 * sees `{ C1: 'pass' }` and the last three assistant replies, forcing it to
 * answer `insufficient` even when the workspace satisfies every criterion.
 */
async function buildEvalCandidate(
  deps: LoopDeps,
  state: GuardState,
  guardDir: string,
  task: GuardTask,
  probes: readonly ProbeDef[],
  outcomes: Readonly<Record<string, ProbeOutcome | undefined>>,
  durations: Readonly<Record<string, number>>,
  cache?: AuditCache,
): Promise<{
  readonly candidate: EvalCandidate
  readonly imagePaths: readonly string[]
}> {
  const [base, rawChanged, ignored] = await Promise.all([
    candidateOf(deps.ctx, deps.agent.id),
    taskPaths(deps, state, guardDir, task, cache),
    cachedIgnoredScope(deps.cwd, task.scope, guardDir, cache),
  ])
  const probeEvidence = probeEvidenceOf(probes, outcomes, durations)
  const changed = rawChanged
    .filter(path => pathInScope(path, task.scope))
    .sort()
  const ignoredRecent = sortIgnoredScopeByRecency(ignored)
  // Git-visible work first, ignored artifacts after it. Sorting both pools
  // together put `tmp/**` ahead of `x9-sim/**` and the 30-entry cap cut every
  // tracked change — the acceptance evidence — off the list the judge reads.
  // Path labels are clipped so a bounded list cannot spend the payload budget on
  // a generated artefact's directory prefix (see `candidatePathOf`).
  const listedPaths = mergeCandidatePaths(changed, ignoredRecent.map(file => file.path), 30)
    .map(candidatePathOf)
  // Untracked files come from git, not from the text excerpt: a binary (a
  // screenshot) has no excerpt and no `git diff --stat` row, so deriving the
  // list from `pieces` erased it from every deterministic surface at once.
  const priorityText = [task.title, ...task.acceptance, ...task.scope].join('\n')
  const [untracked, pieces, ignoredExcerpt, newestImages] = await Promise.all([
    untrackedPaths(deps.cwd, changed),
    scopeDiffPieces(deps.cwd, task.baseCommit, changed),
    ignoredScopeExcerpt(deps.cwd, ignored, IGNORED_EXCERPT_BUDGET),
    newestFirst(deps.cwd, imagesIn(changed)),
  ])
  // Per-file pieces first: the budget is decided per file (floor + rank + cap),
  // not by clipping one concatenated blob from the front. The old shape let a
  // 10 KB README diff hide `config.rs` for six consecutive evaluations.
  const plan = planEvidence(pieces, {
    total: DIFF_EXCERPT_BUDGET,
    trackedShare: EVIDENCE_TRACKED_SHARE,
    floor: EVIDENCE_FLOOR,
    cap: EVIDENCE_CAP,
    priorityText,
  })
  const diffStat = await scopeDiffStat(deps.cwd, task.baseCommit, changed, untracked)
  const diffExcerpt = [plan.text, ignoredExcerpt].filter(part => part !== '').join('\n\n')
  let notesExcerpt = ''
  if (cache?.notesText !== undefined) {
    if (cache.notesText !== '') {
      notesExcerpt = notesExcerptOf(cache.notesText, { budget: NOTES_EXCERPT_BYTES }).text
    }
  } else {
    try {
      // The declaration sits at the END of notes.md; an over-budget excerpt gives
      // up its head, never its claim (contract §4.8 / §4.9).
      notesExcerpt = notesExcerptOf(await readFile(deps.store.notesPath(task.id), 'utf8'), {
        budget: NOTES_EXCERPT_BYTES,
      }).text
    } catch { /* notes may be absent */ }
  }
  return {
    candidate: {
      ...base,
      probes: probeEvidence,
      changedPaths: listedPaths,
      ...(ignoredRecent.length === 0
        ? {}
        : { ignoredScopePaths: ignoredRecent.slice(0, 30).map(file => `${candidatePathOf(file.path)} (${file.size} B)`) }),
      ...(diffExcerpt === '' ? {} : { diffExcerpt }),
      ...(diffStat === '' ? {} : { diffStat }),
      ...(plan.omitted.length === 0 ? {} : { diffOmitted: plan.omitted }),
      ...(plan.truncated.length === 0 ? {} : { diffTruncated: plan.truncated }),
      ...(notesExcerpt === '' ? {} : { notesExcerpt }),
    },
    // The witness needs real paths (no size suffix, no 30-entry cap). Git-visible
    // changes come first: an ignored, untouched screenshot directory must not
    // crowd out the screenshot this task just rendered — but within each set the
    // newest file wins, or a directory with more than `MAX_IMAGES` screenshots
    // would keep handing the witness the alphabetically first ones.
    imagePaths: imageCandidates(newestImages, ignoredRecent),
  }
}

/**
 * Newest-first order for git-visible candidates.
 *
 * `git status` lists a changed set in path order, which says nothing about when
 * a screenshot was rendered: the witness's five-image budget must go to the
 * newest files, exactly like the gitignored set already does.
 */
async function newestFirst(cwd: string, paths: readonly string[]): Promise<readonly string[]> {
  const stamped = await Promise.all(paths.map(async (path) => {
    try {
      return { path, mtimeMs: (await stat(join(cwd, path))).mtimeMs }
    } catch {
      return { path, mtimeMs: 0 }
    }
  }))
  return stamped
    .sort((left, right) => right.mtimeMs - left.mtimeMs || left.path.localeCompare(right.path))
    .map(entry => entry.path)
}

/**
 * Ordered witness candidates: git-visible changes first, then gitignored files
 * newest-first. Exported so the ordering is pinned without a git fixture.
 */
export function imageCandidates(
  changed: readonly string[],
  ignoredRecent: readonly { readonly path: string }[],
): readonly string[] {
  return [...new Set([
    ...imagesIn(changed),
    ...imagesIn(ignoredRecent.map(file => file.path)),
  ])]
}

/**
 * True when this task's acceptance says a human/model must look at a picture.
 *
 * The words and the negation rules live in `run-location.ts` so the launch
 * pre-flight and this audit cannot drift into two different tables.
 */
export function needsVisualEvidence(task: GuardTask): boolean {
  return acceptanceNeedsVisualEvidence(task.acceptance)
}

/** Image paths among the changed files, in the order the audit collected them. */
function imagesIn(paths: readonly string[]): readonly string[] {
  return paths.filter(path => /\.(png|jpe?g|webp)$/i.test(path))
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

/** Fingerprint of the current task's changed files, used to decide whether to re-evaluate. */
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

async function completionOffset(
  store: GuardStore,
  task: GuardTask,
): Promise<{
  readonly declared: boolean
  readonly notesExtended: boolean
  readonly offset: number
  readonly notesHash: string
  readonly declarationHash: string
  /** The latest `## 完成声明` section itself, for the bounded claim. */
  readonly declaration: string | null
  /** Whether that latest section is a real claim (docs/17 §23.1). */
  readonly declarationState: DeclarationState
  /** The whole file: the claim stores its byte size, never its content. */
  readonly notesText: string
}> {
  try {
    const text = await readFile(store.notesPath(task.id), 'utf8')
    const snapshot = notesSnapshot(text)
    // Content-addressed when the ledger carries hashes: a session that inserts
    // evidence at the top of notes.md moves every offset, which used to re-read
    // audited text or miss the new declaration. The offset fallback keeps
    // ledgers written by the previous build readable.
    const declared = task.lastEvalDeclarationHash === undefined
      ? /##\s*完成声明/.test(text.slice(task.lastEvalOffset ?? 0))
      : snapshot.declarationHash !== '' && snapshot.declarationHash !== task.lastEvalDeclarationHash
    const notesExtended = task.lastEvalNotesHash === undefined
      ? text.slice(task.lastEvalOffset ?? 0).trim().length > 0
      : snapshot.notesHash !== task.lastEvalNotesHash
    return {
      declared, notesExtended, offset: text.length,
      notesHash: snapshot.notesHash, declarationHash: snapshot.declarationHash,
      declaration: snapshot.declaration, declarationState: snapshot.declarationState, notesText: text,
    }
  } catch {
    return {
      declared: false, notesExtended: false, offset: task.lastEvalOffset ?? 0,
      notesHash: '', declarationHash: '', declaration: null, declarationState: 'none', notesText: '',
    }
  }
}

/**
 * Persist the bounded structured claim for the latest declaration.
 *
 * A 31 KB `notes.md` is a log, not a claim: the ledger needs the last claim, the
 * hash that identifies it and the paths/evidence it names, and nothing else. The
 * claim is derived state — the audit keeps going even when it cannot be written.
 */
async function recordClaim(
  deps: LoopDeps,
  state: GuardState,
  task: GuardTask,
  completion: { readonly declared: boolean; readonly declarationHash: string; readonly notesText: string },
  guardDir: string,
  cache?: AuditCache,
): Promise<void> {
  if (!completion.declared || completion.declarationHash === '' || completion.notesText === '') return
  const changed = (await taskPaths(deps, state, guardDir, task, cache))
    .filter(path => pathInScope(path, task.scope))
  const pointers = [
    ...task.probes,
    ...task.evidence.map(item => item.path.split('/').at(-1) ?? item.path),
  ]
  const claim = buildClaimPayload({
    taskId: task.id,
    notesText: completion.notesText,
    changedPaths: changed,
    evidencePointers: pointers,
    updatedAt: Date.now(),
  })
  if (claim === null) return
  await deps.store.writeClaim(task.id, claim)
}

function probeVector(task: GuardTask, results: Readonly<Record<string, ProbeResult>>): Record<string, ProbeResult> {
  const vector: Record<string, ProbeResult> = {}
  for (const id of task.probes) vector[id] = results[id] ?? 'unknown'
  return vector
}

function failedDetails(task: GuardTask, outcomes: Readonly<Record<string, { result: ProbeResult; detail: string } | undefined>>): string {
  return task.probes
    .filter(id => outcomes[id]?.result !== 'pass')
    .map(id => `${id}:${outcomes[id]?.detail ?? 'not run'}`)
    .join('|')
}

function signatureOf(paths: readonly string[], tools: readonly string[], failed: string): string {
  return digest(JSON.stringify({ paths: [...paths].sort(), tools: [...tools].sort(), failed }))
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
 * Only a RUN WITH NO IDLE TASK earns an extension: `idleStreak > 0` means the
 * last audit found nothing to do, so growing the budget would just pay for more
 * spinning. A promise with a full budget and an idle task is left alone — the
 * idle limiter blocks that task instead.
 *
 * Best effort: a host without `edit` keeps its original cap, and the ledger is
 * the authority either way.
 */
async function extendGoalBudget(deps: LoopDeps, state: GuardState): Promise<void> {
  if (state.status !== 'active') return
  if (state.tasks.some(task => (task.idleStreak ?? 0) > 0)) return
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
    if (allDone) {
      await markRunCompleted(deps)
      completeGoal(deps)
      return reviewedNoGit
    }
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
  if (allDone) {
    await markRunCompleted(deps)
    completeGoal(deps)
    return reviewed
  }
  return reviewed
}

/**
 * Every `milestoneEvery` completed tasks, three reviewers plus one adjudicator
 * look at the batch. A `fail` stops the run for a human; `insufficient` is
 * recorded and the run keeps going (nothing is marked done by a review).
 */
async function maybeMilestoneReview(deps: LoopDeps, state: GuardState): Promise<GuardState | null> {
  const every = Math.max(1, state.milestoneEvery)
  const doneTasks = state.tasks.filter(task => task.status === 'DONE')
  const completed = doneTasks.length
  if (completed === 0 || completed % every !== 0) return state
  const round = completed / every
  // Completion order, shared with the rollback path: a duplicated `doneOrder` id
  // ranks by its LAST occurrence and every task appears exactly once, so the batch
  // can neither review the same task twice nor drop a genuinely completed one.
  const batch = orderedByCompletion(state, doneTasks).slice(-every)
  const review = await reviewMilestone(deps.ctx, deps.agent, state, batch, round, deps.store, { cwd: deps.cwd })
  if (review !== null) {
    for (const fallback of review.fallbacks ?? []) {
      await deps.store.appendEvents([{
        type: 'eval.fallback', at: Date.now(), role: 'milestone',
        from: fallback.from, to: fallback.to, code: fallback.code,
      }])
    }
  }
  if (review === null) {
    // No evaluator model: record the skip with its cause instead of pretending it passed.
    await deps.store.appendEvents([{
      type: 'review.milestone', at: Date.now(), round, verdict: 'insufficient', reason: '审阅模型不可用',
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
    ...(review.reason === undefined ? {} : { reason: review.reason }),
  }])
  await syncMirror(
    deps,
    state,
    `里程碑 ${round}：${review.verdict}${review.severity === 'advisory' ? '（非阻断告警）' : ''}（${review.path}）`,
  )
  // Only a BLOCKING outcome may stop the run. When every required probe in the
  // batch passed and the reviewers only cited process/format issues, the report
  // is kept for a human but the tasks and the completion merge stay unlocked
  // (docs/17 §23.3 M1).
  if (!review.blocking) return state
  const reason = `里程碑审阅未通过（第 ${round} 轮）：见 ${review.path}`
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
    const done: GuardState = {
      ...state,
      status: 'completed',
      activeTaskIds: [],
      goalBlocked: undefined,
      goalBlockKind: undefined,
      updatedAt: Date.now(),
    }
    const doneSaved = await persist(deps, done)
    if (doneSaved === null) return null
    // `run.json.phase` must not stay `running` forever once the ledger is done:
    // the card and the cold start both read the phase, and a completed run that
    // still claims to be running is a state nobody can reconcile.
    await markRunCompleted(deps)
    await syncMirror(deps, doneSaved, '全部任务完成')
    completeGoal(deps)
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
  // If a sequential run finished multiple tasks inside one long turn and wrote
  // `## 完成声明` for the next ready task too, drain those declared tasks in
  // order instead of stranding them until later turns.
  if (limit === 1) {
    const maxExtra = state.tasks.length
    for (let step = 0; step < maxExtra; step += 1) {
      const latest = await deps.store.readState()
      if (latest === null) return null
      if (latest.status !== 'active') { state = latest; break }
      const next = selectBatch(latest, 1).at(0)
      if (next === undefined || batch.some(item => item.id === next.id && latest.tasks.find(t => t.id === next.id)?.status !== 'TODO')) break
      const claimed = await completionOffset(deps.store, next)
      if (!claimed.declared) break
      const beforeStatus = next.status
      const audited = await auditTask(deps, next.id, [next.id])
      if (audited === null) return null
      state = audited
      const afterStatus = state.tasks.find(item => item.id === next.id)?.status
      if (afterStatus !== 'DONE' || beforeStatus === 'DONE') break
    }
  }
  return await finishTurn(deps, state)
}

export interface ProgressDecision {
  readonly attempt: Attempt
  /** `null` means "keep going"; otherwise the task blocks with this reason. */
  readonly blockedReason: string | null
  readonly blockedNext: string
}

/**
 * Shared three-strike logic for every kind of failed turn: identical signatures
 * trigger one lightweight progress evaluation, `advancing` buys two exemptions,
 * and the third identical signature after both exemptions blocks the task.
 *
 * Both the probe-failure and the evaluator-failure branches call this, so an
 * evaluator outage cannot silently burn the whole attempt budget.
 */
async function progressDecision(
  deps: LoopDeps,
  state: GuardState,
  task: GuardTask,
  signature: string,
  baseAttempt: Attempt,
  events: GuardEvent[],
): Promise<ProgressDecision> {
  // Count the trailing run of identical signatures, but stop at the last
  // exemption: an `advancing` verdict buys a fresh streak, not a free pass.
  let streak = 1
  for (const item of [...task.attempts].reverse()) {
    if (item.signature !== signature) break
    // `advancing` and `unverifiable` both end the current run: one because the
    // approach changed, the other because the judge could not read the evidence
    // and gets one more cycle to look.
    if (item.progressEval?.verdict === 'advancing' || item.progressEval?.verdict === 'unverifiable') break
    streak += 1
  }
  const exemptions = task.attempts.filter(item => item.signature === signature && item.progressEval?.verdict === 'advancing').length
  let attempt: Attempt = baseAttempt
  let blockedReason: string | null = null
  let blockedNext = '换一种思路，或在界面上补充新方法'
  if (streak < STREAK_LIMIT) return { attempt, blockedReason, blockedNext }
  if (exemptions >= EXEMPTION_LIMIT) {
    return {
      attempt,
      blockedReason: `同一做法已被轻量评估豁免 ${EXEMPTION_LIMIT} 次仍无进展`,
      blockedNext,
    }
  }
  const progress = await evaluateProgress(deps.ctx, deps.agent, state, task, [...task.attempts, baseAttempt])
  // A switched progress judge is a ledger fact too: the verdict below must never
  // look as if the primary model produced it.
  for (const fallback of progress.fallbacks ?? []) {
    events.push({
      type: 'eval.fallback', at: Date.now(), role: 'progress',
      from: fallback.from, to: fallback.to, code: fallback.code,
    })
  }
  if (progress.verdict === 'unknown') {
    // The evaluator itself is unavailable (no model, timeout, unparseable
    // answer). That is exactly the case this budget exists for: without this
    // branch, an outage would repeat the same failure fifty times.
    events.push({ type: 'progress.eval', at: Date.now(), taskId: task.id, verdict: 'unknown', signature, exemptionCount: exemptions })
    return {
      attempt,
      blockedReason: `同一失败重复 ${STREAK_LIMIT} 次且进展评估不可用：${progress.reason}`,
      blockedNext: '检查模型配置 / 网络后重试，或换个思路',
    }
  }
  if (progress.verdict === 'advancing') {
    attempt = { ...baseAttempt, progressEval: { verdict: 'advancing', reason: progress.reason, at: Date.now() } }
    events.push({ type: 'progress.eval', at: Date.now(), taskId: task.id, verdict: 'advancing', signature, exemptionCount: exemptions + 1 })
  } else if (progress.verdict === 'spinning') {
    events.push({ type: 'progress.eval', at: Date.now(), taskId: task.id, verdict: 'spinning', signature, exemptionCount: exemptions })
    blockedReason = `进展评估确认同一思路打转：${progress.reason}`
  } else if (progress.verdict === 'unverifiable') {
    // "I cannot tell" is not "you are spinning". Buy one more cycle, then stop
    // with a reason that names the blindness instead of blaming the session.
    const previous = task.attempts.filter(item => item.progressEval?.verdict === 'unverifiable').length
    events.push({ type: 'progress.eval', at: Date.now(), taskId: task.id, verdict: 'unverifiable', signature, exemptionCount: exemptions })
    if (previous >= UNVERIFIABLE_LIMIT) {
      blockedReason = `进展评估已连续 ${previous + 1} 次无法判断（${progress.reason}），已给过一次补证据的机会`
      blockedNext = '把缺失的证据补进 notes.md 或探针，或换一个评估模型/降低推理等级'
    } else {
      attempt = { ...baseAttempt, progressEval: { verdict: 'unverifiable', reason: progress.reason, at: Date.now() } }
    }
  } else {
    // `scope_blocked` is the only verdict left, but spelling it out keeps the
    // compiler from assuming the branch after `unknown` cannot exist.
    events.push({ type: 'progress.eval', at: Date.now(), taskId: task.id, verdict: 'scope_blocked', signature, exemptionCount: exemptions })
    blockedReason = `卡点在当前 scope 外：${progress.reason}`
    blockedNext = '提交范围变更请求（ScopeChangeRequest），或由用户批准扩范围'
  }
  return { attempt, blockedReason, blockedNext }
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
              evalUnavailableStreak: undefined,
              idleStreak: undefined,
            }
            : { ...task, evalUnavailableStreak: undefined, idleStreak: undefined }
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
      idleStreak: undefined,
    }),
    activeTaskIds: state.activeTaskIds.filter(id => id !== task.id),
    updatedAt: Date.now(),
  }
  events.push({ type: 'task.blocked', at: Date.now(), taskId: task.id, reason })
  return await persist(deps, blocked, events, mergeOptions)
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
    // No runnable task: only a run whose every task is DONE is complete. A run
    // with only BLOCKED tasks is stuck, not finished, and `settle` will stop it.
    if (!initial.tasks.every(item => item.status === 'DONE')) return await settle(deps, initial)
    const done: GuardState = { ...initial, status: 'completed', activeTaskIds: [], updatedAt: Date.now() }
    const saved = await persist(deps, done)
    if (saved === null) return null
    await markRunCompleted(deps)
    completeGoal(deps)
    return saved
  }

  const starting = !initial.activeTaskIds.includes(task.id) && task.status !== 'IN_PROGRESS'
  // `baseCommit` is the commit this task's work is measured FROM, so it is only
  // ever recorded once. Overwriting it on a restart would hide the work done
  // before the block — and, for a task reopened out of DONE, it would move the
  // baseline onto the very commit the rollback just undid, so a later rollback
  // would restore that stale code.
  const head = starting && task.baseCommit === undefined ? await headCommit(deps.cwd) : null
  const base: GuardTask = starting
    ? { ...task, status: 'IN_PROGRESS', idleStreak: undefined, declarationIssue: undefined, ...(head === null ? {} : { baseCommit: head }) }
    : { ...task, status: 'IN_PROGRESS', declarationIssue: undefined }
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
  const completion = await completionOffset(deps.store, task)
  // 0 ms pre-gate (docs/17 §23.1): the latest `## 完成声明` must be a REAL claim
  // before a single probe runs. A template placeholder or a declaration buried
  // under a later `## 阻塞` used to pass the hash check, reach DONE, commit, and
  // only explode in the milestone review — after the task was already "done".
  if (completion.declared && completion.declarationState !== 'real') {
    const issue = completion.declarationState === 'template' ? 'template' : 'blocked'
    events.push({ type: 'declaration.invalid', at: Date.now(), taskId: task.id, reason: issue })
    const gated: GuardState = {
      ...state,
      tasks: updateTask(state, task.id, { status: 'IN_PROGRESS', declarationIssue: issue }),
      updatedAt: Date.now(),
    }
    return await persist(deps, gated, events, mergeOptions)
  }
  const probeFile = await deps.store.readProbeFile(task.id)
  const probes = probeFile?.probes ?? []
  const light = probes.filter(probe => probe.enabled && probe.weight === 'light')
  // Measured per probe, not per batch: `durationMs` is what tells a judge that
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

  cache.notesText = completion.notesText
  // Derived state, written before the (possibly model-backed) evaluation so a
  // judge outage can never make the claim disappear. A failure here must not
  // fail the audit: the ledger remains the only source of truth.
  await recordClaim(deps, state, task, completion, guardDir, cache).catch(() => undefined)
  // After an `insufficient` or `fail` evaluation, adding evidence directly to
  // `notes.md` (without repeating "## 完成声明" or touching code) is a real
  // retry and should re-evaluate instead of idling on probes alone.
  const lastEvalVerdict = task.attempts.at(-1)?.evalVerdict
  const notesRetried = (lastEvalVerdict === 'insufficient' || lastEvalVerdict === 'fail') && completion.notesExtended
  // A session that stopped solely to submit a scope-widening request has not
  // edited any in-scope file yet and has not claimed completion. Once the
  // adjudicator auto-approves that request, persist the widened scope and
  // return immediately instead of running heavy probes + evaluator on an empty
  // workspace and burning an attempt.
  if (scopeOutcome.approved.length > 0 && !completion.declared && !notesRetried) {
    const approvedTask = state.tasks.find(item => item.id === task.id) ?? base
    const scopedChanged = (await taskPaths(deps, state, guardDir, approvedTask, cache))
      .filter(path => pathInScope(path, approvedTask.scope))
    if (scopedChanged.length === 0) {
      const resumed: GuardState = {
        ...state,
        tasks: updateTask(state, task.id, { status: 'IN_PROGRESS', idleStreak: undefined }),
        updatedAt: Date.now(),
      }
      return await persist(deps, resumed, events, mergeOptions)
    }
  }
  const lightAllPass = light.every(probe => outcomes[probe.id]?.result === 'pass')
  // Whether a task has light probes or not, once required probes already pass
  // and the scope fingerprint has not moved (nor was a completion/retry
  // declared), re-running heavy probes on an idle turn is pure wasted latency.
  const priorRequiredPass = task.requiredProbes.every(id => task.probeResults[id]?.result === 'pass')
  const taskForFingerprint = state.tasks.find(item => item.id === task.id) ?? base
  const earlyFingerprint = (light.length === 0 || (lightAllPass && priorRequiredPass))
    ? await scopeFingerprint(deps, state, guardDir, taskForFingerprint, cache)
    : undefined
  const scopeMoved = earlyFingerprint !== undefined && earlyFingerprint !== task.lastEvalScopeHash
  const runHeavy = (light.length === 0 || lightAllPass)
    ? (!priorRequiredPass || scopeMoved || completion.declared || notesRetried)
    : (completion.declared || notesRetried)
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
  const allRequiredPass = task.requiredProbes.every(id => results[id] === 'pass')

  // Evidence for failed or heavy probes only; the list is bounded per task.
  const evidenceRefs: EvidenceRef[] = []
  for (const probe of probes) {
    const outcome = outcomes[probe.id]
    if (outcome === undefined) continue
    if (outcome.result === 'pass' && probe.weight === 'light') continue
    const ref = await recordProbeEvidence(deps, task.id, probe.id, outcome, at)
    if (ref !== undefined) evidenceRefs.push(ref)
  }

  // Point every probe verdict at the evidence file it produced, so the card and
  // the evaluator can both trace a verdict back to an artifact.
  const evidenceByProbe = new Map<string, string>()
  for (const ref of evidenceRefs) if (ref.probeId !== undefined) evidenceByProbe.set(ref.probeId, ref.id)
  const probeResults: Record<string, { result: ProbeResult; at: number; evidenceId?: string }> = {}
  for (const probe of probes) {
    const hadPrior = Object.hasOwn(task.probeResults, probe.id)
    const prior = task.probeResults[probe.id]
    if (outcomes[probe.id] === undefined && hadPrior) {
      // Not re-run this turn: keep the recorded verdict AND its timestamp, so the
      // ledger never claims a probe ran when it did not.
      probeResults[probe.id] = prior
      continue
    }
    const evidenceId = evidenceByProbe.get(probe.id)
    probeResults[probe.id] = { result: results[probe.id] ?? 'unknown', at, ...(evidenceId === undefined ? {} : { evidenceId }) }
  }

  // Merge onto the CURRENT row: `state` already carries what `processScopeRequests`
  // approved (scope, scopeApprovedCount), and spreading the pre-scope snapshot
  // here used to erase an approval the same turn had just written.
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
  // A task that has not started yet still DECLARED its files. An agent that
  // prepares the next task's file in the worktree is not writing out of scope —
  // that path is the next task's business, and its own audit will judge it.
  // Deliberately NOT excused:
  //   - a DONE task's scope (touching finished work is a real violation);
  //   - a task a rollback put back to TODO (`reopenedAt` set);
  //   - a path COMMITTED into `baseCommit..HEAD` for a future task: letting this
  //     task tag above that commit would move the future task's `baseCommit`
  //     past its own file and break its audit and rollback.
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

  if (allRequiredPass) {
    const scopeHash = earlyFingerprint ?? await scopeFingerprint(deps, state, guardDir, liveTask, cache)
    const shouldEvaluate = scopeHash !== task.lastEvalScopeHash || completion.declared || notesRetried
    // Closure of the 0 ms gate for the OTHER real path (P1 review): the main
    // session changed only code and never touched `notes.md`, so the skeleton's
    // template hash still matches `lastEvalDeclarationHash` and `declared` is
    // false. The task must still not reach DONE/commit on a template placeholder
    // — the evaluator run itself is what used to turn that into "done".
    if (shouldEvaluate && completion.declarationState !== 'real' && completion.declarationState !== 'none') {
      const issue = completion.declarationState
      events.push({ type: 'declaration.invalid', at: Date.now(), taskId: task.id, reason: issue })
      const gated: GuardState = {
        ...state,
        tasks: updateTask(state, task.id, {
          status: 'IN_PROGRESS',
          declarationIssue: issue,
          lastEvalAt: Date.now(),
        }),
        updatedAt: Date.now(),
      }
      return await persist(deps, gated, events, mergeOptions)
    }
    // The project smoke command is a deterministic gate: skip it on idle turns
    // only when smoke ALREADY passed for this exact unchanged scope.
    const priorSmokePass = Object.hasOwn(task.probeResults, 'smoke') && task.probeResults.smoke.result === 'pass'
    const shouldRunSmoke = state.smokeCommand !== undefined && (shouldEvaluate || !priorSmokePass)
    if (shouldRunSmoke && state.smokeCommand !== undefined) {
      const smoke = await runSmoke(deps.cwd, state.smokeCommand)
      if (!smoke.ok) {
        events.push({ type: 'probe.run', at: Date.now(), taskId: task.id, probeId: 'smoke', weight: 'heavy', result: 'fail' })
        const signature = digest(`smoke:${smoke.detail}`)
        const baseAttempt: Attempt = {
          index: nextAttemptIndex(task), at: Date.now(), signature,
          failureFingerprint: digest(smoke.detail),
          probeVector: probeVector(task, { ...results, smoke: 'fail' }), evidenceIds: [],
        }
        // The same three-strike rule as a probe failure: a permanently broken
        // smoke command must reach a human after three identical outputs, not
        // after fifty silent attempts.
        const decision = await progressDecision(deps, state, liveTask, signature, baseAttempt, events)
        const attempts = [...task.attempts, decision.attempt].slice(-20)
        const failed: GuardState = {
          ...state,
          tasks: updateTask(state, task.id, {
            attempts, idleStreak: undefined,
            probeResults: { ...probeResults, smoke: { result: 'fail', at: Date.now() } },
          }),
          updatedAt: Date.now(),
        }
        const reason = decision.blockedReason
          ?? (nextAttemptIndex(task) >= ATTEMPT_LIMIT ? `冒烟命令连续失败，已达 ${ATTEMPT_LIMIT} 次上限` : null)
        if (reason !== null) {
          return await blockTask(deps, failed, liveTask, reason, decision.blockedReason === null ? '检查项目是否能编译/自测' : decision.blockedNext, events, attempts, mergeOptions)
        }
        return await persist(deps, failed, events, mergeOptions)
      }
      probeResults.smoke = { result: 'pass', at: Date.now() }
      state = {
        ...state,
        tasks: updateTask(state, task.id, { probeResults }),
      }
    }
    if (shouldEvaluate) {
      const { candidate, imagePaths } = await buildEvalCandidate(deps, state, guardDir, liveTask, probes, outcomes, probeDurations, cache)
      // Visual evidence is observation only: the witness never decides anything.
      // It only runs when this task actually claims visual acceptance or touched
      // a screenshot — a run-level toggle must not turn a pure refactor into a
      // task that can never pass. The requirement only exists when the run
      // enabled the witness: with the toggle off there is no witness to miss.
      const visualRequired = state.visual?.enabled === true && needsVisualEvidence(liveTask)
      const witness = visualRequired || imagePaths.length > 0
        ? await runVisualWitness({
          ctx: deps.ctx,
          cwd: deps.cwd,
          store: deps.store,
          state,
          task: liveTask,
          paths: imagePaths,
          agent: deps.agent,
        })
        : undefined
      if (witness !== undefined) {
        events.push({
          type: 'visual.witness', at: Date.now(), taskId: task.id,
          model: witness.model ?? '',
          images: witness.images,
          result: witness.result,
          findings: witness.result === 'ok' ? witness.findings.length : 0,
          ...(witness.result === 'unavailable' ? { reason: witness.reason } : {}),
          ...(witness.result === 'ok' && witness.artifact !== undefined ? { artifact: witness.artifact } : {}),
        })
      }
      const raw = await evaluateTask(
        deps.ctx,
        deps.agent,
        state,
        liveTask,
        witness === undefined ? candidate : { ...candidate, visualWitness: witness },
        { workspaceRoot: deps.cwd, evidenceRoot: deps.store.root },
      )
      // A visual acceptance criterion with no usable witness evidence must never
      // read as a pass, whatever the model said: the plugin owns this rule.
      const evaluated = visualRequired && raw.verdict === 'pass' && (witness === undefined || witness.result === 'unavailable')
        ? {
          ...raw,
          verdict: 'insufficient' as const,
          reason: `视觉验收缺少可用取证（${witness === undefined ? '未运行视觉取证' : witness.reason}），不能判通过`,
          correction: '补一张能证明验收条目的截图（或用视觉取证模型重新取证）后再评估。',
          nextAction: 'retry' as const,
        }
        : raw
      // A switched judge is a ledger fact: the verdict below must never look as
      // if the primary model produced it.
      for (const fallback of evaluated.fallbacks ?? []) {
        events.push({ type: 'eval.fallback', at: Date.now(), role: 'evaluator', from: fallback.from, to: fallback.to, code: fallback.code })
      }
      if (evaluated.unavailable === true) {
        const streak = (task.evalUnavailableStreak ?? 0) + 1
        const reason = evaluated.reason ?? evaluated.missing.at(0) ?? '评估器不可用'
        events.push({
          type: 'eval.unavailable', at: Date.now(), taskId: task.id, reason,
          model: evaluated.model, latencyMs: evaluated.latencyMs, streak,
        })
        // Outages never consume an attempt and never advance `lastEvalScopeHash`
        // or `lastEvalOffset`, so the next turn retries cleanly on the same state.
        const retrying: GuardState = {
          ...state,
          tasks: updateTask(state, task.id, {
            evalUnavailableStreak: streak,
            lastEvalScopeHash: task.lastEvalScopeHash,
            lastEvalOffset: task.lastEvalOffset,
          }),
          updatedAt: Date.now(),
        }
        if (streak >= EVAL_UNAVAILABLE_LIMIT) {
          // Every outage carries the switch that actually fixes it: a budget
          // problem (MAX_TOKENS) needs a lower effort, a slow judge needs a
          // cheaper / different route, an empty reply needs another model.
          const hint = evaluatorBlockHint(reason)
          return await blockTask(
            deps, retrying, liveTask,
            `评估器连续 ${EVAL_UNAVAILABLE_LIMIT} 次不可用：${reason}${evaluated.model === '' ? '' : `（模型 ${evaluated.model}）`}${hint.suffix}`,
            hint.next,
            events,
          )
        }
        return await persist(deps, retrying, events)
      }
      events.push({
        type: 'eval.done', at: Date.now(), taskId: task.id, verdict: evaluated.verdict,
        model: evaluated.model, latencyMs: evaluated.latencyMs,
        ...(evaluated.reason === undefined ? {} : { reason: evaluated.reason }),
      })
      if (evaluated.goalHashMismatch === true) {
        const cleared: GuardState = {
          ...state,
          tasks: updateTask(state, task.id, { evalUnavailableStreak: undefined, lastEvalAt: Date.now() }),
          updatedAt: Date.now(),
        }
        return await blockTask(
          deps, cleared, liveTask,
          evaluated.reason ?? '目标 hash 不匹配',
          '目标卡被改过或评估器看错了目标；停下来等用户确认',
          events,
        )
      }
      if (evaluated.verdict === 'pass') {
        const changedAll = await taskPaths(deps, state, guardDir, liveTask, cache)
        const committedInRange = liveTask.baseCommit === undefined
          ? new Set<string>()
          : new Set(await committedPathsSince(deps.cwd, liveTask.baseCommit, guardDir, { runId: deps.runId, taskId: task.id }))
        let changed = changedAll.filter(path => pathInScope(path, liveTask.scope))
        const outside = changedAll.filter(withSiblingsExcluded(committedInRange))
        if (outside.length > 0) {
          events.push({ type: 'scope.violation', at: Date.now(), taskId: task.id, paths: outside, enforcement: state.enforcement })
          if (state.enforcement === 'enforce') {
            // G2: one narrow, auditable automatic adaptation for EXISTING unit
            // tests. Every probe must already pass, and one src/config/doc/new
            // path still falls back to the historical hard block.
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
            if (!auto.ok) {
              return await blockTask(
                deps, state, liveTask, 'scope 外改动',
                '回退或把范围变更交给用户批准', events, undefined, mergeOptions,
              )
            }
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
            // The auto-approved files are now part of this task's scope, so the
            // task's own commit must carry them; otherwise the checkpoint would
            // claim a pass while leaving the adaptation uncommitted.
            changed = [...new Set([...changed, ...auto.paths])]
          }
        }
        const allDone = state.tasks.every(item => item.id === task.id || item.status === 'DONE')
        // A workspace that is not a repository has no commit and no tag. Writing
        // the ref name into the ledger there would be a fiction the rollback path
        // then chases (`checkpoint ... does not exist`), so it stays undefined.
        const gitRepo = await cachedHasGit(deps.cwd, cache)
        const checkpointRef = checkpointRefOf(deps.runId, task.id)
        // A tag that already exists (a rolled-back retry, or a hand-made tag)
        // cannot be re-created; refs are unique. Stop and let a human decide
        // instead of writing DONE over a checkpoint that is not ours.
        if (gitRepo && await hasRef(deps.cwd, checkpointRef)) {
          return await blockTask(
            deps, state, liveTask,
            `检查点 tag ${checkpointRef} 已存在`,
            '确认后删除旧 tag，或把任务改成新的 id 再重试',
            events,
          )
        }
        const doneState: GuardState = {
          ...state,
          tasks: updateTask(state, task.id, {
            status: 'DONE',
            ...(gitRepo ? { checkpointRef } : {}),
            // The task's work is committed again, so nothing it left in the
            // worktree still needs to be excluded from a sibling's audit.
            rollbackResidue: undefined,
            evalUnavailableStreak: undefined,
            idleStreak: undefined,
            declarationIssue: undefined,
            lastEval: undefined,
            lastEvalScopeHash: scopeHash, lastEvalAt: Date.now(),
            lastEvalOffset: completion.offset,
            lastEvalNotesHash: completion.notesHash, lastEvalDeclarationHash: completion.declarationHash,
          }),
          activeTaskIds: state.activeTaskIds.filter(id => id !== task.id),
          // Completion order, not table order: a parallel batch finishes out of
          // order and the milestone review must see the tasks that just landed.
          doneOrder: [...(state.doneOrder ?? []).filter(id => id !== task.id), task.id],
          status: allDone ? 'completed' : 'active',
          updatedAt: Date.now(),
        }
        // On a failed commit the evaluation hash must NOT advance: the task still
        // has to re-evaluate (and retry the commit) once the transient failure is
        // gone, even when it declared no completion note.
        const rollbackState: GuardState = {
          ...state,
          tasks: updateTask(state, task.id, {
            status: 'IN_PROGRESS', lastEvalAt: Date.now(), evalUnavailableStreak: undefined, idleStreak: undefined,
          }),
          status: 'active',
          updatedAt: Date.now(),
        }
        events.push({ type: 'task.done', at: Date.now(), taskId: task.id, checkpointRef: gitRepo ? checkpointRef : '' })
        const persisted = await persist(deps, doneState, events, mergeOptions)
        // The ledger vanished between this audit's read and its write: do NOT
        // commit, tag or complete a task the ledger no longer knows about.
        if (persisted === null) return null
        // If a human concurrently rolled back this task mid-audit, honor the rollback and skip commit/tag.
        if (persisted.tasks.find(item => item.id === task.id)?.status !== 'DONE') return persisted
        return await finishTask(deps, persisted, rollbackState, { ...liveTask, checkpointRef }, changed, allDone)
      }
      // State-based signature: omit model phrasing (`correction`) and verdict
      // wobble (`fail` vs `insufficient`), so an unchanged workspace oscillating
      // between non-pass verdicts converges through `progressDecision` instead
      // of resetting the streak forever.
      const vector = probeVector(task, results)
      const signature = digest(JSON.stringify({ kind: 'eval-not-pass', scopeHash, probeVector: vector }))
      const failureDetail = evaluated.reason ?? evaluated.correction
      const baseAttempt: Attempt = {
        index: nextAttemptIndex(task), at: Date.now(), signature,
        ...(failureDetail === '' ? {} : { failureFingerprint: digest(failureDetail) }),
        reason: failureDetail.slice(0, 300),
        missing: evaluated.missing.slice(0, 5).map(item => item.slice(0, 120)),
        probeVector: vector, evalVerdict: evaluated.verdict, evidenceIds: [],
      }
      const decision = await progressDecision(deps, state, liveTask, signature, baseAttempt, events)
      const attempts = [...task.attempts, decision.attempt].slice(-20)
      const failed: GuardState = {
        ...state,
        tasks: updateTask(state, task.id, {
          attempts, evalUnavailableStreak: undefined, idleStreak: undefined,
          lastEvalAt: Date.now(), lastEvalScopeHash: scopeHash,
          lastEvalOffset: completion.offset,
          lastEvalNotesHash: completion.notesHash, lastEvalDeclarationHash: completion.declarationHash,
          // The next turn's anchor shows this verbatim. Without it the session
          // that must fix the gap never learns what the judge was missing, and
          // it can only guess by rewriting prose the judge does not read.
          lastEval: {
            verdict: evaluated.verdict,
            ...(evaluated.reason === undefined || evaluated.reason === '' ? {} : { reason: evaluated.reason }),
            missing: evaluated.missing.slice(0, 10),
            correction: evaluated.correction.slice(0, 300),
            at: Date.now(),
            model: evaluated.model,
          },
        }),
        updatedAt: Date.now(),
      }
      if (decision.blockedReason !== null) {
        return await blockTask(deps, failed, liveTask, decision.blockedReason, decision.blockedNext, events, attempts)
      }
      if (nextAttemptIndex(task) >= ATTEMPT_LIMIT) {
        return await blockTask(deps, failed, liveTask, `单任务尝试达到 ${ATTEMPT_LIMIT} 次上限`, '检查目标与验收是否可执行，或由用户补充新方法', events, attempts)
      }
      return await persist(deps, failed, events)
    }
    // No new scope change and no new declaration: keep the offset untouched so a
    // completion note written before the probes passed is still seen later.
    //
    // This is also the exact definition of an idle turn, so it is counted. The
    // streak only survives while NOTHING moves; every real action elsewhere in
    // this function resets it. At the limit the task blocks with the one
    // instruction that can unblock it, instead of re-probing forever.
    const idleStreak = (task.idleStreak ?? 0) + 1
    if (idleStreak >= IDLE_STALL_LIMIT) {
      const reason = `探针已通过，但连续 ${idleStreak} 轮无代码改动且未新增「## 完成声明」`
      const next = `审查产物后在 ${runLabelOf(deps)}/tasks/${task.id}/notes.md 追加「## 完成声明」（该文件是督导允许主会话写入的例外），然后继续运行`
      return await blockTask(deps, state, liveTask, reason, next, events)
    }
    const stalled: GuardState = {
      ...state,
      tasks: updateTask(state, task.id, { idleStreak }),
      updatedAt: Date.now(),
    }
    return await persist(deps, stalled, events)
  }

  const signature = signatureOf(
    await taskPaths(deps, state, guardDir, liveTask, cache),
    (await candidateOf(deps.ctx, deps.agent.id)).tools,
    failedDetails(task, outcomes),
  )
  const baseAttempt: Attempt = {
    index: nextAttemptIndex(task), at: Date.now(), signature,
    probeVector: probeVector(task, results), evidenceIds: [],
  }
  const decision = await progressDecision(deps, state, liveTask, signature, baseAttempt, events)
  let blockedReason = decision.blockedReason
  let blockedNext = decision.blockedNext
  if (blockedReason === null && nextAttemptIndex(task) >= ATTEMPT_LIMIT) {
    blockedReason = `单任务尝试达到 ${ATTEMPT_LIMIT} 次上限`
    blockedNext = '检查目标与验收是否可执行，或由用户补充新方法'
  }
  const attempts = [...task.attempts, decision.attempt].slice(-20)
  if (blockedReason !== null) {
    return await blockTask(deps, state, liveTask, blockedReason, blockedNext, events, attempts)
  }
  const waiting: GuardState = {
    ...state,
    tasks: updateTask(state, task.id, { ...liveTask, attempts, idleStreak: undefined, lastEvalOffset: task.lastEvalOffset }),
    updatedAt: Date.now(),
  }
  return await persist(deps, waiting, events)
}
