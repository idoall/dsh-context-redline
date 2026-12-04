/**
 * The zero-pollution merge engine (`docs/23` §M4 / `docs/24` W08).
 *
 * A supervised run works on its own branch (`guard/<runId>`). When every task is
 * DONE and the run is completed, the human may merge that branch back into a
 * LOCAL development branch — and this module is the only thing allowed to do it.
 *
 * Why it is written so defensively:
 *
 *   - It is never registered as a model tool and never runs on its own. Both
 *     entry points are called by the plugin's private channel after an explicit
 *     click, and `applyRunMerge` additionally requires `confirm: 'merge'` plus
 *     the token a preview handed out.
 *   - `previewRunMerge` is READ-ONLY. Conflicts are predicted with
 *     `git merge-tree --write-tree`, which only writes objects, never a file or
 *     a ref, so a conflicted preview cannot dirty the user's checkout.
 *   - `applyRunMerge` never checks a branch out of somebody else's directory.
 *     When the target branch IS already checked out somewhere it merges there
 *     (and aborts on any failure, restoring every byte); when it is checked out
 *     NOWHERE it builds the merge commit with `commit-tree` and moves the ref
 *     with a compare-and-swap `update-ref`, so the human's own checkout keeps
 *     its branch and its bytes.
 *   - The command surface is deliberately tiny: `rev-parse`, `rev-list`,
 *     `merge-base`, `status`, `worktree list`, `merge-tree`, `for-each-ref`,
 *     `symbolic-ref`, `config --get` (the remote hint `repoFacts` reads),
 *     `commit-tree`, `update-ref`, `merge --no-ff` and `merge --abort`. No
 *     `push`, no `tag`, no `reset`, no `clean`, no `checkout`, no `branch`, no
 *     `worktree remove` — ever. Every one of them goes through the injectable
 *     runner, so the whitelist spec really sees the whole surface.
 *   - A branch is re-read immediately before a write and every write names the
 *     lock commit id, never the branch name: a moving ref must never merge
 *     commits the human did not review.
 */

import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { stableFingerprint } from '../../redline/manifest'
import { isSafeBaseBranchRef } from '../dsh-worktree'
import {
  isAncestor,
  mergeTreeCheck,
  repoFacts,
  targetBranchCheckout,
  type GitResult,
  type GitRunner,
} from './git'
import { guardDirRelOf, storageModeOf } from './run-location'
import type { GuardEvent } from './schema'
import { GuardStore } from './store'

/** Every structured outcome the merge card can show (and W09 can map to RPC errors). */
export type MergeReasonCode =
  | 'ready'
  | 'already-merged'
  | 'conflict'
  | 'source-dirty'
  | 'target-dirty'
  | 'invalid-target'
  | 'not-completed'
  | 'no-worktree'
  | 'token-mismatch'

export interface MergePreviewInput {
  readonly runRoot: string
  /** The checkout this run works in (`created.path` of the DSH worktree, or the source project). */
  readonly runCwd: string
  /**
   * The SOURCE project that owns this run — the only directory allowed to answer
   * "which repository is this, and which branches may be merged into".
   *
   * The run's checkout is a RUNTIME directory: a live session is moved into it, it
   * can be retargeted at another repository, and asking it which branches exist
   * made the engine accept the FOREIGN repository's default branch as a legal
   * merge target (R7 P1). Omitted means `runCwd`, so every historical call keeps
   * its exact shape and answer; `guard.merge.preview` / `guard.merge.apply` pass
   * the owner they already resolved.
   */
  readonly ownerCwd?: string
  readonly runId: string
  readonly targetBranch: string
  /** Injected for tests and for a host that owns its own process runner. */
  readonly gitRun?: GitRunner
  readonly now?: number
}

export interface MergePreview {
  readonly canMerge: boolean
  readonly reasonCode: MergeReasonCode
  readonly reason?: string
  readonly runId: string
  readonly sourceBranch: string
  readonly sourceHeadSha: string
  readonly targetBranch: string
  readonly targetHeadSha: string
  readonly aheadCount: number
  readonly targetWorktreePath?: string
  readonly conflictFiles: readonly string[]
  readonly dirtyFiles: readonly string[]
  readonly mergeToken: string
  readonly commandPreview: string
}

export interface MergeApplyInput extends MergePreviewInput {
  readonly mergeToken: string
  readonly confirm: 'merge'
}

