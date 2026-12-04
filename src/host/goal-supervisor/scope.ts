/**
 * Scope-change requests: the only legal way for a task to grow its write scope.
 *
 * A request lives in `requests/<file>.json`. Normal business paths are approved
 * deterministically (no human round-trip in an unattended run); sensitive paths,
 * a scope that would grant the whole workspace, or a task that already expanded
 * three times wait for a human.
 *
 * Two properties matter here because the request files are writable by the model:
 *   - a request is only ever written back to the file it was read from, and its
 *     `id` never becomes a path segment (the old code did `scope-${taskId}-${id}`,
 *     so `id: "../../tasks"` escaped the directory);
 *   - a wildcard that would cover everything (`**`, `*`, `.`, empty) is treated
 *     as sensitive, so it can never be auto-approved into a blanket grant.
 */

import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { blobAt, matchesGlob, normalizeScopePath, pathInScope, scopesOverlap } from './git'
import { GUARD_SCHEMA_VERSION } from './schema'
import type { GuardEvent, GuardState, GuardTask, ScopeChangeRequest } from './schema'
import type { GuardStore } from './store'

/**
 * Directories that must never be granted automatically, matched case-insensitively.
 *
 * The leading `(?:^|\/)` matters: `packages/app/node_modules/**` and
 * `sub/.git/config` reach a guarded tree from a subdirectory, which an anchored
 * `^node_modules` pattern missed. `docs/guard` is separate because it is two
 * segments: granting it would let a task edit another run's ledger.
 */
const SENSITIVE_DIRS: readonly RegExp[] = [
  /(?:^|\/)(?:\.github|\.git|\.guard|infra|vendor|node_modules|\.husky)(?:\/|$)/i,
  /(?:^|\/)docs\/guard(?:\/|$)/i,
]
const SENSITIVE_FILES: readonly RegExp[] = [
  /(?:^|\/)\.env(?:\..*)?$/i,
  /(?:^|\/)docker-compose[^/]*$/i,
  /(?:^|\/)package(?:-lock)?\.json$/i,
  /(?:^|\/)SECURITY[^/]*$/i,
  /(?:^|\/)\.npmrc$/i,
  /(?:^|\/)\.gitlab-ci\.yml$/i,
]

/**
 * Representative guarded names a wildcard would have to reach.
 *
 * Testing the static NAME PREFIX was both too narrow (`config/?env` and
 * `config/*env*` have an empty prefix) and too wide (`src/s*.ts` was read as a
 * truncated `security`, so ordinary source work waited for a human). Matching
 * the glob against real names answers the only question that matters: can it
 * spell one of them?
 */
const SENSITIVE_SAMPLES: readonly string[] = [
  '.env', '.env.local', '.npmrc', 'package.json', 'package-lock.json',
  'docker-compose.yml', 'SECURITY.md', '.gitlab-ci.yml',
]

/**
 * Representative guarded DIRECTORIES, expressed as one file below each.
 *
 * A wildcard can also TRUNCATE a directory name (`vend*`, `node_mod*`), and a
 * trailing wildcard matches everything below itself, so the literal directory
 * rules are not enough on their own.
 */
const SENSITIVE_DIR_SAMPLES: readonly string[] = [
  '.github/x', '.git/config', '.guard/x', 'infra/x', 'vendor/x', 'node_modules/x', '.husky/x', 'docs/guard/x',
]

/** Single-segment guarded directory names, matched case-insensitively. */
const SENSITIVE_DIR_NAMES: readonly string[] = [
  '.github', '.git', '.guard', 'infra', 'vendor', 'node_modules', '.husky',
]

/** Request and task ids are opaque labels, never path fragments. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/

/**
 * One normalization for every scope decision; it lives in `git.ts` next to the
 * matcher so the sensitive check, the matcher and the ledger cannot disagree.
 */
export { normalizeScopePath }

/**
 * True when one glob SEGMENT can spell one guarded directory name.
 *
 * macOS's default filesystem is case-insensitive, so the comparison is too:
 * `sub/.G*` + `/config` reaches `sub/.git/config` exactly like the lowercase form.
 */
function segmentSpellsName(segment: string, name: string): boolean {
  return matchesGlob(name.toLowerCase(), segment.toLowerCase())
}

