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
  MESSAGE_PROJECTION_EVENT_TYPES,
  assertSourceEventReferences,
  isSurfaceEligibleType,
  validateSessionEventData,
  validateSurfaceMetadata,
  type SessionEvent,
  type SessionSeq,
} from '@deepseek-ai/dsh-session'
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
import { diagnose, overridableDiagnosticKeys } from '../redline/diagnose'

// ── host service faces (structural: never assume more than we consume) ───────

interface SessionObservationOptionsFace {
  readonly projectionMode?: 'all' | 'none'
  readonly signal?: AbortSignal
}

/** `ctx.sessionQuery`, as far as the capture consumes it. */
interface SessionQueryFace {
  observeSession?(sessionId: string, options?: SessionObservationOptionsFace): Promise<unknown>
  readSurface?(sessionId: string): Promise<unknown>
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

/** 观察租约的 cursor：真实 DSH 用 -1 表示空日志，其余必须是非负整数。 */
function cursorValueOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= -1 ? value : null
}

/** 只读探测租约原始日志是否非空；events getter 抛错留给 assemble 报 diagnostic-unavailable。 */
function observationLogIsNonEmpty(observation: Record<string, unknown>): boolean {
  try {
    const raw = observation.events
    return Array.isArray(raw) && raw.length > 0
  } catch {
    return false
  }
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

// ── current model surface (same observation cut) ────────────────────────────

interface ResolvedSurface {
  readonly events: readonly unknown[]
  /** true ⟺ 事件来自 `sessionQuery.readSurface`，必须再与 observation 日志证明同一 cut。 */
  readonly fromReadSurface: boolean
}

interface FoldedSurface {
  readonly events: readonly unknown[]
  readonly identityOk: boolean
}

interface SurfaceNode {
  readonly event: unknown
  readonly seq: number | null
  prev: SurfaceNode | null
  next: SurfaceNode | null
}

/**
 * DSH `foldSurface` 用到的 JSON 深相等（与 `dsh-session-store/src/surface.ts` 逐字同义）：
 * tool/result 替换除 `message.content` 外的所有字段必须保持不变。
 */
function isDeepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    return a.every((item, index) => isDeepEqualJson(item, b[index]))
  }
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  const aRecord = a as Record<string, unknown>
  const bRecord = b as Record<string, unknown>
  const aKeys = Object.keys(aRecord)
  if (aKeys.length !== Object.keys(bRecord).length) return false
  return aKeys.every(key => Object.hasOwn(bRecord, key) && isDeepEqualJson(aRecord[key], bRecord[key]))
}

/**
 * 对应 DSH `foldSurface` 的 `assertDeveloperHeader`（`dsh-session-store/src/surface.ts`）：
 * developer/message 先做 `validateSessionEventData`；带 `headerSeq` 时必须指向更早的
 * request/header，且每个 tool-addition 在该 header 的工具表里恰好命中一个完整定义。
 * 抛错由折叠循环捕获并转成 `identityOk=false`（fail-closed），诊断本身不抛给调用方。
 */
function assertDeveloperHeaderOf(event: SessionEvent, read: (seq: number) => unknown): void {
  if (event.type !== 'developer/message') return
  validateSessionEventData(event, `developer/message at seq ${String(event.seq)}`)
  // 逐字对齐安装树 DSH 0.3.0-rc.3 `dsh-session-store/src/surface.ts` 的
  // `assertDeveloperHeader`：畸形 data/message/content 在 DSH 里会产生 TypeError
  // （例如 data 为 null 时读 headerSeq，headerSeq 存在时读 message.content，
  // content 含 null 块时读 block.type；data 是原始值时属性访问按 JS 规则返回
  // undefined 而不是抛错）。这里保留同样的属性访问，由折叠循环的 try/catch
  // 统一转成 identityOk=false（拒绝即 fail-closed），既不放行 DSH 拒绝的日志，
  // 也不比 DSH 多拒绝它接受的日志。
  const data = event.data as unknown as { headerSeq?: unknown }
  const headerSeq = data.headerSeq
  if (headerSeq === undefined) return
  const headerSeqNumber = headerSeq as number
  const headerEvent = recordOf(read(headerSeqNumber)) as { type?: string; data?: unknown } | null
  if (headerSeqNumber >= event.seq || headerEvent?.type !== 'request/header') {
    throw new Error('developer/message headerSeq must reference an earlier request/header')
  }
  const content = (data as unknown as { message: { content: Iterable<unknown> } }).message.content
  for (const block of content) {
    const blockRecord = block as { type?: unknown; toolName?: unknown }
    if (blockRecord.type !== 'tool-addition') continue
    const header = (headerEvent.data as { header: { tools?: readonly unknown[] } }).header
    const tools = header.tools
    const definitions = tools?.filter(tool => (tool as { name?: unknown }).name === blockRecord.toolName) ?? []
    if (definitions.length !== 1) {
      throw new Error(`developer/message tool-addition "${String(blockRecord.toolName)}" must name exactly one tool in headerSeq ${String(headerSeqNumber)}`)
    }
    const definition = definitions[0] as { description?: unknown; parameters?: unknown; deferLoading?: unknown }
    if (typeof definition.description !== 'string' || recordOf(definition.parameters) === null) {
      throw new Error(`developer/message tool-addition "${String(blockRecord.toolName)}" requires a complete tool definition in headerSeq ${String(headerSeqNumber)}`)
    }
    if (Object.hasOwn(definition, 'deferLoading') && definition.deferLoading !== true) {
      throw new Error('developer/message referenced tool deferLoading must be true when present')
    }
  }
}

