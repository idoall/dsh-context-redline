// C03/C04 — the host diagnostic capture (`docs/20` C03/C04 rows, `docs/19` §4.3).
//
// Two things this file exists to prove, and they pull in opposite directions:
//
//   · the DIAGNOSTIC capture must be **non-throwing**: unsupported media or an
//     unpaired tool result become a blocker + an entry flag, never a thrown scan;
//   · the CARRIER's strict capture (`captureEventSourceSnapshot`) must stay
//     strict for the exact same input — diagnostics must not widen the migration
//     gate (docs/19 §5 D06, docs/20 §4 "工具配对/媒体绕过").
//
// Plus the capture invariants: one lease, disposed on success/failure/cancel;
// full durable text (never the 80-char preview); explicit incomplete at the
// fixed 2000-event / 4 MiB limits (never silent truncation); measurements whose
// unavailability is `null`, never `0`.

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { scaledTimeout } from '../shared/test-budget'
import { foldSurface } from '@deepseek-ai/dsh-session-store'
import { snapshotSessionEvent } from '@deepseek-ai/dsh-session'
import {
  DIAGNOSTIC_MAX_SURFACE_EVENTS,
  DIAGNOSTIC_MAX_TEXT_BYTES,
  DIAGNOSTIC_UNKNOWN,
  type DiagnosticEntry,
  type DiagnosticInput,
  type DiagnosticMeasurement,
} from '../../src/shared/redline-diagnostics'
import { REDLINE_ERROR } from '../../src/shared/redline-errors'
import { REDLINE_DATA_DIR_NAME } from '../../src/shared/redline-paths'
import {
  draftFileName,
  draftRevisionOf,
  putDeleted,
  putEdit,
  serializeDrafts,
  type DraftTable,
  type LocalEdit,
} from '../../src/shared/redline-drafts'
import { captureEventSourceSnapshot } from '../../src/shared/redline-source'
import { captureDiagnosticInput, runDiagnostic } from '../../src/host/redline-diagnostics'

const SESSION = 'session-under-test'

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

const LONG = [
  '第一条：这是一段远超八十个字符的用户正文，用来证明体检拿到的是 durable 全文，',
  '而不是列表里那个被折叠成 80 字的预览（docs/01 F35、docs/19 §2）。',
  '第三条：换行与空行必须原样保留。',
].join('\n\n')
const SECOND = '第二条：另一段正文，只用来验证条目顺序与身份。'
const TOOL_TEXT = '工具结果的完整正文，它藏在 tool-result 包装块里。'

// 夹具消息刻意保持极简（userMessage/assistantMessage/toolResult 缺 id/role/source 等真实 DSH
// 消息必填字段）：它们只作为 foldSurface + projection 层的输入；真实 DSH readSurface 在
// foldSurface 之后还会对每个当前 surface 事件执行 snapshotSessionEvent 校验，会拒绝这些
// 夹具消息（见文末 "snapshotSessionEvent validation layer" 用例）。测试桩只模拟 foldSurface
// + projection 层，不模拟 snapshotSessionEvent 层。
function userMessage(seq: number, text: string, extra: Record<string, unknown> = {}): unknown {
  return { type: 'user/message', seq, surfaceOp: 'append', data: { content: [{ type: 'text', text }], ...extra } }
}

function assistantMessage(seq: number, text: string, reasoning?: string): unknown {
  const content: unknown[] = []
  if (reasoning !== undefined) content.push({ type: 'reasoning', text: reasoning })
  content.push({ type: 'text', text })
  return { type: 'assistant/message', seq, surfaceOp: 'append', data: { message: { content } } }
}

function toolCall(seq: number, callId: string, name: string, args: unknown = { cmd: 'ls' }): unknown {
  return { type: 'tool/call', seq, data: { callId, name, arguments: args } }
}

function toolResult(seq: number, text: string, callId: string | null): unknown {
  return {
    type: 'tool/result',
    seq,
    surfaceOp: 'append',
    data: {
      ...(callId === null ? {} : { callId }),
      message: { content: [{ type: 'tool-result', content: [{ type: 'text', text }] }] },
    },
  }
}

const DEFAULT_EVENTS: readonly unknown[] = [
  userMessage(0, LONG),
  userMessage(1, SECOND),
  toolCall(2, 'call-1', 'bash'),
  toolResult(3, TOOL_TEXT, 'call-1'),
  assistantMessage(4, '助手回答', '助手的思考'),
]

/**
 * 夹具期望值直接由 DSH 规范实现 `foldSurface` 计算：`nodes` 是当前 surface 的 seq 列表，
 * 按原始日志下标取回事件。不复制生产折叠逻辑，也不从被测代码推导期望值。故意非法的原始
 * 日志用例显式传 `surfaceEvents` 或 `noReadSurface`，避免夹具对非法日志给出宽松期望。
 *
 * 版本核对（2026-12-17）：仓库 devDependency 的 `@deepseek-ai/dsh-session-store` /
 * `@deepseek-ai/dsh-session` 是 0.2.3-alpha.4，而本机安装树 DSH 是 0.3.0-rc.3；两份
 * `src/surface.ts`（`foldSurface`、`validateSurfaceMetadata`、`assertDeveloperHeader`、
 * `assertSourceEventReferences`、`assertToolResultRewrite`、`assertSystemHeadRewrite`）
 * 以及 `known-event-types.ts` 已逐字 diff 核对一致。`foldSurface(events, projections)`
 * 引擎用 devDependency 实现；仓库 devDependency 未包含安装树的 message projection 定义包，
 * 因此下面按安装树 0.3.0-rc.3 的 `dsh-compaction-image-offload/src/projection.ts` 与
 * `src/project-message.ts` 逐字语义提供 oracle 解释器，再交给真实 `foldSurface` 调用，
 * 不以 `surfaceEvents: []` 绕过 oracle。若未来两版本漂移，以安装树语义为准并重新核对。
 *
 * 桩的边界：`currentSurfaceOf` 与 `boot().readSurface` 只模拟 DSH `readSurface` 的
 * `foldSurface` + message projection 层，不模拟 `foldSurface` 之后对每个当前 surface
 * 事件执行的 `snapshotSessionEvent`（`adoptSessionEvent` → `assertMessageEventShape`）
 * 消息形状校验。夹具消息（userMessage/assistantMessage/toolResult）是刻意极简的折叠层
 * 输入，缺 `id`/`role`/`source`，真实 DSH 的 `readSurface` 会在这层拒绝它们，而桩会放行；
 * 但真实 DSH 抛出的两类错误——`foldSurface` 层被包装成 `SESSION_QUERY_INVALID_SURFACE`
 * 的错误，以及 `snapshotSessionEvent` 层直接抛出的错误——在插件的 `resolveCurrentSurface`
 * 里都被同一个 catch-all 映射为 `diagnostic-unavailable`，所以桩对用户层 fail-closed 映射的
 * 断言仍然成立。真实快照校验层的行为由本文件末尾的独立小用例用 `snapshotSessionEvent` 守卫。
 */
const oracleIsRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const oracleIsIndex = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)

/** 逐字语义对照安装树 DSH 0.3.0-rc.3 的 `offloadMessageImages`。 */
function oracleOffloadMessageImages(message: any, indexes: readonly number[]): any {
  let imageIndex = 0
  let selected = 0
  const visit = (blocks: readonly any[]): readonly any[] => {
    let next: any[] | undefined
    for (const [index, block] of blocks.entries()) {
      let projected = block
      if (block.type === 'image') {
        if (imageIndex === indexes[selected]) {
          if (block.offloaded === true) throw new Error(`image/offload: image index ${imageIndex} is already offloaded`)
          projected = { ...block, offloaded: true }
          selected += 1
        }
        imageIndex += 1
      }
      if (projected !== block) next ??= blocks.slice(0, index)
      next?.push(projected)
    }
    return next ?? blocks
  }
  const content = visit(message.content)
  if (selected !== indexes.length) throw new Error(`image/offload: image index ${indexes[selected]} does not exist`)
  return { ...message, content }
}

/** 逐字语义对照安装树 DSH 0.3.0-rc.3 的 `imageOffloadProjection`。 */
const oracleImageOffloadProjection = {
  type: 'image/offload',
  project(event: { data?: unknown }, context: {
    readonly nodes: readonly number[]
    readonly events: readonly { readonly type?: string; readonly data?: any }[]
    readonly baseSeq: number
    readonly messages: ReadonlyMap<number, any>
  }): ReadonlyMap<number, any> {
    const data: unknown = event.data
    if (!oracleIsRecord(data) || Object.keys(data).length !== 1 || !Array.isArray(data['targets']) || data['targets'].length === 0) {
      throw new Error('image/offload: data must contain a nonempty targets array')
    }
    const messages = new Map<number, any>()
    const nodes = new Set(context.nodes)
    for (const target of data['targets'] as unknown[]) {
      if (!oracleIsRecord(target) || Object.keys(target).length !== 2 || !oracleIsIndex(target['seq'])
        || !Array.isArray(target['imageIndexes']) || target['imageIndexes'].length === 0) {
        throw new Error('image/offload: each target must contain a seq and nonempty imageIndexes')
      }
      const seq = target['seq']
      if (messages.has(seq)) throw new Error(`image/offload: duplicate target seq ${seq}`)
      if (!nodes.has(seq)) throw new Error(`image/offload: target seq ${seq} is not a current surface node`)
      const source = context.events[seq - context.baseSeq]
      if (source?.type !== 'user/message' && source?.type !== 'tool/result') {
        throw new Error(`image/offload: target seq ${seq} must be user/message or tool/result`)
      }
      let previous = -1
      for (const index of target['imageIndexes'] as unknown[]) {
        if (!oracleIsIndex(index) || index <= previous) {
          throw new Error('image/offload: imageIndexes must be strictly increasing non-negative safe integers')
        }
        previous = index
      }
      const message = context.messages.get(seq)
        ?? (source.type === 'user/message' ? source.data : source.data.message)
      messages.set(seq, oracleOffloadMessageImages(message, target['imageIndexes'] as number[]))
    }
    return messages
  },
}

/**
 * 只模拟 `foldSurface` + message projection 层（与真实 DSH readSurface 的前半段一致），
 * **不**模拟 `foldSurface` 之后对每个当前 surface 事件执行的 `snapshotSessionEvent` /
 * `adoptSessionEvent` 消息形状校验；夹具消息缺 `id`/`role`/`source` 等字段，真实 DSH
 * 会在该层抛错（见文件末尾的校验层用例）。
 */
function currentSurfaceOf(rawEvents: readonly unknown[]): unknown[] {
  const nodes = foldSurface(rawEvents as never, [oracleImageOffloadProjection] as never).nodes
  return nodes.map(seq => rawEvents[seq])
}

interface Ops {
  readonly ctx: Context
  readonly sessionId: string
  readonly disposals: () => number
  readonly observeCalls: () => number
  readonly draftFile: string
}

interface BootOptions {
  readonly events?: readonly unknown[]
  /** The observation cursor; defaults to the last event seq. */
  readonly cursor?: number | null
  /** Omit the `cursor` field entirely from the observation lease. */
  readonly cursorAbsent?: boolean
  /** Override the readSurface capturedThroughSeq (to simulate a cross-generation read). */
  readonly surfaceCursor?: number | null
  /** Override the readSurface session identity. */
  readonly surfaceHeaderId?: string | null
  /** Override the events returned by readSurface. */
  readonly surfaceEvents?: readonly unknown[]
  /** Omit `readSurface`: the capture must fold the surface from the observation log itself. */
  readonly noReadSurface?: boolean
  /** true = throw a generic Error; an Error instance = throw that exact error (e.g. a real snapshotSessionEvent validation error). */
  readonly readSurfaceThrows?: boolean | Error
  readonly headerId?: string | null
  readonly live?: boolean
  readonly tokenMeter?: unknown
  readonly contextPressure?: unknown
  readonly contextPressureAsOf?: number
  readonly drafts?: DraftTable
  readonly corruptDraft?: string
  readonly abortInsideObserve?: boolean
  /** Turn-boundary events served by `sessionQuery.listEvents` (for the open-turn case). */
  readonly boundary?: readonly unknown[]
  /** Make the observation's `events` getter throw — a hostile/unusable lease body. */
  readonly hostileEvents?: boolean
  readonly noSessionQuery?: boolean
  readonly observeThrows?: boolean
  /** Await an external gate inside observeSession (to interleave concurrent/late callers). */
  readonly observeWait?: (call: number) => Promise<void>
}

function lastSeq(events: readonly unknown[]): number {
  let seq = -1
  for (const event of events) {
    const candidate = (event as { seq?: unknown }).seq
    if (typeof candidate === 'number' && candidate > seq) seq = candidate
  }
  return seq
}

