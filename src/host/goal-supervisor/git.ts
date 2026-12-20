/**
 * Small, explicit git surface for the supervisor.
 *
 * The plugin only ever touches the paths the current task declared (plus its
 * own `docs/guard/<run-id>/` records); it never switches branches, never resets
 * the whole worktree, and treats a missing git repository as "no checkpoints".
 */

import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { normalizeScopePath, pathInScope, staticPrefix } from '../../shared/redline-scope'
import { isSafeBaseBranchRef } from '../dsh-worktree'
import { warmupWorktree } from '../worktree-warmup'
import { sanitizeRefSegment } from './run-id'

export interface GitResult {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

const GIT_TIMEOUT_MS = 30_000

function nonInteractiveGitEnv(base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...(base ?? process.env),
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: 'true',
    LC_ALL: 'C',
  }
}

function run(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile('git', [...args], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
      env: nonInteractiveGitEnv(env),
    }, (error, stdout, stderr) => {
      const code = error === null
        ? 0
        : typeof (error as { code?: unknown }).code === 'number'
          ? (error as { code: number }).code
          : 1
      resolve({ code, stdout, stderr })
    })
  })
}

/**
 * True when `cwd` is inside a git work tree.
 *
 * `runner` lets a caller route the probe through its own recorder; the default
 * stays this module's `run`, so every existing call is unchanged.
 */
export async function hasGit(cwd: string, runner?: GitRunner): Promise<boolean> {
  const exec = runner ?? run
  const result = await exec(cwd, ['rev-parse', '--is-inside-work-tree'])
  return result.code === 0 && result.stdout.trim() === 'true'
}

/** Current commit, or `null` for a repository without any commit yet. */
export async function headCommit(cwd: string): Promise<string | null> {
  const result = await run(cwd, ['rev-parse', 'HEAD'])
  return result.code === 0 ? result.stdout.trim() : null
}

/**
 * Resolved `git rev-parse --git-common-dir` of one directory, or `null`.
 *
 * "Same repository" is not a string comparison of paths. The main checkout and
 * every linked worktree of one repository share ONE common git directory, while
 * two unrelated repositories never do — so resolving that answer is the cheapest
 * POSITIVE proof that a directory is still a checkout of the repository the
 * caller already knows about.
 *
 * git may answer relatively (`./.git` in the main checkout, or a path named by
 * the worktree's own `.git` file), so the answer is resolved against `cwd` and
 * then `realpath`ed: `/var/…` and `/private/var/…` are one directory on macOS,
 * and a caller comparing spellings would otherwise call one repository two.
 *
 * A non-zero exit, an empty answer and any throw are all `null`: "not provable"
 * is never allowed to become "yes".
 */
export async function gitCommonDir(cwd: string, runner?: GitRunner): Promise<string | null> {
  const exec = runner ?? run
  try {
    const result = await exec(cwd, ['rev-parse', '--git-common-dir'])
    if (result.code !== 0) return null
    const out = result.stdout.trim()
    if (out === '') return null
    return await realpath(resolve(cwd, out))
  } catch {
    return null
  }
}

/**
 * The three answers {@link checkoutUsability} may give about one directory.
 *
 * Declared next to the probe (not in the channel) because three callers share it
 * — `anchor.start`, the session controller's Step 4 reuse test and the merge
 * pre-flight — and two different verdicts for one damaged directory was the
 * defect: the pre-flight promised a dispatch the start then refused.
 */
export type CheckoutUsability = 'ok' | 'missing' | 'foreign'

/**
 * Whether `checkout` is still the usable checkout a DSH run promised.
 *
 *   · `'ok'`      — a real directory, a git checkout, and the SAME repository as
 *                   `ownerCwd` (the run's own repository).
 *   · `'missing'` — gone, not a directory, no longer a git checkout, or the two
 *                   repositories cannot be proven equal.
 *   · `'foreign'` — a real git checkout of a DIFFERENT repository: the run's path
 *                   was replaced (typically a retargeted symlink), which is a
 *                   repair the human can still perform, and never the same thing
 *                   as "somebody else owns the branch".
 *
 * `stat` alone is not enough on purpose. It FOLLOWS symlinks, so a link to a
 * scratch directory satisfied every "the checkout is still there" question while
 * the session was about to be moved into a directory with no git, no scope audit
 * and no checkpoint — and a link to somebody else's checkout satisfied the
 * weaker "it is a git checkout" test that the DSH branch used to accept.
 *
 * The check order is the contract: existence, then "is a checkout", and only then
 * the repository identity, so each failure answers the most concrete diagnosis.
 */
export async function checkoutUsability(ownerCwd: string, checkout: string): Promise<CheckoutUsability> {
  let resolved: string
  try {
    resolved = await realpath(checkout)
    if (!(await stat(resolved)).isDirectory()) return 'missing'
  } catch {
    return 'missing'
  }
  // A directory without `.git` is not a checkout at all: for a run that promised
  // one it is exactly as unusable as a deleted directory.
  try {
    await access(join(resolved, '.git'))
  } catch {
    return 'missing'
  }
  const own = await gitCommonDir(resolved)
  const owner = await gitCommonDir(ownerCwd)
  if (own === null || owner === null) return 'missing'
  return own === owner ? 'ok' : 'foreign'
}

/** True when the path belongs to the run's own ledger directory. */
/**
 * True for a path inside the run's own ledger directory.
 *
 * Exported because EVERY change reader must exclude that prefix: the ledger's own
 * churn is not the task's work, and a second copy of this rule would let one
 * reader quietly count `TASKS.md` (or a ledger-side artifact) as evidence.
 */
export function inGuardDir(path: string, guardDir: string): boolean {
  return path === guardDir || path.startsWith(`${guardDir}/`)
}

/** Supported merge targets, in the order the confirmation card offers them. */
const MERGE_TARGET_CANDIDATES: readonly string[] = ['dev', 'main', 'master']

/** Branches the base-branch picker pins above the alphabetical remainder. */
const LOCAL_BRANCH_PIN_ORDER: readonly string[] = ['dev', 'main', 'master']

/** Upper bound on the branch list handed to the client dialog. */
const LOCAL_BRANCH_LIMIT = 50

// #region w07-readonly-probes
// `docs/23` §M3-1 and `docs/24` W07. Everything below is READ-ONLY: it may only
// run `git worktree list`, `for-each-ref`, `rev-parse`, `merge-tree`, `status`,
// `config`, `symbolic-ref`, `rev-list` and `merge-base`. The self-audit spec
// scans this block and fails on any other subcommand, so the delimiters are
// functional, not decoration.

/**
 * One git invocation, injectable so a caller (or a spec) can observe every argv
 * the module would run. The default is this module's own `run`.
 */
export type GitRunner = (cwd: string, args: readonly string[]) => Promise<GitResult>

/** One `git worktree list` record. */
export interface WorktreeEntry {
  readonly path: string
  readonly head?: string
  /** The raw refname, prefix included (`refs/heads/dev`). */
  readonly branch?: string
  readonly bare?: boolean
  readonly detached?: boolean
}

/** Writable working shape of {@link WorktreeEntry}. */
interface MutableWorktreeEntry {
  path: string
  head?: string
  branch?: string
  bare?: boolean
  detached?: boolean
}

function parseWorktreeRecords(stdout: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = []
  let current: MutableWorktreeEntry | null = null
  const flush = (): void => {
    if (current === null) return
    entries.push(current)
    current = null
  }
  // `-z` separates the FIELDS of one record with NUL and terminates each RECORD
  // with an extra NUL, so an empty token is a record boundary. Splitting on `\n`
  // instead yields a single giant record: the first path swallows every other
  // worktree and the checked-out-branch map comes back empty.
  for (const token of stdout.split('\u0000')) {
    if (token === '') {
      flush()
      continue
    }
    if (token.startsWith('worktree ')) {
      flush()
      current = { path: token.slice('worktree '.length) }
      continue
    }
    if (current === null) continue
    if (token.startsWith('HEAD ')) {
      current.head = token.slice('HEAD '.length)
      continue
    }
    if (token.startsWith('branch ')) {
      current.branch = token.slice('branch '.length)
      continue
    }
    if (token === 'bare') current.bare = true
    else if (token === 'detached') current.detached = true
  }
  flush()
  return entries
}

/**
 * Every worktree this repository has, main checkout included.
 *
 * A directory that is not a repository, a failing command and an empty answer
 * all yield `[]`: the dialog degrades to "not checked out anywhere" instead of
 * failing to render.
 */
export async function worktreeList(cwd: string, runner?: GitRunner): Promise<readonly WorktreeEntry[]> {
  const exec = runner ?? run
  const result = await exec(cwd, ['worktree', 'list', '--porcelain', '-z'])
  if (result.code !== 0) return []
  return parseWorktreeRecords(result.stdout)
}

/**
 * The worktree that has `branch` checked out, or `null` when none has.
 *
 * The branch name is validated BEFORE anything is spawned: it ends up in an
 * argv array, so an unvalidated `--force` would be argument injection and an
 * unvalidated `a b` would split into two arguments.
 */
export async function targetBranchCheckout(
  cwd: string,
  branch: string,
  runner?: GitRunner,
): Promise<{ readonly path: string; readonly head: string } | null> {
  if (!isSafeBaseBranchRef(branch)) return null
  const exec = runner ?? run
  const wanted = `refs/heads/${branch}`
  const entries = await worktreeList(cwd, exec)
  const entry = entries.find(candidate => candidate.branch === wanted)
  if (entry === undefined) return null
  if (entry.head !== undefined && entry.head !== '') return { path: entry.path, head: entry.head }
  const resolved = await exec(cwd, ['rev-parse', wanted])
  const head = resolved.code === 0 ? resolved.stdout.trim() : ''
  return head === '' ? null : { path: entry.path, head }
}

/** Result of the zero-write conflict pre-check. */
export interface MergeTreeResult {
  readonly code: number
  /** Exit 0/1: the first stdout line (the toplevel tree OID); `undefined` otherwise. */
  readonly treeSha?: string
  /** Exit 1: the conflicting paths, de-duplicated and sorted; never prose. */
  readonly conflictFiles: readonly string[]
  readonly stderr: string
}

/** A 40- or 64-hex object id is a commit id; anything else is not worth a spawn. */
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i

function conflictFilesOf(lines: readonly string[]): string[] {
  const files = new Set<string>()
  for (const line of lines.slice(1)) {
    const trimmed = line.trim()
    // `merge-tree` ends the path list with ONE BLANK LINE and only then prints
    // its narration (`Auto-merging f.txt`, `CONFLICT (content): …`). Reading
    // past that blank line reported git's own prose as a conflicting file.
    if (trimmed === '') break
    files.add(trimmed)
  }
  return [...files].sort((left, right) => left.localeCompare(right))
}

/**
 * `git merge-tree --write-tree` against two commits: the disk stays untouched.
 *
 * The exit code is git's own. Both commit ids are validated first because they
 * are handed to git verbatim.
 */
