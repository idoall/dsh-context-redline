/**
 * The shared redline domain layer: the helpers every redline op module needs.
 *
 * Extracted from `src/host/redline-channel.ts` by a PURE MOVE — every name,
 * signature, body and comment below is byte-identical with the definition it
 * replaced, so behaviour is unchanged. Dependencies run strictly one way:
 *
 *     redline-channel.ts  ──▶  redline-domain.ts  ──▶  node / shared / goal-supervisor
 *
 * Nothing in this module may import `./redline-channel`, and the op modules may
 * import this file plus the external modules above — never each other, and never
 * the channel. `OPS`, `reply`, `dispatch` and `watchRedlineChannel` deliberately
 * stay in the channel: they are the wiring surface, not domain helpers.
 */

import { access, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { currentModelSelection, type RedlineModelAgent } from './redline-model-selection'
import { REDLINE_ERROR, REDLINE_ERROR_MESSAGE, isRedlineErrorCode } from '../shared/redline-errors'
import {
  redlineFailure,
  redlineOk,
  type RedlineCall,
  type RedlineEnvelope,
} from '../shared/redline-route'
import {
  REDLINE_DATA_DIR_NAME,
  draftFileName,
  parseDrafts,
  serializeDrafts,
  type DraftTable,
} from '../shared/redline-drafts'
import { fullReasoningOf, fullTextOf, isErrorOf, seqOf, typeOf } from '../redline/inspect'
import type { RowClass } from '../shared/redline-ability'
import { turnStateOf, type TurnBoundaryEvent, type TurnState } from '../shared/redline-turn'
import type { AnchorDraft } from '../shared/redline-anchor'
import type { CarrierConfirmedConfig } from '../shared/redline-carrier'
import { parseGuardTier, type GuardTier } from '../shared/redline-guard-tier'
import { GuardStore } from './goal-supervisor/store'
import { locateRunRoot, pluginDataRunRoot } from './goal-supervisor/run-location'
import { SAFE_RUN_ID as SAFE_RUN_ID_OF_RUN } from './goal-supervisor/run-id'
import { readSessionCreatedWorktrees } from './dsh-worktree'
import { effectiveCwdOf } from './effective-cwd'
import type { GuardState, RunMeta } from './goal-supervisor/schema'
import { redlineSessionControlFor } from './redline-session-control'

/** The harness home anchor (also probed by `host/version.ts`). */
export type HomePathFace = (...segments: string[]) => string

/** `ctx.sessionQuery`, as far as we consume it (signatures per the 0.2.0-rc.2 `.d.ts`). */
export interface SessionQueryFace {
  readEvent?(request: { sessionId: string; seq: number }): Promise<unknown>
  readSurface?(sessionId: string): Promise<unknown>
  readSession?(sessionId: string): Promise<{ readonly events: readonly unknown[] }>
  listEvents?(sessionId: string): Promise<readonly TurnBoundaryEvent[]>
}

/** The host session store, as far as liveness is concerned. */
export interface SessionsHostFace {
  get?(id: string): unknown
}

/** What an op handler is given. */
export interface RedlineOpContext {
  /** The host context the channel was armed on. */
  readonly ctx: Context
  /** The parsed call: `op` plus its op-specific fields. */
  readonly call: RedlineCall
}

/**
 * One op. Handlers answer with the envelope themselves, so a refusal is a
 * value (a stable code the client can map) rather than an exception.
 */
export type RedlineOpHandler = (op: RedlineOpContext) => Promise<RedlineEnvelope<unknown>>

export function fail(code: string, message?: string): RedlineEnvelope<never> {
  return redlineFailure(code, message ?? wireMessage(code))
}

/** The wire text for a code: ours when we know it, the code itself when we do not. */
export function wireMessage(code: string): string {
  return isRedlineErrorCode(code) ? REDLINE_ERROR_MESSAGE[code] : code
}

/** A required non-empty session id, or null. */
export function sessionIdOf(call: RedlineCall): string | null {
  const id = call.sessionId
  return typeof id === 'string' && id !== '' ? id : null
}

/** A required non-negative integer seq, or null. */
export function seqArgOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

/** Our data directory, or null when the harness home is not composed. */
export function dataDirOf(ctx: Context): string | null {
  const home = ctx.get('dshHomePath') as HomePathFace | undefined
  if (typeof home !== 'function') return null
  try {
    return join(home(REDLINE_DATA_DIR_NAME))
  } catch {
    return null
  }
}

/**
 * The harness home as a plain path, or null when the composition exposes none.
 *
 * `dshHomePath(...)` is the host's own joiner; calling it with no segments asks
 * for the home itself. Every run-locating call in this file passes this value
 * explicitly, or a plugin-data run would be looked for under `docs/guard` and
 * answered "run is missing" while its ledger sat on disk.
 */
export function dshHomeOf(ctx: Context): string | null {
  const home = ctx.get('dshHomePath') as HomePathFace | undefined
  if (typeof home !== 'function') return null
  try {
    const value = home()
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
  } catch {
    return null
  }
}

/** The supervisor mount index directory, or null when the harness home is absent. */
export function supervisorIndexDirOf(ctx: Context): string | null {
  const dir = dataDirOf(ctx)
  return dir === null ? null : join(dir, 'supervisor')
}

/** Read a session's local edits. A missing file is an empty table; a corrupt one refuses loudly. */
export async function readTable(ctx: Context, sessionId: string): Promise<RedlineEnvelope<DraftTable>> {
  const dir = dataDirOf(ctx)
  if (dir === null) return fail(REDLINE_ERROR.internal, 'the harness home is not available')
  let raw: string | null = null
  try {
    raw = await readFile(join(dir, draftFileName(sessionId)), 'utf8')
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') {
      return fail(REDLINE_ERROR.internal, error instanceof Error ? error.message : String(error))
    }
  }
  const parsed = parseDrafts(raw, sessionId)
  if (!parsed.ok) return fail(parsed.code, parsed.message)
  return redlineOk(parsed.table)
}