/** DSH 安装树 0.3.0-rc.3 的 `image/offload` 索引判定（非负安全整数且不是 -0）。 */
function isCanonicalProjectionIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

/**
 * 对应安装树 DSH 0.3.0-rc.3 `dsh-compaction-image-offload/src/project-message.ts`
 * 的 `offloadMessageImages`：校验并返回投影后的消息副本。诊断只需要拒绝/接受结论，
 * 不把投影消息用于展示；但畸形消息（content 非数组、块为 null 等）在 DSH 中会抛
 * TypeError，这里保持同样的属性访问让异常自然抛出，由外层统一转 identityOk=false。
 */
function offloadMessageImagesOf(message: unknown, indexes: readonly number[]): Record<string, unknown> {
  let imageIndex = 0
  let selected = 0
  const visit = (blocks: readonly unknown[]): readonly unknown[] => {
    let next: unknown[] | undefined
    for (const [index, block] of blocks.entries()) {
      let projected = block
      const blockRecord = block as { type?: unknown; offloaded?: unknown }
      if (blockRecord.type === 'image') {
        if (imageIndex === indexes[selected]) {
          if (blockRecord.offloaded === true) throw new Error(`image/offload: image index ${imageIndex} is already offloaded`)
          projected = { ...(block as Record<string, unknown>), offloaded: true }
          selected += 1
        }
        imageIndex += 1
      }
      if (projected !== block) next ??= blocks.slice(0, index)
      next?.push(projected)
    }
    return next ?? blocks
  }
  const content = (message as { content: readonly unknown[] }).content
  const projectedContent = visit(content)
  if (selected !== indexes.length) throw new Error(`image/offload: image index ${indexes[selected]} does not exist`)
  return { ...(message as Record<string, unknown>), content: projectedContent }
}

/**
 * 对应安装树 DSH 0.3.0-rc.3 `dsh-compaction-image-offload/src/projection.ts`
 * 的 `imageOffloadProjection.project`。仓库 devDependency 0.2.3-alpha.4 的
 * `@deepseek-ai/dsh-session` / `@deepseek-ai/dsh-session-store` 源文件与安装树
 * 0.3.0-rc.3 已逐字核对一致，但未发布该 message projection 定义包；因此按源码语义
 * 在本地实现校验，并复用 `MESSAGE_PROJECTION_EVENT_TYPES` 判断哪些事件必须有投影。
 */
