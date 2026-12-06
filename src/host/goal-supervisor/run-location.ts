/**
 * Where one supervisor run lives on disk, and how its short claim is stored.
 *
 * Historical runs kept their whole machine ledger inside the user's repository
 * (`docs/guard/<run-id>`), which made a long run look like source work. That
 * layout stays readable forever, but a NEW run belongs to the plugin unless the
 * human explicitly asks for a workspace copy:
 *
 *   - `plugin-data`      `<dshHome>/dsh-context-redline/runs/<runId>/` (default with a home)
 *   - `workspace-ignored` `<cwd>/.guard/runs/<runId>` (added to `.git/info/exclude`)
 *   - `legacy-docs`      `<cwd>/docs/guard/<runId>` (old ledgers, and the compat
 *                         default when no harness home is available)
 *
 * Every reader asks this module instead of spelling `docs/guard` itself, so a
 * run discovered under any of the three layouts is found again after a restart.
 */

import type { Dirent } from 'node:fs'
import { readdir, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { REDLINE_DATA_DIR_NAME } from '../../shared/redline-paths'
import { SAFE_RUN_ID } from './run-id'
import { notesSnapshot } from './evidence'
import { clipBytes } from './evidence'
import type { RunMeta, StorageMode } from './schema'

export type { StorageMode }

/** Probe order: the plugin-owned copy wins over a workspace copy and the old layout. */
export const STORAGE_MODE_ORDER: readonly StorageMode[] = ['plugin-data', 'workspace-ignored', 'legacy-docs']

/** Entry point of the `.git/info/exclude` line a workspace copy writes. */
export const WORKSPACE_IGNORED_EXCLUDE = '.guard/runs'

/** How many run directories one scan may inspect before it gives up. */
const MAX_SCAN_ENTRIES = 400

/** True when `value` is one of the three known storage modes. */
export function isStorageMode(value: unknown): value is StorageMode {
  return value === 'plugin-data' || value === 'workspace-ignored' || value === 'legacy-docs'
}

/**
 * The storage mode a ledger declares.
 *
 * A ledger written before the field existed has no `storageMode`, and for a
 * long time the only layout was `docs/guard` — so "missing" means legacy, never
 * "unknown, refuse to read".
 */
export function storageModeOf(meta: Pick<RunMeta, 'storageMode'> | null | undefined): StorageMode {
  const declared = meta?.storageMode
  return isStorageMode(declared) ? declared : 'legacy-docs'
}

/**
 * The default DeepSeek Harness home, used ONLY to discover a run when the host
 * service is absent (a unit test, or a caller that was not updated yet).
 *
 * Writing never falls back to it: `prepareGuardRun` requires the explicit home
 * its caller received from `dshHomePath()`, so a test cannot silently create a
 * ledger in the user's real home.
 */
export function defaultDshHome(): string {
  const fromEnv = process.env.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return join(homedir(), '.dsh')
}

/**
 * The harness home itself, or `null` when this composition exposes none.
 *
 * This is the ONE place in our code allowed to ask the host for its home
 * (namespace-contract face 7): every data path is built here, next to
 * {@link REDLINE_DATA_DIR_NAME}, so no other module ever joins a home of its
 * own. `dshHomePath(...)` is the host's own joiner, so calling it with no
 * segments asks for the home directory itself.
 *
 * `null` is meaningful and never guessed: a caller that receives it must skip
 * the plugin-data layout instead of substituting {@link defaultDshHome}, or a
 * bare composition would adopt a ledger from the user's real home.
 */
export function harnessHomeOf(ctx: { get?(name: string): unknown } | null | undefined): string | null {
  // A service registry that throws is "no home", exactly like a missing one: the
  // caller only ever decides between "plugin-data addressable" and "not".
  let homePath: unknown
  try {
    homePath = ctx?.get?.('dshHomePath')
  } catch {
    return null
  }
  if (typeof homePath !== 'function') return null
  try {
    const value = (homePath as () => unknown)()
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
  } catch {
    return null
  }
}

/** `<home>/.dsh-context-redline/runs` equivalent, shared by every plugin-data run. */
export function pluginDataRunsRoot(home: string): string {
  return join(home, REDLINE_DATA_DIR_NAME, 'runs')
}

/** Root of one plugin-data run. */
export function pluginDataRunRoot(home: string, runId: string): string {
  return join(pluginDataRunsRoot(home), runId)
}

/** Root of one workspace-ignored run. */
export function workspaceIgnoredRunRoot(cwd: string, runId: string): string {
  return join(cwd, '.guard', 'runs', runId)
}

/** Root of one historical `docs/guard` run. */
export function legacyRunRoot(cwd: string, runId: string): string {
  return join(cwd, 'docs', 'guard', runId)
}

/** Where a rollback keeps the dirty work it is about to discard. */
export function rollbackBackupDir(home: string, runId: string): string {
  return join(home, REDLINE_DATA_DIR_NAME, 'rollback-backups', runId)
}

/**
 * Workspace-relative form of the ledger directory, or `''` when the ledger is
 * outside the checkout (plugin-data).
 *
 * Every `git status`/diff reader excludes this prefix, because the ledger's own
 * churn must never read as the task's work.
 */
export function guardDirRelOf(mode: StorageMode, runId: string): string {
  if (mode === 'legacy-docs') return `docs/guard/${runId}`
  if (mode === 'workspace-ignored') return `.guard/runs/${runId}`
  return ''
}

/**
 * The path label the model may be shown.
 *
 * A plugin-data run is addressed by its absolute path (it is outside the
 * workspace); the two in-workspace layouts are addressed relatively.
 */
export function runDirLabel(mode: StorageMode, root: string, runId: string): string {
  if (mode === 'plugin-data') return root
  return guardDirRelOf(mode, runId)
}

export interface RunRootInput {
  readonly cwd: string
  readonly runId: string
  readonly mode: StorageMode
  /** Harness home; required by `plugin-data`. */
  readonly home?: string | null
}

/** Resolve the explicit root for one mode; throws only for an unsatisfiable request. */
export function runRootFor(input: RunRootInput): { readonly mode: StorageMode; readonly root: string } {
  if (!SAFE_RUN_ID.test(input.runId)) throw new Error('run id is invalid')
  if (input.mode === 'plugin-data') {
    // Writing into plugin data requires an EXPLICIT home: falling back to the
    // default one here would let a unit test create a ledger in the real user
    // home. Discovery (`locateRunRoot`) may fall back; creation may not.
    const home = input.home === undefined || input.home === null ? null : homeOf(input.home)
    if (home === null) throw new Error('run storage mode plugin-data needs a harness home')
    return { mode: input.mode, root: pluginDataRunRoot(home, input.runId) }
  }
  const root = input.mode === 'workspace-ignored'
    ? workspaceIgnoredRunRoot(input.cwd, input.runId)
    : legacyRunRoot(input.cwd, input.runId)
  return { mode: input.mode, root }
}

export interface RunLocationInput {
  readonly cwd: string
  readonly runId: string
  /**
   * Checkout that must own this run. A ledger recorded for another workspace is
   * not "this run": plugin data is a single directory shared by every project.
   */
  readonly workspace?: string
  /**
   * Harness home. `null` means "no home, do not look at plugin data"; omitting
   * it resolves {@link defaultDshHome} so a caller that was not updated can
   * still find the run.
   */
  readonly home?: string | null
}

export interface RunLocation {
  readonly mode: StorageMode
  readonly root: string
}

/** `null` means "no home available", which rules out plugin-data only. */
function homeOf(home: string | null | undefined): string | null {
  if (home === null) return null
  if (typeof home === 'string') {
    const trimmed = home.trim()
    return trimmed === '' ? null : trimmed
  }
  return defaultDshHome()
}

function candidateRoot(mode: StorageMode, input: RunLocationInput): string | null {
  if (!SAFE_RUN_ID.test(input.runId)) return null
  if (mode === 'plugin-data') {
    const home = homeOf(input.home)
    return home === null ? null : pluginDataRunRoot(home, input.runId)
  }
  if (mode === 'workspace-ignored') return workspaceIgnoredRunRoot(input.cwd, input.runId)
  return legacyRunRoot(input.cwd, input.runId)
}

/**
 * How many resolved spellings one process remembers.
 *
 * `scanRuns` walks every run of a shared plugin-data directory on every card
 * refresh, so an unbounded cache would grow with the number of projects the
 * human ever opened. Overflow clears the whole map rather than evicting one
 * entry: a wrong-but-cheap cache is worse than a cold one, and clearing is the
 * only policy that cannot leave a stale answer behind.
 */
const REALPATH_CACHE_LIMIT = 512

/**
 * How long one resolved spelling stays valid.
 *
 * A resolution is not a fact for the lifetime of a process: a `dsh web` runs for
 * days, and a symlink can be repointed (`/work/cur -> repoA` becomes `-> repoB`).
 * An entry that never expired kept answering for the OLD repository, so
 * `ownedBy` attributed a checkout to a workspace it no longer lives in until the
 * 512-entry ceiling happened to clear the table. Five seconds is comfortably
 * longer than one card refresh cycle — which is the whole point of the cache —
 * and short enough that a repointed link is noticed on the next poll.
 */
const REALPATH_CACHE_TTL_MS = 5_000

interface RealpathCacheEntry {
  readonly value: string
  /** Monotonic timestamp of the resolution, compared against the TTL. */
  readonly at: number
}

/**
 * Resolved spelling of one path, memoized per process for at most one TTL.
 *
 * `null` (unresolvable) is deliberately NOT cached: a directory can appear
 * later, and caching a failure would hide a real ledger for the rest of the
 * process. The cost is one `fs.realpath` per missing path per call, which is
 * the same order as the `readFile` that already failed.
 */
const realpathCache = new Map<string, RealpathCacheEntry>()

/** The clock the cache ages against; a test seam exists only to cross the TTL. */
let realpathClock: () => number = () => performance.now()
let realpathTtlMs = REALPATH_CACHE_TTL_MS

/**
 * Override the cache clock/TTL and start from an empty table.
 *
 * Test-only seam, in the same injected-clock style the session controller uses
 * for its cold-read delays: with a real 5-second TTL a spec would have to sleep
 * to prove an entry expires, and a `ttlMs: 0` spec would disable the very caching
 * it asserts. Returns the restore function so one test cannot leak its clock into
 * the next.
 */
export function configureRealpathCache(
  options: { readonly ttlMs?: number; readonly now?: () => number } = {},
): () => void {
  const previousNow = realpathClock
  const previousTtl = realpathTtlMs
  if (options.now !== undefined) realpathClock = options.now
  if (options.ttlMs !== undefined) realpathTtlMs = options.ttlMs
  realpathCache.clear()
  return () => {
    realpathClock = previousNow
    realpathTtlMs = previousTtl
    realpathCache.clear()
  }
}

async function cachedRealpath(path: string): Promise<string | null> {
  const now = realpathClock()
  const hit = realpathCache.get(path)
  // Lazy expiry: an entry past its TTL is simply not a hit, and the resolution
  // below overwrites it. Nothing sweeps the map, so an idle process pays nothing.
  if (hit !== undefined && now - hit.at < realpathTtlMs) return hit.value
  let resolved: string
  try {
    resolved = await realpath(path)
  } catch {
    return null
  }
  if (realpathCache.size >= REALPATH_CACHE_LIMIT) realpathCache.clear()
  realpathCache.set(path, { value: resolved, at: realpathClock() })
  return resolved
}

/**
 * True when the ledger may belong to `workspace` (legacy ledgers never recorded one).
 *
 * The recorded spelling and the caller's spelling are frequently two names for
 * one directory: macOS answers `/var/...` from `mkdtemp` and `/private/var/...`
 * from `git`, and a user can reach the same repository through a symlink. A
 * literal `===` therefore split one workspace in two — which read as "this run
 * belongs to somebody else" for the project that actually owns it. The literal
 * comparison stays first (it is the common case and costs nothing); only a
 * mismatch pays for two `realpath` calls, and an unresolvable side answers
 * `false` — an ownership claim needs positive proof, never a guess.
 */
async function ownedBy(meta: RunMeta, workspace: string | undefined): Promise<boolean> {
  if (workspace === undefined) return true
  const recorded = meta.workspace
  if (typeof recorded !== 'string' || recorded === '') return true
  if (recorded === workspace) return true
  const left = await cachedRealpath(recorded)
  if (left === null) return false
  const right = await cachedRealpath(workspace)
  if (right === null) return false
  return left === right
}

/** One run's `run.json`, or `null` when it is missing or unusable. Never throws. */
export async function readRunMetaAt(root: string): Promise<RunMeta | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(root, 'run.json'), 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return null
    const meta = parsed as RunMeta
    return typeof meta.runId === 'string' && meta.runId !== '' ? meta : null
  } catch {
    return null
  }
}

