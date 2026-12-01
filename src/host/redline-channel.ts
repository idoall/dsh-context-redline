/**
 * The redline channel — OUR ONLY wiring file into the upstream host
 * (`docs/11` D3.1, `UPSTREAM.md` §3.3). Everything rides the single namespaced
 * route `REDLINE_CHANNEL_ROUTE`, discriminated by `op` (`docs/02` §5.1/§5.2):
 * adding an op never adds a route, so the "two plugins must not register the same
 * path" trap (`docs/01` F1) can only be sprung by editing the shared constant,
 * which the namespace contract watches.
 *
 * ── What lives here (M2) ────────────────────────────────────────────────────
 *   `node.read`    — one row's COMPLETE content (full text, never the 80-char
 *                    preview; `docs/01` F35). Reads go through `ctx.sessionQuery`
 *                    (`docs/01` F5: the sync event readers are banned for new code).
 *   `draft.list`   — the plugin's local edits for a session.
 *   `draft.update` — validate (empty-content / no-change) then write OUR file.
 *   `draft.drop`   — forget one row's local edit.
 *
 * ── The hard constraint ────────────────────────────────────────────────────
 * The three `draft.*` ops write ONE json file under our data directory and
 * NOTHING else: no `Session.append`, no `flush`, no projection write. The current
 * session's model keeps seeing exactly what it saw before (`docs/11` D15). The one
 * and only write point is opening a child session (M5). The `redline-ops` spec
 * proves the zero-write claim by spying on the session's write faces.
 *
 * ── Why the registration is defensive ──────────────────────────────────────
 * The route arms only while the `connection` service is composed (load order is
 * never assumed), the registration rides the injected fiber (an unloaded plugin
 * withdraws it), and a registry that rejects leaves the plugin otherwise intact.
 */

