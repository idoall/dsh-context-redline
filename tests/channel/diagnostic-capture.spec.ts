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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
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
import { captureDiagnosticInput } from '../../src/host/redline-diagnostics'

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

function userMessage(seq: number, text: string, extra: Record<string, unknown> = {}): unknown {
  return { type: 'user/message', seq, data: { content: [{ type: 'text', text }], ...extra } }
}

function assistantMessage(seq: number, text: string, reasoning?: string): unknown {
  const content: unknown[] = []
  if (reasoning !== undefined) content.push({ type: 'reasoning', text: reasoning })
  content.push({ type: 'text', text })
  return { type: 'assistant/message', seq, data: { message: { content } } }
}

function toolCall(seq: number, callId: string, name: string): unknown {
  return { type: 'tool/call', seq, data: { callId, name, arguments: { cmd: 'ls' } } }
}

function toolResult(seq: number, text: string, callId: string | null): unknown {
  return {
    type: 'tool/result',
    seq,
    data: {
      ...(callId === null ? {} : { callId }),
      message: { content: [{ type: 'tool-result', content: [{ type: 'text', text }] }] },
    },
  }
}

const DEFAULT_EVENTS: readonly unknown[] = [
  userMessage(1, LONG),
  userMessage(2, SECOND),
  toolCall(3, 'call-1', 'bash'),
  toolResult(4, TOOL_TEXT, 'call-1'),
  assistantMessage(5, '助手回答', '助手的思考'),
]

interface Ops {
  readonly ctx: Context
  readonly sessionId: string
  readonly disposals: () => number
  readonly observeCalls: () => number
}

interface BootOptions {
  readonly events?: readonly unknown[]
  /** The observation cursor; defaults to the last event seq. */
  readonly cursor?: number | null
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
  const headerId = options.headerId === undefined ? SESSION : options.headerId
  const live = options.live ?? true
  let disposals = 0
  let observeCalls = 0

  const ctx = new Context()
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
        if (options.observeThrows === true) throw new Error('persistence down')
        const observation: Record<string | symbol, unknown> = {
          source: 'prepared',
          header: headerId === null ? {} : { id: headerId },
          inheritedEventCount: 0,
          cursor,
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
      ...(options.boundary === undefined ? {} : { async listEvents() { return options.boundary } }),
    })
  }
  if (options.tokenMeter !== undefined) ctx.provide('tokenMeter', options.tokenMeter)
  return { ctx, sessionId: SESSION, disposals: () => disposals, observeCalls: () => observeCalls }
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
      assert.equal(input.capturedThroughSeq, 5)
      assert.deepEqual(
        input.entries.map(e => e.sourceKey),
        [
          { kind: 'event', sourceSessionId: SESSION, seq: 1, type: 'user/message' },
          { kind: 'event', sourceSessionId: SESSION, seq: 2, type: 'user/message' },
          { kind: 'event', sourceSessionId: SESSION, seq: 4, type: 'tool/result' },
          { kind: 'event', sourceSessionId: SESSION, seq: 5, type: 'assistant/message' },
        ],
        'tool/call is pairing metadata, not a migration entry',
      )
      // Surface positions keep their gaps: the tool/call at index 2 is not an entry.
      assert.deepEqual(input.entries.map(e => e.order), [0, 1, 3, 4])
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
    const events = [...DEFAULT_EVENTS, { type: 'turn/start', seq: 6 }]
    const ops = boot({ events, cursor: 6, boundary: [{ type: 'turn/start' }] })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    assert.equal(input.live, true)
    assert.equal(input.turnOpen, true)
  })
})

describe('C03 — identity verification is explicit, never silent', () => {
  test('a non-monotonic seq list is incomplete with identity-unverified', async () => {
    const ops = boot({ events: [userMessage(5, 'later'), userMessage(3, 'earlier')], cursor: 5 })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    assert.equal(input.coverage.complete, false)
    assert.ok(input.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.identityUnverified))
  })

  test('a cursor that disagrees with the observed events is identity-unverified', async () => {
    const ops = boot({ cursor: 999 })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    assert.equal(input.coverage.complete, false)
    assert.ok(input.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.identityUnverified))
  })

  test('an event without a usable seq/type is identity-unverified, not skipped', async () => {
    const ops = boot({
      events: [userMessage(1, 'ok'), { type: 'user/message', seq: 'nope', data: { content: [{ type: 'text', text: 'x' }] } }],
      cursor: 2,
    })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    assert.equal(input.coverage.complete, false)
    assert.ok(input.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.identityUnverified))
  })
})