/**
 * Find where one run actually lives, probing plugin-data first.
 *
 * A corrupt or half-written `run.json` is skipped rather than thrown: the run is
 * simply not locatable there, and the next layout is still worth a look.
 */
export async function locateRunRoot(input: RunLocationInput): Promise<RunLocation | null> {
  for (const mode of STORAGE_MODE_ORDER) {
    const root = candidateRoot(mode, input)
    if (root === null) continue
    const meta = await readRunMetaAt(root)
    if (meta !== null && await ownedBy(meta, input.workspace)) return { mode, root }
  }
  return null
}

export interface ScannedRun extends RunLocation {
  readonly runId: string
  readonly meta: RunMeta
}

/**
 * Every readable run of one workspace, across all three layouts.
 *
 * Bounded on purpose: the plugin-data directory is shared by every workspace and
 * may accumulate runs for years, and a status read runs on every card refresh.
 */
export async function scanRuns(input: {
  readonly cwd: string
  readonly home?: string | null
  /** Only runs recorded for this checkout (a legacy ledger always matches). */
  readonly workspace?: string
}): Promise<ScannedRun[]> {
  const found: ScannedRun[] = []
  const seen = new Set<string>()
  for (const mode of STORAGE_MODE_ORDER) {
    const base = mode === 'plugin-data'
      ? (homeOf(input.home) === null ? null : pluginDataRunsRoot(homeOf(input.home) as string))
      : mode === 'workspace-ignored'
        ? join(input.cwd, '.guard', 'runs')
        : join(input.cwd, 'docs', 'guard')
    if (base === null) continue
    let entries: Dirent[] = []
    try { entries = await readdir(base, { withFileTypes: true }) } catch { continue }
    for (const entry of entries.slice(0, MAX_SCAN_ENTRIES)) {
      if (!entry.isDirectory() || !SAFE_RUN_ID.test(entry.name)) continue
      const root = join(base, entry.name)
      const key = `${mode}\u0000${root}`
      if (seen.has(key)) continue
      const meta = await readRunMetaAt(root)
      if (meta === null || !await ownedBy(meta, input.workspace)) continue
      seen.add(key)
      found.push({ runId: entry.name, mode, root, meta })
    }
  }
  return found
}