import { access, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { currentModelSelection, type RedlineModelAgent } from './redline-model-selection'
import { REDLINE_ERROR, REDLINE_ERROR_MESSAGE, isRedlineErrorCode } from '../shared/redline-errors'
import type { SupervisorSummary } from '../shared/redline-supervisor'
import {
  REDLINE_CHANNEL_ROUTE,
  asRedlineCall,
  redlineFailure,
  redlineOk,
  type RedlineCall,
  type RedlineEnvelope,
} from '../shared/redline-route'
import {
  REDLINE_DATA_DIR_NAME,
  checkChange,
  draftRevisionOf,
  draftFileName,
  dropEdit,
  deletedSeqsOf,
  isDeleted,
  parseDrafts,
  putDeleted,
  putEdit,
  serializeDrafts,
  unmarkDeleted,
  type DraftTable,
  type LocalEdit,
  type SurfaceRowText,
} from '../shared/redline-drafts'
import { fullReasoningOf, fullTextOf, isErrorOf, seqOf, typeOf } from '../redline/inspect'
import { ability, type RowClass } from '../shared/redline-ability'
import { turnStateOf, type TurnBoundaryEvent, type TurnState } from '../shared/redline-turn'
import { buildFirstTask, forkConfirmItems } from '../redline/orchestrate'
import { firstTaskMetricsOf } from '../redline/metrics'
import { capacityFromService } from '../shared/redline-capacity'
import { originsFileName, parseOrigins } from '../shared/redline-origins'
import { captureEventSourceSnapshot, eventSourceKeyOf, type CapturedEventSource, type SurfaceSnapshotEvent } from '../shared/redline-source'
import { buildManifest, serializeManifestDelivery, stableFingerprint, type ManifestCandidate } from '../redline/manifest'
import {
  anchorRequestFingerprint,
  anchorTitle,
  composeAnchorOrProblem,
  type AnchorDraft,
} from '../shared/redline-anchor'
import {
  markFirstMessageDelivered,
  prepareGuardRun,
  recordActiveExecutor,
  type PrepareRunInput,
} from './goal-supervisor/create'
import { effectiveCwdOf } from './effective-cwd'
import {
  dshWorktreeServiceOf,
  isSafeBaseBranchRef,
  readSessionCreatedWorktrees,
} from './dsh-worktree'
import { checkoutUsability, gitCommonDir, hasGit, hasRef, repoFacts, type CheckoutUsability } from './goal-supervisor/git'
import { applyRunMerge, previewRunMerge } from './goal-supervisor/merge'
import { SAFE_RUN_ID as SAFE_RUN_ID_OF_RUN } from './goal-supervisor/run-id'
import { routeLabel } from './goal-supervisor/evaluator'
import { findSupervisorRun, recallSupervisorRun, type SupervisorStatusSummary } from './goal-supervisor/status'
import { locateRunRoot, pluginDataRunRoot } from './goal-supervisor/run-location'
import { probeEnv } from './goal-supervisor/probes'
import { parseGuardTier, type GuardTier } from '../shared/redline-guard-tier'
import { rollbackRun } from './goal-supervisor/rollback'
import { canResume, resumeBlockedRun } from './goal-supervisor/loop'
import { GuardStore } from './goal-supervisor/store'
import { isBroadScopePath, isSafeScopePath, normalizeScopePath } from './goal-supervisor/scope'
import {
  attachedSupervisorFor, isPluginMintedSessionId, mountL1AnchorRuntime, resumeSupervisorGoal, type SupervisorAgent,
} from './goal-supervisor/attach'
import { buildAnchorRecord, createRedlineAnchorStore, reportAnchorFailure } from './redline-anchor-store'
import type { GuardState, ProbeDef, RunMeta } from './goal-supervisor/schema'
import {
  diagnosticDecisionEffect,
  type DiagnosticDecisionEffect,
  type DiagnosticDecisionFile,
  type DiagnosticDecisionScope,
} from '../shared/redline-diagnostics'
import {
  authorizeCarrier,
  carrierDecisionSnapshotFingerprint,
  createCarrierPreview,
  setTitleStatus,
  transitionCarrierTask,
  type CarrierConfirmedConfig,
  type CarrierDecisionSnapshotEntry,
  type CarrierExecutionInput,
  type CarrierOperation,
} from '../shared/redline-carrier'
import { createRedlineCarrierStore } from './redline-carrier-store'
import { DIAGNOSTIC_OPS } from './redline-diagnostic-ops'
import { runDiagnostic } from './redline-diagnostics'
import { DiagnosticStoreError, createRedlineDiagnosticStore } from './redline-diagnostic-store'
import { redlineSessionControlFor, type CarrierSessionRequest } from './redline-session-control'
import { runCarrierToReturn } from './redline-carrier-runner'

/** The host `connection` service, as far as this route consumes it. */
interface ConnectionHostFace {
  fetch?: {
    register?(route: {
      path: string
      methods: readonly string[]
      requestBody: 'buffered'
      fetch: (request: Request) => Promise<Response>
    }): () => void
  }
}

/** The harness home anchor (also probed by `host/version.ts`). */
type HomePathFace = (...segments: string[]) => string

/** `ctx.sessionQuery`, as far as we consume it (signatures per the 0.2.0-rc.2 `.d.ts`). */
interface SessionQueryFace {
  readEvent?(request: { sessionId: string; seq: number }): Promise<unknown>
  readSurface?(sessionId: string): Promise<unknown>
  readSession?(sessionId: string): Promise<{ readonly events: readonly unknown[] }>
  listEvents?(sessionId: string): Promise<readonly TurnBoundaryEvent[]>
}

/** The host session store, as far as liveness is concerned. */
interface SessionsHostFace {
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

// ── helpers ─────────────────────────────────────────────────────────────────

function fail(code: string, message?: string): RedlineEnvelope<never> {
  return redlineFailure(code, message ?? wireMessage(code))
}

/** The wire text for a code: ours when we know it, the code itself when we do not. */
function wireMessage(code: string): string {
  return isRedlineErrorCode(code) ? REDLINE_ERROR_MESSAGE[code] : code
}

/** A required non-empty session id, or null. */
function sessionIdOf(call: RedlineCall): string | null {
  const id = call.sessionId
  return typeof id === 'string' && id !== '' ? id : null
}

/** A required non-negative integer seq, or null. */
function seqArgOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

/** Our data directory, or null when the harness home is not composed. */
function dataDirOf(ctx: Context): string | null {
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
function dshHomeOf(ctx: Context): string | null {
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
function supervisorIndexDirOf(ctx: Context): string | null {
  const dir = dataDirOf(ctx)
  return dir === null ? null : join(dir, 'supervisor')
}

/** Read a session's local edits. A missing file is an empty table; a corrupt one refuses loudly. */
async function readTable(ctx: Context, sessionId: string): Promise<RedlineEnvelope<DraftTable>> {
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
const writeQueues = new Map<string, Promise<unknown>>()
let writeTicket = 0

/** Run `task` after every earlier queued write for that session has settled. */
function withSessionLock<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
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
async function writeTable(ctx: Context, sessionId: string, table: DraftTable): Promise<RedlineEnvelope<DraftTable>> {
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
async function onCurrentSurface(ctx: Context, sessionId: string, seq: number): Promise<boolean | null> {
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
function gateClassOf(type: string): RowClass | null {
  if (type === 'user/message') return 'user'
  if (type === 'tool/result') return 'tool'
  if (type === 'assistant/message') return 'assistant'
  // Host-protected families: inert in the UI, and refused here as well.
  if (type === 'system/message' || type === 'developer/message' || type === 'request/header') return 'system'
  return null
}

/** The durable event for a seq, read through `ctx.sessionQuery` (never a sync reader). */
async function resolveEvent(ctx: Context, sessionId: string, seq: number): Promise<RedlineEnvelope<unknown>> {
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
async function turnStateOfSession(ctx: Context, sessionId: string): Promise<TurnState> {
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
function rowOf(seq: number, event: unknown): Record<string, unknown> {
  return {
    seq,
    type: typeOf(event as never),
    text: fullTextOf(event as never),
    reasoning: fullReasoningOf(event as never),
    ...(isErrorOf(event as never) ? { isError: true } : {}),
  }
}

// ── the ops ─────────────────────────────────────────────────────────────────

/**
 * Whether the panel may edit this session at all, and if not, why in machine terms.
 * The client shows the demo's sentence and disables `保存` BEFORE any round trip.
 */
/** 把 catch 到的任何东西变成一句话。 */
const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const readTurnState: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  return redlineOk(await turnStateOfSession(ctx, sessionId))
}

/** One row's full content. The editor's only prefill source. */
const readRow: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  const seq = seqArgOf(call.seq)
  if (sessionId === null || seq === null) return fail(REDLINE_ERROR.badRequest)
  const event = await resolveEvent(ctx, sessionId, seq)
  if (!event.ok) return event
  return redlineOk(rowOf(seq, event.value))
}

/** The local edits of one session. */
const listDrafts: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  return await readTable(ctx, sessionId)
}

/**
 * Save one row's local edit. Overwrites (one row, one edit), refuses an empty or
 * unchanged submission, and writes ONLY our own file.
 */
const updateDraft: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  const seq = seqArgOf(call.seq)
  if (sessionId === null || seq === null) return fail(REDLINE_ERROR.badRequest)
  const edit = call.edit
  if (edit === null || typeof edit !== 'object' || Array.isArray(edit)) return fail(REDLINE_ERROR.badRequest)
  const bag = edit as { text?: unknown; reasoning?: unknown; isError?: unknown; cat?: unknown; name?: unknown }
  if (typeof bag.text !== 'string') return fail(REDLINE_ERROR.badRequest)
  if (bag.reasoning !== undefined && typeof bag.reasoning !== 'string') return fail(REDLINE_ERROR.badRequest)
  if (bag.isError !== undefined && typeof bag.isError !== 'boolean') return fail(REDLINE_ERROR.badRequest)
  const next = { text: bag.text, reasoning: bag.reasoning ?? '', isError: bag.isError ?? false }

  // The demo's own gate (`blocked = turnOpen || !live`), enforced on the host too:
  // the panel disables the button, and this is the safety net behind it.
  const state = await turnStateOfSession(ctx, sessionId)
  if (!state.known) return fail(REDLINE_ERROR.notLive)
  if (state.open) return fail(REDLINE_ERROR.turnOpen)

  // 读—改—写整段串行化（同一会话的并发保存不再互相覆盖）。
  return await withSessionLock(sessionId, async () => {
    const current = await readTable(ctx, sessionId)
    if (!current.ok) return current
    const event = await resolveEvent(ctx, sessionId, seq)
    if (!event.ok) return event
    // ── 宿主侧的能力校验（Code Review P1-3）──────────────────────────────────────
    // 客户端的能力判定只有一道门：旧客户端 / 另一个标签页 / 直接 POST 都能绕过它，
    // 而 `child.start` 会把草稿当"你改好的上下文"逐字写进子会话第一句话。
    // 这里用**两半共用**的 `ability()` 再判一次，判据是底层事件类型（`AGENTS.md` §2.3.1）。
    const type = typeOf(event.value as never)
    const rowClass = gateClassOf(type)
    if (rowClass === null) return fail(REDLINE_ERROR.unsupportedType)
    const onSurface = await onCurrentSurface(ctx, sessionId, seq)
    const shadowed = onSurface === false
    const verdictAbility = ability({
      seq,
      type,
      cat: rowClass,
      shadowed,
      isReplacement: !shadowed,
      compacted: false,
    })
    if (!verdictAbility.canRewrite) {
      if (verdictAbility.blockReason === 'assistant-immutable') return fail(REDLINE_ERROR.assistantImmutable)
      if (verdictAbility.blockReason === 'shadowed') return fail(REDLINE_ERROR.shadowed)
      return fail(REDLINE_ERROR.unsupportedType)
    }
    const row: SurfaceRowText = {
      seq,
      text: fullTextOf(event.value as never),
      reasoning: fullReasoningOf(event.value as never),
      isError: isErrorOf(event.value as never),
    }
    const verdict = checkChange(row, current.value, next)
    if (!verdict.ok) return fail(verdict.code)

    const localEdit: LocalEdit = {
      seq,
      text: next.text,
      reasoning: next.reasoning,
      isError: next.isError,
      updatedAt: new Date().toISOString(),
      ...(typeof bag.cat === 'string' ? { cat: bag.cat } : {}),
      ...(typeof bag.name === 'string' ? { name: bag.name } : {}),
    }
    return await writeTable(ctx, sessionId, putEdit(current.value, localEdit))
  })
}

/** Forget one row's local edit (the row goes back to its original). */
const dropDraft: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  const seq = seqArgOf(call.seq)
  if (sessionId === null || seq === null) return fail(REDLINE_ERROR.badRequest)
  // 与 `draft.update` 同一道门（Code Review P2）：不 live / 轮次未闭合都不许写，
  // 否则任意 sessionId 都能在我们的数据目录里造出一个空草稿文件。
  const state = await turnStateOfSession(ctx, sessionId)
  if (!state.known) return fail(REDLINE_ERROR.notLive)
  if (state.open) return fail(REDLINE_ERROR.turnOpen)
  return await withSessionLock(sessionId, async () => {
    const current = await readTable(ctx, sessionId)
    if (!current.ok) return current
    const next = dropEdit(current.value, seq)
    // 没有任何改动可丢：什么都不做，也不创建文件（幂等且零副作用）。
    if (next === current.value) return redlineOk(current.value)
    return await writeTable(ctx, sessionId, next)
  })
}

/**
 * 把某一行标为「不要」或取消这个标记（`docs/11` D65）。**只写我们自己的草稿文件。**
 *
 * ⚠️ 这不是"删除"：平台只有 append/replace（`docs/01`），fork 的种子也排除不掉某一条（F38）。
 * 它只是把"这一条作废"记在本地，开启子会话时由首条任务**逐字声明**。
 */
const excludeDraft: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  const seq = seqArgOf(call.seq)
  if (sessionId === null || seq === null) return fail(REDLINE_ERROR.badRequest)
  const state = await turnStateOfSession(ctx, sessionId)
  if (!state.known) return fail(REDLINE_ERROR.notLive)
  if (state.open) return fail(REDLINE_ERROR.turnOpen)
  const on = call.excluded !== false
  return await withSessionLock(sessionId, async () => {
    const current = await readTable(ctx, sessionId)
    if (!current.ok) return current
    const alreadyMarked = isDeleted(current.value, seq)
    // 幂等：状态没变就**不落盘**（与 draft.drop 同一套口径：没有变化就不产生副作用）。
    if (on === alreadyMarked) return redlineOk(current.value)
    // ⚠️ 取消删除必须走 `unmarkDeleted`（`docs/03` R4.8）：它只去掉删除标记、**保留编辑正文**，
    // 所以"改了一条 → 删除 → 取消删除"能回到改后的正文。`dropEdit` 的新语义是
    // 「已删除编辑稿 → 已删除原文」（清正文、留删除态），用在这里会变成"取消删除没生效"。
    const next = on
      ? putDeleted(current.value, seq, new Date().toISOString())
      : unmarkDeleted(current.value, seq)
    return await writeTable(ctx, sessionId, next)
  })
}

interface CarrierSourceAgentFace extends RedlineModelAgent {
  readonly options?: { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: string; readonly maxTokens?: number }
  readonly session?: { readonly header?: { readonly cwd?: string; readonly agentPreset?: string } }
  readonly ctx?: Context
}

interface CarrierWorkspaceRegistryFace {
  resolveByPath?(path: string): Promise<{ readonly id: string; readonly path: string } | undefined>
}

interface CarrierPlanValue {
  readonly operationId: string
  readonly draftRevision: string
  readonly surfaceFingerprint: string
  readonly manifestFingerprint: string
  readonly items: readonly { readonly label: string; readonly text: string }[]
  readonly carriedSeqs: readonly number[]
  readonly excludedSeqs: readonly number[]
  readonly prompt: string | null
  readonly metrics: { readonly bytes: number; readonly lines: number; readonly edits: number } | null
  readonly refusal: { readonly code: string; readonly message: string } | null
  /**
   * Host-computed manifest counts（`docs/19` §6.4）。客户端**不再自己算一份合并**：
   * `trimmed` 已经是"有效裁剪"（被人工编辑/明确保留/删除覆盖掉的不计在内）。
   */
  readonly counts: {
    readonly total: number
    readonly carried: number
    readonly edited: number
    readonly deleted: number
    readonly trimmed: number
    readonly kept: number
  }
  /** 有有效决定时是不透明 `"<decisionRevision>:<reportRevision>"`，否则 `''`。 */
  readonly diagnosticRevision: string
  /** 存在决定文件、但已与当前来源/草稿/规则不匹配时为 true（决定不生效）。 */
  readonly diagnosticStale: boolean
  /**
   * 逐条去向（`docs/16` §4.1/§6.4 的条目级审计）：**每一条来源**这次是带上、被改、
   * 被删还是被体检裁剪，以及裁剪的理由。宿主算，客户端只显示 —— 同一条合并算法。
   */
  readonly decisionSnapshot: readonly CarrierDecisionSnapshotEntry[]
}

/**
 * 只在**有效**（非 stale）时才进入 manifest 的决定。
 *
 * `docs/19` §6.1：没有接受的建议不得传给 manifest；`dismiss` 永远不改变 delivery。
 */
interface AppliedDiagnosticDecisions {
  readonly effect: DiagnosticDecisionEffect
  readonly revision: string
  readonly stale: boolean
}

/**
 * 读我们自己的体检决定文件（**只读**，不建目录、不落盘）。
 *
 * 复用**唯一**那个决定文件所有者（`redline-diagnostic-store.ts`）的读取器，不另写平行实现。
 * 坏 JSON / 未知 schema / 未知 rules / 串会话一律**拒绝**，绝不当空表（`docs/19` §6.2）；
 * 只有"文件不存在"才是空决定集。
 */
async function readDiagnosticDecisions(ctx: Context, sessionId: string): Promise<RedlineEnvelope<DiagnosticDecisionFile>> {
  let store: ReturnType<typeof createRedlineDiagnosticStore>
  try {
    store = createRedlineDiagnosticStore(ctx)
  } catch (error) {
    return fail(REDLINE_ERROR.internal, messageOf(error))
  }
  try {
    return redlineOk(await store.read(sessionId))
  } catch (error) {
    if (error instanceof DiagnosticStoreError) {
      // `io` 是环境问题；其余（corrupt/schema/rules/identity/updater）都是"这份文件不能信"。
      return fail(error.code === 'io' ? REDLINE_ERROR.internal : REDLINE_ERROR.diagnosticCorrupt, error.message)
    }
    return fail(REDLINE_ERROR.internal, messageOf(error))
  }
}

/**
 * 把决定折算成"这一份 manifest 能不能用"的效果。
 *
 * ⚠️ 关键一致性：stale 判定必须用**写决定时同一份观察**的版本 —— 也就是体检捕获
 * （`runDiagnostic`）产生的 `rulesVersion / surfaceFingerprint / reportRevision / draftRevision`。
 * 不能用 carrier 自己那条严格捕获的指纹：两条捕获的指纹算法与输入事件集合不同，
 * 拿它们互比会让**每一条已接受的决定永远被判 stale**（裁剪永远不生效）。
 *
 * 没有任何决定时**绝不**为它多跑一次体检：旧 carrier/旧草稿的行为逐字保持。
 * 存在决定却无法重算报告（例如运行时没有观察服务）时**拒绝**，不"猜着应用"。
 */
async function appliedDecisionsOf(
  ctx: Context,
  sessionId: string,
  file: DiagnosticDecisionFile,
): Promise<RedlineEnvelope<AppliedDiagnosticDecisions>> {
  if (file.entries.length === 0) {
    return redlineOk({ effect: { stale: false, trimmed: [], kept: [], dismissed: [] }, revision: '', stale: false })
  }
  const report = await runDiagnostic(ctx, sessionId)
  if (!report.ok) return report
  const current = report.value
  const scope: DiagnosticDecisionScope = {
    rulesVersion: current.rulesVersion,
    reportRevision: current.reportRevision,
    surfaceFingerprint: current.surfaceFingerprint,
    draftRevision: current.draftRevision,
  }
  const effect = diagnosticDecisionEffect(file, scope)
  // 覆盖不完整 ⟹ 无法重验被决定的那一条 ⟹ 决定一律不生效（`docs/19` §4.3「incomplete 只读」）。
  if (effect.stale || current.incomplete) {
    return redlineOk({
      effect: { stale: true, trimmed: [], kept: [], dismissed: [] },
      revision: '',
      stale: true,
    })
  }
  return redlineOk({ effect, revision: `${String(file.revision)}:${file.reportRevision}`, stale: false })
}

function manifestCategory(candidate: CapturedEventSource): RowClass {
  return candidate.sourceRole === 'system' ? 'system' : candidate.sourceRole
}

interface CarrierConfirmationToken {
  readonly operationId: string
  readonly draftRevision: string
  readonly surfaceFingerprint: string
  readonly manifestFingerprint: string
  readonly taskFingerprint: string
  /**
   * 预览时所审的体检决定版本（`docs/19` §6.4）。
   * **可选**：没有体检决定时旧客户端/旧 token 保持一致；一旦存在有效决定就必须相等，
   * 否则要求重新预览（旧 token 不允许在"有决定"的世界上继续用）。
   */
  readonly diagnosticRevision?: string
}

function encodeCarrierConfirmation(value: CarrierConfirmationToken): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

function decodeCarrierConfirmation(raw: unknown): CarrierConfirmationToken | null {
  if (typeof raw !== 'string' || raw === '') return null
  try {
    const value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<CarrierConfirmationToken>
    if (typeof value.operationId !== 'string' || typeof value.draftRevision !== 'string'
      || typeof value.surfaceFingerprint !== 'string' || typeof value.manifestFingerprint !== 'string'
      || typeof value.taskFingerprint !== 'string') return null
    if (value.diagnosticRevision !== undefined && typeof value.diagnosticRevision !== 'string') return null
    return value as CarrierConfirmationToken
  } catch { return null }
}


/** Optional human-written anchor: kept short, trimmed, and mirrored head+tail. */
const CARRIER_ANCHOR_LIMIT = 2000

/** A supervisor run id becomes a path segment; shared with the module that mints them. */
const SAFE_RUN_ID = SAFE_RUN_ID_OF_RUN

/** True for a run id the ledger and the filesystem can both accept. */
function isSafeRunId(value: string): boolean {
  return value !== '' && value.length <= 50 && SAFE_RUN_ID.test(value)
}

/**
 * True when this `anchor.start` owns an L1 rule card (docs/21 §4.2.1).
 *
 * A plain anchored conversation (no supervisor run) is L1 by default. An EXPLICIT
 * tier still decides: `none` stays a clean L0 conversation, `side-eval` always
 * gets the card, and `supervised` gets one only when no run was named (there is no
 * L2 ledger to own it then).
 */
function wantsL1Card(tier: GuardTier | undefined, hasRun: boolean, runtimeAnchor: string): boolean {
  if (runtimeAnchor.trim() === '') return false
  if (tier === undefined) return !hasRun
  if (tier === 'none') return false
  if (tier === 'side-eval') return true
  return !hasRun
}

/**
 * Persist one L1 rule card AFTER its session exists.
 *
 * The session creation has already succeeded by the time this runs, so NO failure
 * here may turn into a failed start: a rejected card is reported through
 * `reportAnchorFailure` (logger + durable JSONL under plugin data) and the start
 * still returns its session. The card is keyed by the exact session id, so the
 * cold-start watcher finds the same conversation and nobody else.
 */
async function persistL1AnchorCard(
  ctx: Context,
  input: {
    readonly sessionId: string
    readonly draft: AnchorDraft
    /**
     * Where the card says the conversation works. For a DSH worktree start this
     * is the checkout the host created (`created.path`), never the source
     * project: a cold start mounts the runtime by reading this field, so the
     * source spelling would silently move the session back out of its tree.
     */
    readonly cwd: string
    readonly worktreeBranch?: string
    readonly repositoryRoot?: string
  },
): Promise<boolean> {
  let record
  try {
    record = buildAnchorRecord({
      sessionId: input.sessionId,
      goal: input.draft.goal,
      acceptance: input.draft.acceptance,
      discipline: input.draft.discipline,
      cwd: input.cwd,
      ...(input.worktreeBranch === undefined ? {} : { worktreeBranch: input.worktreeBranch }),
      ...(input.repositoryRoot === undefined ? {} : { repositoryRoot: input.repositoryRoot }),
    })
  } catch (error) {
    // The human confirmed these bytes, so a rejection here is a plugin bug (not a
    // bad request): keep the session, make the missing card explainable.
    await reportAnchorFailure(ctx, input.sessionId, error)
    return false
  }
  try {
    await createRedlineAnchorStore(ctx).write(record)
    return true
  } catch (error) {
    await reportAnchorFailure(ctx, input.sessionId, error)
    return false
  }
}

/**
 * Mount the L1 live runtime right after the card exists (docs/21 §4.1).
 *
 * `anchor.start` waits for the session because the card must never strand a
 * creation, so `agent/created` has already fired by now. This is the only point
 * where a brand-new L1 conversation can get its Side-Eval, turn-stopping and
 * executor fallback without waiting for a restart.
 *
 * Every failure is reported, never thrown: the session exists and the human
 * asked for a conversation, not for a failure.
 */
async function mountL1RuntimeForFreshSession(ctx: Context, sessionId: string): Promise<void> {
  const registry = ctx.get('agents') as { get?(id: string): unknown } | undefined
  const live = registry?.get?.(sessionId)
  if (live === undefined || live === null) {
    await reportAnchorFailure(ctx, sessionId, new Error('L1 runtime mount skipped: the live agent is unavailable after anchor.start'))
    return
  }
  try {
    const mounted = await mountL1AnchorRuntime(ctx as never, live as never)
    if (mounted === null) {
      await reportAnchorFailure(ctx, sessionId, new Error('L1 runtime mount skipped: the live agent has no usable session context'))
    }
  } catch (error) {
    await reportAnchorFailure(ctx, sessionId, error)
  }
}

/** Deterministic identities for one anchored conversation request. */
function anchoredIds(operationId: string) {
  const suffix = stableFingerprint(operationId)
  return {
    sessionId: `session-anchor-${suffix.slice(0, 24)}`,
    promptRequestId: `anchor-prompt-${suffix.slice(24, 48)}`,
  }
}

/** Read the four human-written fields; `null` means a non-string arrived. */
function anchorDraftOf(call: RedlineCall): AnchorDraft | null {
  const values: string[] = []
  for (const key of ['task', 'goal', 'acceptance', 'discipline'] as const) {
    const value = call[key]
    if (typeof value !== 'string') return null
    values.push(value)
  }
  return { task: values[0] ?? '', goal: values[1] ?? '', acceptance: values[2] ?? '', discipline: values[3] ?? '' }
}

interface AnchorSource {
  readonly agent: CarrierSourceAgentFace
  readonly cwd: string
  readonly workspaceId: string
  readonly config: CarrierConfirmedConfig
}

/** True when `cwd` points at one of this plugin's ungrouped supervisor worktrees. */
function isSupervisorWorktreeCwd(cwd: string): boolean {
  return /[\\/]\.guard[\\/]worktrees[\\/][^\\/]+[\\/]?$/.test(cwd)
}

/** Fail clearly when the source session has no registered DSH workspace. */
function missingSourceWorkspaceError(cwd: string): RedlineEnvelope<never> {
  if (isSupervisorWorktreeCwd(cwd)) {
    return fail(
      REDLINE_ERROR.badRequest,
      'source session runs in an ungrouped worktree; switch to the main workspace session to start a new conversation',
    )
  }
  return fail(REDLINE_ERROR.internal, 'source workspace is unavailable')
}

/** Resolve the source session's config/workspace without reading or writing its context. */
async function resolveAnchorSource(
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
async function anchorGate(ctx: Context, sessionId: string): Promise<RedlineEnvelope<never> | null> {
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
async function guardStoreFor(
  ctx: Context,
  cwd: string,
  runId: string,
): Promise<{ readonly store: GuardStore; readonly root: string }> {
  const located = await locateRunRoot({ cwd, runId, home: dshHomeOf(ctx), workspace: cwd })
  const root = located?.root ?? join(cwd, 'docs', 'guard', runId)
  return { store: new GuardStore(root), root }
}

/**
 * Refuse a guard write whose run record belongs to another session.
 *
 * `guard.rollback` already checked this; `continue` / `switch` did not, so a
 * mistyped run id let one session edit another session's ledger while acting on
 * its own agent and goal. Called INSIDE the session lock: the record can be
 * bound between the outer read and the write.
 */
async function ownershipGate(store: GuardStore, sessionId: string): Promise<RedlineEnvelope<never> | null> {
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

/** Read-only anchored-conversation preview; no session or ledger write. */
const anchorPlan: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const gate = await anchorGate(ctx, sessionId)
  if (gate !== null) return gate
  const draft = anchorDraftOf(call)
  if (draft === null) return fail(REDLINE_ERROR.badRequest)
  const composed = composeAnchorOrProblem(draft)
  if (!composed.ok) return fail(REDLINE_ERROR.anchorInvalid, composed.message)
  const resolved = await resolveAnchorSource(ctx, sessionId)
  if (!resolved.ok) return resolved.envelope
  const { config, cwd, workspaceId } = resolved.source
  return redlineOk({
    snapshot: composed.value.text,
    snapshotFingerprint: composed.value.fingerprint,
    requestFingerprint: anchorRequestFingerprint(draft),
    title: anchorTitle(draft),
    workspaceId,
    // The dialog shows this read-only: the probes and every relative path of
    // the new run resolve against it, so a handoff written for another repo is
    // visible before the human confirms instead of after the first probe fails.
    cwd,
    config: {
      agentPreset: config.agentPreset,
      provider: config.provider,
      model: config.model,
      ...(config.reasoningEffort.startsWith('not-') ? {} : { reasoningEffort: config.reasoningEffort }),
    },
  })
}

/**
 * The DSH checkout one start must ask the host for (`docs/23` §4.4.1/§4.4.2).
 *
 * `name` is omitted for L1 (the host mints one); an L2 run freezes
 * `guard/<run-id>` in its own ledger, which is the only authority here.
 */
interface DshWorktreeIntent {
  readonly name?: string
  readonly from?: string
}

/** Create one ordinary root conversation with the frozen runtime snapshot; no return path. */
const anchorStart: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  const operationId = typeof call.operationId === 'string' ? call.operationId.trim() : ''
  if (sessionId === null || operationId === '' || operationId.length > 200) return fail(REDLINE_ERROR.badRequest)
  // The tier is part of what the human confirmed: an explicit but illegal value
  // is a structured refusal, never a silent historical start with rules the
  // human did not choose. A missing value keeps the legacy shape.
  const tierArg = guardTierArgOf(call)
  if (!tierArg.ok) return fail(REDLINE_ERROR.badRequest, tierArg.message)
  const gate = await anchorGate(ctx, sessionId)
  if (gate !== null) return gate
  const draft = anchorDraftOf(call)
  if (draft === null) return fail(REDLINE_ERROR.badRequest)
  const composed = composeAnchorOrProblem(draft)
  if (!composed.ok) return fail(REDLINE_ERROR.anchorInvalid, composed.message)
  if (call.snapshotFingerprint !== composed.value.fingerprint
    || call.requestFingerprint !== anchorRequestFingerprint(draft)) return fail(REDLINE_ERROR.draftsChanged)
  const resolved = await resolveAnchorSource(ctx, sessionId)
  if (!resolved.ok) return resolved.envelope
  const { config: baseConfig, cwd: sourceCwd, workspaceId: sourceWorkspaceId } = resolved.source
  const guardRunId = typeof call.guardRunId === 'string' ? call.guardRunId.trim() : ''
  if (guardRunId !== '' && !isSafeRunId(guardRunId)) {
    return fail(REDLINE_ERROR.badRequest, 'run id is invalid')
  }
  // ── L1 独立工作树的开关（docs/23 §4.4.1）──────────────────────────────
  // 只接受布尔值：`worktree: 'yes'` 这种版本错位绝不能默默当成 false 开一个
  // 源仓库会话。有 `guardRunId` 时这份开关没有意义（L2 的检出由台账决定），
  // 直接忽略——对话框残留的值不该把一条合法 L2 启动变成错误。
  if (call.worktree !== undefined && typeof call.worktree !== 'boolean') {
    return fail(REDLINE_ERROR.badRequest)
  }
  const wantsL1Worktree = call.worktree === true && guardRunId === ''
  if (call.worktreeFrom !== undefined && typeof call.worktreeFrom !== 'string') {
    return fail(REDLINE_ERROR.badRequest)
  }
  const requestedFrom = typeof call.worktreeFrom === 'string' ? call.worktreeFrom.trim() : ''
  // A base ref is handed to git; validate it BEFORE any session or ledger write
  // and keep the offending text so the dialog can show what to fix.
  if (requestedFrom !== '' && !isSafeBaseBranchRef(requestedFrom)) {
    // The predicate narrows `requestedFrom` to `never` in this branch; the
    // offending text comes from the un-narrowed value so the dialog can show it.
    const shown = typeof call.worktreeFrom === 'string' ? call.worktreeFrom : ''
    return fail(REDLINE_ERROR.badRequest, `worktree base branch is invalid: ${shown}`)
  }
  if (wantsL1Worktree) {
    // L0 是一条纯净会话，没有可以承载规则卡的工作树：拒绝而不是静默降级。
    if (tierArg.tier === 'none') {
      return fail(REDLINE_ERROR.badRequest, 'L0 does not support a worktree: turn the option off')
    }
    // 没装可选宿主插件时必须明说，而不是开一个源仓库会话假装成功。
    if (dshWorktreeServiceOf(ctx) === undefined) {
      return fail(REDLINE_ERROR.badRequest, 'the host worktree service is unavailable; turn the option off')
    }
  }
  // The harness home is needed BEFORE any run-existence check: a plugin-data run
  // is not under the checkout at all, so the old `docs/guard` access test would
  // answer "supervisor run is missing" for a ledger that exists.
  const home = dshHomeOf(ctx)
  const requestedWorktree = typeof call.guardWorktreePath === 'string' ? call.guardWorktreePath.trim() : ''
  let runCwd = ''
  if (requestedWorktree !== '') {
    if (guardRunId === '') return fail(REDLINE_ERROR.badRequest, 'worktree requires a supervisor run id')
    // Only this run's own worktree, so neither `..` nor a symlink can point the
    // new session at an unrelated checkout.
    //
    // The ANCHOR is the source repository's own `realpath`: resolving the
    // expected path first (as this code used to) lets a symlinked `.guard` or
    // `.guard/worktrees` move BOTH sides into another repository at once, and
    // the comparison then proves only that a foreign checkout equals itself.
    const expected = join(sourceCwd, '.guard', 'worktrees', guardRunId)
    try {
      const anchor = join(await realpath(sourceCwd), '.guard', 'worktrees', guardRunId)
      const resolvedWorktree = await realpath(requestedWorktree)
      if (resolvedWorktree !== anchor) {
        return fail(REDLINE_ERROR.badRequest, 'worktree does not belong to this run')
      }
      await access(join(resolvedWorktree, '.git'))
      // A plugin-data run records the checkout it works in, and macOS resolves
      // `/var` to `/private/var`: both spellings of the same directory are tried.
      let located = null as Awaited<ReturnType<typeof locateRunRoot>>
      for (const owner of [resolvedWorktree, expected]) {
        located = await locateRunRoot({ cwd: owner, runId: guardRunId, home, workspace: owner })
        if (located !== null) break
      }
      if (located === null) throw new Error('run is missing in that worktree')
    } catch {
      return fail(REDLINE_ERROR.badRequest, 'worktree is unavailable')
    }
    // Always store the canonical path under `sourceCwd` rather than raw client spelling.
    runCwd = expected
  }
  const rawPermission = call.permissionPreset
  if (rawPermission !== undefined && rawPermission !== 'danger-full-access') {
    return fail(REDLINE_ERROR.badRequest, 'permission preset is invalid')
  }
  const permissionPreset = rawPermission === 'danger-full-access' ? rawPermission : undefined
  // 这一次 `control.start` 要交给宿主的工作树意图（`docs/23` §4.4.1/§4.4.2）：
  //   · L1 独立会话：只带基础分支，名字由宿主自动生成；
  //   · L2 待创建 run：名字/基础分支来自台账（`guard/<runId>`），因为台账才是
  //     这次运行的唯一事实来源；
  //   · 历史 plugin 工作树 / 普通 run：`undefined`，请求形状一字节不变。
  let dshWorktree: DshWorktreeIntent | undefined
  /**
   * The run's own ledger, when this start located it somewhere the legacy
   * `guardStoreFor(cwd, …)` cannot see (a DSH run that already moved into its
   * checkout keeps its ledger in plugin data with `workspace = created.path`).
   * Undefined keeps every historical read exactly where it was.
   */
  let probedStore: GuardStore | undefined
  /** The checkout the ledger names: the directory the run really works in. */
  let ledgerCwd: string | undefined
  if (wantsL1Worktree) {
    dshWorktree = { ...(requestedFrom === '' ? {} : { from: requestedFrom }) }
  }
  // `guardWorktreePath` is the historical plugin layout and owns its own
  // validation below; the DSH shapes are located by their ledger instead.
  if (guardRunId !== '' && requestedWorktree === '') {
    const probed = await probeGuardRunRoot(ctx, sessionId, sourceCwd, guardRunId, home, { includeOwnedCheckout: true })
    if (!probed.ok) {
      // An unreadable record is not "missing": keep it observable instead of
      // mislabeling a corrupt ledger as a run that never existed.
      if (!probed.missing) return fail(REDLINE_ERROR.internal, probed.message)
    } else if (probed.meta.worktreeMode === 'dsh') {
      const pending = probed.meta.worktreePending === true
      // A created checkout must still be USABLE — not merely present.
      //
      // `stat` FOLLOWS symlinks, so a link to a scratch directory satisfied the
      // old "the directory is there" test and the start ran to completion: Step 4b
      // moved the session's `workingDirectory` into that directory, Step 5's
      // `changedPaths` silently answered `[]` for a non-git tree (no error at all),
      // Step 6 bound `run.json` to the session with `phase: 'running'`, and Step 7
      // sent the first message — a run with no git, no scope audit and no
      // checkpoint/rollback, whose ledger can never be opened again.
      //
      // `checkoutUsability` answers the whole question at once: a real directory,
      // a git checkout, and the SAME repository as the one this run belongs to
      // (`sourceWorkspace`, the field `finalizeDshWorktreeRun` froze; the source
      // project is the fallback for a ledger that never recorded one).
      const usability: CheckoutUsability | null = pending
        ? null
        : probed.path === undefined
          ? 'missing'
          : await checkoutUsability(probed.meta.sourceWorkspace ?? sourceCwd, probed.path)
      // The ledger names the checkout, so "the directory is gone" is a fact — not
      // the "run is missing" the historical plugin probe would answer a few lines
      // below. Saying it here keeps the diagnosis actionable (restore or archive)
      // and never falls through into a path that could start in the source repo.
      if (usability === 'missing') {
        return fail(
          REDLINE_ERROR.badRequest,
          'the run worktree directory is missing; restore or archive this run before starting it again',
        )
      }
      // A real checkout of ANOTHER repository is neither this run's checkout nor a
      // missing directory: a retargeted symlink has to be put back, so the repair
      // names restoring rather than recreating. Both refusals are decided BEFORE
      // any session, `worktrees.create` or ledger write.
      if (usability === 'foreign') {
        return fail(
          REDLINE_ERROR.badRequest,
          'the run worktree belongs to another repository; restore it before starting this run again',
        )
      }
      if (pending || usability === 'ok') {
        dshWorktree = probed.worktree ?? { name: `guard/${guardRunId}` }
        probedStore = new GuardStore(probed.root)
        ledgerCwd = probed.path
      }
    }
  }
  // A worktree run keeps its own checkout. It never gets a workspace of its own:
  // the header stays on the source project (which is what DSH groups the sidebar
  // by) and only the effective directory moves — see the `projectCwd` field.
  //
  // Both `'dsh'` shapes are located by their ledger and skipped here: a pending
  // run has no checkout on disk yet (the host creates it inside `control.start`),
  // and a created one keeps no ledger under the source project at all. The
  // probe below would refuse both for the wrong reason.
  if (dshWorktree === undefined && runCwd === '' && guardRunId !== '') {
    // Check both checkout roots when `guardWorktreePath` is omitted: a stale
    // worktree must never silently hijack a main-workspace run, and a fallback
    // candidate must pass the same `.git` + realpath boundary check.
    // A readable run in ANY layout counts, and a stale directory still counts:
    // two copies of one id must refuse instead of silently hijacking (the old
    // rule keyed on the path, and a hand-made empty directory is exactly the
    // stale copy that rule exists for).
    let hasSourceLedger = true
    try { await access(join(sourceCwd, 'docs', 'guard', guardRunId)) } catch { hasSourceLedger = false }
    if (!hasSourceLedger) {
      hasSourceLedger = await locateRunRoot({ cwd: sourceCwd, runId: guardRunId, home, workspace: sourceCwd }) !== null
    }
    const worktreesRoot = join(sourceCwd, '.guard', 'worktrees')
    const candidate = join(worktreesRoot, guardRunId)
    let hasWorktreeLedger = false
    try {
      // Anchored on the SOURCE repository, exactly like `anchorStart` and
      // `probeGuardRunRoot`: resolving `worktreesRoot` first would let a
      // symlinked parent directory answer for another repository's checkout.
      const resolvedRepo = await realpath(sourceCwd)
      const resolvedCandidate = await realpath(candidate)
      if (resolvedCandidate === join(resolvedRepo, '.guard', 'worktrees', guardRunId)) {
        await access(join(resolvedCandidate, '.git'))
        // The recorded owner of a plugin-data run is the checkout it works in;
        // macOS resolves `/var` to `/private/var`, so both spellings are tried.
        for (const owner of [resolvedCandidate, candidate]) {
          const located = await locateRunRoot({ cwd: owner, runId: guardRunId, home, workspace: owner })
          if (located !== null) {
            hasWorktreeLedger = true
            break
          }
        }
        if (!hasWorktreeLedger) {
          try {
            await access(join(resolvedCandidate, 'docs', 'guard', guardRunId))
            hasWorktreeLedger = true
          } catch { /* no legacy copy in this checkout either */ }
        }
      }
    } catch { /* not a valid worktree run */ }
    if (hasSourceLedger && hasWorktreeLedger) {
      return fail(REDLINE_ERROR.badRequest, 'supervisor run exists in both workspace and worktree; specify guardWorktreePath')
    }
    if (!hasSourceLedger && !hasWorktreeLedger) {
      return fail(REDLINE_ERROR.badRequest, 'supervisor run is missing')
    }
    if (hasWorktreeLedger) runCwd = candidate
  }
  const cwd = runCwd === '' ? sourceCwd : runCwd
  // A worktree run keeps the SOURCE project as its header directory: DSH groups
  // the sidebar by `header.cwd === workspace.path`, and the plugin must never
  // register the run directory as a workspace of its own. The session is moved
  // into the checkout through the Host working-directory service instead, so it
  // stays grouped under the project the run belongs to.
  const workspaceId = sourceWorkspaceId
  let config = baseConfig
  const requested = call.config !== null && typeof call.config === 'object'
    ? call.config as Record<string, unknown>
    : null
  if (requested !== null) {
    const provider = typeof requested.provider === 'string' ? requested.provider.trim() : ''
    const model = typeof requested.model === 'string' ? requested.model.trim() : ''
    const reasoningEffort = typeof requested.reasoningEffort === 'string' ? requested.reasoningEffort.trim() : undefined
    if (provider === '' || model === '') return fail(REDLINE_ERROR.badRequest)
    const llm = ctx.get('llm') as CarrierLlmDirectoryFace | undefined
    if (llm === undefined) return fail(REDLINE_ERROR.internal, 'model directory is unavailable')
    let info: Awaited<ReturnType<CarrierLlmDirectoryFace['resolveModelInfo']>>
    try { info = await llm.resolveModelInfo(provider, model) } catch { return fail(REDLINE_ERROR.badRequest, 'selected model is unavailable') }
    if (reasoningEffort !== undefined && !info.reasoning?.efforts.some(level => level.id === reasoningEffort)) {
      return fail(REDLINE_ERROR.badRequest, 'selected reasoning effort is unavailable')
    }
    config = {
      ...config,
      provider,
      model,
      reasoningEffort: reasoningEffort ?? info.reasoning?.defaultEffort ?? 'not-specified',
      inheritedFrom: 'confirmation-selection',
    }
  }
  const ids = anchoredIds(operationId)
  const title = anchorTitle(draft)
  const control = carrierControl(ctx)
  if (guardRunId !== '') {
    // Validate the run BEFORE touching its ledger: a missing record, a run
    // already mounted by another session, or a finished run must not have its
    // `activeExecutor` rewritten by a start that will then fail (or by a second
    // start reusing the id). A retry of THIS operation is allowed: its
    // deterministic carrier id is exactly what the run was bound to.
    const store = probedStore ?? (await guardStoreFor(ctx, cwd, guardRunId)).store
    let meta: Awaited<ReturnType<GuardStore['readMeta']>>
    try {
      meta = await store.readMeta()
    } catch (error) {
      return fail(REDLINE_ERROR.internal, error instanceof Error ? error.message : 'run meta is unreadable')
    }
    if (meta === null) return fail(REDLINE_ERROR.badRequest, 'supervisor run is missing')
    if (meta.sessionId !== undefined && meta.sessionId !== ids.sessionId) {
      return fail(REDLINE_ERROR.badRequest, 'supervisor run is already mounted by another session; refusing to reuse it')
    }
    if (meta.sessionId === undefined && meta.phase !== 'ready' && meta.phase !== 'setup-failed') {
      return fail(REDLINE_ERROR.badRequest, `supervisor run is not startable (phase: ${meta.phase})`)
    }
    // Freeze the route BEFORE the session exists. The first turn's audit reads
    // `run.json` and writes the ledger back; recording this after `start()`
    // raced that audit, which could erase `activeExecutor` with its own snapshot.
    await recordActiveExecutor(ledgerCwd ?? cwd, guardRunId, {
      provider: config.provider,
      model: config.model,
      ...(config.reasoningEffort.startsWith('not-') ? {} : { reasoningEffort: config.reasoningEffort }),
    }, home).catch(() => undefined)
  }
  const result = await control.start({
    carrierId: ids.sessionId,
    cwd,
    agentPreset: config.agentPreset,
    agentOptions: {
      provider: config.provider,
      model: config.model,
      ...(config.reasoningEffort.startsWith('not-') ? {} : { reasoningEffort: config.reasoningEffort }),
    },
    workspaceId,
    ...(runCwd === '' ? {} : { projectCwd: sourceCwd }),
    ...(dshWorktree === undefined ? {} : { dshWorktree }),
    title,
    promptRequestId: ids.promptRequestId,
    promptText: draft.task.trim(),
    runtimeAnchor: composed.value.text,
    ...(guardRunId === '' ? {} : { guardRunId }),
    ...(permissionPreset === undefined ? {} : { permissionPreset }),
  })
  if (!result.ok) return fail(REDLINE_ERROR.internal, `anchor start held: ${result.cause}`)
  // The host's own four fields are the truth when it created a checkout: the
  // card and the reply read them instead of guessing a path.
  const created = result.createdWorktree
  // The session exists NOW, which is the only point where both facts hold: a card
  // would be truthful, and a card write failure can no longer strand a start.
  // The watcher skips sessions whose id this plugin did not mint, so an ordinary
  // conversation never reads this file.
  if (wantsL1Card(tierArg.tier, guardRunId !== '', composed.value.text)) {
    // The card names where the conversation REALLY works: a host checkout that
    // already took the session over, never the source project it was created
    // from (a cold start mounts the runtime from this field).
    if (await persistL1AnchorCard(ctx, {
      sessionId: ids.sessionId,
      draft,
      cwd: created?.path ?? cwd,
      ...(created === undefined
        ? {}
        : { worktreeBranch: created.branch, repositoryRoot: created.repositoryRoot }),
    })) {
      // The card exists NOW, so the runtime can attach to the live session. A
      // failed write must not mount a runtime whose durable rules are missing.
      await mountL1RuntimeForFreshSession(ctx, ids.sessionId)
    }
  }
  if (guardRunId !== '') {
    // The supervisor ledger says whether the first task ever arrived; a fire-and-
    // forget write keeps the response fast while still recording it.
    //
    // The directory must be the one the ledger now claims: `control.start` runs
    // `finalizeDshWorktreeRun`, which moves `run.json.workspace` to `created.path`,
    // so writing through the SOURCE project afterwards would not locate the run
    // and the marker would be silently lost (a new DSH L2 run never set it).
    await markFirstMessageDelivered(created?.path ?? ledgerCwd ?? cwd, guardRunId, home).catch(() => undefined)
  }
  return redlineOk({
    sessionId: ids.sessionId,
    title,
    mode: result.mode,
    delivery: result.delivery,
    messageId: result.messageId,
    ...(created === undefined ? {} : { worktreeBranch: created.branch }),
  })
}

type CarrierAnchorRead =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly message: string }

function carrierAnchorOf(call: RedlineCall): CarrierAnchorRead {
  const raw = call.anchor
  if (raw === undefined || raw === null) return { ok: true, value: '' }
  if (typeof raw !== 'string') return { ok: false, message: '迁移锚点必须是文本' }
  const trimmed = raw.trim()
  if (trimmed.length > CARRIER_ANCHOR_LIMIT) {
    return {
      ok: false,
      message: `迁移锚点有 ${String(trimmed.length)} 字符，超过 ${String(CARRIER_ANCHOR_LIMIT)} 字符上限；请精简后再试`,
    }
  }
  return { ok: true, value: trimmed }
}

/** Optional anchor delivery mode: inside the first message, or as a runtime rule. */
type CarrierAnchorMode = 'message' | 'runtime'

/** Read the optional mode; `null` means an unusable value. Defaults to the first message. */
function carrierAnchorModeOf(call: RedlineCall): CarrierAnchorMode | null {
  const raw = call.anchorMode
  if (raw === undefined || raw === null) return 'message'
  return raw === 'message' || raw === 'runtime' ? raw : null
}

/**
 * The optional guard tier of one carrier call.
 *
 * Absent means "the historical call shape": a migration that predates the tier
 * selector keeps exactly its old behaviour (a runtime anchor is registered when
 * the caller supplied one). An EXPLICIT value is validated strictly — `L1`, `L2`,
 * a near miss or a non-string is a structured refusal, never an implicit L0.
 */
function guardTierArgOf(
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

/** The guard selection one carrier call asked for (tier + prepared run). */
interface CarrierGuardSelection {
  readonly tier?: GuardTier
  readonly runId?: string
  /**
   * The dsh-worktree intent of the run this call selected. Frozen into the
   * confirmation token and the execution input, so the confirmed tree is the
   * tree the session is actually started in (`docs/23` §4.4.3).
   */
  readonly dshWorktree?: DshWorktreeIntent
  /**
   * The checkout a HISTORICAL plugin-worktree run works in
   * (`<sourceCwd>/.guard/worktrees/<runId>`).
   *
   * Such a run keeps its own checkout and its own `run.json.workspace`, so the
   * migration has to freeze the directory it really works in — otherwise the new
   * session opens in the source project while the supervisor is bound to the
   * checkout. Absent for every other shape, so historical inputs stay identical.
   */
  readonly worktreeCwd?: string
}

/**
 * One located run plus everything its callers need from the same ledger read.
 *
 * `missing` separates "there is no such run for this workspace" (a structured
 * refusal every caller words for itself) from "the record exists but cannot be
 * read" (an observable internal failure).
 */
interface GuardRunProbeValue {
  readonly root: string
  readonly meta: RunMeta
  readonly state: GuardState | null
  /** The checkout the run works in, when its ledger names one. */
  readonly path?: string
  /** The dsh-worktree intent frozen by this run (`undefined` for `'plugin'`). */
  readonly worktree?: DshWorktreeIntent
}

type GuardRunProbe =
  | ({ readonly ok: true } & GuardRunProbeValue)
  | { readonly ok: false; readonly missing: boolean; readonly message: string }

/** `realpath` comparison that never throws: an unresolvable path is not the same one. */
async function sameRealDirectory(left: string | undefined, right: string): Promise<boolean> {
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
async function withinRepository(candidate: string, root: string): Promise<boolean> {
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
async function metaAt(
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
async function probeGuardRunRoot(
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
function worktreeIntentOf(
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
async function isDirectoryPath(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

/**
 * Resolve and validate the optional L2 selection of one migration call.
 *
 * A tier and a run id are ONE decision: `supervised` without a prepared run
 * would promise a shape the session cannot have, and a run id under any other
 * label would hide the supervision it actually enables. Both are refused instead
 * of being silently normalised.
 */
async function carrierGuardOf(
  ctx: Context,
  call: RedlineCall,
  sessionId: string,
  operationId: string,
): Promise<{ readonly ok: true; readonly guard: CarrierGuardSelection } | { readonly ok: false; readonly message: string }> {
  const tier = guardTierArgOf(call)
  if (!tier.ok) return { ok: false, message: tier.message }
  const raw = call.guardRunId
  if (raw !== undefined && raw !== null && typeof raw !== 'string') {
    return { ok: false, message: 'guardRunId must be a string' }
  }
  const runId = typeof raw === 'string' ? raw.trim() : ''
  if (runId === '') {
    if (tier.tier === 'supervised') {
      return { ok: false, message: 'guardTier supervised needs the prepared run id (guardRunId)' }
    }
    return { ok: true, guard: tier.tier === undefined ? {} : { tier: tier.tier } }
  }
  if (!isSafeRunId(runId)) return { ok: false, message: 'guardRunId is not a valid run id' }
  if (tier.tier !== 'supervised') {
    return { ok: false, message: 'guardRunId requires guardTier supervised' }
  }
  const agents = ctx.get('agents') as {
    get?(id: string): { readonly session?: { readonly header?: { readonly cwd?: string } } } | undefined
  } | undefined
  const sourceAgent = agents?.get?.(sessionId)
  const sourceCwd = sourceAgent?.session?.header?.cwd
  if (sourceCwd === undefined || sourceCwd === '') {
    return { ok: false, message: 'the source session has no workspace to mount a guard run on' }
  }
  // Three legal ownership shapes (`docs/23` §4.4.3), tried in order; anything
  // else keeps answering the historical "missing for this workspace". The
  // already-created checkout shape is deliberately NOT opted in here: the
  // migration path keeps the exact acceptance set it shipped with.
  const probed = await probeGuardRunRoot(ctx, sessionId, sourceCwd, runId, dshHomeOf(ctx))
  if (!probed.ok) return { ok: false, message: probed.message }
  const meta = probed.meta
  // The carrier id is deterministic from the operation id, so a retry of THIS
  // operation is the only session allowed to find the run already bound.
  const planned = fixedCarrierIds(operationId).carrierId
  if (meta.sessionId !== undefined && meta.sessionId !== planned) {
    return { ok: false, message: 'supervisor run is already mounted by another session; refusing to reuse it' }
  }
  if (meta.sessionId === undefined && meta.phase !== 'ready' && meta.phase !== 'setup-failed') {
    return { ok: false, message: 'supervisor run is not startable (phase: ' + meta.phase + ')' }
  }
  // The frozen intent comes from the SAME resolved root the ownership check
  // used: a run that lives in its checkout has no ledger at `sourceCwd`, so a
  // second, path-guessing read would silently drop the intent.
  const dshWorktree = probed.worktree
  // The plugin layout is the symmetric case: the run works in its own checkout
  // and the host moves nothing, so the checkout must be frozen here (`docs/23`
  // §4.4.3). Only a run that really records one gets it.
  const worktreeCwd = dshWorktree === undefined && probed.state?.worktree.enabled === true
    ? probed.path
    : undefined
  return {
    ok: true,
    guard: {
      tier: 'supervised',
      runId,
      ...(dshWorktree === undefined ? {} : { dshWorktree }),
      ...(worktreeCwd === undefined ? {} : { worktreeCwd }),
    },
  }
}
/** Confirmation fingerprint over the task, anchor, delivery mode, tier, run and checkout. */
function carrierTaskFingerprint(
  task: string,
  anchor: string,
  mode: CarrierAnchorMode = 'message',
  guardTier?: GuardTier,
  guardRunId?: string,
  dshWorktree?: { readonly name?: string; readonly from?: string },
  worktreeCwd?: string,
): string {
  // The tier and the prepared run are part of what the human confirmed: flipping
  // either between the preview and the confirmation must require a fresh look,
  // exactly like a changed anchor — otherwise a confirmed L2 token could mount a
  // different run than the one the preview described.
  const tierSuffix = guardTier === undefined ? '' : `\u0000guard-tier\u0000${guardTier}`
  const runSuffix = guardRunId === undefined ? '' : `\u0000guard-run\u0000${guardRunId}`
  // Nor may the confirmed checkout drift: changing the base branch between the
  // preview and the confirmation must require a fresh look. An absent intent
  // contributes zero bytes, so every legacy ledger's token stays identical.
  const wtSuffix = dshWorktree === undefined
    ? ''
    : `\u0000dsh-worktree\u0000${dshWorktree.name ?? ''}\u0000${dshWorktree.from ?? ''}`
  // A historical plugin checkout is frozen as the execution `cwd` too: it is the
  // tree the session really works in, so re-preparing the same run into one must
  // require a fresh confirmation. Absent contributes zero bytes, which keeps
  // every legacy token byte-identical.
  const cwdSuffix = worktreeCwd === undefined ? '' : `\u0000worktree-cwd\u0000${worktreeCwd}`
  const suffix = tierSuffix + runSuffix + wtSuffix + cwdSuffix
  if (mode === 'runtime') return stableFingerprint(`${task}\u0000runtime\u0000${anchor}${suffix}`)
  return stableFingerprint((anchor === '' ? task : `${task}\u0000${anchor}`) + suffix)
}

function fixedCarrierIds(operationId: string) {
  const suffix = stableFingerprint(operationId)
  return {
    carrierId: `session-redline-${suffix.slice(0, 24)}`,
    promptRequestId: `redline-prompt-${suffix.slice(0, 24)}`,
    returnRequestId: `redline-return-${suffix.slice(24, 48)}`,
  }
}

function confirmedConfigOf(ctx: Context, agent: CarrierSourceAgentFace): CarrierConfirmedConfig | null {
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

async function prepareCarrierPlan(
  ctx: Context,
  sessionId: string,
  humanTask: string,
  operationId = `redline-op-${randomUUID()}`,
  anchor = '',
  anchorMode: CarrierAnchorMode = 'message',
  guardTier?: GuardTier,
  guardRunId?: string,
  /**
   * The dsh-worktree intent resolved from the run's own ledger. Present only for
   * a `'dsh'` run (docs/23 §4.4.3): `carrierGuardOf` read it from the SAME root
   * it validated, so the frozen input cannot describe a different checkout than
   * the one the ownership check approved.
   */
  dshWorktree?: DshWorktreeIntent,
  /**
   * The checkout a historical plugin-worktree run records (docs/23 §4.4.3).
   *
   * Symmetric to {@link dshWorktree}: `carrierGuardOf` read it from the same
   * validated ledger, and freezing `cwd` (the checkout) + `projectCwd` (the
   * source project) makes `carrier.start` replay the historical
   * `projectCwd` + `workingDirectory.set` chain instead of opening the session in
   * the source repository.
   */
  worktreeCwd?: string,
): Promise<RedlineEnvelope<CarrierPlanValue & { readonly preview?: CarrierOperation }>> {
  const drafts = await readTable(ctx, sessionId)
  if (!drafts.ok) return drafts
  const query = ctx.get('sessionQuery') as SessionQueryFace | undefined
  if (typeof query?.readSurface !== 'function') return fail(REDLINE_ERROR.notLive)
  let rawSurface: unknown
  try { rawSurface = await query.readSurface(sessionId) } catch (error) {
    return fail(REDLINE_ERROR.internal, `source surface read failed: ${messageOf(error)}`)
  }
  if (rawSurface === null || typeof rawSurface !== 'object') return fail(REDLINE_ERROR.internal, 'source surface is invalid')
  const surfaceBag = rawSurface as { session?: unknown; capturedThroughSeq?: unknown; events?: unknown }
  const sourceHeader = surfaceBag.session
  const sourceHeaderId = sourceHeader !== null && typeof sourceHeader === 'object' && typeof (sourceHeader as { id?: unknown }).id === 'string'
    ? (sourceHeader as { id: string }).id : sessionId
  if ((surfaceBag.capturedThroughSeq !== null
    && (!Number.isSafeInteger(surfaceBag.capturedThroughSeq) || (surfaceBag.capturedThroughSeq as number) < 0))
    || !Array.isArray(surfaceBag.events)) {
    return fail(REDLINE_ERROR.internal, 'source surface has no stable capture version')
  }
  const capturedThroughSeq = surfaceBag.capturedThroughSeq as number | null
  const surfaceEvents: unknown[] = surfaceBag.events
  let pairingEvents: readonly unknown[] = []
  const needsToolPairing = surfaceEvents.some(event => (
    event !== null && typeof event === 'object' && (event as { type?: unknown }).type === 'tool/result'
  ))
  if (needsToolPairing && typeof query.readSession === 'function') {
    try {
      const snapshot = await query.readSession(sessionId)
      pairingEvents = snapshot.events.filter(event => (
        event !== null && typeof event === 'object' && (event as { type?: unknown }).type === 'tool/call'
      ))
    } catch (error) {
      return fail(REDLINE_ERROR.internal, `source log read failed: ${messageOf(error)}`)
    }
  }
  let capture
  try {
    capture = captureEventSourceSnapshot(sessionId, {
      sessionId: sourceHeaderId,
      capturedThroughSeq,
      events: [...pairingEvents, ...surfaceEvents] as SurfaceSnapshotEvent[],
    })
  } catch (error) {
    return fail(REDLINE_ERROR.internal, `source capture refused: ${messageOf(error)}`)
  }
  const candidates: ManifestCandidate[] = capture.candidates.map(candidate => ({
    sourceKey: candidate.sourceKey,
    cat: manifestCategory(candidate),
    sourceRole: candidate.sourceRole,
    order: candidate.order,
    text: candidate.text,
    ...(candidate.reasoning === undefined ? {} : { reasoning: candidate.reasoning }),
    ...(candidate.isError === undefined ? {} : { isError: candidate.isError }),
    ...(candidate.toolLink === undefined ? {} : { toolLink: candidate.toolLink }),
  }))
  const typeBySeq = new Map(capture.candidates.map(candidate => [candidate.sourceKey.seq, candidate.sourceKey.type]))
  const deletions = deletedSeqsOf(drafts.value).flatMap((seq) => {
    const type = typeBySeq.get(seq)
    return type === undefined ? [] : [eventSourceKeyOf({ kind: 'event', sourceSessionId: sessionId, seq, type })]
  })
  const draftRevision = draftRevisionOf(sessionId, drafts.value)
  // 体检决定：只读我们自己的文件。坏文件在这里**拒绝**（不是当空表继续裁剪）。
  const decisionFile = await readDiagnosticDecisions(ctx, sessionId)
  if (!decisionFile.ok) return decisionFile
  const appliedEnvelope = await appliedDecisionsOf(ctx, sessionId, decisionFile.value)
  if (!appliedEnvelope.ok) return appliedEnvelope
  const applied = appliedEnvelope.value
  const manifest = buildManifest({
    sourceSessionId: sessionId,
    surfaceAsOfSeq: capture.capturedThroughSeq,
    surfaceFingerprint: capture.surfaceFingerprint,
    candidates,
    edits: drafts.value,
    deletions,
    // 只有有效（非 stale）的 trim/keep 才进入唯一那套合并算法（`docs/19` §6.1/§6.4）。
    trimmed: applied.effect.trimmed,
    kept: applied.effect.kept,
  })
  let prompt: string
  try { prompt = serializeManifestDelivery(humanTask, manifest.delivery, anchorMode === 'runtime' ? '' : anchor) } catch {
    return redlineOk({
      operationId, draftRevision, surfaceFingerprint: capture.surfaceFingerprint,
      manifestFingerprint: manifest.manifestFingerprint,
      items: [], carriedSeqs: [], excludedSeqs: deletedSeqsOf(drafts.value), prompt: null, metrics: null,
      counts: manifest.counts, diagnosticRevision: applied.revision, diagnosticStale: applied.stale,
      decisionSnapshot: [],
      refusal: { code: REDLINE_ERROR.emptyTask, message: REDLINE_ERROR_MESSAGE[REDLINE_ERROR.emptyTask] },
    })
  }
  const agents = ctx.get('agents') as { get?: (id: string) => CarrierSourceAgentFace | undefined } | undefined
  const sourceAgent = agents?.get?.(sessionId)
  if (sourceAgent === undefined) return fail(REDLINE_ERROR.notLive)
  const config = confirmedConfigOf(ctx, sourceAgent)
  const cwd = sourceAgent.session?.header?.cwd
  if (config === null || cwd === undefined) return fail(REDLINE_ERROR.internal, 'source session configuration is incomplete')
  const registry = ctx.get('workspaceRegistry') as CarrierWorkspaceRegistryFace | undefined
  if (typeof registry?.resolveByPath !== 'function') return fail(REDLINE_ERROR.internal, 'workspace registry is unavailable')
  const workspace = await registry.resolveByPath(cwd)
  if (workspace === undefined) return missingSourceWorkspaceError(cwd)
  const ids = fixedCarrierIds(operationId)
  // 逐条去向：`manifest.decision` 已经是**唯一那套合并算法**的结果（删除 > 明确保留 > 人工编辑 >
  // 已接受裁剪 > 默认保留），这里只做"身份 + 动作 + 理由"的投影，不重算任何优先级。
  const decisionSnapshot: CarrierDecisionSnapshotEntry[] = manifest.decision.map(entry => ({
    key: entry.key,
    action: entry.action,
    ...(entry.reason === undefined ? {} : { reason: entry.reason }),
  }))
  const executionInput: CarrierExecutionInput = {
    deliveryContent: prompt,
    contentFingerprint: stableFingerprint(prompt),
    workspaceId: workspace.id,
    cwd,
    confirmedConfig: config,
    returnConfig: config,
    returnConfigFingerprint: stableFingerprint(JSON.stringify(config)),
    ...(anchorMode === 'runtime' ? { runtimeAnchor: anchor, runtimeAnchorFingerprint: stableFingerprint(anchor) } : {}),
    // Frozen with the rest of the execution input: a recovery replays the ledger
    // alone, and dropping the tier would restore an L1/L2 session without its rules.
    ...(guardTier === undefined ? {} : { guardTier }),
    // Same freeze as the tier: a recovery replays the ledger alone, so dropping
    // the run id would restore an L2 session with no supervisor attached.
    ...(guardRunId === undefined ? {} : { guardRunId }),
    // A dsh worktree run freezes BOTH: `projectCwd` keeps the session header (and
    // its sidebar group) on the source project, `dshWorktree` names the checkout
    // the host must create/reuse. Both keys are absent for every other run, so a
    // historical ledger's execution input stays byte-for-byte the same.
    ...(dshWorktree === undefined ? {} : { projectCwd: cwd, dshWorktree }),
    // A historical plugin worktree is the same two facts without a host checkout:
    // the run really works in `.guard/worktrees/<runId>`, so the frozen `cwd` is
    // that directory and the header stays on the source project. Absent for every
    // other shape, so a historical ledger's input stays byte-for-byte the same.
    ...(worktreeCwd === undefined ? {} : { cwd: worktreeCwd, projectCwd: cwd }),
    // 冻结"这份正文是按哪个体检决定版本预览的"；确认后改决定不能让旧确认生效（§6.4）。
    diagnosticRevision: applied.revision,
    // 冻结"逐条为什么进/没进"，事后只凭台账就能复原现场（条目级审计）。
    decisionSnapshot,
    decisionSnapshotFingerprint: carrierDecisionSnapshotFingerprint(decisionSnapshot),
    attachments: [],
  }
  const task = humanTask.trim()
  const titleTask = task.replace(/\s+/g, ' ').slice(0, 48)
  const preview = createCarrierPreview({
    opId: operationId,
    carrierId: ids.carrierId,
    mainSessionId: sessionId,
    plannedTitle: `↳ ${sessionId.slice(-8)} · ${titleTask}`,
    surfaceAsOfSeq: capture.capturedThroughSeq,
    surfaceFingerprint: capture.surfaceFingerprint,
    manifestFingerprint: manifest.manifestFingerprint,
    promptRequestId: ids.promptRequestId,
    returnRequestId: ids.returnRequestId,
    previewExecutionInput: executionInput,
    previewDraftRevision: draftRevision,
    previewDiagnosticRevision: applied.revision,
  })
  const deleted = deletedSeqsOf(drafts.value)
  // `manifest.counts.kept` 是"默认保留"，**不是**"用户明确保留"（`docs/19` §6.4 要的是后者）。
  // 明确保留 = 有 keep 决定、且这条的最终动作确实仍是 keep（被删除覆盖掉的不算）。
  const actionByKey = new Map(manifest.decision.map(entry => [entry.key, entry.action]))
  const explicitKept = applied.effect.kept.filter(key => actionByKey.get(key) === 'keep').length
  const counts = {
    total: manifest.counts.total,
    carried: manifest.counts.carried,
    edited: manifest.counts.edited,
    deleted: manifest.counts.deleted,
    // `counts.trimmed` 只含**有效**裁剪：被人工编辑/明确保留/删除覆盖的裁剪不在其中。
    trimmed: manifest.counts.trimmed,
    kept: explicitKept,
  }
  const items = [
    { label: '来源', text: `当前会话 ${sessionId}，捕获到 seq ${String(capture.capturedThroughSeq)}；确认前来源或草稿变化会要求重看。` },
    {
      label: '会带上的内容',
      text: `带 ${String(counts.carried)} 条；删除 ${String(counts.deleted)} 条；有效裁剪 ${String(counts.trimmed)} 条；明确保留 ${String(counts.kept)} 条；图片 ${String(capture.omittedImages)} 个未迁移。删除项、有效裁剪项和图片不会写进零历史新会话。`
        + (applied.stale ? ' 体检决定已过期，本次不生效。' : ''),
    },
    { label: '第一句话（你来写）', text: task },
    ...(anchor === ''
      ? []
      : anchorMode === 'runtime'
        ? [{ label: '运行时规则（每次请求前提供）', text: anchor }]
        : [{ label: '锚点（首尾各一次）', text: anchor }]),
    { label: '新会话配置与回程', text: `工作区 ${workspace.id}；预设 ${config.agentPreset}；模型 ${config.provider}/${config.model}；任务结束后原样回到当前会话。` },
    { label: '取消', text: '取消就是什么都不发生：不建会话、不写任何会话日志。' },
  ]
  return redlineOk({
    operationId,
    draftRevision: preview.previewDraftRevision ?? '',
    surfaceFingerprint: capture.surfaceFingerprint,
    manifestFingerprint: manifest.manifestFingerprint,
    items,
    carriedSeqs: manifest.delivery.flatMap(entry => entry.sourceKey.kind === 'event' ? [entry.sourceKey.seq] : []),
    excludedSeqs: deleted,
    prompt,
    config: {
      agentPreset: config.agentPreset,
      provider: config.provider,
      model: config.model,
      ...(config.reasoningEffort.startsWith('not-') ? {} : { reasoningEffort: config.reasoningEffort }),
    },
    metrics: firstTaskMetricsOf(prompt, manifest.counts.carried),
    counts,
    diagnosticRevision: applied.revision,
    diagnosticStale: applied.stale,
    decisionSnapshot,
    refusal: null,
    preview,
  })
}

/**
 * Legacy read-only plan kept for clients that have not refreshed yet.
 */
const planChild: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const drafts = await readTable(ctx, sessionId)
  if (!drafts.ok) return drafts
  // `DraftTable` 是按 seq 键控的 Record（不是数组）⟹ 取值再按 seq 排序，顺序才稳定。
  // 带删除标记的记录**不投递**（`docs/03` R4.8：已编辑 + 已删除 ⟹ 正文仍保存、但不参与投递）；
  // 判据用 `isDeleted`（认 `deleted` 与旧镜像 `excluded`），不直接读裸字段。
  const carried = Object.values(drafts.value)
    .filter(entry => !isDeleted(drafts.value, entry.seq))
    .sort((a, b) => a.seq - b.seq)
  const edits = carried.map(entry => ({ seq: entry.seq, text: entry.text }))
  const excluded = deletedSeqsOf(drafts.value)
  const humanTask = typeof call.humanTask === 'string' ? call.humanTask : ''
  const first = buildFirstTask({ humanTask, edits, excluded })
  const position = '从最后聊完的那一轮开始'
  return redlineOk({
    items: forkConfirmItems({ position, humanTask, edits, excluded }),
    carriedSeqs: edits.map(e => e.seq),
    excludedSeqs: excluded,
    /** The exact local-draft set this confirmation reviewed; `child.start` rechecks it. */
    draftRevision: draftRevisionOf(sessionId, drafts.value),
    prompt: first.ok ? first.prompt : null,
    // M2-20：人点确认之前就该看得到这句话有多大（UTF-8 字节）与带了几条改动。
    metrics: first.ok ? firstTaskMetricsOf(first.prompt, edits.length) : null,
    refusal: first.ok ? null : { code: REDLINE_ERROR.emptyTask, message: first.message },
  })
}

/** Legacy fork write entry: stale clients must refresh and use `carrier.start`. */
const startChild: RedlineOpHandler = () => Promise.resolve(
  fail(REDLINE_ERROR.unknownOp, 'legacy child.start is retired; refresh and use carrier.start'),
)

function carrierControl(ctx: Context) {
  return redlineSessionControlFor(ctx)
}

/**
 * Read-only ordinary-carrier preview. No session or ledger write occurs here.
 *
 * ⚠️ 整个预览（捕获 → 读决定 → 组 manifest → 算指纹）都在**同一把会话锁**里完成
 * （`docs/19` §6.4）：这样"重验到冻结之间"没有 await 窗口能让本地决定偷换。
 * `startCarrier` 在自己的锁内再走一遍同一条路径，并用确认 token 里的决定版本比对。
 */
const planCarrier: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const turn = await turnStateOfSession(ctx, sessionId)
  if (!turn.known) return fail(REDLINE_ERROR.notLive)
  if (turn.open) return fail(REDLINE_ERROR.turnOpen)
  const humanTask = typeof call.humanTask === 'string' ? call.humanTask : ''
  const anchorRead = carrierAnchorOf(call)
  if (!anchorRead.ok) return fail(REDLINE_ERROR.anchorInvalid, anchorRead.message)
  const anchorMode = carrierAnchorModeOf(call)
  if (anchorMode === null) return fail(REDLINE_ERROR.anchorInvalid, '迁移锚点的投递方式不合法')
  const anchor = anchorRead.value
  if (anchorMode === 'runtime' && anchor === '') return fail(REDLINE_ERROR.anchorInvalid, '运行时锚点不能为空')
  const operationId = `redline-op-${randomUUID()}`
  const guard = await carrierGuardOf(ctx, call, sessionId, operationId)
  if (!guard.ok) return fail(REDLINE_ERROR.badRequest, guard.message)
  // §6.4：捕获 → 读决定 → 组 manifest → 算指纹必须同锁，重验到冻结之间不能有 await 窗口。
  return await withSessionLock(sessionId, async () => {
    const prepared = await prepareCarrierPlan(
      ctx, sessionId, humanTask, operationId, anchor, anchorMode, guard.guard.tier, guard.guard.runId,
      guard.guard.dshWorktree, guard.guard.worktreeCwd,
    )
    if (!prepared.ok) return prepared
    const { preview: _preview, ...wire } = prepared.value
    return redlineOk({
      ...wire,
      draftRevision: encodeCarrierConfirmation({
        operationId: wire.operationId,
        draftRevision: wire.draftRevision,
        surfaceFingerprint: wire.surfaceFingerprint,
        manifestFingerprint: wire.manifestFingerprint,
        // Same helper, same value in `startCarrier`: a different checkout
        // between preview and confirmation must not reuse this token.
        taskFingerprint: carrierTaskFingerprint(
          typeof call.humanTask === 'string' ? call.humanTask.trim() : '', anchor, anchorMode,
          guard.guard.tier, guard.guard.runId, guard.guard.dshWorktree, guard.guard.worktreeCwd,
        ),
        diagnosticRevision: wire.diagnosticRevision,
      }),
    })
  })
}

async function advanceCarrierStore(
  store: ReturnType<typeof createRedlineCarrierStore>,
  opId: string,
  target: 'creating' | 'created' | 'prompted' | 'running',
): Promise<CarrierOperation> {
  return await store.mutate(opId, current => current.taskState === target ? current : transitionCarrierTask(current, target))
}

/** Confirm and execute the exact preview as one ordinary root session. */
const startCarrier: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  const confirmation = decodeCarrierConfirmation(call.confirmationToken)
  const humanTask = typeof call.humanTask === 'string' ? call.humanTask : ''
  const anchorRead = carrierAnchorOf(call)
  if (sessionId === null || confirmation === null) return fail(REDLINE_ERROR.badRequest)
  if (!anchorRead.ok) return fail(REDLINE_ERROR.anchorInvalid, anchorRead.message)
  const anchorMode = carrierAnchorModeOf(call)
  if (anchorMode === null) return fail(REDLINE_ERROR.anchorInvalid, '迁移锚点的投递方式不合法')
  const anchor = anchorRead.value
  if (anchorMode === 'runtime' && anchor === '') return fail(REDLINE_ERROR.anchorInvalid, '运行时锚点不能为空')
  const {
    operationId,
    draftRevision: expectedDraft,
    surfaceFingerprint: expectedSurface,
    manifestFingerprint: expectedManifest,
    taskFingerprint: expectedTask,
    diagnosticRevision: expectedDiagnostic,
  } = confirmation
  if (humanTask.trim() === '') return fail(REDLINE_ERROR.emptyTask)
  const guard = await carrierGuardOf(ctx, call, sessionId, operationId)
  if (!guard.ok) return fail(REDLINE_ERROR.badRequest, guard.message)
  // The SAME helper and the same arguments as the preview: a changed base branch
  // or checkout name makes the confirmed token stale (`docs/23` §4.4.3).
  if (carrierTaskFingerprint(
    humanTask.trim(), anchor, anchorMode, guard.guard.tier, guard.guard.runId, guard.guard.dshWorktree,
    guard.guard.worktreeCwd,
  ) !== expectedTask) {
    return fail(REDLINE_ERROR.draftsChanged)
  }
  const turn = await turnStateOfSession(ctx, sessionId)
  if (!turn.known) return fail(REDLINE_ERROR.notLive)
  if (turn.open) return fail(REDLINE_ERROR.turnOpen)
  return await withSessionLock(sessionId, async () => {
    const store = createRedlineCarrierStore(ctx)
    const existing = await store.read(operationId)
    let operation: CarrierOperation
    let carriedSeqs: readonly number[] = []
    if (existing.ok && existing.operation.taskState !== 'previewed') {
      // Confirmation has crossed the atomic authorization boundary. Recovery/retry must replay those frozen bytes,
      // never re-read current drafts or demand that the source still matches.
      operation = existing.operation
      if (operation.mainSessionId !== sessionId || operation.manifestFingerprint !== expectedManifest) {
        return fail(REDLINE_ERROR.internal, 'carrier operation identity mismatch')
      }
    } else {
      const prepared = await prepareCarrierPlan(
        ctx, sessionId, humanTask, operationId, anchor, anchorMode, guard.guard.tier, guard.guard.runId,
        guard.guard.dshWorktree, guard.guard.worktreeCwd,
      )
      if (!prepared.ok) return prepared
      const freshPreview = prepared.value.preview
      if (freshPreview === undefined || freshPreview.previewExecutionInput === undefined) {
        return fail(REDLINE_ERROR.internal, 'carrier preview is incomplete')
      }
      if (prepared.value.draftRevision !== expectedDraft || prepared.value.surfaceFingerprint !== expectedSurface
        || prepared.value.manifestFingerprint !== expectedManifest) return fail(REDLINE_ERROR.draftsChanged)
      // `docs/19` §6.4：确认前诊断决定变化必须拒绝旧确认。
      //   · 现在**存在**有效决定 ⟹ 旧 token（没有这个字段）必须重新预览；
      //   · 决定被清空/变 stale ⟹ 旧 token 带着非空版本，也必须重新预览（保守，不偷偷放宽）。
      const currentDiagnostic = prepared.value.diagnosticRevision
      if (currentDiagnostic !== '') {
        if (expectedDiagnostic === undefined || expectedDiagnostic !== currentDiagnostic) {
          return fail(REDLINE_ERROR.draftsChanged)
        }
      } else if (expectedDiagnostic !== undefined && expectedDiagnostic !== '') {
        return fail(REDLINE_ERROR.draftsChanged)
      }
      carriedSeqs = prepared.value.carriedSeqs
      const preview = existing.ok ? existing.operation : freshPreview
      if (!existing.ok) {
        if (existing.code !== 'missing') return fail(REDLINE_ERROR.internal, existing.message)
        await store.write(preview)
      }
      if (preview.previewExecutionInput === undefined) return fail(REDLINE_ERROR.internal, 'carrier preview input is missing')
      const requestedText = typeof call.finalText === 'string' ? call.finalText : preview.previewExecutionInput.deliveryContent
      if (requestedText.trim() === '') return fail(REDLINE_ERROR.emptyTask)
      const requestedConfig = call.config !== null && typeof call.config === 'object'
        ? call.config as Record<string, unknown>
        : null
      let confirmedConfig = preview.previewExecutionInput.confirmedConfig
      if (requestedConfig !== null) {
        const provider = typeof requestedConfig.provider === 'string' ? requestedConfig.provider.trim() : ''
        const model = typeof requestedConfig.model === 'string' ? requestedConfig.model.trim() : ''
        const reasoningEffort = typeof requestedConfig.reasoningEffort === 'string' ? requestedConfig.reasoningEffort.trim() : undefined
        if (provider === '' || model === '') return fail(REDLINE_ERROR.badRequest)
        const llm = ctx.get('llm') as CarrierLlmDirectoryFace | undefined
        if (llm === undefined) return fail(REDLINE_ERROR.internal, 'model directory is unavailable')
        let info: Awaited<ReturnType<CarrierLlmDirectoryFace['resolveModelInfo']>>
        try { info = await llm.resolveModelInfo(provider, model) } catch { return fail(REDLINE_ERROR.badRequest, 'selected model is unavailable') }
        if (reasoningEffort !== undefined && !info.reasoning?.efforts.some(level => level.id === reasoningEffort)) {
          return fail(REDLINE_ERROR.badRequest, 'selected reasoning effort is unavailable')
        }
        confirmedConfig = {
          ...confirmedConfig,
          provider,
          model,
          // “模型默认值” is resolved once and frozen, so post-create config verification compares exact values.
          reasoningEffort: reasoningEffort ?? info.reasoning?.defaultEffort ?? 'not-specified',
          inheritedFrom: 'confirmation-selection',
        }
      }
      const executionInput: CarrierExecutionInput = {
        ...preview.previewExecutionInput,
        deliveryContent: requestedText,
        contentFingerprint: stableFingerprint(requestedText),
        confirmedConfig,
      }
      operation = authorizeCarrier(preview, {
        userConfirmedAt: new Date().toISOString(),
        manifestFingerprint: preview.manifestFingerprint,
        configFingerprint: stableFingerprint(JSON.stringify(confirmedConfig)),
        sourceSessionId: sessionId,
        returnSessionId: sessionId,
      }, executionInput)
      await store.write(operation)
    }

    const input = operation.executionInput
    if (input === undefined) return fail(REDLINE_ERROR.internal, 'carrier execution input is missing')
    if (operation.taskState === 'authorized') operation = await advanceCarrierStore(store, operationId, 'creating')
    const request: CarrierSessionRequest = {
      carrierId: operation.carrierId,
      workspaceId: input.workspaceId,
      cwd: input.cwd ?? '',
      title: operation.plannedTitle,
      agentPreset: input.confirmedConfig.agentPreset,
      agentOptions: {
        provider: input.confirmedConfig.provider,
        model: input.confirmedConfig.model,
        ...(input.confirmedConfig.reasoningEffort.startsWith('not-') ? {} : { reasoningEffort: input.confirmedConfig.reasoningEffort }),
      },
      promptRequestId: operation.promptRequestId,
      promptText: input.deliveryContent,
      ...(input.runtimeAnchor === undefined ? {} : { runtimeAnchor: input.runtimeAnchor }),
      ...(input.guardTier === undefined ? {} : { guardTier: input.guardTier }),
      ...(input.guardRunId === undefined ? {} : { guardRunId: input.guardRunId }),
      // A frozen dsh checkout is replayed verbatim: `control.start` step 4 is
      // idempotent, so a retry reuses the ledger's checkout and never creates a
      // second one (`docs/23` §4.4.3).
      ...(input.projectCwd === undefined ? {} : { projectCwd: input.projectCwd }),
      ...(input.dshWorktree === undefined ? {} : { dshWorktree: input.dshWorktree }),
    }
    if (request.cwd === '') return fail(REDLINE_ERROR.internal, 'carrier cwd is missing')
    const control = carrierControl(ctx)
    const result = await control.start(request)
    if (!result.ok) return fail(REDLINE_ERROR.internal, `carrier start held: ${result.cause}`)
    if (operation.titleStatus === 'pending') {
      operation = await store.mutate(operationId, current => setTitleStatus(current, result.titleStatus))
    }
    if (operation.taskState === 'creating') operation = await advanceCarrierStore(store, operationId, 'created')
    if (operation.taskState === 'created') operation = await advanceCarrierStore(store, operationId, 'prompted')
    if (operation.taskState === 'prompted') operation = await advanceCarrierStore(store, operationId, 'running')
    const owned = control.handles.get(operation.carrierId)?.agent
      ?? (ctx.get('agents') as { get?: (id: string) => { whenIdle?(): Promise<void> } | undefined } | undefined)?.get?.(operation.carrierId)
    if (owned !== undefined) {
      void runCarrierToReturn(ctx, operationId, owned, store, control)
        .catch((error: unknown) => { ctx.logger.warn('dsh-context-redline: carrier return failed (' + messageOf(error) + ')') })
    }
    return redlineOk({
      operationId,
      carrierId: operation.carrierId,
      label: operation.plannedTitle,
      prompt: input.deliveryContent,
      carriedSeqs,
      started: { sessionId: operation.carrierId, mode: result.mode, messageId: result.messageId },
      via: 'ordinary-session',
    })
  })
}

/**
 * M5-13 的分母：这台机器允许几个团队成员（`src/shared/redline-capacity.ts`）。
 *
 * **只读、且不做任何写入**：从活服务上防御性读 `config.maxMembers`（TS-private 的普通属性），
 * 读不到就如实答 `{known:false,max:null}` —— 界面那时只写 `活跃 N`，**绝不编一个分母**
 * （库默认是 16、本机 profile 配的是 8，写死哪个都会在另一种部署上变成假话，`docs/01` F31）。
 */
const readCapacity: RedlineOpHandler = ({ ctx }) =>
  Promise.resolve(redlineOk(capacityFromService(ctx.get('agentTeams'))))

interface CarrierLlmDirectoryFace {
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

/** Read the live model catalog without changing any session or global default. */
const readCarrierModels: RedlineOpHandler = async ({ ctx }) => {
  const llm = ctx.get('llm') as CarrierLlmDirectoryFace | undefined
  if (llm === undefined) return fail(REDLINE_ERROR.internal, 'model directory is unavailable')
  const groups = await Promise.all(llm.listProviders().map(async (provider) => {
    let listed: readonly { readonly id: string; readonly name: string }[]
    try { listed = await llm.listModels(provider.id) } catch { return [] }
    return await Promise.all(listed.map(async (model) => {
      let reasoning: Awaited<ReturnType<CarrierLlmDirectoryFace['resolveModelInfo']>>['reasoning']
      try { reasoning = (await llm.resolveModelInfo(provider.id, model.id)).reasoning } catch { reasoning = undefined }
      return {
        provider: provider.id,
        providerName: provider.name,
        model: model.id,
        modelName: model.name,
        efforts: reasoning?.efforts ?? [],
        ...(reasoning?.defaultEffort === undefined ? {} : { defaultEffort: reasoning.defaultEffort }),
      }
    }))
  }))
  return redlineOk({ models: groups.flat() })
}

/** Ordinary carrier sessions opened from one source session, from our strict operation ledger. */
const readCarriers: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const store = createRedlineCarrierStore(ctx)
  const rows: { id: string; label: string; mode: 'continuable'; createdAt: number; via: 'ordinary-session' }[] = []
  for (const opId of await store.listOperationIds()) {
    const read = await store.read(opId)
    if (!read.ok || read.operation.mainSessionId !== sessionId
      || read.operation.taskState === 'previewed' || read.operation.taskState === 'authorized'
      || read.operation.taskState === 'creating') continue
    rows.push({
      id: read.operation.carrierId,
      label: read.operation.titleStatus === 'failed'
        ? `${read.operation.plannedTitle}（命名失败；左侧可能显示默认标题）`
        : read.operation.plannedTitle,
      mode: 'continuable',
      createdAt: Date.parse(read.operation.authorization?.userConfirmedAt ?? '') || 0,
      via: 'ordinary-session',
    })
  }
  rows.sort((left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id))
  return redlineOk({ rows })
}

/**
 * 我们自己那本"来源台账"（M5-12）。**只读**，只碰我们自己的数据目录。
 *
 * 三种诚实态（`src/shared/redline-origins.ts` 的注释里有完整理由）：
 * `{records: [...]}` = 台账可读 · `{records: []}` = 确实没在这条会话里开过 ·
 * `{records: null, error: <码>}` = **台账读不出来**（界面必须说"来源未知"，不许说"没记录"）。
 */
const readOrigins: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const dir = dataDirOf(ctx)
  if (dir === null) return fail(REDLINE_ERROR.internal, 'the harness home is not available')
  let raw: string | null = null
  try {
    raw = await readFile(join(dir, originsFileName(sessionId)), 'utf8')
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') {
      return fail(REDLINE_ERROR.internal, error instanceof Error ? error.message : String(error))
    }
  }
  const parsed = parseOrigins(raw, sessionId)
  if (!parsed.ok) return redlineOk({ records: null, error: parsed.code })
  return redlineOk({ records: parsed.records })
}


/** Validate an optional dedicated evaluator model route `{ provider, model, reasoningEffort? }`. */
function evaluatorOf(
  raw: unknown,
): { readonly provider: string; readonly model: string; readonly reasoningEffort?: string } | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const bag = raw as { readonly provider?: unknown; readonly model?: unknown; readonly reasoningEffort?: unknown }
  const provider = typeof bag.provider === 'string' ? bag.provider.trim() : ''
  const model = typeof bag.model === 'string' ? bag.model.trim() : ''
  if (provider === '' || model === '' || provider.length > 120 || model.length > 200) return null
  if (bag.reasoningEffort !== undefined && typeof bag.reasoningEffort !== 'string') return null
  const reasoningEffort = typeof bag.reasoningEffort === 'string' ? bag.reasoningEffort.trim() : ''
  if (reasoningEffort.length > 64) return null
  return {
    provider,
    model,
    ...(reasoningEffort === '' ? {} : { reasoningEffort }),
  }
}

/** Read the supervisor-prepare fields; `null` means unusable. */
function prepareInputOf(call: RedlineCall, draft: AnchorDraft) {
  const tasks = typeof call.tasks === 'string' ? call.tasks : ''
  if (tasks.trim() === '') return null
  const parallel = typeof call.parallel === 'number' && Number.isFinite(call.parallel) ? call.parallel : undefined
  const milestoneEvery = typeof call.milestoneEvery === 'number' && Number.isFinite(call.milestoneEvery)
    ? call.milestoneEvery
    : undefined
  const runId = typeof call.runId === 'string' && call.runId.trim() !== '' ? call.runId.trim() : undefined
  const scopes = scopesOf(call.scopes)
  if (call.scopes !== undefined && scopes === undefined) return null
  const probes = probesOf(call.probes)
  if (call.probes !== undefined && probes === undefined) return null
  const evaluator = evaluatorOf(call.evaluator)
  if (evaluator === null) return null
  const evaluatorFallback = evaluatorOf(call.evaluatorFallback)
  if (evaluatorFallback === null) return null
  const executor = evaluatorOf(call.executor)
  if (executor === null) return null
  const executorFallback = evaluatorOf(call.executorFallback)
  if (executorFallback === null) return null
  const visual = visualOf(call.visual)
  if (visual === null) return null
  // Which provider owns the checkout (`docs/23` §4.2 item 4). Only the two real
  // values are forwarded: anything else is a version skew or a hand-written
  // call, and silently picking one would give the run a layout nobody chose.
  if (call.worktreeMode !== undefined && call.worktreeMode !== 'dsh' && call.worktreeMode !== 'plugin') return null
  if (call.worktreeFrom !== undefined && typeof call.worktreeFrom !== 'string') return null
  const worktreeMode: 'dsh' | 'plugin' | undefined = call.worktreeMode === undefined ? undefined : call.worktreeMode
  const worktreeFrom = typeof call.worktreeFrom === 'string' ? call.worktreeFrom : undefined
  return {
    goal: draft.goal,
    acceptance: draft.acceptance,
    discipline: draft.discipline,
    tasks,
    ...(parallel === undefined ? {} : { parallel }),
    ...(call.enforcement === 'enforce' ? { enforcement: 'enforce' as const } : {}),
    ...(milestoneEvery === undefined ? {} : { milestoneEvery }),
    ...(runId === undefined ? {} : { runId }),
    ...(scopes === undefined ? {} : { scopes }),
    ...(probes === undefined ? {} : { probes }),
    ...(evaluator === undefined ? {} : { evaluator }),
    ...(evaluatorFallback === undefined ? {} : { evaluatorFallback }),
    ...(executor === undefined ? {} : { executor }),
    ...(executorFallback === undefined ? {} : { executorFallback }),
    ...(visual === undefined ? {} : { visual }),
    ...(call.worktree === true ? { worktree: true } : {}),
    ...(worktreeMode === undefined ? {} : { worktreeMode }),
    ...(worktreeFrom === undefined ? {} : { worktreeFrom }),
  }
}

/** One validated route the user chose in the dialog. */
type RouteChoice = { readonly provider: string; readonly model: string; readonly reasoningEffort?: string }

/** Visual-evidence config from the dialog; `null` means unusable. */
function visualOf(raw: unknown): { enabled: true; route?: RouteChoice; fallback?: RouteChoice } | undefined | null {
  if (raw === undefined) return undefined
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const bag = raw as { readonly enabled?: unknown; readonly route?: unknown; readonly fallback?: unknown }
  if (bag.enabled !== true) return undefined
  const route = evaluatorOf(bag.route)
  if (route === null) return null
  const fallback = evaluatorOf(bag.fallback)
  if (fallback === null) return null
  return {
    enabled: true,
    ...(route === undefined ? {} : { route }),
    ...(fallback === undefined ? {} : { fallback }),
  }
}

const PROBE_KINDS = new Set(['file_exists', 'file_contains', 'grep', 'number_gte', 'command', 'scan'])
/** Probe ids become an evidence file name, so they must be a safe segment. */
const PROBE_ID = /^[A-Za-z0-9_-]{1,40}$/

/** Validate the per-task scope map: `{ TASK: string[] }` with safe path entries. */
function scopesOf(raw: unknown): Record<string, readonly string[]> | undefined {
  if (raw === undefined) return undefined
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const scopes: Record<string, readonly string[]> = {}
  for (const [taskId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(taskId)) return undefined
    if (!Array.isArray(value)) return undefined
    const paths: string[] = []
    for (const entry of value) {
      // The same rules the ledger applies later: relative, no `..`, and never a
      // blanket grant that would silently equal "no scope".
      if (!isSafeScopePath(entry) || isBroadScopePath(entry) || entry.trim().length > 300) return undefined
      // Persist the normalized form: the matcher compares against git-reported
      // paths, and `././src/a.ts` / `src\\a.ts` never matched one.
      paths.push(normalizeScopePath(entry))
    }
    scopes[taskId] = paths
  }
  return scopes
}

/** Required fields per probe kind; a probe that cannot run is refused up front. */
function specOf(kind: string, spec: Record<string, unknown>): boolean {
  const str = (value: unknown): boolean => typeof value === 'string' && value.trim() !== ''
  const strList = (value: unknown): boolean => Array.isArray(value)
    && value.length > 0 && value.every(entry => typeof entry === 'string' && entry.trim() !== '')
  switch (kind) {
    case 'file_exists': return str(spec.path)
    case 'file_contains':
      // `flags` feeds a RegExp; a number there would silently change the match.
      return str(spec.path) && str(spec.pattern)
        && (spec.flags === undefined || typeof spec.flags === 'string')
    case 'grep': {
      const expect = spec.expect
      const minMatches = (expect as { minMatches?: unknown } | null)?.minMatches
      const expectOk = expect === 'match' || expect === 'no_match'
        || (expect !== null && typeof expect === 'object'
          && typeof minMatches === 'number' && Number.isFinite(minMatches))
      return str(spec.pattern) && strList(spec.paths) && expectOk
    }
    case 'number_gte': {
      const source = spec.source
      if (source === null || typeof source !== 'object') return false
      const bag = source as Record<string, unknown>
      const str2 = (value: unknown): boolean => typeof value === 'string' && value.trim() !== ''
      const argsOk = Array.isArray(bag.args)
        && (bag.args as unknown[]).every(entry => typeof entry === 'string')
      const sourceOk = bag.type === 'file'
        ? str2(bag.path) && (bag.pattern === undefined || typeof bag.pattern === 'string')
        : bag.type === 'command' && str2(bag.cmd) && argsOk
      return sourceOk && typeof spec.threshold === 'number' && Number.isFinite(spec.threshold)
    }
    case 'command':
      return str(spec.cmd) && Array.isArray(spec.args)
        && (spec.args as unknown[]).every(entry => typeof entry === 'string')
        && (spec.cwd === undefined || (typeof spec.cwd === 'string' && !spec.cwd.startsWith('/')))
        && (spec.expectExit === undefined || Number.isInteger(spec.expectExit))
    case 'scan': {
      const paths = spec.paths
      // `paths` is optional, but a bare string would be iterated character by
      // character by the scanner instead of being rejected here.
      if (paths !== undefined && (!Array.isArray(paths) || !paths.every(entry => typeof entry === 'string'))) return false
      return spec.scanKind === 'doclinks' || spec.scanKind === 'todo-tbd' || spec.scanKind === 'inline-code-path'
    }
    default: return false
  }
}

/**
 * Validate the probe list at the channel boundary.
 *
 * The dialog builds these objects, so a malformed entry means a version skew or
 * a hand-written call. Rejecting the whole list beats writing half a probe file
 * that a later audit would silently trust.
 */
function probesOf(raw: unknown): ProbeDef[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) return undefined
  const probes: ProbeDef[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') return undefined
    const bag = item as Record<string, unknown>
    if (typeof bag.id !== 'string' || !PROBE_ID.test(bag.id.trim())) return undefined
    if (typeof bag.taskId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(bag.taskId.trim())) return undefined
    if (bag.weight !== 'light' && bag.weight !== 'heavy') return undefined
    if (bag.spec === null || typeof bag.spec !== 'object') return undefined
    const spec = bag.spec as Record<string, unknown>
    const kind = spec.kind
    if (typeof kind !== 'string' || !PROBE_KINDS.has(kind)) return undefined
    if (!specOf(kind, spec)) return undefined
    // A zero or negative timeout means "no timeout" to `execFile`; refuse it.
    const timeoutMs = typeof bag.timeoutMs === 'number' && Number.isFinite(bag.timeoutMs) && bag.timeoutMs >= 100
      ? Math.min(bag.timeoutMs, 600_000)
      : undefined
    probes.push({
      id: bag.id.trim(),
      taskId: bag.taskId.trim(),
      weight: bag.weight,
      spec: bag.spec as ProbeDef['spec'],
      enabled: bag.enabled !== false,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    })
  }
  return probes
}

/** Validate every model route the prepare payload names; `null` means OK. */
async function validatePrepareRoutes(ctx: Context, input: {
  readonly evaluator?: RouteChoice
  readonly evaluatorFallback?: RouteChoice
  readonly executor?: RouteChoice
  readonly executorFallback?: RouteChoice
  readonly visual?: { readonly route?: RouteChoice; readonly fallback?: RouteChoice }
}, sessionRoute?: RouteChoice): Promise<string | null> {
  const llm = ctx.get('llm') as CarrierLlmDirectoryFace | undefined
  if (typeof llm?.resolveModelInfo !== 'function') return null
  // The witness follows the evaluator unless it names its own route, and the
  // evaluator itself follows the executor when unset — which, when the dialog
  // named neither, is the SOURCE SESSION's model. The effective route is what
  // must declare image input; skipping the session arm let a text-only session
  // model be chosen as an imageless witness.
  const visualPrimary = input.visual?.route ?? input.evaluator ?? input.executor ?? sessionRoute
  const visualFallback = input.visual?.fallback
  const routes: {
    readonly label: string
    readonly route?: RouteChoice
    readonly image?: boolean
  }[] = [
    { label: 'evaluator', route: input.evaluator },
    { label: 'evaluator fallback', route: input.evaluatorFallback },
    { label: 'executor', route: input.executor },
    { label: 'executor fallback', route: input.executorFallback },
    ...(input.visual === undefined ? [] : [
      { label: 'visual witness', route: visualPrimary, image: true },
      { label: 'visual witness fallback', route: visualFallback, image: true },
    ]),
  ]
  for (const entry of routes) {
    if (entry.route === undefined) continue
    let info: Awaited<ReturnType<CarrierLlmDirectoryFace['resolveModelInfo']>>
    try {
      info = await llm.resolveModelInfo(entry.route.provider, entry.route.model)
    } catch {
      return `selected ${entry.label} model is unavailable`
    }
    const effort = entry.route.reasoningEffort
    if (effort !== undefined && !info.reasoning?.efforts.some(level => level.id === effort)) {
      return `selected ${entry.label} reasoning effort is unavailable`
    }
    // Declared modalities are authoritative when the adapter lists them: a
    // text-only witness would fail at request time with UNSUPPORTED_CONTENT.
    if (entry.image === true && info.inputModalities !== undefined && !info.inputModalities.includes('image')) {
      return 'selected visual witness model does not declare image input'
    }
  }
  return null
}

/** Step two of the anchor dialog: prepare the run directory before a session exists. */
const guardPrepare: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const gate = await anchorGate(ctx, sessionId)
  if (gate !== null) return gate
  const draft = anchorDraftOf(call)
  if (draft === null) return fail(REDLINE_ERROR.badRequest)
  const input = prepareInputOf(call, draft)
  if (input === null) return fail(REDLINE_ERROR.badRequest, 'prepare fields are invalid')
  // A new run belongs to the plugin, not to the user repository: the explicit
  // harness home is what selects the plugin-data layout (U03 leftover).
  const home = dshHomeOf(ctx)
  const prepareInput: PrepareRunInput = {
    ...input,
    ...(home === null ? {} : { dshHome: home }),
    // The host's optional capability decides the DEFAULT layout: a pending DSH
    // checkout only has a ledger in plugin data, so `prepareGuardRun` needs to
    // know the service exists before it picks `'dsh'` (`docs/23` §4.2 item 4).
    dshWorktreeAvailable: dshWorktreeServiceOf(ctx) !== undefined,
  }
  const resolved = await resolveAnchorSource(ctx, sessionId)
  if (!resolved.ok) return resolved.envelope
  // The source session's own model is the witness's last fallback, so it must
  // be resolved BEFORE validation: the modality check has to see it.
  const sourceConfig = resolved.source.config
  const sessionRoute: RouteChoice = {
    provider: sourceConfig.provider,
    model: sourceConfig.model,
    ...(sourceConfig.reasoningEffort.startsWith('not-') ? {} : { reasoningEffort: sourceConfig.reasoningEffort }),
  }
  // Every configured route is validated up front: a wrong provider, model or
  // reasoning level must fail in the dialog, not on the first audit turn.
  const invalid = await validatePrepareRoutes(ctx, input, sessionRoute)
  if (invalid !== null) return fail(REDLINE_ERROR.badRequest, invalid)
  try {
    const prepared = await withSessionLock(sessionId, async () => await prepareGuardRun(resolved.source.cwd, prepareInput))
    return redlineOk({
      runId: prepared.runId,
      root: prepared.root,
      files: prepared.files,
      ...(prepared.worktreePath === undefined ? {} : { worktreePath: prepared.worktreePath }),
      // Additive: an older client ignores these, and their absence keeps
      // "historical plugin worktree" answers exactly as they were.
      ...(prepared.worktreeMode === undefined ? {} : { worktreeMode: prepared.worktreeMode }),
      ...(prepared.worktreePending === undefined ? {} : { worktreePending: prepared.worktreePending }),
      ...(prepared.worktreeBranch === undefined ? {} : { worktreeBranch: prepared.worktreeBranch }),
    })
  } catch (error) {
    return fail(REDLINE_ERROR.badRequest, error instanceof Error ? error.message : 'run creation failed')
  }
}

/** Roll one run back to its last checkpoint; requires an explicit confirm. */
const guardRollback: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null || call.confirm !== 'rollback') return fail(REDLINE_ERROR.badRequest)
  const runId = typeof call.runId === 'string' ? call.runId.trim() : ''
  if (!isSafeRunId(runId)) return fail(REDLINE_ERROR.badRequest)
  // Rolling back while a turn is open would race the in-flight tool writes and
  // the audit that owns the same ledger.
  const gate = await anchorGate(ctx, sessionId)
  if (gate !== null) return gate
  const agents = ctx.get('agents') as { get?(id: string): SupervisorAgent | undefined } | undefined
  const agent = agents?.get?.(sessionId)
  const headerCwd = agent?.session?.header?.cwd
  if (agent === undefined || headerCwd === undefined) return fail(REDLINE_ERROR.notLive)
  // The ledger lives in the directory the run actually works in; for a worktree
  // run the header still names the source project, which holds no ledger at all.
  const cwd = effectiveCwdOf(ctx, agent.session, headerCwd)
  const home = dshHomeOf(ctx)
  // The whole read → git → write-back transaction is serialized: two tabs (or a
  // fast double retry) would otherwise run `git revert` and `store.update`
  // concurrently and fight over `.git/index.lock` and the ledger.
  const answer = await withSessionLock(sessionId, async () => {
    // The outer gate ran before this call queued behind another write; a new
    // turn can open while it waits. Re-check under the lock (as `guard.switch`
    // already did), or the rollback would race a live turn's tool writes.
    const gateInside = await anchorGate(ctx, sessionId)
    if (gateInside !== null) return gateInside
    const { store } = await guardStoreFor(ctx, cwd, runId)
    const owner = await ownershipGate(store, sessionId)
    if (owner !== null) return owner
    const outcome = await rollbackRun({ cwd, runId, sessionId, home })
    if (!outcome.ok) return fail(REDLINE_ERROR.badRequest, outcome.reason)
    // The live attachment holds its own copy of the ledger; refresh it so the
    // anchors and the tool guard see the reopened task immediately.
    await attachedSupervisorFor(sessionId, runId)?.refresh().catch(() => undefined)
    // Only a ledger that actually came back `active` may wake the host goal. A
    // sibling-only rollback keeps the milestone gate (`status:'blocked'` +
    // `goalBlocked`), and resuming there would drive turns that `auditTurn`
    // refuses to supervise. That case also gets NO `goalResumed` field: the gate
    // is deliberate, so a `false` here would paint a fake "not resumed" warning.
    const rolledBack = await store.readState()
    const resumable = rolledBack !== null && rolledBack.status === 'active' && rolledBack.goalBlocked === undefined
    //
    // The registry's EXACT live object is required: the goal service compares by
    // reference (`ctx.agents.get(agent.id) !== agent`) and rejects a copy with
    // GOAL_AGENT_NOT_LIVE, which would also flip the run to `setup-failed`.
    const goalResumed = resumable
      ? await resumeSupervisorGoal({ ctx, agent, cwd, runId }).catch(() => false)
      : undefined
    // The owner is the session HEADER (the source project), never the checkout:
    // a plugin-mode run records only its `.guard/worktrees/<runId>` as its
    // workspace, and comparing the checkout with itself hid a foreign one.
    const summary = await findSupervisorRun(cwd, sessionId, home, headerCwd)
    // The same answer `guard.continue` gives: a reopened ledger whose host goal
    // could not be re-armed must say so, or the card shows "in progress" while
    // nothing drives the next turn.
    const hostGoal = hostGoalOf(ctx, agent)
    return redlineOk(summary === null
      ? null
      : { ...summary, ...(goalResumed === undefined ? {} : { goalResumed }), ...(hostGoal === undefined ? {} : { hostGoal }) })
  })
  return answer
}

/**
 * Read-only repository facts for the anchor dialog.
 *
 * The dialog offers「在独立 worktree 中运行」, and a run that commits on the
 * default branch (or inside a GitLab project) is exactly what the checked mode
 * exists to prevent — so the dialog needs to know whether this workspace is a
 * repository before the human picks. Nothing here writes, creates a run, or
 * touches the session; a missing service simply answers `isGit: false`.
 */
const readGuardRepo: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const agents = ctx.get('agents') as { get?(id: string): SupervisorAgent | undefined } | undefined
  const agent = agents?.get?.(sessionId)
  const headerCwd = agent?.session?.header?.cwd
  if (agent === undefined || headerCwd === undefined) return fail(REDLINE_ERROR.notLive)
  const cwd = effectiveCwdOf(ctx, agent.session, headerCwd)
  try {
    // The question this op answers is about the PROJECT, not about the directory
    // the session happens to run in (`docs/23` §M3-1): "can this project take an
    // isolated worktree, and on which of ITS local branches". `cwd` is where the
    // session works — for a live run that is the checkout, and a checkout that
    // was deleted or retargeted at ANOTHER repository then answered the whole
    // question with that repository's branches. The human picks one and
    // `guard.prepare` only finds out while creating the tree in the source repo.
    // The header is the project (it is what the sidebar groups by), so the facts
    // are read there; the header is a string and can only be "unavailable" when
    // it is empty, in which case the historical `cwd` stays the fallback.
    const projectCwd = headerCwd === '' ? cwd : headerCwd
    const facts = await repoFacts(projectCwd)
    // One read-only extra, and only when the session has actually moved: is the
    // directory it runs in still THIS project's usable checkout? A deleted
    // directory and a checkout of another repository are both "not usable", and
    // both are exactly the situations in which a `git` answer from there is a
    // lie. Absent (not `false`) when nothing moved or the checkout is healthy —
    // the healthy wire shape must stay byte-identical. The verdict itself
    // belongs to `guard.supervisor` (`worktreeMissing`); this op only hands the
    // dialog the fact so it can explain itself.
    const runCheckoutMissing = headerCwd === '' ? false : await runCheckoutMissingOf(headerCwd, cwd)
    return redlineOk({
      ...facts,
      // The dialog words its worktree checkbox from THIS field (`docs/23` §M3-1):
      // a host without the optional service gets the compatible `.guard/worktrees`
      // wording instead of a promise the runtime cannot keep. A boolean, always.
      worktreeServiceAvailable: dshWorktreeServiceOf(ctx) !== undefined,
      // `repoFacts` already carries both when they exist; naming them here keeps
      // the key visible to an older reader that only knows the historical shape.
      ...(facts.localBranches === undefined ? {} : { localBranches: facts.localBranches }),
      ...(facts.mergeTargets === undefined ? {} : { mergeTargets: facts.mergeTargets }),
      ...(runCheckoutMissing ? { runCheckoutMissing: true } : {}),
    })
  } catch (error) {
    return fail(REDLINE_ERROR.internal, `repository probe failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Whether a live session really works in a checkout THIS project cannot use.
 *
 * The question `guard.repo` asks is deliberately narrow — "the session moved
 * somewhere that is not a usable checkout of the project" — and the answer used
 * to be `cwd !== headerCwd && checkoutUsability(headerCwd, cwd) !== 'ok'`, which
 * called two ordinary situations damage:
 *
 *   · a live session sitting in a SUBDIRECTORY of the source project
 *     (`/repo/src` has no `.git` of its own, so the probe answered `'missing'`);
 *   · a project that is not a repository at all, reached through two spellings —
 *     macOS hands `/var/…` to `mkdtemp` and `/private/var/…` to git, so a
 *     literal comparison calls one directory two and no `.git` exists to find.
 *
 * The order below is the contract. One directory in two spellings is NOT
 * movement. A project that is not a repository never had a checkout, so it
 * cannot have lost one. Only then do the two `git rev-parse --git-common-dir`
 * answers decide, because one repository is legitimately reachable from its main
 * checkout, from any linked worktree of it, and from a subdirectory of either —
 * all healthy — while a deleted directory and a checkout of ANOTHER repository
 * are the two states this flag exists to report.
 */
async function runCheckoutMissingOf(projectCwd: string, runCwd: string): Promise<boolean> {
  if (projectCwd === '' || runCwd === '') return false
  // `sameRealDirectory` is literal-first and then `realpath`ing both ends; an
  // unresolvable side answers `false` and falls through to the git questions,
  // which is exactly right for a checkout that has been deleted.
  if (await sameRealDirectory(projectCwd, runCwd)) return false
  // A non-repository project (or one whose own directory is gone) has no
  // checkout concept to begin with: nothing to warn the dialog about.
  const projectCommon = await gitCommonDir(projectCwd)
  if (projectCommon === null) return false
  // Same common directory means the SAME repository — the healthy case, whether
  // the session sits at a linked worktree root or in a nested source directory.
  const runCommon = await gitCommonDir(runCwd)
  return runCommon === null || runCommon !== projectCommon
}

/**
 * Clear a blocked run and let it continue, without a rollback.
 *
 * An evaluator outage blocks the run's goal, which is correct (a judge that
 * cannot judge must not pass anything) but it must not cost the task's
 * progress: this clears the block flag and the outage streak, keeps every
 * attempt and `baseCommit`, and re-arms the goal so the next turn retries the
 * same task. A rollback would reopen the task and restore its scope instead.
 */
const resumeSupervisor: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const runId = typeof call.runId === 'string' ? call.runId.trim() : ''
  if (!isSafeRunId(runId)) return fail(REDLINE_ERROR.badRequest)
  const gate = await anchorGate(ctx, sessionId)
  if (gate !== null) return gate
  const agents = ctx.get('agents') as { get?(id: string): SupervisorAgent | undefined } | undefined
  const agent = agents?.get?.(sessionId)
  const headerCwd = agent?.session?.header?.cwd
  if (agent === undefined || headerCwd === undefined) return fail(REDLINE_ERROR.notLive)
  const cwd = effectiveCwdOf(ctx, agent.session, headerCwd)
  const home = dshHomeOf(ctx)
  const answer = await withSessionLock(sessionId, async () => {
    const gateInside = await anchorGate(ctx, sessionId)
    if (gateInside !== null) return gateInside
    const { store } = await guardStoreFor(ctx, cwd, runId)
    const owner = await ownershipGate(store, sessionId)
    if (owner !== null) return owner
    const outcome = await resumeBlockedRun(store)
    const hostGoal = hostGoalOf(ctx, agent)
    // The ledger and the host goal can disagree. A run whose tasks are all open
    // but whose goal stopped on its own (round limit, or the session-start
    // disarm) is NOT "not blocked": the driver is gone, and clicking 继续 is
    // exactly how a human repairs it. Anything else keeps the old refusal.
    const hostStopped = hostGoal !== undefined
      && (hostGoal.phase !== 'active' || hostGoal.activation !== 'armed')
    if (!outcome.ok) {
      const ledger = await store.readState()
      const shouldRearm = outcome.code === 'not-blocked'
        && hostStopped
        && ledger !== null
        && ledger.status === 'active'
        && ledger.goalBlocked === undefined
      if (!shouldRearm) return fail(REDLINE_ERROR.badRequest, outcome.reason)
      // Clearing the idle counters gives the reopened task a full chance; the
      // event keeps the reason auditable even though no task was BLOCKED.
      await store.mutate(current => ({
        state: {
          ...current,
          tasks: current.tasks.map(task => ({ ...task, idleStreak: undefined })),
          updatedAt: Date.now(),
        },
        events: [{ type: 'run.resumed' as const, at: Date.now(), reason: '人工继续：重新激活宿主目标' }],
      }))
    }
    // The live attachment holds its own copy of the ledger: refresh it so the
    // anchors and the tool guard see the reopened task immediately.
    await attachedSupervisorFor(sessionId, runId)?.refresh().catch(() => undefined)
    // Re-arming is what actually lets the next turn run; a completed goal is
    // not recreated here because completion is a different (and final) state.
    const goalResumed = await resumeSupervisorGoal({ ctx, agent, cwd, runId }).catch(() => false)
    // The owner is the session HEADER (the source project), never the checkout:
    // a plugin-mode run records only its `.guard/worktrees/<runId>` as its
    // workspace, and comparing the checkout with itself hid a foreign one.
    const summary = await findSupervisorRun(cwd, sessionId, home, headerCwd)
    const refreshedHostGoal = hostGoalOf(ctx, agent)
    // A cleared ledger whose host goal could not be re-armed must say so: the
    // card would otherwise look resumed while nothing drives the next turn.
    return redlineOk(summary === null
      ? null
      : { ...summary, goalResumed, ...(refreshedHostGoal === undefined ? {} : { hostGoal: refreshedHostGoal }) })
  })
  return answer
}

/** Resolve a role's route from the request or from the configured fallback. */
function switchRouteOf(
  call: RedlineCall,
  state: {
    readonly evaluator?: RouteChoice
    readonly evaluatorFallback?: RouteChoice
    readonly executor?: RouteChoice
    readonly executorFallback?: RouteChoice
    readonly activeExecutor?: RouteChoice
  },
  role: 'executor' | 'evaluator',
): RouteChoice | null {
  const explicit = evaluatorOf(call.route)
  if (explicit === null) return null
  if (explicit !== undefined) return explicit
  const configured = role === 'executor'
    ? (state.executorFallback ?? state.activeExecutor ?? state.executor)
    : (state.evaluatorFallback ?? state.evaluator)
  return configured === undefined ? null : { ...configured }
}

/**
 * Switch the model of one role, optionally clearing a block at the same time.
 *
 * The execution route belongs to the session, so it is changed through the
 * agent's own `model.select`; the ledger keeps `executor` frozen and records the
 * new route as `activeExecutor`. The evaluator route lives in the ledger. Either
 * way the change is a ledger event, and `resume` is a separate decision: a
 * failed switch must never look like a resumed run.
 */
const switchSupervisorModel: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const runId = typeof call.runId === 'string' ? call.runId.trim() : ''
  if (!isSafeRunId(runId)) return fail(REDLINE_ERROR.badRequest)
  const role = call.role
  if (role !== 'executor' && role !== 'evaluator') return fail(REDLINE_ERROR.badRequest)
  const gate = await anchorGate(ctx, sessionId)
  if (gate !== null) return gate
  const agents = ctx.get('agents') as {
    get?(id: string): (SupervisorAgent & { readonly model?: { select?(selection: Record<string, unknown>): void } }) | undefined
  } | undefined
  const agent = agents?.get?.(sessionId)
  const headerCwd = agent?.session?.header?.cwd
  if (agent === undefined || headerCwd === undefined) return fail(REDLINE_ERROR.notLive)
  const cwd = effectiveCwdOf(ctx, agent.session, headerCwd)
  const home = dshHomeOf(ctx)
  const { store } = await guardStoreFor(ctx, cwd, runId)
  const llm = ctx.get('llm') as CarrierLlmDirectoryFace | undefined
  // Every read, validation and write happens under the session lock: reading the
  // ledger (or the agent's model) outside it and writing a stale snapshot back
  // would silently drop a concurrent audit/switch.
  const answer = await withSessionLock(sessionId, async () => {
    // The outer gate ran before the lock was granted. A new turn can open while
    // this call waits behind another write; re-checking here is what keeps the
    // session's model from being switched under a live turn.
    const gateInside = await anchorGate(ctx, sessionId)
    if (gateInside !== null) return gateInside
    const owner = await ownershipGate(store, sessionId)
    if (owner !== null) return owner
    const state = await store.readState()
    if (state === null) return fail(REDLINE_ERROR.badRequest, 'run ledger is missing')
    // A resume that cannot succeed is refused BEFORE any side effect. Without
    // this preflight the op selected the session model and persisted the route,
    // then refused the resume — the reply said "switch failed" while the ledger
    // and the model had already changed and the live snapshot still showed the
    // old route.
    if (call.resume === true) {
      const eligibility = canResume(state)
      if (!eligibility.ok && eligibility.code === 'milestone-pending') {
        return fail(REDLINE_ERROR.badRequest, eligibility.reason)
      }
    }
    const route = switchRouteOf(call, state, role)
    if (route === null) return fail(REDLINE_ERROR.badRequest, 'no target model route')
    if (typeof llm?.resolveModelInfo === 'function') {
      let info: Awaited<ReturnType<CarrierLlmDirectoryFace['resolveModelInfo']>>
      try {
        info = await llm.resolveModelInfo(route.provider, route.model)
      } catch {
        return fail(REDLINE_ERROR.badRequest, `selected ${role} model is unavailable`)
      }
      if (route.reasoningEffort !== undefined
        && !info.reasoning?.efforts.some(level => level.id === route.reasoningEffort)) {
        return fail(REDLINE_ERROR.badRequest, `selected ${role} reasoning effort is unavailable`)
      }
      // A text-only judge would make the visual witness silently receive a text
      // placeholder instead of the screenshots, so its observation would be
      // fabricated. Refuse before the switch is persisted. The same holds for an
      // EXECUTOR switch when no dedicated evaluator exists: the witness follows
      // the evaluator, which follows the session model this switch just changed.
      const witnessFollowsRoute = state.visual?.enabled === true && state.visual.route === undefined
      const judgeFollowsExecutor = role === 'executor' && state.evaluator === undefined
      if (witnessFollowsRoute && (role === 'evaluator' || judgeFollowsExecutor)
        && info.inputModalities !== undefined
        && !info.inputModalities.includes('image')) {
        return fail(
          REDLINE_ERROR.badRequest,
          role === 'executor'
            ? '视觉取证跟随执行模型（评估模型未单独配置）：该模型未声明图片输入。请为这次运行配置 visual.route，或换一个支持图片输入的模型。'
            : '视觉取证跟随评估模型：该模型未声明图片输入。请为这次运行配置 visual.route，或换一个支持图片输入的评估模型。',
        )
      }
    }
    if (role === 'executor' && typeof agent.model?.select !== 'function') {
      return fail(REDLINE_ERROR.internal, 'session model switching is unavailable')
    }
    if (role === 'executor') {
      // The execution route is owned by the session; the judge route is not.
      try {
        agent.model?.select?.({
          provider: route.provider,
          model: route.model,
          ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return fail(REDLINE_ERROR.internal, `model switch failed: ${message}`)
      }
    }
    const from = role === 'executor' ? (state.activeExecutor ?? state.executor) : state.evaluator
    const previous = from === undefined ? '（未设置）' : routeLabel(from)
    const switched = await store.mutate(current => ({
      state: role === 'executor'
        ? { ...current, activeExecutor: route, updatedAt: Date.now() }
        : { ...current, evaluator: route, updatedAt: Date.now() },
      events: [{
        type: role === 'executor' ? 'executor.switched' as const : 'evaluator.switched' as const,
        at: Date.now(), from: previous, to: routeLabel(route), reason: '人工切换',
      }],
    }))
    if (switched === null) return fail(REDLINE_ERROR.badRequest, 'run ledger is missing')
    // Switching models and clearing a block are separate decisions: only an
    // explicit resume may wake a paused/blocked goal — and only when a block was
    // actually cleared. A goal the human paused by hand must not be woken just
    // because a model switch was submitted with `resume: true`.
    let goalResumed: boolean | undefined
    let resumeRefused: string | undefined
    let failure: string | undefined
    if (call.resume === true) {
      const resumed = await resumeBlockedRun(store)
      if (resumed.ok) {
        goalResumed = await resumeSupervisorGoal({ ctx, agent, cwd, runId }).catch(() => false)
      } else if (resumed.code === 'milestone-pending') {
        // The preflight above already refused this from the in-lock snapshot.
        // Reaching here means an audit wrote a failing review in between: the
        // route switch DID commit, so the reply must say the resume was refused
        // instead of pretending the whole switch failed.
        resumeRefused = resumed.reason
      } else if (resumed.code !== 'not-blocked' && resumed.code !== 'completed') {
        failure = resumed.reason
      }
    }
    // Refresh even when the resume was refused: this op may already have
    // committed a route change, and the live attachment must stop showing the
    // old snapshot.
    await attachedSupervisorFor(sessionId, runId)?.refresh().catch(() => undefined)
    if (failure !== undefined) return fail(REDLINE_ERROR.badRequest, failure)
    // The owner is the session HEADER (the source project), never the checkout:
    // a plugin-mode run records only its `.guard/worktrees/<runId>` as its
    // workspace, and comparing the checkout with itself hid a foreign one.
    const summary = await findSupervisorRun(cwd, sessionId, home, headerCwd)
    const hostGoal = hostGoalOf(ctx, agent)
    return redlineOk(summary === null
      ? null
      : {
        ...summary,
        ...(goalResumed === undefined ? {} : { goalResumed }),
        ...(resumeRefused === undefined ? {} : { resumeRefused }),
        ...(hostGoal === undefined ? {} : { hostGoal }),
      })
  })
  return answer
}

interface HostGoalView {
  readonly phase?: string
  readonly activation?: string
  readonly roundsStarted?: number
  readonly maxGoalRounds?: number
  readonly blockedReason?: { readonly code?: string; readonly message?: string }
}

/**
 * The host goal's live view, or `undefined` when the host cannot answer.
 *
 * Never guesses: a missing service, a detached agent or a host that omits a
 * field all answer `undefined`, and the card falls back to the ledger alone.
 */
function hostGoalOf(
  ctx: { get(name: string): unknown },
  agent: unknown,
): SupervisorSummary['hostGoal'] | undefined {
  if (agent === undefined) return undefined
  const goals = ctx.get('goals') as { get?(target: unknown): HostGoalView | undefined } | undefined
  if (goals?.get === undefined) return undefined
  let view: HostGoalView | undefined
  try {
    view = goals.get(agent)
  } catch {
    return undefined
  }
  if (view === undefined) return undefined
  const phase = view.phase === 'paused' || view.phase === 'blocked' || view.phase === 'complete'
    ? view.phase
    : 'active'
  return {
    phase,
    activation: view.activation === 'disarmed' ? 'disarmed' : 'armed',
    ...(typeof view.roundsStarted === 'number' ? { roundsStarted: view.roundsStarted } : {}),
    ...(typeof view.maxGoalRounds === 'number' ? { maxGoalRounds: view.maxGoalRounds } : {}),
    ...(view.blockedReason?.code === undefined ? {} : { blockedCode: view.blockedReason.code }),
    ...(view.blockedReason?.message === undefined ? {} : { blockedMessage: view.blockedReason.message }),
  }
}

// ── M5 · guard.preflight ────────────────────────────────────────────────────
//
// 发车前 3 秒的只读体检（docs/21 §4.11）：判官路由最小 JSON 探活、探针命令可执行性、
// 任务 scope 顶层路径存在性、规则一致性。**零副作用**：不写文件、不建会话、不改台账，
// 也不真的起网络命令或探针 —— 命令只按 probeEnv() 的 PATH 解析。并发的多次调用因此
// 天然安全（只有读与幂等计算）。
//
// 红灯 ≠ RPC 失败：这是**诊断结果**，所以 ok 恒为 true，判据在 checks[].level。
// gray 表示“未配置、已跳过”，不是“通过”。

/** 判官路由慢于这个值时只是黄灯（docs/21 §4.11），不是失败。 */
export const PREFLIGHT_SLOW_ROUTE_MS = 25_000
/** 探活总上限：慢但活着的路由要被标黄，而不是被一刀切断。 */
export const PREFLIGHT_PING_TOTAL_MS = 45_000

export type PreflightLevel = 'green' | 'yellow' | 'red' | 'gray'

export interface PreflightCheck {
  readonly id: string
  readonly level: PreflightLevel
  readonly title: string
  readonly detail: string
  /** A one-click repair suggestion; present whenever the level is not green/gray. */
  readonly fix?: string
  /** Measured round trip for the two model checks. */
  readonly elapsedMs?: number
}

export interface PreflightReport {
  readonly ok: true
  readonly checks: readonly PreflightCheck[]
  readonly elapsedMs: number
}

interface PreflightRoute {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

interface PreflightProbe { readonly id: string; readonly cmd: string; readonly args: readonly string[] }

interface PreflightTask { readonly id?: string; readonly scope: readonly string[] }

interface PreflightRequest {
  readonly cwd?: string
  readonly tasks: readonly PreflightTask[]
  readonly probes: readonly PreflightProbe[]
  readonly evaluator?: PreflightRoute
  readonly evaluatorFallback?: PreflightRoute
  readonly visualEnabled?: boolean
  readonly acceptance: string
  /** The dialog's「在独立工作树中运行」checkbox (`docs/23` §M3-2). */
  readonly worktree?: boolean
  /** Base branch/commit the checkout would be created from. */
  readonly worktreeFrom?: string
  /** The run id the dialog is about to use, so a taken `guard/<id>` branch is visible. */
  readonly runId?: string
  /**
   * The tier the dialog is about to start (`U18`).
   *
   * An L1 rule session owns no ledger, so the `.guard/worktrees/<runId>` fallback
   * has nothing to attach to and the host start is refused; for that tier a
   * missing worktree service is a RED light, not a yellow "will fall back".
   * Absent (an older caller) keeps the historical yellow answer unchanged.
   */
  readonly guardTier?: GuardTier
}

const PREFLIGHT_PING_SYSTEM = '你是部署自检探针。只输出 JSON，不要解释。'
const PREFLIGHT_PING_PROMPT = '只输出 {"ok":true} 这一个 JSON 对象，不要任何其他文字。'

type PreflightParse<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly message: string }

function preflightRouteOf(raw: unknown, label: string): PreflightParse<PreflightRoute | undefined> {
  if (raw === undefined || raw === null) return { ok: true, value: undefined }
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, message: label + ' must be an object' }
  const bag = raw as Record<string, unknown>
  const provider = typeof bag.provider === 'string' ? bag.provider.trim() : ''
  const model = typeof bag.model === 'string' ? bag.model.trim() : ''
  if (provider === '' || model === '') return { ok: false, message: label + ' needs a non-empty provider and model' }
  const effort = bag.reasoningEffort
  if (effort !== undefined && typeof effort !== 'string') {
    return { ok: false, message: label + ' reasoningEffort must be a string' }
  }
  return {
    ok: true,
    value: {
      provider,
      model,
      ...(typeof effort === 'string' && effort.trim() !== '' ? { reasoningEffort: effort.trim() } : {}),
    },
  }
}

/** Validate every preflight parameter; one bad field is a structured refusal, never a guess. */
function preflightRequestOf(call: RedlineCall): PreflightParse<PreflightRequest> {
  const rawCwd = call.cwd
  if (rawCwd !== undefined && rawCwd !== null && (typeof rawCwd !== 'string' || rawCwd.trim() === '')) {
    return { ok: false, message: 'cwd must be a non-empty path' }
  }
  const cwd = typeof rawCwd === 'string' ? rawCwd.trim() : undefined
  if (cwd !== undefined && !isAbsolute(cwd)) return { ok: false, message: 'cwd must be an absolute path' }

  const rawTasks = call.tasks
  if (rawTasks !== undefined && rawTasks !== null && !Array.isArray(rawTasks)) {
    return { ok: false, message: 'tasks must be an array of task objects' }
  }
  const tasks: PreflightTask[] = []
  for (const entry of Array.isArray(rawTasks) ? rawTasks : []) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, message: 'each task must be an object' }
    }
    const bag = entry as Record<string, unknown>
    if (bag.id !== undefined && typeof bag.id !== 'string') return { ok: false, message: 'task id must be a string' }
    if (bag.title !== undefined && typeof bag.title !== 'string') return { ok: false, message: 'task title must be a string' }
    const scope: string[] = []
    if (bag.scope !== undefined) {
      if (!Array.isArray(bag.scope)) {
        return { ok: false, message: 'task ' + (typeof bag.id === 'string' ? bag.id : '?') + ' scope must be an array of paths' }
      }
      for (const raw of bag.scope) {
        if (!isSafeScopePath(raw)) {
          return {
            ok: false,
            message: 'task ' + (typeof bag.id === 'string' ? bag.id : '?') + ' scope ' + JSON.stringify(raw)
              + ' must be a workspace-relative path without ..',
          }
        }
        scope.push(normalizeScopePath(raw))
      }
    }
    tasks.push({ ...(typeof bag.id === 'string' ? { id: bag.id } : {}), scope })
  }

  const rawProbes = call.probes
  if (rawProbes !== undefined && rawProbes !== null && !Array.isArray(rawProbes)) {
    return { ok: false, message: 'probes must be an array of probe objects' }
  }
  const probes: PreflightProbe[] = []
  for (const entry of Array.isArray(rawProbes) ? rawProbes : []) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, message: 'each probe must be an object' }
    }
    const bag = entry as Record<string, unknown>
    const cmd = typeof bag.cmd === 'string' ? bag.cmd.trim() : ''
    if (cmd === '') return { ok: false, message: 'each probe needs a non-empty cmd' }
    if (bag.args !== undefined
      && (!Array.isArray(bag.args) || !bag.args.every(arg => typeof arg === 'string'))) {
      return { ok: false, message: 'probe ' + cmd + ' args must be an array of strings' }
    }
    probes.push({
      id: typeof bag.id === 'string' && bag.id.trim() !== '' ? bag.id.trim() : cmd,
      cmd,
      args: Array.isArray(bag.args) ? bag.args : [],
    })
  }

  const evaluator = preflightRouteOf(call.evaluator, 'evaluator')
  if (!evaluator.ok) return evaluator
  const evaluatorFallback = preflightRouteOf(call.evaluatorFallback, 'evaluatorFallback')
  if (!evaluatorFallback.ok) return evaluatorFallback

  let visualEnabled: boolean | undefined
  if (call.visual !== undefined && call.visual !== null) {
    if (typeof call.visual !== 'object' || Array.isArray(call.visual)) {
      return { ok: false, message: 'visual must be an object' }
    }
    const enabled = (call.visual as { enabled?: unknown }).enabled
    if (enabled !== undefined && typeof enabled !== 'boolean') {
      return { ok: false, message: 'visual.enabled must be a boolean' }
    }
    visualEnabled = enabled
  }

  if (call.acceptance !== undefined && call.acceptance !== null && typeof call.acceptance !== 'string') {
    return { ok: false, message: 'acceptance must be a string' }
  }

  // The worktree fields are tri-state on purpose: absent means "the dialog did
  // not offer it", and a wrong type is a refusal rather than a silent skip — a
  // preflight that quietly ignored `worktree` would report a green light for a
  // run the human asked to isolate.
  if (call.worktree !== undefined && typeof call.worktree !== 'boolean') {
    return { ok: false, message: 'worktree must be a boolean' }
  }
  if (call.worktreeFrom !== undefined && typeof call.worktreeFrom !== 'string') {
    return { ok: false, message: 'worktreeFrom must be a string' }
  }
  if (call.runId !== undefined && typeof call.runId !== 'string') {
    return { ok: false, message: 'runId must be a string' }
  }
  // 档位与其它参数同一条纪律：显式给了就必须合法，绝不当成"没给"。`null` 是
  // 调用方发出来的值，与 `guardTierArgOf` 一样按非法值拒绝，不静默忽略。
  let guardTier: GuardTier | undefined
  if (call.guardTier !== undefined) {
    const parsedTier = parseGuardTier(call.guardTier)
    if (!parsedTier.ok) return { ok: false, message: parsedTier.message }
    guardTier = parsedTier.tier
  }
  const worktreeFrom = typeof call.worktreeFrom === 'string' ? call.worktreeFrom.trim() : ''
  const runId = typeof call.runId === 'string' ? call.runId.trim() : ''

  return {
    ok: true,
    value: {
      ...(cwd === undefined ? {} : { cwd }),
      tasks,
      probes,
      ...(evaluator.value === undefined ? {} : { evaluator: evaluator.value }),
      ...(evaluatorFallback.value === undefined ? {} : { evaluatorFallback: evaluatorFallback.value }),
      ...(visualEnabled === undefined ? {} : { visualEnabled }),
      acceptance: typeof call.acceptance === 'string' ? call.acceptance : '',
      ...(typeof call.worktree === 'boolean' ? { worktree: call.worktree } : {}),
      ...(worktreeFrom === '' ? {} : { worktreeFrom }),
      ...(runId === '' ? {} : { runId }),
      ...(guardTier === undefined ? {} : { guardTier }),
    },
  }
}

/** The first JSON object in a reply, or null. Tolerant of a fenced or prefixed answer. */
function firstJsonObject(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

interface PreflightPingResult {
  readonly ok: boolean
  readonly failure?: string
}

interface PreflightLlmFace {
  prepareCall?(
    config: Record<string, unknown>,
    signal?: AbortSignal,
    configure?: (controls: Record<string, unknown>, model: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<{
    readonly config: Record<string, unknown>
    stream(options: Record<string, unknown>): AsyncIterable<unknown>
  }>
}

/** One minimal JSON round trip. Never spawns a process and never writes anything. */
async function pingJudgeRoute(ctx: Context, route: PreflightRoute): Promise<PreflightPingResult> {
  const llm = ctx.get('llm') as PreflightLlmFace | undefined
  if (typeof llm?.prepareCall !== 'function') return { ok: false, failure: 'this runtime exposes no model directory' }
  const prepareCall = llm.prepareCall.bind(llm)
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new Error('探活超过 ' + String(PREFLIGHT_PING_TOTAL_MS) + ' ms'))
    }, PREFLIGHT_PING_TOTAL_MS)
  })
  const attempt = async (): Promise<PreflightPingResult> => {
    const prepared = await prepareCall(
      {
        provider: route.provider,
        model: route.model,
        temperature: 0,
        ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
      },
      controller.signal,
    )
    const stream = prepared.stream({
      ...prepared.config,
      signal: controller.signal,
      system: PREFLIGHT_PING_SYSTEM,
      messages: [{ role: 'user', content: [{ type: 'text', text: PREFLIGHT_PING_PROMPT }] }],
      tools: [],
    })
    let text = ''
    const iterator = stream[Symbol.asyncIterator]()
    try {
      for (;;) {
        const step = await iterator.next()
        if (step.done === true) break
        const chunk = step.value as { text?: unknown; block?: { type?: unknown; text?: unknown } } | null
        if (chunk === null || typeof chunk !== 'object') continue
        // A text delta and a finished text block both count; a reasoning-only
        // answer carries no JSON and must be reported as such, not as success.
        if (typeof chunk.text === 'string') text += chunk.text
        else if (chunk.block?.type === 'text' && typeof chunk.block.text === 'string') text += chunk.block.text
      }
    } finally {
      try { void iterator.return?.() } catch { /* the classification below stands */ }
    }
    const trimmed = text.trim()
    if (trimmed === '') return { ok: false, failure: '模型返回空响应（EMPTY_RESPONSE）' }
    if (firstJsonObject(trimmed) === null) {
      return { ok: false, failure: '模型没有返回可解析的 JSON：' + trimmed.slice(0, 120) }
    }
    return { ok: true }
  }
  try {
    return await Promise.race([attempt(), deadline])
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code
    const message = error instanceof Error ? error.message.trim() : String(error)
    return {
      ok: false,
      failure: message !== ''
        ? message.slice(0, 200)
        : typeof code === 'string' && code !== '' ? code : '探活失败',
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function executableAt(path: string): Promise<{ readonly executable: boolean } | null> {
  try {
    await access(path, constants.X_OK)
    return { executable: true }
  } catch { /* fall through: it may exist without the execute bit */ }
  try {
    await access(path, constants.F_OK)
    return { executable: false }
  } catch {
    return null
  }
}

/** Resolve one probe command under probeEnv() PATH. Never executes it. */
async function resolveProbeCommand(
  cwd: string,
  cmd: string,
  dirs: readonly string[],
): Promise<{ readonly executable: boolean } | null> {
  // A command with a separator is a path; everything else is a PATH lookup.
  if (cmd.includes('/')) return await executableAt(isAbsolute(cmd) ? cmd : resolve(cwd, cmd))
  for (const dir of dirs) {
    const found = await executableAt(join(dir, cmd))
    if (found !== null) return found
  }
  return null
}

async function preflightModelCheck(
  ctx: Context,
  id: string,
  label: string,
  route: PreflightRoute | undefined,
): Promise<PreflightCheck> {
  const title = label + '探活'
  if (route === undefined) {
    return { id, level: 'gray', title, detail: label + '未配置，已跳过（沿用会话模型）' }
  }
  const startedAt = Date.now()
  const pinged = await pingJudgeRoute(ctx, route)
  const elapsedMs = Math.max(0, Math.round(Date.now() - startedAt))
  const label2 = route.reasoningEffort === undefined
    ? route.provider + '/' + route.model
    : route.provider + '/' + route.model + ' (' + route.reasoningEffort + ')'
  if (!pinged.ok) {
    return {
      id,
      level: 'red',
      title,
      detail: label2 + ' 最小 JSON 探活失败（' + String(elapsedMs) + ' ms）：' + (pinged.failure ?? '未知失败'),
      fix: '换一个可用的评估模型，或配置评估回退模型后再发车',
      elapsedMs,
    }
  }
  if (elapsedMs > PREFLIGHT_SLOW_ROUTE_MS) {
    return {
      id,
      level: 'yellow',
      title,
      detail: label2 + ' 最小 JSON 探活耗时 ' + String(elapsedMs) + ' ms（> '
        + String(PREFLIGHT_SLOW_ROUTE_MS) + ' ms），首轮判官很可能超时',
      fix: '换更快的模型，或下调评估 reasoning effort 以减少思考耗时',
      elapsedMs,
    }
  }
  return { id, level: 'green', title, detail: label2 + ' 最小 JSON 探活成功（' + String(elapsedMs) + ' ms）', elapsedMs }
}

async function preflightProbeCheck(cwd: string, probes: readonly PreflightProbe[]): Promise<PreflightCheck> {
  const id = 'probes.commands'
  const title = '探针命令'
  if (probes.length === 0) return { id, level: 'gray', title, detail: '未配置探针命令，已跳过' }
  const env = probeEnv()
  const dirs = (env.PATH ?? '').split(':').filter(part => part !== '')
  const missing: string[] = []
  const notExecutable: string[] = []
  for (const probe of probes) {
    const found = await resolveProbeCommand(cwd, probe.cmd, dirs)
    if (found === null) missing.push(probe.cmd)
    else if (!found.executable) notExecutable.push(probe.cmd)
  }
  if (missing.length > 0) {
    return {
      id,
      level: 'red',
      title,
      detail: '在 probeEnv() 的 PATH 里找不到命令：' + missing.join('、') + '；该任务永远无法通过自己的探针',
      fix: '把命令改成 PATH 里真实存在的可执行文件，或删掉这个探针',
    }
  }
  if (notExecutable.length > 0) {
    return {
      id,
      level: 'yellow',
      title,
      detail: '命令存在但没有执行权限：' + notExecutable.join('、'),
      fix: '给文件加执行权限（chmod +x），或改用可执行的命令',
    }
  }
  return { id, level: 'green', title, detail: String(probes.length) + ' 个探针命令都能在 probeEnv() 下解析' }
}

/** The top-level anchor of a scope entry, or null when it is a wildcard. */
function scopeTopPath(entry: string): string | null {
  const head = normalizeScopePath(entry).split('/')[0] ?? ''
  if (head === '' || head === '.' || head === '..' || /[*?]/.test(head)) return null
  return head
}

async function preflightScopeCheck(cwd: string, tasks: readonly PreflightTask[]): Promise<PreflightCheck> {
  const id = 'tasks.scope'
  const title = '任务 scope 路径'
  const entries = tasks.flatMap(task => task.scope)
  if (entries.length === 0) return { id, level: 'gray', title, detail: '任务表没有声明 scope 路径，已跳过' }
  const missing: string[] = []
  for (const entry of entries) {
    const top = scopeTopPath(entry)
    if (top === null) continue
    try {
      await access(join(cwd, top))
    } catch {
      missing.push(entry + '（顶层 ' + top + '）')
    }
  }
  if (missing.length > 0) {
    return {
      id,
      level: 'yellow',
      title,
      detail: '这些 scope 的顶层路径在工作区里不存在：' + missing.join('、'),
      fix: '检查是否拼错：把 scope 改成工作区里真实存在的顶层目录或文件',
    }
  }
  return { id, level: 'green', title, detail: String(entries.length) + ' 条 scope 的顶层路径都存在' }
}

/** 验收点名截图/视觉证据的口径，中英文都认。 */
const VISUAL_ACCEPTANCE = /截图|截屏|screenshot|视觉|visual|UAT|浏览器验收/i

function preflightVisualRule(request: PreflightRequest): PreflightCheck {
  const id = 'rules.visual'
  const title = '视觉验收一致性'
  if (!VISUAL_ACCEPTANCE.test(request.acceptance)) {
    return { id, level: 'green', title, detail: '验收没有点名截图/视觉证据，无需视觉见证' }
  }
  if (request.visualEnabled === true) {
    return { id, level: 'green', title, detail: '验收点名截图/UAT，且已开启视觉见证' }
  }
  return {
    id,
    level: 'yellow',
    title,
    detail: '验收点名截图/有头 UAT，但 visual.enabled 未开启：判官会一直索要一份不存在的视觉证据',
    fix: '开启「视觉见证（visual.enabled）」并指定支持图片输入的见证模型，或从验收里删掉截图/UAT 要求',
  }
}

function preflightEvaluatorFallbackRule(request: PreflightRequest): PreflightCheck {
  const id = 'rules.evaluator-fallback'
  const title = '评估模型回退'
  const route = request.evaluator
  if (route === undefined) {
    return { id, level: 'gray', title, detail: '未单独配置评估模型（沿用会话模型），已跳过' }
  }
  if (request.evaluatorFallback !== undefined) {
    return { id, level: 'green', title, detail: '评估模型与回退模型都已配置' }
  }
  if ((route.reasoningEffort ?? '').toLowerCase() !== 'max') {
    return { id, level: 'green', title, detail: '评估模型未设 max effort，回退不是必需项' }
  }
  return {
    id,
    level: 'yellow',
    title,
    detail: '评估模型 effort=max 但没有配置回退模型：主判官一旦 MAX_TOKENS 或超时就没有第二条路',
    fix: '给评估模型配一个回退模型（推荐另一个 provider 的推理模型）',
  }
}

/**
 * Whether `ref` names a commit in `cwd`, as a local branch, a tag or a raw id.
 *
 * Read-only by construction (`rev-parse --verify --quiet`), and the caller has
 * already proved the value against {@link isSafeBaseBranchRef}, so nothing here
 * ever hands an unvalidated string to git.
 */
async function baseRefExists(cwd: string, ref: string): Promise<boolean> {
  if (!(await hasGit(cwd))) return false
  for (const candidate of [`refs/heads/${ref}`, `refs/tags/${ref}`, ref]) {
    if (await hasRef(cwd, candidate)) return true
  }
  return false
}

/**
 * What one ledger says about the pending run that would own `guard/<runId>`.
 *
 * `'gone'` is a separate answer from `'no'` on purpose: "the checkout this run
 * promised is no longer on disk" is a repair the human can perform (restore it,
 * or archive the run and mint a new id), while "this branch belongs to somebody
 * else" is not. Collapsing the two into one red light is what made the dialog
 * tell the human to "refresh the runId" for damage they could actually undo.
 *
 * `'damaged'` is a fourth answer for the same reason: a ledger whose `tasks.json`
 * is missing (or which never recorded a checkout path) cannot say WHERE the run
 * would work, so neither "reusable" nor "belongs to somebody else" is true. The
 * ledger file itself has to be restored (or the run archived) — no public entry
 * point can rewrite it under the same id, which is exactly what the red light now
 * names.
 *
 * `'foreign'` is the fifth: the recorded path is a real git checkout, but of a
 * DIFFERENT repository (a retargeted symlink). "There is a `.git` here" is not
 * proof — only the common git directory is — and collapsing this into `'own'`
 * (the old reading) promised a dispatch `anchor.start` then refused, while
 * collapsing it into `'gone'` would tell the human to "restore a missing
 * directory" that is in fact present and foreign.
 *
 * Priority when several ledgers answer at once:
 * `own` > `foreign` > `gone` > `damaged` > `no`. `foreign` outranks `gone`
 * because it is the more serious and more concrete finding: the path is occupied
 * by somebody else's repository, which no recreation may overwrite.
 */
type PendingBranchOwnership = 'own' | 'gone' | 'foreign' | 'damaged' | 'no'

/**
 * Every spelling that can name `<project>/.guard/worktrees/<runId>` for one run.
 *
 * One project has several legal names: the session header's (`ownerCwd`), the
 * `cwd` a caller spelled itself (a symlink is how a real host reaches one
 * repository twice), and each of those `realpath`ed — macOS answers `/var/…`
 * from `mkdtemp` and `/private/var/…` from git, and a ledger records whichever
 * spelling its own `cwd` had.
 *
 * Membership here is only ever a REPAIR diagnosis (`'gone'`: put the directory
 * back). It is never an identity proof: the candidate is deliberately NOT
 * resolved, because resolving it first is what lets a symlinked `.guard` make two
 * different repositories look like one.
 */
async function guardCheckoutSpellings(bases: readonly string[], runId: string): Promise<Set<string>> {
  const spellings = new Set<string>()
  for (const base of new Set(bases)) {
    spellings.add(join(base, '.guard', 'worktrees', runId))
    try {
      spellings.add(join(await realpath(base), '.guard', 'worktrees', runId))
    } catch {
      // An unresolvable base contributes only its recorded spelling.
    }
  }
  return spellings
}

/**
 * What ONE ledger says about `guard/<runId>`.
 *
 * Three facts must hold together, and each one alone was a real false reading:
 * the run must not be mounted/finished (its branch already belongs to a checkout
 * that `control.start` cannot create again), a pending DSH run must still have
 * no branch (otherwise `worktrees.create` answers `WORKTREE_ALREADY_EXISTS`), and
 * a run whose checkout already exists must still HAVE that checkout — otherwise
 * `anchor.start` refuses with "the run worktree directory is missing" right
 * after this check promised a green light.
 *
 * `ownerCwd` is the repository that OWNS the run (the session's source project),
 * which is NOT the same question as "where does the session work today": a live
 * worktree run has already been moved into its own checkout (`control.start` does
 * that through the host working-directory service), so passing `cwd` as the owner
 * made this check compare one directory with itself. See the DSH branch below.
 */
async function ledgerOwnsPendingBranch(
  ledgerRoot: string,
  cwd: string,
  runId: string,
  ownerCwd: string,
): Promise<PendingBranchOwnership> {
  const read = await metaAt(ledgerRoot)
  if (!read.ok || read.meta === null) return 'no'
  const meta = read.meta
  // Phase: only a run that has NOT been dispatched can be the run this dialog is
  // about to start. A mounted or completed one would be refused by
  // `control.start` anyway, so a green light would lie about the dispatch.
  if (meta.sessionId !== undefined) return 'no'
  if (meta.phase !== 'ready' && meta.phase !== 'setup-failed') return 'no'
  let state: GuardState | null = null
  try { state = await new GuardStore(ledgerRoot).readState() } catch { state = null }
  if (meta.worktreeMode === 'dsh') {
    // A pending DSH run has no branch in git at all: a same-named branch is
    // somebody else's, and `worktrees.create` would collide on it.
    if (meta.worktreePending === true) return 'no'
    // A finalized DSH run's branch belongs to the checkout the host created, and
    // that checkout is named by `state.worktree.path` and NOWHERE ELSE.
    //
    // The fallback to `run.json.workspace` that used to live here made this check
    // and `probeGuardRunRoot.materialize` (what `anchor.start` really reads) two
    // different truths: a damaged ledger (`state === null`) answered green from
    // the record while `anchor.start` refused with "the run worktree directory is
    // missing" / "supervisor run is missing". A missing/unreadable path here is
    // therefore `'damaged'`, never a reusable run.
    const checkout = state?.worktree.path
    if (typeof checkout !== 'string' || checkout === '') return 'damaged'
    // `stat` FOLLOWS symlinks, so "the directory exists" is not yet "this is still
    // the run's checkout": a link to an arbitrary directory (a scratch dir, a
    // foreign project) satisfied it, and so did a link to another repository's
    // checkout — `.git` exists there too. A DSH checkout lives in the pool
    // (`.agents/worktrees`), which is a different root than the source repository,
    // so the boundary is NOT equality with an anchor; what has to be proven is
    // that the resolved target is a git checkout of THIS run's repository.
    //
    // `checkoutUsability` is the one predicate three call sites share (here,
    // `anchor.start` and the session controller's Step 4 reuse test). Two
    // different verdicts for one damaged directory was the defect: the pre-flight
    // promised a dispatch the start then refused.
    //
    // The fallback owner is `ownerCwd`, never `cwd` (R7 P1, pre-flight side). A
    // ledger that lost `sourceWorkspace` used to fall back to the session's current
    // directory — and for a LIVE run that directory IS the checkout, so
    // `checkoutUsability(cwd, checkout)` compared one directory with itself and
    // answered `'ok'` for a checkout retargeted at ANY repository. `ownerCwd` is
    // the header: the one directory a run never moves away from.
    const usability = await checkoutUsability(meta.sourceWorkspace ?? ownerCwd, checkout)
    if (usability === 'foreign') return 'foreign'
    return usability === 'ok' ? 'own' : 'gone'
  }
  // A plugin run's branch belongs to its checkout, so that checkout has to still
  // exist AND be this repository's own `<cwd>/.guard/worktrees/<runId>`.
  if (state?.worktree.enabled !== true) return 'no'
  const checkout = state.worktree.path
  if (checkout === undefined) return 'no'
  // The SAME anchored boundary `anchorStart`, `carrier.plan` and
  // `probeGuardRunRoot` enforce, and for the same reason: when `.guard` itself is
  // a symlink into another repository, a `realpath`-aware comparison resolves
  // BOTH sides into that repository and proves only that the foreign checkout
  // equals itself. So the candidate is resolved and then compared as a STRING
  // against the anchored expectation, which keeps `.guard` an actual directory of
  // THIS checkout.
  //
  // That anchor is built from `ownerCwd`, NOT from `cwd`: the plugin layout puts
  // the checkout under the PROJECT, and a live worktree run has already moved the
  // session into the checkout itself, where `<cwd>/.guard/worktrees/<runId>` names
  // no project at all (it is `<checkout>/.guard/worktrees/<runId>`, ordinarily
  // nothing). The owner is the project root, so it is the only base the expectation
  // may be built from.
  let anchor: string
  try {
    anchor = join(await realpath(ownerCwd), '.guard', 'worktrees', runId)
  } catch {
    // This repository cannot even be resolved: nothing is provable.
    return 'no'
  }
  let resolved: string | null = null
  try { resolved = await realpath(checkout) } catch { resolved = null }
  if (resolved === null) {
    // The recorded path cannot be resolved: either it is another repository's
    // spelling (not this run), or this run's own checkout was removed. Only the
    // anchored spellings can tell those apart, and only the second one is repairable.
    //
    // EVERY spelling of "this run's checkout" counts. `anchor` is built from
    // `realpath(ownerCwd)` while a ledger records whichever spelling its own `cwd`
    // had (macOS: `/private/var/…` vs `/var/…`), and a caller may name the same
    // project through a symlink while the ledger recorded the alias. Comparing only
    // the anchored one made a REMOVED checkout answer "this branch belongs to
    // another run" — the one diagnosis that hides the repair (restore the directory)
    // behind a wrong one (refresh the runId).
    const spellings = await guardCheckoutSpellings([ownerCwd, cwd], runId)
    return spellings.has(checkout) ? 'gone' : 'no'
  }
  if (resolved !== anchor) return 'no'
  return await isDirectoryPath(checkout) ? 'own' : 'gone'
}

/**
 * Whether `guard/<runId>` is the branch of the PENDING run this dialog is about.
 *
 * The ledger must really belong to `cwd`: plugin data is one directory shared by
 * every project, so a run of another repository with the same id is not evidence
 * for this one (passing `workspace` is what makes that check exist at all).
 *
 * `'gone'` wins over `'no'` but never over `'own'`: one ledger proving the
 * checkout was removed is enough to explain the red light, and a green light is
 * only reported when some ledger really owns the branch. `'damaged'` sits below
 * `'gone'`: "the checkout is gone" is the more concrete diagnosis (it names a
 * directory to restore), while "the ledger cannot say where the checkout is"
 * still beats "somebody else owns this branch", which is provably false.
 *
 * `cwd` is the directory being EVALUATED (it may already be the run's own
 * checkout, because a live worktree run moves its session there); `ownerCwd` is
 * the session's source project. Every question of the form "is this run's?"
 * therefore asks `ownerCwd`, while every question of the form "can the ledger be
 * found from here?" keeps asking `cwd` — the ledger records the checkout it works
 * in, so it is only reachable from the directory the session is really in.
 */
async function ownPendingBranchOf(
  ctx: Context,
  cwd: string,
  runId: string,
  ownerCwd: string,
): Promise<PendingBranchOwnership> {
  const home = dshHomeOf(ctx)
  // A box, not a `let`: the probe helper below assigns it, and a captured
  // primitive would be narrowed to "never true" by the flow analysis.
  const seen = { foreign: false, gone: false, damaged: false }
  /**
   * The best answer below `'own'`, in the documented priority order: a checkout
   * replaced by another repository is the most serious finding, a removed
   * checkout is named concretely, and a damaged ledger is still better than
   * blaming another run for this branch.
   */
  const laterAnswerOf = (): PendingBranchOwnership =>
    seen.foreign ? 'foreign' : seen.gone ? 'gone' : seen.damaged ? 'damaged' : 'no'
  const handle = (ownership: PendingBranchOwnership): PendingBranchOwnership | null => {
    if (ownership === 'own') return 'own'
    if (ownership === 'foreign') seen.foreign = true
    if (ownership === 'gone') seen.gone = true
    if (ownership === 'damaged') seen.damaged = true
    return null
  }
  // ① The project-side layouts: plugin data, `.guard/runs` and `docs/guard` of
  // this repository. `workspace` is REQUIRED — without it `ownedBy` accepts any
  // run of the shared plugin-data directory.
  const projectSide = await locateRunRoot({ cwd, runId, home, workspace: cwd })
  if (projectSide !== null) {
    const own = handle(await ledgerOwnsPendingBranch(projectSide.root, cwd, runId, ownerCwd))
    if (own !== null) return own
  }
  // ①b A run whose ledger has ALREADY been finalized lives in shared plugin data
  // with `workspace = <the host's checkout>`, so the lookup above cannot own it
  // from the source project — only `sourceWorkspace` still names this repository
  // (the same field `probeGuardRunRoot` 1b reads). Without this, the crash window
  // 「Step 5 finalized, Step 6 wrote `setup-failed`」 makes the source project
  // answer "this branch belongs to another run" for its own run's branch.
  if (home !== null) {
    const pluginRoot = pluginDataRunRoot(home, runId)
    const read = await metaAt(pluginRoot)
    if (read.ok && read.meta !== null
      && read.meta.worktreeMode === 'dsh'
      && read.meta.worktreePending !== true
      // The "this repository" side is `ownerCwd`: `cwd` may already BE the
      // checkout, and a checkout is never inside the project it was created from
      // (the DSH pool lives outside the source repository). Asking `cwd` here
      // therefore answered `false` exactly for the live run this block exists for.
      && await withinRepository(ownerCwd, read.meta.sourceWorkspace ?? '')) {
      const own = handle(await ledgerOwnsPendingBranch(pluginRoot, cwd, runId, ownerCwd))
      if (own !== null) return own
    }
  }
  // ①c A plugin run's ledger lives OUTSIDE its checkout (plugin data), so it
  // outlives the checkout's removal — but the record then names a path that no
  // longer resolves, and `locateRunRoot` cannot own it any more (`ownedBy` needs a
  // resolvable record). Without this block the two-spelling rule above is
  // unreachable in the MOST COMMON shape and the red light keeps saying "another
  // run owns this branch" for damage the human can undo.
  //
  // Only a repair answer is taken from here, never `'own'`: a ledger whose recorded
  // checkout is one of the spellings of `<project>/.guard/worktrees/<runId>` proves
  // this run belongs to this repository, and `ledgerOwnsPendingBranch` still
  // enforces the anchored boundary. So this can only SHARPEN a red light — it can
  // never turn one green.
  if (home !== null) {
    const pluginRoot = pluginDataRunRoot(home, runId)
    const read = await metaAt(pluginRoot)
    const recorded = read.ok && read.meta !== null ? read.meta.workspace : undefined
    // Both names of this project, each in its recorded and resolved spelling: the
    // header (`ownerCwd`) and the directory being evaluated (`cwd`), which a caller
    // may have spelled through a symlink the ledger also used.
    const spellings = await guardCheckoutSpellings([ownerCwd, cwd], runId)
    if (read.ok && read.meta !== null && read.meta.worktreeMode !== 'dsh'
      && typeof recorded === 'string' && recorded !== ''
      && spellings.has(recorded)) {
      // Only `'gone'` can come back from here: this branch is the PLUGIN layout
      // (`state.worktree.enabled === true` with a recorded path), and that path
      // has exactly three possible answers — `own`, `gone` and `no`. `'foreign'`
      // and `'damaged'` are DSH-ledger answers (they need a `tasks.json`-backed
      // `state`), so handling them here would be dead code that reads like a live
      // repair.
      const repair = await ledgerOwnsPendingBranch(pluginRoot, cwd, runId, ownerCwd)
      if (repair === 'gone') handle(repair)
    }
  }
  // ② A ledger that lives INSIDE this repository's own checkout (a plugin run
  // works in `<project>/.guard/worktrees/<runId>`, so its ledger may sit there).
  // The boundary is the same one `anchorStart` enforces: the resolved candidate
  // must be exactly `<resolved worktrees root>/<runId>`, with a real `.git`.
  //
  // Both the expectation and the anchor are built from `ownerCwd`: the checkout is
  // `<project>/.guard/worktrees/<runId>`, and `cwd` may already BE that checkout.
  const worktreesRoot = join(ownerCwd, '.guard', 'worktrees')
  const checkout = join(worktreesRoot, runId)
  try {
    // Same anchor as `probeGuardRunRoot` / `anchorStart`: the SOURCE repository's
    // own realpath. Resolving the worktrees root first is the symlinked-parent
    // escape in its purest form — a foreign checkout that equals itself.
    const anchor = join(await realpath(ownerCwd), '.guard', 'worktrees', runId)
    const resolvedCheckout = await realpath(checkout)
    if (resolvedCheckout !== anchor) return laterAnswerOf()
    await access(join(resolvedCheckout, '.git'))
    for (const owner of new Set([resolvedCheckout, checkout])) {
      const located = await locateRunRoot({ cwd: owner, runId, home, workspace: owner })
      if (located === null) continue
      const own = handle(await ledgerOwnsPendingBranch(located.root, cwd, runId, ownerCwd))
      if (own !== null) return own
    }
  } catch {
    // No checkout of that id in this repository: nothing to prove.
  }
  return laterAnswerOf()
}

/**
 * The seventh preflight check: what the isolated-worktree option would do.
 *
 * The order is the contract (`docs/23` §M3-2) and is not negotiable: a red light
 * must win over the green one, because "the base branch is gone" is precisely the
 * failure the human must see before the dispatch, not after the worktree step.
 * Everything here is a read: no directory, no ref, no exclude line.
 *
 * `cwd` is the directory the session works in TODAY; `ownerCwd` is the project it
 * belongs to. They differ exactly for a live worktree run (`control.start` moved
 * the session into its own checkout), and the ownership question has to be asked
 * with `ownerCwd` — see `ledgerOwnsPendingBranch`.
 *
 * The BRANCH questions below are ownership questions too, and they are asked with
 * `ownerCwd` for the same reason (P1-2): `guard/<runId>` and the chosen base branch
 * are refs of the SOURCE repository. Probing them in `cwd` made a damaged checkout
 * answer for git: when the live session's directory had been replaced by an empty
 * directory (or by a checkout of another repository, which has no `dev`), the base
 * branch was reported missing BEFORE the run's own checkout was looked at, so the
 * diagnosis that matters — "this run's worktree directory is missing" / "replaced
 * by another repository" — was never shown; and with the checkout simply deleted,
 * `baseRefExists(cwd, runBranch)` failed and the detail claimed the branch was gone
 * as well, sending the human after a branch that is still there. Only the
 * ledger-LOCATION question keeps asking `cwd` (the record lives where the run
 * works), which is why `ownPendingBranchOf` still receives both.
 */
async function preflightWorktreeCheck(
  ctx: Context,
  cwd: string,
  request: PreflightRequest,
  ownerCwd: string,
): Promise<PreflightCheck> {
  const id = 'worktree.service'
  const title = '工作树'
  if (request.worktree !== true) {
    // Gray means "not configured, skipped" — not "passed", and it has no repair
    // to suggest because the human simply did not ask for a worktree.
    return { id, level: 'gray', title, detail: '未启用独立工作树，跳过' }
  }
  if (request.worktreeFrom !== undefined) {
    const from = request.worktreeFrom
    // The base branch is a ref of the SOURCE repository (see the doc comment).
    const usable = isSafeBaseBranchRef(from) && await baseRefExists(ownerCwd, from)
    if (!usable) {
      const facts = await repoFacts(ownerCwd)
      const names = (facts.localBranches ?? []).slice(0, 5)
      return {
        id,
        level: 'red',
        title,
        detail: '基础分支 ' + from + ' 不存在或不合法',
        fix: '可选本地分支：' + (names.length === 0 ? '（无本地分支）' : names.join(', ')),
      }
    }
  }
  if (request.runId !== undefined) {
    const runBranch = 'guard/' + request.runId
    // An id with no legal branch shape cannot collide with one; probing it would
    // only feed git a ref nobody could have created.
    if (isSafeBaseBranchRef(runBranch)) {
      // Also a ref of the SOURCE repository, never of the (possibly damaged) cwd.
      const branchExists = await baseRefExists(ownerCwd, runBranch)
      // The ownership probe is NOT gated on the branch (R6 P2-A). "Somebody deleted
      // `guard/<runId>`" says nothing about the checkout this run promised: after
      // `git worktree remove <checkout> && git branch -D guard/<runId>` the branch
      // gate used to skip this whole block and answer the native-pool GREEN, which
      // `anchor.start` then refused with "the run worktree directory is missing" /
      // "belongs to another repository". The question "does a ledger of THIS
      // repository own this id" has to be asked either way; only the collision
      // wording depends on whether the branch is still there.
      //
      // Cost is unchanged for the common answer: `ownPendingBranchOf` returns `'no'`
      // for an unknown id or another repository's ledger by reading files only — it
      // reaches `checkoutUsability` (the one `rev-parse --git-common-dir` spawner
      // here) exclusively for a DSH ledger that really names this repository. `⑪c`
      // asserts that zero identity probes happen for a fresh runId.
      //
      // A branch that belongs to THIS run is not a collision: `guard.prepare`
      // already created `guard/<runId>` (a plugin-mode run ALWAYS has it), so
      // reporting "already exists" red would block the human for doing exactly
      // what the dialog asked. Ownership alone is NOT enough (P1-1): the ledger
      // must name THIS workspace, the run must still be pending, and its mode
      // must not promise a checkout `control.start` cannot create.
      const ownership = await ownPendingBranchOf(ctx, cwd, request.runId, ownerCwd)
      // The run IS this one, but the checkout it promised is gone: `anchor.start`
      // refuses that outright, so the pre-flight must not promise a dispatch the
      // human cannot perform. Naming the missing directory (and the repair) is the
      // difference between "refresh the runId" and something actionable.
      if (ownership === 'gone') {
        return {
          id,
          level: 'red',
          title,
          // Both losses are named. "The directory is missing" is still the repair,
          // but when the branch went with it the human must not go looking for a
          // branch that no longer exists — and `worktrees.create` is not blocked by
          // it either, so saying it "仍在" would be a second small lie.
          detail: branchExists
            ? '本 run 的工作树目录已缺失，但分支 ' + runBranch + ' 仍在'
            : '本 run 的工作树目录已缺失（分支 ' + runBranch + ' 也已不在本仓）',
          fix: '恢复该工作树目录后重试，或归档/删除这个运行后重新生成 runId',
        }
      }
      // The recorded path is a real git checkout, but of ANOTHER repository: the
      // link was retargeted. `anchor.start` refuses that outright, so a green light
      // here was a promise it could not keep, and "directory missing" would send
      // the human looking for a directory that is present. Say what really
      // happened, and name the repair that puts the ORIGINAL checkout back.
      if (ownership === 'foreign') {
        return {
          id,
          level: 'red',
          title,
          detail: '本 run 的工作树已被替换成另一个仓库的检出，请恢复原检出',
          fix: '把该路径恢复为本仓的工作树，或归档该运行后重新生成 runId',
        }
      }
      // The ledger itself is damaged: `tasks.json` is missing, or it never recorded
      // where the run works. `anchor.start` reads ONLY `state.worktree.path`, so
      // promising a dispatch here was a green light for a start that must fail.
      //
      // The repair has to be one a human can actually perform. Re-preparing the
      // same run id is NOT: from the source session `guard.prepare` answers "run
      // already exists for another workspace" (the ledger now names the checkout),
      // and from inside the checkout it writes `worktreePending: true` again with
      // no public RPC left to finalize it — after which this very check answers
      // `'no'` and `control.start` collides with WORKTREE_ALREADY_EXISTS. So the
      // advice names the two things that really work: restore the ledger file, or
      // archive the run and mint a new id.
      if (ownership === 'damaged') {
        return {
          id,
          level: 'red',
          title,
          detail: '该运行的台账已损坏（tasks.json 缺失或没有记录检出路径），本次不能复用它',
          fix: '恢复该运行的 tasks.json（从备份/state.jsonl 重建），或归档/删除这个运行后用新的 runId 重新准备',
        }
      }
      // Only a branch that is really there can be "occupied by another run". With
      // no branch at all the normal new-run path continues below (green with the
      // native service, yellow without it) — `'no'` means "no ledger here", not
      // "somebody else has it".
      if (ownership !== 'own' && branchExists) {
        return {
          id,
          level: 'red',
          title,
          detail: '分支 ' + runBranch + ' 已被别的运行占用，请刷新 runId',
          fix: '重新生成 runId',
        }
      }
      // The run IS this one and its checkout is still usable, but the branch the
      // run promised is gone: `guard.merge.preview`, the merge and every
      // checkpoint read `guard/<runId>`, so the "isolated branch" promise is
      // already broken. It is NOT red — the checkout is intact, so the run can
      // go on in it — but a green light would hide a run that can never be
      // merged as its own branch, which is exactly what the human must hear
      // before the dispatch, not after it. `'own'` proves the checkout, never
      // the branch, so the branch is the one thing this answer has to add.
      if (ownership === 'own' && !branchExists) {
        return {
          id,
          level: 'yellow',
          title,
          detail: '本 run 的工作树分支 ' + runBranch + ' 已不在本仓；该运行仍可在现有检出里继续，但无法作为隔离分支合并，请恢复该分支或归档后用新 runId 重新准备',
          fix: '恢复分支：git branch ' + runBranch + ' <该运行记录的 baseCommit 或最近提交>',
        }
      }
    }
  }
  if (dshWorktreeServiceOf(ctx) !== undefined && dshHomeOf(ctx) !== null) {
    return {
      id,
      level: 'green',
      title,
      detail: '将使用 DSH 原生工作树池（.agents/worktrees，归档自动回收）',
    }
  }
  // An L1 rule session cannot use the compatibility layout at all: it owns no run
  // ledger, so there is nothing to mount inside `.guard/worktrees/<runId>` and the
  // host refuses the start. Promising the fallback here would be the yellow light
  // of a dead option — this tier needs the service, so say so.
  if (request.guardTier === 'side-eval') {
    return {
      id,
      level: 'red',
      title,
      detail: 'L1 规则会话需要 DSH 原生工作树服务；当前宿主不可用',
      fix: '在 profile 中启用 @deepseek-ai/dsh-experimental-worktree，或取消工作树选项',
    }
  }
  return {
    id,
    level: 'yellow',
    title,
    detail: '未发现 DSH 工作树服务：将回落到插件内置 .guard/worktrees（无归档自动回收）',
    fix: '在 profile 中启用 @deepseek-ai/dsh-experimental-worktree',
  }
}

/**
 * guard.preflight — the whole pre-flight list in ONE read-only call.
 *
 * The op is a DIAGNOSTIC: red lights are reported inside checks, never as an
 * RPC failure (ok stays true). Illegal parameters are different — those are a
 * structured redline/bad-request.
 */
const guardPreflight: RedlineOpHandler = async ({ ctx, call }) => {
  const startedAt = Date.now()
  const parsed = preflightRequestOf(call)
  if (!parsed.ok) return fail(REDLINE_ERROR.badRequest, parsed.message)
  const agents = ctx.get('agents') as {
    get?(id: string): { readonly session?: { readonly header?: { readonly cwd?: string } } } | undefined
  } | undefined
  const sessionId = sessionIdOf(call)
  const agent = sessionId === null ? undefined : agents?.get?.(sessionId)
  const headerCwd = agent?.session?.header?.cwd
  let cwd = parsed.value.cwd
  if (cwd === undefined) {
    if (sessionId === null) {
      return fail(REDLINE_ERROR.badRequest, 'preflight needs a workspace: pass cwd or a live sessionId')
    }
    if (agent === undefined || headerCwd === undefined) {
      return fail(REDLINE_ERROR.notLive, 'the source session is not live; pass cwd explicitly')
    }
    cwd = effectiveCwdOf(ctx, agent.session, headerCwd)
  }
  /**
   * The repository that OWNS this run is the session's source project, and the
   * header is its one name that never moves: `cwd` above may already BE the run's
   * checkout, because `control.start` moves the session's working directory there
   * (`effectiveCwdOf` reports that movement). Handing `cwd` down as the owner was
   * the defect (R7 P1, pre-flight side): with `run.json.sourceWorkspace` missing
   * (an old ledger, a hand edit) `ledgerOwnsPendingBranch` falls back to the owner,
   * and `checkoutUsability(cwd, checkout)` then compares one directory with ITSELF
   * — answering `'ok'` for a checkout retargeted at ANY repository, so the
   * pre-flight promised a dispatch `anchor.start` refuses.
   *
   * The trade-off, deliberately: a caller that passes `cwd` and names no session
   * has already named the project it is asking about, and with no header there is
   * no better answer than that `cwd` — it becomes the owner. That keeps every
   * historical cwd-only call byte for byte; only the session shape gains the header.
   */
  const ownerCwd = headerCwd ?? cwd
  const request = parsed.value
  const checks = await Promise.all([
    preflightModelCheck(ctx, 'models.evaluator', '评估模型', request.evaluator),
    preflightModelCheck(ctx, 'models.evaluator-fallback', '评估回退模型', request.evaluatorFallback),
    preflightProbeCheck(cwd, request.probes),
    preflightScopeCheck(cwd, request.tasks),
    // Read-only git probes only (`rev-parse --verify`, `for-each-ref`): the whole
    // list stays side-effect free, which is what makes concurrent calls safe.
    preflightWorktreeCheck(ctx, cwd, request, ownerCwd),
  ])
  checks.push(preflightVisualRule(request), preflightEvaluatorFallbackRule(request))
  const report: PreflightReport = {
    ok: true,
    checks,
    elapsedMs: Math.max(0, Date.now() - startedAt),
  }
  return redlineOk(report)
}

// ── M4 · guard.merge.preview / guard.merge.apply ───────────────────────────
//
// 人工确认的本地合并（`docs/23` §M4 / §4.5）：**只由人点确认触发**，绝不注册成模型
// 工具，也绝不在任务完成时自动执行。预览是只读诊断，执行在会话锁内重验一次。

interface MergeRunTarget {
  readonly runRoot: string
  readonly runCwd: string
  /**
   * The SOURCE project that owns the run, resolved once by
   * {@link mergeRunTargetOf} and handed to the engine.
   *
   * The engine used to derive every repository fact from `runCwd`, which for a
   * live run is the checkout the session was moved into. That answer is not the
   * project (R7 P1): a checkout retargeted at another repository made the preview
   * describe THAT repository while the card claimed to describe this run's.
   */
  readonly ownerCwd: string
}

type MergeTargetProbe =
  | { readonly ok: true; readonly value: MergeRunTarget }
  | { readonly ok: false; readonly envelope: RedlineEnvelope<never> }

/**
 * Resolve the run a merge may touch, and prove the caller owns it.
 *
 * Shared by the read-only preview and the write so both refuse for exactly the
 * same reasons: an unowned run, a missing ledger, or a worktree directory the
 * host has already archived away (a merge from a vanished checkout would land on
 * commits nobody reviewed).
 */
async function mergeRunTargetOf(ctx: Context, sessionId: string, runId: string): Promise<MergeTargetProbe> {
  const agents = ctx.get('agents') as { get?(id: string): SupervisorAgent | undefined } | undefined
  const agent = agents?.get?.(sessionId)
  const headerCwd = agent?.session?.header?.cwd
  if (agent === undefined || headerCwd === undefined) {
    return { ok: false, envelope: fail(REDLINE_ERROR.notLive) }
  }
  const sourceCwd = effectiveCwdOf(ctx, agent.session, headerCwd)
  const probed = await probeGuardRunRoot(ctx, sessionId, sourceCwd, runId, dshHomeOf(ctx), { includeOwnedCheckout: true })
  if (!probed.ok) return { ok: false, envelope: fail(REDLINE_ERROR.badRequest, probed.message) }
  const owner = await ownershipGate(new GuardStore(probed.root), sessionId)
  if (owner !== null) return { ok: false, envelope: owner }
  const recorded = probed.state?.worktree.path
  const runCwd = typeof recorded === 'string' && recorded !== ''
    ? recorded
    : probed.path ?? sourceCwd
  // A merge rewrites the TARGET branch of the repository this checkout belongs to,
  // so "the directory is there" is not the question — "is it still a checkout of
  // THIS run's repository" is (R6 P2-B). `stat` follows symlinks, so a run checkout
  // retargeted at another repository that happens to carry the same `guard/<runId>`
  // and the same target branch passed the old test and the preview/applied merge
  // then resolved its refs in the FOREIGN repository.
  //
  // The owner is the run's own repository: `sourceWorkspace` is the field
  // `finalizeDshWorktreeRun` froze (the source project is the fallback for a ledger
  // that never recorded one), and a plugin run always works in the source project.
  //
  // The fallback is the HEADER directory, never `sourceCwd`. A LIVE run has
  // already been moved into its checkout (`control.start` does that through the
  // host working-directory service), so `sourceCwd` there IS `runCwd` — and
  // `checkoutUsability(runCwd, runCwd)` compares one directory with itself and
  // answers `'ok'` for a checkout retargeted at ANY repository. That is exactly
  // the cross-repository hole this guard exists to close (R7 P1). The header
  // keeps the original project for the life of the session and is the only
  // directory a run never moves away from (R7 P1).
  const ownerCwd = probed.meta.worktreeMode === 'dsh'
    ? (probed.meta.sourceWorkspace ?? headerCwd)
    : headerCwd
  const usability = await checkoutUsability(ownerCwd, runCwd)
  if (usability === 'missing') {
    return { ok: false, envelope: fail(REDLINE_ERROR.badRequest, 'the run worktree is missing; nothing can be merged') }
  }
  // A real checkout of another repository: the repair is to put the run's own
  // checkout back, and until then NO merge may touch either repository. Decided
  // before the first write of the merge engine (the recorder spec asserts zero).
  if (usability === 'foreign') {
    return {
      ok: false,
      envelope: fail(REDLINE_ERROR.badRequest, 'the run worktree belongs to another repository; nothing can be merged'),
    }
  }
  return { ok: true, value: { runRoot: probed.root, runCwd, ownerCwd } }
}

/** `targetBranch` of one merge call, or a structured refusal. */
function mergeTargetBranchOf(call: RedlineCall): string | null {
  const raw = typeof call.targetBranch === 'string' ? call.targetBranch.trim() : ''
  return raw === '' ? null : raw
}

/** Read-only merge preview: one merge-tree probe, zero writes. */
const previewMergedRun: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const gate = await anchorGate(ctx, sessionId)
  if (gate !== null) return gate
  const runId = typeof call.runId === 'string' ? call.runId.trim() : ''
  if (!isSafeRunId(runId)) return fail(REDLINE_ERROR.badRequest)
  const targetBranch = mergeTargetBranchOf(call)
  if (targetBranch === null) return fail(REDLINE_ERROR.badRequest, 'targetBranch must be a non-empty branch name')
  const target = await mergeRunTargetOf(ctx, sessionId, runId)
  if (!target.ok) return target.envelope
  return redlineOk(await previewRunMerge({
    runRoot: target.value.runRoot,
    runCwd: target.value.runCwd,
    ownerCwd: target.value.ownerCwd,
    runId,
    targetBranch,
  }))
}

/** The only confirmation word `guard.merge.apply` accepts. */
const MERGE_CONFIRMATION: string = 'merge'

/**
 * The one sentence a refused merge answers with, structured details included.
 *
 * `fail()` carries a code and a message and nothing else, and the envelope shape
 * is frozen (`docs/02` §5.1): so the conflict list, the dirty list and the
 * reason code ride INSIDE the message. A card that cannot say which file
 * conflicts is a card the human cannot act on.
 */
function mergeFailureMessageOf(outcome: {
  readonly reasonCode: string
  readonly message: string
  readonly conflictFiles?: readonly string[]
  readonly dirtyFiles?: readonly string[]
}): string {
  const parts = [outcome.message + '（' + outcome.reasonCode + '）']
  if (outcome.conflictFiles !== undefined && outcome.conflictFiles.length > 0) {
    parts.push('冲突：' + outcome.conflictFiles.join(', '))
  }
  if (outcome.dirtyFiles !== undefined && outcome.dirtyFiles.length > 0) {
    parts.push('脏文件：' + outcome.dirtyFiles.join(', '))
  }
  return parts.join('；')
}

/**
 * Perform the merge a human confirmed.
 *
 * Two refusals happen before ANY git process can be started: a missing
 * `confirm:'merge'` and an empty `mergeToken`. That order is the whole point of
 * the card (matrix row 8) — a call that only forgot the confirmation must be
 * unable to rewrite a branch.
 *
 * The repository lock is NOT taken here: `applyRunMerge` owns
 * `withRepoMergeLock`, and nesting two repo locks would deadlock the second
 * tab instead of serializing it.
 */
const applyMergedRun: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  if (call.confirm !== MERGE_CONFIRMATION) {
    return fail(REDLINE_ERROR.badRequest, 'merge needs an explicit confirmation')
  }
  const mergeToken = typeof call.mergeToken === 'string' ? call.mergeToken.trim() : ''
  if (mergeToken === '') return fail(REDLINE_ERROR.badRequest, 'merge needs a preview token')
  const runId = typeof call.runId === 'string' ? call.runId.trim() : ''
  if (!isSafeRunId(runId)) return fail(REDLINE_ERROR.badRequest)
  const targetBranch = mergeTargetBranchOf(call)
  if (targetBranch === null) return fail(REDLINE_ERROR.badRequest, 'targetBranch must be a non-empty branch name')
  const gate = await anchorGate(ctx, sessionId)
  if (gate !== null) return gate
  const target = await mergeRunTargetOf(ctx, sessionId, runId)
  if (!target.ok) return target.envelope
  return await withSessionLock(sessionId, async () => {
    // Queued behind other writes for this session: a new turn may have opened
    // while this call waited, and a merge must land on a turn boundary.
    const inside = await anchorGate(ctx, sessionId)
    if (inside !== null) return inside
    const outcome = await applyRunMerge({
      runRoot: target.value.runRoot,
      runCwd: target.value.runCwd,
      ownerCwd: target.value.ownerCwd,
      runId,
      targetBranch,
      mergeToken,
      confirm: 'merge',
    })
    if (!outcome.ok) {
      const message = mergeFailureMessageOf(outcome)
      // `conflict` / `token-mismatch` mean "the pair you reviewed is not the pair
      // on disk any more": the repair is to preview again, never to retry the
      // same call. Everything else is an illegal or unfinished state.
      return outcome.reasonCode === 'conflict' || outcome.reasonCode === 'token-mismatch'
        ? fail(REDLINE_ERROR.conflict, message)
        : fail(REDLINE_ERROR.badRequest, message)
    }
    return redlineOk({
      mergeSha: outcome.mergeSha,
      sourceBranch: outcome.sourceBranch,
      targetBranch: outcome.targetBranch,
      ...(outcome.targetWorktreePath === undefined ? {} : { targetWorktreePath: outcome.targetWorktreePath }),
      preview: outcome.preview,
    })
  })
}