function boot(options: BootOptions = {}): Ops {
  const home = mkdtempSync(join(tmpdir(), 'redline-diagnostic-capture-'))
  homes.push(home)
  const events = options.events ?? DEFAULT_EVENTS
  const cursor = options.cursor === undefined ? lastSeq(events) : options.cursor
  const surfaceCursor = options.surfaceCursor === undefined
    ? (options.cursorAbsent === true || cursor === -1 || cursor === null ? null : cursor)
    : options.surfaceCursor
  const headerId = options.headerId === undefined ? SESSION : options.headerId
  const live = options.live ?? true
  let disposals = 0
  let observeCalls = 0

  const ctx = new Context()
  const draftFile = join(home, REDLINE_DATA_DIR_NAME, draftFileName(SESSION))
  ctx.provide('dshHomePath', (...segments: string[]) => join(home, ...segments))
  ctx.provide('sessions', { get: (id: string) => (id === SESSION && live ? { id: SESSION } : undefined) })
  if (options.drafts !== undefined || options.corruptDraft !== undefined) {
    const dir = join(home, REDLINE_DATA_DIR_NAME)
    mkdirSync(dir, { recursive: true })
    const raw = options.corruptDraft ?? serializeDrafts(SESSION, options.drafts ?? {})
    writeFileSync(join(dir, draftFileName(SESSION)), raw, 'utf8')
  }
  if (options.noSessionQuery !== true) {
    ctx.provide('sessionQuery', {
      async observeSession(id: string) {
        observeCalls += 1
        const call = observeCalls
        if (options.observeWait !== undefined) await options.observeWait(call)
        if (options.observeThrows === true) throw new Error('persistence down')
        const observation: Record<string | symbol, unknown> = {
          source: 'prepared',
          header: headerId === null ? {} : { id: headerId },
          inheritedEventCount: 0,
          ...(options.cursorAbsent === true ? {} : { cursor }),
          get events() {
            if (options.hostileEvents === true) throw new Error('the log body is unreadable')
            return events
          },
          [Symbol.dispose]() { disposals += 1 },
        }
        if (options.contextPressure !== undefined) {
          observation.projections = {
            asOfSeq: options.contextPressureAsOf ?? cursor ?? -1,
            values: { contextPressure: options.contextPressure },
          }
        }
        void id
        return observation
      },
      ...(options.noReadSurface === true ? {} : {
        async readSurface(id: string) {
          if (options.readSurfaceThrows === true) throw new Error('the surface could not be read')
          if (options.readSurfaceThrows instanceof Error) throw options.readSurfaceThrows
          let surfaceEvents: readonly unknown[]
          if (options.surfaceEvents !== undefined) {
            surfaceEvents = options.surfaceEvents
          } else {
            try {
              surfaceEvents = currentSurfaceOf(events)
            } catch (error) {
              // 真实 DSH readSurface 内部先 foldSurface(events, currentSessionMessageProjections)，
              // 这一层抛错时被 analyzeEventLog 包装成 SessionQueryError('SESSION_QUERY_INVALID_SURFACE')；
              // 随后 currentSurfaceEvents 还会对每个当前 surface 事件调用 snapshotSessionEvent，
              // 该层的校验错误直接抛出、不被包装（桩不模拟这一层，见文件头桩边界说明与文末独立用例）。
              // 夹具在调用时抛出，不在 boot 阶段提前抛，保证 readSurface 路径的可观察结果就是
              // diagnostic-unavailable（resolveCurrentSurface 的 catch-all 对两层错误都如此映射）。
              throw Object.assign(
                new Error(`invalid session surface: ${error instanceof Error ? error.message : String(error)}`),
                { code: 'SESSION_QUERY_INVALID_SURFACE' },
              )
            }
          }
          return {
            session: { id: options.surfaceHeaderId === undefined ? id : options.surfaceHeaderId },
            inheritedEventCount: 0,
            capturedThroughSeq: surfaceCursor,
            events: surfaceEvents,
          }
        },
      }),
      ...(options.boundary === undefined ? {} : { async listEvents() { return options.boundary } }),
    })
  }
  if (options.tokenMeter !== undefined) ctx.provide('tokenMeter', options.tokenMeter)
  return { ctx, sessionId: SESSION, disposals: () => disposals, observeCalls: () => observeCalls, draftFile }
}

function value(reply: { ok: boolean }): DiagnosticInput {
  assert.equal(reply.ok, true, JSON.stringify(reply))
  return (reply as { ok: true, value: DiagnosticInput }).value
}

function code(reply: { ok: boolean }): string {
  assert.equal(reply.ok, false, JSON.stringify(reply))
  return (reply as { ok: false, error: { code: string } }).error.code
}

const entryOf = (input: DiagnosticInput, type: string): DiagnosticEntry => {
  const found = input.entries.find(entry => entry.type === type)
  assert.ok(found !== undefined, `no ${type} entry in ${JSON.stringify(input.entries.map(e => e.type))}`)
  return found
}

const measurementOf = (input: DiagnosticInput, id: string): DiagnosticMeasurement => {
  const found = input.measurements.find(item => item.id === id)
  assert.ok(found !== undefined, `no ${id} measurement`)
  return found
}

describe('C03 — one stable lease with full durable text', () => {
  test('the capture carries the >80-char body verbatim, never the list preview', () => {
    const ops = boot()
    return captureDiagnosticInput(ops.ctx, ops.sessionId).then(reply => {
      const input = value(reply)
      const entry = entryOf(input, 'user/message')
      assert.equal(entry.sourceText, LONG)
      assert.equal(entry.text, LONG)
      assert.ok(entry.text.length > 80, `expected full text past the 80-char preview, got ${entry.text.length} chars`)
      assert.ok(entry.text.includes('\n\n'), 'paragraph breaks survive')
      // The preview is exactly what this must not be.
      assert.notEqual(entry.text, `${LONG.replace(/\s+/g, ' ').trim().slice(0, 80)}`)
    })
  })

  test('seq/type/sourceKey identity and surface order', () => {
    const ops = boot()
    return captureDiagnosticInput(ops.ctx, ops.sessionId).then(reply => {
      const input = value(reply)
      assert.equal(input.sessionId, SESSION)
      assert.equal(input.capturedThroughSeq, 4)
      assert.deepEqual(
        input.entries.map(e => e.sourceKey),
        [
          { kind: 'event', sourceSessionId: SESSION, seq: 0, type: 'user/message' },
          { kind: 'event', sourceSessionId: SESSION, seq: 1, type: 'user/message' },
          { kind: 'event', sourceSessionId: SESSION, seq: 3, type: 'tool/result' },
          { kind: 'event', sourceSessionId: SESSION, seq: 4, type: 'assistant/message' },
        ],
        'tool/call is pairing metadata, not a migration entry',
      )
      // Surface positions are indexes in the CURRENT model surface: tool/call is
      // log-only pairing metadata, so it never occupies a surface position.
      assert.deepEqual(input.entries.map(e => e.order), [0, 1, 2, 3])
      assert.equal(input.entries[2]!.toolLink?.callId, 'call-1')
      assert.equal(input.entries[3]!.reasoning, '助手的思考')
    })
  })

  test('the lease is disposed exactly once on success', async () => {
    const ops = boot()
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    assert.ok(input.entries.length > 0)
    assert.equal(ops.disposals(), 1)
    assert.equal(ops.observeCalls(), 1)
  })

  test('the lease is disposed on failure (header identity mismatch)', async () => {
    const ops = boot({ headerId: 'some-other-session' })
    const reply = await captureDiagnosticInput(ops.ctx, ops.sessionId)
    assert.equal(code(reply), REDLINE_ERROR.diagnosticChanged)
    assert.equal(ops.disposals(), 1, 'a refused capture still releases its lease')
  })

  test('the lease is disposed when the observation body is unusable', async () => {
    const ops = boot({ hostileEvents: true })
    const reply = await captureDiagnosticInput(ops.ctx, ops.sessionId)
    assert.equal(code(reply), REDLINE_ERROR.diagnosticUnavailable)
    assert.equal(ops.disposals(), 1)
  })
})

describe('C03 — cancellation', () => {
  test('an aborted signal stops before the observation and answers unavailable', async () => {
    const ops = boot()
    const controller = new AbortController()
    controller.abort()
    const reply = await captureDiagnosticInput(ops.ctx, ops.sessionId, { signal: controller.signal })
    assert.equal(code(reply), REDLINE_ERROR.diagnosticUnavailable)
    assert.equal(ops.observeCalls(), 0, 'a cancelled capture never starts an observation')
  })

  test('aborting while the lease resolves still disposes it', async () => {
    const ops = boot()
    const controller = new AbortController()
    // The observation resolves, then the caller cancels before the scan.
    const pending = captureDiagnosticInput(ops.ctx, ops.sessionId, { signal: controller.signal })
    controller.abort()
    const reply = await pending
    assert.equal(code(reply), REDLINE_ERROR.diagnosticUnavailable)
    assert.equal(ops.disposals(), 1)
  })

  test('a refused observation start (persistence down) is unavailable, not a crash', async () => {
    const ops = boot({ observeThrows: true })
    const reply = await captureDiagnosticInput(ops.ctx, ops.sessionId)
    assert.equal(code(reply), REDLINE_ERROR.diagnosticUnavailable)
  })
})

describe('C03 — services, liveness and turn state', () => {
  test('without sessionQuery the capture is unavailable (never a fabricated report)', async () => {
    const ops = boot({ noSessionQuery: true })
    const reply = await captureDiagnosticInput(ops.ctx, ops.sessionId)
    assert.equal(code(reply), REDLINE_ERROR.diagnosticUnavailable)
  })

  test('a cold (unhosted) session is captured but flagged not-live', async () => {
    const ops = boot({ live: false })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    assert.equal(input.live, false)
    assert.equal(input.turnOpen, false)
    assert.ok(input.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.notLive))
  })

  test('an open turn is reported so the report can be read-only', async () => {
    const events = [...DEFAULT_EVENTS, { type: 'turn/start', seq: 5 }]
    const ops = boot({ events, cursor: 5, boundary: [{ type: 'turn/start' }] })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    assert.equal(input.live, true)
    assert.equal(input.turnOpen, true)
  })
})

describe('C03 — identity verification is explicit, never silent', () => {
  test('a non-monotonic seq list is incomplete with identity-unverified', async () => {
    const events = [userMessage(5, 'later'), userMessage(3, 'earlier')]
    const ops = boot({ events, cursor: 5, noReadSurface: true })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    assert.equal(input.coverage.complete, false)
    assert.ok(input.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.identityUnverified))
    // 真实 DSH 的 readSurface 在 foldSurface 检出不连续 seq 时抛
    // SESSION_QUERY_INVALID_SURFACE，插件映射为 diagnostic-unavailable。
    const viaSurface = await captureDiagnosticInput(boot({ events, cursor: 5 }).ctx, ops.sessionId)
    assert.equal(code(viaSurface), REDLINE_ERROR.diagnosticUnavailable)
  })

  test('a cursor that disagrees with the observed events is identity-unverified', async () => {
    const ops = boot({ cursor: 999 })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    assert.equal(input.coverage.complete, false)
    assert.ok(input.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.identityUnverified))
  })

  test('an event without a usable seq/type is identity-unverified, not skipped', async () => {
    const events = [userMessage(1, 'ok'), { type: 'user/message', seq: 'nope', data: { content: [{ type: 'text', text: 'x' }] } }]
    const ops = boot({ events, cursor: 2, noReadSurface: true })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    assert.equal(input.coverage.complete, false)
    assert.ok(input.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.identityUnverified))
    const viaSurface = await captureDiagnosticInput(boot({ events, cursor: 2 }).ctx, ops.sessionId)
    assert.equal(code(viaSurface), REDLINE_ERROR.diagnosticUnavailable)
  })
})

describe('C04 — the non-throwing scan and the still-strict carrier', () => {
  test('unsupported media becomes a blocker + entry flag instead of a thrown capture', async () => {
    const events = [
      userMessage(0, '有帮助的正文', { source: { kind: 'user' } }),
      {
        type: 'user/message',
        seq: 1,
        surfaceOp: 'append',
        data: { content: [{ type: 'file', name: 'a.pdf' }, { type: 'text', text: '附带文件的一段' }] },
      },
    ]
    const ops = boot({ events, cursor: 1 })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    const entry = input.entries.find(candidate => candidate.sourceKey.kind === 'event' && candidate.sourceKey.seq === 1)
    assert.ok(entry !== undefined)
    assert.equal(entry.hasRejectedMedia, true)
    const blocker = input.blockers.find(item => item.code === 'unsupported-media')
    assert.ok(blocker !== undefined, JSON.stringify(input.blockers))
    assert.ok(blocker.sourceKeys.length >= 1)

    // The carrier's strict capture must NOT be loosened by this: same input throws.
    assert.throws(() => captureEventSourceSnapshot(SESSION, {
      sessionId: SESSION,
      capturedThroughSeq: 1,
      events: events as never,
    }), /unsupported text-only-v1 block/)
  })

  test('an unpaired tool result is flagged and blocked, not thrown', async () => {
    const events = [userMessage(0, '正文'), toolResult(1, '孤儿结果', 'call-missing')]
    const ops = boot({ events, cursor: 1 })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    const entry = input.entries.find(candidate => candidate.type === 'tool/result')
    assert.ok(entry !== undefined)
    assert.equal(entry.unpairedTool, true)
    assert.ok(input.blockers.some(item => item.code === 'unpaired-tool-result'))
    assert.throws(() => captureEventSourceSnapshot(SESSION, {
      sessionId: SESSION,
      capturedThroughSeq: 1,
      events: events as never,
    }), /no matching tool\/call identity/)
  })

  test('images are counted, not treated as rejected media', async () => {
    const events = [{
      type: 'user/message',
      seq: 0,
      surfaceOp: 'append',
      data: { content: [{ type: 'text', text: '带图的正文' }, { type: 'image', source: 'data:image/png;base64,AAAA' }] },
    }, {
      type: 'user/message',
      seq: 1,
      surfaceOp: 'append',
      data: { content: [{ type: 'image', source: 'data:image/png;base64,BBBB' }] },
    }]
    const ops = boot({ events, cursor: 1 })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    for (const entry of input.entries) {
      assert.equal(entry.imageBlocks, 1)
      assert.equal(entry.hasRejectedMedia, false)
    }
    assert.equal(input.blockers.some(item => item.code === 'unsupported-media'), false)
  })

  test('a mixed text/image message keeps its text (no fabricated empty paragraph)', async () => {
    const events = [{
      type: 'user/message',
      seq: 0,
      surfaceOp: 'append',
      data: { content: [{ type: 'text', text: '文字部分' }, { type: 'image', source: 'data:image/png;base64,AAAA' }] },
    }]
    const ops = boot({ events, cursor: 0 })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    assert.equal(input.entries.length, 1)
    assert.equal(input.entries[0]!.text, '文字部分')
    assert.equal(input.entries[0]!.imageBlocks, 1)
  })
})