/**
 * Per-session write queue (Code Review P1-4).
 *
 * `draft.update` / `draft.drop` are read-modify-write over ONE file, and the local
 * edits are the only copy that exists (the session log never sees them). Two clients
 * (two tabs, a double click, a stale page) used to interleave: both read the same
 * table, both wrote it whole, and the later write won — silently losing the other
 * edit. Serializing per session makes the pair of operations atomic with respect to
 * each other; different sessions still proceed in parallel.
 */
export const writeQueues = new Map<string, Promise<unknown>>()
export let writeTicket = 0

/** Run `task` after every earlier queued write for that session has settled. */
export function withSessionLock<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
  const previous = writeQueues.get(sessionId) ?? Promise.resolve()
  // Run regardless of whether the previous write succeeded or failed.
  const run = previous.then(task, task)
  const tail = run.then(() => undefined, () => undefined)
  writeQueues.set(sessionId, tail)
  void tail.then(() => {
    // Only the last queued write clears the slot (a later one may have replaced it).
    if (writeQueues.get(sessionId) === tail) writeQueues.delete(sessionId)
  })
  return run
}

/** Write a session's local edits atomically (`.tmp` + rename) — our ONLY write. */
export async function writeTable(ctx: Context, sessionId: string, table: DraftTable): Promise<RedlineEnvelope<DraftTable>> {
  const dir = dataDirOf(ctx)
  if (dir === null) return fail(REDLINE_ERROR.internal, 'the harness home is not available')
  const target = join(dir, draftFileName(sessionId))
  // 唯一临时名：同进程同一毫秒的两次并发写不能用同一个 .tmp（Code Review P1-4 实测到
  // rename 互相搬走 ⟹ ENOENT，比"后写覆盖先写"更早暴露）。
  const temp = `${target}.tmp-${process.pid}-${Date.now().toString(36)}-${(writeTicket += 1).toString(36)}`
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(temp, serializeDrafts(sessionId, table), 'utf8')
    await rename(temp, target)
  } catch (error) {
    // A failed write must not leave `.tmp-*` litter behind (Code Review P2):
    // best-effort cleanup, never masking the original failure.
    await rm(temp, { force: true }).catch(() => undefined)
    return fail(REDLINE_ERROR.internal, error instanceof Error ? error.message : String(error))
  }
  return redlineOk(table)
}

/**
 * Whether that seq sits on the session's CURRENT surface (not merely in the log).
 *
 * `resolveEvent` reads the LOG, which keeps a replaced original — so log presence
 * alone cannot tell "superseded" from "editable". `null` = this host cannot answer
 * (no `readSurface` here); the caller then allows the save rather than inventing a
 * refusal (the type-level rules below are the ones that must never be skipped).
 */