/** Read-only supervisor summary for one session (null when it has no run). */
const readSupervisor: RedlineOpHandler = async ({ ctx, call }) => {
  const sessionId = sessionIdOf(call)
  if (sessionId === null) return fail(REDLINE_ERROR.badRequest)
  const agents = ctx.get('agents') as { get?(id: string): { readonly session?: { readonly header?: { readonly cwd?: string } } } | undefined } | undefined
  const agent = agents?.get?.(sessionId)
  const headerCwd = agent?.session?.header?.cwd
  if (agent !== undefined && headerCwd !== undefined) {
    // Read the run where it actually works: a supervisor worktree run keeps its
    // header on the source project, so the header alone answers "no run".
    //
    // The header is ALSO the run's owner: a plugin-mode run records its checkout
    // as its workspace and proves no `sourceWorkspace`, so a summary that is not
    // told the project asks the checkout about itself and answers `'ok'` for a
    // checkout replaced by another repository.
    const summary = await findSupervisorRun(
      effectiveCwdOf(ctx, agent.session, headerCwd),
      sessionId,
      dshHomeOf(ctx),
      headerCwd,
    )
    const hostGoal = hostGoalOf(ctx, agent)
    if (summary === null) {
      // No L2 ledger, but an L1 rule session still has something to show: its
      // frozen card names the branch it runs in, which is the ONLY worktree fact
      // the contract lets an L1 card render (`docs/23` §4.6-2 item 2). Without
      // this the badge never appeared at all, because L1 has no `runs/` entry.
      const l1 = await l1SummaryOf(ctx, sessionId)
      // NO `hostGoal` here, deliberately. An L1 rule session owns no run that a
      // host goal could drive: attaching the surrounding session's goal made
      // `hostStopped` true (a paused / round-limited / completed `/goal`), which
      // the card reads as "继续运行" — and that button posts `guard.continue`
      // with `runId: 'l1:…'`, which `isSafeRunId` rejects. L2 only.
      return redlineOk(l1 === null ? null : { ...l1, agentLive: true })
    }
    return redlineOk({ ...summary, agentLive: true, ...(hostGoal === undefined ? {} : { hostGoal }) })
  }
  // The agent is gone (tab closed, or the process restarted and has not
  // re-attached this session yet). The run may still be on disk: answering
  // `notLive` here made the whole card vanish with no explanation, which reads
  // as "my run disappeared" even though the ledger was intact. Read the
  // remembered mount instead and mark the card read-only.
  const remembered = await recallSupervisorRun(supervisorIndexDirOf(ctx), sessionId)
  // `remembered.cwd` is where the session worked when it was mounted, so it is
  // also the best owner a session with no live agent can offer: it is the
  // source project for every run and the checkout only for the plugin layout,
  // which is exactly the answer this call had before the owner was named at all.
  const summary = remembered === null
    ? null
    : await findSupervisorRun(remembered.cwd, sessionId, dshHomeOf(ctx), remembered.cwd)
  if (summary === null) {
    // No readable L2 mount — but a plugin-minted L1 rule session keeps its card
    // in plugin data and owns no `runs/` entry, so a process restart (or a tab
    // closed before re-attach) must not erase a card that is still on disk. The
    // card is read-only, and it says so.
    const l1 = await l1SummaryOf(ctx, sessionId, { agentLive: false })
    return l1 === null ? fail(REDLINE_ERROR.notLive) : redlineOk(l1)
  }
  return redlineOk({ ...summary, agentLive: false })
}