describe('C04 — fixed coverage limits are explicit, never silent truncation', () => {
  test('2000 events is complete; 2001 is incomplete with the exact remaining count', async () => {
    const many = (count: number) => Array.from({ length: count }, (_, index) => userMessage(index, `第 ${index} 条`))
    const atLimit = value(await captureDiagnosticInput(boot({ events: many(DIAGNOSTIC_MAX_SURFACE_EVENTS), cursor: DIAGNOSTIC_MAX_SURFACE_EVENTS - 1 }).ctx, SESSION))
    assert.equal(atLimit.coverage.complete, true)
    assert.equal(atLimit.coverage.checkedEvents, DIAGNOSTIC_MAX_SURFACE_EVENTS)
    assert.equal(atLimit.coverage.uncheckedEvents, 0)

    const over = value(await captureDiagnosticInput(boot({ events: many(DIAGNOSTIC_MAX_SURFACE_EVENTS + 1), cursor: DIAGNOSTIC_MAX_SURFACE_EVENTS }).ctx, SESSION))
    assert.equal(over.coverage.complete, false)
    assert.equal(over.coverage.checkedEvents, DIAGNOSTIC_MAX_SURFACE_EVENTS)
    assert.equal(over.coverage.uncheckedEvents, 1)
    assert.ok(over.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.eventLimitExceeded))
    assert.equal(over.coverage.limits.maxEvents, DIAGNOSTIC_MAX_SURFACE_EVENTS)
  })

  test('exactly 4 MiB of checked text is complete; one byte more is incomplete and half-checks nothing', async () => {
    const exact = 'a'.repeat(DIAGNOSTIC_MAX_TEXT_BYTES)
    const atLimit = value(await captureDiagnosticInput(boot({ events: [userMessage(0, exact)], cursor: 0 }).ctx, SESSION))
    assert.equal(atLimit.coverage.complete, true)
    assert.equal(atLimit.coverage.textBytesChecked, DIAGNOSTIC_MAX_TEXT_BYTES)
    assert.equal(atLimit.coverage.checkedEvents, 1)

    const over = 'a'.repeat(DIAGNOSTIC_MAX_TEXT_BYTES + 1)
    const overInput = value(await captureDiagnosticInput(boot({ events: [userMessage(0, over)], cursor: 0 }).ctx, SESSION))
    assert.equal(overInput.coverage.complete, false)
    assert.equal(overInput.coverage.checkedEvents, 0, 'the oversized entry is not half-checked')
    assert.equal(overInput.coverage.uncheckedEvents, 1)
    assert.ok(overInput.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.textLimitExceeded))
    assert.equal(overInput.entries.length, 0, 'no partial entry may be reported')
  })

  test('an oversized entry after a good one keeps the good one and stops cleanly', async () => {
    const events = [userMessage(0, 'small'), userMessage(1, 'a'.repeat(DIAGNOSTIC_MAX_TEXT_BYTES))]
    const input = value(await captureDiagnosticInput(boot({ events, cursor: 1 }).ctx, SESSION))
    assert.equal(input.coverage.complete, false)
    assert.equal(input.coverage.checkedEvents, 1)
    assert.equal(input.coverage.uncheckedEvents, 1)
    assert.equal(input.entries.length, 1)
    assert.equal(input.entries[0]!.sourceText, 'small')
  })
})

describe('C03/C04 — current surface only, never the raw log', () => {
  /**
   * 真实形状的观察：全量原始日志含 2000 条被压缩替换的旧事件（含旧附件、超 4 MiB 旧文本、
   * 超 D02 旧长文本），当前模型 surface 只有压缩摘要 + 一条当前长文本 + 一条助手回答。
   */
  function rawLogWithShadowedHistory(options: { readonly oldText?: string; readonly currentAttachment?: boolean } = {}): unknown[] {
    const oldText = options.oldText ?? '旧压缩附件正文'
    const old: unknown[] = []
    old.push(userMessage(0, oldText, { content: [{ type: 'file', name: 'old.pdf' }, { type: 'text', text: oldText }] }))
    old.push(userMessage(1, '旧'.repeat(DIAGNOSTIC_MAX_TEXT_BYTES + 1)))
    old.push(userMessage(2, '旧'.repeat(9000)))
    for (let seq = 3; seq < DIAGNOSTIC_MAX_SURFACE_EVENTS; seq += 1) {
      old.push(userMessage(seq, `旧历史 ${seq}`))
    }
    const replacement = {
      type: 'user/message',
      seq: DIAGNOSTIC_MAX_SURFACE_EVENTS,
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: DIAGNOSTIC_MAX_SURFACE_EVENTS - 1 },
      sourceEventSeqs: Array.from({ length: DIAGNOSTIC_MAX_SURFACE_EVENTS }, (_, index) => index),
      data: { content: [{ type: 'text', text: '压缩后的摘要' }] },
    }
    const large = userMessage(DIAGNOSTIC_MAX_SURFACE_EVENTS + 1, '长'.repeat(8193))
    const assistant = assistantMessage(DIAGNOSTIC_MAX_SURFACE_EVENTS + 2, '当前回答')
    const currentAttachment = options.currentAttachment === true
      ? [{
        type: 'user/message',
        seq: DIAGNOSTIC_MAX_SURFACE_EVENTS + 3,
        surfaceOp: 'append',
        data: { content: [{ type: 'file', name: 'current.pdf' }, { type: 'text', text: '当前附件' }] },
      }]
      : []
    return [...old, replacement, large, assistant, ...currentAttachment]
  }

  const CLOSED_TURN = [{ type: 'turn/start' }, { type: 'turn/end' }]

  test('shadowed history is excluded from entries, coverage, findings and limits', async () => {
    const ops = boot({ events: rawLogWithShadowedHistory(), boundary: CLOSED_TURN })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    assert.deepEqual(
      input.entries.map(entry => entry.sourceKey.kind === 'event' ? entry.sourceKey.seq : -1),
      [DIAGNOSTIC_MAX_SURFACE_EVENTS, DIAGNOSTIC_MAX_SURFACE_EVENTS + 1, DIAGNOSTIC_MAX_SURFACE_EVENTS + 2],
    )
    assert.deepEqual(input.entries.map(entry => entry.order), [0, 1, 2])
    assert.equal(input.coverage.complete, true)
    assert.equal(input.coverage.checkedEvents, 3)
    assert.equal(input.coverage.uncheckedEvents, 0)
    assert.equal(input.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.eventLimitExceeded), false)
    assert.equal(input.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.textLimitExceeded), false)
    assert.equal(input.blockers.some(blocker => blocker.code === 'unsupported-media'), false)

    const report = await runDiagnostic(ops.ctx, ops.sessionId)
    if (!report.ok) throw new Error(JSON.stringify(report))
    assert.equal(report.value.incomplete, false)
    assert.equal(report.value.readOnly, false)
    assert.deepEqual(report.value.migrationBlockers, [])
    assert.equal(report.value.findings.some(finding => finding.ruleId === 'D06'), false)
    const large = report.value.findings.find(finding => finding.ruleId === 'D02')
    assert.ok(large !== undefined, JSON.stringify(report.value.findings.map(finding => finding.id)))
    assert.deepEqual(large.sourceKeys, [`event:${SESSION}:${String(DIAGNOSTIC_MAX_SURFACE_EVENTS + 1)}:user/message`])
    assert.equal(report.value.findings.some(finding => finding.sourceKeys.includes(`event:${SESSION}:0:user/message`)), false)
  })

  test('surfaceFingerprint ignores shadowed history: changing old shadowed content keeps the fingerprint', async () => {
    const first = value(await captureDiagnosticInput(boot({ events: rawLogWithShadowedHistory({ oldText: '旧附件版本 A' }) }).ctx, SESSION))
    const second = value(await captureDiagnosticInput(boot({ events: rawLogWithShadowedHistory({ oldText: '旧附件版本 B，内容完全不同' }) }).ctx, SESSION))
    assert.equal(second.surfaceFingerprint, first.surfaceFingerprint)
    assert.equal(second.capturedThroughSeq, first.capturedThroughSeq)
  })

  test('an attachment still on the current surface is still blocked (negative control)', async () => {
    const ops = boot({ events: rawLogWithShadowedHistory({ currentAttachment: true }), boundary: CLOSED_TURN })
    const report = await runDiagnostic(ops.ctx, ops.sessionId)
    if (!report.ok) throw new Error(JSON.stringify(report))
    const currentKey = `event:${SESSION}:${String(DIAGNOSTIC_MAX_SURFACE_EVENTS + 3)}:user/message`
    const mediaBlocker = report.value.migrationBlockers.find(blocker => blocker.code === 'unsupported-media')
    assert.ok(mediaBlocker !== undefined, JSON.stringify(report.value.migrationBlockers))
    assert.deepEqual(mediaBlocker.sourceKeys, [currentKey])
    assert.ok(report.value.findings.some(finding => finding.ruleId === 'D06' && finding.sourceKeys.includes(currentKey)))
    assert.equal(report.value.findings.some(finding => finding.sourceKeys.includes(`event:${SESSION}:0:user/message`)), false)
  })

  test('the event limit applies to the current surface, not the raw log length', async () => {
    const old = Array.from({ length: 50 }, (_, index) => userMessage(index, `旧 ${index}`))
    const replacement = {
      type: 'user/message',
      seq: 50,
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 49 },
      sourceEventSeqs: Array.from({ length: 50 }, (_, index) => index),
      data: { content: [{ type: 'text', text: '摘要' }] },
    }
    const current = Array.from({ length: DIAGNOSTIC_MAX_SURFACE_EVENTS }, (_, index) => userMessage(51 + index, `当前 ${index}`))
    const input = value(await captureDiagnosticInput(boot({ events: [...old, replacement, ...current] }).ctx, SESSION))
    assert.equal(input.coverage.complete, false)
    assert.equal(input.coverage.checkedEvents, DIAGNOSTIC_MAX_SURFACE_EVENTS)
    assert.equal(input.coverage.uncheckedEvents, 1)
    assert.ok(input.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.eventLimitExceeded))
    assert.equal(input.entries.length, DIAGNOSTIC_MAX_SURFACE_EVENTS)
  })

  test('without readSurface the current surface is folded from the same observation log', async () => {
    const ops = boot({ events: rawLogWithShadowedHistory(), noReadSurface: true, boundary: CLOSED_TURN })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    assert.deepEqual(
      input.entries.map(entry => entry.sourceKey.kind === 'event' ? entry.sourceKey.seq : -1),
      [DIAGNOSTIC_MAX_SURFACE_EVENTS, DIAGNOSTIC_MAX_SURFACE_EVENTS + 1, DIAGNOSTIC_MAX_SURFACE_EVENTS + 2],
    )
    assert.equal(input.coverage.complete, true)
    assert.equal(input.blockers.some(blocker => blocker.code === 'unsupported-media'), false)
  })

  test('a surface captured at another cursor is diagnostic-changed and still releases the lease', async () => {
    const ops = boot({ surfaceCursor: 3 })
    const reply = await captureDiagnosticInput(ops.ctx, ops.sessionId)
    assert.equal(code(reply), REDLINE_ERROR.diagnosticChanged)
    assert.equal(ops.disposals(), 1)
  })

  test('a surface snapshot belonging to another session is diagnostic-changed', async () => {
    const ops = boot({ surfaceHeaderId: 'another-session' })
    const reply = await captureDiagnosticInput(ops.ctx, ops.sessionId)
    assert.equal(code(reply), REDLINE_ERROR.diagnosticChanged)
    assert.equal(ops.disposals(), 1)
  })

  test('a real empty observation (cursor -1, capturedThroughSeq null) is complete', async () => {
    const ops = boot({ events: [], cursor: -1, boundary: CLOSED_TURN })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    assert.equal(input.capturedThroughSeq, null)
    assert.equal(input.coverage.complete, true)
    assert.equal(input.entries.length, 0)
    assert.equal(input.blockers.length, 0)
  })

  test('a replacement in the middle keeps surface order without requiring increasing seqs', async () => {
    const raw = [
      userMessage(0, '第一条'),
      toolCall(1, 'call-1', 'bash'),
      toolResult(2, '旧工具结果', 'call-1'),
      assistantMessage(3, '回答'),
      {
        type: 'tool/result',
        seq: 4,
        surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
        sourceEventSeqs: [2],
        data: { callId: 'call-1', message: { content: [{ type: 'tool-result', content: [{ type: 'text', text: '裁剪后的工具结果' }] }] } },
      },
    ]
    const input = value(await captureDiagnosticInput(boot({ events: raw }).ctx, SESSION))
    assert.deepEqual(
      input.entries.map(entry => entry.sourceKey.kind === 'event' ? entry.sourceKey.seq : -1),
      [0, 4, 3],
    )
    assert.equal(input.entries[1]!.text, '裁剪后的工具结果')
    assert.equal(input.entries[1]!.toolLink?.callId, 'call-1')
    assert.equal(input.coverage.complete, true)
  })
})