export async function onCurrentSurface(ctx: Context, sessionId: string, seq: number): Promise<boolean | null> {
  const query = ctx.get('sessionQuery') as SessionQueryFace | undefined
  if (typeof query?.readSurface !== 'function') return null
  try {
    const surface = await query.readSurface(sessionId) as { events?: unknown } | null | undefined
    const events = surface?.events
    if (!Array.isArray(events)) return null
    return (events as unknown[]).some(event => seqOf(event as never) === seq)
  } catch {
    return null
  }
}

/**
 * The presentation bucket a durable type belongs to, **for the host gate only**
 * (the editor's fields still come from `node.read`'s real type).
 *
 * `null` = a type this plugin has no local-edit semantics for → refused as
 * `unsupportedType`. The shared `ability()` then applies the ONE rule both halves
 * obey (`AGENTS.md` §2.3.1): judge by the underlying event type, never by category.
 */
export function gateClassOf(type: string): RowClass | null {
  if (type === 'user/message') return 'user'
  if (type === 'tool/result') return 'tool'
  if (type === 'assistant/message') return 'assistant'
  // Host-protected families: inert in the UI, and refused here as well.
  if (type === 'system/message' || type === 'developer/message' || type === 'request/header') return 'system'
  return null
}

/** The durable event for a seq, read through `ctx.sessionQuery` (never a sync reader). */
export async function resolveEvent(ctx: Context, sessionId: string, seq: number): Promise<RedlineEnvelope<unknown>> {
  const query = ctx.get('sessionQuery') as SessionQueryFace | undefined
  if (typeof query?.readEvent !== 'function' && typeof query?.readSurface !== 'function') {
    return fail(REDLINE_ERROR.notLive)
  }
  try {
    if (typeof query.readEvent === 'function') {
      const window = await query.readEvent({ sessionId, seq }) as { target?: unknown } | null | undefined
      if (window !== null && window !== undefined && window.target !== undefined && window.target !== null) {
        return redlineOk(window.target)
      }
    }
    if (typeof query.readSurface === 'function') {
      const surface = await query.readSurface(sessionId) as { events?: unknown } | null | undefined
      const events = surface?.events
      if (Array.isArray(events)) {
        const hit = (events as unknown[]).find(event => seqOf(event as never) === seq)
        if (hit !== undefined) return redlineOk(hit)
      }
    }
  } catch (error) {
    // The session cannot be read here (not live, no permission, no log): the
    // stable not-live code is what the client turns into a sentence.
    return fail(REDLINE_ERROR.notLive, error instanceof Error ? error.message : String(error))
  }
  // 日志里也找不到这一条：这不是"被接替"，而是"没有这一条"（Code Review P1-1）。
  return fail(REDLINE_ERROR.notFound)
}

/**
 * Whether this session can be edited right now (`docs/03` R4.3):
 * `known: false` = this process does not host it (view only); `open: true` = the
 * turn has not closed, and the panel must not let an edit be prepared against a
 * surface that is still moving. The platform does NOT police this (`docs/01` F8).
 */
export async function turnStateOfSession(ctx: Context, sessionId: string): Promise<TurnState> {
  const sessions = ctx.get('sessions') as SessionsHostFace | undefined
  const live = typeof sessions?.get === 'function' && sessions.get(sessionId) !== undefined
  if (!live) return turnStateOf(false, null)
  const query = ctx.get('sessionQuery') as SessionQueryFace | undefined
  if (typeof query?.listEvents !== 'function') return turnStateOf(true, null)
  try {
    const events = await query.listEvents(sessionId)
    return turnStateOf(true, Array.isArray(events) ? events : null)
  } catch {
    return turnStateOf(true, null)
  }
}

/** One row's complete content, shaped for the client. */
export function rowOf(seq: number, event: unknown): Record<string, unknown> {
  return {
    seq,
    type: typeOf(event as never),
    text: fullTextOf(event as never),
    reasoning: fullReasoningOf(event as never),
    ...(isErrorOf(event as never) ? { isError: true } : {}),
  }
}

/** 把 catch 到的任何东西变成一句话。 */
export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export interface CarrierSourceAgentFace extends RedlineModelAgent {
  readonly options?: { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: string; readonly maxTokens?: number }
  readonly session?: { readonly header?: { readonly cwd?: string; readonly agentPreset?: string } }
  readonly ctx?: Context
}

export interface CarrierWorkspaceRegistryFace {
  resolveByPath?(path: string): Promise<{ readonly id: string; readonly path: string } | undefined>
}

