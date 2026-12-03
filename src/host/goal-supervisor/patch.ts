/**
 * Capture the task's dirty state as a patch without touching the working tree.
 *
 * Two things this must not do: fail because one of the paths is a deletion
 * (`git add -N` refuses a missing path and used to abort the whole capture), and
 * unstage work the human had already staged. Both are handled by only touching
 * paths that exist and by restoring exactly the index state we found.
 *
 * The function is now used for exactly one purpose: the anti-loss backup a human
 * rollback takes before it discards uncommitted work. A task that merely BLOCKS
 * never captures a patch — the working tree is untouched, so there is nothing to
 * preserve, and a run with dozens of blocked turns used to litter the repository
 * with dozens of them.
 */

import { execFile } from 'node:child_process'
import { lstat, mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { rollbackBackupDir } from './run-location'
import type { GuardStore } from './store'

function run(cwd: string, args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile('git', [...args], {
      cwd,
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true' },
    }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1
      resolve({ code, stdout, stderr })
    })
  })
}

/**
 * Paths that exist on disk; `git add -N` rejects the missing ones.
 *
 * `lstat`, not `access`/`stat`: both FOLLOW a symlink, so a dangling one read as
 * missing and never reached the patch — while the rollback still deleted the
 * worktree entry and its failure text claimed it had been saved. `git add -N`
 * accepts the link itself (mode 120000) and `git diff` records its target.
 */
async function existing(cwd: string, paths: readonly string[]): Promise<string[]> {
  const kept: string[] = []
  for (const path of paths) {
    try {
      await lstat(join(cwd, path))
      kept.push(path)
    } catch { /* a deleted path contributes through `git diff` only if tracked; skip it */ }
  }
  return kept
}

/**
 * Paths already staged before this capture, so they can be restored afterwards.
 *
 * `-z` and `--no-renames` are both required: with `core.quotepath` (the default)
 * git escapes a non-ASCII name as octal, so `中文.ts` never matched and the
 * capture ran `git add -N` on the human's staged file. The cleanup `git reset --`
 * then unstaged their work — a silent index change the user never asked for.
 */
async function stagedBefore(cwd: string): Promise<Set<string>> {
  const result = await run(cwd, ['diff', '--cached', '--name-only', '--no-renames', '-z'])
  if (result.code !== 0) return new Set()
  return new Set(result.stdout.split('\u0000').filter(entry => entry !== ''))
}

export interface BlockedPatch {
  /** Evidence file the captured diff was written to. */
  readonly path: string
  /**
   * Paths the written diff actually covers.
   *
   * A caller must never delete a path on the strength of a DIFFERENT path's
   * backup: the patch is built from the whole dirty set, so one unrelated dirty
   * file used to turn a single global "a patch exists" boolean into a licence to
   * remove every HEAD-absent scoped copy — including ones the diff never held.
   */
  readonly coveredPaths: ReadonlySet<string>
}

/** Save `git diff` (including untracked files) to `target`, reporting what it covered. */
async function captureWorktreePatch(
  cwd: string,
  target: string,
  paths: readonly string[],
): Promise<BlockedPatch | null> {
  if (paths.length === 0) return null
  const present = await existing(cwd, paths)
  const staged = await stagedBefore(cwd)
  const toAdd = present.filter(path => !staged.has(path))
  const added: string[] = []
  if (toAdd.length > 0) {
    // Batch all unstaged existing paths into a single `git add -N` call; fall
    // back to per-path only if git refuses one entry (e.g. an ignored path).
    const batch = await run(cwd, ['add', '-N', '--', ...toAdd])
    if (batch.code === 0) {
      added.push(...toAdd)
    } else {
      for (const path of toAdd) {
        const result = await run(cwd, ['add', '-N', '--', path])
        if (result.code === 0) added.push(path)
      }
    }
  }
  try {
    // `git diff` alone compares worktree against INDEX, so a change a subagent
    // already staged produced an empty patch and the rollback then cleared it
    // with no backup at all. `git diff HEAD` includes staged work; a repository
    // without a commit yet has no HEAD, and falls back to the index view.
    const head = await run(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'])
    const diff = head.code === 0
      ? await run(cwd, ['diff', 'HEAD', '--binary', '--', ...paths])
      : await run(cwd, ['diff', '--binary', '--', ...paths])
    if (diff.code !== 0) return null
    if (diff.stdout.trim() === '') return null
    // Read the covered paths from the SAME diff range and path list. Parsing the
    // binary patch headers would be fragile (a file may contain "diff --git"
    // lines); a second `--name-only` query answers exactly what the diff held.
    const names = head.code === 0
      ? await run(cwd, ['diff', 'HEAD', '--name-only', '--no-renames', '-z', '--', ...paths])
      : await run(cwd, ['diff', '--name-only', '--no-renames', '-z', '--', ...paths])
    if (names.code !== 0) return null
    const coveredPaths = new Set(names.stdout.split('\u0000').filter(entry => entry !== ''))
    try {
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, diff.stdout, 'utf8')
    } catch {
      // No backup on disk means NO ancestor may treat this path as covered: the
      // caller must refuse to delete what it could not preserve.
      return null
    }
    return { path: target, coveredPaths }
  } finally {
    // Unstage only what this capture introduced; a human's staged work survives.
    if (added.length > 0) await run(cwd, ['reset', '--', ...added])
  }
}

/**
 * Save `git diff` into the task's evidence directory.
 *
 * Kept for callers that still address a run-relative evidence file; the rollback
 * path now writes outside the repository through {@link captureRollbackBackup}.
 */
export async function captureBlockedPatch(
  cwd: string,
  store: GuardStore,
  taskId: string,
  paths: readonly string[],
  index: number,
): Promise<BlockedPatch | null> {
  return await captureWorktreePatch(cwd, join(store.root, 'tasks', taskId, 'evidence', `blocked-${index}.patch`), paths)
}

export interface RollbackBackupInput {
  readonly cwd: string
  /** The harness home: the backup lives in plugin data, never in the repository. */
  readonly home: string
  readonly runId: string
  readonly taskId: string
  readonly paths: readonly string[]
  /** Stable timestamp for the filename (tests pin it). */
  readonly now?: number
}

/**
 * Preserve the dirty work a rollback is about to reset or delete.
 *
 * The file goes to `<home>/dsh-context-redline/rollback-backups/<runId>/` — the
 * user's checkout gains nothing, not even a `.patch`. A null result means no
 * backup exists, and the caller must then refuse to delete the uncovered paths.
 */
export async function captureRollbackBackup(input: RollbackBackupInput): Promise<BlockedPatch | null> {
  if (input.paths.length === 0) return null
  const target = join(rollbackBackupDir(input.home, input.runId), `${input.taskId}-${input.now ?? Date.now()}.patch`)
  return await captureWorktreePatch(input.cwd, target, input.paths)
}