/**
 * True when a DIRECTORY segment of `glob` can spell a guarded directory.
 *
 * The old check looked at the last segment only (and returned early for a
 * trailing `**`), so `docs/g*` + `/**`, `sub/.g*` + `/config` and
 * `packages/node_mod*` + `/**` were all auto-approved: `git status` then
 * reported paths under `.git`, `node_modules` or another run's `docs/guard`. A
 * trailing `**` is still a directory GRANT, not a truncated name, so
 * `docs/**` + `/*.txt` stays ordinary work; the segments BEFORE it are
 * inspected like any other.
 */
function directorySegmentSpellsGuarded(segments: readonly string[]): boolean {
  const dirs = [...segments]
  const last = dirs.at(-1) ?? ''
  // A final `name.ext` segment is a filename pattern, not a directory name.
  if (/^[^./][^/]*\.[A-Za-z0-9]+$/.test(last)) dirs.pop()
  for (let index = 0; index < dirs.length; index += 1) {
    const segment = dirs[index] ?? ''
    if (!/[*?]/.test(segment)) continue
    // `**` is a directory grant, not a name that happens to be empty.
    if (segment === '**') continue
    if (SENSITIVE_DIR_NAMES.some(name => segmentSpellsName(segment, name))) return true
    // `docs` + the NEXT segment is a two-segment guarded name (`docs/guard`).
    if (index > 0 && (dirs[index - 1] ?? '').toLowerCase() === 'docs'
      && segmentSpellsName(segment, 'guard')) return true
  }
  return false
}

/** True when a wildcard entry can spell a guarded file or directory name. */
function wildcardHitsSensitivePath(glob: string): boolean {
  const segments = glob.split('/')
  const last = segments.at(-1) ?? ''
  // Inspect the directory segments FIRST: `docs/g*/**` is a directory grant whose
  // own name still spells `docs/guard`, which the old early return skipped.
  if (directorySegmentSpellsGuarded(segments)) return true
  // A trailing `**` is a directory grant, not a file name pattern: `src/**`
  // stays auto-approvable (`src/.env` itself is still caught by SENSITIVE_FILES).
  if (last === '**') return false
  const slash = glob.lastIndexOf('/')
  const dir = slash < 0 ? '' : glob.slice(0, slash + 1)
  // Case-insensitive on BOTH sides: `src/Package.jso*` names `package.json` on
  // the same case-insensitive disks that made the directory bypass possible.
  const lowerGlob = glob.toLowerCase()
  const hits = (sample: string): boolean => matchesGlob(sample.toLowerCase(), lowerGlob)
    || (dir !== '' && matchesGlob(`${dir}${sample}`.toLowerCase(), lowerGlob))
  return SENSITIVE_SAMPLES.some(hits) || SENSITIVE_DIR_SAMPLES.some(hits)
}

export function isSensitivePath(path: string): boolean {
  const normalized = normalizeScopePath(path)
  // The root keeps its leading slash now (it is no longer folded to `''`), so
  // the empty-string check alone left `isSensitivePath('/')` false while
  // `isBroadScopePath('/')` was already true. Every absolute path reaches the
  // filesystem root; none of them may be auto-approved.
  if (normalized === '' || normalized === '/' || isAbsolute(normalized)) return true
  // A glob can spell a sensitive target without containing its name
  // (`config/.env*`, `src/package.jso*`, `src/?ackage.json`), so any wildcard is
  // checked against representative names and the directory rules.
  if (/[*?]/.test(normalized)) {
    if (SENSITIVE_DIRS.some(pattern => pattern.test(normalized))) return true
    if (wildcardHitsSensitivePath(normalized)) return true
    const asLiteral = normalizeScopePath(normalized.replace(/[*?]+/g, ''))
    if (SENSITIVE_DIRS.some(pattern => pattern.test(asLiteral))) return true
    if (SENSITIVE_FILES.some(pattern => pattern.test(asLiteral))) return true
    return false
  }
  return SENSITIVE_DIRS.some(pattern => pattern.test(normalized))
    || SENSITIVE_FILES.some(pattern => pattern.test(normalized))
}

/**
 * A scope entry that would grant the whole workspace.
 *
 * `src/**` is a directory grant and stays auto-approvable; `**`, `*`, `.`, an
 * empty string, or a wildcard in the FIRST segment (a star followed by a slash)
 * would cover everything and must reach a human. The last case matters: such a
 * pattern also matches `.github/workflows/ci.yml`, `.git/config` and
 * `infra/prod.tf` in one entry.
 */
export function isBroadScopePath(path: string): boolean {
  const normalized = normalizeScopePath(path)
  if (normalized === '' || normalized === '.') return true
  if (normalized.startsWith('**')) return true
  const head = normalized.split('/')[0] ?? ''
  // A wildcard at the top level is no anchor at all.
  if (head === '' || head === '.' || head === '..' || /[*?]/.test(head)) return true
  // Without a separator the glob has no directory anchor: `*`, `?.ts`, `**/*.yml`.
  return !normalized.includes('/') && /[*?]/.test(normalized)
}