/* ------------------------------------------------------------------------- *
 * Structured short claim
 * ------------------------------------------------------------------------- */

/** Version of `tasks/<id>/claim.json`. */
export const CLAIM_VERSION = 1 as const

/** Hard ceiling of the WHOLE claim file. */
export const CLAIM_MAX_BYTES = 16_384

/** Hard ceiling of the declaration field (the whole file is tighter still). */
export const CLAIM_DECLARATION_LIMIT = 16_384

/** Declarations never paste raw logs; a claim names at most this many paths. */
export const CLAIM_CHANGED_PATHS_LIMIT = 30

/** Evidence pointers are ids/filenames, so they stay cheap. */
export const CLAIM_EVIDENCE_POINTER_LIMIT = 20

/** Appended when the declaration had to be cut to fit the hard limit. */
export const CLAIM_TRUNCATION_NOTE = '…（声明超 16KB 已截断，完整文本见 notes.md）'

const MIN_DECLARATION_BYTES = 240
const MAX_PATH_CHARS = 240
const MAX_POINTER_CHARS = 160

/** `tasks/<id>/claim.json`: the bounded, hash-addressed completion claim. */
export interface RunClaim {
  readonly version: typeof CLAIM_VERSION
  readonly taskId: string
  readonly declaration: string
  readonly declarationHash: string
  readonly changedPaths: readonly string[]
  readonly evidencePointers: readonly string[]
  readonly notesBytes: number
  readonly updatedAt: number
}

