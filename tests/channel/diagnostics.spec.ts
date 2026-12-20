// C07/C10 — the three diagnostic ops (`docs/20` C07/C10, `docs/19` §6.3).
//
// What this file must prove, in the order the risk matters:
//
//   · `diagnostic.read` is STRICTLY side-effect free — no file appears, no
//     directory is created, no session/agent/llm/compaction call is made;
//   · every target is re-validated server-side: forged finding ids, forged or
//     foreign sourceKeys, an echoed reportRevision that no longer describes the
//     present surface/drafts, and a CAS revision that is not current;
//   · an INCOMPLETE report refuses a new `trim` (and writes nothing) while still
//     allowing `keep` / `dismiss` / `clear` — incomplete capture is not "nothing
//     was checked";
//   · all three mutations require a live, turn-closed session;
//   · the only file written is the plugin's own decision file: the draft v1 file
//     is byte-identical and the session log never grows.

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import {
  DIAGNOSTIC_MAX_SURFACE_EVENTS,
  DIAGNOSTIC_MAX_TEXT_BYTES,
  REDLINE_DIAGNOSTIC_RULES_VERSION,
  DIAGNOSTIC_UNKNOWN,
  diagnosticFileName,
  diagnosticSourceKeyOf,
  emptyDiagnosticDecisions,
  parseDiagnosticReadValue,
  serializeDiagnosticDecisions,
  type DiagnosticDecisionFile,
  type DiagnosticEntry,
  type DiagnosticInput,
  type DiagnosticReadValue,
  type DiagnosticMutationValue,
  type DiagnosticSourceRole,
  type DiagnosticSourceKey,
} from '../../src/shared/redline-diagnostics'
import { REDLINE_ERROR } from '../../src/shared/redline-errors'
import { REDLINE_DATA_DIR_NAME } from '../../src/shared/redline-paths'
import { draftFileName, draftRevisionOf } from '../../src/shared/redline-drafts'
import type { RedlineCall, RedlineEnvelope } from '../../src/shared/redline-route'
import { diagnosticClear, diagnosticDecide, diagnosticRead } from '../../src/host/redline-diagnostic-ops'
import { diagnosticCaptureResultOf } from '../../src/host/redline-diagnostics'

const SESSION = 'session-under-test'
const BIG = 'x'.repeat(8193)
const DECIDED_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

const homes: string[] = []
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function userMessage(seq: number, text: string): unknown {
  return { type: 'user/message', seq, surfaceOp: 'append', data: { content: [{ type: 'text', text }] } }
}

interface BootOptions {
  readonly events?: readonly unknown[]
  readonly cursor?: number | null
  readonly live?: boolean
  readonly boundary?: readonly unknown[]
  /** Omit `listEvents` entirely: a hosted session whose turn boundary cannot be read. */
  readonly noBoundary?: boolean
  readonly drafts?: readonly { seq: number, text: string, reasoning: string, isError: boolean, deleted?: boolean, excluded?: boolean }[]
  /** Provide a readSurface that always rejects (surface read failure path). */
  readonly readSurfaceThrows?: boolean
}

interface Ops {
  readonly ctx: Context
  readonly home: string
  readonly dataDir: string
  readonly decisionFile: string
  readonly draftFile: string
  readonly tree: () => string[]
  readonly audit: () => { sessionWrites: number, agentCalls: number, llmCalls: number, compactionCalls: number }
  readonly seeded: (file: DiagnosticDecisionFile | string) => void
}

function treeOf(root: string): string[] {
  if (!existsSync(root)) return []
  return readdirSync(root, { recursive: true }).map(String).sort()
}

function boot(options: BootOptions = {}): Ops {
  const home = mkdtempSync(join(tmpdir(), 'redline-diagnostic-ops-'))
  homes.push(home)
  const events = options.events ?? [userMessage(0, '普通正文'), userMessage(1, BIG)]
  const cursor = options.cursor === undefined ? 1 : options.cursor
  const live = options.live ?? true
  const state = { sessionWrites: 0, agentCalls: 0, llmCalls: 0, compactionCalls: 0 }

  const ctx = new Context()
  ctx.provide('dshHomePath', (...segments: string[]) => join(home, ...segments))
  ctx.provide('sessions', {
    get: (id: string) => (id === SESSION && live ? { id: SESSION, append: () => { state.sessionWrites += 1 } } : undefined),
  })
  const record = (key: keyof typeof state) => (...args: unknown[]) => { void args; state[key] += 1; return Promise.resolve(undefined) }
  // The forbidden faces are present but must stay untouched by every op.
  ctx.provide('agents', { create: record('agentCalls'), followup: record('agentCalls') })
  ctx.provide('llm', { stream: record('llmCalls'), complete: record('llmCalls') })
  ctx.provide('compaction', { compactNow: record('compactionCalls'), pruneSession: record('compactionCalls') })
  ctx.provide('sessionQuery', {
    async observeSession(id: string) {
      if (id !== SESSION) throw new Error(`session "${id}" is not readable here`)
      return {
        source: 'prepared',
        header: { id },
        inheritedEventCount: 0,
        cursor,
        events,
        [Symbol.dispose]() {},
      }
    },
    ...(options.readSurfaceThrows === true ? {
      async readSurface() { throw new Error('the current surface is unavailable') },
    } : {}),
    ...(options.noBoundary === true ? {} : {
      async listEvents() { return options.boundary ?? [{ type: 'turn/start' }, { type: 'turn/end' }] },
    }),
  })

  const dataDir = join(home, REDLINE_DATA_DIR_NAME)
  const draftFile = join(dataDir, draftFileName(SESSION))
  if (options.drafts !== undefined) {
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(draftFile, JSON.stringify({
      schemaVersion: 1,
      sessionId: SESSION,
      edits: options.drafts.map(edit => ({
        seq: edit.seq,
        text: edit.text,
        reasoning: edit.reasoning,
        isError: edit.isError,
        updatedAt: '2026-10-17T00:00:00.000Z',
        ...(edit.deleted === true ? { deleted: true } : {}),
        ...(edit.excluded === true ? { excluded: true } : {}),
      })),
    }, null, 2) + '\n', 'utf8')
  }

  return {
    ctx,
    home,
    dataDir,
    decisionFile: join(dataDir, diagnosticFileName(SESSION)),
    draftFile,
    tree: () => treeOf(home),
    audit: () => ({ ...state }),
    seeded: (file) => {
      mkdirSync(dataDir, { recursive: true })
      writeFileSync(join(dataDir, diagnosticFileName(SESSION)),
        typeof file === 'string' ? file : serializeDiagnosticDecisions(file), 'utf8')
    },
  }
}