/** A declared path must be relative, non-empty and free of `..` segments. */
export function isSafeScopePath(path: unknown): path is string {
  if (typeof path !== 'string') return false
  const trimmed = path.trim()
  if (trimmed === '') return false
  const normalized = normalizeScopePath(trimmed)
  // `.` and `./` fold to an empty segment list. An empty scope is not a harmless
  // no-op: `matchesGlob(path, '')` accepts every path, so accepting it here would
  // turn a dot request into a whole-workspace grant. The absolute root (`/`)
  // keeps its leading slash and is refused by `isAbsolute` below.
  if (normalized === '') return false
  // `normalizeScopePath('C:/')` drops the trailing separator and returns `'C:'`,
  // which the old `/^[A-Za-z]:\//` test no longer matched — so a Windows drive
  // ROOT was accepted as a safe relative scope. Match the bare drive too.
  if (isAbsolute(normalized) || /^[A-Za-z]:(?:\/|$)/.test(normalized)) return false
  // Segment-level check: `src/..` escapes exactly like `../src` does.
  if (normalized.split('/').includes('..')) return false
  return true
}

interface PendingEntry {
  /** File name inside `requests/`; the only name ever written back. */
  readonly file: string
  readonly request: ScopeChangeRequest
}

/** Read one request file; `null` when it is malformed or unsafe. */
function parseRequest(raw: string, taskId: string): ScopeChangeRequest | null {
  let parsed: Partial<ScopeChangeRequest>
  try {
    parsed = JSON.parse(raw) as Partial<ScopeChangeRequest>
  } catch {
    return null
  }
  if (parsed.status !== 'pending' || parsed.taskId !== taskId) return null
  if (parsed.version !== GUARD_SCHEMA_VERSION) return null
  if (typeof parsed.id !== 'string' || !SAFE_ID.test(parsed.id)) return null
  if (!Array.isArray(parsed.addedPaths)) return null
  if (!parsed.addedPaths.every(isSafeScopePath)) return null
  if (parsed.addedPaths.length === 0) return null
  // Store and decide on the normalized form only: `././src/a.ts` and `src\a.ts`
  // used to be approved verbatim and then never match a git-reported path.
  return { ...parsed, addedPaths: [...new Set(parsed.addedPaths.map(normalizeScopePath))] } as ScopeChangeRequest
}

async function readPendingEntries(store: GuardStore, taskId: string): Promise<PendingEntry[]> {
  const dir = join(store.root, 'requests')
  let entries: string[] = []
  try { entries = await readdir(dir) } catch { return [] }
  const found: PendingEntry[] = []
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue
    const file = basename(entry)
    try {
      const request = parseRequest(await readFile(join(dir, file), 'utf8'), taskId)
      if (request !== null) found.push({ file, request })
    } catch { /* a malformed request is ignored, never trusted */ }
  }
  return found
}

export async function readPendingRequests(store: GuardStore, taskId: string): Promise<ScopeChangeRequest[]> {
  return (await readPendingEntries(store, taskId)).map(entry => entry.request)
}

/** Write a decided request back to the file it came from. */
async function writeRequest(store: GuardStore, entry: PendingEntry, request: ScopeChangeRequest): Promise<void> {
  const file = basename(entry.file)
  if (!file.endsWith('.json')) return
  await writeFile(join(store.root, 'requests', file), `${JSON.stringify(request, null, 2)}\n`, 'utf8')
}

export interface ScopeOutcome {
  readonly state: GuardState
  readonly events: GuardEvent[]
  readonly pending: readonly ScopeChangeRequest[]
  readonly approved: readonly ScopeChangeRequest[]
}

/**
 * Decide pending requests for one task; never touches files outside the request
 * files.
 *
 * `siblings` carries the scopes of tasks audited in the same turn: an approval
 * that intersects another in-flight task would let the first finisher commit a
 * sibling's half-finished file, so such a request goes to a human instead.
 */