describe('C03/C04 — measurements: unknown is null, never 0', () => {
  test('without tokenMeter the token measurements are null with an explicit reason', async () => {
    const ops = boot({ events: [userMessage(0, '正文')], cursor: 0 })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    for (const id of ['context-occupancy', 'context-window', 'surface-total-tokens', 'tool-result-tokens']) {
      assert.equal(measurementOf(input, id).value, null, `${id} must be null, never 0`)
    }
    assert.ok(input.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.noTokenMeter))
    // Missing measurements are NOT a coverage failure (docs/19 §4.2).
    assert.equal(input.coverage.complete, true)
  })

  test('an available tokenMeter yields same-口径 surface total and tool-result tokens', async () => {
    const events = [
      userMessage(0, '正文'),
      toolCall(1, 'call-1', 'bash'),
      toolResult(2, TOOL_TEXT, 'call-1'),
    ]
    const meter = {
      measure: () => ({
        logRevision: 4,
        baseline: { kind: 'usage', tokens: 100, usage: { uncachedInputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } },
        surfaceDeltaTokens: 0,
        totalTokens: 120,
        surfaceTokens: 120,
        nodes: [
          { seq: 0, tokens: 40, heuristicTokens: 40 },
          { seq: 2, tokens: 80, heuristicTokens: 80 },
        ],
      }),
    }
    const ops = boot({ events, cursor: 2, tokenMeter: meter })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    assert.deepEqual(measurementOf(input, 'surface-total-tokens'), {
      id: 'surface-total-tokens', value: 120, unit: 'tokens', source: 'tokenMeter', estimated: false, asOfSeq: 4,
    })
    assert.deepEqual(measurementOf(input, 'tool-result-tokens'), {
      id: 'tool-result-tokens', value: 80, unit: 'tokens', source: 'tokenMeter', estimated: false, asOfSeq: 4,
    })
  })

  test('a tokenMeter whose surface disagrees with the observation is unknown, not a guess', async () => {
    const meter = {
      measure: () => ({
        logRevision: 9,
        baseline: { kind: 'none', tokens: 0 },
        surfaceDeltaTokens: 0,
        totalTokens: 10,
        surfaceTokens: 10,
        nodes: [{ seq: 777, tokens: 10, heuristicTokens: 10 }],
      }),
    }
    const ops = boot({ events: [userMessage(0, '正文')], cursor: 0, tokenMeter: meter })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    assert.equal(measurementOf(input, 'surface-total-tokens').value, null)
    assert.equal(measurementOf(input, 'tool-result-tokens').value, null)
  })

  test('contextPressure supplies occupancy and window from one source', async () => {
    const ops = boot({
      events: [userMessage(0, '正文')],
      cursor: 0,
      contextPressure: { pressureTokens: 800, projectedTokens: 820, contextWindow: 1000 },
      contextPressureAsOf: 7,
    })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    assert.equal(measurementOf(input, 'context-occupancy').value, 820)
    assert.equal(measurementOf(input, 'context-occupancy').estimated, true)
    assert.equal(measurementOf(input, 'context-window').value, 1000)
    assert.equal(measurementOf(input, 'context-window').source, 'contextPressure')
    assert.ok(!input.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.noContextWindow))
  })

  test('a missing window is unknown and does not fake a ratio', async () => {
    const ops = boot({
      events: [userMessage(0, '正文')],
      cursor: 0,
      contextPressure: { pressureTokens: 800 },
    })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    assert.equal(measurementOf(input, 'context-occupancy').value, 800)
    assert.equal(measurementOf(input, 'context-window').value, null)
    assert.ok(input.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.noContextWindow))
  })
})

describe('C03 — local drafts shape the migration copy, not the source', () => {
  test('a local edit supplies text while sourceText keeps the original', async () => {
    const edit: LocalEdit = { seq: 0, text: '本地改过的正文', reasoning: '本地思考', isError: false, updatedAt: '2026-10-17T00:00:00.000Z' }
    const table = putEdit({}, edit)
    const ops = boot({ drafts: table })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    const entry = entryOf(input, 'user/message')
    assert.equal(entry.sourceText, LONG)
    assert.equal(entry.text, '本地改过的正文')
    assert.equal(entry.reasoning, '本地思考')
    assert.equal(entry.edited, true)
    assert.equal(input.draftRevision, draftRevisionOf(SESSION, table))
  })

  test('a deleted row is listed with its tombstone and never participates in D02/D03', async () => {
    const table = putDeleted({}, 0, '2026-10-17T00:00:00.000Z')
    const ops = boot({ drafts: table, events: [userMessage(0, LONG)], cursor: 0 })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    assert.equal(input.entries[0]!.deleted, true)
    assert.equal(input.draftRevision, draftRevisionOf(SESSION, table))
  })

  test('a corrupt draft file is refused, never treated as an empty table', async () => {
    const ops = boot({ corruptDraft: '{ not json' })
    const reply = await captureDiagnosticInput(ops.ctx, ops.sessionId)
    assert.equal(code(reply), REDLINE_ERROR.draftCorrupt)
  })
})

describe('C03 — producer identity for duplicate grouping', () => {
  test('inject/skill producers are named; plain user messages have none', async () => {
    const events = [
      userMessage(0, '普通用户正文'),
      { type: 'user/message', seq: 1, surfaceOp: 'append', data: { content: [{ type: 'text', text: '注入正文' }], source: { kind: 'inject', name: 'instructions' } } },
      { type: 'user/message', seq: 2, surfaceOp: 'append', data: { content: [{ type: 'text', text: '技能正文' }], source: { kind: 'skill-invocation', name: 'review' } } },
    ]
    const ops = boot({ events, cursor: 2 })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    const bySeq = new Map(input.entries.map(entry => [entry.sourceKey.kind === 'event' ? entry.sourceKey.seq : -1, entry]))
    assert.equal(bySeq.get(0)!.sourceRole, 'user')
    assert.equal(bySeq.get(0)!.producer, null)
    assert.equal(bySeq.get(1)!.sourceRole, 'inject')
    assert.match(bySeq.get(1)!.producer ?? '', /inject/)
    assert.equal(bySeq.get(2)!.sourceRole, 'skill')
    assert.match(bySeq.get(2)!.producer ?? '', /review/)
    assert.notEqual(bySeq.get(1)!.producer, bySeq.get(2)!.producer)
  })

  test('two injections of the same producer share the producer string', async () => {
    const inject = (seq: number, text: string) => ({
      type: 'user/message', seq, surfaceOp: 'append',
      data: { content: [{ type: 'text', text }], source: { kind: 'inject', name: 'instructions' } },
    })
    const ops = boot({ events: [inject(0, '同一段注入'), inject(1, '同一段注入')], cursor: 1 })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    assert.equal(input.entries[0]!.producer, input.entries[1]!.producer)
  })
})

// ── C07「并发合并」/ docs/19 §4.3 ─────────────────────────────────────────────
//
// The contract asks for two opposite-sounding things, and both are asserted here:
//   · two CONCURRENT reads of the same session share ONE capture (no duplicate
//     heavy observation);
//   · it is NOT a cache: once the shared read settles, the next read captures
//     again, so a report can never describe a stale surface.

describe('C07 — concurrent same-session reads are merged, never cached', () => {
  test('two overlapping signal-free reads observe the session exactly once', async () => {
    const ops = boot()
    const [first, second] = await Promise.all([
      captureDiagnosticInput(ops.ctx, ops.sessionId),
      captureDiagnosticInput(ops.ctx, ops.sessionId),
    ])
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.equal(second.ok, true, JSON.stringify(second))
    assert.equal(ops.observeCalls(), 1, 'the overlapping reads shared one capture')
    assert.equal(ops.disposals(), 1, 'and therefore disposed exactly one lease')
  })

  test('a later read captures again: the merge is in-flight only, never a cache', async () => {
    const ops = boot()
    const first = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    const second = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    assert.equal(ops.observeCalls(), 2, 'the settled read is not reused')
    assert.equal(ops.disposals(), 2, 'each capture disposed its own lease')
    assert.deepEqual(second, first, 'the same source state yields the same report input')
  })

  test('a caller that passes a signal opts out of merging and owns its own lease', async () => {
    const ops = boot()
    const controller = new AbortController()
    const [shared, signalled] = await Promise.all([
      captureDiagnosticInput(ops.ctx, ops.sessionId),
      captureDiagnosticInput(ops.ctx, ops.sessionId, { signal: controller.signal }),
    ])
    assert.equal(shared.ok, true, JSON.stringify(shared))
    assert.equal(signalled.ok, true, JSON.stringify(signalled))
    assert.equal(ops.observeCalls(), 2, 'a cancellable caller gets its own capture')
    assert.equal(ops.disposals(), 2)
  })

  test('a merged failure is shared and still releases the in-flight slot', async () => {
    const ops = boot({ observeThrows: true })
    const [first, second] = await Promise.all([
      captureDiagnosticInput(ops.ctx, ops.sessionId),
      captureDiagnosticInput(ops.ctx, ops.sessionId),
    ])
    assert.equal(first.ok, false)
    assert.equal(second.ok, false)
    assert.equal(ops.observeCalls(), 1, 'the failure was shared, not retried twice')
    // 失败之后槽位必须释放，否则一次坏读会永久毒住这个 session 的体检。
    const again = await captureDiagnosticInput(ops.ctx, ops.sessionId)
    assert.equal(again.ok, false)
    assert.equal(ops.observeCalls(), 2, 'the slot was released after the failure')
  })
})

// ── fresh review fixes: DSH-strict fallback validation, bounded raw-log work ──
//
// 期望值由 DSH 规范实现（`foldSurface`）给出；生产实现只允许更保守（把非法日志标成
// incomplete/readOnly 或拒绝跨 cut），不允许把 DSH 会拒绝的日志当合法 surface。

