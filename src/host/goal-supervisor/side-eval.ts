/**
 * Side-Eval live activity window and deterministic nudges (M2, U11).
 *
 * The observer listens to `session/event` synchronously and keeps an in-memory
 * sliding window: steps since the last evaluation, consecutive tool errors, a
 * per-file edit histogram over the last eight steps, truncated reads that were
 * never paged in, subagent activity and the tail of the latest assistant text.
 * Three deterministic rules turn that window into a `<supervisor_nudge>` without
 * calling a model: a truncated read followed by a write/claim, three consecutive
 * tool errors, and one file edited four times without a verification command.
 *
 * Boundaries that must not drift:
 * - Observation is fail-open: an unknown event or a malformed payload is ignored
 *   and never throws into the host's `session/event` bus.
 * - The window is bounded: at most 30 summary events, a bounded call map, and
 *   edit/verification records pruned to the eight-step window.
 * - The rules are pure functions over a snapshot; the controller only throttles
 *   and dispatches. This module never imports DSH agent types; the async layer
 *   (U12) receives the injection point as a `deliver(message)` callback.
 *
 * U12 adds the asynchronous LLM verdict on top of the same window and the same
 * throttle: six steps without an evaluation, a finished child session, or a
 * drift signal opens one background call through `judge-runtime.ts`, and only a
 * parsed verdict that is neither `on_track` nor low-confidence contributes a
 * `<supervisor_nudge>`. The call is fail-open: every timeout, transport error,
 * parse failure and missing route is one `side_eval.skipped` event and nothing
 * else, so the main line is never blocked and the ledger's
 * `evalUnavailableStreak` is never touched.
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import { callJudge } from './judge-runtime'
import type { ConfigureJudgeCall, JudgePrepared, JudgeRoute, JudgeRouteResult, PrepareJudgeCall } from './judge-runtime'
import type { EnforcementMode } from './schema'
import { declaredWritePaths } from './write-paths'
import { findJsonObject } from '../../shared/redline-json'

/** Summary events the window retains (the contract's bounded memory). */
export const SIDE_EVAL_MAX_EVENTS = 30

/** Sliding window (in steps) used by the single-file thrash rule. */
export const SIDE_EVAL_EDIT_WINDOW_STEPS = 8

/** Consecutive tool failures that make the second rule fire. */
export const SIDE_EVAL_ERROR_THRESHOLD = 3

/** Edits of one file inside the window that make the third rule fire. */
export const SIDE_EVAL_EDIT_THRESHOLD = 4

/** Steps during which one finding fingerprint is not repeated. */
export const SIDE_EVAL_DEDUPE_STEPS = 5

/** Nudges one turn may receive, no matter how many findings fire. */
export const SIDE_EVAL_MAX_NUDGES_PER_TURN = 2

/** Characters kept from the tail of the latest assistant text. */
export const SIDE_EVAL_ASSISTANT_TAIL = 1_200

/** Pairings remembered for result attribution; older ones are dropped. */
const SIDE_EVAL_MAX_CALLS = 64

/** Unresolved truncated-read records kept before the oldest is dropped. */
const SIDE_EVAL_MAX_TRUNCATIONS = 32

/** Edit/verification records kept at most, independent of the step window. */
const SIDE_EVAL_MAX_RECORDS = 200

/** One rule family: three deterministic ones plus the async LLM verdict. */
export type SideEvalRule = 'truncated-read' | 'consecutive-tool-errors' | 'file-thrash' | 'llm-verdict'

/** A read whose result was cut off and whose later lines were never read. */
export interface TruncatedRead {
  readonly path: string
  readonly atStep: number
  readonly atOffset: number
  readonly marker: string
}

/** One write/edit call, kept for the sliding edit window. */
export interface FileEditRecord {
  readonly path: string
  readonly step: number
}

/** One test/lint/typecheck/build call seen inside the window. */
export interface VerificationRecord {
  readonly step: number
  readonly command: string
}

/** One bounded summary entry (never the full event payload). */
export interface ActivitySummary {
  readonly type: string
  readonly step: number
  readonly turn: number
  readonly time: number
}

/** Subagent calls and completions seen so far. */
export interface SubagentCounts {
  readonly calls: number
  readonly completed: number
}

/** Immutable view of the live window. */
export interface LiveActivitySnapshot {
  readonly stepsSinceLastEval: number
  readonly consecutiveToolErrors: number
  readonly fileEditHistogram: Readonly<Record<string, number>>
  readonly fileEdits: readonly FileEditRecord[]
  readonly verifications: readonly VerificationRecord[]
  readonly truncatedReads: readonly TruncatedRead[]
  readonly subagentEvents: SubagentCounts
  readonly lastAssistantSummary: string
  readonly events: readonly ActivitySummary[]
  readonly step: number
  readonly turn: number
}

/** Tunables; every field has a contract default. */
export interface SideEvalOptions {
  readonly maxEvents?: number
  readonly editWindowSteps?: number
  readonly errorThreshold?: number
  readonly editThreshold?: number
  readonly dedupeSteps?: number
  readonly maxNudgesPerTurn?: number
  readonly assistantTail?: number
}

/** A rule decision before throttling. */
export interface NudgeDraft {
  readonly rule: SideEvalRule
  readonly fingerprint: string
  readonly text: string
  readonly path?: string
}

/** A delivered nudge: the bare text plus the inject-ready envelope. */
export interface SideEvalNudge extends NudgeDraft {
  readonly step: number
  readonly turn: number
  readonly message: string
}

/** A trigger the window hands to the pure rule layer. */
export type ActivitySignal =
  | { readonly kind: 'edit'; readonly path: string; readonly step: number }
  | { readonly kind: 'tool-error'; readonly count: number; readonly summary: string }
  | { readonly kind: 'reading-claim'; readonly text: string }

/** Receives every nudge the controller decides to deliver. */
export type NudgeHandler = (nudge: SideEvalNudge) => void

type UnknownRecord = Record<string, unknown>

interface ResolvedSideEvalOptions {
  readonly maxEvents: number
  readonly editWindowSteps: number
  readonly errorThreshold: number
  readonly editThreshold: number
  readonly dedupeSteps: number
  readonly maxNudgesPerTurn: number
  readonly assistantTail: number
}

interface CallRecord {
  readonly name: string
  readonly args: UnknownRecord
}

interface ReadMeta {
  readonly path: string
  readonly offset: number
  readonly totalLines: number
  readonly lines: readonly unknown[]
}

interface ReadWindowInfo {
  readonly startLine: number
  readonly endLine: number
  readonly totalLines?: number
  readonly eof: boolean
  readonly truncated: boolean
  readonly marker?: string
}

interface ReadFooter {
  readonly startLine?: number
  readonly endLine?: number
  readonly totalLines?: number
  readonly eof: boolean
  readonly capped: boolean
}

function positiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(1, Math.floor(value))
}

function resolveOptions(options: SideEvalOptions): ResolvedSideEvalOptions {
  return {
    maxEvents: positiveInt(options.maxEvents, SIDE_EVAL_MAX_EVENTS),
    editWindowSteps: positiveInt(options.editWindowSteps, SIDE_EVAL_EDIT_WINDOW_STEPS),
    errorThreshold: positiveInt(options.errorThreshold, SIDE_EVAL_ERROR_THRESHOLD),
    editThreshold: positiveInt(options.editThreshold, SIDE_EVAL_EDIT_THRESHOLD),
    dedupeSteps: positiveInt(options.dedupeSteps, SIDE_EVAL_DEDUPE_STEPS),
    maxNudgesPerTurn: positiveInt(options.maxNudgesPerTurn, SIDE_EVAL_MAX_NUDGES_PER_TURN),
    assistantTail: positiveInt(options.assistantTail, SIDE_EVAL_ASSISTANT_TAIL),
  }
}

function asRecord(value: unknown): UnknownRecord | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as UnknownRecord
}

/**
 * One call's arguments.
 *
 * `tool/call` persists the model's arguments as JSON text (the real session
 * stream carries a string), while a PTC `tool/ptc-dispatch*` carries the
 * already-normalized value. Both shapes funnel through here.
 */
function callArgsOf(value: unknown): UnknownRecord {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown
      return asRecord(parsed) ?? {}
    } catch {
      return {}
    }
  }
  return asRecord(value) ?? {}
}

/**
 * Text prefixes the supervisor itself injects as `user/message`.
 *
 * They are real user-role events, but not a human instruction: treating them as
 * one would silence side-eval forever, because the nudge's own delivery would
 * count as a new turn (docs/17 §23.2 S4).
 */