export interface ClaimSource {
  readonly taskId: string
  /** The full `notes.md`, however large; only the latest declaration survives. */
  readonly notesText: string
  readonly changedPaths: readonly string[]
  readonly evidencePointers: readonly string[]
  readonly updatedAt: number
}

/** Exact byte size of a claim as it is written to disk. */
export function claimBytes(claim: RunClaim): number {
  return Buffer.byteLength(`${JSON.stringify(claim, null, 2)}\n`, 'utf8')
}

/** Cut one declaration to a UTF-8 byte budget and mark the cut. */
export function truncateDeclaration(text: string, budget: number): string {
  if (Buffer.byteLength(text, 'utf8') <= budget) return text
  const markerBytes = Buffer.byteLength(CLAIM_TRUNCATION_NOTE, 'utf8')
  if (budget <= markerBytes) return clipBytes(CLAIM_TRUNCATION_NOTE, budget)
  return `${clipBytes(text, budget - markerBytes).trimEnd()}${CLAIM_TRUNCATION_NOTE}`
}

function cleanList(items: readonly string[], limit: number, maxChars: number): string[] {
  const out: string[] = []
  for (const item of items) {
    const trimmed = item.trim().slice(0, maxChars)
    if (trimmed === '' || out.includes(trimmed)) continue
    out.push(trimmed)
    if (out.length >= limit) break
  }
  return out
}