/** Optional human-written anchor: kept short, trimmed, and mirrored head+tail. */
export const CARRIER_ANCHOR_LIMIT = 2000

/** Read the four human-written fields; `null` means a non-string arrived. */
export function anchorDraftOf(call: RedlineCall): AnchorDraft | null {
  const values: string[] = []
  for (const key of ['task', 'goal', 'acceptance', 'discipline'] as const) {
    const value = call[key]
    if (typeof value !== 'string') return null
    values.push(value)
  }
  return { task: values[0] ?? '', goal: values[1] ?? '', acceptance: values[2] ?? '', discipline: values[3] ?? '' }
}

export interface AnchorSource {
  readonly agent: CarrierSourceAgentFace
  readonly cwd: string
  readonly workspaceId: string
  readonly config: CarrierConfirmedConfig
}

/** True when `cwd` points at one of this plugin's ungrouped supervisor worktrees. */
export function isSupervisorWorktreeCwd(cwd: string): boolean {
  return /[\\/]\.guard[\\/]worktrees[\\/][^\\/]+[\\/]?$/.test(cwd)
}

/** Fail clearly when the source session has no registered DSH workspace. */
export function missingSourceWorkspaceError(cwd: string): RedlineEnvelope<never> {
  if (isSupervisorWorktreeCwd(cwd)) {
    return fail(
      REDLINE_ERROR.badRequest,
      'source session runs in an ungrouped worktree; switch to the main workspace session to start a new conversation',
    )
  }
  return fail(REDLINE_ERROR.internal, 'source workspace is unavailable')
}

/** Resolve the source session's config/workspace without reading or writing its context. */
export async function resolveAnchorSource(
  ctx: Context,
  sessionId: string,
): Promise<{ ok: true; source: AnchorSource } | { ok: false; envelope: RedlineEnvelope<never> }> {
  const agents = ctx.get('agents') as { get?: (id: string) => CarrierSourceAgentFace | undefined } | undefined
  const agent = agents?.get?.(sessionId)
  if (agent === undefined) return { ok: false, envelope: fail(REDLINE_ERROR.notLive) }
  const config = confirmedConfigOf(ctx, agent)
  const cwd = agent.session?.header?.cwd
  if (config === null || cwd === undefined) {
    return { ok: false, envelope: fail(REDLINE_ERROR.internal, 'source session configuration is incomplete') }
  }
  const registry = ctx.get('workspaceRegistry') as CarrierWorkspaceRegistryFace | undefined
  if (typeof registry?.resolveByPath !== 'function') {
    return { ok: false, envelope: fail(REDLINE_ERROR.internal, 'workspace registry is unavailable') }
  }
  const workspace = await registry.resolveByPath(cwd)
  if (workspace === undefined) return { ok: false, envelope: missingSourceWorkspaceError(cwd) }
  return { ok: true, source: { agent, cwd, workspaceId: workspace.id, config } }
}

/** Turn gate shared by the read-only plan and the write. */
export async function anchorGate(ctx: Context, sessionId: string): Promise<RedlineEnvelope<never> | null> {
  const turn = await turnStateOfSession(ctx, sessionId)
  if (!turn.known) return fail(REDLINE_ERROR.notLive)
  if (turn.open) return fail(REDLINE_ERROR.turnOpen)
  return null
}

/**
 * The store of one EXISTING run, whichever layout holds it.
 *
 * A new run is plugin-owned (`<home>/dsh-context-redline/runs/<id>`), so hard-coding
 * `docs/guard` here made every channel write answer "run is missing" for a run
 * whose ledger sat on disk (U03 leftover). The historical path stays the fallback,
 * which keeps a missing ledger answering exactly what it answered before.
 */
export async function guardStoreFor(
  ctx: Context,
  cwd: string,
  runId: string,
): Promise<{ readonly store: GuardStore; readonly root: string }> {
  const located = await locateRunRoot({ cwd, runId, home: dshHomeOf(ctx), workspace: cwd })
  const root = located?.root ?? join(cwd, 'docs', 'guard', runId)
  return { store: new GuardStore(root), root }
}

/** A supervisor run id becomes a path segment; shared with the module that mints them. */
const SAFE_RUN_ID = SAFE_RUN_ID_OF_RUN

/** True for a run id the ledger and the filesystem can both accept. */
export function isSafeRunId(value: string): boolean {
  return value !== '' && value.length <= 50 && SAFE_RUN_ID.test(value)
}

