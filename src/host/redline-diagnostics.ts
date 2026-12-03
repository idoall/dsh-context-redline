/**
 * Host capture for 上下文体检 V1 (`docs/19` §4.3, `docs/20` C03/C04).
 *
 * FROZEN public surface (Lead, C12):
 *   · `captureDiagnosticInput(ctx, sessionId, options?)` → `RedlineEnvelope<DiagnosticInput>`
 *   · `runDiagnostic(ctx, sessionId, options?)`          → `RedlineEnvelope<DiagnosticReport>`
 *
 * ── Why this is a SECOND capture path, not a reuse of the carrier's ──────────
 * The carrier's `captureEventSourceSnapshot` is deliberately **strict**: one
 * unsupported media block or one unpaired tool result throws, and no migration
 * may proceed (`docs/13`). A diagnostic report has the opposite duty: it must
 * *report* that blocker as evidence and keep going, because "your context has a
 * file attachment it cannot carry" is exactly what the user opened the report to
 * find out. So this module re-implements the same durable shapes with a scan that
 * never throws, and the capture spec proves the strict capture still throws for
 * the same input (`docs/20` §4 "工具配对/媒体绕过").
 *
 * ── The three never-vs rules ────────────────────────────────────────────────
 *   · one lease: `observeSession(id, {projectionMode:'all'})`, disposed in a
 *     `finally` on success, on every refusal, and on cancellation;
 *   · full durable text: a row's body comes from the durable event blocks, never
 *     from the platform's 80-character list preview (`docs/01` F35);
 *   · unknown ≠ 0: an unavailable measurement is `null` with an explicit reason,
 *     and only capture/identity incompleteness may mark `coverage.complete:false`
 *     (`docs/19` §4.2 — a missing token estimate is NOT "the text was not checked").
 *
 * Purity: this is host code (`node:fs/promises` for OUR draft file only). No
 * model, LLM, session write, projection write, or directory creation happens
 * here — `diagnostic.read` must stay strictly side-effect free.
 */

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import {
  DIAGNOSTIC_MAX_SURFACE_EVENTS,
  DIAGNOSTIC_MAX_TEXT_BYTES,
  DIAGNOSTIC_UNKNOWN,
  diagnosticFingerprint,
  diagnosticSourceKeyOf,
  type DiagnosticBlocker,
  type DiagnosticCoverage,
  type DiagnosticEntry,
  type DiagnosticInput,
  type DiagnosticMeasurement,
  type DiagnosticReport,
  type DiagnosticSourceKey,
  type DiagnosticSourceRole,
} from '../shared/redline-diagnostics'
import { REDLINE_ERROR, REDLINE_ERROR_MESSAGE, isRedlineErrorCode } from '../shared/redline-errors'
import { redlineFailure, redlineOk, type RedlineEnvelope } from '../shared/redline-route'
import { REDLINE_DATA_DIR_NAME } from '../shared/redline-paths'
import {
  draftFileName,
  draftRevisionOf,
  effectiveIsError,
  effectiveReasoning,
  effectiveText,
  editOf,
  hasEditBody,
  isDeleted,
  parseDrafts,
  type DraftTable,
} from '../shared/redline-drafts'
import { turnStateOf, type TurnBoundaryEvent } from '../shared/redline-turn'
import { diagnose } from '../redline/diagnose'

// ── host service faces (structural: never assume more than we consume) ───────

interface SessionObservationOptionsFace {
  readonly projectionMode?: 'all' | 'none'
  readonly signal?: AbortSignal
}

/** `ctx.sessionQuery`, as far as the capture consumes it. */
interface SessionQueryFace {
  observeSession?(sessionId: string, options?: SessionObservationOptionsFace): Promise<unknown>
  listEvents?(sessionId: string): Promise<readonly unknown[]>
}

/** `ctx.sessions` — liveness only. */
interface SessionsHostFace {
  get?(id: string): unknown
}

/** `ctx.tokenMeter` — the official same-口径 surface pricing. */
interface TokenMeterFace {
  measure?(session: unknown): unknown
}

/** `ctx.sessionProjections` — the fallback way to read the official projection. */
interface ProjectionRegistryFace {
  stateOf?(session: unknown, key: string): unknown
}