const SUPERVISOR_INJECT_PREFIXES = ['<supervisor_nudge>', '<supervisor_round_override>', 'Background subagent ']

/** True only for a human-authored `user/message`, never for a supervisor injection. */
function isExplicitUserMessage(data: UnknownRecord | undefined): boolean {
  if (data === undefined) return false
  // A non-`user` source is never a human instruction (system notices and other
  // producers can share the `user/message` event type).
  const source = asRecord(data.source)
  const sourceKind = source === undefined ? undefined : stringOf(source.kind)
  if (sourceKind !== undefined && sourceKind !== 'user') return false
  const content = data.content
  if (!Array.isArray(content)) return false
  const texts: string[] = []
  for (const block of content) {
    const row = asRecord(block)
    const text = row === undefined ? undefined : stringOf(row.text)
    if (text !== undefined && text !== '') texts.push(text)
  }
  const text = texts.join('\n').trim()
  if (text === '') return false
  return !SUPERVISOR_INJECT_PREFIXES.some(prefix => text.startsWith(prefix))
}

function stringOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function numberIn(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`
}

function tail(value: string, max: number): string {
  return value.length <= max ? value : value.slice(-max)
}

/** Normalize separators and a leading `./` so two spellings of one path meet. */
function normalizePath(path: string): string {
  const trimmed = path.trim().replace(/\\/g, '/').replace(/\/+/g, '/')
  return trimmed.startsWith('./') ? trimmed.slice(2) : trimmed
}

/** Whether two paths name the same file (exact, or one relative to the other). */
function sameFile(left: string, right: string): boolean {
  const first = normalizePath(left)
  const second = normalizePath(right)
  if (first === second) return true
  if (!first.includes('/') || !second.includes('/')) return false
  return first.endsWith(`/${second}`) || second.endsWith(`/${first}`)
}

function messageText(value: unknown): string {
  if (typeof value === 'string') return value
  const message = asRecord(value)
  if (message === undefined) return ''
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    const item = asRecord(block)
    if (item === undefined || item.type !== 'text') continue
    const text = stringOf(item.text)
    if (text !== undefined) parts.push(text)
  }
  return parts.join('\n')
}

function toolResultText(data: UnknownRecord | undefined): string {
  return messageText(data === undefined ? undefined : data.message)
}

function toolResultFailed(data: UnknownRecord | undefined): boolean {
  if (data === undefined) return false
  if (data.error !== undefined && data.error !== null && data.error !== false) return true
  if (data.isError === true) return true
  const message = asRecord(data.message)
  if (message === undefined) return false
  if (message.isError === true) return true
  const content = message.content
  if (!Array.isArray(content)) return false
  const first = asRecord(content[0])
  return first !== undefined && first.isError === true
}

function errorSummaryOf(data: UnknownRecord, text: string): string {
  const error = data.error
  const direct = stringOf(error)
  if (direct !== undefined) return clip(direct, 160)
  const errorRecord = asRecord(error)
  if (errorRecord !== undefined) {
    for (const key of ['message', 'text', 'reason', 'code']) {
      const value = stringOf(errorRecord[key])
      if (value !== undefined) return clip(value, 160)
    }
  }
  const lines = text.split('\n').map(line => line.trim()).filter(line => line !== '')
  const last = lines.at(-1)
  return clip(last ?? '未知错误', 160)
}

const TRUNCATION_MARKERS: readonly { readonly marker: string; readonly pattern: RegExp }[] = [
  { marker: 'output-capped', pattern: /output capped/i },
  { marker: 'showing-lines', pattern: /showing lines \d+-\d+/i },
  { marker: 'truncated', pattern: /\btruncated\b/i },
  { marker: 'omitted', pattern: /\bomitted\b/i },
  { marker: 'line-truncated', pattern: /line truncated/i },
  { marker: 'bytes-limit', pattern: /字节限制|超出[^。\n]{0,8}字节/ },
]

function markerOf(text: string): string | undefined {
  for (const entry of TRUNCATION_MARKERS) {
    if (entry.pattern.test(text)) return entry.marker
  }
  return undefined
}

const SHOWING_LINES = /showing lines (?<start>\d+)-(?<end>\d+)(?: of (?<total>\d+))?/i
const END_OF_FILE = /end of file - total (?<total>\d+) lines/i
const READ_PATH = /<path>([\s\S]*?)<\/path>/i

function positiveIntIn(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined
  const parsed = Number.parseInt(value, 10)
  return Number.isFinite(parsed) ? parsed : undefined
}

function parseReadFooter(text: string): ReadFooter {
  const showing = SHOWING_LINES.exec(text)
  const eof = END_OF_FILE.exec(text)
  const showingGroups = showing === null ? undefined : showing.groups
  const eofGroups = eof === null ? undefined : eof.groups
  return {
    startLine: showingGroups === undefined ? undefined : positiveIntIn(showingGroups.start),
    endLine: showingGroups === undefined ? undefined : positiveIntIn(showingGroups.end),
    totalLines: eofGroups !== undefined
      ? positiveIntIn(eofGroups.total)
      : showingGroups === undefined ? undefined : positiveIntIn(showingGroups.total),
    eof: eof !== null,
    capped: /output capped/i.test(text),
  }
}

function readPathFromText(text: string): string | undefined {
  const match = READ_PATH.exec(text)
  if (match === null) return undefined
  return stringOf(match[1])
}

function readMetaOf(data: UnknownRecord | undefined): ReadMeta | undefined {
  if (data === undefined) return undefined
  const meta = asRecord(data.meta)
  if (meta === undefined) return undefined
  const path = stringOf(meta.path)
  const offset = numberIn(meta.offset)
  const totalLines = numberIn(meta.totalLines)
  if (path === undefined || offset === undefined || totalLines === undefined) return undefined
  return { path, offset, totalLines, lines: Array.isArray(meta.lines) ? meta.lines : [] }
}

function lastLineNumber(meta: ReadMeta): number {
  let last = meta.offset - 1
  for (const line of meta.lines) {
    const number = numberIn(asRecord(line)?.number)
    if (number !== undefined && number > last) last = number
  }
  return last
}

function readWindowOf(text: string, meta: ReadMeta | undefined, args: UnknownRecord): ReadWindowInfo {
  const footer = parseReadFooter(text)
  const metaLast = meta === undefined ? undefined : lastLineNumber(meta)
  const startLine = meta?.offset ?? footer.startLine ?? numberIn(args.offset) ?? 1
  const endLine = footer.endLine ?? metaLast ?? startLine
  const eof = footer.eof || (meta !== undefined && metaLast !== undefined && metaLast >= meta.totalLines)
  const marker = markerOf(text)
  const metaTruncated = meta !== undefined && metaLast !== undefined && metaLast < meta.totalLines
  const truncated = !eof && (marker !== undefined || footer.startLine !== undefined || metaTruncated)
  return {
    startLine,
    endLine,
    totalLines: footer.totalLines ?? meta?.totalLines,
    eof,
    truncated,
    marker: marker ?? (metaTruncated ? 'read-window' : undefined),
  }
}

const WRITE_TOOLS: readonly string[] = ['write', 'edit', 'apply_patch']
const SUBAGENT_TOOLS: readonly string[] = ['subagent', 'subagent_fork']
/**
 * Tools that execute a command themselves.
 *
 * `run_code` is deliberately absent: in PTC mode it is the program ENTRY, and
 * its `code` text is not an execution. Counting it would both double-count a
 * nested `tools.bash({ command: 'npm test' })` and treat a program that merely
 * mentions a test filename as verified. The nested dispatch records the real
 * execution instead.
 */
const VERIFICATION_TOOLS: readonly string[] = ['bash', 'shell']
const VERIFICATION_PATTERN = /\b(?:vitest|jest|mocha|tsc|oxlint|eslint|lint|test|build)\b/i
const READ_COMPLETION_CLAIM = new RegExp(
  [
    '(?:已|已经)(?:全部|完全|整篇|通篇)?读完',
    '读完了',
    '全文已读',
    '已通读',
    '(?:read|reviewed|went through)\\s+(?:the\\s+)?(?:entire|whole|full)\\s+(?:file|document|source)',
    'read\\s+all\\s+(?:the\\s+)?lines',
  ].join('|'),
  'i',
)

function filePathOfArgs(args: UnknownRecord): string | undefined {
  for (const key of ['file_path', 'path', 'filePath', 'target_file']) {
    const value = stringOf(args[key])
    if (value !== undefined) return value
  }
  return undefined
}

function isWriteTool(name: string): boolean {
  return WRITE_TOOLS.includes(name)
}

function isSubagentTool(name: string): boolean {
  return SUBAGENT_TOOLS.includes(name)
}

function isVerificationCall(name: string, args: UnknownRecord): boolean {
  if (!VERIFICATION_TOOLS.includes(name)) return false
  return VERIFICATION_PATTERN.test(verificationText(name, args))
}

function verificationText(name: string, args: UnknownRecord): string {
  const parts: string[] = [name]
  for (const key of ['command', 'code', 'description']) {
    const value = stringOf(args[key])
    if (value !== undefined) parts.push(value)
  }
  return parts.join('\n')
}

/**
 * The synchronous sliding window over one guarded session's event stream.
 *
 * `observe` never throws: every payload is narrowed structurally. The returned
 * signals are triggers only; deciding whether they become a nudge is the pure
 * rule layer's job.
 */
export class LiveActivityWindow {
  private readonly options: ResolvedSideEvalOptions
  private readonly calls = new Map<string, CallRecord>()
  private edits: FileEditRecord[] = []
  private checks: VerificationRecord[] = []
  private truncated: TruncatedRead[] = []
  private events: ActivitySummary[] = []
  private stepValue = 0
  private turnValue = 0
  private stepsSinceEval = 0
  private consecutiveErrors = 0
  /**
   * A nested PTC dispatch failed inside the current `run_code` and its outer
   * result has not been seen yet. A successful program must not erase the
   * streak it swallowed, or the "same failing command repeated" nudge dies.
   */
  private nestedFailurePending = false
  private lastErrorSummary = ''
  private subagentCalls = 0
  private subagentCompleted = 0
  private assistantSummary = ''

  constructor(options: SideEvalOptions = {}) {
    this.options = resolveOptions(options)
  }

  /** Feed one raw `session/event` payload; returns the rule triggers it raised. */
  observe(event: unknown): readonly ActivitySignal[] {
    const record = asRecord(event)
    if (record === undefined) return []
    const type = stringOf(record.type) ?? ''
    if (type === '') return []
    this.pushSummary(type, numberIn(record.time))
    const data = asRecord(record.data)
    if (type === 'step/start') {
      this.stepValue += 1
      this.stepsSinceEval += 1
      this.prune()
      return []
    }
    if (type === 'turn/start') {
      this.turnValue += 1
      return []
    }
    if (type === 'tool/call') {
      this.stepsSinceEval += 1
      if (this.stepValue === 0) this.stepValue = 1
      return this.onToolCall(data)
    }
    // PTC (Code Mode): the model's step counted once above; each nested
    // `tools.*` dispatch is a sub-call of that same step, never a new one.
    if (type === 'tool/ptc-dispatch-start') return this.onPtcDispatchStart(data)
    if (type === 'tool/ptc-dispatch') return this.onPtcDispatchResult(data)
    if (type === 'tool/result') return this.onToolResult(data)
    if (type === 'assistant/message') return this.onAssistant(data)
    return []
  }

  /** The side-eval call consumed the accumulated steps. */
  markEvaluated(): void {
    this.stepsSinceEval = 0
  }

  /** Clear per-task sliding state when the supervisor advances to a new task. */
  resetTaskWindow(): void {
    this.edits = []
    this.checks = []
    this.truncated.splice(0, this.truncated.length)
  }

  snapshot(): LiveActivitySnapshot {
    const histogram = new Map<string, number>()
    for (const edit of this.edits) histogram.set(edit.path, (histogram.get(edit.path) ?? 0) + 1)
    const fileEditHistogram: Record<string, number> = {}
    for (const [path, count] of histogram) fileEditHistogram[path] = count
    return {
      stepsSinceLastEval: this.stepsSinceEval,
      consecutiveToolErrors: this.consecutiveErrors,
      fileEditHistogram,
      fileEdits: [...this.edits],
      verifications: [...this.checks],
      truncatedReads: this.truncated.map(record => ({ ...record })),
      subagentEvents: { calls: this.subagentCalls, completed: this.subagentCompleted },
      lastAssistantSummary: this.assistantSummary,
      events: [...this.events],
      step: this.stepValue,
      turn: this.turnValue,
    }
  }

  private pushSummary(type: string, time: number | undefined): void {
    if (this.events.length >= this.options.maxEvents) {
      this.events.splice(0, this.events.length - this.options.maxEvents + 1)
    }
    this.events.push({ type, step: this.stepValue, turn: this.turnValue, time: time ?? 0 })
  }

  private prune(): void {
    const cutoff = this.stepValue - (this.options.editWindowSteps - 1)
    this.edits = this.edits.filter(edit => edit.step >= cutoff)
    this.checks = this.checks.filter(check => check.step >= cutoff)
    for (let index = this.truncated.length - 1; index >= 0; index -= 1) {
      if ((this.truncated[index]?.atStep ?? 0) < cutoff) this.truncated.splice(index, 1)
    }
    if (this.edits.length > SIDE_EVAL_MAX_RECORDS) this.edits = this.edits.slice(-SIDE_EVAL_MAX_RECORDS)
    if (this.checks.length > SIDE_EVAL_MAX_RECORDS) this.checks = this.checks.slice(-SIDE_EVAL_MAX_RECORDS)
  }

  private rememberCall(callId: string, name: string, args: UnknownRecord): void {
    this.calls.set(callId, { name, args })
    if (this.calls.size <= SIDE_EVAL_MAX_CALLS) return
    for (const key of this.calls.keys()) {
      this.calls.delete(key)
      break
    }
  }

  private resolveCall(data: UnknownRecord): CallRecord | undefined {
    const ids: (string | undefined)[] = [stringOf(data.callId), stringOf(data.toolCallId)]
    const message = asRecord(data.message)
    const source = asRecord(message?.source)
    if (source !== undefined) ids.push(stringOf(source.callId))
    const content = message?.content
    const firstBlock = Array.isArray(content) ? asRecord(content[0]) : undefined
    if (firstBlock !== undefined) ids.push(stringOf(firstBlock.toolCallId))
    for (const id of ids) {
      if (id === undefined) continue
      const record = this.calls.get(id)
      if (record === undefined) continue
      this.calls.delete(id)
      return record
    }
    return undefined
  }

  private onToolCall(data: UnknownRecord | undefined): ActivitySignal[] {
    if (data === undefined) return []
    const name = stringOf(data.name) ?? ''
    const callId = stringOf(data.callId) ?? ''
    const args = callArgsOf(data.arguments)
    if (name !== '' && callId !== '') this.rememberCall(callId, name, args)
    return this.recordCallActivity(name, args)
  }

  /** One nested PTC dispatch: the same activity as a native `tool/call`. */
  private onPtcDispatchStart(data: UnknownRecord | undefined): ActivitySignal[] {
    if (data === undefined) return []
    const name = stringOf(data.name) ?? ''
    const subCallId = stringOf(data.subCallId) ?? ''
    const args = callArgsOf(data.arguments)
    if (name !== '' && subCallId !== '') this.rememberCall(subCallId, name, args)
    return this.recordCallActivity(name, args)
  }

  private recordCallActivity(name: string, args: UnknownRecord): ActivitySignal[] {
    const signals: ActivitySignal[] = []
    if (isWriteTool(name)) {
      for (const path of declaredWritePaths(name, args)) {
        const normalized = normalizePath(path)
        this.edits.push({ path: normalized, step: this.stepValue })
        this.prune()
        signals.push({ kind: 'edit', path: normalized, step: this.stepValue })
      }
    }
    if (isVerificationCall(name, args)) {
      this.checks.push({ step: this.stepValue, command: clip(verificationText(name, args), 200) })
    }
    if (isSubagentTool(name)) this.subagentCalls += 1
    return signals
  }

  private onToolResult(data: UnknownRecord | undefined): ActivitySignal[] {
    if (data === undefined) return []
    return this.recordToolResult(this.resolveCall(data), data)
  }

  /**
   * One settled PTC dispatch: the same result handling as a native
   * `tool/result`, resolved by `subCallId` against the start record.
   */
  private onPtcDispatchResult(data: UnknownRecord | undefined): ActivitySignal[] {
    if (data === undefined) return []
    const subCallId = stringOf(data.subCallId) ?? ''
    let call: CallRecord | undefined
    if (subCallId !== '') {
      call = this.calls.get(subCallId)
      if (call !== undefined) this.calls.delete(subCallId)
    }
    // A dispatch event repeats the start fields, so a truncated stream that
    // lost the start still yields the right tool identity.
    if (call === undefined) {
      const name = stringOf(data.name) ?? ''
      if (name !== '') call = { name, args: callArgsOf(data.arguments) }
    }
    const content = Array.isArray(data.content) ? data.content : []
    const message: UnknownRecord = { content }
    if (data.isError === true) message.isError = true
    const result: UnknownRecord = { message }
    if (data.error !== undefined) result.error = data.error
    if (data.meta !== undefined) result.meta = data.meta
    const signals = this.recordToolResult(call, result)
    if (toolResultFailed(result)) this.nestedFailurePending = true
    return signals
  }

  private recordToolResult(call: CallRecord | undefined, data: UnknownRecord): ActivitySignal[] {
    const signals: ActivitySignal[] = []
    const text = toolResultText(data)
    const failed = toolResultFailed(data)
    if (failed) {
      this.consecutiveErrors += 1
      this.lastErrorSummary = errorSummaryOf(data, text)
      this.nestedFailurePending = false
      signals.push({ kind: 'tool-error', count: this.consecutiveErrors, summary: this.lastErrorSummary })
    } else if (call?.name === 'run_code' && this.nestedFailurePending) {
      // The program reported success but nested calls failed: keep the streak
      // so the next clean result — not the program's own summary — clears it.
      this.nestedFailurePending = false
    } else {
      this.consecutiveErrors = 0
      this.lastErrorSummary = ''
      this.nestedFailurePending = false
    }
    if (call !== undefined && isSubagentTool(call.name)) this.subagentCompleted += 1
    if (!failed && (call?.name === 'read' || readMetaOf(data) !== undefined)) {
      this.trackRead(data, call?.args, text)
    }
    this.prune()
    return signals
  }

  /**
   * Keep the unread tail of one file armed. A later read starting past the
   * recorded offset resolves the old record; if that page is itself cut off it
   * re-arms a fresh record at the new offset, so paging forward never hides the
   * remainder that is still unread.
   */
  private trackRead(data: UnknownRecord, args: UnknownRecord | undefined, text: string): void {
    const meta = readMetaOf(data)
    const path = meta?.path ?? readPathFromText(text) ?? filePathOfArgs(args ?? {})
    if (path === undefined) return
    const window = readWindowOf(text, meta, args ?? {})
    const index = this.truncated.findIndex(record => sameFile(record.path, path))
    if (index >= 0) {
      const existing = this.truncated[index]
      if (window.eof || window.startLine > existing.atOffset) this.truncated.splice(index, 1)
    }
    if (window.truncated) this.upsertTruncated(normalizePath(path), window.startLine, window.marker ?? 'read-window')
  }

  private upsertTruncated(path: string, offset: number, marker: string): void {
    const index = this.truncated.findIndex(record => sameFile(record.path, path))
    if (index >= 0) {
      const existing = this.truncated[index]
      this.truncated[index] = {
        path: existing.path,
        atStep: this.stepValue,
        atOffset: Math.max(existing.atOffset, offset),
        marker,
      }
      return
    }
    this.truncated.push({ path, atStep: this.stepValue, atOffset: offset, marker })
    if (this.truncated.length > SIDE_EVAL_MAX_TRUNCATIONS) {
      this.truncated.splice(0, this.truncated.length - SIDE_EVAL_MAX_TRUNCATIONS)
    }
  }

  private onAssistant(data: UnknownRecord | undefined): ActivitySignal[] {
    if (data === undefined) return []
    const text = messageText(data.message)
    if (text === '') return []
    this.assistantSummary = tail(text, this.options.assistantTail)
    return READ_COMPLETION_CLAIM.test(text) ? [{ kind: 'reading-claim', text }] : []
  }
}

/** The newest unresolved truncated read, or undefined when the set is empty. */
function latestTruncation(truncations: readonly TruncatedRead[]): TruncatedRead | undefined {
  let latest: TruncatedRead | undefined
  for (const record of truncations) {
    if (latest === undefined || record.atStep >= latest.atStep) latest = record
  }
  return latest
}

/**
 * R1: a write or a 'finished reading' claim touching a file whose last read was
 * cut off. Pure: the caller passes the window state it already holds.
 */
export function truncatedReadNudge(path: string, truncations: readonly TruncatedRead[]): NudgeDraft | undefined {
  const record = truncations.find(item => sameFile(item.path, path))
  if (record === undefined) return undefined
  return {
    rule: 'truncated-read',
    fingerprint: `truncated-read|${record.path}|${record.atOffset}`,
    path,
    text: `文件 ${path} 上次读取已截断且未补读后续行段，请先分段读完剩余内容再修改/下结论。`,
  }
}

/**
 * R2: consecutive tool errors. Fires at every threshold multiple (3, 6, ...) so
 * one long failing streak cannot spend the whole turn budget in one step.
 */
export function toolErrorNudge(count: number, summary: string, threshold = SIDE_EVAL_ERROR_THRESHOLD): NudgeDraft | undefined {
  if (count < threshold || count % threshold !== 0) return undefined
  return {
    rule: 'consecutive-tool-errors',
    fingerprint: `consecutive-tool-errors|${count}`,
    text: `连续 ${count} 次工具报错（${summary}），请换排查方法或检查前提，避免原地重复同一命令。`,
  }
}

/**
 * R3: one file edited repeatedly inside the sliding window with no test/lint/
 * typecheck/build call in that same window.
 */
export function fileThrashNudge(
  path: string,
  edits: readonly FileEditRecord[],
  verifications: readonly VerificationRecord[],
  currentStep: number,
  windowSteps = SIDE_EVAL_EDIT_WINDOW_STEPS,
  threshold = SIDE_EVAL_EDIT_THRESHOLD,
): NudgeDraft | undefined {
  const cutoff = currentStep - (windowSteps - 1)
  const count = edits.filter(edit => edit.step >= cutoff && sameFile(edit.path, path)).length
  if (count < threshold) return undefined
  const verified = verifications.some(check => check.step >= cutoff)
  if (verified) return undefined
  return {
    rule: 'file-thrash',
    fingerprint: `file-thrash|${normalizePath(path)}`,
    path,
    text: `文件 ${path} 已被连续修改 ${count} 次但未运行验证，请先跑测试定位根因。`,
  }
}

/** Map one window trigger to at most one rule draft. */
function draftFor(signal: ActivitySignal, snapshot: LiveActivitySnapshot): NudgeDraft | undefined {
  if (signal.kind === 'edit') {
    return truncatedReadNudge(signal.path, snapshot.truncatedReads)
      ?? fileThrashNudge(signal.path, snapshot.fileEdits, snapshot.verifications, snapshot.step)
  }
  if (signal.kind === 'tool-error') return toolErrorNudge(signal.count, signal.summary)
  const latest = latestTruncation(snapshot.truncatedReads)
  return latest === undefined ? undefined : truncatedReadNudge(latest.path, snapshot.truncatedReads)
}

/* -------------------------------------------------------------------------
 * U12 · the asynchronous LLM side-eval
 *
 * The deterministic rules answer in 0 ms; the async layer answers the question the
 * rules cannot: "is this long run still aligned with its frozen card?". It runs
 * through the shared judge kernel so the budget, the decision table and the
 * prefix-cache message layout are the same ones the evaluator uses.
 * ------------------------------------------------------------------------- */

/** Consecutive chunk-less milliseconds after which a side-eval is abandoned. */
export const SIDE_EVAL_IDLE_TIMEOUT_MS = 20_000

/** Whole-attempt ceiling; a stream that keeps emitting may use all of it. */
export const SIDE_EVAL_TOTAL_TIMEOUT_MS = 45_000

/** Minimum quiet time between two side-eval attempts (contract §4.3.3). */
export const SIDE_EVAL_COOLDOWN_MS = 45_000

/** Steps since the last evaluation that open a side-eval on their own. */
export const SIDE_EVAL_TRIGGER_STEPS = 24

/** Byte ceiling for message 2; message 1 is the frozen card and is never clipped. */
export const SIDE_EVAL_MAX_INCREMENTAL_BYTES = 3 * 1024

/** `finding` ceiling from the contract. */
export const SIDE_EVAL_MAX_FINDING_CHARS = 160

/** `nudge` ceiling from the contract. */
export const SIDE_EVAL_MAX_NUDGE_CHARS = 240

/** Consecutive discussion-only steps that count as a drift signal. */
export const SIDE_EVAL_DISCUSSION_DRIFT_STEPS = 3

/** The reason line recorded when the model reply is not a verdict. */
export const SIDE_EVAL_UNPARSEABLE = '旁路评估返回了不可解析的结果'

/**
 * The static system prompt. It carries the verdict schema, never the run data:
 * the run data travels in the two request messages.
 */
export const SIDE_EVAL_SYSTEM_PROMPT = [
  '你是长线任务的过程旁路评估员（Side-Eval）。你只观察主线的活动摘要，不执行任何工具。',
  '只输出一个 JSON 对象，不要代码块，不要解释。',
  '字段：status（on_track|drifting|spinning|missing_verification|ready_to_claim）、',
  'confidence（high|medium|low）、alignment（aligned|partial|drifted）、',
  'finding（≤160 字，引用具体文件路径或工具现象）、nudge（≤240 字，具体可执行的下一步；status=on_track 时为空字符串）。',
  '当卡片 enforcement=enforce（严格模式）时，主会话禁止直接修改业务代码或执行 shell/测试命令，编辑与验证由子会话完成且不会出现在主会话的 file_edits/verifications 中；此时严禁在 nudge 中要求主会话直接运行命令，也不要仅因主会话 file_edits/verifications 为空而判 missing_verification。',
  '没有证据时用 low confidence；不要编造路径、命令或测试结果。',
].join('\n')

/** Why this attempt exists. */
export type SideEvalTrigger = 'steps' | 'subagent-completed' | 'drift' | 'manual'

/** The verdict's process state. */
export type SideEvalStatus = 'on_track' | 'drifting' | 'spinning' | 'missing_verification' | 'ready_to_claim'

/** How sure the model is; `low` is never injected. */
export type SideEvalConfidence = 'high' | 'medium' | 'low'

/** How far the run has drifted from its frozen card. */
export type SideEvalAlignment = 'aligned' | 'partial' | 'drifted'

/** The decoded verdict (contract §4.3.3). */
export interface SideEvalVerdict {
  readonly status: SideEvalStatus
  readonly confidence: SideEvalConfidence
  readonly alignment: SideEvalAlignment
  /** ≤ {@link SIDE_EVAL_MAX_FINDING_CHARS} characters; cites a path or a tool fact. */
  readonly finding: string
  /** ≤ {@link SIDE_EVAL_MAX_NUDGE_CHARS} characters; empty for `on_track`. */
  readonly nudge: string
}

/** The current L2 task, kept with the frozen card in the static prefix. */
export interface SideEvalTaskCard {
  readonly id?: string
  readonly acceptance?: readonly string[]
  readonly scope?: readonly string[]
}

/** The frozen goal card: identical bytes for the whole run. */
export interface SideEvalFrozenCard {
  readonly goal: string
  readonly acceptance: string
  readonly discipline: string
  readonly goalHash: string
  /**
   * The run's enforcement mode (`enforce` = strict). Absent for an L1 rule-only
   * run; when absent the card text stays byte-identical to the pre-field form.
   */
  readonly enforcement?: EnforcementMode
  /** Present in L2 (supervised) mode; absent for an L1 rule-only run. */
  readonly task?: SideEvalTaskCard
}

/** The model surface the controller may call: the mounted service plus its routes. */
export interface SideEvalLlm {
  readonly prepareCall: PrepareJudgeCall
  readonly routes: readonly JudgeRoute[]
}

interface SideEvalEventBase {
  readonly at: number
  readonly trigger: SideEvalTrigger
  readonly step: number
  readonly turn: number
}

/**
 * One appended observation event. The names are the contract's, and the shape
 * stays transport-neutral so the caller decides where it is appended.
 */
export type SideEvalEvent =
  | (SideEvalEventBase & {
    readonly type: 'side_eval.done'
    readonly status: SideEvalStatus
    readonly confidence: SideEvalConfidence
    readonly alignment: SideEvalAlignment
    readonly finding: string
    readonly model: string
    readonly latencyMs: number
    readonly delivered: boolean
  })
  | (SideEvalEventBase & {
    readonly type: 'side_eval.nudge'
    readonly status: SideEvalStatus
    readonly confidence: SideEvalConfidence
    readonly finding: string
    readonly nudge: string
  })
  | (SideEvalEventBase & {
    readonly type: 'side_eval.skipped'
    readonly reason: string
    /** The judge kernel's classified failure line, when there was one. */
    readonly failure?: string
    readonly latencyMs: number
    readonly code?: string
    readonly model?: string
  })

/** A delivered decision: the verdict plus the nudge it produced, if any. */
export type SideEvalOutcome =
  | {
    readonly ok: true
    readonly verdict: SideEvalVerdict
    readonly model: string
    readonly latencyMs: number
    readonly delivered: boolean
    readonly nudge?: SideEvalNudge
  }
  | {
    readonly ok: false
    readonly reason: string
    readonly failure?: string
    readonly latencyMs: number
    readonly code?: string
    readonly model?: string
  }

/** Extra knobs for the async layer, kept separate from the U11 window knobs. */
export interface SideEvalAsyncOptions {
  /** The mounted llm service and its routes; absent means "never auto-trigger". */
  readonly llm?: SideEvalLlm
  /** The frozen card; absent means every attempt is skipped. */
  readonly frozenCard?: SideEvalFrozenCard
  /**
   * The injection point. U13/U15 pass `message => agent.inject(createUserMessage(...))`;
   * the controller itself never imports an agent type.
   */
  readonly deliver?: (message: string) => void
  /** Where the three `side_eval.*` events go (a store callback, a test sink). */
  readonly onEvent?: (event: SideEvalEvent) => void
  readonly idleTimeoutMs?: number
  readonly totalTimeoutMs?: number
  /** Minimum quiet time between two attempts; 0 disables the cooldown (tests). */
  readonly cooldownMs?: number
  readonly triggerSteps?: number
  readonly maxIncrementalBytes?: number
  /** Caller-supplied message-2 body (window summary, git stat, probe state). */
  readonly incremental?: () => string | Promise<string>
  /**
   * True once the run is finished (`tasks.json.status` or `run.json.phase`).
   *
   * A finished run is an ordinary conversation again: side-eval must not spend a
   * model call or inject a process nudge into whatever the human says next
   * (docs/17 §23.2 S1). The predicate is read on every event, so completion
   * reaches the controller without rebuilding it.
   */
  readonly completed?: () => boolean
  /** Clock injection so a cooldown test never waits 45 s. */
  readonly now?: () => number
}

interface ResolvedSideEvalAsyncOptions {
  readonly llm?: SideEvalLlm
  readonly frozenCard?: SideEvalFrozenCard
  readonly deliver?: (message: string) => void
  readonly onEvent?: (event: SideEvalEvent) => void
  readonly idleTimeoutMs: number
  readonly totalTimeoutMs: number
  readonly cooldownMs: number
  readonly triggerSteps: number
  readonly maxIncrementalBytes: number
  readonly incremental?: () => string | Promise<string>
  readonly completed?: () => boolean
  readonly now: () => number
}

function nonNegativeInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.max(0, Math.floor(value))
}

function resolveAsyncOptions(options: SideEvalAsyncOptions): ResolvedSideEvalAsyncOptions {
  return {
    llm: options.llm,
    frozenCard: options.frozenCard,
    deliver: options.deliver,
    onEvent: options.onEvent,
    idleTimeoutMs: positiveInt(options.idleTimeoutMs, SIDE_EVAL_IDLE_TIMEOUT_MS),
    totalTimeoutMs: positiveInt(options.totalTimeoutMs, SIDE_EVAL_TOTAL_TIMEOUT_MS),
    cooldownMs: nonNegativeInt(options.cooldownMs, SIDE_EVAL_COOLDOWN_MS),
    triggerSteps: positiveInt(options.triggerSteps, SIDE_EVAL_TRIGGER_STEPS),
    maxIncrementalBytes: positiveInt(options.maxIncrementalBytes, SIDE_EVAL_MAX_INCREMENTAL_BYTES),
    incremental: options.incremental,
    completed: options.completed,
    now: options.now ?? Date.now,
  }
}

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && allowed.some(item => item === value)
}

const SIDE_EVAL_STATUSES: readonly SideEvalStatus[] = [
  'on_track', 'drifting', 'spinning', 'missing_verification', 'ready_to_claim',
]

const SIDE_EVAL_CONFIDENCES: readonly SideEvalConfidence[] = ['high', 'medium', 'low']

const SIDE_EVAL_ALIGNMENTS: readonly SideEvalAlignment[] = ['aligned', 'partial', 'drifted']

const UTF8_ENCODER = new TextEncoder()

/** Keep at most `max` bytes of UTF-8 without cutting a code point in half. */
export function clipUtf8(text: string, max: number): string {
  if (UTF8_ENCODER.encode(text).length <= max) return text
  let kept = ''
  let used = 0
  for (const char of text) {
    const bytes = UTF8_ENCODER.encode(char).length
    if (used + bytes > max) break
    kept += char
    used += bytes
  }
  return kept
}

function head(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max)
}

/**
 * Decode one reply into a verdict. `null` means "not a verdict": missing fields,
 * wrong enums or invalid JSON all take the fail-open path, never a throw.
 */
export function parseSideEvalVerdict(raw: string): SideEvalVerdict | null {
  const row = findJsonObject(
    raw,
    obj => isOneOf(obj.status, SIDE_EVAL_STATUSES)
      && isOneOf(obj.confidence, SIDE_EVAL_CONFIDENCES)
      && isOneOf(obj.alignment, SIDE_EVAL_ALIGNMENTS)
      && typeof obj.finding === 'string'
      && typeof obj.nudge === 'string',
  )
  if (row === null) return null
  if (!isOneOf(row.status, SIDE_EVAL_STATUSES)) return null
  if (!isOneOf(row.confidence, SIDE_EVAL_CONFIDENCES)) return null
  if (!isOneOf(row.alignment, SIDE_EVAL_ALIGNMENTS)) return null
  if (typeof row.finding !== 'string' || typeof row.nudge !== 'string') return null
  return {
    status: row.status,
    confidence: row.confidence,
    alignment: row.alignment,
    finding: head(row.finding.trim(), SIDE_EVAL_MAX_FINDING_CHARS),
    nudge: head(row.nudge.trim(), SIDE_EVAL_MAX_NUDGE_CHARS),
  }
}

/** Message 1: the frozen card, byte-identical across every call of one run. */
export function sideEvalCardText(card: SideEvalFrozenCard): string {
  return JSON.stringify({
    kind: 'side_eval_card',
    goal: card.goal,
    acceptance: card.acceptance,
    discipline: card.discipline,
    goal_hash: card.goalHash,
    ...(card.enforcement === undefined ? {} : { enforcement: card.enforcement }),
    ...(card.task === undefined ? {} : { task: card.task }),
  })
}

/** One request message for one prompt segment (never a flattened string). */
function sideEvalMessage(text: string): RequestMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

const SIDE_EVAL_PATH_TOKEN = /(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.*-]+\/?/g

/** Path-like tokens the frozen card names, plus their parent directories. */
function mentionedPaths(card: SideEvalFrozenCard): readonly string[] {
  const sources: string[] = [
    card.goal,
    card.acceptance,
    card.discipline,
    ...(card.task?.acceptance ?? []),
    ...(card.task?.scope ?? []),
  ]
  const found = new Set<string>()
  for (const text of sources) {
    for (const match of text.matchAll(SIDE_EVAL_PATH_TOKEN)) {
      const token = normalizePath(match[0])
      if (token === '') continue
      found.add(token)
      const slash = token.lastIndexOf('/')
      if (slash > 0) found.add(token.slice(0, slash))
    }
  }
  return [...found]
}

function underMentioned(path: string, mentioned: readonly string[]): boolean {
  const target = normalizePath(path)
  return mentioned.some((entry) => {
    const base = entry.endsWith('/') ? entry.slice(0, -1) : entry
    return target === base || target.startsWith(`${base}/`)
  })
}

/** Merge the judge's own signal with the controller's dispose signal. */
function mergeSignals(first: AbortSignal | undefined, second: AbortSignal): AbortSignal {
  if (first === undefined || first === second) return second
  const combine = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any
  if (typeof combine === 'function') return combine([first, second])
  if (first.aborted || second.aborted) {
    const aborted = new AbortController()
    aborted.abort()
    return aborted.signal
  }
  const controller = new AbortController()
  first.addEventListener('abort', () => { controller.abort() }, { once: true })
  second.addEventListener('abort', () => { controller.abort() }, { once: true })
  return controller.signal
}

/**
 * The per-session side-eval observer: window, throttle, delivery.
 *
 * U11 ships the window and the deterministic throttle; U12 attaches the
 * asynchronous LLM verdict on top of the same throttle and forwards it to the
 * injected `deliver` callback.
 *
 * `turn/start` resets the per-turn budget, but the five-step dedupe clock uses
 * the window's monotonic step counter, so one finding stays suppressed across a
 * turn boundary. That choice is locked by `side-eval-rules.spec.ts`.
 */
export class SideEvalController {
  readonly window: LiveActivityWindow
  private readonly handlers: NudgeHandler[] = []
  private readonly options: ResolvedSideEvalOptions
  private readonly asyncOptions: ResolvedSideEvalAsyncOptions
  private readonly lastEmitted = new Map<string, number>()
  private nudgesThisTurn = 0
  private turnSeen = 0
  private inFlight: Promise<SideEvalOutcome> | undefined
  private abort: AbortController | undefined
  private disposed = false
  private lastEvalAt = Number.NEGATIVE_INFINITY
  private subagentSeen = 0
  /** A human message opened this turn and no anomaly has appeared yet. */
  private explicitUserTurn = false

  constructor(options: SideEvalOptions & SideEvalAsyncOptions = {}) {
    this.window = new LiveActivityWindow(options)
    this.options = resolveOptions(options)
    this.asyncOptions = resolveAsyncOptions(options)
  }

  /**
   * The main-line evaluator's outage counter. A side-eval outage is never
   * counted here: this module has no write path to the task ledger and the
   * fail-open contract forbids borrowing the main line's signal for its own.
   */
  get evalUnavailableStreak(): number {
    return 0
  }

  /** True while one background call is running (a second trigger is skipped). */
  get evaluating(): boolean {
    return this.inFlight !== undefined
  }

  /** Subscribe to delivered nudges; the returned function unsubscribes. */
  onNudge(handler: NudgeHandler): () => void {
    this.handlers.push(handler)
    return () => {
      const index = this.handlers.indexOf(handler)
      if (index >= 0) this.handlers.splice(index, 1)
    }
  }

  /**
   * The host's `session/event` emit signature: `(session, event)`.
   *
   * The session handle is ignored; registration can therefore wire this method
   * straight into the emitter without an adapter closure.
   */
  handleSessionEvent(_session: unknown, event: unknown): readonly SideEvalNudge[] {
    return this.observe(event)
  }

  /** Feed one event; returns the nudges that were actually delivered. */
  observe(event: unknown): readonly SideEvalNudge[] {
    if (this.isCompleted()) return []
    // The host emits `turn/start` before the turn's `user/message`, so the
    // boundary clears the flag and the human message sets it.
    const envelope = asRecord(event)
    const type = envelope === undefined ? '' : stringOf(envelope.type) ?? ''
    if (type === 'turn/start') this.explicitUserTurn = false
    else if (type === 'user/message' && isExplicitUserMessage(asRecord(envelope?.data))) {
      this.explicitUserTurn = true
    }
    let signals: readonly ActivitySignal[] = []
    try {
      signals = this.window.observe(event)
    } catch {
      return []
    }
    const snapshot = this.window.snapshot()
    // Any hard anomaly ends the honeymoon: a real error, an off-card write or
    // "talking instead of working" is exactly when a nudge is welcome again.
    if (signals.some(signal => signal.kind === 'tool-error') || this.driftDetected(snapshot)) {
      this.explicitUserTurn = false
    }
    if (snapshot.turn !== this.turnSeen) {
      this.turnSeen = snapshot.turn
      this.nudgesThisTurn = 0
    }
    const emitted: SideEvalNudge[] = []
    for (const signal of signals) {
      const draft = draftFor(signal, snapshot)
      if (draft === undefined) continue
      const nudge = this.deliver(draft, snapshot)
      if (nudge !== undefined) emitted.push(nudge)
    }
    this.maybeEvaluate()
    return emitted
  }

  /** The side-eval call consumed the accumulated steps. */
  markEvaluated(): void {
    this.window.markEvaluated()
  }

  /** Abort any currently in-flight async side-eval call without disposing the controller. */
  abortInFlight(): void {
    this.abort?.abort()
    this.abort = undefined
  }

  /** Clear per-task sliding activity (truncated reads, edits, checks) on task switch. */
  resetTaskWindow(): void {
    this.abortInFlight()
    this.window.resetTaskWindow()
  }

  snapshot(): LiveActivitySnapshot {
    return this.window.snapshot()
  }

  /**
   * Run one asynchronous side-eval now.
   *
   * The returned promise always resolves: fail-open means a timeout, a transport
   * error, an unparseable reply or a missing route is a `side_eval.skipped`
   * event and an `{ ok: false }` outcome, never a rejection.
   */
  evaluate(trigger: SideEvalTrigger = 'manual'): Promise<SideEvalOutcome> {
    const snapshot = this.window.snapshot()
    if (this.disposed) return Promise.resolve(this.skip(trigger, snapshot, 'disposed'))
    if (this.isCompleted()) return Promise.resolve({ ok: false, reason: 'run-completed', latencyMs: 0 })
    if (this.inFlight !== undefined) return Promise.resolve(this.skip(trigger, snapshot, 'in-flight'))
    if (!this.cooldownElapsed()) return Promise.resolve(this.skip(trigger, snapshot, 'cooldown'))
    return this.start(trigger)
  }

  /** Await the evaluation that is running right now, if any. */
  flush(): Promise<void> {
    const current = this.inFlight
    if (current === undefined) return Promise.resolve()
    return current.then(() => undefined, () => undefined)
  }

  /**
   * The `agent/disposed` equivalent: mark the controller dead and abort the
   * in-flight attempt. A late reply is discarded, never delivered.
   */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.abort?.abort()
    this.handlers.length = 0
  }

  /** Open one attempt when a trigger fires and the cooldown has elapsed. */
  private maybeEvaluate(): void {
    if (this.disposed || this.isCompleted() || this.inFlight !== undefined) return
    if (this.asyncOptions.llm === undefined) return
    if (!this.cooldownElapsed()) return
    const trigger = this.triggerOf()
    if (trigger === undefined) return
    void this.start(trigger)
  }

  /** Contract triggers, ordered by how specific they are. */
  private triggerOf(): SideEvalTrigger | undefined {
    const snapshot = this.window.snapshot()
    if (snapshot.stepsSinceLastEval >= this.asyncOptions.triggerSteps) return 'steps'
    if (snapshot.subagentEvents.completed > this.subagentSeen) return 'subagent-completed'
    if (this.driftDetected(snapshot)) return 'drift'
    return undefined
  }

  private cooldownElapsed(): boolean {
    return this.asyncOptions.now() - this.lastEvalAt >= this.asyncOptions.cooldownMs
  }

  /**
   * A finished discussion-only step called no tool but produced assistant text.
   * Three in a row means the run is talking instead of working.
   */
  private driftDetected(snapshot: LiveActivitySnapshot): boolean {
    return this.offCardWrites(snapshot)
      || this.discussionStreak(snapshot) >= SIDE_EVAL_DISCUSSION_DRIFT_STEPS
      || snapshot.consecutiveToolErrors >= SIDE_EVAL_ERROR_THRESHOLD
  }

  /** Every recent write landed outside the paths the frozen card names. */
  private offCardWrites(snapshot: LiveActivitySnapshot): boolean {
    const card = this.asyncOptions.frozenCard
    if (card === undefined || snapshot.fileEdits.length === 0) return false
    const mentioned = mentionedPaths(card)
    if (mentioned.length === 0) return false
    return snapshot.fileEdits.every(edit => !underMentioned(edit.path, mentioned))
  }

  private discussionStreak(snapshot: LiveActivitySnapshot): number {
    let streak = 0
    for (let step = snapshot.step - 1; step >= 1 && streak < SIDE_EVAL_DISCUSSION_DRIFT_STEPS; step -= 1) {
      const events = snapshot.events.filter(item => item.step === step)
      const calledTool = events.some(item => item.type === 'tool/call'
        || item.type === 'tool/ptc-dispatch-start'
        || item.type === 'tool/ptc-dispatch')
      const spoke = events.some(item => item.type === 'assistant/message')
      if (calledTool || !spoke) break
      streak += 1
    }
    return streak
  }

  private start(trigger: SideEvalTrigger): Promise<SideEvalOutcome> {
    const snapshot = this.window.snapshot()
    this.lastEvalAt = this.asyncOptions.now()
    this.subagentSeen = snapshot.subagentEvents.completed
    const abort = new AbortController()
    this.abort = abort
    const promise = this.run(trigger, abort, snapshot).finally(() => {
      if (this.inFlight === promise) this.inFlight = undefined
      if (this.abort === abort) this.abort = undefined
    })
    this.inFlight = promise
    return promise
  }

  /** One background attempt; never throws. */
  private async run(
    trigger: SideEvalTrigger,
    abort: AbortController,
    snapshot: LiveActivitySnapshot,
  ): Promise<SideEvalOutcome> {
    const startedAt = this.asyncOptions.now()
    const llm = this.asyncOptions.llm
    const card = this.asyncOptions.frozenCard
    if (card === undefined) {
      return this.skip(trigger, snapshot, 'no-card', {
        latencyMs: this.asyncOptions.now() - startedAt,
        failure: '未提供冻结目标卡',
      })
    }
    if (llm === undefined || llm.routes.length === 0) {
      return this.skip(trigger, snapshot, 'no-model', {
        latencyMs: this.asyncOptions.now() - startedAt,
        failure: '旁路评估模型不可用：未挂载 llm.prepareCall 或没有可用路由',
      })
    }
    try {
      const messages = await this.messagesFor(card, snapshot)
      const aborted = new Promise<never>((_resolve, reject) => {
        if (abort.signal.aborted) {
          reject(new Error('side-eval disposed'))
          return
        }
        abort.signal.addEventListener('abort', () => { reject(new Error('side-eval disposed')) }, { once: true })
      })
      void aborted.catch(() => {})
      let outcome: JudgeRouteResult<SideEvalVerdict>
      try {
        outcome = await Promise.race([
          callJudge<SideEvalVerdict>({
            prepareCall: (config, signal, configure) => this.prepareSideEvalCall(
              llm.prepareCall,
              config,
              signal,
              configure,
              abort.signal,
            ),
            routes: llm.routes,
            system: SIDE_EVAL_SYSTEM_PROMPT,
            messages,
            decode: parseSideEvalVerdict,
            unparseableMessage: SIDE_EVAL_UNPARSEABLE,
            idleTimeoutMs: this.asyncOptions.idleTimeoutMs,
            totalTimeoutMs: this.asyncOptions.totalTimeoutMs,
            tools: [],
          }),
          aborted,
        ])
      } catch {
        // Completion aborts the in-flight call; that abort is not a process
        // event on a finished run, so it must not write `side_eval.skipped`.
        if (this.isCompleted()) {
          return { ok: false, reason: 'run-completed', latencyMs: this.asyncOptions.now() - startedAt }
        }
        return this.skip(
          trigger,
          snapshot,
          this.disposed ? 'disposed' : 'aborted',
          { latencyMs: this.asyncOptions.now() - startedAt },
        )
      }
      const latencyMs = this.asyncOptions.now() - startedAt
      if (this.disposed) return this.skip(trigger, snapshot, 'disposed', { latencyMs })
      // The run can finish WHILE the model call is in flight. One check here
      // covers both the unavailable and the parsed reply: nothing below awaits,
      // so the answer cannot change between this line and the verdict path.
      if (this.isCompleted()) return { ok: false, reason: 'run-completed', latencyMs }
      if (!outcome.ok) {
        return this.skip(trigger, snapshot, 'unavailable', {
          latencyMs,
          model: outcome.model,
          failure: outcome.failure,
          ...(outcome.code === undefined ? {} : { code: outcome.code }),
        })
      }
      const parsed = outcome.value
      if (parsed === undefined) {
        return this.skip(trigger, snapshot, 'unparseable', { latencyMs, model: outcome.model })
      }
      this.window.markEvaluated()
      const nudge = this.verdictNudge(parsed)
      const delivered = nudge === undefined ? false : this.inject(nudge.message)
      this.record({
        type: 'side_eval.done',
        at: this.asyncOptions.now(),
        trigger,
        step: snapshot.step,
        turn: snapshot.turn,
        status: parsed.status,
        confidence: parsed.confidence,
        alignment: parsed.alignment,
        finding: parsed.finding,
        model: outcome.model,
        latencyMs,
        delivered,
      })
      if (nudge === undefined) return { ok: true, verdict: parsed, model: outcome.model, latencyMs, delivered: false }
      if (delivered) {
        this.record({
          type: 'side_eval.nudge',
          at: this.asyncOptions.now(),
          trigger,
          step: snapshot.step,
          turn: snapshot.turn,
          status: parsed.status,
          confidence: parsed.confidence,
          finding: parsed.finding,
          nudge: parsed.nudge,
        })
      } else {
        this.record({
          type: 'side_eval.skipped',
          at: this.asyncOptions.now(),
          trigger,
          step: snapshot.step,
          turn: snapshot.turn,
          reason: 'deliver-failed',
          latencyMs,
          model: outcome.model,
        })
      }
      return { ok: true, verdict: parsed, model: outcome.model, latencyMs, delivered, nudge }
    } catch {
      return this.skip(trigger, snapshot, 'crashed', { latencyMs: this.asyncOptions.now() - startedAt })
    }
  }

  /** True when either ledger says the run is over; side-eval stays silent then. */
  private isCompleted(): boolean {
    try {
      return this.asyncOptions.completed?.() === true
    } catch {
      // A broken predicate must not resurrect process noise on a finished run.
      return true
    }
  }

  /**
   * Whether an async verdict may become a nudge at all (docs/17 §23.2).
   *
   * Two independent brakes:
   *   1. a fresh human message, before any anomaly, is not second-guessed;
   *   2. in `enforce` mode the main session's empty `file_edits`/`verifications`
   *      are expected (subagents do the work), so only hard signals survive:
   *      `spinning`, the consecutive-error threshold, or an off-card write.
   */
  private nudgeAllowed(verdict: SideEvalVerdict): boolean {
    if (this.explicitUserTurn) return false
    const card = this.asyncOptions.frozenCard
    if (card?.enforcement !== 'enforce') return true
    if (verdict.status === 'spinning') return true
    const snapshot = this.window.snapshot()
    if (snapshot.consecutiveToolErrors >= this.options.errorThreshold) return true
    return this.offCardWrites(snapshot)
  }

  /**
   * Turn an injectable verdict into a draft and run it through the SAME throttle
   * U11 uses (per-turn cap + five-step fingerprint dedupe). `undefined` means
   * "suppressed", not "no verdict". The async channel is the injected `deliver`
   * callback only, so a caller that wires both never double-injects.
   */
  private verdictNudge(verdict: SideEvalVerdict): SideEvalNudge | undefined {
    if (verdict.status === 'on_track') return undefined
    if (verdict.confidence === 'low') return undefined
    if (verdict.nudge.trim() === '') return undefined
    if (!this.nudgeAllowed(verdict)) return undefined
    const draft: NudgeDraft = {
      rule: 'llm-verdict',
      fingerprint: `llm-verdict|${verdict.status}|${verdict.finding}`,
      text: verdict.nudge,
    }
    return this.accept(draft, this.window.snapshot())
  }

  /** Call the injected injection point; a throwing impl is a skip, never a crash. */
  private inject(message: string): boolean {
    const deliver = this.asyncOptions.deliver
    if (deliver === undefined) return false
    try {
      deliver(message)
      return true
    } catch {
      return false
    }
  }

  private async messagesFor(
    card: SideEvalFrozenCard,
    snapshot: LiveActivitySnapshot,
  ): Promise<readonly RequestMessage[]> {
    let increment = this.defaultIncrement(snapshot)
    const provider = this.asyncOptions.incremental
    if (provider !== undefined) {
      try {
        increment = await provider()
      } catch {
        increment = this.defaultIncrement(snapshot)
      }
    }
    return [
      sideEvalMessage(sideEvalCardText(card)),
      sideEvalMessage(clipUtf8(increment, this.asyncOptions.maxIncrementalBytes)),
    ]
  }

  /** Message 2: the bounded window summary the caller can extend with git/probes. */
  private defaultIncrement(snapshot: LiveActivitySnapshot): string {
    return JSON.stringify({
      steps_since_last_eval: snapshot.stepsSinceLastEval,
      step: snapshot.step,
      turn: snapshot.turn,
      consecutive_tool_errors: snapshot.consecutiveToolErrors,
      file_edits: Object.entries(snapshot.fileEditHistogram).slice(0, 12),
      verifications: snapshot.verifications.slice(-5).map(check => check.command),
      truncated_reads: snapshot.truncatedReads.map(read => read.path),
      subagent_events: snapshot.subagentEvents,
      assistant_tail: snapshot.lastAssistantSummary.slice(-600),
    })
  }

  /**
   * Forward the judge clock signal, additionally aborted by `dispose()`, into
   * both `prepareCall` and the stream so a disposal stops the provider request.
   */
  private prepareSideEvalCall(
    prepareCall: PrepareJudgeCall,
    config: Record<string, unknown>,
    signal: AbortSignal | undefined,
    configure: ConfigureJudgeCall | undefined,
    outer: AbortSignal,
  ): Promise<JudgePrepared> {
    return prepareCall(config, mergeSignals(signal, outer), configure).then(prepared => ({
      ...prepared,
      stream: (options: Record<string, unknown>) => {
        const streamSignal = options.signal
        return prepared.stream({
          ...options,
          signal: mergeSignals(streamSignal instanceof AbortSignal ? streamSignal : undefined, outer),
        })
      },
    }))
  }

  /** Record one fail-open outcome; the only shape a side-eval failure takes. */
  private skip(
    trigger: SideEvalTrigger,
    snapshot: LiveActivitySnapshot,
    reason: string,
    extra: {
      readonly latencyMs?: number
      readonly code?: string
      readonly model?: string
      readonly failure?: string
    } = {},
  ): SideEvalOutcome {
    const latencyMs = extra.latencyMs ?? 0
    this.record({
      type: 'side_eval.skipped',
      at: this.asyncOptions.now(),
      trigger,
      step: snapshot.step,
      turn: snapshot.turn,
      reason,
      latencyMs,
      ...(extra.code === undefined ? {} : { code: extra.code }),
      ...(extra.model === undefined ? {} : { model: extra.model }),
      ...(extra.failure === undefined ? {} : { failure: extra.failure }),
    })
    return {
      ok: false,
      reason,
      latencyMs,
      ...(extra.code === undefined ? {} : { code: extra.code }),
      ...(extra.model === undefined ? {} : { model: extra.model }),
      ...(extra.failure === undefined ? {} : { failure: extra.failure }),
    }
  }

  private record(event: SideEvalEvent): void {
    const sink = this.asyncOptions.onEvent
    if (sink === undefined) return
    try {
      sink(event)
    } catch {
      // Fail-open: a broken sink must never interrupt the host's event bus.
    }
  }

  /** Throttle one draft; the shared cap and dedupe. No dispatch. */
  private accept(draft: NudgeDraft, snapshot: LiveActivitySnapshot): SideEvalNudge | undefined {
    if (this.nudgesThisTurn >= this.options.maxNudgesPerTurn) return undefined
    const last = this.lastEmitted.get(draft.fingerprint)
    if (last !== undefined && snapshot.step - last < this.options.dedupeSteps) return undefined
    this.lastEmitted.set(draft.fingerprint, snapshot.step)
    this.pruneDedupe(snapshot.step)
    this.nudgesThisTurn += 1
    return {
      ...draft,
      step: snapshot.step,
      turn: snapshot.turn,
      message: `<supervisor_nudge>\n${draft.text}\n</supervisor_nudge>`,
    }
  }

  /** Throttle one draft and hand the survivors to every subscribed listener. */
  private deliver(draft: NudgeDraft, snapshot: LiveActivitySnapshot): SideEvalNudge | undefined {
    const nudge = this.accept(draft, snapshot)
    if (nudge === undefined) return undefined
    for (const handler of this.handlers) {
      try {
        handler(nudge)
      } catch {
        // Fail-open: a broken listener must never interrupt the host's event bus.
      }
    }
    return nudge
  }

  /** Keep the dedupe map bounded on long runs. */
  private pruneDedupe(step: number): void {
    const horizon = this.options.dedupeSteps * 4
    for (const [fingerprint, at] of this.lastEmitted) {
      if (step - at >= horizon) this.lastEmitted.delete(fingerprint)
    }
  }
}

/** Contract alias: U12 refers to the observer half by this name. */
export { SideEvalController as SideEvalObserver }