/**
 * Refuse a guard write whose run record belongs to another session.
 *
 * `guard.rollback` already checked this; `continue` / `switch` did not, so a
 * mistyped run id let one session edit another session's ledger while acting on
 * its own agent and goal. Called INSIDE the session lock: the record can be
 * bound between the outer read and the write.
 */
export async function ownershipGate(store: GuardStore, sessionId: string): Promise<RedlineEnvelope<never> | null> {
  let meta: Awaited<ReturnType<GuardStore['readMeta']>>
  try {
    meta = await store.readMeta()
  } catch (error) {
    return fail(REDLINE_ERROR.internal, error instanceof Error ? error.message : 'run meta is unreadable')
  }
  // A missing record is NOT "no owner": the caller is about to write a ledger
  // it cannot attribute. Passing here let `guard.switch` persist a route into a
  // run whose mount record was gone.
  if (meta === null) {
    return fail(REDLINE_ERROR.badRequest, '运行记录缺失：run.json 不存在或已被删除，已拒绝写入')
  }
  if (meta.sessionId !== undefined && meta.sessionId !== sessionId) {
    return fail(REDLINE_ERROR.badRequest, '归属不符：该 run 属于另一个会话，已拒绝写入')
  }
  return null
}

/**
 * The DSH checkout one start must ask the host for (`docs/23` §4.4.1/§4.4.2).
 *
 * `name` is omitted for L1 (the host mints one); an L2 run freezes
 * `guard/<run-id>` in its own ledger, which is the only authority here.
 */
export interface DshWorktreeIntent {
  readonly name?: string
  readonly from?: string
}

/**
 * The optional guard tier of one carrier call.
 *
 * Absent means "the historical call shape": a migration that predates the tier
 * selector keeps exactly its old behaviour (a runtime anchor is registered when
 * the caller supplied one). An EXPLICIT value is validated strictly — `L1`, `L2`,
 * a near miss or a non-string is a structured refusal, never an implicit L0.
 */
export function guardTierArgOf(
  call: RedlineCall,
): { readonly ok: true; readonly tier?: GuardTier } | { readonly ok: false; readonly message: string } {
  const raw = call.guardTier
  // Only a MISSING field keeps the legacy shape; `null` is a value the caller sent
  // and gets the same strict treatment as any other wrong spelling.
  if (raw === undefined) return { ok: true }
  const parsed = parseGuardTier(raw)
  if (!parsed.ok) return { ok: false, message: parsed.message }
  return { ok: true, tier: parsed.tier }
}

/**
 * One located run plus everything its callers need from the same ledger read.
 *
 * `missing` separates "there is no such run for this workspace" (a structured
 * refusal every caller words for itself) from "the record exists but cannot be
 * read" (an observable internal failure).
 */
export interface GuardRunProbeValue {
  readonly root: string
  readonly meta: RunMeta
  readonly state: GuardState | null
  /** The checkout the run works in, when its ledger names one. */
  readonly path?: string
  /** The dsh-worktree intent frozen by this run (`undefined` for `'plugin'`). */
  readonly worktree?: DshWorktreeIntent
}

export type GuardRunProbe =
  | ({ readonly ok: true } & GuardRunProbeValue)
  | { readonly ok: false; readonly missing: boolean; readonly message: string }

/** `realpath` comparison that never throws: an unresolvable path is not the same one. */
export async function sameRealDirectory(left: string | undefined, right: string): Promise<boolean> {
  if (left === undefined || left === '') return false
  if (left === right) return true
  try {
    return await realpath(left) === await realpath(right)
  } catch {
    return false
  }
}

/**
 * True when `candidate` is `root` or lives inside it, both resolved.
 *
 * macOS resolves `/var` to `/private/var`, so the recorded spellings of one
 * repository can differ; a path that cannot be resolved is never "inside".
 */
export async function withinRepository(candidate: string, root: string): Promise<boolean> {
  if (candidate === '' || root === '') return false
  if (candidate === root) return true
  let left: string
  let right: string
  try {
    left = await realpath(candidate)
    right = await realpath(root)
  } catch {
    // Fail CLOSED. Keeping the recorded spelling on a failed `realpath` used to
    // fall through to a string-prefix test, which answers `true` for any two
    // paths that merely share a prefix (`/repo` and `/repo-other`) and for a
    // checkout that no longer exists. An unresolvable side proves nothing, so
    // "inside this repository" must be `false` — never a guess.
    return false
  }
  if (left === right) return true
  return left.startsWith(right.endsWith(sep) ? right : right + sep)
}