async function callRead(ops: Ops, call: Partial<RedlineCall> = {}): Promise<RedlineEnvelope<unknown>> {
  return await diagnosticRead({ ctx: ops.ctx, call: { op: 'diagnostic.read', sessionId: SESSION, ...call } })
}

async function callDecide(ops: Ops, call: Partial<RedlineCall>): Promise<RedlineEnvelope<unknown>> {
  return await diagnosticDecide({ ctx: ops.ctx, call: { op: 'diagnostic.decide', sessionId: SESSION, ...call } })
}

async function callClear(ops: Ops, call: Partial<RedlineCall> = {}): Promise<RedlineEnvelope<unknown>> {
  return await diagnosticClear({ ctx: ops.ctx, call: { op: 'diagnostic.clear', sessionId: SESSION, ...call } })
}

function value<T>(reply: RedlineEnvelope<unknown>): T {
  assert.equal(reply.ok, true, JSON.stringify(reply))
  return (reply as { ok: true, value: T }).value
}

function code(reply: RedlineEnvelope<unknown>): string {
  assert.equal(reply.ok, false, JSON.stringify(reply))
  return (reply as { ok: false, error: { code: string } }).error.code
}

const readValue = (reply: RedlineEnvelope<unknown>): DiagnosticReadValue => value<DiagnosticReadValue>(reply)
const mutation = (reply: RedlineEnvelope<unknown>): DiagnosticMutationValue => value<DiagnosticMutationValue>(reply)

const bigKey = diagnosticSourceKeyOf({ kind: 'event', sourceSessionId: SESSION, seq: 1, type: 'user/message' })

/** The D02 finding the host must mint for a >8192-codepoint row. */
async function bigFinding(ops: Ops): Promise<{ readonly reportRevision: string, readonly findingId: string, readonly sourceKey: DiagnosticSourceKey, readonly decisionRevision: number }> {
  const read = readValue(await callRead(ops))
  const finding = read.report.findings.find(candidate => candidate.ruleId === 'D02' && candidate.sourceKeys.includes(bigKey))
  assert.ok(finding !== undefined, `no D02 finding: ${JSON.stringify(read.report.findings.map(f => f.id))}`)
  return {
    reportRevision: read.report.reportRevision,
    findingId: finding.id,
    sourceKey: { kind: 'event', sourceSessionId: SESSION, seq: 1, type: 'user/message' },
    decisionRevision: read.decisions.revision,
  }
}