type HomePathFace = (...segments: string[]) => string

// ── small pure helpers ───────────────────────────────────────────────────────

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorCodeOf(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined
}

function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function fail(code: string, message?: string): RedlineEnvelope<never> {
  return redlineFailure(code, message ?? (isRedlineErrorCode(code) ? REDLINE_ERROR_MESSAGE[code] : code))
}

function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function intOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/** Release a lease whatever happened; a lease that refuses to release must not mask the answer. */
function disposeOf(observation: unknown): void {
  if (observation === null || typeof observation !== 'object') return
  const dispose = (observation as { [Symbol.dispose]?: unknown })[Symbol.dispose]
  if (typeof dispose === 'function') {
    try {
      ;(dispose as () => void).call(observation)
    } catch {
      // The answer is already decided; a failing disposer is not part of it.
    }
  }
}

// ── durable event reading (non-throwing mirror of `redline-source`) ──────────

const REJECTED_BLOCK_TYPES = new Set(['attachment', 'image_url', 'file', 'file-ref'])
const KNOWN_NON_TEXT_BLOCK_TYPES = new Set(['tool-call', 'tool-addition', 'tool-removal'])
const KNOWN_WRAPPER_BLOCK_TYPES = new Set(['tool-result'])

interface BlockScan {
  images: number
  rejected: boolean
  text: string[]
  reasoning: string[]
}

/** Walk content blocks without ever throwing: rejected media is a FLAG here. */
function scanBlocks(blocks: readonly unknown[], out: BlockScan): void {
  for (const value of blocks) {
    const block = recordOf(value)
    if (block === null) continue
    const type = typeof block.type === 'string' && block.type !== ''
      ? block.type
      : typeof block.kind === 'string' && block.kind !== '' ? block.kind : ''
    if (type === 'image') {
      out.images += 1
      continue
    }
    if (REJECTED_BLOCK_TYPES.has(type)) {
      // `docs/13`: file / file-ref / attachment / unknown rich media are refused.
      out.rejected = true
      continue
    }
    if (type === 'text') {
      if (typeof block.text === 'string' && block.text.trim() !== '') out.text.push(block.text)
      continue
    }
    if (type === 'reasoning') {
      if (typeof block.text === 'string' && block.text.trim() !== '') out.reasoning.push(block.text)
      continue
    }
    if (type !== '' && !KNOWN_NON_TEXT_BLOCK_TYPES.has(type) && !KNOWN_WRAPPER_BLOCK_TYPES.has(type)) {
      // An unknown block is unknown media: D06 keeps refusing it (never "allow by omission").
      out.rejected = true
      continue
    }
    if (Array.isArray(block.content)) scanBlocks(block.content, out)
  }
}

/** The block array holding this durable type's text (shapes differ; see `redline/inspect.ts`). */
function contentOf(type: string, data: Record<string, unknown>): readonly unknown[] {
  if (type === 'user/message') return Array.isArray(data.content) ? data.content : []
  const message = recordOf(data.message)
  return message !== null && Array.isArray(message.content) ? message.content : []
}

function roleOf(type: string, data: Record<string, unknown>): DiagnosticSourceRole | null {
  if (type === 'system/message' || type === 'developer/message') return 'system'
  if (type === 'user/message') {
    const source = recordOf(data.source)
    const kind = typeof source?.kind === 'string' ? source.kind : 'user'
    if (kind === 'skill-invocation' || kind === 'skill-catalog' || kind === 'skill') return 'skill'
    return kind === 'user' ? 'user' : 'inject'
  }
  if (type === 'assistant/message') return 'assistant'
  if (type === 'tool/result') return 'tool'
  return null
}

/**
 * The reliable producer identity for D03, or `null` when it cannot be proven.
 *
 * `null` is not "no producer": it means this row may NOT enter automatic duplicate
 * grouping (`docs/19` §5 D03 — plain user/assistant rows and unknown producers stay out).
 */
function producerOf(type: string, data: Record<string, unknown>): string | null {
  if (type !== 'user/message') return null
  const source = recordOf(data.source)
  if (source === null) return null
  const kind = typeof source.kind === 'string' && source.kind !== '' ? source.kind : ''
  if (kind === '' || kind === 'user') return null
  for (const field of ['name', 'id', 'skill', 'skillId', 'path'] as const) {
    const value = source[field]
    if (typeof value === 'string' && value !== '') return `${kind}|${field}=${value}`
  }
  return kind
}