/**
 * Build the claim for the latest `## 完成声明`.
 *
 * `declarationHash` is the hash of the FULL declaration (the same value the
 * ledger compares against `lastEvalDeclarationHash`), so truncating the stored
 * text never makes the claim look like a different declaration. The stored text,
 * the path list and the pointers are then shrunk until the serialized file is at
 * most {@link CLAIM_MAX_BYTES} bytes.
 */
export function buildClaimPayload(source: ClaimSource): RunClaim | null {
  const snapshot = notesSnapshot(source.notesText)
  if (snapshot.declaration === null || snapshot.declarationHash === '') return null
  let declaration = truncateDeclaration(snapshot.declaration, CLAIM_DECLARATION_LIMIT)
  let changedPaths = cleanList(source.changedPaths, CLAIM_CHANGED_PATHS_LIMIT, MAX_PATH_CHARS)
  let evidencePointers = cleanList(source.evidencePointers, CLAIM_EVIDENCE_POINTER_LIMIT, MAX_POINTER_CHARS)
  const make = (): RunClaim => ({
    version: CLAIM_VERSION,
    taskId: source.taskId,
    declaration,
    declarationHash: snapshot.declarationHash,
    changedPaths,
    evidencePointers,
    notesBytes: Buffer.byteLength(source.notesText, 'utf8'),
    updatedAt: source.updatedAt,
  })
  for (let round = 0; round < 64; round += 1) {
    const claim = make()
    if (claimBytes(claim) <= CLAIM_MAX_BYTES) return claim
    // Shrink in usefulness order: the prose first (a shortened declaration is
    // still honestly marked and still hashed whole), then the evidence pointers,
    // and only as a last resort the changed-path list. The hash keeps the claim
    // honest at every size.
    const size = Buffer.byteLength(declaration, 'utf8')
    if (size > MIN_DECLARATION_BYTES) {
      declaration = truncateDeclaration(declaration, Math.max(MIN_DECLARATION_BYTES, size - 400))
      continue
    }
    if (evidencePointers.length > 0) { evidencePointers = []; continue }
    if (changedPaths.length > 1) { changedPaths = changedPaths.slice(0, Math.ceil(changedPaths.length / 2)); continue }
    if (changedPaths.length === 1) { changedPaths = []; continue }
    return make()
  }
  return make()
}

/* ------------------------------------------------------------------------- *
 * Visual-evidence acceptance (single source of truth)
 * ------------------------------------------------------------------------- */

/**
 * Words that name a visual acceptance criterion.
 *
 * ONE table for both consumers: the supervisor's task audit and the launch
 * pre-flight. The union keeps what either side knew — the pre-flight's
 * `浏览器验收` and the supervisor's `HUD`/`preview`/`render`/`mockup` — so the
 * two checks can never recognize a different set of tasks.
 */
export const VISUAL_EVIDENCE_TERMS = new RegExp(
  '截图|截屏|视觉|画面|渲染|贴图|穿模|穿帮|浏览器验收|图标|顶栏|盘面|响应式|布局|外观'
  + '|\\bHUD\\b|\\bUAT\\b|\\bpreview\\b|\\bscreenshot\\b|\\brender\\b|\\bvisual\\b|\\bfavicon\\b|\\blogo\\b|\\bresponsive\\b|mockup',
  'i',
)

/**
 * Prefix markers that negate a visual term inside the same clause.
 *
 * "无需截图" is an explicit exemption, not a missing screenshot. English
 * markers keep their word boundary so `no` does not fire inside `not`.
 */
const VISUAL_NEGATION = /无需|不需要|不需|不用|免|不做|不涉及|无|no\b|without\b|skip\b/i

/** A negation never crosses a clause boundary; `，` and `,` both split. */
const ACCEPTANCE_CLAUSE_SEPARATOR = /[，,。；;、\n]/

/**
 * True when some acceptance clause demands visual evidence that is not negated.
 *
 * Splitting matters: in "无需截图，但有头 UAT 必须通过" the first clause is an
 * exemption while the second still requires a human-visible run. Scanning the
 * whole string would let the first negation swallow the second requirement.
 */
export function acceptanceNeedsVisualEvidence(acceptance: readonly string[]): boolean {
  for (const line of acceptance) {
    for (const clause of line.split(ACCEPTANCE_CLAUSE_SEPARATOR)) {
      const scan = new RegExp(VISUAL_EVIDENCE_TERMS.source, 'gi')
      for (const match of clause.matchAll(scan)) {
        if (!VISUAL_NEGATION.test(clause.slice(0, match.index))) return true
      }
    }
  }
  return false
}