describe('review fix — DSH-strict surface folding and cross-cut proof', () => {
  test('readSurface throwing is diagnostic-unavailable and still releases the lease', async () => {
    const ops = boot({ readSurfaceThrows: true })
    const reply = await captureDiagnosticInput(ops.ctx, ops.sessionId)
    assert.equal(code(reply), REDLINE_ERROR.diagnosticUnavailable)
    assert.equal(ops.disposals(), 1)
  })

  test('a surface event whose seq/type is not in the lease log is diagnostic-changed', async () => {
    const wrongType = boot({
      surfaceEvents: [assistantMessage(0, '错位的 surface 事件')],
    })
    assert.equal(code(await captureDiagnosticInput(wrongType.ctx, wrongType.sessionId)), REDLINE_ERROR.diagnosticChanged)
    assert.equal(wrongType.disposals(), 1)

    const outOfLog = boot({
      surfaceEvents: [{ type: 'user/message', seq: 99, surfaceOp: 'append', data: { content: [{ type: 'text', text: '越界' }] } }],
    })
    assert.equal(code(await captureDiagnosticInput(outOfLog.ctx, outOfLog.sessionId)), REDLINE_ERROR.diagnosticChanged)
    assert.equal(outOfLog.disposals(), 1)
  })

  test('empty-log lease cursor -1 and readSurface capturedThroughSeq null normalize to the same empty cut', async () => {
    for (const noReadSurface of [false, true]) {
      const ops = boot({ events: [], cursor: -1, noReadSurface })
      const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
      assert.equal(input.capturedThroughSeq, null)
      assert.equal(input.coverage.complete, true)
      assert.equal(input.entries.length, 0)
    }
    const mismatch = boot({ surfaceCursor: null })
    assert.equal(code(await captureDiagnosticInput(mismatch.ctx, mismatch.sessionId)), REDLINE_ERROR.diagnosticChanged)
    const emptyMismatch = boot({ events: [], cursor: -1, surfaceCursor: 0 })
    assert.equal(code(await captureDiagnosticInput(emptyMismatch.ctx, emptyMismatch.sessionId)), REDLINE_ERROR.diagnosticChanged)
  })

  test('a non-empty raw log with an empty current surface is complete with zero entries', async () => {
    const events = [{ type: 'turn/start', seq: 0 }, toolCall(1, 'call-1', 'bash')]
    for (const noReadSurface of [false, true]) {
      const ops = boot({ events, cursor: 1, noReadSurface })
      const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
      assert.equal(input.capturedThroughSeq, 1)
      assert.equal(input.entries.length, 0)
      assert.equal(input.coverage.complete, true)
      assert.equal(input.blockers.length, 0)
    }
  })

  test('nested and overlapping replacements fold exactly like DSH foldSurface', async () => {
    const events = [
      userMessage(0, 'A'),
      assistantMessage(1, 'B'),
      userMessage(2, 'C'),
      {
        type: 'user/message', seq: 3,
        surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 },
        sourceEventSeqs: [0, 1],
        data: { content: [{ type: 'text', text: '摘要一' }] },
      },
      {
        type: 'user/message', seq: 4,
        surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
        sourceEventSeqs: [2],
        data: { content: [{ type: 'text', text: '摘要二' }] },
      },
      {
        type: 'user/message', seq: 5,
        surfaceOp: { op: 'replace', startSeq: 3, endSeq: 4 },
        sourceEventSeqs: [3, 4],
        data: { content: [{ type: 'text', text: '最终摘要' }] },
      },
      assistantMessage(6, '回答'),
    ]
    const expected = [5, 6]
    assert.deepEqual(currentSurfaceOf(events).map(event => (event as { seq: number }).seq), expected, 'DSH oracle')
    for (const noReadSurface of [false, true]) {
      const ops = boot({ events, noReadSurface })
      const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
      assert.deepEqual(
        input.entries.map(entry => entry.sourceKey.kind === 'event' ? entry.sourceKey.seq : -1),
        expected,
        `noReadSurface=${String(noReadSurface)}`,
      )
      assert.equal(input.coverage.complete, true)
    }
  })

  test('fallback fold rejects a surface-eligible event missing its surfaceOp marker', async () => {
    const events = [{
      type: 'user/message', seq: 0,
      data: { content: [{ type: 'text', text: '缺 marker' }] },
    }]
    const input = value(await captureDiagnosticInput(boot({ events, noReadSurface: true }).ctx, SESSION))
    assert.equal(input.coverage.complete, false)
    assert.ok(input.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.identityUnverified))
    assert.ok(input.blockers.some(blocker => blocker.code === 'invalid-identity'))
    assert.equal(input.entries.length, 1, 'the invalid event is still shown, never silently dropped')
    const report = await runDiagnostic(boot({ events, noReadSurface: true }).ctx, SESSION)
    if (!report.ok) throw new Error(JSON.stringify(report))
    assert.equal(report.value.incomplete, true)
    assert.equal(report.value.readOnly, true)
  })

  test('fallback fold rejects a non-surface-eligible event carrying surfaceOp (DSH rule)', async () => {
    const events = [
      userMessage(0, '正文'),
      { type: 'turn/start', seq: 1, surfaceOp: 'append' },
    ]
    const input = value(await captureDiagnosticInput(boot({ events, noReadSurface: true }).ctx, SESSION))
    assert.equal(input.coverage.complete, false)
    assert.ok(input.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.identityUnverified))
    assert.deepEqual(
      input.entries.map(entry => entry.sourceKey.kind === 'event' ? entry.sourceKey.seq : -1),
      [0],
      'a non-eligible event never joins the surface',
    )
  })

  test('unknown ignorable records may carry opaque metadata like DSH, without touching the surface', async () => {
    const events = [
      userMessage(0, '正文'),
      { type: 'plugin:custom/thing', seq: 1, ignorable: true, surfaceOp: 'append', data: {} },
    ]
    const input = value(await captureDiagnosticInput(boot({ events, noReadSurface: true }).ctx, SESSION))
    assert.equal(input.coverage.complete, true)
    assert.deepEqual(
      input.entries.map(entry => entry.sourceKey.kind === 'event' ? entry.sourceKey.seq : -1),
      [0],
    )
  })

  test('fallback fold rejects malformed replace ops (shape, endpoints, ordering)', async () => {
    const badOps: readonly [string, Record<string, unknown>][] = [
      ['extra key', { op: 'replace', startSeq: 0, endSeq: 1, extra: true }],
      ['missing endSeq', { op: 'replace', startSeq: 0 }],
      ['negative start', { op: 'replace', startSeq: -1, endSeq: 1 }],
      ['non-integer end', { op: 'replace', startSeq: 0, endSeq: 1.5 }],
      ['endpoint not earlier than event', { op: 'replace', startSeq: 0, endSeq: 9 }],
      ['start after end', { op: 'replace', startSeq: 1, endSeq: 0 }],
    ]
    for (const [label, op] of badOps) {
      const events = [
        userMessage(0, 'A'),
        userMessage(1, 'B'),
        { type: 'user/message', seq: 2, surfaceOp: op, data: { content: [{ type: 'text', text: '坏替换' }] } },
      ]
      const input = value(await captureDiagnosticInput(boot({ events, noReadSurface: true }).ctx, SESSION))
      assert.equal(input.coverage.complete, false, label)
      assert.ok(input.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.identityUnverified), label)
      assert.ok(input.entries.some(entry => entry.sourceKey.kind === 'event' && entry.sourceKey.seq === 2), `${label}: event kept`)
    }
    const shadowedEndpoint = [
      userMessage(0, 'A'),
      userMessage(1, 'B'),
      {
        type: 'user/message', seq: 2,
        surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 },
        sourceEventSeqs: [0, 1],
        data: { content: [{ type: 'text', text: '摘要' }] },
      },
      {
        type: 'user/message', seq: 3,
        surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
        data: { content: [{ type: 'text', text: '端点已不在当前 surface' }] },
      },
    ]
    const missing = value(await captureDiagnosticInput(boot({ events: shadowedEndpoint, noReadSurface: true }).ctx, SESSION))
    assert.equal(missing.coverage.complete, false)
    assert.ok(missing.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.identityUnverified))
  })

  test('raw log seq must be contiguous from 0 (gap or leading 1 is incomplete)', async () => {
    const gap = [userMessage(0, 'A'), userMessage(2, 'B')]
    const startsAtOne = [userMessage(1, 'A')]
    for (const events of [gap, startsAtOne]) {
      const fallbackOps = boot({ events, noReadSurface: true })
      const input = value(await captureDiagnosticInput(fallbackOps.ctx, fallbackOps.sessionId))
      assert.equal(input.coverage.complete, false)
      assert.ok(input.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.identityUnverified))
      // readSurface 路径：真实 DSH 在 foldSurface 抛 SESSION_QUERY_INVALID_SURFACE → unavailable，
      // 不再用 surfaceEvents: [] 伪造一个成功返回的 surface。
      const surfaceOps = boot({ events })
      const reply = await captureDiagnosticInput(surfaceOps.ctx, surfaceOps.sessionId)
      assert.equal(code(reply), REDLINE_ERROR.diagnosticUnavailable)
      assert.equal(surfaceOps.disposals(), 1)
    }
  })
})

describe('review fix — raw-log work is bounded by the current surface', () => {
  test('historical unrelated tool/call arguments are never canonicalized', async () => {
    let touches = 0
    const historicalArgs = {
      get payload() {
        touches += 1
        return 'x'.repeat(4096)
      },
    }
    const events = [
      userMessage(0, '当前正文'),
      toolCall(1, 'old-call', 'bash', historicalArgs),
      toolResult(2, '旧工具结果', 'old-call'),
      {
        type: 'user/message', seq: 3,
        surfaceOp: { op: 'replace', startSeq: 0, endSeq: 2 },
        sourceEventSeqs: [0, 1, 2],
        data: { content: [{ type: 'text', text: '压缩摘要' }] },
      },
      toolCall(4, 'live-call', 'bash', { cmd: 'pwd' }),
      toolResult(5, '当前工具结果', 'live-call'),
    ]
    const input = value(await captureDiagnosticInput(boot({ events }).ctx, SESSION))
    assert.equal(touches, 0, 'a historical tool/call unrelated to the current surface must not be serialized')
    assert.deepEqual(
      input.entries.map(entry => entry.sourceKey.kind === 'event' ? entry.sourceKey.seq : -1),
      [3, 5],
    )
    assert.equal(input.entries[1]!.toolLink?.callId, 'live-call')
    assert.equal(input.entries[1]!.toolLink?.argsSummary, '{"cmd":"pwd"}')
    assert.equal(input.coverage.complete, true)
  })

  test('a long raw log with thousands of historical large tool calls keeps only current surface work', async () => {
    let touches = 0
    const bigArgs = () => ({
      get blob() {
        touches += 1
        return 'x'.repeat(65536)
      },
    })
    const events: unknown[] = []
    for (let index = 0; index < 2000; index += 2) {
      events.push(toolCall(index, `old-${String(index)}`, 'bash', bigArgs()))
      events.push(toolResult(index + 1, '旧结果', `old-${String(index)}`))
    }
    events.push({
      type: 'user/message', seq: 2000,
      surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1999 },
      sourceEventSeqs: Array.from({ length: 2000 }, (_, index) => index),
      data: { content: [{ type: 'text', text: '摘要' }] },
    })
    events.push(toolCall(2001, 'live', 'bash', { cmd: 'ls' }))
    events.push(toolResult(2002, '当前结果', 'live'))
    const input = value(await captureDiagnosticInput(boot({ events }).ctx, SESSION))
    assert.equal(touches, 0)
    assert.deepEqual(
      input.entries.map(entry => entry.sourceKey.kind === 'event' ? entry.sourceKey.seq : -1),
      [2000, 2002],
    )
    assert.equal(input.entries[1]!.toolLink?.callId, 'live')
    assert.equal(input.coverage.complete, true)
  })

   test('fallback fold stays linear across a long log with thousands of replacements', async () => {
     const BASE = 50000
     const REPLACEMENTS = 15000
     const events: unknown[] = []
     for (let index = 0; index < BASE; index += 1) events.push(userMessage(index, `历史 ${String(index)}`))
     for (let index = 0; index < REPLACEMENTS; index += 1) {
       events.push({
         type: 'user/message',
         seq: BASE + index,
         surfaceOp: { op: 'replace', startSeq: index, endSeq: index },
         sourceEventSeqs: [index],
         data: { content: [{ type: 'text', text: `替换 ${String(index)}` }] },
       })
     }
     const started = performance.now()
     const input = value(await captureDiagnosticInput(boot({ events, noReadSurface: true }).ctx, SESSION))
     const elapsed = performance.now() - started
     assert.equal(input.coverage.complete, false)
     assert.ok(input.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.eventLimitExceeded))
     assert.equal(input.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.identityUnverified), false)
     assert.equal(input.entries.length, DIAGNOSTIC_MAX_SURFACE_EVENTS)
     const first = input.entries[0]!
     assert.equal(first.sourceKey.kind === 'event' ? first.sourceKey.seq : -1, BASE)
     const last = input.entries[DIAGNOSTIC_MAX_SURFACE_EVENTS - 1]!
     assert.equal(last.sourceKey.kind === 'event' ? last.sourceKey.seq : -1, BASE + DIAGNOSTIC_MAX_SURFACE_EVENTS - 1)
     assert.ok(elapsed < 1000, `fallback fold + capture took ${elapsed.toFixed(1)}ms`)
   })
 })