/**
 * The read-only summary of an L1 rule session, or `null` when it owns no card.
 *
 * It reports ONLY what an L1 conversation really is: the frozen goal, the branch
 * it runs in, and the `side-eval` tier. Every L2 field (tasks, phase, merge
 * targets, merge record) is either a neutral default or absent — inventing them
 * would let the card offer actions this session can never perform.
 *
 * `runId` is a labelled pseudo id rather than `''`: the client's
 * `supervisorSummaryOf` treats an empty `runId` as an unreadable answer, and a
 * card that silently disappears is worse than a card that names its tier. The
 * `l1:` prefix makes it impossible to mistake for a real run directory.
 */
async function l1SummaryOf(
  ctx: Context,
  sessionId: string,
  options: { readonly agentLive?: boolean } = {},
): Promise<SupervisorStatusSummary | null> {
  // Only a session THIS plugin minted can own an anchor card, so an ordinary
  // conversation pays for no lookup at all.
  if (!isPluginMintedSessionId(sessionId)) return null
  let card: Awaited<ReturnType<ReturnType<typeof createRedlineAnchorStore>['read']>>
  try {
    const serviceOf = (name: string): unknown => (ctx.get as (key: string) => unknown)(name)
    card = await createRedlineAnchorStore({ get: serviceOf }).read(sessionId)
  } catch {
    // No harness home / a damaged card: nothing durable to show.
    return null
  }
  if (card === null) return null
  // An L1 rule card names the checkout it runs in; once that directory is no
  // longer a usable checkout OF THIS REPOSITORY, the card must SAY so instead of
  // offering merge/rollback on a vanished or swapped tree. `isDirectoryPath` only
  // answers "the path exists" and `stat` follows symlinks, so a path retargeted
  // at ANOTHER repository answered "present" forever — the same defect class L2
  // already closed with `checkoutUsability` (`worktreeMissingOf`), and one card
  // must not give two answers for one broken checkout.
  //
  // The owner has to come from the card: L1 has no `run.json`, so `repositoryRoot`
  // is the only proof that the checkout is ours. An older card records none, and
  // then nothing can be proven — keep the historical existence question there
  // rather than guessing an owner (which would report every legacy card missing).
  const owner = card.repositoryRoot
  const worktreeMissing = card.worktreeBranch === undefined
    ? false
    : owner === undefined || owner === ''
      ? !(await isDirectoryPath(card.cwd))
      : await checkoutUsability(owner, card.cwd) !== 'ok'
  return {
    runId: `l1:${sessionId.slice(-8)}`,
    phase: 'ready',
    // A live rule session is running, not "completed 0/0": every L2 field below
    // is a neutral default and the card renders the tasks the summary names —
    // none. `mergeSectionOf` still keeps the merge area away by tier AND by the
    // `l1:` id, so the status change opens no L2 action.
    status: 'active',
    goal: card.goal,
    parallel: 1,
    enforcement: 'warn-only',
    done: 0,
    total: 0,
    tasks: [],
    pendingRequests: 0,
    updatedAt: card.updatedAt,
    trajectory: [],
    guardTier: 'side-eval',
    ...(card.worktreeBranch === undefined ? {} : { worktreeBranch: card.worktreeBranch }),
    ...(worktreeMissing ? { worktreeMissing: true } : {}),
    ...(options.agentLive === undefined ? {} : { agentLive: options.agentLive }),
  }
}