export async function mergeTreeCheck(
  cwd: string,
  targetSha: string,
  sourceSha: string,
  runner?: GitRunner,
): Promise<MergeTreeResult> {
  if (!COMMIT_ID.test(targetSha) || !COMMIT_ID.test(sourceSha)) {
    return { code: 128, treeSha: undefined, conflictFiles: [], stderr: 'invalid commit id' }
  }
  const exec = runner ?? run
  const result = await exec(cwd, ['merge-tree', '--write-tree', '--name-only', targetSha, sourceSha])
  const lines = result.stdout.split('\n')
  const first = (lines[0] ?? '').trim()
  const treeSha = first !== '' && (result.code === 0 || result.code === 1) ? first : undefined
  const conflictFiles = result.code === 1 ? conflictFilesOf(lines) : []
  return { code: result.code, treeSha, conflictFiles, stderr: result.stderr }
}

/** Writable working shape for {@link repoFacts}; the exported one is readonly. */
interface MutableRepoFacts {
  isGit: boolean
  branch?: string
  defaultBranch?: string
  remoteKind?: 'gitlab' | 'github' | 'other'
  remoteHost?: string
  localBranches?: readonly string[]
  mergeTargets?: readonly { readonly branch: string; readonly checkedOutAt?: string }[]
  dirty?: boolean
  dirtyFiles?: readonly string[]
}

function linesOf(text: string): string[] {
  return text.split('\n').map(line => line.trim()).filter(line => line !== '')
}

/**
 * Local branch names for the base-branch picker, capped for the client.
 *
 * Pinned first, in this order: the checked-out branch, then `dev`/`main`/
 * `master`. A plain refname sort buries `dev` in the middle of a repository with
 * many `feat/…` branches, which is exactly the branch the dialog is opened for.
 */
async function localBranchNames(
  cwd: string,
  current: string | undefined,
  runner?: GitRunner,
): Promise<readonly string[]> {
  const exec = runner ?? run
  const refs = await exec(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/'])
  if (refs.code !== 0) return []
  const all = linesOf(refs.stdout)
  const seen = new Set<string>()
  const ordered: string[] = []
  for (const name of [current, ...LOCAL_BRANCH_PIN_ORDER]) {
    if (name === undefined || seen.has(name) || !all.includes(name)) continue
    seen.add(name)
    ordered.push(name)
  }
  for (const name of [...all].sort((left, right) => left.localeCompare(right))) {
    if (seen.has(name)) continue
    seen.add(name)
    ordered.push(name)
  }
  return ordered.slice(0, LOCAL_BRANCH_LIMIT)
}

/** Supported merge targets that REALLY exist locally, with their checkout path. */
async function mergeTargetsOf(
  cwd: string,
  defaultBranch: string | undefined,
  runner?: GitRunner,
): Promise<readonly { readonly branch: string; readonly checkedOutAt?: string }[]> {
  const exec = runner ?? run
  const candidates = [...MERGE_TARGET_CANDIDATES]
  if (defaultBranch !== undefined && !candidates.includes(defaultBranch)) candidates.push(defaultBranch)
  const entries = await worktreeList(cwd, exec)
  const targets: { branch: string; checkedOutAt?: string }[] = []
  for (const branch of candidates) {
    // Advertising `master` in a repository that only has `main` offers a button
    // whose merge is guaranteed to fail, so existence is probed, not assumed.
    const exists = await exec(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
    if (exists.code !== 0) continue
    const checkedOut = entries.find(entry => entry.branch === `refs/heads/${branch}`)
    targets.push({
      branch,
      ...(checkedOut === undefined ? {} : { checkedOutAt: checkedOut.path }),
    })
  }
  return targets
}
// #endregion w07-readonly-probes

/**
 * Read-only repository facts the anchor dialog needs before it can offer an
 * isolated worktree: is this a repository at all, which branch is checked out,
 * which branch plays "default", which forge the origin points at, which local
 * branches may serve as a base, and which merge targets the completion card may
 * offer.
 *
 * Every probe here is a plain `git` read; a missing git binary, a directory that
 * is not a repository, or a detached HEAD simply yields fewer fields instead of
 * failing the dialog.
 */
export interface RepoFacts {
  readonly isGit: boolean
  /** Checked-out branch; absent for a detached HEAD or an unborn branch. */
  readonly branch?: string
  /** `origin/HEAD`, else a local `main`, else a local `master`. */
  readonly defaultBranch?: string
  /** Forge inferred from `remote.origin.url`; `other` for any other remote. */
  readonly remoteKind?: 'gitlab' | 'github' | 'other'
  readonly remoteHost?: string
  /**
   * Local branch names (at most 50) with the checked-out branch, `dev`, `main`
   * and `master` pinned first; the remainder is alphabetical. Absent outside a
   * repository, so the picker falls back to free text.
   */
  readonly localBranches?: readonly string[]
  /**
   * Supported merge targets (`dev`/`main`/`master` plus `defaultBranch`) that
   * really exist locally, with the worktree they are checked out in. A target
   * with no checkout omits `checkedOutAt`; it is never present as `undefined`.
   */
  readonly mergeTargets?: readonly { readonly branch: string; readonly checkedOutAt?: string }[]
  /**
   * Whether the checkout has any uncommitted work — staged, unstaged or
   * untracked (`--untracked-files=all`, so a file inside a brand-new directory
   * is named by its real path).
   *
   * READ-ONLY and fail-CLOSED. A new worktree copies the source checkout's
   * CURRENT state into it, so "the source is clean" has to be proven before the
   * human is allowed to start one; when `git status` itself cannot answer (a
   * held `index.lock`, a corrupt index, a permission error) `dirty` is `true`
   * and `dirtyFiles` is empty — "could not confirm" must never be reported as
   * clean (DEV-34). Both keys are ABSENT outside a repository: there is no such
   * question in a plain directory, and `false`/`[]` would be a fabricated
   * answer an older host never gave.
   */
  readonly dirty?: boolean
  /** The uncommitted paths (rename: destination AND source), deduplicated and sorted. */
  readonly dirtyFiles?: readonly string[]
  /**
   * Set by the `guard.repo` channel — never by {@link repoFacts} itself — when
   * the session's RUNTIME directory is no longer a usable checkout of this
   * project: deleted, not a checkout any more, or a checkout of another
   * repository. It is deliberately not a `RepoFacts` question, because it
   * describes the session, not the repository; it rides along so the dialog can
   * say "the run directory is gone" without asking `guard.supervisor`.
   * Absent when the session has not moved or its checkout is healthy: only the
   * literal `true` is ever written.
   */
  readonly runCheckoutMissing?: true
}

/** Host part of a git remote URL (`ssh://git@host:port/path` or `git@host:path`). */
function remoteHostOf(url: string): string | undefined {
  const scp = /^(?:[^@/]+@)?([^:/]+):(?!\/)/.exec(url)
  if (scp !== null) return scp[1]
  try {
    const parsed = new URL(url)
    return parsed.hostname === '' ? undefined : parsed.hostname
  } catch {
    return undefined
  }
}

/**
 * One `git status --porcelain=v1 -z` record.
 *
 * A rename/copy arrives as TWO NUL-separated records — the destination first,
 * then the source — and the source record must be CONSUMED even when the caller
 * does not want it, or the next entry would be parsed as a status line.
 */
interface StatusEntry {
  /** The two-letter `XY` code. */
  readonly status: string
  readonly path: string
  /** The original path of a rename/copy pair; absent on every other record. */
  readonly source?: string
}

function statusEntriesOf(stdout: string): StatusEntry[] {
  const records = stdout.split('\u0000').filter(record => record !== '')
  const entries: StatusEntry[] = []
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index] ?? ''
    if (record.length < 4) continue
    const status = record.slice(0, 2)
    const path = record.slice(3)
    const paired = status.includes('R') || status.includes('C')
    const source = paired ? records[++index] : undefined
    entries.push({
      status,
      path,
      ...(source === undefined || source === '' ? {} : { source }),
    })
  }
  return entries
}

/**
 * The ONE porcelain read of this module: `git status` in its NUL-separated
 * machine form, with the exit code kept so each caller can pick its own policy.
 *
 * Callers differ on purpose, and the difference is the contract:
 *   · {@link changedPaths} / {@link dirtyHashes} are fail-OPEN (a turn must not
 *     fail because git could not read the index);
 *   · {@link repoFacts} / {@link dirtyRefusalOf} are fail-CLOSED (DEV-34: a
 *     merge or a new worktree must never treat "unknown" as "clean").
 */