describe('C07 — diagnostic.read is strictly side-effect free', () => {
  // ⚠️ 这个断言证明的范围要如实说清（对抗式审查 #4）：它做的是**数据目录树 + 三个已知账本字节**
  //    的比对，加上对 session 写/agents/llm/compaction 四个面各 0 次的计数证明；它**不是**对
  //    `node:fs` 的写入拦截。因此"数据目录之外被写了一个新文件"这类越界写不会被它抓到。
  //    已核实为真、且正是本条要挡住的事：读不建目录、不建文件、不碰草稿/决定文件，也不碰会话日志。
  test('a cold read leaves the data directory empty and calls no session/agent/llm/compaction face', async () => {
    const ops = boot()
    assert.deepEqual(ops.tree(), [])
    const read = readValue(await callRead(ops))
    assert.equal(read.report.sessionId, SESSION)
    assert.equal(read.decisions.revision, 0)
    assert.deepEqual(read.decisions.entries, [])
    assert.deepEqual(ops.tree(), [], 'no file, no directory')
    assert.deepEqual(ops.audit(), { sessionWrites: 0, agentCalls: 0, llmCalls: 0, compactionCalls: 0 })
  })

  test('a contradictory lease (cursor -1 with a non-empty raw log) is diagnostic-changed and writes nothing', async () => {
    const ops = boot({ events: [userMessage(0, '正文')], cursor: -1 })
    assert.equal(code(await callRead(ops)), REDLINE_ERROR.diagnosticChanged)
    assert.deepEqual(ops.tree(), [], 'no file, no directory')
    assert.deepEqual(ops.audit(), { sessionWrites: 0, agentCalls: 0, llmCalls: 0, compactionCalls: 0 })
  })

  test('reading an existing session touches neither the draft nor the decision file', async () => {
    const ops = boot({ drafts: [{ seq: 0, text: '本地改稿', reasoning: '', isError: false }] })
    ops.seeded(emptyDiagnosticDecisions(SESSION, {
      rulesVersion: REDLINE_DIAGNOSTIC_RULES_VERSION,
      reportRevision: 'other',
      surfaceFingerprint: 'other',
      draftRevision: 'other',
    }))
    const draftBefore = readFileSync(ops.draftFile, 'utf8')
    const decisionBefore = readFileSync(ops.decisionFile, 'utf8')
    const before = ops.tree()
    const read = readValue(await callRead(ops))
    // The Lead's C12 plan path compares this exact value.
    assert.equal(read.report.draftRevision, draftRevisionOf(SESSION, {
      '0': { seq: 0, text: '本地改稿', reasoning: '', isError: false, updatedAt: '2026-10-17T00:00:00.000Z' },
    }))
    assert.equal(readFileSync(ops.draftFile, 'utf8'), draftBefore)
    assert.equal(readFileSync(ops.decisionFile, 'utf8'), decisionBefore)
    assert.deepEqual(ops.tree(), before)
  })

  test('stale entries stay visible with stale:true (they must be undoable)', async () => {
    const ops = boot()
    const file: DiagnosticDecisionFile = {
      ...emptyDiagnosticDecisions(SESSION, {
        rulesVersion: REDLINE_DIAGNOSTIC_RULES_VERSION,
        reportRevision: 'an-old-report',
        surfaceFingerprint: 'old-surface',
        draftRevision: 'old-draft',
      }),
      revision: 4,
      entries: [{
        key: bigKey, action: 'trim', findingId: 'D02:old', ruleId: 'D02', reason: 'old reason', decidedAt: '2026-01-01T00:00:00.000Z',
      }],
    }
    ops.seeded(file)
    const read = readValue(await callRead(ops))
    assert.equal(read.decisions.stale, true)
    assert.equal(read.decisions.revision, 4)
    assert.equal(read.decisions.entries.length, 1)
    assert.equal(read.decisions.entries[0]!.key, bigKey)
  })

  test('another session\'s decisions never leak into this report', async () => {
    const ops = boot()
    // The OTHER session's file, at the other session's own filename.
    mkdirSync(ops.dataDir, { recursive: true })
    writeFileSync(join(ops.dataDir, diagnosticFileName('another-session')), serializeDiagnosticDecisions(
      emptyDiagnosticDecisions('another-session', {
        rulesVersion: REDLINE_DIAGNOSTIC_RULES_VERSION, reportRevision: 'r', surfaceFingerprint: 's', draftRevision: 'd',
      }),
    ), 'utf8')
    const read = readValue(await callRead(ops))
    assert.equal(read.report.sessionId, SESSION)
    assert.deepEqual(read.decisions.entries, [])
    assert.equal(existsSync(ops.decisionFile), false, 'no file was created for the session that was read')
  })

  test('a corrupt decision file is refused as diagnostic-corrupt, never an empty table', async () => {
    const ops = boot()
    ops.seeded('{ not json')
    assert.equal(code(await callRead(ops)), REDLINE_ERROR.diagnosticCorrupt)
  })

  test('a missing sessionId is bad-request', async () => {
    const ops = boot()
    assert.equal(code(await diagnosticRead({ ctx: ops.ctx, call: { op: 'diagnostic.read' } })), REDLINE_ERROR.badRequest)
  })

  test('a runtime without the observation service is diagnostic-unavailable', async () => {
    const ops = boot()
    const bare = new Context()
    bare.provide('dshHomePath', (...segments: string[]) => join(ops.home, ...segments))
    assert.equal(code(await diagnosticRead({ ctx: bare, call: { op: 'diagnostic.read', sessionId: SESSION } })), REDLINE_ERROR.diagnosticUnavailable)
  })

  test('when readSurface fails, read/decide/clear return diagnostic-unavailable and write no decision file', async () => {
    const decideCall = {
      reportRevision: 'report-1',
      expectedDecisionRevision: 0,
      action: 'trim' as const,
      findingId: 'finding-1',
      sourceKey: bigKey,
    }
    // 冷启动：失败路径不得创建数据目录或决定文件。
    const cold = boot({ readSurfaceThrows: true })
    assert.equal(code(await callRead(cold)), REDLINE_ERROR.diagnosticUnavailable)
    assert.equal(code(await callDecide(cold, decideCall)), REDLINE_ERROR.diagnosticUnavailable)
    assert.equal(code(await callClear(cold, { expectedDecisionRevision: 0 })), REDLINE_ERROR.diagnosticUnavailable)
    assert.equal(existsSync(cold.dataDir), false, 'no data directory created')
    assert.deepEqual(cold.tree(), [])
    assert.equal(cold.audit().sessionWrites, 0)

    // 已有决定文件：失败路径不得改动其字节或目录形状。
    const seeded = boot({ readSurfaceThrows: true })
    seeded.seeded(emptyDiagnosticDecisions(SESSION, {
      rulesVersion: REDLINE_DIAGNOSTIC_RULES_VERSION,
      reportRevision: 'old',
      surfaceFingerprint: 'old',
      draftRevision: 'old',
    }))
    const decisionBefore = readFileSync(seeded.decisionFile, 'utf8')
    const treeBefore = seeded.tree()
    assert.equal(code(await callRead(seeded)), REDLINE_ERROR.diagnosticUnavailable)
    assert.equal(code(await callDecide(seeded, decideCall)), REDLINE_ERROR.diagnosticUnavailable)
    assert.equal(code(await callClear(seeded, { expectedDecisionRevision: 0 })), REDLINE_ERROR.diagnosticUnavailable)
    assert.equal(readFileSync(seeded.decisionFile, 'utf8'), decisionBefore)
    assert.deepEqual(seeded.tree(), treeBefore)
    assert.equal(seeded.audit().sessionWrites, 0)
  })
})