export async function processScopeRequests(
  store: GuardStore,
  state: GuardState,
  task: GuardTask,
  siblings: readonly (readonly string[])[] = [],
): Promise<ScopeOutcome> {
  const pending = await readPendingEntries(store, task.id)
  if (pending.length === 0) return { state, events: [], pending: [], approved: [] }
  const events: GuardEvent[] = []
  const approved: ScopeChangeRequest[] = []
  const waiting: ScopeChangeRequest[] = []
  // Re-normalize the existing entries too: a ledger written before the shared
  // normalizer existed may still hold `./x` forms that never matched.
  let scope = [...new Set(task.scope.map(normalizeScopePath))]
  let approvedCount = task.scopeApprovedCount
  for (const entry of pending) {
    const { request } = entry
    const sensitive = request.addedPaths.some(path => isSensitivePath(path) || isBroadScopePath(path))
    const conflicts = siblings.some(scope => scopesOverlap(request.addedPaths, scope))
    const needsHuman = sensitive || conflicts || approvedCount >= 3
    const at = Date.now()
    if (needsHuman) {
      const updated: ScopeChangeRequest = {
        ...request,
        requiresHuman: true,
        decisionNote: sensitive
          ? '敏感路径或整仓通配需要人工批准'
          : conflicts ? '与同批并行任务的 scope 相交，等待人工批准' : '扩范围次数已达 3 次',
      }
      await writeRequest(store, entry, updated)
      waiting.push(updated)
      events.push({ type: 'scope.request', at, requestId: request.id, taskId: task.id, paths: [...request.addedPaths] })
      continue
    }
    const updated: ScopeChangeRequest = {
      ...request, requiresHuman: false, status: 'approved', decidedBy: 'adjudicator',
      decisionNote: '常规业务路径，自动批准', decidedAt: at,
    }
    await writeRequest(store, entry, updated)
    approved.push(updated)
    scope = [...new Set([...scope, ...request.addedPaths])]
    approvedCount += 1
    events.push({ type: 'scope.approved', at, requestId: request.id, taskId: task.id, paths: [...request.addedPaths], by: 'adjudicator' })
  }
  // Apply onto the CURRENT task row, not the snapshot the caller captured: the
  // caller may have refreshed status/probe fields in between.
  const current = state.tasks.find(item => item.id === task.id) ?? task
  const tasks = state.tasks.map(item => item.id === task.id
    ? { ...current, scope, scopeApprovedCount: approvedCount }
    : item)
  return { state: { ...state, tasks, updatedAt: Date.now() }, events, pending: waiting, approved }
}

// ── test/lint-only automatic adaptation (阶段 3 · G2) ────────────────────────
//
// `enforce` must keep every src/config/doc write 100% hard-blocked. There is one
// class of out-of-scope change that is neither product code nor a scope grab: a
// task's probes fail only because an EXISTING unit-test file needs a one-line
// adaptation (a renamed symbol, a new import, a formatting rule). Stopping the
// whole run and waiting for a human there is pure friction, so this narrow rule
// may approve it — but only when every one of these proofs holds:
//
//   1. every path is an existing `tests/**/*.spec.ts(x)` file at the task's
//      base commit (a NEW test file is a deliverable, not an adaptation);
//   2. no path is inside another task's scope;
//   3. every enabled probe already passed (the adaptation is the last mile,
//      never a way to skip a red probe);
//   4. the task has not exhausted its own automatic budget.
//
// Anything else — one `src/` path, one config, one doc, one new test file —
// falls straight back to the historical hard block.

/** How many test-only adaptations one task may receive automatically. */
export const AUTO_TEST_SCOPE_LIMIT = 3

/** An EXISTING unit-test file under `tests/`, and nothing else. */
const EXISTING_SPEC = /^tests\/(?:[^/]+\/)*[^/]+\.(?:spec|test)\.tsx?$/

/** True when `path` is shaped like one existing unit-test file. */
export function isExistingSpecPath(path: string): boolean {
  const normalized = normalizeScopePath(path)
  // `[^/]+` alone would accept `tests/../src/x.spec.ts`; a path with a `..`
  // segment is never an existing test inside the workspace.
  if (normalized.split('/').includes('..')) return false
  return EXISTING_SPEC.test(normalized)
}

export type AutoTestScopeDecision =
  | { readonly ok: true; readonly paths: readonly string[]; readonly index: number }
  | { readonly ok: false; readonly reason: string }

/**
 * Decide whether one out-of-scope set is exactly the narrow test adaptation.
 *
 * Pure except for the `git cat-file` proof that every file existed at the base
 * commit; the caller owns the probe verdict it passes in.
 */