// ── fresh review fix2: 回退折叠补齐 DSH foldSurface 校验，非法日志 fail-closed ──
//
// 需求判定表（实现前定稿，期望值不取自被测实现）：
//   R1 sourceEventSeqs 漏掉被替换节点：DSH foldSurface 抛错；回退折叠 identityOk=false，
//      coverage.complete=false + identityUnverified，报告 incomplete/readOnly，不接受新 trim。
//   R2 tool/result 替换错目标/改 callId/跨多个节点：同上 fail-closed。
//   R3 非 system/message 替换头部 system/message，或 system/message 覆盖头部+其他节点：同上。
//   R4 developer/message 的 headerSeq 指向非 request/header、缺失或工具名不匹配：同上。
//   R5 合法替换（developer header、tool/result 仅改 content、system head 由 system/message 单节点
//      替换）仍 complete=true；readSurface 与回退折叠给出相同条目/覆盖/指纹。
//   R6 反向替换（startSeq 在 endSeq 之后）长序列：首个非法事件即短路，不再反复走到链尾、
//      不再增长链表；保留已折叠前缀与该非法事件用于安全展示，其后事件不再折叠。
describe('review fix2 — fallback fold matches DSH foldSurface validation', () => {
  const CLOSED = [{ type: 'turn/start' }, { type: 'turn/end' }]

  const developerHeader = (seq: number, headerSeq: unknown, content: unknown[]): unknown => ({
    type: 'developer/message',
    seq,
    surfaceOp: 'append',
    data: {
      ...(headerSeq === undefined ? {} : { headerSeq }),
      message: { role: 'developer', content },
    },
  })

  const systemMessage = (seq: number, text: string): unknown => ({
    type: 'system/message',
    seq,
    surfaceOp: 'append',
    data: { message: { role: 'system', content: [{ type: 'text', text }] } },
  })

  const baseTool = [
    userMessage(0, 'A'),
    toolCall(1, 'call-1', 'bash'),
    toolResult(2, '旧工具结果', 'call-1'),
  ]

  const validDeveloperHeader = [
    {
      type: 'request/header',
      seq: 0,
      data: { header: { tools: [{ name: 'bash', description: 'run a command', parameters: { type: 'object' } }] } },
    },
    developerHeader(1, 0, [
      { type: 'text', text: '工具说明' },
      { type: 'tool-addition', toolName: 'bash' },
    ]),
    userMessage(2, '用户正文'),
  ]

  const validToolResultRewrite = [
    ...baseTool,
    {
      type: 'tool/result',
      seq: 3,
      surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
      sourceEventSeqs: [2],
      data: {
        callId: 'call-1',
        message: { content: [{ type: 'tool-result', content: [{ type: 'text', text: '裁剪后的工具结果' }] }] },
      },
    },
  ]

  const validSystemHeadRewrite = [
    systemMessage(0, '系统提示'),
    userMessage(1, '用户'),
    {
      type: 'system/message',
      seq: 2,
      surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
      sourceEventSeqs: [0],
      data: { message: { role: 'system', content: [{ type: 'text', text: '新的系统提示' }] } },
    },
  ]

  const imageMessage = (seq: number, imageCount: number, options: { offloaded?: boolean } = {}): unknown => ({
    type: 'user/message',
    seq,
    surfaceOp: 'append',
    data: {
      content: [
        { type: 'text', text: '带图正文' },
        ...Array.from({ length: imageCount }, (_, index) => ({
          type: 'image',
          attachment: { id: `image-${String(seq)}-${String(index)}` },
          ...(options.offloaded === true ? { offloaded: true } : {}),
        })),
      ],
    },
  })

  const imageOffload = (seq: number, targets: unknown): unknown => ({
    type: 'image/offload',
    seq,
    data: { targets },
  })

  const validImageOffload = [
    imageMessage(0, 1),
    imageOffload(1, [{ seq: 0, imageIndexes: [0] }]),
    userMessage(2, '后续正文'),
  ]

  const validChainedImageOffload = [
    imageMessage(0, 2),
    imageOffload(1, [{ seq: 0, imageIndexes: [0] }]),
    imageOffload(2, [{ seq: 0, imageIndexes: [1] }]),
  ]

  const validToolResultImageOffload = [
    toolCall(0, 'call-image', 'view'),
    {
      type: 'tool/result',
      seq: 1,
      surfaceOp: 'append',
      data: {
        callId: 'call-image',
        message: { content: [{ type: 'text', text: '结果文本' }, { type: 'image', attachment: { id: 'tool-image' } }] },
      },
    },
    imageOffload(2, [{ seq: 1, imageIndexes: [0] }]),
  ]

  const validCases: readonly [string, readonly unknown[]][] = [
    ['valid developer header', validDeveloperHeader],
    ['valid tool/result content rewrite', validToolResultRewrite],
    ['valid system head rewrite', validSystemHeadRewrite],
    ['valid image/offload on user/message', validImageOffload],
    ['valid chained image/offload decisions', validChainedImageOffload],
    ['valid image/offload on tool/result', validToolResultImageOffload],
  ]

  const invalidCases: readonly [string, readonly unknown[]][] = [
    ['sourceEventSeqs omits a shadowed node', [
      userMessage(0, 'A'),
      userMessage(1, 'B'),
      {
        type: 'user/message',
        seq: 2,
        surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 },
        sourceEventSeqs: [0],
        data: { content: [{ type: 'text', text: '摘要' }] },
      },
    ]],
    ['tool/result replacement targets user/message', [
      ...baseTool,
      {
        type: 'tool/result',
        seq: 3,
        surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
        sourceEventSeqs: [0],
        data: {
          callId: 'call-1',
          message: { content: [{ type: 'tool-result', content: [{ type: 'text', text: '改写' }] }] },
        },
      },
    ]],
    ['tool/result replacement changes callId', [
      ...baseTool,
      {
        type: 'tool/result',
        seq: 3,
        surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
        sourceEventSeqs: [2],
        data: {
          callId: 'call-other',
          message: { content: [{ type: 'tool-result', content: [{ type: 'text', text: '改写' }] }] },
        },
      },
    ]],
    ['tool/result replacement spans multiple nodes', [
      ...baseTool,
      {
        type: 'tool/result',
        seq: 3,
        surfaceOp: { op: 'replace', startSeq: 0, endSeq: 2 },
        sourceEventSeqs: [0, 1, 2],
        data: {
          callId: 'call-1',
          message: { content: [{ type: 'tool-result', content: [{ type: 'text', text: '改写' }] }] },
        },
      },
    ]],
    ['non-system message replaces the system head', [
      systemMessage(0, '系统提示'),
      userMessage(1, '用户'),
      {
        type: 'user/message',
        seq: 2,
        surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
        sourceEventSeqs: [0],
        data: { content: [{ type: 'text', text: '试图覆盖系统头' }] },
      },
    ]],
    ['system message replacement covers the head plus another node', [
      systemMessage(0, '系统提示'),
      userMessage(1, '用户'),
      {
        type: 'system/message',
        seq: 2,
        surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 },
        sourceEventSeqs: [0, 1],
        data: { message: { role: 'system', content: [{ type: 'text', text: '覆盖两节点' }] } },
      },
    ]],
    ['developer headerSeq points at a non request/header event', [
      userMessage(0, 'A'),
      developerHeader(1, 0, [
        { type: 'text', text: '工具说明' },
        { type: 'tool-addition', toolName: 'bash' },
      ]),
    ]],
    ['developer tool-addition lacks headerSeq', [
      userMessage(0, 'A'),
      developerHeader(1, undefined, [
        { type: 'text', text: '工具说明' },
        { type: 'tool-addition', toolName: 'bash' },
      ]),
    ]],
    ['developer tool-addition names no tool in headerSeq', [
      {
        type: 'request/header',
        seq: 0,
        data: { header: { tools: [{ name: 'read', description: 'read a file', parameters: { type: 'object' } }] } },
      },
      developerHeader(1, 0, [
        { type: 'text', text: '工具说明' },
        { type: 'tool-addition', toolName: 'bash' },
      ]),
    ]],
    ['image/offload data has an extra key', [
      imageMessage(0, 1),
      { type: 'image/offload', seq: 1, data: { targets: [{ seq: 0, imageIndexes: [0] }], extra: true } },
    ]],
    ['image/offload has empty targets', [
      imageMessage(0, 1),
      imageOffload(1, []),
    ]],
    ['image/offload target seq is not a current surface node', [
      imageMessage(0, 1),
      imageOffload(1, [{ seq: 9, imageIndexes: [0] }]),
    ]],
    ['image/offload target is an assistant/message', [
      assistantMessage(0, '没有图片'),
      imageOffload(1, [{ seq: 0, imageIndexes: [0] }]),
    ]],
    ['image/offload repeats a target seq in one decision', [
      imageMessage(0, 2),
      imageOffload(1, [{ seq: 0, imageIndexes: [0] }, { seq: 0, imageIndexes: [1] }]),
    ]],
    ['image/offload imageIndexes is not strictly increasing', [
      imageMessage(0, 2),
      imageOffload(1, [{ seq: 0, imageIndexes: [1, 1] }]),
    ]],
    ['image/offload imageIndexes is negative', [
      imageMessage(0, 1),
      imageOffload(1, [{ seq: 0, imageIndexes: [-1] }]),
    ]],
    ['image/offload image index does not exist', [
      imageMessage(0, 1),
      imageOffload(1, [{ seq: 0, imageIndexes: [1] }]),
    ]],
    ['image/offload targets an already offloaded image', [
      imageMessage(0, 1, { offloaded: true }),
      imageOffload(1, [{ seq: 0, imageIndexes: [0] }]),
    ]],
    ['image/offload repeats an earlier decision on the same image', [
      imageMessage(0, 1),
      imageOffload(1, [{ seq: 0, imageIndexes: [0] }]),
      imageOffload(2, [{ seq: 0, imageIndexes: [0] }]),
    ]],
    ['image/offload targets a shadowed node', [
      imageMessage(0, 1),
      {
        type: 'user/message',
        seq: 1,
        surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
        sourceEventSeqs: [0],
        data: { content: [{ type: 'text', text: '替换后没有图片' }] },
      },
      imageOffload(2, [{ seq: 0, imageIndexes: [0] }]),
    ]],
    ['image/offload target content is not iterable', [
      { type: 'user/message', seq: 0, surfaceOp: 'append', data: { content: null } },
      imageOffload(1, [{ seq: 0, imageIndexes: [0] }]),
    ]],
  ]

  test('every invalid replacement is rejected by DSH foldSurface and fails closed in fallback capture', async () => {
    for (const [label, events] of invalidCases) {
      assert.throws(
        () => foldSurface(events as never, [oracleImageOffloadProjection] as never),
        Error,
        `${label}: DSH oracle must reject`,
      )
      const input = value(await captureDiagnosticInput(boot({ events, noReadSurface: true, boundary: CLOSED }).ctx, SESSION))
      assert.equal(input.coverage.complete, false, label)
      assert.ok(input.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.identityUnverified), label)
      assert.ok(input.blockers.some(blocker => blocker.code === 'invalid-identity'), label)
      const report = await runDiagnostic(boot({ events, noReadSurface: true, boundary: CLOSED }).ctx, SESSION)
      if (!report.ok) throw new Error(JSON.stringify(report))
      assert.equal(report.value.incomplete, true, label)
      assert.equal(report.value.readOnly, true, label)
    }
  })

  test('invalid raw log: real readSurface throws SESSION_QUERY_INVALID_SURFACE → diagnostic-unavailable; fallback is incomplete/readOnly', async () => {
    for (const [label, events] of invalidCases) {
      // readSurface 路径：真实 DSH 内部 foldSurface(events, currentSessionMessageProjections)
      // 这一层的抛错被包装成 SESSION_QUERY_INVALID_SURFACE；插件映射为 diagnostic-unavailable。
      // （foldSurface 之后的 snapshotSessionEvent 快照校验层直接抛错、不被包装，同样被插件映射。）
      const readOps = boot({ events, boundary: CLOSED })
      const reply = await captureDiagnosticInput(readOps.ctx, SESSION)
      assert.equal(code(reply), REDLINE_ERROR.diagnosticUnavailable, `${label}: readSurface capture`)
      assert.match(
        (reply as { error: { message: string } }).error.message,
        /invalid session surface/,
        `${label}: underlying readSurface error stays observable`,
      )
      assert.equal(readOps.disposals(), 1, `${label}: lease released on readSurface failure`)
      const readReport = await runDiagnostic(boot({ events, boundary: CLOSED }).ctx, SESSION)
      assert.equal(code(readReport), REDLINE_ERROR.diagnosticUnavailable, `${label}: readSurface report`)

      // 回退路径：没有 readSurface 时本地按同一份 DSH 语义折叠，非法即 fail-closed。
      const fallback = value(await captureDiagnosticInput(boot({ events, noReadSurface: true, boundary: CLOSED }).ctx, SESSION))
      assert.equal(fallback.coverage.complete, false, `${label}: fallback`)
      assert.ok(fallback.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.identityUnverified), `${label}: fallback`)
      assert.ok(fallback.blockers.some(blocker => blocker.code === 'invalid-identity'), `${label}: fallback`)
      const report = await runDiagnostic(boot({ events, noReadSurface: true, boundary: CLOSED }).ctx, SESSION)
      if (!report.ok) throw new Error(JSON.stringify(report))
      assert.equal(report.value.incomplete, true, `${label}: fallback`)
      assert.equal(report.value.readOnly, true, `${label}: fallback`)
    }
  })

  test('valid replacements stay complete and readSurface/fallback agree on entries, coverage and fingerprint', async () => {
    for (const [label, events] of validCases) {
      assert.doesNotThrow(() => foldSurface(events as never, [oracleImageOffloadProjection] as never), label)
      const fallback = value(await captureDiagnosticInput(boot({ events, noReadSurface: true, boundary: CLOSED }).ctx, SESSION))
      const viaSurface = value(await captureDiagnosticInput(boot({ events, boundary: CLOSED }).ctx, SESSION))
      assert.equal(fallback.coverage.complete, true, `${label}: fallback`)
      assert.equal(viaSurface.coverage.complete, true, `${label}: readSurface`)
      assert.deepEqual(viaSurface.entries, fallback.entries, label)
      assert.deepEqual(viaSurface.coverage, fallback.coverage, `${label}: full coverage`)
      assert.deepEqual(viaSurface.blockers, fallback.blockers, `${label}: full blockers`)
      assert.equal(viaSurface.surfaceFingerprint, fallback.surfaceFingerprint, label)
      const report = await runDiagnostic(boot({ events, noReadSurface: true, boundary: CLOSED }).ctx, SESSION)
      if (!report.ok) throw new Error(JSON.stringify(report))
      assert.equal(report.value.incomplete, false, label)
      assert.equal(report.value.readOnly, false, label)
    }
  })

  test('an order-illegal reverse replacement short-circuits: offending event is kept, later events are not folded', async () => {
    const events = [
      userMessage(0, 'A'),
      userMessage(1, 'B'),
      {
        type: 'user/message',
        seq: 2,
        surfaceOp: { op: 'replace', startSeq: 1, endSeq: 0 },
        sourceEventSeqs: [0, 1],
        data: { content: [{ type: 'text', text: '反向替换' }] },
      },
      userMessage(3, '之后的事件'),
    ]
    assert.throws(
      () => foldSurface(events as never, [oracleImageOffloadProjection] as never),
      Error,
      'DSH oracle must reject start after end',
    )
    const input = value(await captureDiagnosticInput(boot({ events, noReadSurface: true, boundary: CLOSED }).ctx, SESSION))
    assert.equal(input.coverage.complete, false)
    assert.ok(input.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.identityUnverified))
    assert.ok(input.blockers.some(blocker => blocker.code === 'invalid-identity'))
    assert.deepEqual(
      input.entries.map(entry => entry.sourceKey.kind === 'event' ? entry.sourceKey.seq : -1),
      [0, 1, 2],
      'keeps the folded prefix + the offending event; later events are not folded',
    )
    const report = await runDiagnostic(boot({ events, noReadSurface: true, boundary: CLOSED }).ctx, SESSION)
    if (!report.ok) throw new Error(JSON.stringify(report))
    assert.equal(report.value.incomplete, true)
    assert.equal(report.value.readOnly, true)
  })

  test('a long reverse-replacement sequence does not degrade quadratically', async () => {
    const BASE = 5000
    const REPLACEMENTS = 40000
    const events: unknown[] = []
    for (let index = 0; index < BASE; index += 1) events.push(userMessage(index, `历史 ${String(index)}`))
    for (let index = 0; index < REPLACEMENTS; index += 1) {
      events.push({
        type: 'user/message',
        seq: BASE + index,
        surfaceOp: { op: 'replace', startSeq: BASE - 1, endSeq: 0 },
        data: { content: [{ type: 'text', text: `反向 ${String(index)}` }] },
      })
    }
    const started = performance.now()
    const input = value(await captureDiagnosticInput(boot({ events, noReadSurface: true, boundary: CLOSED }).ctx, SESSION))
    const elapsed = performance.now() - started
    assert.equal(input.coverage.complete, false)
    assert.ok(input.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.identityUnverified))
    assert.ok(input.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.eventLimitExceeded))
    assert.equal(input.entries.length, DIAGNOSTIC_MAX_SURFACE_EVENTS)
    const first = input.entries[0]!
    assert.equal(first.sourceKey.kind === 'event' ? first.sourceKey.seq : -1, 0)
    const last = input.entries[DIAGNOSTIC_MAX_SURFACE_EVENTS - 1]!
    assert.equal(last.sourceKey.kind === 'event' ? last.sourceKey.seq : -1, DIAGNOSTIC_MAX_SURFACE_EVENTS - 1)
    assert.ok(elapsed < 1000, `reverse-replacement fold took ${elapsed.toFixed(1)}ms`)
  })
})