/**
 * The op table. M2's entries; M3/M5 add theirs here and nowhere else.
 */
const OPS = new Map<string, RedlineOpHandler>([
  ['node.read', readRow],
  ['turnState', readTurnState],
  ['draft.list', listDrafts],
  ['draft.update', updateDraft],
  ['draft.drop', dropDraft],
  ['draft.exclude', excludeDraft],
  ['child.capacity', readCapacity],
  ['child.origins', readOrigins],
  ['child.plan', planChild],
  ['child.start', startChild],
  ['carrier.plan', planCarrier],
  ['carrier.start', startCarrier],
  ['carrier.list', readCarriers],
  ['carrier.models', readCarrierModels],
  ['anchor.plan', anchorPlan],
  ['anchor.start', anchorStart],
  ['guard.repo', readGuardRepo],
  ['guard.prepare', guardPrepare],
  ['guard.preflight', guardPreflight],
  ['guard.merge.preview', previewMergedRun],
  ['guard.merge.apply', applyMergedRun],
  ['guard.supervisor', readSupervisor],
  ['guard.continue', resumeSupervisor],
  ['guard.switch', switchSupervisorModel],
  ['guard.rollback', guardRollback],
])

/**
 * 体检的三个 op（`docs/20` C07/C10）：只读 `diagnostic.read` + 本地写
 * `diagnostic.decide` / `diagnostic.clear`。表由 `redline-diagnostic-ops.ts` 拥有，
 * 这里只接线 —— **不新增 route、不新增模型工具**（`docs/19` §2）。
 */