/** One run's record at a known root; a corrupt file is an error, a missing one is `null`. */
export async function metaAt(
  root: string,
): Promise<
  | { readonly ok: true; readonly meta: RunMeta | null }
  | { readonly ok: false; readonly message: string }
> {
  try {
    return { ok: true, meta: await new GuardStore(root).readMeta() }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : 'run meta is unreadable' }
  }
}

/**
 * Locate the run one call may mount, allowing every legal ownership shape.
 *
 * The three shapes of `docs/23` §4.4.3 are tried in order:
 *
 *   1. an ordinary run (or a not-yet-created DSH run) whose ledger is reachable
 *      from the source project — a pending DSH run additionally has to say it
 *      belongs to that same project, because its ledger is shared plugin data;
 *   2. the source session's CURRENT directory already sits in a checkout that
 *      owns the run (it was moved there when the run was created);
 *   3. the session log records a `plugin:worktree/created` checkout whose
 *      repository is the source project's — a run that lives in its checkout
 *      keeps no ledger at the project root, so the log is the only evidence.
 *
 * A run belonging to ANOTHER repository never matches: plugin data is one
 * directory shared by every project, and mounting a foreign run would let one
 * session supervise another project's checkout.
 *
 * `includeOwnedCheckout` adds the one shape neither of the three covers: a DSH
 * run that has ALREADY been created moves its ledger's `workspace` to the
 * checkout (`finalizeDshWorktreeRun`), so the shared plugin-data copy is no
 * longer owned by the source project by `workspace` — only `sourceWorkspace`
 * still names it. `anchor.start` needs that shape (the human re-opens the same
 * run from the source session and `control.start` reuses the checkout
 * idempotently); `carrierGuardOf` deliberately does NOT opt in, so the
 * migration path keeps exactly the acceptance set it shipped with.
 */