// ── fresh review fix3: cursor 缺失/非法不等价空日志；developer 边界与 DSH 对齐 ──
//
// 需求判定表（实现前定稿，期望值取自安装树 DSH 0.3.0-rc.3 源码/真实 foldSurface，不取自被测实现）：
//   C1 readSurface 可用、observation.cursor 缺失/null/负数/非整数且 capturedThroughSeq=null：
//      DSH 的 cursor 只有 -1（空日志）或非负 seq；非法 cursor 不是空日志 → diagnostic-changed。
//   C2 无 readSurface 的回退路径遇到同样的缺失/非法 cursor：同样返回 diagnostic-changed
//      （不是降级成 incomplete/readOnly）。
//   C3 对照：真实空日志 cursor=-1 与 capturedThroughSeq=null 归一化，两条路径 complete、
//      capturedThroughSeq=null、entries=[]。
//   D1 developer/message 带 headerSeq 且 message.content 为 null：DSH foldSurface 抛错
//      （读取不可迭代 content）→ 回退 fail-closed incomplete/readOnly；readSurface → unavailable。
//   D2 developer/message 带 headerSeq 且 content 含 null 块（同时有合法 tool-addition）：
//      DSH 读取 block.type 抛错 → 同上，旧实现曾跳过 null 块而放行。
//   D3 developer/message 的 data 是原始值 5（无 headerSeq）：DSH foldSurface 接受；
//      对齐后回退/readSurface 都 complete，不再比 DSH 更严。
describe('review fix3 — cursor validity and developer/message boundary alignment', () => {
  const CLOSED = [{ type: 'turn/start' }, { type: 'turn/end' }]

  test('missing or invalid lease cursor is diagnostic-changed, never normalized to the empty-log cut', async () => {
    for (const options of [
      { cursorAbsent: true, events: [], surfaceCursor: null },
      { cursor: null, events: [], surfaceCursor: null },
      { cursor: -2, events: [], surfaceCursor: null },
      { cursor: 1.5, events: [], surfaceCursor: null },
    ]) {
      const ops = boot({ ...options, boundary: CLOSED })
      const reply = await captureDiagnosticInput(ops.ctx, SESSION)
      assert.equal(code(reply), REDLINE_ERROR.diagnosticChanged, `readSurface ${JSON.stringify(options)}`)
      assert.equal(ops.disposals(), 1, `readSurface lease disposed ${JSON.stringify(options)}`)
    }
    for (const options of [
      { cursorAbsent: true, events: [] },
      { cursor: null, events: [] },
      { cursor: -2, events: [] },
      { cursor: 1.5, events: [] },
    ]) {
      const ops = boot({ ...options, noReadSurface: true, boundary: CLOSED })
      const reply = await captureDiagnosticInput(ops.ctx, SESSION)
      assert.equal(code(reply), REDLINE_ERROR.diagnosticChanged, `fallback ${JSON.stringify(options)}`)
      assert.equal(ops.disposals(), 1, `fallback lease disposed ${JSON.stringify(options)}`)
    }
    for (const noReadSurface of [false, true]) {
      const ops = boot({ events: [], cursor: -1, noReadSurface, boundary: CLOSED })
      const input = value(await captureDiagnosticInput(ops.ctx, SESSION))
      assert.equal(input.capturedThroughSeq, null)
      assert.equal(input.coverage.complete, true)
      assert.equal(input.entries.length, 0)
    }
  })

  test('malformed developer/message boundaries follow DSH foldSurface exactly', async () => {
    const header = {
      type: 'request/header',
      seq: 0,
      data: { header: { tools: [{ name: 'bash', description: 'run a command', parameters: { type: 'object' } }] } },
    }
    const nullContent = [
      header,
      {
        type: 'developer/message',
        seq: 1,
        surfaceOp: 'append',
        data: { headerSeq: 0, message: { role: 'developer', content: null } },
      },
    ]
    const nullBlock = [
      header,
      {
        type: 'developer/message',
        seq: 1,
        surfaceOp: 'append',
        data: {
          headerSeq: 0,
          message: { role: 'developer', content: [null, { type: 'tool-addition', toolName: 'bash' }] },
        },
      },
    ]
    for (const [label, events] of [
      ['null content with headerSeq', nullContent],
      ['null block with headerSeq', nullBlock],
    ] as const) {
      assert.throws(
        () => foldSurface(events as never, [oracleImageOffloadProjection] as never),
        Error,
        `${label}: DSH oracle must reject`,
      )
      const fallback = value(await captureDiagnosticInput(boot({ events, noReadSurface: true, boundary: CLOSED }).ctx, SESSION))
      assert.equal(fallback.coverage.complete, false, `${label}: fallback`)
      assert.ok(fallback.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.identityUnverified), `${label}: fallback`)
      assert.ok(fallback.blockers.some(blocker => blocker.code === 'invalid-identity'), `${label}: fallback`)
      const readReply = await captureDiagnosticInput(boot({ events, boundary: CLOSED }).ctx, SESSION)
      assert.equal(code(readReply), REDLINE_ERROR.diagnosticUnavailable, `${label}: readSurface`)
    }

    const primitiveData = [{ type: 'developer/message', seq: 0, surfaceOp: 'append', data: 5 }]
    assert.doesNotThrow(
      () => foldSurface(primitiveData as never, [oracleImageOffloadProjection] as never),
      'DSH oracle accepts primitive developer data without headerSeq',
    )
    const fallback = value(await captureDiagnosticInput(boot({ events: primitiveData, noReadSurface: true, boundary: CLOSED }).ctx, SESSION))
    assert.equal(fallback.coverage.complete, true, 'aligned: fallback no longer rejects what DSH accepts')
    const viaSurface = value(await captureDiagnosticInput(boot({ events: primitiveData, boundary: CLOSED }).ctx, SESSION))
    assert.equal(viaSurface.coverage.complete, true, 'aligned: readSurface path accepts too')
  })
})

describe('review fix3 — diagnostics contract document guard', () => {
  test('docs/19 documents distinct readSurface vs fallback failure semantics and projection validation', () => {
    const doc = readFileSync('docs/19-context-diagnostics-v1.md', 'utf8')
    // 真实 DSH readSurface 对非法日志抛 SESSION_QUERY_INVALID_SURFACE → diagnostic-unavailable；
    // 回退折叠失败是 incomplete/readOnly，两者不可再声称结论一致。
    assert.ok(doc.includes('SESSION_QUERY_INVALID_SURFACE'), 'documents the real readSurface failure code')
    assert.ok(doc.includes('diagnostic-unavailable'), 'documents diagnostic-unavailable mapping')
    assert.ok(!doc.includes('保证两条路径结论一致'), 'must not claim both paths reach the same conclusion')
    // 回退折叠必须记录与安装树一致的 image/offload message projection 校验。
    assert.ok(doc.includes('image/offload'), 'documents image/offload projection validation')
    assert.ok(doc.includes('MESSAGE_PROJECTION_EVENT_TYPES'), 'documents message projection event family')
    // review fix5（P3）：foldSurface 之后的 snapshotSessionEvent 校验层直接抛错、不被
    // analyzeEventLog 包装；resolveCurrentSurface 的 catch-all 把两层错误都映射为
    // diagnostic-unavailable；回退折叠只复现 foldSurface + projection 层，不复现快照校验。
    assert.ok(doc.includes('snapshotSessionEvent(event)'), 'documents the post-fold snapshot validation layer')
    assert.ok(doc.includes('assertMessageEventShape'), 'documents the message-shape validation that rejects minimal events')
    assert.ok(doc.includes('直接抛出，不会被包装成 `SESSION_QUERY_INVALID_SURFACE`'), 'documents snapshot errors are thrown directly, not wrapped')
    assert.ok(
      !doc.includes('遇到任一非法事件会抛错并包装成 `SESSION_QUERY_INVALID_SURFACE`'),
      'must not claim every invalid event is wrapped as SESSION_QUERY_INVALID_SURFACE',
    )
    assert.ok(
      doc.includes('catch-all') && doc.includes('把两种错误都映射为 `diagnostic-unavailable`'),
      'documents that both error layers map to diagnostic-unavailable',
    )
    assert.ok(doc.includes('不复现 `snapshotSessionEvent` 的消息形状校验'), 'documents fallback fold scope limitation')
    // review fix6（P3-1）：回退失败语义只涵盖 foldSurface/message projection 层非法日志；
    // 仅在快照形状层非法的日志回退折叠不复现该层，会按完整报告处理（有 readSurface 时 diagnostic-unavailable）。
    assert.ok(
      !doc.includes('把该日志判为 `identityOk=false`'),
      'must not claim every invalid log falls to incomplete/readOnly on the fallback path',
    )
    assert.ok(
      doc.includes('把 foldSurface/message projection 层非法的日志判为 `identityOk=false` → `incomplete/readOnly`'),
      'limits fallback identityOk=false to foldSurface/message projection invalid logs',
    )
    assert.ok(
      doc.includes('仅在快照形状层非法的日志')
        && doc.includes('回退折叠不复现该层、会按完整报告处理')
        && doc.includes('有 `readSurface` 时 `diagnostic-unavailable`'),
      'documents snapshot-shape-only invalid logs falling back to a complete report and readSurface to diagnostic-unavailable',
    )
    // review fix6（P3-2）：cursor=-1 只有真实空日志才归一化为空切面；非空原始日志是自相矛盾租约。
    assert.ok(
      doc.includes('`cursor=-1` 但原始日志非空是自相矛盾租约，两条路径都返回 `diagnostic-changed`'),
      'documents contradictory lease cursor=-1 with non-empty raw log',
    )
  })
})