describe('WP1 — diagnostic.read carries local-edit overrides and turn state from one capture', () => {
  const keyOf = (seq: number): string => diagnosticSourceKeyOf({
    kind: 'event', sourceSessionId: SESSION, seq, type: 'user/message',
  })
  const entryOf = (seq: number, over: Partial<DiagnosticEntry> = {}): DiagnosticEntry => {
    const sourceKey: DiagnosticSourceKey = { kind: 'event', sourceSessionId: SESSION, seq, type: 'user/message' }
    return {
      key: diagnosticSourceKeyOf(sourceKey),
      sourceKey,
      type: 'user/message',
      sourceRole: 'user',
      order: seq,
      sourceText: '正文',
      text: '本地改稿',
      sourceReasoning: '',
      reasoning: '',
      isError: false,
      imageBlocks: 0,
      deleted: false,
      edited: true,
      migratable: true,
      producer: null,
      hasRejectedMedia: false,
      unpairedTool: false,
      ...over,
    }
  }
  const inputOf = (entries: readonly DiagnosticEntry[]): DiagnosticInput => ({
    sessionId: SESSION,
    capturedThroughSeq: 20,
    surfaceFingerprint: 'fp-degraded',
    draftRevision: 'dr-1',
    coverage: {
      checkedEvents: entries.length,
      uncheckedEvents: 0,
      complete: true,
      textBytesChecked: 100,
      limits: { maxEvents: DIAGNOSTIC_MAX_SURFACE_EVENTS, maxTextBytes: DIAGNOSTIC_MAX_TEXT_BYTES },
      unknownReasons: [],
    },
    measurements: [],
    entries,
    blockers: [],
    live: true,
    turnOpen: false,
  })

  test('no drafts: overriddenKeys is an explicit empty list and a closed turn is false; the shared parser round-trips it', async () => {
    const ops = boot()
    const value = readValue(await callRead(ops))
    assert.deepEqual(value.overriddenKeys, [])
    assert.equal(value.turnOpen, false)
    const parsed = parseDiagnosticReadValue(value, SESSION)
    assert.equal(parsed.ok, true)
    if (!parsed.ok) return
    assert.deepEqual(parsed.value.overriddenKeys, [])
    assert.equal(parsed.value.turnOpen, false)
    assert.deepEqual(ops.tree(), [], 'read stays side-effect free')
    assert.deepEqual(ops.audit(), { sessionWrites: 0, agentCalls: 0, llmCalls: 0, compactionCalls: 0 })
  })

  test('overriddenKeys lists edited sourceKeys by full identity; deleted/excluded tombstones are excluded', async () => {
    const events = [0, 1, 2, 3, 4, 5].map(seq => userMessage(seq, `正文-${String(seq)}`))
    const ops = boot({
      events,
      cursor: 5,
      drafts: [
        { seq: 0, text: '本地改稿', reasoning: '', isError: false },
        { seq: 1, text: '', reasoning: '本地思考改稿', isError: false },
        { seq: 2, text: '   ', reasoning: '', isError: false },
        { seq: 3, text: '', reasoning: '', isError: false, deleted: true },
        { seq: 4, text: '已删除编辑稿', reasoning: '', isError: false, deleted: true },
        { seq: 5, text: '旧排除镜像编辑稿', reasoning: '', isError: false, excluded: true },
      ],
    })
    const value = readValue(await callRead(ops))
    assert.deepEqual(value.overriddenKeys, [keyOf(0), keyOf(1), keyOf(2)],
      'hasEditBody + not deleted/excluded, matching the carrier manifest (whitespace-only text still has an edit body)')
    assert.equal(value.overriddenKeys?.includes(keyOf(3)), false, 'delete tombstone is not an edit override')
    assert.equal(value.overriddenKeys?.includes(keyOf(4)), false, 'deleted edit draft is a deletion, not an edit override')
    assert.equal(value.overriddenKeys?.includes(keyOf(5)), false, 'legacy excluded mirror is a deletion')
    assert.equal(value.turnOpen, false)
    const parsed = parseDiagnosticReadValue(value, SESSION)
    assert.equal(parsed.ok, true)
    if (parsed.ok) assert.deepEqual(parsed.value.overriddenKeys, value.overriddenKeys)
  })

  test('turnOpen follows the captured turn boundary: open true, closed false, unknown omitted without faking closed', async () => {
    const open = boot({ boundary: [{ type: 'turn/start' }] })
    const openValue = readValue(await callRead(open))
    assert.equal(openValue.report.turnOpen, true)
    assert.equal(openValue.turnOpen, true)

    const closed = boot({ boundary: [{ type: 'turn/start' }, { type: 'turn/end' }] })
    const closedValue = readValue(await callRead(closed))
    assert.equal(closedValue.report.turnOpen, false)
    assert.equal(closedValue.turnOpen, false)

    const unknown = boot({ noBoundary: true })
    const unknownValue = readValue(await callRead(unknown))
    assert.equal(unknownValue.report.turnKnown, false)
    assert.equal('turnOpen' in unknownValue, false, 'an unknown turn must not be reported as closed')
    const parsed = parseDiagnosticReadValue(unknownValue, SESSION)
    assert.equal(parsed.ok, true)
    if (parsed.ok) assert.equal(parsed.value.report.turnKnown, false)
  })

  test('degraded identity with duplicate sourceKey + edit: read stays parseable, never diagnostic-corrupt, incomplete/D06/D07 stay', async () => {
    // 非法身份折叠：第二条事件的 seq 与第一条相撞（0, 0），两条都进入 entries 且
    // key 相同；本地编辑作用于 seq 0。宿主不得把重复 key 原样塞进 overriddenKeys。
    const duplicate = { type: 'user/message', seq: 0, surfaceOp: 'append', data: { content: [{ type: 'text', text: '第二个同身份事件' }] } }
    const ops = boot({
      events: [userMessage(0, '第一个事件'), duplicate],
      cursor: 0,
      drafts: [{ seq: 0, text: '本地改稿', reasoning: '', isError: false }],
    })
    const before = ops.tree()
    const value = readValue(await callRead(ops))
    assert.equal(value.report.incomplete, true, '撞 key 的退化捕获仍是 incomplete')
    assert.equal(value.report.readOnly, true, '身份不可核验 ⟹ 只读，remains fail-closed')
    assert.equal(value.report.coverage.complete, false)
    assert.ok(value.report.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.identityUnverified))
    assert.ok(value.report.findings.some(f => f.ruleId === 'D06'), 'D06 迁移阻断仍保留')
    assert.ok(value.report.findings.some(f => f.ruleId === 'D07'), 'D07 未知/覆盖说明仍保留')
    const parsed = parseDiagnosticReadValue(value, SESSION)
    assert.equal(parsed.ok, true, JSON.stringify(parsed))
    if (!parsed.ok) return
    assert.deepEqual(value.overriddenKeys, [], '撞 key 的两条都不可作为核验身份，不得输出重复或任选一条')
    assert.deepEqual(parsed.value.overriddenKeys, [])
    assert.equal(parsed.value.report.incomplete, true)
    assert.deepEqual(ops.tree(), before, 'read 仍严格无副作用')
    assert.deepEqual(ops.audit(), { sessionWrites: 0, agentCalls: 0, llmCalls: 0, compactionCalls: 0 })
  })

  test('degraded entry shape (sourceRole/type/order/imageBlocks): D06 + incomplete, never in overriddenKeys; valid edits still override', async () => {
    const degraded: readonly { readonly label: string; readonly over: Partial<DiagnosticEntry> }[] = [
      { label: 'invalid sourceRole', over: { sourceRole: 'nope' as DiagnosticSourceRole } },
      { label: 'empty type', over: { type: '' } },
      { label: 'event type mismatch', over: { type: 'assistant/message' } },
      { label: 'non-finite order', over: { order: Number.NaN } },
      { label: 'negative imageBlocks', over: { imageBlocks: -1 } },
      { label: 'fractional imageBlocks', over: { imageBlocks: 1.5 } },
    ]
    const good = entryOf(50, { edited: true })
    for (const [index, item] of degraded.entries()) {
      const bad = entryOf(index + 1, item.over)
      const result = diagnosticCaptureResultOf(inputOf([bad, good]))
      assert.equal(result.report.incomplete, true, `${item.label}: incomplete`)
      assert.equal(result.report.readOnly, true, `${item.label}: readOnly`)
      assert.equal(result.report.coverage.complete, false, `${item.label}: coverage.complete`)
      assert.ok(result.report.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.identityUnverified),
        `${item.label}: identity-unverified reason`)
      assert.ok(result.report.migrationBlockers.some(blocker =>
        blocker.code === 'invalid-identity' && blocker.sourceKeys.includes(bad.key)), `${item.label}: invalid-identity blocker`)
      assert.ok(result.report.findings.some(finding =>
        finding.ruleId === 'D06' && finding.sourceKeys.includes(bad.key)), `${item.label}: D06 finding`)
      assert.equal(result.overriddenKeys.includes(bad.key), false,
        `${item.label}: degraded entry must not be in overriddenKeys`)
      assert.deepEqual(result.overriddenKeys, [good.key], `${item.label}: the valid edited entry still overrides`)
    }
  })

  test('request-material entry with empty type hits the empty-type criterion (not an event type mismatch)', () => {
    const sourceKey: DiagnosticSourceKey = {
      kind: 'request-material',
      sourceSessionId: SESSION,
      requestIdentity: 'req-1',
      headerEpochIdentity: 'epoch-1',
      section: 'system',
      blockIdentity: 'block-1',
    }
    const badKey = diagnosticSourceKeyOf(sourceKey)
    const bad = entryOf(60, { key: badKey, sourceKey, type: '' })
    const good = entryOf(50, { edited: true })
    const result = diagnosticCaptureResultOf(inputOf([bad, good]))
    assert.equal(result.report.incomplete, true, 'empty type on request-material: incomplete')
    assert.equal(result.report.readOnly, true, 'empty type on request-material: readOnly')
    assert.equal(result.report.coverage.complete, false)
    assert.ok(result.report.coverage.unknownReasons.includes(DIAGNOSTIC_UNKNOWN.identityUnverified))
    assert.ok(result.report.migrationBlockers.some(blocker =>
      blocker.code === 'invalid-identity' && blocker.sourceKeys.includes(badKey)),
      'request-material empty type: invalid-identity blocker for its key')
    assert.ok(result.report.findings.some(finding =>
      finding.ruleId === 'D06' && finding.sourceKeys.includes(badKey)),
      'request-material empty type: D06 finding for its key')
    assert.equal(result.overriddenKeys.includes(badKey), false,
      'request-material empty type: degraded entry must not be in overriddenKeys')
    assert.deepEqual(result.overriddenKeys, [good.key], 'the valid edited entry still overrides')
  })
})