describe('C04 — the non-throwing scan and the still-strict carrier', () => {
  test('unsupported media becomes a blocker + entry flag instead of a thrown capture', async () => {
    const events = [
      userMessage(1, '有帮助的正文', { source: { kind: 'user' } }),
      {
        type: 'user/message',
        seq: 2,
        data: { content: [{ type: 'file', name: 'a.pdf' }, { type: 'text', text: '附带文件的一段' }] },
      },
    ]
    const ops = boot({ events, cursor: 2 })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    const entry = input.entries.find(candidate => candidate.sourceKey.kind === 'event' && candidate.sourceKey.seq === 2)
    assert.ok(entry !== undefined)
    assert.equal(entry.hasRejectedMedia, true)
    const blocker = input.blockers.find(item => item.code === 'unsupported-media')
    assert.ok(blocker !== undefined, JSON.stringify(input.blockers))
    assert.ok(blocker.sourceKeys.length >= 1)

    // The carrier's strict capture must NOT be loosened by this: same input throws.
    assert.throws(() => captureEventSourceSnapshot(SESSION, {
      sessionId: SESSION,
      capturedThroughSeq: 2,
      events: events as never,
    }), /unsupported text-only-v1 block/)
  })

  test('an unpaired tool result is flagged and blocked, not thrown', async () => {
    const events = [userMessage(1, '正文'), toolResult(2, '孤儿结果', 'call-missing')]
    const ops = boot({ events, cursor: 2 })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    const entry = input.entries.find(candidate => candidate.type === 'tool/result')
    assert.ok(entry !== undefined)
    assert.equal(entry.unpairedTool, true)
    assert.ok(input.blockers.some(item => item.code === 'unpaired-tool-result'))
    assert.throws(() => captureEventSourceSnapshot(SESSION, {
      sessionId: SESSION,
      capturedThroughSeq: 2,
      events: events as never,
    }), /no matching tool\/call identity/)
  })

  test('images are counted, not treated as rejected media', async () => {
    const events = [{
      type: 'user/message',
      seq: 1,
      data: { content: [{ type: 'text', text: '带图的正文' }, { type: 'image', source: 'data:image/png;base64,AAAA' }] },
    }, {
      type: 'user/message',
      seq: 2,
      data: { content: [{ type: 'image', source: 'data:image/png;base64,BBBB' }] },
    }]
    const ops = boot({ events, cursor: 2 })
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
      seq: 1,
      data: { content: [{ type: 'text', text: '文字部分' }, { type: 'image', source: 'data:image/png;base64,AAAA' }] },
    }]
    const ops = boot({ events, cursor: 1 })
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

describe('C03/C04 — measurements: unknown is null, never 0', () => {
  test('without tokenMeter the token measurements are null with an explicit reason', async () => {
    const ops = boot({ events: [userMessage(1, '正文')], cursor: 1 })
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
      userMessage(1, '正文'),
      toolCall(2, 'call-1', 'bash'),
      toolResult(3, TOOL_TEXT, 'call-1'),
    ]
    const meter = {
      measure: () => ({
        logRevision: 4,
        baseline: { kind: 'usage', tokens: 100, usage: { uncachedInputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } },
        surfaceDeltaTokens: 0,
        totalTokens: 120,
        surfaceTokens: 120,
        nodes: [
          { seq: 1, tokens: 40, heuristicTokens: 40 },
          { seq: 3, tokens: 80, heuristicTokens: 80 },
        ],
      }),
    }
    const ops = boot({ events, cursor: 3, tokenMeter: meter })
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
    const ops = boot({ events: [userMessage(1, '正文')], cursor: 1, tokenMeter: meter })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    assert.equal(measurementOf(input, 'surface-total-tokens').value, null)
    assert.equal(measurementOf(input, 'tool-result-tokens').value, null)
  })

  test('contextPressure supplies occupancy and window from one source', async () => {
    const ops = boot({
      events: [userMessage(1, '正文')],
      cursor: 1,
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
      events: [userMessage(1, '正文')],
      cursor: 1,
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
    const edit: LocalEdit = { seq: 1, text: '本地改过的正文', reasoning: '本地思考', isError: false, updatedAt: '2026-10-17T00:00:00.000Z' }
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
    const table = putDeleted({}, 1, '2026-10-17T00:00:00.000Z')
    const ops = boot({ drafts: table, events: [userMessage(1, LONG)], cursor: 1 })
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
      userMessage(1, '普通用户正文'),
      { type: 'user/message', seq: 2, data: { content: [{ type: 'text', text: '注入正文' }], source: { kind: 'inject', name: 'instructions' } } },
      { type: 'user/message', seq: 3, data: { content: [{ type: 'text', text: '技能正文' }], source: { kind: 'skill-invocation', name: 'review' } } },
    ]
    const ops = boot({ events, cursor: 3 })
    const input = value(await captureDiagnosticInput(ops.ctx, ops.sessionId))
    const bySeq = new Map(input.entries.map(entry => [entry.sourceKey.kind === 'event' ? entry.sourceKey.seq : -1, entry]))
    assert.equal(bySeq.get(1)!.sourceRole, 'user')
    assert.equal(bySeq.get(1)!.producer, null)
    assert.equal(bySeq.get(2)!.sourceRole, 'inject')
    assert.match(bySeq.get(2)!.producer ?? '', /inject/)
    assert.equal(bySeq.get(3)!.sourceRole, 'skill')
    assert.match(bySeq.get(3)!.producer ?? '', /review/)
    assert.notEqual(bySeq.get(2)!.producer, bySeq.get(3)!.producer)
  })

  test('two injections of the same producer share the producer string', async () => {
    const inject = (seq: number, text: string) => ({
      type: 'user/message', seq,
      data: { content: [{ type: 'text', text }], source: { kind: 'inject', name: 'instructions' } },
    })
    const ops = boot({ events: [inject(1, '同一段注入'), inject(2, '同一段注入')], cursor: 2 })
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