async function statusScan(
  cwd: string,
  runner?: GitRunner,
): Promise<{ readonly code: number; readonly entries: readonly StatusEntry[]; readonly stderr: string }> {
  const exec = runner ?? run
  const result = await exec(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  if (result.code !== 0) return { code: result.code, entries: [], stderr: result.stderr.trim() }
  return { code: 0, entries: statusEntriesOf(result.stdout), stderr: '' }
}

/**
 * Every path with uncommitted work, from parsed records: deduplicated, sorted.
 *
 * A RENAME contributes both halves (moving a file out of a task's scope must
 * stay visible — the rule `changedPaths` has always applied). A COPY leaves its
 * source in place, and git only reports a copy pair when the source is ALSO
 * modified (which gives it its own record), so a copy contributes its
 * destination only.
 */
function dirtyPathsOf(entries: readonly StatusEntry[]): string[] {
  const paths: string[] = []
  for (const entry of entries) {
    paths.push(entry.path)
    if (entry.status.includes('R') && entry.source !== undefined) paths.push(entry.source)
  }
  return [...new Set(paths)].sort()
}

/**
 * Directories the PLUGIN owns inside a workspace: its run ledgers and its
 * compatibility checkouts.
 *
 * Their content is bookkeeping, never the human's uncommitted work. Counting it
 * as dirt would refuse a new worktree because of a record the plugin itself
 * wrote — a repository still holding one legacy `docs/guard/<id>` ledger (or a
 * `.guard` compatibility checkout) could then NEVER start another run, and no
 * "commit or clean up" advice applies to files the user never authored. It is
 * the same rule `changedPaths()` / `dirtyHashes()` already apply through their
 * `guardDir` argument; without a run id, the two directory roots are the widest
 * honest statement of it.
 */
const OWN_RECORD_DIRS: readonly string[] = ['.guard', 'docs/guard']

/** True for a path inside one of the plugin's own record directories. */
function inOwnRecords(path: string): boolean {
  return OWN_RECORD_DIRS.some(dir => path === dir || path.startsWith(`${dir}/`))
}

/** The uncommitted paths a HUMAN owns, deduplicated and sorted. */
function userDirtyPathsOf(entries: readonly StatusEntry[]): string[] {
  return dirtyPathsOf(entries).filter(path => !inOwnRecords(path))
}

export async function repoFacts(cwd: string, runner?: GitRunner): Promise<RepoFacts> {
  const exec = runner ?? run
  if (!(await hasGit(cwd, exec))) return { isGit: false }
  const facts: MutableRepoFacts = { isGit: true }

  const branch = await exec(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const branchName = branch.code === 0 ? branch.stdout.trim() : ''
  // A detached HEAD prints the literal `HEAD`; it names no branch to warn about.
  if (branchName !== '' && branchName !== 'HEAD') facts.branch = branchName

  const remoteHead = await exec(cwd, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])
  if (remoteHead.code === 0) {
    const name = remoteHead.stdout.trim().replace(/^origin\//, '')
    if (name !== '') facts.defaultBranch = name
  } else {
    const locals = await exec(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/main', 'refs/heads/master'])
    const names = locals.code === 0 ? locals.stdout.split('\n').map(line => line.trim()).filter(line => line !== '') : []
    if (names.includes('main')) facts.defaultBranch = 'main'
    else if (names.includes('master')) facts.defaultBranch = 'master'
  }

  const remote = await exec(cwd, ['config', '--get', 'remote.origin.url'])
  const url = remote.code === 0 ? remote.stdout.trim() : ''
  if (url !== '') {
    const host = remoteHostOf(url) ?? ''
    if (host !== '') facts.remoteHost = host
    // Classify on the HOST, never the whole URL: a repository path such as
    // `ai/gitlab-tools` must not make a GitHub remote look like GitLab. A
    // self-hosted forge (e.g. `git@lionm4:30006/ai/x9Copy.git`) stays `other`;
    // the dialog's checkbox depends on `isGit`, not on this hint.
    facts.remoteKind = /(^|\.)github(\.|$)/i.test(host)
      ? 'github'
      : /gitlab/i.test(host) ? 'gitlab' : 'other'
  }
  facts.localBranches = await localBranchNames(cwd, facts.branch, exec)
  facts.mergeTargets = await mergeTargetsOf(cwd, facts.defaultBranch, exec)
  // Fail-CLOSED (DEV-34): a `git status` that cannot answer leaves `dirty:true`
  // with an empty list. Reporting it clean would let a new worktree be created
  // on top of content nobody confirmed.
  const scan = await statusScan(cwd, exec)
  if (scan.code !== 0) {
    facts.dirty = true
    facts.dirtyFiles = []
  } else {
    const dirtyFiles = userDirtyPathsOf(scan.entries)
    facts.dirty = dirtyFiles.length > 0
    facts.dirtyFiles = dirtyFiles
  }
  return facts
}

/**
 * Changed and untracked paths, excluding the run's own ledger directory.
 *
 * `git status -z` emits rename/copy entries as TWO NUL-separated records: the
 * destination followed by the source. The source is consumed first (whatever it
 * turns out to be), and a rename contributes BOTH paths — otherwise moving a
 * file out of the task's scope looked like a clean tree.
 */
export async function changedPaths(cwd: string, guardDir: string): Promise<string[]> {
  const scan = await statusScan(cwd)
  // Fail-OPEN on purpose: this helper answers "what did the turn change", and
  // every caller is a turn-time audit that must not fail because git could not
  // read the index. The fail-CLOSED twins are `repoFacts().dirty` and
  // `dirtyRefusalOf` (DEV-34).
  if (scan.code !== 0) return []
  const paths: string[] = []
  for (const entry of scan.entries) {
    if (!inGuardDir(entry.path, guardDir)) paths.push(entry.path)
    // Only a RENAME removes the original. A COPY leaves it in place — and git
    // only reports a copy pair when the source is ALSO modified, which gives it
    // its own entry anyway — so the copy's source is never a change by itself.
    if (entry.status.includes('R') && entry.source !== undefined && !inGuardDir(entry.source, guardDir)) {
      paths.push(entry.source)
    }
  }
  return [...new Set(paths)]
}

/** How many dirty paths a refusal names before it starts counting the rest. */
const DIRTY_FILES_SHOWN = 10

/**
 * The refusal one source checkout gets before a NEW worktree is created from it.
 *
 * `detail` is the observation (which files, or that git could not answer) and
 * `fix` is the one repair — both are plain DISPLAY text. The paths come from
 * `git status -z` byte for byte, so a file named `$(rm -rf …)` is shown as that
 * name and never reaches a shell: nothing here builds a command from them.
 *
 * `null` means "go ahead": a clean checkout, or a directory that is not a
 * repository at all (there is no uncommitted work to confirm, and the historical
 * degrade-to-plain-run behaviour must stay exactly as it was).
 */
export interface DirtyRefusal {
  /** The observation sentence: the files worth naming, or "cannot confirm". */
  readonly detail: string
  /** The one repair, worded once for every call site. */
  readonly fix: string
}

/** The repair every dirty refusal offers; one wording, three call sites. */
const DIRTY_REPAIR = '请在源仓提交或清理这些内容（含 untracked 文件），然后重新检查'
/** The repair when git itself could not answer — that has to be fixed first. */
const DIRTY_REPAIR_UNCONFIRMED = '先在源仓确认 git status 可用（如清理 index.lock 或损坏的索引），再提交或清理未提交内容（含 untracked 文件）后重新检查'

/**
 * Probe one SOURCE project before it is asked to grow a new checkout.
 *
 * One probe and one wording for the three entry points that really create a
 * worktree (`guard.preflight` red light, `guard.prepare` and `anchor.start` hard
 * refusals): the dialog and the RPC must name the same files and the same
 * repair, or the human is told two different things about one tree.
 *
 * Fail-CLOSED: a `git status` that cannot answer is a refusal, never a pass.
 */
export async function dirtyRefusalOf(cwd: string, runner?: GitRunner): Promise<DirtyRefusal | null> {
  const exec = runner ?? run
  if (!(await hasGit(cwd, exec))) return null
  const scan = await statusScan(cwd, exec)
  if (scan.code !== 0) {
    return {
      detail: `无法确认源仓工作树状态：git status 未能完成（退出码 ${scan.code}），不能证明它是干净的`,
      fix: DIRTY_REPAIR_UNCONFIRMED,
    }
  }
  const files = userDirtyPathsOf(scan.entries)
  if (files.length === 0) return null
  const shown = files.slice(0, DIRTY_FILES_SHOWN)
  const omitted = files.length - shown.length
  return {
    detail: `源仓存在未提交内容（含 untracked）：${shown.join('、')}${omitted > 0 ? `（另有 ${omitted} 个未列出）` : ''}`,
    fix: DIRTY_REPAIR,
  }
}

/**
 * Everything this run changed since `baseCommit`: the committed delta plus the
 * still-uncommitted working tree.
 *
 * A subagent can `git commit` its own work through `bash`. Looking only at
 * `git status` would then report a clean tree and let an out-of-scope commit
 * through the `enforce` gate, so the audit also walks the commit range.
 */
export interface ChangedSinceOptions {
  /** Run id whose own `guard(<runId>): <task> DONE` commits belong to siblings. */
  readonly runId: string
  /** Task being audited; a commit for this task is not a sibling's. */
  readonly taskId: string
}

/** `guard(<runId>): <task> DONE` — the plugin's own per-task commit subject. */
function ownCommitSubject(runId: string, taskId: string): string {
  return `guard(${runId}): ${taskId} DONE`
}

/**
 * Everything this task changed since `baseCommit`: its own commits plus the
 * still-uncommitted working tree.
 *
 * Two sources, and both are needed:
 *   - a subagent can `git commit` its own work through `bash`, which leaves a
 *     clean `git status` and would hide an out-of-scope write from `enforce`;
 *   - a parallel sibling that finished in an EARLIER turn also committed inside
 *     this range, and its files are not this task's business. The plugin's own
 *     commit subject names the task, so those commits are skipped unless they
 *     belong to the task being audited.
 */
/**
 * Paths committed in `baseCommit..HEAD` (net), excluding sibling plugin commits.
 *
 * Kept separate from `changedPathsSince` so callers can tell committed changes
 * from uncommitted worktree edits: a future `TODO` task's file committed during
 * an earlier task would land below that task's `baseCommit` and break its audit
 * and rollback, so it must never receive the uncommitted-worktree exemption.
 */
export async function committedPathsSince(
  cwd: string,
  baseCommit: string,
  guardDir: string,
  options?: ChangedSinceOptions,
): Promise<string[]> {
  const paths = new Set<string>()
  if (options === undefined) {
    const committed = await run(cwd, ['diff', '--name-only', '-z', '--no-renames', `${baseCommit}..HEAD`])
    if (committed.code === 0) {
      for (const path of committed.stdout.split('\u0000').filter(entry => entry !== '')) {
        if (!inGuardDir(path, guardDir)) paths.add(path)
      }
    }
    return [...paths]
  }
  const ownSubject = ownCommitSubject(options.runId, options.taskId)
  // Real proof of authorship: the tags this plugin created, not the message.
  const ownShas = await pluginCommitShas(cwd, options.runId)
  // What the range actually changed, net. Per-commit attribution alone would
  // keep blaming a file that a rollback already reverted: the original commit
  // and its `Revert` both mention it, yet nothing in HEAD differs any more.
  const net = new Set<string>()
  const netDiff = await run(cwd, ['diff', '--name-only', '-z', '--no-renames', `${baseCommit}..HEAD`])
  if (netDiff.code !== 0) return []
  for (const path of netDiff.stdout.split('\u0000').filter(entry => entry !== '')) {
    if (!inGuardDir(path, guardDir)) net.add(path)
  }
  const log = await run(cwd, [
    'log',
    '--format=%x1e%H%x09%s%x1f',
    '--name-only',
    '-z',
    '--no-renames',
    '-m',
    '--first-parent',
    `${baseCommit}..HEAD`,
  ])
  if (log.code !== 0) {
    for (const path of net) paths.add(path)
    return [...paths]
  }
  for (const record of log.stdout.split('\u001e')) {
    if (record === '') continue
    const sep = record.indexOf('\u001f')
    if (sep < 0) continue
    const [sha = '', subject = ''] = record.slice(0, sep).split('\t')
    // Only a missing sha skips a commit. An empty SUBJECT is a commit with
    // `--allow-empty-message`, and skipping it hid every path it changed from
    // the `enforce` audit entirely.
    if (sha === '') continue
    // The plugin's own commit for a different task is a sibling's work. A commit
    // counts only when its tag says so: a matching message alone is forgeable.
    if (ownShas.has(sha) && subject !== ownSubject) continue
    const body = record.slice(sep + 1)
    for (const rawPath of body.split('\u0000')) {
      const path = rawPath.replace(/^\r?\n+/, '')
      if (path === '') continue
      // Only a path this range still differs in counts; a reverted one does not.
      if (!inGuardDir(path, guardDir) && net.has(path)) paths.add(path)
    }
  }
  return [...paths]
}

export async function changedPathsSince(
  cwd: string,
  baseCommit: string,
  guardDir: string,
  options?: ChangedSinceOptions,
): Promise<string[]> {
  const paths = new Set(await changedPaths(cwd, guardDir))
  for (const path of await committedPathsSince(cwd, baseCommit, guardDir, options)) {
    paths.add(path)
  }
  return [...paths]
}

function clipUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const suffix = '\n…(truncated)'
  const budget = Math.max(0, maxBytes - Buffer.byteLength(suffix, 'utf8'))
  let out = ''
  let used = 0
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8')
    if (used + size > budget) break
    out += char
    used += size
  }
  return `${out}${suffix}`
}

/**
 * Bounded excerpt of the task's in-scope changes for the independent evaluator.
 *
 * Uses `git diff` against `baseCommit` (or `HEAD`) for tracked edits and falls
 * back to bounded file reads for untracked or non-git files. Never throws.
 */
export async function scopeDiffExcerpt(
  cwd: string,
  baseCommit: string | undefined,
  paths: readonly string[],
  maxBytes = 4000,
): Promise<string> {
  if (paths.length === 0 || maxBytes <= 0) return ''
  const target = paths.slice(0, 20)
  const sections: string[] = []
  const covered = new Set<string>()
  if (await hasGit(cwd)) {
    const base = baseCommit ?? (await headCommit(cwd))
    if (base !== null) {
      const diff = await run(cwd, ['diff', '--no-color', '--no-ext-diff', base, '--', ...target])
      if (diff.code === 0 && diff.stdout.trim() !== '') {
        sections.push(diff.stdout.trim())
        for (const line of diff.stdout.split('\n')) {
          const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line)
          if (match?.[2] !== undefined) covered.add(match[2])
        }
      }
    }
  }
  for (const path of target) {
    if (covered.has(path)) continue
    try {
      const raw = await readFile(join(cwd, path))
      if (raw.includes(0)) continue
      const text = raw.toString('utf8').trimEnd()
      if (text !== '') sections.push(`--- ${path} (untracked/new)\n${clipUtf8(text, 1500)}`)
    } catch { /* deleted or unreadable */ }
  }
  return sections.length === 0 ? '' : clipUtf8(sections.join('\n\n'), maxBytes)
}