for (const [op, handler] of DIAGNOSTIC_OPS) OPS.set(op, handler)

/** One JSON reply on the channel. `no-store` matches every other plugin route. */
function reply(envelope: RedlineEnvelope<unknown>): Response {
  return Response.json(envelope, { headers: { 'cache-control': 'no-store' } })
}

/** Route one already-parsed call through the op table. */
async function dispatch(ctx: Context, call: RedlineCall): Promise<RedlineEnvelope<unknown>> {
  const handler = OPS.get(call.op)
  if (handler === undefined) {
    return redlineFailure(REDLINE_ERROR.unknownOp, `${REDLINE_ERROR_MESSAGE[REDLINE_ERROR.unknownOp]}: ${call.op}`)
  }
  try {
    return await handler({ ctx, call })
  } catch (error) {
    return redlineFailure(
      REDLINE_ERROR.internal,
      error instanceof Error ? error.message : String(error),
    )
  }
}

/**
 * Arm the channel while the `connection` service is composed. The registration's
 * own disposer rides the injected fiber.
 *
 * @param ctx - the host context the plugin was applied to.
 */
export function watchRedlineChannel(ctx: Context): void {
  ctx.inject(['connection'], (c) => {
    const connection = c.get('connection') as ConnectionHostFace | undefined
    // Bind at extraction: an unbound hand-off loses `this` on the real face.
    const register = typeof connection?.fetch?.register === 'function'
      ? connection.fetch.register.bind(connection.fetch)
      : undefined
    if (register === undefined) return

    const fetch = async (request: Request): Promise<Response> => {
      let body: unknown
      try {
        body = await request.json()
      } catch {
        return reply(redlineFailure(REDLINE_ERROR.badRequest, 'body is not JSON'))
      }
      const call = asRedlineCall(body)
      if (call === null) {
        return reply(redlineFailure(REDLINE_ERROR.badRequest, REDLINE_ERROR_MESSAGE[REDLINE_ERROR.badRequest]))
      }
      return reply(await dispatch(c, call))
    }

    c.effect(() => register({
      path: REDLINE_CHANNEL_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch,
    }), 'dsh-context-redline: redline channel route')
  })
}