export type MergeApplyResult =
  | {
    readonly ok: true
    readonly mergeSha: string
    readonly sourceBranch: string
    readonly targetBranch: string
    readonly targetWorktreePath?: string
    /**
     * The target project ships a built `lib/` produced by tsdown, so a merge
     * that only moved source files left the runnable bundle stale. Read-only
     * detection: the engine NEVER runs the build or restarts the host (docs/17
     * §23.4 L4) — the UI turns this flag into the human instruction.
     */
    readonly libRebuildRequired?: boolean
    readonly preview: MergePreview
  }
  | {
    readonly ok: false
    readonly reasonCode: MergeReasonCode
    readonly message: string
    readonly conflictFiles?: readonly string[]
    readonly dirtyFiles?: readonly string[]
  }

/** The only explicit confirmation word the apply entry point accepts. */
const CONFIRMATION: string = 'merge'

/** Merge targets that always count as a development branch when they exist. */
const BASE_MERGE_TARGETS: readonly string[] = ['dev', 'main', 'master']

/**
 * Refuses a target that would merge the run back into its own isolated branch.
 *
 * Exported because the completion card asks the same question as the engine
 * ("is this a guard branch?") and both must answer from ONE literal.
 */
export const GUARD_BRANCH_PREFIX = 'guard/'

/** A 40- or 64-hex commit id is worth handing to `merge-tree`; nothing else is. */
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i

/** Default runner: one real `git` process per argv, bounded output and timeout. */
function realGit(cwd: string, args: readonly string[]): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile('git', [...args], {
      cwd,
      timeout: 30_000,
      maxBuffer: 32 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true' },
    }, (error, stdout, stderr) => {
      const code = error === null
        ? 0
        : typeof (error as { readonly code?: unknown }).code === 'number'
          ? (error as { readonly code: number }).code
          : 1
      resolve({ code, stdout, stderr })
    })
  })
}

// ── preview plumbing ────────────────────────────────────────────────────────

/** Mutable working shape of a preview; the exported one is frozen by `seal`. */
interface Draft {
  canMerge: boolean
  reasonCode: MergeReasonCode
  reason?: string
  sourceBranch: string
  sourceHeadSha: string
  targetHeadSha: string
  aheadCount: number
  targetWorktreePath?: string
  conflictFiles: string[]
  dirtyFiles: string[]
  mergeToken: string
  commandPreview: string
}

function blankDraft(): Draft {
  return {
    canMerge: false,
    // The first gate is always "is this run even finished?", so a draft that
    // stops before that reads as `not-completed` rather than as a fake blocker.
    reasonCode: 'not-completed',
    sourceBranch: '',
    sourceHeadSha: '',
    targetHeadSha: '',
    aheadCount: 0,
    conflictFiles: [],
    dirtyFiles: [],
    mergeToken: '',
    commandPreview: '',
  }
}

function seal(draft: Draft, input: MergePreviewInput): MergePreview {
  return {
    canMerge: draft.canMerge,
    reasonCode: draft.reasonCode,
    ...(draft.reason === undefined ? {} : { reason: draft.reason }),
    runId: input.runId,
    sourceBranch: draft.sourceBranch,
    sourceHeadSha: draft.sourceHeadSha,
    targetBranch: input.targetBranch,
    targetHeadSha: draft.targetHeadSha,
    aheadCount: draft.aheadCount,
    ...(draft.targetWorktreePath === undefined ? {} : { targetWorktreePath: draft.targetWorktreePath }),
    conflictFiles: [...draft.conflictFiles],
    dirtyFiles: [...draft.dirtyFiles],
    mergeToken: draft.mergeToken,
    commandPreview: draft.commandPreview,
  }
}

/**
 * Paths from `git status --porcelain=v1 -z`, rename/copy pairs included.
 *
 * A rename arrives as TWO NUL-separated records (destination first), and the
 * source record must be consumed even when it is irrelevant, or the next entry
 * would be parsed as a status line.
 */
function statusPaths(stdout: string): string[] {
  const entries = stdout.split('\u0000').filter(entry => entry !== '')
  const paths: string[] = []
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index] ?? ''
    if (entry.length < 4) continue
    const status = entry.slice(0, 2)
    const path = entry.slice(3)
    paths.push(path)
    if (status.includes('R') || status.includes('C')) {
      const source = entries[++index]
      if (typeof source === 'string' && source !== '') paths.push(source)
    }
  }
  return [...new Set(paths)]
}