/** One section of a `git diff` run, keyed by its post-image path. */
function splitDiffSections(stdout: string): { readonly path: string; readonly text: string }[] {
  const sections: { path: string; text: string }[] = []
  let current: { path: string; lines: string[] } | null = null
  for (const line of stdout.split('\n')) {
    const match = /^diff --git a\/(.+) b\/(.+)$/.exec(line)
    if (match !== null) {
      if (current !== null) sections.push({ path: current.path, text: current.lines.join('\n') })
      current = { path: match[2], lines: [line] }
      continue
    }
    if (current !== null) current.lines.push(line)
  }
  if (current !== null) sections.push({ path: current.path, text: current.lines.join('\n') })
  return sections.filter(section => section.path !== '')
}

/**
 * Per-file evidence pieces for the evaluator: one tracked diff section or one
 * untracked file body each.
 *
 * Splitting by file is the whole point: the old single clipped blob let one
 * large `README.md` diff consume the budget and hide `config.rs`, and no caller
 * could tell a dropped file from an unchanged one. The allocator in
 * `evidence.ts` decides how many bytes each piece gets.
 */
export async function scopeDiffPieces(
  cwd: string,
  baseCommit: string | undefined,
  paths: readonly string[],
): Promise<readonly { readonly path: string; readonly text: string; readonly kind: 'tracked' | 'untracked'; readonly totalBytes: number }[]> {
  const target = paths.slice(0, 40)
  if (target.length === 0) return []
  const pieces: { path: string; text: string; kind: 'tracked' | 'untracked'; totalBytes: number }[] = []
  const covered = new Set<string>()
  if (await hasGit(cwd)) {
    const base = baseCommit ?? (await headCommit(cwd))
    if (base !== null) {
      const diff = await run(cwd, ['diff', '--no-color', '--no-ext-diff', base, '--', ...target])
      if (diff.code === 0 && diff.stdout.trim() !== '') {
        const targetSet = new Set(target)
        for (const section of splitDiffSections(diff.stdout)) {
          if (!targetSet.has(section.path)) continue
          pieces.push({
            path: section.path, text: section.text, kind: 'tracked',
            totalBytes: Buffer.byteLength(section.text, 'utf8'),
          })
          covered.add(section.path)
        }
      }
    }
  }
  for (const path of target) {
    if (covered.has(path)) continue
    try {
      const raw = await readFile(join(cwd, path))
      if (raw.includes(0)) continue
      const text = raw.toString('utf8').trimEnd()
      if (text === '') continue
      pieces.push({ path, text, kind: 'untracked', totalBytes: Buffer.byteLength(text, 'utf8') })
    } catch { /* deleted or unreadable */ }
  }
  return pieces
}

/**
 * Untracked files among the given paths, binary ones included.
 *
 * `scopeDiffPieces` can only carry text (a NUL byte means "binary"), and
 * `git diff --stat` only covers tracked paths, so an untracked screenshot fell
 * out of every deterministic list the judge reads — it answered `insufficient`
 * naming a file the plugin had silently erased. `ls-files --others` is the
 * authoritative untracked set, whatever the file's bytes look like.
 */
export async function untrackedPaths(cwd: string, paths: readonly string[]): Promise<string[]> {
  const target = paths.slice(0, 40)
  if (target.length === 0 || !(await hasGit(cwd))) return []
  const result = await run(cwd, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...target])
  if (result.code !== 0) return []
  return result.stdout.split('\u0000').filter(entry => entry !== '')
}

/**
 * Shape-of-the-change summary: `git diff --stat` plus untracked sizes.
 *
 * The excerpt is a budgeted sample. This is the cheap, complete answer to "what
 * changed at all", so a judge is never reduced to guessing from a clipped hunk.
 */
export async function scopeDiffStat(
  cwd: string,
  baseCommit: string | undefined,
  paths: readonly string[],
  untracked: readonly string[],
  headRef?: string,
): Promise<string> {
  if (paths.length === 0 && untracked.length === 0) return ''
  const parts: string[] = []
  if (paths.length > 0 && await hasGit(cwd)) {
    const base = baseCommit ?? (await headCommit(cwd))
    if (base !== null) {
      const range = headRef !== undefined && headRef !== '' ? [base, headRef] : [base]
      const stat = await run(cwd, ['diff', '--stat', '--no-color', '--no-ext-diff', ...range, '--', ...paths.slice(0, 40)])
      if (stat.code === 0 && stat.stdout.trim() !== '') parts.push(stat.stdout.trim())
    }
  }
  if (untracked.length > 0) {
    const listed = await Promise.all(untracked.slice(0, 12).map(async (path) => {
      try {
        return `${path} (${(await stat(join(cwd, path))).size} B, untracked)`
      } catch {
        return `${path} (untracked)`
      }
    }))
    parts.push(`untracked in-scope files (not in the diff):\n${listed.join('\n')}`)
  }
  return parts.length === 0 ? '' : clipUtf8(parts.join('\n\n'), 2400)
}

export interface IgnoredScopeFile {
  readonly path: string
  readonly size: number
  readonly fingerprint: string
  /** Last modification time in milliseconds; lets excerpts surface fresh artifacts first. */
  readonly mtimeMs?: number
}

const IGNORED_TEXT_READ_LIMIT = 512 * 1024

/**
 * Bounded snapshot of files under declared `scope` paths that `.gitignore`
 * hides from `git status`.
 *
 * Only inspects static prefixes explicitly named by `task.scope` (never scans
 * the whole repository or follows symlinks), and hashes files up to 512 KiB
 * while fingerprinting larger binaries by `(size, mtime)` so large artifacts
 * never exhaust memory.
 */
export async function ignoredScopeSnapshot(
  cwd: string,
  scope: readonly string[],
  guardDir: string,
  options: { readonly maxFiles?: number; readonly maxDepth?: number } = {},
): Promise<IgnoredScopeFile[]> {
  if (scope.length === 0 || !(await hasGit(cwd))) return []
  const maxFiles = options.maxFiles ?? 100
  const maxDepth = options.maxDepth ?? 5
  const prefixes = [...new Set(scope.map(glob => staticPrefix(normalizeScopePath(glob))))]
    .filter(prefix => prefix !== '' && prefix !== '.' && !prefix.startsWith('/') && !prefix.startsWith('..') && !inGuardDir(prefix, guardDir))
  if (prefixes.length === 0) return []

  const roots = new Set<string>()
  for (const prefix of prefixes) {
    try {
      await lstat(join(cwd, prefix))
    } catch {
      continue
    }
    const direct = await run(cwd, ['check-ignore', '--no-index', '-q', '--', prefix])
    if (direct.code === 0) {
      roots.add(prefix)
      continue
    }
    const status = await run(cwd, ['status', '--porcelain', '-z', '--ignored=matching', '--', prefix])
    if (status.code !== 0) continue
    for (const entry of status.stdout.split('\u0000')) {
      if (!entry.startsWith('!! ')) continue
      const candidate = entry.slice(3).replace(/\/+$/, '')
      if (candidate !== '' && !inGuardDir(candidate, guardDir)) roots.add(candidate)
    }
  }
  if (roots.size === 0) return []

  const seen = new Map<string, IgnoredScopeFile>()
  // Breadth-first, not depth-first: a deep cache tree next to the deliverables
  // (`…/chrome-profile/Default/**` sorting before `…/uat-v90.png`) used to spend
  // the whole file budget before a single shallow artifact was reached, so the
  // screenshot the acceptance named never entered the snapshot. Shallow entries
  // are collected first, which is also what "the newest artifacts" usually means.
  const queue: { readonly rel: string; readonly depth: number }[] =
    [...roots].sort().map(rel => ({ rel, depth: 0 }))
  // A directory listing may hold thousands of names; bound the lstat work even
  // when nothing is in scope, so an ignored build tree cannot stall an audit.
  const scanCap = Math.max(maxFiles, maxFiles * 20)
  let scanned = 0
  // `for…of` over an array visits entries appended during iteration, which is
  // exactly the breadth-first walk: children enqueued here are visited after
  // every sibling at the current depth.
  for (const entry of queue) {
    if (seen.size >= maxFiles || scanned >= scanCap) break
    if (entry.depth > maxDepth) continue
    const normalized = normalizeScopePath(entry.rel)
    if (normalized === '' || normalized === '.' || inGuardDir(normalized, guardDir)) continue
    let info: Awaited<ReturnType<typeof lstat>>
    scanned += 1
    try {
      info = await lstat(join(cwd, normalized))
    } catch {
      continue
    }
    if (info.isSymbolicLink()) continue
    if (info.isDirectory()) {
      let entries: string[]
      try {
        entries = (await readdir(join(cwd, normalized))).sort()
      } catch {
        continue
      }
      for (const name of entries) queue.push({ rel: `${normalized}/${name}`, depth: entry.depth + 1 })
      continue
    }
    if (!info.isFile()) continue
    if (!pathInScope(normalized, scope)) continue
    const fingerprint = info.size <= IGNORED_TEXT_READ_LIMIT
      ? await hashPath(cwd, normalized)
      : `stat:${info.size}:${Math.trunc(info.mtimeMs)}`
    seen.set(normalized, { path: normalized, size: info.size, fingerprint, mtimeMs: info.mtimeMs })
  }
  return [...seen.values()].sort((left, right) => left.path.localeCompare(right.path))
}

/** Order ignored scope files newest-first, falling back to path order when mtimes match or are absent. */
export function sortIgnoredScopeByRecency(files: readonly IgnoredScopeFile[]): IgnoredScopeFile[] {
  return [...files].sort((left, right) => {
    const delta = (right.mtimeMs ?? 0) - (left.mtimeMs ?? 0)
    return delta !== 0 ? delta : left.path.localeCompare(right.path)
  })
}

/**
 * Bounded evaluator excerpt for gitignored in-scope artifacts: prioritizes the
 * most recently modified text files so fresh task deliverables are not crowded
 * out by older files in the same ignored directory. Never throws.
 */