export async function decideAutoTestScope(input: {
  readonly cwd: string
  readonly task: GuardTask
  readonly tasks: readonly GuardTask[]
  readonly paths: readonly string[]
  readonly baseCommit?: string
  readonly probesAllPass: boolean
}): Promise<AutoTestScopeDecision> {
  const paths = [...new Set(input.paths.map(normalizeScopePath))]
  if (paths.length === 0) return { ok: false, reason: '没有越界文件' }
  if (!input.probesAllPass) return { ok: false, reason: '探针未全部通过' }
  const count = input.task.autoScopeApprovedCount ?? 0
  if (count >= AUTO_TEST_SCOPE_LIMIT) {
    return { ok: false, reason: `本任务自动放行已达 ${AUTO_TEST_SCOPE_LIMIT} 次` }
  }
  if (input.baseCommit === undefined || input.baseCommit === '') {
    return { ok: false, reason: '没有基线提交，无法证明测试文件既存' }
  }
  for (const path of paths) {
    // Same safe-path predicate every other scope decision uses: relative,
    // non-empty, no `..`, no absolute/drive root. Kept BEFORE the shape test so
    // a crafted `tests/../…` never reaches the filesystem or git.
    // Widened on purpose: `isSafeScopePath` is a type predicate, and on a
    // `string` it narrows the false branch to `never` (which the lint treats as
    // an invalid template value).
    const unknownPath: unknown = path
    if (!isSafeScopePath(unknownPath)) return { ok: false, reason: `${String(unknownPath)} 不是安全的相对路径` }
    if (!isExistingSpecPath(path)) return { ok: false, reason: `${path} 不是 tests/ 下的既有单测文件` }
    if (isSensitivePath(path) || isBroadScopePath(path)) return { ok: false, reason: `${path} 属于敏感或整仓路径` }
    if (await blobAt(input.cwd, input.baseCommit, path) === 'absent') {
      return { ok: false, reason: `${path} 不在基线提交中（新建文件不是适配）` }
    }
    // It must still BE there: deleting an existing test is not an adaptation,
    // and `git rev-parse <base>:<path>` alone would happily approve the delete.
    // `lstat`: a symlink swapped in for the spec must not become a write window
    // (the audit's `stat` used to follow it and answer "regular file").
    const present = await lstat(join(input.cwd, path))
      .then(info => info.isFile() && !info.isSymbolicLink())
      .catch(() => false)
    if (!present) return { ok: false, reason: `${path} 已被删除，删除既有测试不是适配` }
    const owner = input.tasks.find(item => item.id !== input.task.id && pathInScope(path, item.scope))
    if (owner !== undefined) return { ok: false, reason: `${path} 落在任务 ${owner.id} 的 scope 内` }
  }
  return { ok: true, paths, index: count + 1 }
}

/**
 * Write the approved audit record `requests/scope-auto-<taskId>-<n>.json`.
 *
 * The file is the human-auditable half of the decision; the same request id is
 * appended to `state.jsonl` by the caller. A task id that is not a safe label
 * never becomes a path segment.
 */
export async function writeAutoTestScopeAudit(
  store: GuardStore,
  taskId: string,
  decision: Extract<AutoTestScopeDecision, { ok: true }>,
): Promise<ScopeChangeRequest> {
  if (!SAFE_ID.test(taskId)) throw new Error('task id is not a safe audit file label')
  const dir = join(store.root, 'requests')
  await mkdir(dir, { recursive: true })
  const at = Date.now()
  const request: ScopeChangeRequest = {
    version: GUARD_SCHEMA_VERSION,
    id: `auto-${taskId}-${decision.index}`,
    taskId,
    requestedBy: 'main',
    reason: 'enforce 模式下 tests/ 既有单测的窄口径适配（探针全过、未触及他人 scope）',
    addedPaths: [...decision.paths],
    evidenceIds: [],
    requiresHuman: false,
    status: 'approved',
    decidedBy: 'auto',
    decisionNote: '自动放行：仅 tests/ 既有单测文件；探针全过；未触及他人 scope',
    createdAt: at,
    decidedAt: at,
  }
  await writeFile(join(dir, `scope-auto-${taskId}-${decision.index}.json`), `${JSON.stringify(request, null, 2)}\n`, 'utf8')
  return request
}

/** Apply an approved test adaptation onto the task's declared scope. */
export function applyAutoTestScope(
  state: GuardState,
  taskId: string,
  decision: Extract<AutoTestScopeDecision, { ok: true }>,
): GuardState {
  return {
    ...state,
    tasks: state.tasks.map(task => task.id === taskId
      ? {
        ...task,
        scope: [...new Set([...task.scope, ...decision.paths])],
        autoScopeApprovedCount: decision.index,
      }
      : task),
    updatedAt: Date.now(),
  }
}