/** One strict dirty scan: a failed `git status` is a FAILURE, not "clean". */
interface DirtyScan {
  readonly ok: boolean
  readonly paths: readonly string[]
  readonly stderr: string
  readonly code: number
}

/**
 * The dirty paths of one checkout, fail-CLOSED.
 *
 * `changedPaths()` (git.ts) answers `[]` when `git status` fails, which is right
 * for its callers ("could not read" must not fail a turn) and catastrophic here:
 * a held `index.lock`, an unreadable index or a permission error would read as a
 * clean tree and let the merge through. The merge engine therefore keeps its own
 * strict scan and refuses on exit != 0. `guardDir` is the run's own ledger
 * directory, which is never the task's work.
 */
async function dirtyPathsStrict(exec: GitRunner, cwd: string, guardDir = ''): Promise<DirtyScan> {
  const result = await exec(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  if (result.code !== 0) {
    return { ok: false, paths: [], stderr: result.stderr.trim(), code: result.code }
  }
  const all = statusPaths(result.stdout)
  const paths = guardDir === ''
    ? all
    : all.filter(path => path !== guardDir && !path.startsWith(`${guardDir}/`))
  return { ok: true, paths, stderr: '', code: 0 }
}

/** The sentence a failed strict scan reports; it must carry git's own words. */
function dirtyFailureText(label: string, scan: DirtyScan): string {
  const detail = scan.stderr === '' ? 'git printed nothing on stderr' : scan.stderr
  return `${label} git status failed (exit ${scan.code}): ${detail}`
}

/** In-progress operations that make a checkout an unsafe merge target. */
const IN_PROGRESS_MARKERS: readonly { readonly file: string; readonly label: string }[] = [
  { file: 'MERGE_HEAD', label: 'merge' },
  { file: 'REBASE_HEAD', label: 'rebase' },
  { file: 'CHERRY_PICK_HEAD', label: 'cherry-pick' },
]

/** Name of the operation the target checkout is in the middle of, if any. */
async function inProgressAt(exec: GitRunner, cwd: string): Promise<string | undefined> {
  for (const marker of IN_PROGRESS_MARKERS) {
    const result = await exec(cwd, ['rev-parse', '--git-path', marker.file])
    const path = result.stdout.trim()
    if (result.code !== 0 || path === '') continue
    if (existsSync(isAbsolute(path) ? path : resolve(cwd, path))) return marker.label
  }
  return undefined
}

/** `realpath`, falling back to the given spelling when the path is gone. */
async function canonicalPath(path: string): Promise<string> {
  try {
    return await realpath(path)
  } catch {
    return path
  }
}

/** The five frozen values a merge token covers. */
function tokenOf(sourceBranch: string, sourceHeadSha: string, targetBranch: string, targetHeadSha: string, runId: string): string {
  return stableFingerprint(JSON.stringify({ runId, sourceBranch, sourceHeadSha, targetBranch, targetHeadSha }))
}

// ── preview ─────────────────────────────────────────────────────────────────

/**
 * Everything the confirmation dialog needs, and nothing that writes.
 *
 * The gates run in the order `docs/23` §M4 declares them, and the first one that
 * fails decides the `reasonCode`; a later gate is never evaluated on a state an
 * earlier gate already refused.
 */
export async function previewRunMerge(input: MergePreviewInput): Promise<MergePreview> {
  const draft = blankDraft()
  const store = new GuardStore(input.runRoot)
  const stop = (reasonCode: MergeReasonCode, reason: string, extra: Partial<Draft> = {}): MergePreview =>
    seal({ ...draft, ...extra, canMerge: false, reasonCode, reason }, input)

  // 1. The ledger must be this run's, or there is nothing to merge.
  const state = await store.readState()
  const meta = await store.readMeta()
  if (state === null || meta === null) {
    return stop('not-completed', 'the run ledger (tasks.json / run.json) is missing, so there is nothing to merge')
  }
  if (state.runId !== input.runId || meta.runId !== input.runId) {
    return stop('not-completed', `the ledger belongs to a different run, not ${input.runId}`)
  }

  // 2. Completed means: status completed AND phase completed AND every task DONE.
  const unfinished = state.tasks.filter(task => task.status !== 'DONE').map(task => `${task.id}:${task.status}`)
  if (state.status !== 'completed') {
    return stop('not-completed', `the run is ${state.status}, not completed`)
  }
  if (meta.phase !== 'completed') {
    return stop('not-completed', `the run phase is ${meta.phase}, not completed`)
  }
  if (state.tasks.length === 0) {
    return stop('not-completed', 'the run has no tasks, so completion cannot be proven')
  }
  if (unfinished.length > 0) {
    return stop('not-completed', `tasks are not DONE yet: ${unfinished.join(', ')}`)
  }

  // 3. Only an isolated worktree run has a branch to merge back.
  const declaredBranch = state.worktree.branch
  if (!state.worktree.enabled) {
    return stop('no-worktree', 'this run did not use an isolated worktree, so there is no branch to merge')
  }
  if (typeof declaredBranch !== 'string' || declaredBranch === '') {
    return stop('no-worktree', 'the run records a worktree but no branch name, so there is nothing to merge')
  }
  const sourceBranch = declaredBranch
  draft.sourceBranch = sourceBranch

  // 4. The target must be a real, safe, different LOCAL branch of THIS repo.
  const targetBranch = input.targetBranch
  const exec = input.gitRun ?? realGit
  // Which repository this is, and which branch plays "default", is a question for
  // the OWNER project. The checkout below may only answer about commits it holds
  // (the run branch, the target ref, the merge tree) — those are facts of the
  // directory the merge physically happens in. Reading them the other way round
  // let a run whose checkout had been swapped for another repository offer that
  // repository's branches as merge targets (R7 P1).
  const facts = await repoFacts(input.ownerCwd ?? input.runCwd, exec)
  // The branch the run was STARTED from is a legal target too (`docs/23` §4.2):
  // a run opened from `release/x` must be mergeable back into it, and a custom
  // base is not in the historical candidate list. Only a WELL-FORMED value joins
  // the set — the same three refusals below are re-applied here so a hand-edited
  // ledger can never widen the allowlist through `originBranch` alone. Local
  // existence is still proved by the `rev-parse --verify` gate further down.
  const originBranch = state.worktree.originBranch
  const originAllowed = typeof originBranch === 'string'
    && isSafeBaseBranchRef(originBranch)
    && originBranch !== sourceBranch
    && !originBranch.startsWith(GUARD_BRANCH_PREFIX)
  const allowed = new Set<string>([
    ...BASE_MERGE_TARGETS,
    ...(facts.defaultBranch === undefined ? [] : [facts.defaultBranch]),
    ...(originAllowed ? [originBranch] : []),
  ])
  if (!isSafeBaseBranchRef(targetBranch)) {
    return stop('invalid-target', `"${input.targetBranch}" is not a usable local branch name`)
  }
  if (targetBranch === sourceBranch) {
    return stop('invalid-target', 'the target branch is the run branch itself')
  }
  if (targetBranch.startsWith(GUARD_BRANCH_PREFIX)) {
    return stop('invalid-target', 'a guard branch is never a merge target')
  }
  if (!allowed.has(targetBranch)) {
    return stop('invalid-target', `"${targetBranch}" is not one of ${[...allowed].join(', ')}`)
  }
  const targetRef = await exec(input.runCwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${targetBranch}`])
  if (targetRef.code !== 0) {
    return stop('invalid-target', `the local branch refs/heads/${targetBranch} does not exist`)
  }

  // 5. The run checkout must hold no uncommitted work, or the merge would leave
  //    it behind and the branch would silently miss part of the task.
  const sourceScan = await dirtyPathsStrict(exec, input.runCwd, guardDirRelOf(storageModeOf(meta), input.runId))
  if (!sourceScan.ok) {
    return stop('source-dirty', dirtyFailureText('the run checkout cannot be inspected:', sourceScan))
  }
  if (sourceScan.paths.length > 0) {
    return stop('source-dirty', `the run checkout has uncommitted changes: ${sourceScan.paths.join(', ')}`, {
      dirtyFiles: [...sourceScan.paths],
    })
  }

  // 6. Both refs, resolved to immutable ids.
  const sourceRev = await exec(input.runCwd, ['rev-parse', `refs/heads/${sourceBranch}`])
  const sourceHeadSha = sourceRev.stdout.trim()
  if (sourceRev.code !== 0 || !COMMIT_ID.test(sourceHeadSha)) {
    return stop('invalid-target', `the run branch refs/heads/${sourceBranch} does not exist`)
  }
  const targetRev = await exec(input.runCwd, ['rev-parse', `refs/heads/${targetBranch}`])
  const targetHeadSha = targetRev.stdout.trim()
  if (targetRev.code !== 0 || !COMMIT_ID.test(targetHeadSha)) {
    return stop('invalid-target', `the target branch refs/heads/${targetBranch} has no commit`)
  }
  draft.sourceHeadSha = sourceHeadSha
  draft.targetHeadSha = targetHeadSha

  // The token freezes exactly the pair a human looked at. It is computed as soon
  // as both ids are known — BEFORE the readiness gates — so that a preview that
  // already failed can still hand `applyRunMerge` a token to compare: apply then
  // reports the real blocker (`conflict`, `target-dirty`, …) instead of a vague
  // "preview again", while a pair that MOVED between preview and apply gets the
  // unambiguous `token-mismatch`.
  draft.mergeToken = tokenOf(sourceBranch, sourceHeadSha, targetBranch, targetHeadSha, input.runId)

  // 7. Nothing to merge when the source is already contained in the target.
  const counted = await exec(input.runCwd, ['rev-list', '--count', `${targetHeadSha}..${sourceHeadSha}`])
  draft.aheadCount = counted.code === 0 ? Number.parseInt(counted.stdout.trim(), 10) || 0 : 0
  if (draft.aheadCount === 0 || await isAncestor(input.runCwd, sourceHeadSha, targetHeadSha, exec)) {
    return stop('already-merged', `${sourceBranch} has no commit that ${targetBranch} does not already have`)
  }

  // 8. Where is the target checked out? That decides branch A or branch B.
  const checkout = await targetBranchCheckout(input.runCwd, targetBranch, exec)
  if (checkout !== null) {
    const path = await canonicalPath(checkout.path)
    draft.targetWorktreePath = path
    const dirty = await dirtyPathsStrict(exec, checkout.path)
    if (!dirty.ok) {
      return stop('target-dirty', dirtyFailureText(`the checkout of ${targetBranch} cannot be inspected:`, dirty),
        { dirtyFiles: [] })
    }
    if (dirty.paths.length > 0) {
      return stop('target-dirty', `the checkout of ${targetBranch} has uncommitted changes: ${dirty.paths.join(', ')}`, {
        dirtyFiles: [...dirty.paths],
      })
    }
    const operation = await inProgressAt(exec, checkout.path)
    if (operation !== undefined) {
      return stop('target-dirty', `the checkout of ${targetBranch} is in the middle of a ${operation}`)
    }
    if (checkout.head !== targetHeadSha) {
      return stop('target-dirty', `the checkout of ${targetBranch} is not at refs/heads/${targetBranch}`)
    }
  }

  // 9. Zero-write conflict pre-check. `merge-tree --write-tree` only adds objects.
  const check = await mergeTreeCheck(input.runCwd, targetHeadSha, sourceHeadSha, exec)
  if (check.code === 1 && (check.treeSha !== undefined || check.conflictFiles.length > 0)) {
    return stop('conflict', `merging ${sourceBranch} into ${targetBranch} conflicts in ${check.conflictFiles.join(', ')}`, {
      conflictFiles: [...check.conflictFiles],
    })
  }
  if (check.code !== 0) {
    // `merge-tree` also exits 1 when a commit cannot be read (empty stdout, no
    // paths). That is NOT a conflict, and it is certainly not a merge: report
    // git's own words and stay away from every write command.
    return stop('conflict', check.stderr.trim() === '' ? `the merge pre-check failed (exit ${check.code})` : check.stderr.trim(), {
      conflictFiles: [...check.conflictFiles],
    })
  }

  // 10. Ready: the exact command a human could also paste into a terminal.
  draft.commandPreview = draft.targetWorktreePath === undefined
    ? `git checkout ${targetBranch} && git merge --no-ff ${sourceBranch}`
    : `git -C "${draft.targetWorktreePath}" merge --no-ff ${sourceBranch}`
  draft.canMerge = true
  draft.reasonCode = 'ready'
  return seal(draft, input)
}

// ── serial merge lock ───────────────────────────────────────────────────────

/** One gate per common git directory; every apply in this process queues on it. */
const MERGE_LOCKS = new Map<string, Promise<void>>()

/**
 * Serialize every merge attempt against the SAME repository.
 *
 * Two plugin tabs (or the same run opened twice) must not race `.git/index` or
 * the target ref. Entries are intentionally never deleted: the map is keyed by
 * a repository's common git dir, so it stays tiny, and dropping a key while a
 * waiter still holds it would let a third caller start a parallel chain.
 *
 * Exported for W09, which registers `guard.merge.apply` around the same lock.
 */
export async function withRepoMergeLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const normalized = key.replace(/\/+$/, '')
  const previous = MERGE_LOCKS.get(normalized) ?? Promise.resolve()
  let release: () => void = () => {}
  const gate = new Promise<void>((resolveGate) => { release = resolveGate })
  const tail = previous.then(() => gate, () => gate)
  MERGE_LOCKS.set(normalized, tail)
  await previous.then(() => undefined, () => undefined)
  try {
    return await task()
  } finally {
    release()
  }
}

/** The repository's common git dir, made absolute and symlink-free. */
async function commonGitDirOf(exec: GitRunner, cwd: string): Promise<string> {
  const result = await exec(cwd, ['rev-parse', '--git-common-dir'])
  const raw = result.stdout.trim()
  if (result.code !== 0 || raw === '') return cwd
  return await canonicalPath(isAbsolute(raw) ? raw : resolve(cwd, raw))
}

// ── apply ───────────────────────────────────────────────────────────────────

/** What a failed merge says when git itself explains nothing usable. */
function failureText(result: GitResult): string {
  const stderr = result.stderr.trim()
  return stderr === '' ? `git exited ${result.code}` : stderr
}

/**
 * Read-only: does this project build `lib/` with tsdown?
 *
 * Any unreadable/malformed package.json, a missing `lib/`, or a different build
 * tool answers `false`, because a wrong reminder is worse than none. The caller
 * decides WHERE this runs; this helper never executes anything.
 */
function libRebuildRequiredAt(root: string | undefined): boolean {
  if (root === undefined || root === '') return false
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      readonly scripts?: Record<string, unknown>
    }
    const build = pkg.scripts?.build
    if (typeof build !== 'string' || !build.includes('tsdown')) return false
    return statSync(join(root, 'lib')).isDirectory()
  } catch {
    return false
  }
}

/**
 * Perform the merge a human just confirmed.
 *
 * Order matters and is not negotiable: refuse without confirmation (no git call
 * at all), take the repository lock, re-validate EVERYTHING inside the lock,
 * compare the token, and only then write. Any write failure rolls the checkout
 * back to the exact bytes it had, and the target ref is only moved through a
 * compare-and-swap so a concurrent update aborts the merge instead of losing it.
 */
export async function applyRunMerge(input: MergeApplyInput): Promise<MergeApplyResult> {
  if (input.confirm !== CONFIRMATION) {
    return { ok: false, reasonCode: 'token-mismatch', message: 'merge needs an explicit confirmation' }
  }
  if (input.mergeToken.trim() === '') {
    return { ok: false, reasonCode: 'token-mismatch', message: 'merge needs a preview token' }
  }

  const exec = input.gitRun ?? realGit
  const lockKey = await commonGitDirOf(exec, input.runCwd)

  return await withRepoMergeLock(lockKey, async () => {
    // Lock-internal full re-validation: the human looked at a preview, and every
    // branch may have moved while the dialog was open (TOCTOU).
    const next = await previewRunMerge(input)
    // A preview that got as far as both commit ids hands out a token, so a
    // different token means the pair moved: that is exactly the case this check
    // exists for. A preview stopped EARLIER (no ledger, unfinished run, illegal
    // target, dirty run checkout) never froze a pair, and its own reason is the
    // actionable one, so it falls through to the report below.
    if (next.mergeToken !== '' && next.mergeToken !== input.mergeToken) {
      return { ok: false, reasonCode: 'token-mismatch', message: 'the branches moved since the preview; preview again' }
    }
    if (!next.canMerge) {
      return {
        ok: false,
        reasonCode: next.reasonCode,
        message: next.reason ?? `the merge is not allowed: ${next.reasonCode}`,
        conflictFiles: next.conflictFiles,
        dirtyFiles: next.dirtyFiles,
      }
    }

    const store = new GuardStore(input.runRoot)
    // The ledger is only VERIFIED here; it is not the snapshot the audit writes
    // back. Merging takes seconds, and a driver can record a `goalBlocked` (or a
    // runtime model switch) meanwhile — writing a stale copy would erase it.
    if (await store.readState() === null) {
      return { ok: false, reasonCode: 'not-completed', message: 'the run ledger disappeared; nothing was merged' }
    }

    const at = input.now ?? Date.now()
    const message = `merge(guard): ${next.sourceBranch} into ${next.targetBranch} (run ${next.runId})`
    const targetWorktreePath = next.targetWorktreePath

    /**
     * Refuse when the run branch no longer points at the reviewed commit.
     *
     * A branch NAME is a moving reference. `next.sourceHeadSha` is the commit the
     * human reviewed, so it is re-read THE LAST THING before a write and every
     * write below names that commit id, never the branch: a commit pushed onto
     * `guard/<runId>` in the meantime is refused instead of merged unreviewed.
     */
    const sourceMoved = async (): Promise<{ ok: false; reasonCode: MergeReasonCode; message: string } | null> => {
      const sourceRef = await exec(input.runCwd, ['rev-parse', `refs/heads/${next.sourceBranch}`])
      if (sourceRef.code === 0 && sourceRef.stdout.trim() === next.sourceHeadSha) return null
      return {
        ok: false,
        reasonCode: 'token-mismatch',
        message: `refs/heads/${next.sourceBranch} moved since the preview; preview again`,
      }
    }

    let mergeSha: string
    if (targetWorktreePath === undefined) {
      // Branch B: the target is checked out NOWHERE. Build the merge commit from
      // the tree `merge-tree` already computed and move the ref with a CAS. No
      // `checkout` anywhere, so the human's own checkout keeps its branch.
      const check = await mergeTreeCheck(input.runCwd, next.targetHeadSha, next.sourceHeadSha, exec)
      if (check.code !== 0 || check.treeSha === undefined) {
        return {
          ok: false,
          reasonCode: 'conflict',
          message: check.stderr.trim() === '' ? 'the merge-tree pre-check produced no tree' : check.stderr.trim(),
          conflictFiles: check.conflictFiles,
        }
      }
      const movedSource = await sourceMoved()
      if (movedSource !== null) return movedSource
      const commit = await exec(input.runCwd, ['commit-tree', check.treeSha, '-p', next.targetHeadSha, '-p', next.sourceHeadSha, '-m', message])
      mergeSha = commit.stdout.trim()
      if (commit.code !== 0 || mergeSha === '') {
        return { ok: false, reasonCode: 'conflict', message: `git commit-tree failed: ${failureText(commit)}` }
      }
      const moved = await exec(input.runCwd, ['update-ref', `refs/heads/${next.targetBranch}`, mergeSha, next.targetHeadSha])
      if (moved.code !== 0) {
        return { ok: false, reasonCode: 'token-mismatch', message: 'the target ref moved during the merge' }
      }
    } else {
      // Branch A: the target is checked out in a clean worktree. The re-preview
      // already proved it clean, but a process outside this plugin can still
      // commit there between that check and the merge; a merge onto a moved
      // checkout would land on commits the human never reviewed, so its HEAD is
      // compared once more — inside the lock, before any write.
      const headBefore = await exec(targetWorktreePath, ['rev-parse', 'HEAD'])
      if (headBefore.code !== 0 || headBefore.stdout.trim() !== next.targetHeadSha) {
        return { ok: false, reasonCode: 'token-mismatch', message: 'the target checkout moved since the preview; preview again' }
      }
      // …and the source is re-read here too: the two readings above are the last
      // moments a caller can still walk away with zero writes.
      const movedSource = await sourceMoved()
      if (movedSource !== null) return movedSource
      // Merge there and, on ANY failure (a hook, a race), abort and prove the
      // bytes came back.
      const merged = await exec(targetWorktreePath, ['merge', '--no-ff', '--no-edit', '-m', message, next.sourceHeadSha])
      if (merged.code !== 0) {
        const aborted = await exec(targetWorktreePath, ['merge', '--abort'])
        // "Restored clean" is a fact about the checkout, not about the text a
        // command happened to print: an exit code says whether `status` and
        // `rev-parse` even answered. A failing `git status` returns an EMPTY
        // stdout, which used to read as "no residue" — the one case where the
        // human must be told the checkout could not be proven clean.
        const statusResult = await exec(targetWorktreePath, ['status', '--porcelain'])
        const residue = statusResult.stdout.trim()
        const headResult = await exec(targetWorktreePath, ['rev-parse', 'HEAD'])
        const head = headResult.stdout.trim()
        if (statusResult.code !== 0 || residue !== ''
          || headResult.code !== 0 || head !== next.targetHeadSha) {
          // Both diagnoses, not just the verdict: which command answered and what
          // it said. `status exit 128` plus `fatal: unable to read index` is what
          // tells the human which index is broken; a bare "could not be restored
          // clean" leaves them with a checkout they cannot reason about.
          const statusReason = statusResult.stderr.trim() === ''
            ? ''
            : ` (${statusResult.stderr.trim()})`
          const headReason = headResult.stderr.trim() === ''
            ? ''
            : ` (${headResult.stderr.trim()})`
          // An exit code alone cannot describe a completed read: `HEAD exit 0` with
          // a commit that is not the target one is exactly the "abort landed
          // somewhere else" case, and it used to read like a clean restore. Naming
          // the commit that is really checked out (next to the expected one) is
          // what lets the human compare it with `git log` without guessing.
          const headFact = headResult.code === 0
            ? ` (HEAD ${head === '' ? '(unreadable)' : head}, expected ${next.targetHeadSha})`
            : ''
          return {
            ok: false,
            reasonCode: 'conflict',
            message: 'git merge failed and the checkout could not be restored clean: '
              + `git status exit ${statusResult.code}${statusReason}; `
              + `HEAD exit ${headResult.code}${headReason}${headFact}; `
              + `residue ${residue === '' ? '(clean)' : residue}; `
              + `abort exit ${aborted.code}; merge: ${failureText(merged)}`,
            conflictFiles: next.conflictFiles,
          }
        }
        return {
          ok: false,
          reasonCode: 'conflict',
          message: `git merge failed and the checkout was restored: ${failureText(merged)}`,
          conflictFiles: next.conflictFiles,
        }
      }
      const head = await exec(targetWorktreePath, ['rev-parse', 'HEAD'])
      mergeSha = head.stdout.trim()
      if (head.code !== 0 || mergeSha === '') {
        return { ok: false, reasonCode: 'conflict', message: 'the merge finished but its commit could not be read' }
      }
    }

    // The human builds `lib/` in the repository that owns the run. Also check
    // the target checkout (when the branch is checked out elsewhere) and the run
    // checkout as fallbacks; any positive answer is a real stale-bundle risk.
    // Detection stays read-only.
    const libRebuildRequired = libRebuildRequiredAt(input.ownerCwd)
      || libRebuildRequiredAt(targetWorktreePath)
      || libRebuildRequiredAt(input.runCwd)

    // Audit only a merge that really happened: `tasks.json` is the source of
    // truth and `state.jsonl` is append-only, so the record goes to both.
    const merged = {
      from: next.sourceBranch,
      fromSha: next.sourceHeadSha,
      to: next.targetBranch,
      toSha: next.targetHeadSha,
      mergeSha,
      at,
      ...(targetWorktreePath === undefined ? {} : { targetWorktreePath }),
      ...(libRebuildRequired ? { libRebuildRequired: true } : {}),
    }
    const event: GuardEvent = {
      type: 'run.merged',
      at,
      from: merged.from,
      fromSha: merged.fromSha,
      to: merged.to,
      toSha: merged.toSha,
      mergeSha,
      ...(targetWorktreePath === undefined ? {} : { targetWorktreePath }),
      ...(libRebuildRequired ? { libRebuildRequired: true } : {}),
    }
    // Read-modify-write under the store's own lock: `merged` is built from the
    // CURRENT ledger, so a concurrent write survives this audit instead of being
    // overwritten by a snapshot taken before the merge.
    const written = await store.mutate(current => ({
      state: { ...current, merged, updatedAt: at },
      events: [event],
    }))
    if (written === null) {
      // The merge really happened, but its ledger is gone: report the honest
      // "not completed" instead of an unaudited success.
      return { ok: false, reasonCode: 'not-completed', message: 'the merge succeeded but the run ledger disappeared; the merge is not audited' }
    }

    return {
      ok: true,
      mergeSha,
      sourceBranch: next.sourceBranch,
      targetBranch: next.targetBranch,
      ...(targetWorktreePath === undefined ? {} : { targetWorktreePath }),
      ...(libRebuildRequired ? { libRebuildRequired: true } : {}),
      preview: next,
    }
  })
}