export async function ignoredScopeExcerpt(
  cwd: string,
  files: readonly IgnoredScopeFile[],
  maxBytes = 2500,
): Promise<string> {
  if (files.length === 0 || maxBytes <= 0) return ''
  const ordered = sortIgnoredScopeByRecency(files)
  // Cap the file-list header so a directory with dozens of older ignored files
  // still leaves room for the newest artifacts' actual content.
  const listBudget = Math.max(200, Math.floor(maxBytes * 0.35))
  const headerPrefix = `--- gitignored in-scope files (${files.length}, newest first, not committed to git)`
  const listedLines: string[] = [headerPrefix]
  let listBytes = Buffer.byteLength(headerPrefix, 'utf8')
  const listedCandidates = ordered.slice(0, 30)
  let omittedFromList = Math.max(0, files.length - listedCandidates.length)
  for (const [index, file] of listedCandidates.entries()) {
    const line = `${file.path} (${file.size} B)`
    const nextBytes = listBytes + 1 + Buffer.byteLength(line, 'utf8')
    if (index > 0 && nextBytes > listBudget) {
      omittedFromList += listedCandidates.length - index
      break
    }
    listedLines.push(line)
    listBytes = nextBytes
  }
  if (omittedFromList > 0) listedLines.push(`… (+${omittedFromList} more)`)
  const sections: string[] = [listedLines.join('\n')]
  let sampled = 0
  for (const file of ordered) {
    if (sampled >= 8 || file.size === 0 || file.size > IGNORED_TEXT_READ_LIMIT) continue
    try {
      const raw = await readFile(join(cwd, file.path))
      if (raw.includes(0)) continue
      const text = raw.toString('utf8').trimEnd()
      if (text === '') continue
      sections.push(`--- ${file.path} (gitignored in-scope artifact, ${file.size} B)\n${clipUtf8(text, 1000)}`)
      sampled += 1
    } catch { /* unreadable */ }
  }
  return clipUtf8(sections.join('\n\n'), maxBytes)
}

/**
 * Content hash of every path dirty right now, excluding the run's own ledger.
 *
 * Captured ONCE at run creation: it is the only honest "was already dirty"
 * baseline. Capturing it later would bake the model's own first-turn writes into
 * the baseline and hide them from every later scope check. Never silently
 * truncate: dropping paths past 200 caused every remaining pre-existing dirty
 * file (such as untracked build caches) to block T1 as an out-of-scope write.
 */
export async function dirtyHashes(cwd: string, guardDir: string, limit?: number): Promise<Record<string, string>> {
  const all = await changedPaths(cwd, guardDir)
  const paths = limit !== undefined && Number.isFinite(limit) && limit >= 0 ? all.slice(0, limit) : all
  const hashes: Record<string, string> = {}
  const chunk = 32
  for (let start = 0; start < paths.length; start += chunk) {
    const slice = paths.slice(start, start + chunk)
    const pairs = await Promise.all(slice.map(async (path): Promise<[string, string]> => [path, await hashPath(cwd, path)]))
    for (const [path, hash] of pairs) hashes[path] = hash
  }
  return hashes
}

/** Content hash of one workspace path; `'deleted'` when it cannot be read. */
export async function hashPath(cwd: string, path: string): Promise<string> {
  try {
    return createHash('sha256').update(await readFile(join(cwd, path))).digest('hex')
  } catch {
    return 'deleted'
  }
}

/** True when `path` still matches the hash captured for it at run creation. */
export async function matchesBaseline(
  cwd: string,
  baseline: Readonly<Record<string, string>>,
  path: string,
): Promise<boolean> {
  if (!Object.hasOwn(baseline, path)) return false
  return baseline[path] === await hashPath(cwd, path)
}

/**
 * Check a path against both the task's own baseline map (legacy / small runs)
 * and the run-level shared `state.baselineDirty` map (large dirty workspaces).
 */
export async function matchesTaskBaseline(
  cwd: string,
  runBaseline: Readonly<Record<string, string>> | undefined,
  taskBaseline: Readonly<Record<string, string>>,
  path: string,
): Promise<boolean> {
  if (Object.hasOwn(taskBaseline, path)) return await matchesBaseline(cwd, taskBaseline, path)
  if (runBaseline !== undefined && Object.hasOwn(runBaseline, path)) {
    return await matchesBaseline(cwd, runBaseline, path)
  }
  return false
}

/**
 * The scope normalizer and the two scope predicates live in `shared/redline-scope`
 * (PURE MOVE, byte-identical bodies): the Action Card's shared schema must refuse
 * an illegal scope before the host writes anything, and one authoritative copy
 * beats two that drift. Re-exported here so every historical call site
 * (`create.ts`, the channel, the pre-flight) keeps working unchanged.
 */
export { normalizeScopePath } from '../../shared/redline-scope'

/** A glob matcher sufficient for scope declarations (`*`, `?`, `**`). */
/**
 * Scope matching and overlap are PURE rules shared by the supervisor, the Action
 * Card schema and the card self-check CLI, so their definitions live in
 * `shared/redline-scope` (one source of truth) and are re-exported here to keep
 * every historical import of this module byte-identical.
 */
export { globsOverlap, matchesGlob, pathInScope, scopesOverlap, staticPrefix } from '../../shared/redline-scope'

export interface CommitResult {
  readonly created: boolean
  readonly sha: string | null
}

/** Index entries (relative paths) staged right now; `null` when git refused. */
async function stagedNames(cwd: string): Promise<Set<string> | null> {
  // `--no-renames` is load-bearing: with rename detection ON, `git mv a.ts b.ts`
  // is reported as ONE destination, the source is filtered out of the commit
  // pathspec and the checkpoint keeps both files while `D a.ts` stays staged.
  const result = await run(cwd, ['diff', '--cached', '--name-only', '--no-renames', '-z'])
  if (result.code !== 0) return null
  return new Set(result.stdout.split('\u0000').filter(entry => entry !== ''))
}

/** Index paths staged for DELETION right now; `null` when git refused. */
async function stagedDeletions(cwd: string): Promise<Set<string> | null> {
  const result = await run(cwd, ['diff', '--cached', '--name-only', '--no-renames', '--diff-filter=D', '-z'])
  if (result.code !== 0) return null
  return new Set(result.stdout.split('\u0000').filter(entry => entry !== ''))
}

/**
 * True when anything (file, directory or SYMLINK) exists at `path`.
 *
 * `lstat`, not `access`: following a symlink reports a dangling one as missing,
 * and `git add` would then be skipped for a path the worktree really holds.
 */
async function existsAt(cwd: string, path: string): Promise<boolean> {
  try {
    await lstat(join(cwd, path))
    return true
  } catch {
    return false
  }
}

/**
 * What the worktree holds under EXACTLY this spelling.
 *
 * Named apart from the `git worktree list` record above: this one describes one
 * PATH inside a checkout, not one checkout.
 */
interface WorktreePathEntry {
  readonly exists: boolean
  readonly exactCase: boolean
  readonly directory: boolean
}

/**
 * Exact-case, file-versus-directory view of one worktree path.
 *
 * `lstat` alone cannot answer either question on a case-insensitive filesystem
 * (macOS APFS with `core.ignorecase=true`, Windows): `lstat('a.ts')` resolves to
 * the disk's `A.ts`. Walking the segments and comparing `readdir` output pins the
 * real spelling, and `isDirectory` separates a file from a same-name directory —
 * exactly the two shapes that made `git mv a.ts A.ts` and a `git rm`-ed file
 * replaced by a directory of the same name fail at commit time.
 */
async function inspectEntry(cwd: string, path: string): Promise<WorktreePathEntry> {
  let directory: boolean
  try {
    directory = (await lstat(join(cwd, path))).isDirectory()
  } catch {
    return { exists: false, exactCase: false, directory: false }
  }
  return { exists: true, exactCase: await spelledExactly(cwd, path), directory }
}

/** True when every segment of `path` is spelled the way the disk spells it. */
async function spelledExactly(cwd: string, path: string): Promise<boolean> {
  let current = cwd
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') continue
    let entries: string[]
    try {
      entries = await readdir(current)
    } catch {
      return false
    }
    if (!entries.includes(segment)) return false
    current = join(current, segment)
  }
  return true
}

/** True when `path` is an index entry or a directory that holds one. */
function presentInIndex(index: ReadonlySet<string>, path: string): boolean {
  // A directory target may be spelled with a trailing slash (`nested/` from
  // `git status`), while git stores the entry without one (`nested` for an
  // untracked nested repository staged as a gitlink). Compare both forms before
  // falling back to the child prefix, or the task's own target is filtered out
  // and its staged entry is left behind in the real index.
  const base = path.endsWith('/') ? path.slice(0, -1) : path
  if (index.has(path) || (base !== '' && index.has(base))) return true
  const prefix = base === '' ? '' : `${base}/`
  if (prefix === '') return false
  for (const entry of index) {
    if (entry.startsWith(prefix)) return true
  }
  return false
}

/** True when the repository treats the worktree as case-insensitive. */
async function ignoresCase(cwd: string): Promise<boolean> {
  const result = await run(cwd, ['config', '--bool', '--get', 'core.ignorecase'])
  return result.code === 0 && result.stdout.trim() === 'true'
}

/**
 * True when git tracks EXACTLY this path as a regular file or symlink BLOB.
 *
 * A directory now occupying the name of a tracked file is a file-to-directory
 * REPLACEMENT: HEAD still holds a blob there, or — in a repository without a
 * commit yet — the index holds an exact blob entry. A committed directory
 * resolves to a tree, which is not a file.
 *
 * A checked-out submodule is the other routine directory shape: HEAD records a
 * GITLINK (`160000` / `commit`) while the worktree copy is always a directory.
 * `git cat-file -t HEAD:<path>` is unsafe for it (the submodule commit lives in
 * the SUBMODULE's object database, so the lookup fails; when it happens to be
 * present it answers `commit`), and `git ls-files` lists the gitlink by name, so
 * the old test said "tracked file replaced by a directory" for every submodule
 * update. `commitPaths()` then skipped `git add` for `git update-index
 * --force-remove`, silently committing `D sub` — deleting the whole submodule —
 * and leaving an untracked `sub/` behind. Only a blob is a file; a tree or a
 * gitlink is never a replacement.
 */
async function trackedFileAt(cwd: string, path: string): Promise<boolean> {
  // `ls-tree` never walks into the submodule's object database, which is what
  // made `cat-file -t` unreliable here.
  const head = await run(cwd, ['ls-tree', '-z', 'HEAD', '--', path])
  if (head.code === 0) {
    for (const entry of head.stdout.split('\u0000')) {
      if (entry === '') continue
      const tab = entry.indexOf('\t')
      if (tab < 0 || entry.slice(tab + 1) !== path) continue
      const [mode = '', type = ''] = entry.slice(0, tab).split(' ')
      if (type === 'commit' || mode === '160000') return false
      return type === 'blob' || mode === '100644' || mode === '100755' || mode === '120000'
    }
  }
  // No HEAD yet (unborn branch), or this exact path is not in HEAD: the index is
  // the only record left. A gitlink entry is a submodule, not a file.
  const listed = await run(cwd, ['ls-files', '-s', '-z', '--', path])
  if (listed.code !== 0) return false
  for (const entry of listed.stdout.split('\u0000')) {
    if (entry === '') continue
    const tab = entry.indexOf('\t')
    if (tab < 0 || entry.slice(tab + 1) !== path) continue
    const [mode = ''] = entry.slice(0, tab).split(' ')
    if (mode === '160000') return false
    return true
  }
  return false
}