function projectImageOffloadOf(
  event: SessionEvent,
  events: readonly unknown[],
  baseSeq: number,
  isCurrentNode: (seq: number) => boolean,
  projectedMessages: ReadonlyMap<number, unknown>,
): ReadonlyMap<number, unknown> {
  const data: unknown = event.data
  if (!isRecordValue(data) || Object.keys(data).length !== 1 || !Array.isArray(data['targets']) || data['targets'].length === 0) {
    throw new Error('image/offload: data must contain a nonempty targets array')
  }
  const messages = new Map<number, unknown>()
  for (const target of data['targets'] as unknown[]) {
    if (!isRecordValue(target) || Object.keys(target).length !== 2 || !isCanonicalProjectionIndex(target['seq'])
      || !Array.isArray(target['imageIndexes']) || target['imageIndexes'].length === 0) {
      throw new Error('image/offload: each target must contain a seq and nonempty imageIndexes')
    }
    const seq = target['seq']
    if (messages.has(seq)) throw new Error(`image/offload: duplicate target seq ${seq}`)
    if (!isCurrentNode(seq)) throw new Error(`image/offload: target seq ${seq} is not a current surface node`)
    const source = recordOf(events[seq - baseSeq])
    if (source?.type !== 'user/message' && source?.type !== 'tool/result') {
      throw new Error(`image/offload: target seq ${seq} must be user/message or tool/result`)
    }
    let previous = -1
    for (const index of target['imageIndexes'] as unknown[]) {
      if (!isCanonicalProjectionIndex(index) || index <= previous) {
        throw new Error('image/offload: imageIndexes must be strictly increasing non-negative safe integers')
      }
      previous = index
    }
    const sourceData = recordOf(source.data)
    if (sourceData === null) throw new Error('image/offload: target event data must be an object')
    const message = projectedMessages.get(seq)
      ?? (source.type === 'user/message' ? source.data : sourceData.message)
    messages.set(seq, offloadMessageImagesOf(message, target['imageIndexes'] as number[]))
  }
  return messages
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 对应 DSH `foldSurface` 的 `assertToolResultRewrite`：tool/result 替换只能改写一个当前
 * surface 上的 tool/result，且只允许改 `message.content`（callId 等其他字段必须原样）。
 */
function assertToolResultRewriteOf(
  event: SessionEvent,
  shadowedSeqs: readonly number[],
  read: (seq: number) => unknown,
): void {
  if (event.type !== 'tool/result') return
  if (shadowedSeqs.length !== 1) {
    throw new Error('tool/result surface replacement must rewrite exactly one current node')
  }
  for (const originalSeq of shadowedSeqs) {
    const original = read(originalSeq) as { type?: unknown; data?: unknown } | null | undefined
    if (original?.type !== 'tool/result') {
      throw new Error('tool/result surface replacement must target a current tool/result')
    }
    // 逐字对齐安装树 DSH 0.3.0-rc.3 `assertToolResultRewrite` 的对象展开语义：
    // 不做 recordOf 预检；`{...data}` 与 `{...data.message, content: null}` 对原始值 /
    // null message 按 JS 对象展开规则得到 `{}` / `{content:null}`，与 DSH 同接受同拒绝。
    // data 本身为 null/undefined 时读取 `.message` 会像 DSH 一样抛 TypeError，由折叠循环
    // 捕获后转成 identityOk=false（fail-closed），不额外更松也不更严。
    const originalData = original.data
    const replacementData = (event as unknown as { data?: unknown }).data
    const originalMessage = (originalData as { message?: unknown }).message
    const replacementMessage = (replacementData as { message?: unknown }).message
    const originalRest: Record<string, unknown> = { ...(originalData as Record<string, unknown>) }
    const replacementRest: Record<string, unknown> = { ...(replacementData as Record<string, unknown>) }
    originalRest.message = { ...(originalMessage as Record<string, unknown>), content: null }
    replacementRest.message = { ...(replacementMessage as Record<string, unknown>), content: null }
    if (!isDeepEqualJson(originalRest, replacementRest)) {
      throw new Error('tool/result surface replacement may change only content')
    }
  }
}

/**
 * 对应 DSH `foldSurface` 的 `assertSystemHeadRewrite`：替换覆盖 surface 节点 0 且它是
 * system/message 时，替换事件必须是 system/message 且只覆盖这一个节点。
 */
function assertSystemHeadRewriteOf(
  event: SessionEvent,
  startIsHead: boolean,
  headEvent: unknown,
  shadowedSeqs: readonly number[],
): void {
  if (!startIsHead) return
  if (typeOf(headEvent) !== 'system/message') return
  if (event.type !== 'system/message' || shadowedSeqs.length !== 1) {
    throw new Error('surface replace: node 0 holds the system prompt and may be rewritten only by a system/message over exactly that node')
  }
}

/**
 * 从同一 observation cut 的原始日志折叠当前模型 surface（`readSurface` 不可用时的回退，
 * 以及 `readSurface` 可用时对原始日志的同一份校验）。
 *
 * 校验规则对齐 DSH `foldSurface` 的 surfaceOp 与替换校验（`dsh-session-store/src/surface.ts`；仓库 devDependency
 * 0.2.3-alpha.4 与安装树 DSH 0.3.0-rc.3 的该文件已逐字核对一致）：
 *   · `validateSurfaceMetadata`（直接复用 `@deepseek-ai/dsh-session`）：surface-eligible 事件
 *     必须带合法 `surfaceOp`（`append` 或恰好三键的 `replace`）；非 surface-eligible 事件
 *     不得携带 `surfaceOp`/`sourceEventSeqs`（未知 ignorable 记录按 DSH 规则原样忽略）；
 *     `replace` 端点必须是非负安全整数、指向更早事件，且 `sourceEventSeqs` 形状合法；
 *   · `assertDeveloperHeader`（本文件 `assertDeveloperHeaderOf`，调用 DSH
 *     `validateSessionEventData`）：developer/message 的 headerSeq/tool-addition 合法性；
 *   · `assertSourceEventReferences`（直接复用 `@deepseek-ai/dsh-session`）：
 *     `sourceEventSeqs` 必须覆盖全部被替换的当前 surface 节点；
 *   · `assertToolResultRewrite`（本文件 `assertToolResultRewriteOf`）：tool/result 替换必须
 *     目标当前 tool/result，且只改 `message.content`（callId 等不变）；
 *   · `assertSystemHeadRewrite`（本文件 `assertSystemHeadRewriteOf`）：只有 system/message
 *     能以单节点替换改写头部 system/message。
 *   · `image/offload` message projection（安装树 DSH 0.3.0-rc.3
 *     `dsh-compaction-image-offload/src/projection.ts` 与 `project-message.ts`）：
 *     每个 `MESSAGE_PROJECTION_EVENT_TYPES` 事件都必须被解释；`image/offload` 的
 *     targets 形状、目标为当前 surface 的 user/message 或 tool/result、imageIndexes
 *     非空且严格递增、目标图片存在且未 already offloaded（含跨事件累积的投影消息
 *     状态）都必须成立；其它未实现的投影类型同样 fail-closed。
 * 任何违反都把 `identityOk` 置为 false，由调用方报告 incomplete/readOnly；诊断本身不抛错，
 * 也绝不静默丢掉 surface-eligible 事件（非法事件按 append 留在结果里便于如实展示）。
 *
 * 短路与成本：用 `Map<seq, node>` + 双向链表维护 surface，合法日志每条事件最多入表/出表
 * 一次；一旦遇到首个非法事件（seq 不连续、元数据/四类校验失败、替换端点缺失或 start 在
 * end 之后），先把该 surface-eligible 事件追加到展示结果（不应用非法替换），随后立即
 * 停止折叠剩余原始事件——不再反复走到链尾，也不让链表继续增长。因此反向替换长序列不会
 * 退化成 O(n^2)；校验本身的负载相关成本（sourceEventSeqs 元素、header 工具表扫描、
 * tool/result 元数据深比较）按实际输入计，见 docs/19 §4.3。
 */
function foldCurrentSurface(rawEvents: readonly unknown[]): FoldedSurface {
  let head: SurfaceNode | null = null
  let tail: SurfaceNode | null = null
  const bySeq = new Map<number, SurfaceNode>()
  const projectedMessages = new Map<number, unknown>()
  let identityOk = true
  const read = (seq: number): unknown => {
    // 与 DSH foldSurface 的 read 逐字同义（baseSeq=0）：`seq - 0` 的数值强制转换、
    // 越界/非整数下标返回 undefined，供 developer/message 的畸形 headerSeq 边界对齐。
    const index = (seq) - 0
    return index < rawEvents.length ? rawEvents[index] : undefined
  }

  const appendNode = (event: unknown, seq: number | null): boolean => {
    let unique = true
    if (seq !== null && bySeq.has(seq)) {
      identityOk = false
      unique = false
    }
    const node: SurfaceNode = { event, seq, prev: tail, next: null }
    if (tail === null) head = node
    else tail.next = node
    tail = node
    if (seq !== null && !bySeq.has(seq)) bySeq.set(seq, node)
    return unique
  }

  for (let index = 0; index < rawEvents.length; index += 1) {
    const event = rawEvents[index]
    const type = typeOf(event)
    const seq = seqOf(event)
    const eligible = isSurfaceEligibleType(type)
    // DSH foldSurface 要求事件 seq 从 0 连续；不连续即拒绝并短路，保留该事件用于安全展示。
    if (seq === null || seq !== index) {
      identityOk = false
      if (eligible) appendNode(event, seq)
      break
    }
    let op: ReturnType<typeof validateSurfaceMetadata>
    try {
      op = validateSurfaceMetadata(event as SessionEvent)
    } catch {
      identityOk = false
      if (eligible) appendNode(event, seq)
      break
    }
    try {
      assertDeveloperHeaderOf(event as SessionEvent, read)
    } catch {
      identityOk = false
      if (eligible) appendNode(event, seq)
      break
    }
    // DSH foldSurface(events, currentSessionMessageProjections) 在 surfaceOp 处理前
    // 先回放 message projection：`image/offload` 必须通过安装树 imageOffloadProjection
    // 的完整校验（目标须是当前 surface 的 user/message 或 tool/result、索引严格递增、
    // 目标图片存在且未 offloaded 等），否则 DSH foldSurface 抛错。回退折叠同样把它
    // 视为身份不可核验（fail-closed），而不是当作无关日志事件忽略。
    if (MESSAGE_PROJECTION_EVENT_TYPES.has(type)) {
      try {
        if (type !== 'image/offload') {
          throw new Error(`session event "${type}" has no fallback message projection definition`)
        }
        const projected = projectImageOffloadOf(event as SessionEvent, rawEvents, 0, targetSeq => bySeq.has(targetSeq), projectedMessages)
        for (const [targetSeq, message] of projected) projectedMessages.set(targetSeq, message)
      } catch {
        identityOk = false
        if (eligible) appendNode(event, seq)
        break
      }
      continue
    }
    if (!eligible || op === undefined) continue
    if (op === 'append') {
      if (!appendNode(event, seq)) break
      continue
    }
    const startNode = bySeq.get(op.startSeq)
    const endNode = bySeq.get(op.endSeq)
    if (startNode === undefined || endNode === undefined) {
      identityOk = false
      appendNode(event, seq)
      break
    }
    const removed: SurfaceNode[] = []
    let cursor: SurfaceNode | null = startNode
    while (cursor !== null && cursor !== endNode) {
      removed.push(cursor)
      cursor = cursor.next
    }
    if (cursor === null) {
      // start 在 end 之后：顺序非法。
      identityOk = false
      appendNode(event, seq)
      break
    }
    removed.push(endNode)
    const shadowedSeqs: number[] = []
    for (const node of removed) {
      if (node.seq === null) {
        identityOk = false
        break
      }
      shadowedSeqs.push(node.seq)
    }
    if (!identityOk) {
      appendNode(event, seq)
      break
    }
    try {
      // 这里的 seq 已由 fold 的连续整数身份校验保证为非负安全整数；DSH 用品牌类型标注。
      assertSourceEventReferences(event as SessionEvent, shadowedSeqs as unknown as readonly SessionSeq[])
      assertToolResultRewriteOf(event as SessionEvent, shadowedSeqs, read)
      assertSystemHeadRewriteOf(event as SessionEvent, startNode === head, startNode.event, shadowedSeqs)
    } catch {
      identityOk = false
      appendNode(event, seq)
      break
    }
    const before = startNode.prev
    const after = endNode.next
    for (const node of removed) {
      if (node.seq !== null && bySeq.get(node.seq) === node) bySeq.delete(node.seq)
      node.prev = null
      node.next = null
    }
    const newNode: SurfaceNode = { event, seq, prev: before, next: after }
    if (before === null) head = newNode
    else before.next = newNode
    if (after === null) tail = newNode
    else after.prev = newNode
    bySeq.set(seq, newNode)
  }

  const events: unknown[] = []
  for (let node: SurfaceNode | null = head; node !== null; node = node.next) events.push(node.event)
  return { events, identityOk }
}

/**
 * 从同一个 observation cut 取得当前模型 surface：
 * 优先用 DSH 公开的 `sessionQuery.readSurface`，并证明它与租约同代（header id 相同、
 * capturedThroughSeq 等于租约 cursor）；读取不一致返回 diagnostic-changed。
 * 运行时没有 `readSurface` 时由 {@link foldCurrentSurface} 从租约的原始日志折叠。
 */
async function resolveCurrentSurface(
  query: SessionQueryFace | undefined,
  sessionId: string,
  observation: Record<string, unknown>,
): Promise<RedlineEnvelope<ResolvedSurface>> {
  const read = typeof query?.readSurface === 'function' ? query.readSurface.bind(query) : undefined
  if (read === undefined) return redlineOk({ events: [], fromReadSurface: false })
  let raw: unknown
  try {
    raw = await read(sessionId)
  } catch (error) {
    return fail(REDLINE_ERROR.diagnosticUnavailable, `the current surface read failed: ${messageOf(error)}`)
  }
  const face = recordOf(raw)
  if (face === null) return fail(REDLINE_ERROR.diagnosticUnavailable, 'the surface service returned no surface snapshot')
  const surfaceHeader = recordOf(face.session)
  const surfaceId = surfaceHeader === null ? undefined : surfaceHeader.id
  if (typeof surfaceId !== 'string' || surfaceId === '') {
    return fail(REDLINE_ERROR.diagnosticUnavailable, 'the surface snapshot carries no session identity')
  }
  if (surfaceId !== sessionId) {
    return fail(REDLINE_ERROR.diagnosticChanged, `the current surface belongs to another session (${surfaceId})`)
  }
  if (!Array.isArray(face.events)) {
    return fail(REDLINE_ERROR.diagnosticUnavailable, 'the surface snapshot carries no event array')
  }
  const through = face.capturedThroughSeq
  if (through !== null && (typeof through !== 'number' || !Number.isInteger(through) || through < 0)) {
    return fail(REDLINE_ERROR.diagnosticUnavailable, 'the surface snapshot carries no stable capture version')
  }
  const leaseCursor = cursorValueOf(observation.cursor)
  if (leaseCursor === null) {
    return fail(
      REDLINE_ERROR.diagnosticChanged,
      `the current surface capture (through seq ${String(through)}) does not match the observation lease cursor (${String(observation.cursor)})`,
    )
  }
  // cursor=-1 只表示真实空日志；原始日志非空时租约自相矛盾，不能归一化成空切面。
  if (leaseCursor === -1 && observationLogIsNonEmpty(observation)) {
    return fail(
      REDLINE_ERROR.diagnosticChanged,
      'the observation lease cursor -1 contradicts a non-empty event log',
    )
  }
  const leaseThrough = leaseCursor === -1 ? null : leaseCursor
  if (through !== leaseThrough) {
    return fail(
      REDLINE_ERROR.diagnosticChanged,
      `the current surface capture (through seq ${String(through)}) does not match the observation lease cursor (${String(observation.cursor)})`,
    )
  }
  return redlineOk({ events: face.events, fromReadSurface: true })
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
  const full = await runDiagnosticWithOverrides(ctx, sessionId, options)
  if (!full.ok) return full
  return redlineOk(full.value.report)
}

/** `diagnostic.read` 需要的同一份捕获形状：报告 + 已覆盖 sourceKey + 可选轮次状态。 */
export interface DiagnosticCaptureResult {
  readonly report: DiagnosticReport
  /** 被本地编辑正文覆盖（编辑优先于裁剪建议）的完整 sourceKey，按捕获顺序。 */
  readonly overriddenKeys: readonly string[]
  /** 轮次边界可读时才给出；读不出来时省略（不伪造"已闭合"）。 */
  readonly turnOpen?: boolean
}

/**
 * 单次捕获 → `diagnostic.read` 回答投影（纯函数）。
 *
 * `overriddenKeys` 与 `report` 的 D06 身份核验共用 diagnose 导出的
 * `verifyDiagnosticEntries`：身份不可核验或撞 key 的条目既不进覆盖列表，也如实进 D06/incomplete。
 * 导出这份投影供契约测试直接驱动退化条目，生产路径 `runDiagnosticWithOverrides` 也走这里。
 */
export function diagnosticCaptureResultOf(input: DiagnosticInput): DiagnosticCaptureResult {
  const report = diagnose(input)
  return {
    report,
    overriddenKeys: overridableDiagnosticKeys(input.entries),
    ...(input.turnKnown === false ? {} : { turnOpen: report.turnOpen }),
  }
}

/**
 * 与 {@link runDiagnostic} 同源单次捕获：报告、`overriddenKeys`、`turnOpen` 必须来自
 * 同一份 `DiagnosticInput`，避免二次读草稿/轮次导致三者错位。
 *
 * `overriddenKeys` 复用捕获条目上的 `edited`（`hasEditBody`：正文或思考文本非空）与
 * `deleted`（`deleted` / 旧镜像 `excluded`）判据，与 carrier manifest 的
 * "删除 ＞ 保留 ＞ 编辑 ＞ 裁剪" 优先级一致：删除墓碑与已删除编辑稿都不算编辑覆盖。
 * 身份与结构核验由 {@link diagnosticCaptureResultOf} 共用的 diagnose 核验提供（与 D06 单一真相源）。
 */
export async function runDiagnosticWithOverrides(
  ctx: Context,
  sessionId: string,
  options: DiagnosticCaptureOptions = {},
): Promise<RedlineEnvelope<DiagnosticCaptureResult>> {
  const captured = await captureDiagnosticInput(ctx, sessionId, options)
  if (!captured.ok) return captured
  try {
    return redlineOk(diagnosticCaptureResultOf(captured.value))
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

interface InFlightCapture {
  readonly promise: Promise<RedlineEnvelope<DiagnosticInput>>
  /** 仅在捕获尚未提交草稿快照（readDrafts 未返回）时可合并；之后到达的调用必须重新捕获。 */
  readonly joinable: boolean
}

/**
 * 同一 host context、同一 session 的**并发读取合并**（`docs/19` §4.3、`docs/20` C07「并发合并」）。
 *
 * 只在**没有取消信号**的调用之间合并：调用方给出 `signal` 就是显式要求自己掌握这次读取的
 * 生命周期，那时各自捕获 —— 否则一个调用方的取消会意外作用到另一个调用方身上。
 *
 * 合并域按 `ctx`（WeakMap）隔离：不同宿主/上下文即使 sessionId 相同也各有自己的 lease，
 * 不会把 A 的捕获结果交给 B。
 *
 * ⚠️ 这是 **in-flight 合并，不是缓存**，而且只有同时到达、彼此重叠的调用才共享：
 * 在首个捕获读到草稿快照之后（进入 observe / readSurface 阶段）才到达的迟到调用**不继承**
 * 这份较早的快照，而是开始自己的新捕获，避免把旧草稿/旧切面交给 carrier.plan 等后到调用。
 * promise 一 settle 就摘掉，下一次调用重新捕获（`docs/19` §4.3「失效后重新捕获」）。
 */
const inFlightCaptures = new WeakMap<Context, Map<string, InFlightCapture>>()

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
  let bySession = inFlightCaptures.get(ctx)
  if (bySession !== undefined) {
    const pending = bySession.get(sessionId)
    if (pending !== undefined && pending.joinable) return await pending.promise
  }
  if (bySession === undefined) {
    bySession = new Map()
    inFlightCaptures.set(ctx, bySession)
  }
  const sessions = bySession
  const state = { joinable: true }
  const started = captureOnce(ctx, sessionId, options, () => { state.joinable = false })
  const entry: InFlightCapture = {
    promise: started,
    get joinable() { return state.joinable },
  }
  sessions.set(sessionId, entry)
  try {
    return await started
  } finally {
    // 只摘掉自己那一个：后来的调用可能已经换上新的 entry。
    if (sessions.get(sessionId) === entry) sessions.delete(sessionId)
  }
}

async function captureOnce(
  ctx: Context,
  sessionId: string,
  options: DiagnosticCaptureOptions,
  onSnapshot?: () => void,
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
  // 草稿快照已提交：此后到达的迟到调用不再合并到这次捕获（见 inFlightCaptures 注释）。
  onSnapshot?.()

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
    const surface = await resolveCurrentSurface(query, sessionId, face)
    if (aborted(signal)) return fail(REDLINE_ERROR.diagnosticUnavailable, 'the diagnostic capture was cancelled')
    if (!surface.ok) return surface
    return await assemble(ctx, sessionId, face, drafts.value, surface.value)
  } finally {
    disposeOf(observation)
  }
}

async function assemble(
  ctx: Context,
  sessionId: string,
  observation: Record<string, unknown>,
  draftsTable: DraftTable,
  resolvedSurface: ResolvedSurface,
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
  // `observation.events` 是 DSH 的完整原始日志（含被替换/压缩/影子化的旧事件）；
  // 只有从同一 cut 得到的当前模型 surface 才进入条目、覆盖、发现与指纹。
  const rawEvents: readonly unknown[] = eventsRaw
  const cursor = cursorValueOf(observation.cursor)
  // DSH 的观察租约 cursor 只有两种合法值：-1（真实空日志）或非负整数（最后 seq）。
  // 缺失/非法 cursor 不是空日志，不能归一到 capturedThroughSeq=null 的空切面；
  // readSurface 路径已在 resolveCurrentSurface 返回 diagnostic-changed，回退路径
  // 在这里保持同样语义，而不是降级成 incomplete/readOnly。
  if (cursor === null) {
    return fail(
      REDLINE_ERROR.diagnosticChanged,
      `the observation lease carries no valid cursor (${String(observation.cursor)})`,
    )
  }
  // cursor=-1 只表示真实空日志；非空原始日志与 -1 自相矛盾，两条路径统一返回 diagnostic-changed，
  // 不能归一化成 capturedThroughSeq=null 的空切面，也不降级成 incomplete/readOnly。
  if (cursor === -1 && rawEvents.length > 0) {
    return fail(
      REDLINE_ERROR.diagnosticChanged,
      `the observation lease cursor -1 contradicts a non-empty event log (${String(rawEvents.length)} events)`,
    )
  }

  // ① identity first (`docs/19` §4.3): the raw log needs usable type and seq
  //    contiguous from 0 (DSH's `foldSurface`/seed contract), and its last seq
  //    must agree with the lease cursor (`-1` for the empty log).
  let rawIdentityOk = true
  let previous = -1
  for (let index = 0; index < rawEvents.length; index += 1) {
    const event = rawEvents[index]
    const seq = seqOf(event)
    const type = typeOf(event)
    if (seq === null || type === '' || seq !== index) {
      rawIdentityOk = false
      break
    }
    previous = seq
  }
  if (rawIdentityOk) {
    if (rawEvents.length === 0) {
      if (cursor !== -1) rawIdentityOk = false
    } else if (cursor < 0 || previous !== cursor) {
      rawIdentityOk = false
    }
  }
  const capturedThroughSeq = cursor >= 0 ? cursor : null

  // ② current model surface from the SAME observation cut: readSurface when the
  //    host exposes it (proven same generation above), else fold the lease's own
  //    raw log with the canonical surfaceOp semantics.
  let surfaceEvents: readonly unknown[]
  let surfaceFoldOk = true
  let foldedSurface: FoldedSurface | null = null
  if (resolvedSurface.fromReadSurface) {
    surfaceEvents = resolvedSurface.events
    // readSurface 路径与回退路径必须同结论：即使 readSurface 成功，原始日志仍按同一份
    // DSH foldSurface 规则核验（rawIdentityOk 已 false 时身份本就不可核验，无需再折叠）。
    // 同时保留折叠出的当前 surface 事件用于第三重证明的内容比对。
    if (rawIdentityOk) {
      foldedSurface = foldCurrentSurface(rawEvents)
      surfaceFoldOk = foldedSurface.identityOk
    }
  } else {
    foldedSurface = foldCurrentSurface(rawEvents)
    surfaceEvents = foldedSurface.events
    surfaceFoldOk = foldedSurface.identityOk
  }
  // Surface order is model-visible order, NOT raw seq order: a middle replacement
  // keeps its position with a newer seq, so seqs may be non-monotonic here.
  let surfaceIdentityOk = true
  const surfaceSeen = new Set<number>()
  for (const event of surfaceEvents) {
    const seq = seqOf(event)
    const type = typeOf(event)
    if (seq === null || type === '' || surfaceSeen.has(seq)) {
      surfaceIdentityOk = false
      break
    }
    surfaceSeen.add(seq)
  }
  if (resolvedSurface.fromReadSurface && rawIdentityOk && surfaceIdentityOk) {
    // 第三重证明（`docs/19` §4.3）：readSurface 快照必须与同一租约原始日志按 DSH
    // foldSurface 语义折叠出的当前 surface 一致，而不仅是每个 seq/type 在日志里存在。
    // 影子旧事件、漏项、错序、同 seq/type 不同内容（id 与 cursor 自洽）都判 diagnostic-changed。
    // 真实 DSH readSurface 返回 snapshotSessionEvent 克隆，因此按 seq 顺序 + 结构深相等比较。
    if (foldedSurface === null) {
      return fail(REDLINE_ERROR.diagnosticChanged, 'the observation log could not be folded to verify the current surface')
    }
    const foldedEvents = foldedSurface.events
    if (foldedEvents.length !== surfaceEvents.length) {
      return fail(
        REDLINE_ERROR.diagnosticChanged,
        `the current surface snapshot has ${String(surfaceEvents.length)} events but the observation log cut folds to ${String(foldedEvents.length)}`,
      )
    }
    for (let index = 0; index < surfaceEvents.length; index += 1) {
      const observed = surfaceEvents[index]
      const expected = foldedEvents[index]
      const observedSeq = seqOf(observed)
      if (observedSeq !== seqOf(expected) || typeOf(observed) !== typeOf(expected)
        || !isDeepEqualJson(observed, expected)) {
        return fail(
          REDLINE_ERROR.diagnosticChanged,
          `the current surface event at position ${String(index)} (seq ${String(observedSeq)}) does not match the observation log cut`,
        )
      }
    }
  }
  let identityOk = rawIdentityOk && surfaceFoldOk && surfaceIdentityOk

  const surfaceCount = surfaceEvents.length
  const prefix = Math.min(surfaceCount, DIAGNOSTIC_MAX_SURFACE_EVENTS)
  const boundedSurfaceEvents = surfaceCount <= DIAGNOSTIC_MAX_SURFACE_EVENTS ? surfaceEvents : surfaceEvents.slice(0, prefix)
  let surfaceFingerprint: string
  try {
    surfaceFingerprint = diagnosticFingerprint(JSON.stringify(
      surfaceCount <= DIAGNOSTIC_MAX_SURFACE_EVENTS
        ? { sessionId, capturedThroughSeq, events: boundedSurfaceEvents }
        : { sessionId, capturedThroughSeq, totalEvents: surfaceCount, events: boundedSurfaceEvents },
    ))
  } catch {
    identityOk = false
    surfaceFingerprint = diagnosticFingerprint(`${sessionId}:unserializable:${surfaceCount}`)
  }

  // ③ the call ledger is pairing metadata from the raw log (tool/call is log-only,
  //    never a surface node), order-independent exactly like the strict capture.
  //    但只服务当前 surface 前缀里的 tool/result：先收集需要的 callId，再只对命中的
  //    tool/call 构建条目（含参数 canonical 序列化）。历史无关的大参数 tool/call 不触碰。
  const neededCallIds = new Set<string>()
  for (const event of boundedSurfaceEvents) {
    if (typeOf(event) !== 'tool/result') continue
    const data = recordOf(recordOf(event)?.data)
    const callId = data === null ? null : callIdOf(data)
    if (callId !== null) neededCallIds.add(callId)
  }
  const calls = new Map<string, ToolCallFace>()
  if (neededCallIds.size > 0) {
    for (const event of rawEvents) {
      if (typeOf(event) !== 'tool/call') continue
      const data = recordOf(recordOf(event)?.data)
      if (data === null) continue
      if (typeof data.callId !== 'string' || data.callId === '' || !neededCallIds.has(data.callId)) continue
      if (typeof data.name !== 'string' || data.name === '') continue
      calls.set(data.callId, {
        callId: data.callId,
        name: data.name,
        argsSummary: typeof data.arguments === 'string' ? data.arguments : canonical(data.arguments),
      })
    }
  }

  // ④ check whole surface entries in surface order under the two fixed limits.
  const eventLimitHit = surfaceCount > DIAGNOSTIC_MAX_SURFACE_EVENTS
  const entries: DiagnosticEntry[] = []
  let checked = 0
  let textBytes = 0
  let byteLimitHit = false
  const producersUnknown: string[] = []
  for (let index = 0; index < prefix; index += 1) {
    const scanned = scanEvent(sessionId, surfaceEvents[index], calls)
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
    const data = recordOf(recordOf(surfaceEvents[index])?.data) ?? {}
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

  const unchecked = surfaceCount - checked
  const completenessReasons: string[] = []
  if (!identityOk) completenessReasons.push(DIAGNOSTIC_UNKNOWN.identityUnverified)
  if (eventLimitHit) completenessReasons.push(DIAGNOSTIC_UNKNOWN.eventLimitExceeded)
  if (byteLimitHit) completenessReasons.push(DIAGNOSTIC_UNKNOWN.textLimitExceeded)
  const complete = completenessReasons.length === 0

  // ⑤ liveness and turn state — copied small from `redline-channel.ts` (that file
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

  // ⑥ measurements + coverage reasons. The token meter describes the current
  //    surface, so its node seqs are checked against the surface, not the log.
  const measurements = measurementsOf(ctx, session, live, surfaceEvents, observation)
  const unknownReasons: string[] = [...completenessReasons]
  unknownReasons.push(...measurements.reasons)
  if (!live) unknownReasons.push(DIAGNOSTIC_UNKNOWN.notLive)
  if (producersUnknown.length > 0) unknownReasons.push(DIAGNOSTIC_UNKNOWN.producerUnknown)
  if (!complete) unknownReasons.push(DIAGNOSTIC_UNKNOWN.migrationFeasibilityUnknown)

  // ⑦ blockers: everything FOUND is enumerated; the unscanned remainder is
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