function callIdOf(data: Record<string, unknown>): string | null {
  if (typeof data.callId === 'string' && data.callId !== '') return data.callId
  const message = recordOf(data.message)
  if (message === null) return null
  if (typeof message.toolCallId === 'string' && message.toolCallId !== '') return message.toolCallId
  const source = recordOf(message.source)
  if (source !== null && typeof source.callId === 'string' && source.callId !== '') return source.callId
  const content = Array.isArray(message.content) ? message.content : []
  for (const value of content) {
    const block = recordOf(value)
    if (block !== null && typeof block.toolCallId === 'string' && block.toolCallId !== '') return block.toolCallId
  }
  return null
}

function isErrorOf(data: Record<string, unknown>): boolean {
  if (data.error !== undefined && data.error !== null && data.error !== false && data.error !== '') return true
  const message = recordOf(data.message)
  if (message === null) return false
  if (message.isError === true) return true
  const content = Array.isArray(message.content) ? message.content : []
  return content.some(value => recordOf(value)?.isError === true)
}

function canonical(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'undefined') return '"[undefined]"'
  if (typeof value === 'bigint') return JSON.stringify(String(value))
  if (typeof value === 'symbol' || typeof value === 'function') return JSON.stringify(String(value))
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`
}

interface ToolCallFace {
  readonly callId: string
  readonly name: string
  readonly argsSummary: string
}

function seqOf(event: unknown): number | null {
  const seq = recordOf(event)?.seq
  return intOrNull(seq)
}

function typeOf(event: unknown): string {
  const type = recordOf(event)?.type
  return typeof type === 'string' ? type : ''
}

// ── drafts (READ ONLY: never created, never written) ─────────────────────────

async function readDrafts(ctx: Context, sessionId: string): Promise<RedlineEnvelope<DraftTable>> {
  const home = ctx.get('dshHomePath') as HomePathFace | undefined
  if (typeof home !== 'function') return redlineOk({})
  let target: string
  try {
    target = join(home(REDLINE_DATA_DIR_NAME), draftFileName(sessionId))
  } catch (error) {
    return fail(REDLINE_ERROR.diagnosticUnavailable, messageOf(error))
  }
  let raw: string | null = null
  try {
    raw = await readFile(target, 'utf8')
  } catch (error) {
    const code = errorCodeOf(error)
    if (code !== 'ENOENT') return fail(REDLINE_ERROR.diagnosticUnavailable, messageOf(error))
  }
  const parsed = parseDrafts(raw, sessionId)
  if (!parsed.ok) return fail(parsed.code, parsed.message)
  return redlineOk(parsed.table)
}

// ── measurements (null = unknown, never 0) ──────────────────────────────────

const MEASUREMENT_IDS = {
  occupancy: 'context-occupancy',
  window: 'context-window',
  surfaceTotal: 'surface-total-tokens',
  toolResult: 'tool-result-tokens',
} as const

interface Measurements {
  readonly list: readonly DiagnosticMeasurement[]
  readonly reasons: readonly string[]
}

function contextPressureOf(
  ctx: Context,
  session: unknown,
  observation: Record<string, unknown>,
): { readonly value: Record<string, unknown>; readonly asOfSeq: number | null } | null {
  const projections = recordOf(observation.projections)
  const values = projections === null ? null : recordOf(projections.values)
  const direct = values === null ? null : values.contextPressure
  if (direct !== null && direct !== undefined) {
    const bag = recordOf(direct)
    if (bag !== null) return { value: bag, asOfSeq: intOrNull(projections?.asOfSeq) }
  }
  const registry = ctx.get('sessionProjections') as ProjectionRegistryFace | undefined
  if (typeof registry?.stateOf === 'function' && session !== undefined) {
    try {
      const bag = recordOf(registry.stateOf(session, 'contextPressure'))
      if (bag !== null) return { value: bag, asOfSeq: null }
    } catch {
      // A projection registry that cannot answer is exactly "no context window".
    }
  }
  return null
}

function measurementsOf(
  ctx: Context,
  session: unknown,
  live: boolean,
  events: readonly unknown[],
  observation: Record<string, unknown>,
): Measurements {
  const reasons: string[] = []
  const list: DiagnosticMeasurement[] = []

  const pressure = contextPressureOf(ctx, session, observation)
  const pressureValue = pressure === null ? null : pressure.value
  const projected = pressureValue === null ? null : numOrNull(pressureValue.projectedTokens)
  const anchored = pressureValue === null ? null : numOrNull(pressureValue.pressureTokens)
  const occupancy = projected ?? anchored
  if (occupancy === null) reasons.push(DIAGNOSTIC_UNKNOWN.noTokenMeter)
  list.push({
    id: MEASUREMENT_IDS.occupancy,
    value: occupancy,
    unit: 'tokens',
    source: 'contextPressure',
    estimated: projected !== null,
    asOfSeq: pressure?.asOfSeq ?? null,
  })

  const rawWindow = pressureValue === null ? null : numOrNull(pressureValue.contextWindow)
  const window = rawWindow !== null && rawWindow > 0 ? rawWindow : null
  if (window === null) reasons.push(DIAGNOSTIC_UNKNOWN.noContextWindow)
  list.push({
    id: MEASUREMENT_IDS.window,
    value: window,
    unit: 'tokens',
    source: 'contextPressure',
    estimated: false,
    asOfSeq: pressure?.asOfSeq ?? null,
  })

  let surfaceTotal: number | null = null
  let toolResultTotal: number | null = null
  let meterAsOf: number | null = null
  let meterEstimated = true
  const meter = ctx.get('tokenMeter') as TokenMeterFace | undefined
  if (!live || typeof meter?.measure !== 'function') {
    reasons.push(DIAGNOSTIC_UNKNOWN.noTokenMeter)
  } else {
    try {
      const bag = recordOf(meter.measure(session))
      const total = bag === null ? null : intOrNull(bag.surfaceTokens)
      const nodes = bag !== null && Array.isArray(bag.nodes) ? bag.nodes : null
      const typeBySeq = new Map<number, string>()
      for (const event of events) {
        const seq = seqOf(event)
        const type = typeOf(event)
        if (seq !== null && type !== '') typeBySeq.set(seq, type)
      }
      let consistent = total !== null && nodes !== null
      let sum = 0
      if (consistent && nodes !== null) {
        // An empty node list beside a non-zero total means the meter is describing
        // a different surface than the one we observed — that is unknown, not 0.
        if (nodes.length === 0 && total !== 0) consistent = false
        for (const node of nodes) {
          const entry = recordOf(node)
          const seq = entry === null ? null : intOrNull(entry.seq)
          const tokens = entry === null ? null : intOrNull(entry.tokens)
          const type = seq === null ? undefined : typeBySeq.get(seq)
          if (seq === null || tokens === null || type === undefined) {
            consistent = false
            break
          }
          if (type === 'tool/result') sum += tokens
        }
      }
      if (consistent && total !== null) {
        surfaceTotal = total
        toolResultTotal = sum
        meterAsOf = bag === null ? null : intOrNull(bag.logRevision)
        // Honest estimate flag: only a provider-usage anchor is not an estimate.
        const baseline = bag === null ? null : recordOf(bag.baseline)
        meterEstimated = baseline?.kind !== 'usage'
      } else {
        reasons.push(DIAGNOSTIC_UNKNOWN.noTokenMeter)
      }
    } catch {
      reasons.push(DIAGNOSTIC_UNKNOWN.noTokenMeter)
    }
  }
  list.push({
    id: MEASUREMENT_IDS.surfaceTotal,
    value: surfaceTotal,
    unit: 'tokens',
    source: 'tokenMeter',
    estimated: meterEstimated,
    asOfSeq: meterAsOf,
  })
  list.push({
    id: MEASUREMENT_IDS.toolResult,
    value: toolResultTotal,
    unit: 'tokens',
    source: 'tokenMeter',
    estimated: meterEstimated,
    asOfSeq: meterAsOf,
  })

  return { list, reasons }
}

// ── one scanned event ───────────────────────────────────────────────────────

interface ScannedEvent {
  readonly seq: number
  readonly type: string
  readonly sourceKey: DiagnosticSourceKey
  readonly key: string
  readonly role: DiagnosticSourceRole
  readonly sourceText: string
  readonly sourceReasoning: string
  readonly toolLink?: { readonly callId: string; readonly name: string; readonly argsSummary: string }
  readonly images: number
  readonly rejected: boolean
  readonly unpairedTool: boolean
  readonly producer: string | null
}

/** Scan one event without throwing; `null` means "not a migration-shaped event". */
function scanEvent(sessionId: string, event: unknown, calls: Map<string, ToolCallFace>): ScannedEvent | null {
  const type = typeOf(event)
  const seq = seqOf(event)
  if (seq === null || type === '' || type === 'tool/call') return null
  const data = recordOf(recordOf(event)?.data) ?? {}
  const role = roleOf(type, data)
  if (role === null) return null

  const scan: BlockScan = { images: 0, rejected: false, text: [], reasoning: [] }
  scanBlocks(contentOf(type, data), scan)
  const sourceText = scan.text.join('\n\n')
  const sourceReasoning = scan.reasoning.join('\n\n')
  const callId = type === 'tool/result' ? callIdOf(data) : null
  const toolLink = callId === null ? undefined : calls.get(callId)
  const unpairedTool = type === 'tool/result' && (callId === null || toolLink === undefined)

  // `docs/13`: a pure-image message has no honest text-only representation, but
  // its omitted images are still evidence (D05) — so it stays as an entry with
  // empty text rather than being silently dropped.
  const empty = sourceText === '' && sourceReasoning === '' && scan.images === 0
  if (empty && !scan.rejected && !unpairedTool) return null

  const sourceKey: DiagnosticSourceKey = { kind: 'event', sourceSessionId: sessionId, seq, type }
  return {
    seq,
    type,
    sourceKey,
    key: diagnosticSourceKeyOf(sourceKey),
    role,
    sourceText,
    sourceReasoning,
    ...(toolLink === undefined ? {} : { toolLink }),
    images: scan.images,
    rejected: scan.rejected,
    unpairedTool,
    producer: producerOf(type, data),
  }
}

// ── the report ──────────────────────────────────────────────────────────────

/**
 * Capture and diagnose in one call (`docs/20` C07). Strictly side-effect free:
 * it reads the surface and OUR draft file, then returns a pure report. Nothing is
 * persisted, no session or directory is created, no model/agent/compaction call.
 *
 * `report.draftRevision` is `draftRevisionOf(sessionId, draftsTable)` and
 * `report.reportRevision` comes from the deterministic `diagnosticReportRevisionOf`
 * (both required by the Lead's C12 plan path).
 */
export async function runDiagnostic(
  ctx: Context,
  sessionId: string,
  options: DiagnosticCaptureOptions = {},
): Promise<RedlineEnvelope<DiagnosticReport>> {
  const captured = await captureDiagnosticInput(ctx, sessionId, options)
  if (!captured.ok) return captured
  try {
    return redlineOk(diagnose(captured.value))
  } catch (error) {
    // The pure diagnoser must not throw; if it ever does, the answer stays typed.
    return fail(REDLINE_ERROR.diagnosticUnavailable, messageOf(error))
  }
}

// ── the capture ─────────────────────────────────────────────────────────────

export interface DiagnosticCaptureOptions {
  /** Caller cancellation: the lease is disposed and the answer stays typed. */
  readonly signal?: AbortSignal
}

/**
 * 同一 session 的**并发读取合并**（`docs/19` §4.3、`docs/20` C07「并发合并」）。
 *
 * 只在**没有取消信号**的调用之间合并：调用方给出 `signal` 就是显式要求自己掌握这次读取的
 * 生命周期，那时各自捕获 —— 否则一个调用方的取消会意外作用到另一个调用方身上。
 *
 * ⚠️ 这是 **in-flight 合并，不是缓存**：promise 一 settle 就摘掉，下一次调用重新捕获
 * （`docs/19` §4.3「失效后重新捕获」）。所以每一次"读"看到的都是当前的 surface 与当前草稿。
 */
const inFlightCaptures = new Map<string, Promise<RedlineEnvelope<DiagnosticInput>>>()

/**
 * One stable observation lease → one `DiagnosticInput`.
 *
 * Concurrent signal-free calls for the same session share ONE capture (see
 * {@link inFlightCaptures}); passing a `signal` opts out of coalescing.
 */
export async function captureDiagnosticInput(
  ctx: Context,
  sessionId: string,
  options: DiagnosticCaptureOptions = {},
): Promise<RedlineEnvelope<DiagnosticInput>> {
  if (options.signal !== undefined) return await captureOnce(ctx, sessionId, options)
  const pending = inFlightCaptures.get(sessionId)
  if (pending !== undefined) return await pending
  const started = captureOnce(ctx, sessionId, options)
  inFlightCaptures.set(sessionId, started)
  try {
    return await started
  } finally {
    // 只摘掉自己那一个：后来的调用可能已经换上新的 promise。
    if (inFlightCaptures.get(sessionId) === started) inFlightCaptures.delete(sessionId)
  }
}

async function captureOnce(
  ctx: Context,
  sessionId: string,
  options: DiagnosticCaptureOptions,
): Promise<RedlineEnvelope<DiagnosticInput>> {
  const signal = options.signal
  if (aborted(signal)) return fail(REDLINE_ERROR.diagnosticUnavailable, 'the diagnostic capture was cancelled')

  const query = ctx.get('sessionQuery') as SessionQueryFace | undefined
  const observe = typeof query?.observeSession === 'function' ? query.observeSession.bind(query) : undefined
  if (observe === undefined) {
    return fail(REDLINE_ERROR.diagnosticUnavailable, 'this runtime exposes no session observation service')
  }

  const drafts = await readDrafts(ctx, sessionId)
  if (!drafts.ok) return drafts

  let observation: unknown
  try {
    observation = await observe(sessionId, {
      projectionMode: 'all',
      ...(signal === undefined ? {} : { signal }),
    })
  } catch (error) {
    return fail(REDLINE_ERROR.diagnosticUnavailable, messageOf(error))
  }

  try {
    if (aborted(signal)) return fail(REDLINE_ERROR.diagnosticUnavailable, 'the diagnostic capture was cancelled')
    const face = recordOf(observation)
    if (face === null) return fail(REDLINE_ERROR.diagnosticUnavailable, 'the observation service returned no observation')
    return await assemble(ctx, sessionId, face, drafts.value)
  } finally {
    disposeOf(observation)
  }
}

async function assemble(
  ctx: Context,
  sessionId: string,
  observation: Record<string, unknown>,
  draftsTable: DraftTable,
): Promise<RedlineEnvelope<DiagnosticInput>> {
  const header = recordOf(observation.header)
  const headerId = header === null ? undefined : header.id
  if (typeof headerId !== 'string' || headerId === '') {
    return fail(REDLINE_ERROR.diagnosticUnavailable, 'the observation carries no session identity')
  }
  if (headerId !== sessionId) {
    return fail(REDLINE_ERROR.diagnosticChanged, `the observation belongs to another session (${headerId})`)
  }

  let eventsRaw: unknown
  try {
    eventsRaw = observation.events
  } catch (error) {
    return fail(REDLINE_ERROR.diagnosticUnavailable, messageOf(error))
  }
  if (!Array.isArray(eventsRaw)) {
    return fail(REDLINE_ERROR.diagnosticUnavailable, 'the observation carries no event array')
  }
  const events: readonly unknown[] = eventsRaw
  const cursor = intOrNull(observation.cursor)

  // ① identity first (`docs/19` §4.3): every event needs a usable, strictly
  //    increasing seq/type, and the last one must agree with the lease cursor.
  let identityOk = cursor !== null
  let previous = -1
  for (const event of events) {
    const seq = seqOf(event)
    const type = typeOf(event)
    if (seq === null || type === '' || seq <= previous) {
      identityOk = false
      break
    }
    previous = seq
  }
  if (identityOk && events.length > 0 && previous !== cursor) identityOk = false
  const capturedThroughSeq = cursor !== null && cursor >= 0 ? cursor : null

  const prefix = Math.min(events.length, DIAGNOSTIC_MAX_SURFACE_EVENTS)
  const boundedEvents = events.length <= DIAGNOSTIC_MAX_SURFACE_EVENTS ? events : events.slice(0, prefix)
  let surfaceFingerprint: string
  try {
    surfaceFingerprint = diagnosticFingerprint(JSON.stringify(
      events.length <= DIAGNOSTIC_MAX_SURFACE_EVENTS
        ? { sessionId, capturedThroughSeq, events: boundedEvents }
        : { sessionId, capturedThroughSeq, totalEvents: events.length, events: boundedEvents },
    ))
  } catch {
    identityOk = false
    surfaceFingerprint = diagnosticFingerprint(`${sessionId}:unserializable:${events.length}`)
  }

  // ② the call ledger is order-independent, exactly like the strict capture.
  const calls = new Map<string, ToolCallFace>()
  for (const event of boundedEvents) {
    const data = recordOf(recordOf(event)?.data)
    if (data === null || typeOf(event) !== 'tool/call') continue
    if (typeof data.callId === 'string' && data.callId !== '' && typeof data.name === 'string' && data.name !== '') {
      calls.set(data.callId, {
        callId: data.callId,
        name: data.name,
        argsSummary: typeof data.arguments === 'string' ? data.arguments : canonical(data.arguments),
      })
    }
  }

  // ③ check whole entries in surface order under the two fixed limits.
  const eventLimitHit = events.length > DIAGNOSTIC_MAX_SURFACE_EVENTS
  const entries: DiagnosticEntry[] = []
  let checked = 0
  let textBytes = 0
  let byteLimitHit = false
  const producersUnknown: string[] = []
  for (let index = 0; index < prefix; index += 1) {
    const scanned = scanEvent(sessionId, events[index], calls)
    if (scanned === null) {
      checked += 1
      continue
    }
    const cost = utf8Bytes(scanned.sourceText) + utf8Bytes(scanned.sourceReasoning)
    if (textBytes + cost > DIAGNOSTIC_MAX_TEXT_BYTES) {
      // Never half-check an entry and then claim the surface was compared.
      byteLimitHit = true
      break
    }
    textBytes += cost
    checked += 1

    if ((scanned.role === 'inject' || scanned.role === 'skill') && scanned.producer === null) {
      producersUnknown.push(scanned.key)
    }
    const data = recordOf(recordOf(events[index])?.data) ?? {}
    const edit = editOf(draftsTable, scanned.seq)
    const row = {
      seq: scanned.seq,
      text: scanned.sourceText,
      reasoning: scanned.sourceReasoning,
      isError: isErrorOf(data),
    }
    entries.push({
      key: scanned.key,
      sourceKey: scanned.sourceKey,
      type: scanned.type,
      sourceRole: scanned.role,
      order: index,
      sourceText: scanned.sourceText,
      text: effectiveText(row, draftsTable),
      sourceReasoning: scanned.sourceReasoning,
      reasoning: effectiveReasoning(row, draftsTable),
      isError: effectiveIsError(row, draftsTable),
      ...(scanned.toolLink === undefined ? {} : { toolLink: scanned.toolLink }),
      imageBlocks: scanned.images,
      deleted: isDeleted(draftsTable, scanned.seq),
      edited: edit !== undefined && hasEditBody(edit),
      migratable: !scanned.rejected && !scanned.unpairedTool,
      producer: scanned.producer,
      hasRejectedMedia: scanned.rejected,
      unpairedTool: scanned.unpairedTool,
    })
  }

  const unchecked = events.length - checked
  const completenessReasons: string[] = []
  if (!identityOk) completenessReasons.push(DIAGNOSTIC_UNKNOWN.identityUnverified)
  if (eventLimitHit) completenessReasons.push(DIAGNOSTIC_UNKNOWN.eventLimitExceeded)
  if (byteLimitHit) completenessReasons.push(DIAGNOSTIC_UNKNOWN.textLimitExceeded)
  const complete = completenessReasons.length === 0

  // ④ liveness and turn state — copied small from `redline-channel.ts` (that file
  //    is the Lead's; this one must not import it or edit it).
  const sessions = ctx.get('sessions') as SessionsHostFace | undefined
  let session: unknown
  try {
    session = typeof sessions?.get === 'function' ? sessions.get(sessionId) : undefined
  } catch {
    session = undefined
  }
  const live = session !== undefined && session !== null
  // ⚠️ 分两件事，别混：
  //   · `live`（进程是否托管它）决定**能不能测量**（tokenMeter 只对活会话有意义）；
  //   · `turnKnown`（轮次边界读出来了吗）决定**能不能写**。现有草稿写入门禁把
  //     `turnStateOf(...,null).known===false` 当作 not-live 拒绝（`redline-channel.ts` 的
  //     `if (!state.known) return fail(notLive)`），体检的本地写必须沿用同一条门禁
  //     （`docs/19` §6.3），否则会在一个连普通草稿都不许写的会话上接受裁剪。
  let turnKnown = false
  let turnOpen = false
  if (live) {
    const list = listEventsFace(ctx)
    if (list !== undefined) {
      try {
        const boundary = await list(sessionId)
        const state = turnStateOf(true, Array.isArray(boundary) ? boundary as readonly TurnBoundaryEvent[] : null)
        turnKnown = state.known
        turnOpen = state.open
      } catch {
        turnKnown = false
      }
    }
  }

  // ⑤ measurements + coverage reasons.
  const measurements = measurementsOf(ctx, session, live, events, observation)
  const unknownReasons: string[] = [...completenessReasons]
  unknownReasons.push(...measurements.reasons)
  if (!live) unknownReasons.push(DIAGNOSTIC_UNKNOWN.notLive)
  if (producersUnknown.length > 0) unknownReasons.push(DIAGNOSTIC_UNKNOWN.producerUnknown)
  if (!complete) unknownReasons.push(DIAGNOSTIC_UNKNOWN.migrationFeasibilityUnknown)

  // ⑥ blockers: everything FOUND is enumerated; the unscanned remainder is
  //    explicitly marked unknown (the `migration-feasibility-unknown` reason above).
  const blockers: DiagnosticBlocker[] = []
  const rejectedKeys = entries.filter(entry => entry.hasRejectedMedia).map(entry => entry.key)
  if (rejectedKeys.length > 0) {
    blockers.push({
      code: 'unsupported-media',
      sourceKeys: rejectedKeys,
      detail: `${rejectedKeys.length} entr${rejectedKeys.length === 1 ? 'y' : 'ies'} carry media that text-only migration rejects`,
    })
  }
  const unpairedKeys = entries.filter(entry => entry.unpairedTool).map(entry => entry.key)
  if (unpairedKeys.length > 0) {
    blockers.push({
      code: 'unpaired-tool-result',
      sourceKeys: unpairedKeys,
      detail: `${unpairedKeys.length} tool result${unpairedKeys.length === 1 ? '' : 's'} have no matching tool call`,
    })
  }
  if (!identityOk) {
    blockers.push({
      code: 'invalid-identity',
      sourceKeys: [],
      detail: 'the observed surface carried events whose identity could not be verified',
    })
  }
  if (!complete) {
    blockers.push({
      code: 'coverage-limit',
      sourceKeys: [],
      detail: `${unchecked} surface event(s) were not fully checked`,
    })
  }

  const coverage: DiagnosticCoverage = {
    checkedEvents: checked,
    uncheckedEvents: unchecked,
    complete,
    textBytesChecked: textBytes,
    limits: { maxEvents: DIAGNOSTIC_MAX_SURFACE_EVENTS, maxTextBytes: DIAGNOSTIC_MAX_TEXT_BYTES },
    unknownReasons: [...new Set(unknownReasons)],
  }

  return redlineOk({
    sessionId,
    capturedThroughSeq,
    surfaceFingerprint,
    draftRevision: draftRevisionOf(sessionId, draftsTable),
    coverage,
    measurements: measurements.list,
    entries,
    blockers,
    live,
    turnKnown,
    turnOpen,
  })
}

/** `ctx.sessionQuery.listEvents`, bound or undefined (turn-boundary read only). */
function listEventsFace(ctx: Context): ((sessionId: string) => Promise<readonly unknown[]>) | undefined {
  const query = ctx.get('sessionQuery') as SessionQueryFace | undefined
  const list = typeof query?.listEvents === 'function' ? query.listEvents.bind(query) : undefined
  if (list === undefined) return undefined
  return async (sessionId: string) => await list(sessionId)
}