/**
 * True when a staged entry belongs to the set this commit owns.
 *
 * A case-only rename stages `D a.ts` + `A A.ts`. On a case-insensitive checkout
 * those are the same worktree entry, so an index entry that differs only in case
 * is still ours.
 *
 * `exactTargets` (a path staged as a DELETION) may only match itself: a deleted
 * `a.ts` is a FILE, not a directory prefix. Expanding it to `a.ts/…` made a
 * file-to-directory replacement commit undeclared children of the replacement
 * directory. A genuine directory target still expands, and a trailing slash is
 * accepted so `presentInIndex` and this matcher agree on what a target means.
 */
function ownedByTarget(
  name: string,
  targets: readonly string[],
  ignoreCase: boolean,
  exactTargets: ReadonlySet<string> = new Set<string>(),
): boolean {
  const lowerName = name.toLowerCase()
  return targets.some((target) => {
    const base = target.endsWith('/') ? target.slice(0, -1) : target
    if (name === target || name === base) return true
    if (exactTargets.has(target) || exactTargets.has(base)) {
      return ignoreCase && (lowerName === target.toLowerCase() || lowerName === base.toLowerCase())
    }
    if (base !== '' && name.startsWith(`${base}/`)) return true
    if (!ignoreCase) return false
    const lowerTarget = base.toLowerCase()
    return lowerName === lowerTarget || (base !== '' && lowerName.startsWith(`${lowerTarget}/`))
  })
}

/**
 * Commit the index as it stands.
 *
 * NO pathspec is load-bearing. `git commit -m msg -- <path>` implies `--only`:
 * git builds a temporary index from HEAD and re-adds the worktree entries for the
 * pathspec. That rescan fails on a case-only rename ("will not add file alias
 * 'a.ts' ('A.ts' already exists in index)") and on a file replaced by a
 * same-name directory ("error: 'a.ts' does not have a commit checked out"), no
 * matter the argument order. A pathless commit uses the index directly.
 */
async function commitIndex(cwd: string, message: string, env?: NodeJS.ProcessEnv): Promise<GitResult> {
  return await run(cwd, ['commit', '-m', message], env)
}

/**
 * Commit ONLY the entries this task owns, even when unrelated work is staged.
 *
 * When the index holds nothing but our own entries, a pathless commit is already
 * exact. When the human has staged something else, the real index is copied to a
 * temporary one, the unrelated entries are restored to HEAD in that copy, and the
 * copy is committed — the human's staged work stays staged in the real index.
 */
async function commitTargets(
  cwd: string,
  targets: readonly string[],
  message: string,
  index: ReadonlySet<string> | null,
  exactTargets: ReadonlySet<string>,
): Promise<GitResult> {
  if (index === null) return await run(cwd, ['commit', '-m', message, '--', ...targets])
  const ignoreCase = await ignoresCase(cwd)
  const unrelated = [...index].filter(name => !ownedByTarget(name, targets, ignoreCase, exactTargets))
  if (unrelated.length === 0) return await commitIndex(cwd, message)
  const indexLocation = await run(cwd, ['rev-parse', '--git-path', 'index'])
  const raw = indexLocation.stdout.trim()
  // Round-13 P2-2: the index is KNOWN to hold someone else's staged entry here,
  // so the pathless fallback would commit it. Without a temporary index there is
  // no way to commit only our targets: fail and let the caller bounce the task
  // back to IN_PROGRESS instead.
  if (indexLocation.code !== 0 || raw === '') {
    return indexLocation.code !== 0
      ? indexLocation
      : { code: 1, stdout: '', stderr: 'unable to locate git index' }
  }
  const temporary = join(tmpdir(), `dsh-guard-index-${randomUUID()}`)
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: temporary }
  try {
    await copyFile(isAbsolute(raw) ? raw : join(cwd, raw), temporary)
    // Restore the unrelated entries to HEAD in the COPY. `git reset HEAD -- path`
    // needs a HEAD; an unborn branch can only drop them from the temporary index.
    const head = await headCommit(cwd)
    const restore = head === null
      ? await run(cwd, ['update-index', '--force-remove', '--', ...unrelated], env)
      : await run(cwd, ['reset', '-q', 'HEAD', '--', ...unrelated], env)
    if (restore.code !== 0) return restore
    return await commitIndex(cwd, message, env)
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined)
  }
}

/** Stage and commit exactly the given paths; unrelated index entries stay untouched. */
export async function commitPaths(cwd: string, paths: readonly string[], message: string): Promise<CommitResult> {
  if (paths.length === 0) return { created: false, sha: await headCommit(cwd) }
  // A path staged as a DELETION (`git mv a.ts b.ts`, `git rm a.ts`) is in neither
  // the worktree nor the index, only in HEAD. `git add -A -- a.ts` then aborts the
  // whole commit with "fatal: pathspec 'a.ts' did not match any files", the task
  // is bounced back to IN_PROGRESS and the retry falls into the rename bug above.
  // Leave an already-staged deletion exactly as it is; anything the worktree still
  // holds (including a re-created file whose index deletion is staged) is staged.
  const deletions = await stagedDeletions(cwd)
  // Paths that are a tracked FILE replaced by a same-name directory. They are
  // staged as deletions only and are never directory targets (see below).
  const fileDeletions = new Set<string>()
  const stageable: string[] = []
  for (const path of paths) {
    const entry = await inspectEntry(cwd, path)
    // A tracked file replaced by a same-name directory is a file DELETION plus
    // children, not a directory target. `git add -A -- a.ts` recursively stages
    // every child of the replacement directory — including files this task never
    // declared (a human's staged work, a sibling task's file, a baseline-dirty
    // file) — and the commit then swept them in. Stage only the deletion.
    const fileReplacement = entry.exists && entry.directory && await trackedFileAt(cwd, path)
    if (fileReplacement) fileDeletions.add(path)
    const stagedDeletion = deletions !== null && deletions.has(path)
    if (!stagedDeletion && !fileReplacement) {
      stageable.push(path)
      continue
    }
    // This path is a file DELETION target. The worktree copy may still be a file
    // under the same spelling (a `git rm --cached` plus a real edit): that one is
    // staged. A missing path is already staged as the deletion, a case-alias hit
    // must not be re-added, and a directory now occupying the name is the
    // replacement itself — its children are staged by their own declared paths,
    // while the deletion is staged here without ever naming the directory in
    // `git add`.
    if (!entry.exists || entry.directory || !entry.exactCase) {
      if (fileReplacement && !stagedDeletion) {
        const removal = await run(cwd, ['update-index', '--force-remove', '--', path])
        if (removal.code !== 0) throw new Error(`git update-index failed: ${removal.stderr.trim()}`)
      }
      continue
    }
    stageable.push(path)
  }
  if (stageable.length > 0) {
    const add = await run(cwd, ['add', '-A', '--', ...stageable])
    if (add.code !== 0) throw new Error(`git add failed: ${add.stderr.trim()}`)
  }
  // `git commit -- <path>` resolves its pathspec against the worktree, so a path
  // that was staged (`A`) and then deleted from disk (`status` = `AD`) makes the
  // commit fail with "pathspec ... did not match any file(s) known to git" — and
  // `git add -A` may already have dropped that index entry entirely. Commit the
  // names that actually exist in the index (plus any requested directory that
  // holds them), never a literal path git no longer knows.
  const index = await stagedNames(cwd)
  const targets = index === null ? [...paths] : paths.filter(path => presentInIndex(index, path))
  if (targets.length === 0) return { created: false, sha: await headCommit(cwd) }
  // A deletion target names a FILE even when the index also holds `a.ts/…`
  // children (a replacement directory), so it may only match itself.
  const exactTargets = new Set<string>([...(deletions ?? []), ...fileDeletions])
  const commit = await commitTargets(cwd, targets, message, index, exactTargets)
  if (commit.code !== 0) {
    const dirty = await run(cwd, ['status', '--porcelain', '--', ...targets])
    if (dirty.code === 0 && dirty.stdout.trim() === '') return { created: false, sha: await headCommit(cwd) }
    throw new Error(`git commit failed: ${commit.stderr.trim() || commit.stdout.trim()}`)
  }
  return { created: true, sha: await headCommit(cwd) }
}

/**
 * Fold changes in the given paths into the current HEAD commit.
 *
 * Used for the ledger writes that necessarily land AFTER a rework commit (the
 * completion state, or the `commit.done` event carrying that commit's sha):
 * amending keeps one rework commit as HEAD and leaves the worktree clean.
 * `--only` keeps unrelated staged index entries out of the amended commit.
 */
export async function amendPaths(cwd: string, paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return
  const add = await run(cwd, ['add', '-A', '--', ...paths])
  if (add.code !== 0) throw new Error(`git add failed: ${add.stderr.trim()}`)
  const amend = await run(cwd, ['commit', '--amend', '--no-edit', '--only', '--', ...paths])
  if (amend.code !== 0) {
    const dirty = await run(cwd, ['status', '--porcelain', '--', ...paths])
    if (dirty.code === 0 && dirty.stdout.trim() === '') return
    throw new Error(`git commit --amend failed: ${amend.stderr.trim() || amend.stdout.trim()}`)
  }
}

/** Annotated checkpoint tag; fails loudly if the ref already exists. */
export async function tagCheckpoint(cwd: string, name: string, message: string): Promise<void> {
  const result = await run(cwd, ['tag', '-a', name, '-m', message])
  if (result.code !== 0) throw new Error(`git tag failed: ${result.stderr.trim()}`)
}

/**
 * 一次 ref 存在性查询的结构化结果（review-cleanup-r2 P2-1）。
 *
 * 只有 git **确认**这个 ref 不存在时 `ok: true` 与 `present: false` 才同时成立；
 * `ok: false` 是 git 执行错误（例如退出码 128、stderr 非空）。旧实现只看退出码是否为 0，
 * 把 128 当成「不存在」，清理就会把没删掉的 ref 报成已删。
 */
export interface RefProbe {
  readonly ok: boolean
  readonly present: boolean
  readonly code: number
  readonly stderr: string
}

/**
 * Query one exact ref, separating a confirmed absence from a git failure.
 *
 * `rev-parse --verify --quiet <ref>^{commit}` 对不存在的 ref 退出码为 1、无输出、无 stderr；
 * 退出码 0 且无输出、无 stderr 同样只能是「没有可验证的 ref」。其它非零退出码（如 128）
 * 或带 stderr 的失败都是执行错误，绝不能读成「不存在」。
 */