export async function probeGuardRunRoot(
  ctx: Context,
  sessionId: string,
  sourceCwd: string,
  runId: string,
  home: string | null,
  options: { readonly includeOwnedCheckout?: boolean } = {},
): Promise<GuardRunProbe> {
  const missingWorkspace = (): GuardRunProbe => ({
    ok: false,
    missing: true,
    message: 'supervisor run ' + runId + ' is missing for this workspace',
  })
  // A root that exists but whose record is unreadable keeps the historical
  // wording of the single-path implementation.
  const missingRecord = (): GuardRunProbe => ({ ok: false, missing: true, message: 'supervisor run ' + runId + ' is missing' })
  const agents = ctx.get('agents') as {
    get?(id: string): { readonly session?: unknown } | undefined
  } | undefined
  const effectiveCwd = effectiveCwdOf(ctx, agents?.get?.(sessionId)?.session, sourceCwd)

  /** Read one candidate root's record and ledger; never throws. */
  const materialize = async (root: string): Promise<GuardRunProbe> => {
    const read = await metaAt(root)
    if (!read.ok) return { ok: false, missing: false, message: read.message }
    if (read.meta === null) return missingRecord()
    let state: GuardState | null = null
    try {
      state = await new GuardStore(root).readState()
    } catch {
      state = null
    }
    const path = state?.worktree.path
    const worktree = worktreeIntentOf(read.meta, state, runId)
    return {
      ok: true,
      root,
      meta: read.meta,
      state,
      ...(typeof path === 'string' && path !== '' ? { path } : {}),
      ...(worktree === undefined ? {} : { worktree }),
    }
  }

  // 1 · 常规 run / 待创建的 DSH run（台账在源项目可达的布局里）。
  const primary = await locateRunRoot({ cwd: sourceCwd, runId, home, workspace: sourceCwd })
  if (primary !== null) {
    const probed = await materialize(primary.root)
    if (!probed.ok) return probed
    const pendingDsh = probed.meta.worktreeMode === 'dsh' && probed.meta.worktreePending === true
    if (!pendingDsh || await sameRealDirectory(probed.meta.sourceWorkspace, sourceCwd)) return probed
  }

  // 1b · 已建树的 DSH run（仅 `anchor.start` 打开；见上面的注释）。
  if (options.includeOwnedCheckout === true && home !== null) {
    const probed = await materialize(pluginDataRunRoot(home, runId))
    if (probed.ok && probed.meta.worktreeMode === 'dsh' && probed.meta.worktreePending !== true
      && await withinRepository(sourceCwd, probed.meta.sourceWorkspace ?? '')) {
      return probed
    }
  }

  // 2 · 源会话当前工作目录已经在该 run 的检出里。
  if (effectiveCwd !== sourceCwd) {
    const moved = await locateRunRoot({ cwd: effectiveCwd, runId, home, workspace: effectiveCwd })
    if (moved !== null) {
      const probed = await materialize(moved.root)
      if (probed.ok || !probed.missing) return probed
    }
  }

  // 2b · 历史 plugin 检出（`<sourceCwd>/.guard/worktrees/<runId>`）。
  // 这种 run 的 `run.json.workspace` 指着那棵检出（create.ts 只为 plugin-data 台账记
  // 归属，而 plugin 模式的 runCwd 就是检出），所以第 1 条「按源仓找台账」永远错过它，
  // 迁移弹窗会对一个真实的 run 答 `missing for this workspace`。判据同时要求台账里的
  // 工作树目录就是这棵检出：同名目录不算。
  //
  // 边界与 `anchorStart` 逐字一致：`realpath` 后的候选必须正好是
  // `<realpath(.guard/worktrees)>/<runId>`，且检出里真的有 `.git`。没有这两条，
  // 一个指向**另一个仓库**同名检出的符号链接会让本仓的会话通过归属校验，随后
  // `carrier.start`/`anchor.start` 把 `workingDirectory` 切进异仓执行督导与合并。
  const worktreesRoot = join(sourceCwd, '.guard', 'worktrees')
  const pluginCheckout = join(worktreesRoot, runId)
  try {
    // Anchored on the source repository itself. Resolving `worktreesRoot` first
    // — which is what this branch used to do — resolves a symlinked `.guard` or
    // `.guard/worktrees` into ANOTHER repository, and the boundary test then
    // compares that foreign checkout with a path derived from it: always equal.
    // The shared plugin-data ledger supplies the rest of the illusion
    // (`owner = resolvedCandidate`), so the whole ownership check is bypassed
    // and the session is moved into the foreign checkout.
    const anchor = join(await realpath(sourceCwd), '.guard', 'worktrees', runId)
    const resolvedCandidate = await realpath(pluginCheckout)
    if (resolvedCandidate === anchor) {
      await access(join(resolvedCandidate, '.git'))
      // Both spellings of the same checkout are tried: macOS resolves `/var` to
      // `/private/var`, and a plugin-data ledger records whichever one `cwd` used.
      for (const owner of new Set([resolvedCandidate, pluginCheckout])) {
        const located = await locateRunRoot({ cwd: owner, runId, home, workspace: owner })
        if (located === null) continue
        const probed = await materialize(located.root)
        if (!probed.ok) return probed
        // A DSH run has no checkout here, and a plugin run only owns the checkout
        // its ledger records: a same-named directory (or a symlinked foreign one)
        // is not this run, and neither is a ledger without a worktree at all.
        const recorded = probed.state?.worktree.path ?? probed.meta.workspace
        if (probed.meta.worktreeMode !== 'dsh'
          && probed.state?.worktree.enabled === true
          && typeof recorded === 'string' && recorded !== ''
          && await sameRealDirectory(recorded, resolvedCandidate)) {
          // The ledger's spelling is what every downstream reader compares `cwd`
          // against (`locateRunOf`), and macOS resolves `/var` to `/private/var`,
          // so handing back ONLY the canonical spelling would make the run
          // "missing" for its own checkout. Both spellings were proven to be the
          // same directory above, and that directory is inside this repository.
          return { ...probed, path: recorded }
        }
      }
    }
  } catch { /* not a checkout of this repository: keep probing the other shapes */ }

  // 3 · 会话日志记录的工作树，且与源会话同仓。
  for (const created of await readSessionCreatedWorktrees(ctx, sessionId)) {
    const sameRepo = await withinRepository(sourceCwd, created.repositoryRoot)
      || await withinRepository(effectiveCwd, created.repositoryRoot)
    if (!sameRepo) continue
    const logged = await locateRunRoot({ cwd: created.path, runId, home, workspace: created.path })
    if (logged === null) continue
    const probed = await materialize(logged.root)
    if (probed.ok || !probed.missing) return probed
  }

  return missingWorkspace()
}

/**
 * The dsh-worktree intent frozen by one run, or `undefined`.
 *
 * Only a `'dsh'` run has one: a historical `'plugin'` run keeps its
 * `guardWorktreePath` + `projectCwd` shape and must never grow a host checkout.
 */