// ── fresh review fix4: readSurface 快照须与同一租约折叠结果一致；tool/result 替换与 DSH 对齐 ──
//
// 需求判定表（实现前定稿，期望值取自安装树 DSH 0.3.0-rc.3 / devDependency foldSurface 源码与规范语义，
// 不取自被测实现）：
//   S1 readSurface 返回同一 id/cursor 下自洽但影子化的旧事件（旧节点已被替换）：
//      与租约日志折叠出的当前 surface 不一致 → diagnostic-changed，lease 释放，报告同样拒绝。
//   S2 readSurface 漏掉当前 surface 节点 → diagnostic-changed。
//   S3 readSurface 返回错序的当前 surface 节点 → diagnostic-changed。
//   S4 readSurface 返回同 seq/type 但内容不同的节点（即便 id/capturedThroughSeq 自洽）→ diagnostic-changed。
//   S5 结构相同（structuredClone 后）的合法快照仍 complete，与回退路径条目/coverage/blockers/指纹一致。
//   T1 DSH foldSurface 接受 tool/result 替换 data=5→6（原始值按对象展开为 {}）→ 插件两条路径均 complete；
//      DSH 接受 data:{message:null} → replacement data 任意含 message 的对象（展开后 message={content:null}）→ 同上。
//   T2 原非法替换（改 callId、跨多节点、错目标、少 sourceEventSeqs）仍被 DSH 与插件拒绝（既有 invalidCases）。
//   C1 并发无 signal 调用：同一 host context 且首个捕获尚未完成草稿快照（readDrafts）时才合并；
//      首个捕获已读到草稿并进入 observe 后到达的迟到调用必须重新捕获，看到更新后的草稿。
//   C2 不同 host context 即使 sessionId 相同也不共享捕获，各自拥有并释放自己的 lease。
describe('review fix4 — readSurface snapshot matches the lease-folded current surface', () => {
  const CLOSED = [{ type: 'turn/start' }, { type: 'turn/end' }]

  async function waitUntil(predicate: () => boolean, timeoutMs = scaledTimeout(1000)): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (predicate()) return true
      await new Promise(resolve => setTimeout(resolve, 1))
    }
    return predicate()
  }

  test('shadowed, missing, reordered or content-tampered snapshots are diagnostic-changed', async () => {
    const shadowed = [
      userMessage(0, '旧正文（已被替换）'),
      {
        type: 'user/message',
        seq: 1,
        surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 },
        sourceEventSeqs: [0],
        data: { content: [{ type: 'text', text: '当前正文' }] },
      },
    ]
    const two = [userMessage(0, '第一条'), userMessage(1, '第二条')]
    const cases: readonly [string, readonly unknown[], readonly unknown[]][] = [
      ['shadowed old event', shadowed, [shadowed[0]]],
      ['missing current event', two, [two[0]]],
      ['reordered surface events', two, [two[1], two[0]]],
      ['same seq/type different content', [userMessage(0, '原始正文')], [userMessage(0, '被篡改的正文')]],
    ]
    for (const [label, events, surfaceEvents] of cases) {
      // 夹具返回的快照 id 与 capturedThroughSeq 都与租约自洽（id 相同、cursor 等于日志最后 seq），
      // 唯一的问题是事件内容不再与同一租约折叠出的 surface 一致。
      const ops = boot({ events, surfaceEvents, boundary: CLOSED })
      const reply = await captureDiagnosticInput(ops.ctx, ops.sessionId)
      assert.equal(code(reply), REDLINE_ERROR.diagnosticChanged, label)
      assert.equal(ops.disposals(), 1, `${label}: lease released`)
      const report = await runDiagnostic(boot({ events, surfaceEvents, boundary: CLOSED }).ctx, SESSION)
      assert.equal(code(report), REDLINE_ERROR.diagnosticChanged, `${label}: report`)
    }
  })

  test('a structurally identical cloned snapshot still completes', async () => {
    const events = [
      userMessage(0, '第一条'),
      assistantMessage(1, '助手回答', '思考'),
      userMessage(2, '旧正文'),
      {
        type: 'user/message',
        seq: 3,
        surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
        sourceEventSeqs: [2],
        data: { content: [{ type: 'text', text: '替换后的正文' }] },
      },
    ]
    const cloned = structuredClone(currentSurfaceOf(events))
    const fallback = value(await captureDiagnosticInput(boot({ events, noReadSurface: true, boundary: CLOSED }).ctx, SESSION))
    const viaSurface = value(await captureDiagnosticInput(boot({ events, surfaceEvents: cloned, boundary: CLOSED }).ctx, SESSION))
    assert.equal(fallback.coverage.complete, true)
    assert.equal(viaSurface.coverage.complete, true)
    assert.deepEqual(viaSurface.entries, fallback.entries)
    assert.deepEqual(viaSurface.coverage, fallback.coverage)
    assert.deepEqual(viaSurface.blockers, fallback.blockers)
    assert.equal(viaSurface.surfaceFingerprint, fallback.surfaceFingerprint)
  })

  test('DSH foldSurface primitives: primitive data and null message replacements stay complete on both paths', async () => {
    const primitiveData = [
      userMessage(0, 'A'),
      toolCall(1, 'call-1', 'bash'),
      { type: 'tool/result', seq: 2, surfaceOp: 'append', data: 5 },
      {
        type: 'tool/result',
        seq: 3,
        surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
        sourceEventSeqs: [2],
        data: 6,
      },
    ]
    const nullMessage = [
      userMessage(0, 'A'),
      toolCall(1, 'call-1', 'bash'),
      { type: 'tool/result', seq: 2, surfaceOp: 'append', data: { message: null } },
      {
        type: 'tool/result',
        seq: 3,
        surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
        sourceEventSeqs: [2],
        data: { message: { content: [{ type: 'text', text: '改写后的结果' }] } },
      },
    ]
    const cases: readonly [string, readonly unknown[]][] = [
      ['primitive data 5 -> 6', primitiveData],
      ['null message -> content replacement', nullMessage],
    ]
    for (const [label, events] of cases) {
      assert.doesNotThrow(
        () => foldSurface(events as never, [oracleImageOffloadProjection] as never),
        `${label}: DSH oracle accepts`,
      )
      const fallback = value(await captureDiagnosticInput(boot({ events, noReadSurface: true, boundary: CLOSED }).ctx, SESSION))
      const viaSurface = value(await captureDiagnosticInput(boot({ events, boundary: CLOSED }).ctx, SESSION))
      assert.equal(fallback.coverage.complete, true, `${label}: fallback` )
      assert.equal(viaSurface.coverage.complete, true, `${label}: readSurface`)
      assert.deepEqual(viaSurface.entries, fallback.entries, label)
      assert.deepEqual(viaSurface.coverage, fallback.coverage, label)
      assert.deepEqual(viaSurface.blockers, fallback.blockers, label)
      const report = await runDiagnostic(boot({ events, noReadSurface: true, boundary: CLOSED }).ctx, SESSION)
      if (!report.ok) throw new Error(JSON.stringify(report))
      assert.equal(report.value.incomplete, false, label)
      assert.equal(report.value.readOnly, false, label)
    }
  })

  test('a late signal-free caller gets a fresh capture instead of an earlier snapshot', async () => {
    let releaseFirst: (() => void) | undefined
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
    const initial: DraftTable = putEdit({}, {
      seq: 0, text: '旧改稿', reasoning: '', isError: false, updatedAt: '2026-10-17T00:00:00.000Z',
    })
    const ops = boot({
      drafts: initial,
      boundary: CLOSED,
      observeWait: async (call) => { if (call === 1) await firstGate },
    })
    const first = captureDiagnosticInput(ops.ctx, ops.sessionId)
    assert.equal(await waitUntil(() => ops.observeCalls() === 1), true, 'first capture reached observe')
    // 第一次捕获已读到旧草稿并进入 observe；此刻草稿更新，随后到达的调用必须重新捕获。
    const updated: DraftTable = putEdit({}, {
      seq: 0, text: '新改稿', reasoning: '', isError: false, updatedAt: '2026-10-17T00:00:01.000Z',
    })
    writeFileSync(ops.draftFile, serializeDrafts(SESSION, updated), 'utf8')
    const second = captureDiagnosticInput(ops.ctx, ops.sessionId)
    const startedFresh = await waitUntil(() => ops.observeCalls() === 2)
    releaseFirst?.()
    const [firstReply, secondReply] = await Promise.all([first, second])
    assert.equal(startedFresh, true, 'late caller does not inherit the earlier committed capture')
    assert.equal(ops.disposals(), 2, 'each capture owns and releases its own lease')
    const firstInput = value(firstReply)
    const secondInput = value(secondReply)
    assert.equal(firstInput.draftRevision, draftRevisionOf(SESSION, initial))
    assert.equal(secondInput.draftRevision, draftRevisionOf(SESSION, updated))
  })

  test('overlapping signal-free reads in different host contexts never share a capture', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const observeWait = async (): Promise<void> => { await gate }
    const a = boot({ observeWait, boundary: CLOSED })
    const b = boot({ observeWait, boundary: CLOSED })
    const first = captureDiagnosticInput(a.ctx, a.sessionId)
    const second = captureDiagnosticInput(b.ctx, b.sessionId)
    const bothStarted = await waitUntil(() => a.observeCalls() === 1 && b.observeCalls() === 1)
    release?.()
    const [replyA, replyB] = await Promise.all([first, second])
    assert.equal(bothStarted, true, 'a different host context owns its own capture')
    value(replyA)
    value(replyB)
    assert.equal(a.observeCalls(), 1)
    assert.equal(b.observeCalls(), 1)
    assert.equal(a.disposals(), 1)
    assert.equal(b.disposals(), 1)
  })
})

// ── fresh review fix5: 真实 snapshotSessionEvent 校验层（桩不模拟）与错误映射 ──
//
// 需求判定表（期望值取自安装树 DSH 0.3.0-rc.3 源码与真实 snapshotSessionEvent，不取自被测实现）：
//   V1 真实 DSH foldSurface 接受极简夹具 user/message（无 id/role/source），
//      真实 snapshotSessionEvent 随后以 "lacks an identified message" 拒绝它。
//   V2 snapshotSessionEvent 校验消息 id/role/source/content 及 assistant 的 model source；
//      补齐字段的合法消息通过。
//   V3 插件 resolveCurrentSurface 对 readSurface 的 catch-all 把 snapshotSessionEvent 层
//      直接抛出的错误（无 SESSION_QUERY_INVALID_SURFACE code）也映射为 diagnostic-unavailable，
//      保留底层错误细节，释放租约；用户层 fail-closed 不变。
describe('review fix5 — snapshotSessionEvent validation layer (not simulated by the stub)', () => {
  test('real foldSurface accepts the minimal fixture event; real snapshotSessionEvent rejects it', () => {
    const minimal = userMessage(0, '正文') as Record<string, unknown>
    assert.doesNotThrow(
      () => foldSurface([minimal] as never, [oracleImageOffloadProjection] as never),
      'foldSurface + projection layer accepts the minimal fixture event',
    )
    assert.throws(
      () => snapshotSessionEvent(minimal as never),
      /lacks an identified message/,
      'real snapshotSessionEvent rejects the fixture event after the fold',
    )
  })

  test('snapshotSessionEvent enforces message id/role/source/content and assistant model source', () => {
    const user = (data: unknown) => ({ type: 'user/message', seq: 0, surfaceOp: 'append', data })
    const validUser = { id: 'msg-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '正文' }] }
    assert.doesNotThrow(() => snapshotSessionEvent(user(validUser) as never), 'a complete user message passes')
    assert.throws(() => snapshotSessionEvent(user({ ...validUser, id: '' }) as never), /lacks an identified message/)
    assert.throws(() => snapshotSessionEvent(user({ ...validUser, role: 'assistant' }) as never), /message must have role "user"/)
    assert.throws(() => snapshotSessionEvent(user({ ...validUser, source: { kind: '' } }) as never), /has invalid source/)
    assert.throws(() => snapshotSessionEvent(user({ ...validUser, content: null }) as never), /has invalid content/)

    const validAssistant = {
      type: 'assistant/message',
      seq: 0,
      surfaceOp: 'append',
      data: {
        message: {
          id: 'msg-2',
          role: 'assistant',
          source: { kind: 'model', provider: 'p', model: 'm' },
          content: [{ type: 'text', text: '回答' }],
        },
      },
    }
    assert.doesNotThrow(() => snapshotSessionEvent(validAssistant as never), 'a complete assistant message passes')
    assert.throws(
      () => snapshotSessionEvent({
        ...validAssistant,
        data: { message: { ...validAssistant.data.message, source: { kind: 'user' } } },
      } as never),
      /message must have model source/,
    )
  })

  test('a direct snapshotSessionEvent rejection on readSurface still maps to diagnostic-unavailable and releases the lease', async () => {
    let snapshotError: unknown
    try {
      snapshotSessionEvent(userMessage(0, '正文') as never)
    } catch (error) {
      snapshotError = error
    }
    assert.ok(snapshotError instanceof Error, 'real snapshot validation must throw')
    assert.match(snapshotError.message, /lacks an identified message/)
    assert.equal(
      (snapshotError as { code?: unknown }).code,
      undefined,
      'snapshot errors are thrown directly without a session-query error code',
    )
    const ops = boot({ readSurfaceThrows: snapshotError })
    const reply = await captureDiagnosticInput(ops.ctx, SESSION)
    assert.equal(code(reply), REDLINE_ERROR.diagnosticUnavailable)
    assert.match((reply as { error: { message: string } }).error.message, /lacks an identified message/)
    assert.equal(ops.disposals(), 1, 'lease released on snapshot-layer rejection')
  })
})

// ── fresh review fix6: 自相矛盾租约 cursor=-1 + 非空原始日志；回退折叠范围精确文档 ──
//
// 需求判定表（期望值取自 DSH 0.3.0-rc.3 语义与 docs/19 §4.3，不取自被测实现）：
//   Q1 租约 cursor=-1 但 observation.events 非空、readSurface capturedThroughSeq=null：
//      自相矛盾租约（-1 只表示真实空日志），两条路径都返回 diagnostic-changed，lease 释放，
//      不得归一化成空切面，也不得降级成 incomplete/readOnly。
//   Q2 同一非空日志 + cursor=-1 但 readSurface capturedThroughSeq 非 null（如 0）：
//      两条路径同样返回 diagnostic-changed，lease 释放。
//   Q3 对照：真实空日志 cursor=-1 + capturedThroughSeq=null 仍两条路径 complete、空切面。
//   Q4 对照：cursor 缺失/null/负非-1/非整数仍两条路径 diagnostic-changed（已有 fix3 用例）。
//   D1 docs/19 必须把回退折叠失败语义限定在 foldSurface/message projection 层非法的日志；
//      旧过宽句被移除，新精确句存在：仅在快照形状层非法的日志回退按完整报告处理，有 readSurface
//      时 diagnostic-unavailable。
//   D2 docs/19 写明 cursor=-1 但原始日志非空是自相矛盾租约，两条路径 diagnostic-changed。
describe('review fix6 — contradictory lease cursor=-1 with a non-empty raw log', () => {
  const CLOSED = [{ type: 'turn/start' }, { type: 'turn/end' }]

  test('cursor -1 with a non-empty raw log is diagnostic-changed on both paths (surface through null)', async () => {
    const events = [userMessage(0, '正文')]
    for (const noReadSurface of [false, true]) {
      const ops = boot({ events, cursor: -1, surfaceCursor: null, noReadSurface, boundary: CLOSED })
      const reply = await captureDiagnosticInput(ops.ctx, ops.sessionId)
      assert.equal(code(reply), REDLINE_ERROR.diagnosticChanged, `noReadSurface=${String(noReadSurface)}`)
      assert.equal(ops.disposals(), 1, `lease disposed noReadSurface=${String(noReadSurface)}`)
    }
  })

  test('cursor -1 with a non-empty raw log is diagnostic-changed on both paths (surface through non-null)', async () => {
    const events = [userMessage(0, '正文')]
    for (const noReadSurface of [false, true]) {
      const ops = boot({ events, cursor: -1, surfaceCursor: 0, noReadSurface, boundary: CLOSED })
      const reply = await captureDiagnosticInput(ops.ctx, ops.sessionId)
      assert.equal(code(reply), REDLINE_ERROR.diagnosticChanged, `noReadSurface=${String(noReadSurface)}`)
      assert.equal(ops.disposals(), 1, `lease disposed noReadSurface=${String(noReadSurface)}`)
    }
  })

  test('control: a genuinely empty log with cursor -1 still normalizes to a complete empty cut on both paths', async () => {
    for (const noReadSurface of [false, true]) {
      const ops = boot({ events: [], cursor: -1, noReadSurface, boundary: CLOSED })
      const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
      assert.equal(input.capturedThroughSeq, null, `noReadSurface=${String(noReadSurface)}`)
      assert.equal(input.coverage.complete, true, `noReadSurface=${String(noReadSurface)}`)
      assert.equal(input.entries.length, 0, `noReadSurface=${String(noReadSurface)}`)
      assert.equal(ops.disposals(), 1, `lease disposed noReadSurface=${String(noReadSurface)}`)
    }
  })
})