export async function probeRef(cwd: string, ref: string, runner?: GitRunner): Promise<RefProbe> {
  const exec = runner ?? run
  const result = await exec(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
  const stdout = result.stdout.trim()
  const stderr = result.stderr.trim()
  if (result.code === 0) {
    if (stdout !== '') return { ok: true, present: true, code: 0, stderr }
    return stderr === ''
      ? { ok: true, present: false, code: 0, stderr }
      : { ok: false, present: false, code: 0, stderr }
  }
  if (result.code === 1 && stdout === '' && stderr === '') {
    return { ok: true, present: false, code: 1, stderr }
  }
  return { ok: false, present: false, code: result.code, stderr }
}

/** True when the exact ref already exists in this repository. */
export async function hasRef(cwd: string, ref: string, runner?: GitRunner): Promise<boolean> {
  return (await probeRef(cwd, ref, runner)).present
}

/** 一次 tag 删除的结构化结果：失败时保留退出码与 stderr，调用方不得当成已删。 */
export interface RefDeleteResult {
  readonly ok: boolean
  readonly code: number
  readonly stderr: string
}

/** Delete one local tag and report whether git accepted the deletion. */
export async function deleteTagRef(cwd: string, ref: string, runner?: GitRunner): Promise<RefDeleteResult> {
  const exec = runner ?? run
  const result = await exec(cwd, ['tag', '-d', ref])
  return { ok: result.code === 0, code: result.code, stderr: result.stderr.trim() }
}

/**
 * Delete a local checkpoint tag.
 *
 * Used only when a rollback reopens the task that owned it: a task that is no
 * longer DONE must not keep a ref that would make its next completion fail with
 * "tag already exists".
 */
export async function deleteRef(cwd: string, ref: string, runner?: GitRunner): Promise<boolean> {
  return (await deleteTagRef(cwd, ref, runner)).ok
}

/** Commit sha a ref points at; `null` when the ref is unknown. */
export async function refCommit(cwd: string, ref: string): Promise<string | null> {
  const result = await run(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
  return result.code === 0 ? result.stdout.trim() : null
}

/** True when `ancestor` is reachable from `descendant` (equal commits count). */
export async function isAncestor(
  cwd: string,
  ancestor: string,
  descendant: string,
  runner?: GitRunner,
): Promise<boolean> {
  const exec = runner ?? run
  const result = await exec(cwd, ['merge-base', '--is-ancestor', ancestor, descendant])
  return result.code === 0
}

/**
 * Blob sha of `path` at HEAD, or the literal sentinel `'absent'`.
 *
 * A rollback residue has to remember what HEAD held when the residue was
 * recorded: a later commit (or a re-checkout) can make the worktree content
 * match the old hash again while HEAD moved on, which is how a residue record
 * used to excuse a genuinely out-of-scope deletion.
 */
export async function headBlob(cwd: string, path: string): Promise<string> {
  return await blobAt(cwd, 'HEAD', path)
}

/** Object id of `path` at `ref`, or the literal sentinel `'absent'`. */
export async function blobAt(cwd: string, ref: string, path: string): Promise<string> {
  const result = await run(cwd, ['rev-parse', '--verify', '--quiet', `${ref}:${path}`])
  const sha = result.stdout.trim()
  return result.code === 0 && sha !== '' ? sha : 'absent'
}

/** Revert one commit, keeping git's own message for the caller's error. */
async function revertOne(cwd: string, sha: string): Promise<{ ok: true } | { ok: false; detail: string }> {
  const result = await run(cwd, ['revert', '--no-edit', sha === '' ? 'HEAD' : sha])
  if (result.code === 0) return { ok: true }
  await run(cwd, ['revert', '--abort'])
  // The raw stderr is what tells a dirty worktree (retryable) apart from a merge
  // conflict (never retryable): never collapse it into one generic sentence.
  return { ok: false, detail: (result.stderr.trim() || result.stdout.trim()).slice(0, 800) }
}

/** Revert one commit (used when a checkpoint tag could not be written). */
export async function revertCommit(cwd: string, sha: string): Promise<boolean> {
  return (await revertOne(cwd, sha)).ok
}

export interface RestoreResult {
  /** Paths brought back from the checkpoint. */
  readonly restored: readonly string[]
  /** Paths that did not exist at the checkpoint and were deleted. */
  readonly removed: readonly string[]
  /** Paths skipped because they escape the workspace or the checkout failed. */
  readonly skipped: readonly string[]
}

/**
 * Restore exactly these paths to their state at `ref`, deleting the ones that
 * did not exist there.
 *
 * Only paths the caller already narrowed (one task's declared scope) are
 * touched; a path that escapes the workspace is skipped, never followed.
 */
export async function restorePaths(cwd: string, ref: string, paths: readonly string[]): Promise<RestoreResult> {
  const restored: string[] = []
  const removed: string[] = []
  const skipped: string[] = []
  // A missing ref makes every `cat-file -e` fail, which would read as "the file
  // did not exist at ref" and DELETE the whole scope. Refuse before touching
  // anything: an unresolved checkpoint is a caller bug, not a deletion order.
  if (!(await hasRef(cwd, ref))) return { restored: [], removed: [], skipped: [...paths] }
  for (const path of paths) {
    // Segment level: `src/../../outside.ts` traverses just as surely as `../x`.
    if (path === '' || isAbsolute(path) || path.split('/').includes('..')) { skipped.push(path); continue }
    const atRef = await run(cwd, ['cat-file', '-e', `${ref}:${path}`])
    if (atRef.code === 0) {
      const checkout = await run(cwd, ['checkout', ref, '--', path])
      if (checkout.code === 0) restored.push(path)
      else skipped.push(path)
      continue
    }
    try {
      await rm(join(cwd, path), { recursive: true, force: true })
      removed.push(path)
    } catch {
      skipped.push(path)
    }
  }
  return { restored, removed, skipped }
}

export interface RestoreTrackedResult {
  /** Paths actually checked out from HEAD (index and worktree brought back). */
  readonly reset: readonly string[]
  /** Paths whose dirty worktree copy was deleted (they do not exist at HEAD). */
  readonly removed: readonly string[]
  /** Paths deliberately left on disk because no backup covered them. */
  readonly refused: readonly string[]
  /**
   * Paths that exist at HEAD but whose `checkout HEAD` FAILED (a locked file, a
   * permission error, a directory occupying the name). They are neither reset
   * nor refused, and dropping them silently would let the caller claim there
   * was nothing dirty to restore.
   */
  readonly failed?: readonly string[]
}

/**
 * Reset these dirty paths so a retried `git revert` can run.
 *
 * `git revert` refuses to run while a file it must patch is modified, and it also
 * refuses to CHECK OUT a path whose name is taken by an untracked file. Restoring
 * the dirty paths to the *checkpoint* does not clear the first refusal (the index
 * then disagrees with HEAD), so the retry resets them to HEAD instead; the
 * half-finished edit is already captured as a patch before the first attempt.
 *
 * A path that does not exist at HEAD is the hard case: a staged addition, or a
 * file re-created in the worktree after a commit deleted it. Unstaging it is not
 * enough — the leftover worktree copy keeps blocking the checkout that restoring
 * the deletion needs, so the retry failed with the exact same "untracked working
 * tree files would be overwritten" every time. The copy is only removed when the
 * CAPTURED PATCH ITSELF covers this exact path; otherwise the path is reported in
 * `refused` and left alone.
 *
 * Per path, never per run: the patch is built from the whole dirty set, so an
 * unrelated dirty file used to make a single `backupCaptured` boolean true while
 * the path being deleted was not in the patch at all (a dangling symlink was the
 * classic case — `access`/`stat` followed the link and skipped it).
 */
export async function restoreTrackedToHead(
  cwd: string,
  paths: readonly string[],
  options: { readonly backedUpPaths?: ReadonlySet<string> } = {},
): Promise<RestoreTrackedResult> {
  const reset: string[] = []
  const removed: string[] = []
  const refused: string[] = []
  const failed: string[] = []
  for (const path of paths) {
    if (path === '' || isAbsolute(path) || path.split('/').includes('..')) continue
    const atHead = await run(cwd, ['cat-file', '-e', `HEAD:${path}`])
    if (atHead.code !== 0) {
      // A STAGED ADDITION has no HEAD entry: `git revert` still refuses to run
      // with a non-empty index ("your local changes would be overwritten"), so
      // the old `continue` made the retry fail identically forever. Unstage it
      // first, then decide about the copy.
      await run(cwd, ['reset', '--', path])
      if (!(await existsAt(cwd, path))) continue
      if (!(options.backedUpPaths?.has(path) ?? false)) {
        refused.push(path)
        continue
      }
      await rm(join(cwd, path), { recursive: true, force: true })
      removed.push(path)
      continue
    }
    // Only a SUCCESSFUL checkout may be reported as "reset to HEAD": a path the
    // checkout refused (a directory occupying the name, a permission error) was
    // not restored, and the caller's failure text must not claim it was. It is
    // recorded as `failed` instead of being dropped, so "nothing was reset" can
    // never be said while a dirty path is still on disk.
    const checkout = await run(cwd, ['checkout', 'HEAD', '--', path])
    if (checkout.code === 0) reset.push(path)
    else failed.push(path)
  }
  return { reset, removed, refused, failed }
}

/** Undo only the index entries of the given paths after a failed commit. */
export async function resetPaths(cwd: string, paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return
  await run(cwd, ['reset', '--', ...paths])
}

/**
 * Paths changed by the plugin's own commits for OTHER tasks inside `from..to`.
 *
 * A checkpoint inherited by a later ref may carry a reopened task's own abandoned
 * blob; restoring that task to the inherited ref would resurrect it. Only another
 * task's TAGGED commit is proof that a path belongs to somebody else's newer work
 * — a bare subject could be forged by the subagent being audited.
 */
export async function foreignPluginCommitPaths(
  cwd: string,
  from: string,
  to: string,
  options: ChangedSinceOptions,
): Promise<Set<string>> {
  const paths = new Set<string>()
  const ownShas = await pluginCommitShas(cwd, options.runId)
  if (ownShas.size === 0) return paths
  const log = await run(cwd, ['log', '--format=%H%x09%s', `${from}..${to}`])
  if (log.code !== 0) return paths
  const ownSubject = ownCommitSubject(options.runId, options.taskId)
  for (const line of log.stdout.split('\n')) {
    const [sha = '', subject = ''] = line.split('\t')
    if (sha === '' || !ownShas.has(sha) || subject === ownSubject) continue
    const files = await run(cwd, ['show', '--pretty=format:', '--name-only', '-z', '--no-renames', '-m', '--first-parent', sha])
    if (files.code !== 0) continue
    for (const path of files.stdout.split('\u0000').filter(entry => entry !== '')) paths.add(path)
  }
  return paths
}

/** Commit subjects in `ref..HEAD` as `sha\tsubject`, NEWEST first (git log order). */
export async function commitsAfter(cwd: string, ref: string): Promise<string[]> {
  const result = await run(cwd, ['log', '--format=%H%x09%s', `${ref}..HEAD`])
  if (result.code !== 0) return []
  return result.stdout.split('\n').map(line => line.trim()).filter(line => line !== '')
}

export interface RollbackResult {
  /** Commit subjects that were reverted, newest first. Empty when HEAD already equals the checkpoint. */
  readonly reverted: readonly string[]
}

const REVERT_SUBJECT = /^Revert "/

/** True when this subject is a revert commit this module itself created. */
export function isRevertSubject(subject: string): boolean {
  return REVERT_SUBJECT.test(subject)
}

/**
 * Revert these commits individually, in the order given; throws on the first
 * failure.
 *
 * Callers pass `commitsAfter()` output, which `git log` emits NEWEST first — the
 * only order that works: reverting an older commit while a newer one still
 * depends on it conflicts.
 */
export interface RevertProgressResult {
  /** Subjects of the commits actually reverted, in the order they were applied. */
  readonly reverted: readonly string[]
  /** SHAs not reverted: the failed commit and everything after it. */
  readonly remaining: readonly string[]
  /** git's own failure text; `undefined` when every commit was reverted. */
  readonly failure?: string
}

/**
 * Revert these commits one by one, REPORTING partial progress instead of throwing.
 *
 * Each successful `git revert` commits immediately, so a failure halfway leaves
 * the earlier commits reverted for real. Callers must know exactly which SHAs
 * still need undoing: recomputing the range afterwards would see the revert
 * commit on top and mistake a partial rollback for a finished one.
 */
export async function revertCommitsProgress(cwd: string, shas: readonly string[]): Promise<RevertProgressResult> {
  const reverted: string[] = []
  for (let index = 0; index < shas.length; index += 1) {
    const sha = shas[index] ?? ''
    if (sha === '') continue
    const outcome = await revertOne(cwd, sha)
    if (!outcome.ok) {
      return {
        reverted,
        remaining: shas.slice(index).filter(item => item !== ''),
        failure: `git revert ${sha.slice(0, 8)} failed: ${outcome.detail}`,
      }
    }
    const subject = await run(cwd, ['log', '-1', '--format=%s', sha])
    reverted.push(subject.code === 0 ? subject.stdout.trim() : sha.slice(0, 8))
  }
  return { reverted, remaining: [] }
}

export async function revertCommits(cwd: string, shas: readonly string[]): Promise<RollbackResult> {
  const progress = await revertCommitsProgress(cwd, shas)
  if (progress.failure !== undefined) throw new Error(progress.failure)
  return { reverted: progress.reverted }
}

/**
 * Undo every commit after `ref` without rewriting history.
 *
 * An empty range is a no-op instead of an error: a task that was blocked before
 * it ever committed must still be able to reset its ledger. A range that already
 * holds a revert commit is also a no-op — the code is already back at the
 * checkpoint, and reverting the revert would restore it. Only a MIXED range (a
 * revert plus newer work) is refused, because there is no safe blanket answer.
 */
export async function rollbackToCheckpoint(cwd: string, ref: string): Promise<RollbackResult> {
  if (!(await hasRef(cwd, ref))) throw new Error(`checkpoint ${ref} does not exist`)
  const subjects = await commitsAfter(cwd, ref)
  if (subjects.length === 0) return { reverted: [] }
  const names = subjects.map(subject => subject.split('\t')[1] ?? '')
  // `git log` is newest-first: a revert on top means the last rollback already
  // restored the tree, so this call is a no-op rather than an error (a second
  // click must still be able to reset the ledger and reopen the task).
  if (REVERT_SUBJECT.test(names[0] ?? '')) return { reverted: [] }
  if (names.some(subject => REVERT_SUBJECT.test(subject))) {
    throw new Error('the commit range mixes a rollback with newer work; resolve it by hand')
  }
  const revert = await run(cwd, ['revert', '--no-edit', `${ref}..HEAD`])
  if (revert.code !== 0) {
    await run(cwd, ['revert', '--abort'])
    throw new Error(`git revert failed: ${revert.stderr.trim()}`)
  }
  return { reverted: names }
}

/**
 * True when this subject LOOKS like one of the plugin's own per-task commits.
 *
 * A subject alone is not proof: a subagent can read the run id and write
 * `guard(<runId>): FAKE DONE` into its own commit. Callers that must be certain
 * check the commit against the checkpoint tags instead (see `pluginCommitShas`).
 */
export function isOwnCommitSubject(subject: string, runId: string): boolean {
  return subject.startsWith(`guard(${runId}): `) && subject.endsWith(' DONE')
}

/**
 * SHAs of the commits the plugin itself created for this run.
 *
 * Each task's commit is the target of its annotated `guard/<runId>/<task>` tag,
 * which only the plugin writes. Membership here is therefore evidence, not a
 * string the model can forge.
 */
export async function pluginCommitShas(cwd: string, runId: string): Promise<Set<string>> {
  const shas = new Set<string>()
  // The tags are created as `guard/<sanitizeRefSegment(runId)>/<task>`, so the
  // QUERY must apply the same normalization: a ledger run id such as `my--run`
  // stores its tags under `guard/my-run/` and a raw prefix would find none of
  // its own commits (they would then be blamed on the audited task).
  const segment = sanitizeRefSegment(runId, 50)
  // `%(objectname)` is the TAG object for an annotated tag; the commit it points
  // at is `%(*objectname)`. Tags created by `tagCheckpoint` are annotated.
  const refs = await run(cwd, [
    'for-each-ref', '--format=%(objectname) %(*objectname) %(refname)', `refs/tags/guard/${segment}/`,
  ])
  if (refs.code !== 0) return shas
  for (const line of refs.stdout.split('\n')) {
    const [tagSha = '', commitSha = ''] = line.trim().split(' ')
    const sha = commitSha === '' ? tagSha : commitSha
    if (sha !== '') shas.add(sha)
  }
  return shas
}


/** Existing `guard/<run-id>` branch suffixes so auto-minted run ids never collide with leftover branches. */
export async function existingGuardBranches(cwd: string): Promise<string[]> {
  const refs = await run(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/guard/'])
  if (refs.code !== 0) return []
  return refs.stdout
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.startsWith('guard/'))
    .map(line => line.slice('guard/'.length))
    .filter(id => id !== '' && !id.includes('/'))
}

/**
 * Make sure the run worktree directory is ignored by the repository.
 *
 * `.git/info/exclude` is local-only and never committed, so the worktree stays
 * out of every commit without editing a tracked `.gitignore`.
 */
export async function excludeRunWorktreeRoot(cwd: string, relative: string): Promise<void> {
  const exclude = await run(cwd, ['rev-parse', '--git-path', 'info/exclude'])
  if (exclude.code !== 0) {
    throw new Error(`git rev-parse --git-path info/exclude failed: ${exclude.stderr.trim()}`)
  }
  const raw = exclude.stdout.trim()
  if (raw === '') throw new Error('git rev-parse --git-path info/exclude returned an empty path')
  const file = isAbsolute(raw) ? raw : join(cwd, raw)
  await mkdir(dirname(file), { recursive: true })
  let current = ''
  try {
    current = await readFile(file, 'utf8')
    await access(file, constants.W_OK)
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }
  const bare = relative.replace(/^\/+|\/+$/g, '')
  const entry = `${bare}/`
  const lines = current.split(/\r?\n/).map(line => line.trim())
  if (lines.some(line => line === entry || line === bare || line === `/${entry}` || line === `/${bare}`)) return
  const prefix = current === '' || current.endsWith('\n') ? current : `${current}\n`
  const temp = join(dirname(file), `.exclude.${process.pid}.${randomUUID()}.tmp`)
  await writeFile(temp, `${prefix}${entry}\n`, 'utf8')
  try {
    await rename(temp, file)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}

/**
 * Create the run's isolated worktree at `path` on its own new branch.
 *
 * `from` is the base revision the human picked in the dialog (`docs/23` §4.6):
 * a local branch name or a full commit id. Omitting it — or passing `''` keeps
 * the pre-4.1 behaviour byte for byte, a worktree based on `HEAD`.
 *
 * The main checkout keeps whatever branch and dirty files it already had; the
 * supervisor and the anchored session both work inside `path`. A leftover
 * branch with the same name is refused rather than silently checked out from an
 * older commit.
 */
export async function createRunWorktree(
  cwd: string,
  path: string,
  branch: string,
  from?: string,
  runner?: GitRunner,
): Promise<void> {
  const requested = from ?? ''
  const base = requested === '' ? 'HEAD' : requested
  // Validated BEFORE the first spawn: `base` becomes one argv element, so an
  // unvalidated `-evil` would read as an option and `a b` would split in two.
  if (!isSafeBaseBranchRef(base)) {
    throw new Error(`worktree base ref is invalid: ${requested}`)
  }
  const exec = runner ?? run
  const existing = await exec(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
  if (existing.code === 0) {
    throw new Error(`branch already exists: ${branch}`)
  }
  const add = await exec(cwd, ['worktree', 'add', '-b', branch, path, base])
  if (add.code !== 0) throw new Error(`git worktree add failed: ${add.stderr.trim()}`)
  if (runner === undefined) {
    await warmupWorktree(path, cwd)
  }
}

/** One strict dirty scan: a failed `git status` is a FAILURE, not "clean". */
export interface DirtyScan {
  readonly ok: boolean
  readonly paths: readonly string[]
  readonly stderr: string
  readonly code: number
}

/**
 * The dirty paths of one checkout, fail-CLOSED.
 *
 * `changedPaths()` answers `[]` when `git status` fails, which is right for its
 * callers ("could not read" must not fail a turn) and catastrophic for a gate:
 * a held `index.lock`, an unreadable index or a permission error would read as a
 * clean tree and let a merge or a forced cleanup delete uncommitted work. The
 * merge engine and the cleanup gate share this ONE strict scan and refuse on
 * exit != 0. `guardDir` is the run's own ledger directory, which is never the
 * task's work. `runner` defaults to this module's own git runner.
 *
 * It has no parser of its own: paths come from {@link statusScan} and
 * {@link dirtyPathsOf}, the ONE porcelain read and the ONE copy/rename rule
 * (`R` contributes both halves, `C` only its destination). A second parser here
 * used to disagree with `changedPaths`/`dirtyPathsOf` about copies.
 */
export async function dirtyPathsStrict(
  cwd: string,
  runner?: GitRunner,
  guardDir = '',
): Promise<DirtyScan> {
  const exec = runner ?? run
  const scan = await statusScan(cwd, exec)
  if (scan.code !== 0) return { ok: false, paths: [], stderr: scan.stderr, code: scan.code }
  const all = dirtyPathsOf(scan.entries)
  const paths = guardDir === ''
    ? all
    : all.filter(path => path !== guardDir && !path.startsWith(`${guardDir}/`))
  return { ok: true, paths, stderr: '', code: 0 }
}

/** `git worktree remove`；`force` 只在人二次确认之后才允许。 */
export async function removeWorktree(
  cwd: string,
  path: string,
  options: { readonly force?: boolean } = {},
  runner?: GitRunner,
): Promise<GitResult> {
  const exec = runner ?? run
  return await exec(cwd, ['worktree', 'remove', ...(options.force === true ? ['--force'] : []), path])
}

/** `git worktree prune`：清掉已被删除的检出的登记。 */
export async function pruneWorktrees(cwd: string, runner?: GitRunner): Promise<GitResult> {
  const exec = runner ?? run
  return await exec(cwd, ['worktree', 'prune'])
}

/** `git branch -d`：**只有**安全删除，绝不提供 `-D`（`docs/26` §二十二 Q7）。 */
export async function deleteMergedBranch(cwd: string, branch: string, runner?: GitRunner): Promise<GitResult> {
  const exec = runner ?? run
  return await exec(cwd, ['branch', '-d', branch])
}

/** 某前缀下本地 tag 的列举结果：列举失败时 `ok: false`，绝不伪装成「没有 tag」。 */
export interface TagListResult {
  readonly ok: boolean
  readonly tags: readonly string[]
  readonly code: number
  readonly stderr: string
}

/** 某前缀下的本地 tag 全名（`guard/<runId>/*`）。 */
export async function tagsUnderPrefix(cwd: string, prefix: string, runner?: GitRunner): Promise<TagListResult> {
  const exec = runner ?? run
  const result = await exec(cwd, ['for-each-ref', '--format=%(refname:short)', `refs/tags/${prefix}`])
  if (result.code !== 0) {
    return { ok: false, tags: [], code: result.code, stderr: result.stderr.trim() }
  }
  const tags = result.stdout.split('\n').map(line => line.trim()).filter(line => line.startsWith(prefix))
  return { ok: true, tags, code: 0, stderr: result.stderr.trim() }
}