export function worktreeIntentOf(
  meta: RunMeta,
  state: GuardState | null,
  runId: string,
): DshWorktreeIntent | undefined {
  if (meta.worktreeMode !== 'dsh') return undefined
  const branch = state?.worktree.branch
  const from = state?.worktree.from
  return {
    name: typeof branch === 'string' && branch !== '' ? branch : `guard/${runId}`,
    ...(typeof from === 'string' && from !== '' ? { from } : {}),
  }
}

/** True when `path` is an existing directory (a deleted checkout is not "there"). */
export async function isDirectoryPath(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

export const SUPERVISED_STANDARD_PRESET = 'standard'

/** True when an agent preset is PTC (Code Mode), which wraps tools in `run_code`. */
export function isPtcPreset(name: string): boolean {
  const lower = name.trim().toLowerCase()
  return lower === 'ptc'
    || lower.startsWith('ptc-')
    || lower.startsWith('ptc_')
    || lower.endsWith('-ptc')
    || lower.endsWith('_ptc')
}

/**
 * Resolve the effective preset for a supervised run (SSOT for anchor + L2 carrier).
 *
 * Supervised runs rely on per-tool native guards and telemetry; when the source
 * session runs in PTC (`selectedDefault: ptc`), this switches ONLY the new
 * supervised session to `standard` without touching global DSH settings, and
 * fails closed if the host has no `standard` preset registered.
 */
export async function resolveSupervisedConfig(
  ctx: Context,
  config: CarrierConfirmedConfig,
): Promise<
  | { readonly ok: true; readonly config: CarrierConfirmedConfig; readonly presetFrom?: string }
  | { readonly ok: false; readonly envelope: RedlineEnvelope<never> }
> {
  if (!isPtcPreset(config.agentPreset)) return { ok: true, config }
  const presets = ctx.get('agentPresets') as {
    resolve?(preset: string): unknown
  } | undefined
  if (typeof presets?.resolve === 'function') {
    let resolved: unknown
    try {
      resolved = await presets.resolve(SUPERVISED_STANDARD_PRESET)
    } catch {
      resolved = undefined
    }
    if (resolved === undefined || resolved === null) {
      return {
        ok: false,
        envelope: fail(
          REDLINE_ERROR.badRequest,
          `督导会话不支持 PTC 模式，且当前宿主缺少 ${SUPERVISED_STANDARD_PRESET} 预设，无法切换到标准模式。`,
        ),
      }
    }
  }
  return {
    ok: true,
    config: { ...config, agentPreset: SUPERVISED_STANDARD_PRESET },
    presetFrom: config.agentPreset,
  }
}

export function confirmedConfigOf(ctx: Context, agent: CarrierSourceAgentFace): CarrierConfirmedConfig | null {
  const selection = currentModelSelection(agent)
  const provider = selection?.provider
  const model = selection?.model
  const presets = ctx.get('agentPresets') as {
    presetForSession?(session: unknown): string | null
    composedPreset?(agentCtx: Context): string | undefined
  } | undefined
  const preset = typeof presets?.presetForSession === 'function' && agent.session !== undefined
    ? presets.presetForSession(agent.session)
    : agent.ctx !== undefined && typeof presets?.composedPreset === 'function'
      ? presets.composedPreset(agent.ctx)
      : agent.session?.header?.agentPreset
  if (provider === undefined || model === undefined || preset === undefined || preset === null) return null
  return {
    agentPreset: preset,
    provider,
    model,
    reasoningEffort: selection?.reasoningEffort ?? 'not-specified',
    inheritedFrom: 'source-session-explicit-config',
  }
}

/** The session-control handle one carrier op drives, as `redline-session-control` returns it. */
type CarrierControlFace = ReturnType<typeof redlineSessionControlFor>

export function carrierControl(ctx: Context): CarrierControlFace {
  return redlineSessionControlFor(ctx)
}

export interface CarrierLlmDirectoryFace {
  listProviders(): readonly { readonly id: string; readonly name: string }[]
  listModels(provider: string): Promise<readonly { readonly id: string; readonly name: string }[]>
  resolveModelInfo(provider: string, model: string): Promise<{
    readonly reasoning?: {
      readonly efforts: readonly { readonly id: string; readonly name: string }[]
      readonly defaultEffort?: string
    }
    /** Declared input modalities; absent means "unknown", not "text only". */
    readonly inputModalities?: readonly string[]
  }>
}