describe('C10 — decide: the local write is re-validated server-side', () => {
  test('a valid trim lands in the plugin decision file and nowhere else', async () => {
    const ops = boot({ drafts: [{ seq: 0, text: '本地改稿', reasoning: '', isError: false }] })
    const draftBefore = readFileSync(ops.draftFile, 'utf8')
    const finding = await bigFinding(ops)
    const result = mutation(await callDecide(ops, {
      reportRevision: finding.reportRevision,
      expectedDecisionRevision: finding.decisionRevision,
      action: 'trim',
      findingId: finding.findingId,
      sourceKey: finding.sourceKey,
    }))
    assert.equal(result.changed, true)
    assert.equal(result.decisions.revision, 1)
    assert.equal(result.decisions.stale, false)
    assert.deepEqual(result.decisions.counts, { trim: 1, keep: 0, dismiss: 0 })
    assert.equal(result.decisions.entries[0]!.key, bigKey)
    assert.equal(result.decisions.entries[0]!.action, 'trim')
    assert.match(result.decisions.entries[0]!.decidedAt, DECIDED_AT_PATTERN)
    assert.ok(result.decisions.entries[0]!.reason.length > 0, 'the host computes the reason, not the client')

    assert.equal(readFileSync(ops.draftFile, 'utf8'), draftBefore, 'the draft v1 file is untouched')
    assert.deepEqual(ops.audit(), { sessionWrites: 0, agentCalls: 0, llmCalls: 0, compactionCalls: 0 })
    const stored = JSON.parse(readFileSync(ops.decisionFile, 'utf8')) as DiagnosticDecisionFile
    assert.equal(stored.revision, 1)
    assert.equal(stored.entries.length, 1)
  })

  test('repeating the same decision is idempotent (changed:false, same revision)', async () => {
    const ops = boot()
    const finding = await bigFinding(ops)
    const body = {
      reportRevision: finding.reportRevision,
      action: 'trim',
      findingId: finding.findingId,
      sourceKey: finding.sourceKey,
    }
    const first = mutation(await callDecide(ops, { ...body, expectedDecisionRevision: finding.decisionRevision }))
    const second = mutation(await callDecide(ops, { ...body, expectedDecisionRevision: first.decisions.revision }))
    assert.equal(second.changed, false)
    assert.equal(second.decisions.revision, first.decisions.revision)
  })

  test('a stale expectedDecisionRevision is a conflict (two clients, one wins)', async () => {
    const ops = boot()
    const finding = await bigFinding(ops)
    const first = mutation(await callDecide(ops, {
      reportRevision: finding.reportRevision, expectedDecisionRevision: 0, action: 'trim', findingId: finding.findingId, sourceKey: finding.sourceKey,
    }))
    const conflict = await callDecide(ops, {
      reportRevision: finding.reportRevision, expectedDecisionRevision: 0, action: 'keep', findingId: finding.findingId, sourceKey: finding.sourceKey,
    })
    assert.equal(code(conflict), REDLINE_ERROR.diagnosticConflict)
    assert.equal(first.decisions.revision, 1)
    const stored = JSON.parse(readFileSync(ops.decisionFile, 'utf8')) as DiagnosticDecisionFile
    assert.equal(stored.entries.length, 1, 'the refused write did not land')
  })

  test('an echoed reportRevision that no longer describes the present is diagnostic-changed', async () => {
    const ops = boot()
    const finding = await bigFinding(ops)
    const reply = await callDecide(ops, {
      reportRevision: 'dr1-not-the-present',
      expectedDecisionRevision: finding.decisionRevision,
      action: 'trim',
      findingId: finding.findingId,
      sourceKey: finding.sourceKey,
    })
    assert.equal(code(reply), REDLINE_ERROR.diagnosticChanged)
    assert.equal(existsSync(ops.decisionFile), false, 'a refused decide writes nothing')
  })

  test('a forged finding id is invalid-target', async () => {
    const ops = boot()
    const finding = await bigFinding(ops)
    const reply = await callDecide(ops, {
      reportRevision: finding.reportRevision, expectedDecisionRevision: 0, action: 'trim', findingId: 'D02:forged', sourceKey: finding.sourceKey,
    })
    assert.equal(code(reply), REDLINE_ERROR.invalidTarget)
  })

  test('a forged sourceKey is invalid-target even when the finding is real', async () => {
    const ops = boot()
    const finding = await bigFinding(ops)
    const reply = await callDecide(ops, {
      reportRevision: finding.reportRevision,
      expectedDecisionRevision: 0,
      action: 'trim',
      findingId: finding.findingId,
      sourceKey: { kind: 'event', sourceSessionId: SESSION, seq: 0, type: 'user/message' },
    })
    assert.equal(code(reply), REDLINE_ERROR.invalidTarget)
  })

  test('a foreign-session sourceKey is invalid-target', async () => {
    const ops = boot()
    const finding = await bigFinding(ops)
    const reply = await callDecide(ops, {
      reportRevision: finding.reportRevision,
      expectedDecisionRevision: 0,
      action: 'trim',
      findingId: finding.findingId,
      sourceKey: { kind: 'event', sourceSessionId: 'someone-else', seq: 2, type: 'user/message' },
    })
    assert.equal(code(reply), REDLINE_ERROR.invalidTarget)
  })

  test('a malformed sourceKey is invalid-target, never a crash', async () => {
    const ops = boot()
    const finding = await bigFinding(ops)
    for (const sourceKey of [null, 'event:x', { kind: 'event', seq: -1 }, { kind: 'nope' }]) {
      const reply = await callDecide(ops, {
        reportRevision: finding.reportRevision, expectedDecisionRevision: 0, action: 'trim', findingId: finding.findingId, sourceKey,
      })
      assert.equal(code(reply), REDLINE_ERROR.invalidTarget, JSON.stringify(sourceKey))
    }
  })

  test('trim on an incomplete report is diagnostic-incomplete and writes nothing', async () => {
    // An identity that cannot be verified makes the coverage incomplete while the
    // big row itself is still fully checked — exactly the "we saw a candidate but
    // could not check everything" case that must refuse a new trim.
    const events = [
      userMessage(0, BIG),
      { type: 'user/message', seq: 'not-a-seq', surfaceOp: 'append', data: { content: [{ type: 'text', text: '坏了的一行' }] } },
    ]
    const ops = boot({ events, cursor: 2 })
    const read = readValue(await callRead(ops))
    assert.equal(read.report.incomplete, true)
    const d02 = read.report.findings.find(candidate => candidate.ruleId === 'D02')
    assert.ok(d02 !== undefined, JSON.stringify(read.report.findings.map(f => f.id)))
    const reply = await callDecide(ops, {
      reportRevision: read.report.reportRevision,
      expectedDecisionRevision: read.decisions.revision,
      action: 'trim',
      findingId: d02.id,
      sourceKey: { kind: 'event', sourceSessionId: SESSION, seq: 0, type: 'user/message' },
    })
    assert.equal(code(reply), REDLINE_ERROR.diagnosticIncomplete)
    assert.equal(existsSync(ops.decisionFile), false, 'an incomplete report accepts no new trim')

    // …but accepting the responsibility to KEEP it is allowed: incomplete forbids
    // only a new trim, never "I looked and decided to keep this".
    const kept = mutation(await callDecide(ops, {
      reportRevision: read.report.reportRevision,
      expectedDecisionRevision: read.decisions.revision,
      action: 'keep',
      findingId: d02.id,
      sourceKey: { kind: 'event', sourceSessionId: SESSION, seq: 0, type: 'user/message' },
    }))
    assert.equal(kept.changed, true)
    assert.deepEqual(kept.decisions.counts, { trim: 0, keep: 1, dismiss: 0 })
  })

  // review fix2：DSH foldSurface 会拒绝的替换（sourceEventSeqs 漏掉被替换节点）在回退折叠里
  // 也必须 identityOk=false → incomplete/readOnly；即使大行本身完整可见，也不得接受新裁剪。
  test('a malformed replacement log is incomplete/readOnly and refuses a new trim', async () => {
    const events = [
      userMessage(0, '普通正文'),
      userMessage(1, BIG),
      {
        type: 'user/message',
        seq: 2,
        surfaceOp: { op: 'replace', startSeq: 0, endSeq: 1 },
        sourceEventSeqs: [0],
        data: { content: [{ type: 'text', text: '摘要' }] },
      },
    ]
    const ops = boot({ events, cursor: 2 })
    const read = readValue(await callRead(ops))
    assert.equal(read.report.incomplete, true)
    assert.equal(read.report.readOnly, true)
    const d02 = read.report.findings.find(candidate => candidate.ruleId === 'D02' && candidate.sourceKeys.includes(bigKey))
    assert.ok(d02 !== undefined, JSON.stringify(read.report.findings.map(f => f.id)))
    const reply = await callDecide(ops, {
      reportRevision: read.report.reportRevision,
      expectedDecisionRevision: read.decisions.revision,
      action: 'trim',
      findingId: d02.id,
      sourceKey: { kind: 'event', sourceSessionId: SESSION, seq: 1, type: 'user/message' },
    })
    assert.equal(code(reply), REDLINE_ERROR.diagnosticIncomplete)
    assert.equal(existsSync(ops.decisionFile), false, 'an incomplete report accepts no new trim')
  })

  test('dismiss and clear (undo) stay allowed on an incomplete report; keep is asserted just above', async () => {
    const events = Array.from({ length: DIAGNOSTIC_MAX_SURFACE_EVENTS + 1 }, (_, index) => userMessage(index, `第 ${index} 条`))
    const ops = boot({ events, cursor: DIAGNOSTIC_MAX_SURFACE_EVENTS })
    const read = readValue(await callRead(ops))
    assert.equal(read.report.incomplete, true)
    // D07 / D06 findings are report-only: dismiss is the only legal action, and it must work.
    const unknown = read.report.findings.find(candidate => candidate.ruleId === 'D07')
    assert.ok(unknown !== undefined)
    const dismissed = mutation(await callDecide(ops, {
      reportRevision: read.report.reportRevision,
      expectedDecisionRevision: read.decisions.revision,
      action: 'dismiss',
      findingId: unknown.id,
    }))
    assert.equal(dismissed.changed, true)
    assert.deepEqual(dismissed.decisions.counts, { trim: 0, keep: 0, dismiss: 1 })
    // dismiss only affects display: it can never become a trim/keep.
    assert.equal(dismissed.decisions.entries[0]!.action, 'dismiss')
    // Undo is not "accepting a new suggestion", so it must also work while the report is incomplete.
    const cleared = mutation(await callDecide(ops, {
      reportRevision: read.report.reportRevision,
      expectedDecisionRevision: dismissed.decisions.revision,
      action: 'clear',
      findingId: unknown.id,
    }))
    assert.equal(cleared.changed, true)
    assert.deepEqual(cleared.decisions.counts, { trim: 0, keep: 0, dismiss: 0 })
    assert.deepEqual(cleared.decisions.entries, [])
  })

  // D1 回归（对抗式审查，Lead 修复）：轮次边界读不出来 ⟹ 与现有草稿门禁一样拒绝一切本地写。
  // 见 tests/channel/diagnostic-carrier.spec.ts 的端到端断言；这里钉住的是"报告自认只读"。
  test('an unreadable turn boundary marks the report read-only instead of silently writable', async () => {
    const ops = boot({ noBoundary: true })
    const read = readValue(await callRead(ops))
    assert.equal(read.report.turnKnown, false)
    assert.equal(read.report.readOnly, true)
    const attempted = await callDecide(ops, {
      reportRevision: read.report.reportRevision,
      expectedDecisionRevision: read.decisions.revision,
      action: 'dismiss',
      findingId: '',
    })
    assert.equal(attempted.ok, false)
    assert.equal(existsSync(ops.decisionFile), false, 'a refused write creates no file')
  })

  test('a forged action or a missing CAS revision is bad-request', async () => {
    const ops = boot()
    const finding = await bigFinding(ops)
    for (const body of [
      { reportRevision: finding.reportRevision, expectedDecisionRevision: 0, action: 'delete', findingId: finding.findingId, sourceKey: finding.sourceKey },
      { reportRevision: finding.reportRevision, action: 'trim', findingId: finding.findingId, sourceKey: finding.sourceKey },
      { reportRevision: finding.reportRevision, expectedDecisionRevision: -1, action: 'trim', findingId: finding.findingId, sourceKey: finding.sourceKey },
      { reportRevision: finding.reportRevision, expectedDecisionRevision: 1.5, action: 'trim', findingId: finding.findingId, sourceKey: finding.sourceKey },
      { reportRevision: finding.reportRevision, expectedDecisionRevision: 0, action: 'trim', sourceKey: finding.sourceKey },
    ]) {
      assert.equal(code(await callDecide(ops, body)), REDLINE_ERROR.badRequest, JSON.stringify(body))
    }
  })

  test('an action the finding does not offer (keep on a report-only finding) is invalid-target', async () => {
    const ops = boot({
      events: [userMessage(0, '正文')],
      cursor: 0,
      drafts: undefined,
    })
    const read = readValue(await callRead(ops))
    const reportOnly = read.report.findings.find(candidate => candidate.actions.length === 1 && candidate.actions[0] === 'dismiss')
    assert.ok(reportOnly !== undefined, JSON.stringify(read.report.findings.map(f => ({ id: f.id, actions: f.actions }))))
    const reply = await callDecide(ops, {
      reportRevision: read.report.reportRevision,
      expectedDecisionRevision: read.decisions.revision,
      action: 'keep',
      findingId: reportOnly.id,
      sourceKey: { kind: 'event', sourceSessionId: SESSION, seq: 0, type: 'user/message' },
    })
    assert.equal(code(reply), REDLINE_ERROR.invalidTarget)
  })

  test('a not-live session refuses every mutation', async () => {
    const ops = boot({ live: false })
    const finding = await bigFinding(ops)
    assert.equal(code(await callDecide(ops, {
      reportRevision: finding.reportRevision, expectedDecisionRevision: 0, action: 'trim', findingId: finding.findingId, sourceKey: finding.sourceKey,
    })), REDLINE_ERROR.notLive)
    assert.equal(code(await callClear(ops, { expectedDecisionRevision: 0 })), REDLINE_ERROR.notLive)
  })

  test('an open turn refuses every mutation', async () => {
    const ops = boot({ boundary: [{ type: 'turn/start' }] })
    const finding = await bigFinding(ops)
    assert.equal(code(await callDecide(ops, {
      reportRevision: finding.reportRevision, expectedDecisionRevision: 0, action: 'trim', findingId: finding.findingId, sourceKey: finding.sourceKey,
    })), REDLINE_ERROR.turnOpen)
    assert.equal(code(await callClear(ops, { expectedDecisionRevision: 0 })), REDLINE_ERROR.turnOpen)
  })

  test('decide on a stale decision scope refreshes the scope instead of resurrecting old trims', async () => {
    const ops = boot()
    const stale: DiagnosticDecisionFile = {
      ...emptyDiagnosticDecisions(SESSION, {
        rulesVersion: REDLINE_DIAGNOSTIC_RULES_VERSION, reportRevision: 'old', surfaceFingerprint: 'old', draftRevision: 'old',
      }),
      revision: 7,
      entries: [{
        key: 'event:session-under-test:99:user/message', action: 'trim', findingId: 'D02:old', ruleId: 'D02', reason: 'old', decidedAt: '2026-01-01T00:00:00.000Z',
      }],
    }
    ops.seeded(stale)
    const finding = await bigFinding(ops)
    const result = mutation(await callDecide(ops, {
      reportRevision: finding.reportRevision,
      expectedDecisionRevision: 7,
      action: 'trim',
      findingId: finding.findingId,
      sourceKey: finding.sourceKey,
    }))
    assert.equal(result.changed, true)
    assert.equal(result.decisions.stale, false, 'the new decision is at the present scope')
    assert.deepEqual(result.decisions.entries.map(entry => entry.key), [bigKey], 'the old trim did not survive')
    assert.equal(result.decisions.revision, 8, 'the CAS revision kept advancing monotonically')

    // The stale trim can also be undone explicitly: clear empties the file.
    const cleared = mutation(await callClear(ops, { expectedDecisionRevision: 8 }))
    assert.equal(cleared.changed, true)
    assert.deepEqual(cleared.decisions.entries, [])
    assert.equal(cleared.decisions.revision, 9)
  })

  test('action clear inside decide removes one decision and is otherwise a no-op', async () => {
    const ops = boot()
    const finding = await bigFinding(ops)
    mutation(await callDecide(ops, {
      reportRevision: finding.reportRevision, expectedDecisionRevision: 0, action: 'trim', findingId: finding.findingId, sourceKey: finding.sourceKey,
    }))
    const removed = mutation(await callDecide(ops, {
      reportRevision: finding.reportRevision, expectedDecisionRevision: 1, action: 'clear', findingId: finding.findingId, sourceKey: finding.sourceKey,
    }))
    assert.equal(removed.changed, true)
    assert.deepEqual(removed.decisions.entries, [])
    const again = mutation(await callDecide(ops, {
      reportRevision: finding.reportRevision, expectedDecisionRevision: removed.decisions.revision, action: 'clear', findingId: finding.findingId, sourceKey: finding.sourceKey,
    }))
    assert.equal(again.changed, false)
  })

  test('decide refuses a corrupt decision file rather than overwriting it', async () => {
    const ops = boot()
    const finding = await bigFinding(ops)
    ops.seeded('{ corrupt')
    const reply = await callDecide(ops, {
      reportRevision: finding.reportRevision, expectedDecisionRevision: 0, action: 'trim', findingId: finding.findingId, sourceKey: finding.sourceKey,
    })
    assert.equal(code(reply), REDLINE_ERROR.diagnosticCorrupt)
    assert.equal(readFileSync(ops.decisionFile, 'utf8'), '{ corrupt', 'the corrupt file was not clobbered')
  })
})

describe('C10 — diagnostic.clear', () => {
  test('clears every decision and is idempotent by revision', async () => {
    const ops = boot()
    const finding = await bigFinding(ops)
    mutation(await callDecide(ops, {
      reportRevision: finding.reportRevision, expectedDecisionRevision: 0, action: 'trim', findingId: finding.findingId, sourceKey: finding.sourceKey,
    }))
    const cleared = mutation(await callClear(ops, { expectedDecisionRevision: 1 }))
    assert.equal(cleared.changed, true)
    assert.deepEqual(cleared.decisions.entries, [])
    assert.equal(cleared.decisions.revision, 2)
    const again = mutation(await callClear(ops, { expectedDecisionRevision: 2 }))
    assert.equal(again.changed, false)
    assert.equal(again.decisions.revision, 2)
    assert.equal(code(await callClear(ops, { expectedDecisionRevision: 1 })), REDLINE_ERROR.diagnosticConflict)
  })

  test('clear on a session with no decisions is a no-op that writes nothing', async () => {
    const ops = boot()
    const reply = mutation(await callClear(ops, { expectedDecisionRevision: 0 }))
    assert.equal(reply.changed, false)
    assert.equal(reply.decisions.revision, 0)
    assert.equal(existsSync(ops.decisionFile), false)
  })

  test('clear never touches the draft v1 file or the session log', async () => {
    const ops = boot({ drafts: [{ seq: 0, text: '本地改稿', reasoning: '', isError: false }] })
    const finding = await bigFinding(ops)
    mutation(await callDecide(ops, {
      reportRevision: finding.reportRevision, expectedDecisionRevision: 0, action: 'trim', findingId: finding.findingId, sourceKey: finding.sourceKey,
    }))
    const draftBefore = readFileSync(ops.draftFile, 'utf8')
    mutation(await callClear(ops, { expectedDecisionRevision: 1 }))
    assert.equal(readFileSync(ops.draftFile, 'utf8'), draftBefore)
    assert.deepEqual(ops.audit(), { sessionWrites: 0, agentCalls: 0, llmCalls: 0, compactionCalls: 0 })
  })

  test('a missing/invalid expectedDecisionRevision is bad-request', async () => {
    const ops = boot()
    for (const body of [undefined, null, -1, 1.5, 'zero']) {
      assert.equal(code(await callClear(ops, { expectedDecisionRevision: body })), REDLINE_ERROR.badRequest, JSON.stringify(body))
    }
  })
})
