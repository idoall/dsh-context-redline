// The fold-derived file-op log (src/host/fold.ts + shared/fileOps.ts): ops
// book at tool/result off the armed call's arguments and the result's
// presentation meta; Code-Mode sub-dispatches buffer under their run_code
// root and flush at its result with parent/program stamps; the log trims to
// maxFileOps with a coverage floor; and the detail builder serves detached
// copies. Driven through the real projection unit.

import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import type { TimelineEvent, TimelineState } from '../../src/host/fold'
import { buildTimelineDetail } from '../../src/host/fold'
import { resolveBounds } from '../../src/host/config'
import { codeDispatch, toolCall, toolResult } from './helpers/events'
import { assertPlainJson, assertStatesPlainJson, driveTimeline, timelineDef } from './helpers/projection'

/** The read window meta the read tool persists on its result. */
function readMeta(path: string, offset: number, lines: number): unknown {
  return { path, offset, lines: Array.from({ length: lines }, (_, i) => ({ number: offset + i })), totalLines: 99 }
}

describe('the file-op log — call/result pairing', () => {
  test('a read call+result books the exact window off the result meta', () => {
    const { state } = driveTimeline([
      toolCall(1, { callId: 'c1', name: 'read', arguments: JSON.stringify({ file_path: 'src/a.ts', limit: 10 }) }),
      toolResult(2, { callId: 'c1', content: [{ type: 'text', text: 'ok' }], meta: readMeta('src/a.ts', 5, 3) }),
    ])
    assert.deepEqual(state.fileOps, [{
      seq: 2, time: state.fileOps[0].time, kind: 'read', tool: 'read', err: false,
      added: 0, removed: 0, path: 'src/a.ts', read: { start: 5, count: 3 },
    }])
  })

  test('an edit books the line delta; a grep with the complete matches meta rows per file', () => {
    const { state } = driveTimeline([
      toolCall(1, { callId: 'c1', name: 'edit', arguments: JSON.stringify({ file_path: 'a.ts', old_string: 'x\ny', new_string: 'z' }) }),
      toolResult(2, { callId: 'c1', content: [{ type: 'text', text: 'ok' }] }),
      toolCall(3, { callId: 'c2', name: 'grep', arguments: JSON.stringify({ pattern: 'TODO' }) }),
      toolResult(4, {
        callId: 'c2',
        content: [{ type: 'text', text: 'ok' }],
        meta: { shape: 'matches', truncated: false, total: 2, files: [{ path: 'a.ts', matches: [{}, {}] }] },
      }),
    ])
    assert.deepEqual(state.fileOps.map(o => [o.kind, o.path, o.added, o.removed, o.hits ?? 0]), [
      ['write', 'a.ts', 1, 2, 0],
      // The searched target (the pathless pattern) rows too, then the hit file.
      ['search', 'TODO', 0, 0, 0],
      ['search', 'a.ts', 0, 0, 2],
    ])
  })

  test('an unpaired result and a non-file call book nothing', () => {
    const { state } = driveTimeline([
      toolResult(1, { callId: 'ghost', content: [{ type: 'text', text: 'ok' }] }),
      toolCall(2, { callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'ls' }) }),
      toolResult(3, { callId: 'c1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    assert.deepEqual(state.fileOps, [])
  })

  test('a non-file call saves no raw arguments; str_replace_editor keeps and kinds them', () => {
    const def = timelineDef()
    let state = def.apply(def.init(), toolCall(1, { callId: 'b1', name: 'bash', arguments: JSON.stringify({ command: 'ls' }) }))
    state = def.apply(state, toolCall(2, {
      callId: 's1', name: 'str_replace_editor', arguments: JSON.stringify({ command: 'view', path: 'a.ts', view_range: [1, 3] }),
    }))
    // The args serialization is gated on tools that can row an op: bash never
    // does, str_replace_editor's op derives from the arguments.
    assert.equal(state.callNames.b1?.name, 'bash')
    assert.ok(!('argsRaw' in (state.callNames.b1 ?? {})), 'a non-file call saves no raw arguments')
    assert.equal(state.callNames.s1?.argsRaw, JSON.stringify({ command: 'view', path: 'a.ts', view_range: [1, 3] }))
    state = def.apply(state, toolResult(3, { callId: 'b1', content: [{ type: 'text', text: 'ok' }] }))
    state = def.apply(state, toolResult(4, { callId: 's1', content: [{ type: 'text', text: 'ok' }] }))
    // A `view` command reads; the op rows off the parsed arguments.
    assert.deepEqual(state.fileOps.map(o => [o.kind, o.path, o.tool]), [['read', 'a.ts', 'str_replace_editor']])
  })

  test('a call without raw arguments pairs for the surface label but books no op', () => {
    const { state } = driveTimeline([
      { type: 'tool/call', seq: 1, time: 1, data: { callId: 'c1', name: 'read' } } as unknown as TimelineEvent,
      toolResult(2, { callId: 'c1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    assert.deepEqual(state.fileOps, [], 'no arguments — no target')
    assert.equal(state.callNames.c1, undefined, 'the pending entry consumed at the result')
  })

  test('the error flag reads the envelope error object, the block isError, or the V4 message isError', () => {
    const { state } = driveTimeline([
      toolCall(1, { callId: 'c1', name: 'read', arguments: JSON.stringify({ file_path: 'a.ts' }) }),
      toolResult(2, { callId: 'c1', content: [{ type: 'text', text: 'no' }], error: true }),
      toolCall(3, { callId: 'c2', name: 'read', arguments: JSON.stringify({ file_path: 'b.ts' }) }),
      // A block-level isError (no envelope error object).
      {
        type: 'tool/result', seq: 4, time: 4,
        data: {
          callId: 'c2',
          message: { content: [{ type: 'tool-result', toolCallId: 'c2', isError: true, content: [] }], source: { kind: 'tool', callId: 'c2' } },
        },
      } as unknown as TimelineEvent,
      toolCall(5, { callId: 'c3', name: 'read', arguments: JSON.stringify({ file_path: 'c.ts' }) }),
      // The V4 spelling: the mark lifted onto the message, no envelope error.
      toolResult(6, { callId: 'c3', content: [{ type: 'text', text: 'v4' }], error: true, v4: true }),
    ])
    assert.deepEqual(state.fileOps.map(o => o.err), [true, true, true])
  })

  test('a call whose raw arguments are not a string still pairs by name (ops degrade to nothing)', () => {
    const { state } = driveTimeline([
      { type: 'tool/call', seq: 1, time: 1, data: { callId: 'c1', name: 'read', arguments: { file_path: 'a.ts' } } } as unknown as TimelineEvent,
      toolResult(2, { callId: 'c1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    // The durable vocabulary strings the arguments; an object form (foreign
    // producer) is normalized through the same JSON.stringify guard.
    assert.deepEqual(state.fileOps.map(o => [o.kind, o.path]), [['read', 'a.ts']])
  })
})

describe('the file-op log — Code Mode (PTC) sub-dispatches', () => {
  test('a dispatch buffers under its run_code root and flushes at its result with parent + program', () => {
    const { state } = driveTimeline([
      toolCall(1, { callId: 'rc1', name: 'run_code', arguments: JSON.stringify({ description: 'batch the reads' }) }),
      codeDispatch(2, { rootCallId: 'rc1', name: 'read', arguments: { file_path: 'a.ts' } }),
      codeDispatch(3, { rootCallId: 'rc1', name: 'write', arguments: { file_path: 'b.ts', content: 'x\ny' } }),
      toolResult(4, { callId: 'rc1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    assert.deepEqual(state.pendingCodeOps, undefined, 'the buffer flushed and emptied')
    assert.deepEqual(state.fileOps.map(o => [o.kind, o.path, o.parent ?? 0, o.program ?? '', o.added]), [
      ['read', 'a.ts', 4, 'batch the reads', 0],
      ['write', 'b.ts', 4, 'batch the reads', 2],
    ])
  })

  test('a non-file dispatch books nothing; a junk dispatch envelope is dropped whole', () => {
    const { state } = driveTimeline([
      toolCall(1, { callId: 'rc1', name: 'run_code', arguments: '{}' }),
      codeDispatch(2, { rootCallId: 'rc1', name: 'bash', arguments: { command: 'ls' } }),
      { type: 'tool/ptc-dispatch', seq: 3, time: 3, data: null } as unknown as TimelineEvent,
      codeDispatch(4, { name: 'read' }), // no rootCallId
      toolResult(5, { callId: 'rc1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    assert.equal(state.pendingCodeOps, undefined)
    assert.deepEqual(state.fileOps, [])
  })

  test('a hostile argument payload (cyclic) yields no ops instead of throwing the fold', () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    const { state } = driveTimeline([
      toolCall(1, { callId: 'rc1', name: 'run_code', arguments: '{}' }),
      codeDispatch(2, { rootCallId: 'rc1', name: 'read', arguments: cyclic }),
    ])
    assert.deepEqual(state.fileOps, [])
    assert.equal(state.pendingCodeOps, undefined, 'no ops booked — nothing buffered')
  })

  test('the buffer stays bounded when the run_code never settles', () => {
    const events: TimelineEvent[] = [toolCall(1, { callId: 'rc1', name: 'run_code', arguments: '{}' })]
    for (let i = 0; i < 210; i++) {
      events.push(codeDispatch(10 + i, { rootCallId: 'rc1', name: 'read', arguments: { file_path: `f${i}.ts` } }))
    }
    const { state } = driveTimeline(events)
    const buffered = state.pendingCodeOps?.rc1 ?? []
    assert.equal(buffered.length, 200, 'the cap holds (the 201st+ batch drops wholesale)')
  })

  test('two interleaved run_code roots flush independently', () => {
    const { state } = driveTimeline([
      toolCall(1, { callId: 'rc1', name: 'run_code', arguments: '{}' }),
      toolCall(2, { callId: 'rc2', name: 'run_code', arguments: '{}' }),
      codeDispatch(3, { rootCallId: 'rc1', name: 'read', arguments: { file_path: 'a.ts' } }),
      codeDispatch(4, { rootCallId: 'rc2', name: 'read', arguments: { file_path: 'b.ts' } }),
      toolResult(5, { callId: 'rc1', content: [{ type: 'text', text: 'ok' }] }),
      toolResult(6, { callId: 'rc2', content: [{ type: 'text', text: 'ok' }] }),
    ])
    assert.deepEqual(state.fileOps.map(o => [o.path, o.parent ?? 0]), [['a.ts', 5], ['b.ts', 6]])
  })

  test('a str_replace_editor dispatch keeps its arguments and kinds by command', () => {
    const { state } = driveTimeline([
      toolCall(1, { callId: 'rc1', name: 'run_code', arguments: '{}' }),
      codeDispatch(2, { rootCallId: 'rc1', name: 'str_replace_editor', arguments: { command: 'view', path: 'a.ts', view_range: [1, 3] } }),
      toolResult(3, { callId: 'rc1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    assert.deepEqual(state.fileOps.map(o => [o.kind, o.path, o.parent ?? 0]), [['read', 'a.ts', 3]])
  })
})

describe('the file-op log — retention, schema, and the served payload', () => {
  test('the log trims to maxFileOps and stamps the coverage floor', () => {
    const events: TimelineEvent[] = []
    for (let i = 0; i < 5; i++) {
      events.push(toolCall(10 + i * 2, { callId: `c${i}`, name: 'read', arguments: JSON.stringify({ file_path: `f${i}.ts` }) }))
      events.push(toolResult(11 + i * 2, { callId: `c${i}`, content: [{ type: 'text', text: 'ok' }] }))
    }
    const { state } = driveTimeline(events, { maxFileOps: 3 })
    assert.deepEqual(state.fileOps.map(o => o.path), ['f2.ts', 'f3.ts', 'f4.ts'])
    assert.equal(state.fileOpsFloor, 13, 'the newest dropped op was seq 13')
  })

  test('every intermediate state is plain JSON with ops booked and buffered', () => {
    const drive = driveTimeline([
      toolCall(1, { callId: 'rc1', name: 'run_code', arguments: JSON.stringify({ description: 'd' }) }),
      codeDispatch(2, { rootCallId: 'rc1', name: 'read', arguments: { file_path: 'a.ts' } }),
      toolCall(3, { callId: 'c1', name: 'edit', arguments: JSON.stringify({ file_path: 'a.ts', old_string: 'x', new_string: 'y' }) }),
      toolResult(4, { callId: 'c1', content: [{ type: 'text', text: 'ok' }] }),
      toolResult(5, { callId: 'rc1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    assertStatesPlainJson(drive)
    assert.equal(drive.state.fileOps.length, 2)
  })

  test('the state schema accepts a state carrying ops; the detail builder serves detached copies', () => {
    const { def, state } = driveTimeline([
      toolCall(1, { callId: 'c1', name: 'read', arguments: JSON.stringify({ file_path: 'a.ts' }) }),
      toolResult(2, { callId: 'c1', content: [{ type: 'text', text: 'ok' }], meta: readMeta('a.ts', 1, 2) }),
    ])
    def.stateSchema.parse(structuredClone(state)) // throws on drift
    const detail = buildTimelineDetail(state, resolveBounds({}))
    assert.equal(detail.fileOps?.length, 1)
    assert.notEqual(detail.fileOps?.[0], state.fileOps[0], 'the served op never aliases the state')
    const read = detail.fileOps?.[0].read
    assert.ok(read !== undefined && 'start' in read)
    assert.equal(read.start, 1)
  })

  test('the slim head does NOT carry the op log; the inline value does', () => {
    const events = [
      toolCall(1, { callId: 'c1', name: 'read', arguments: JSON.stringify({ file_path: 'a.ts' }) }),
      toolResult(2, { callId: 'c1', content: [{ type: 'text', text: 'ok' }] }),
    ]
    const slim = timelineDef({}, true)
    const inline = timelineDef({}, false)
    const { state } = driveTimeline(events)
    assert.equal('fileOps' in slim.wire.view(state), false)
    const full = inline.wire.view(state)
    assert.equal(full.fileOps?.length, 1)
    assert.equal(inline.wire.viewSchema.safeParse(full).success, true)
  })
})

/** 生成足够长的多行文本：行数就是期望的行增量，长度远超单条参数 16_384 字符上限。 */
function manyLines(count: number, tag: string): string {
  return Array.from({ length: count }, (_, i) => `${tag} ${i} ${'x'.repeat(24)}`).join('\n')
}

/** 检查字符串是否含孤立代理字符（未配对的 UTF-16 代理码元）。 */
function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c >= 0xD800 && c <= 0xDBFF) {
      const next = s.charCodeAt(i + 1)
      if (!(next >= 0xDC00 && next <= 0xDFFF)) return true
      i++
    } else if (c >= 0xDC00 && c <= 0xDFFF) {
      return true
    }
  }
  return false
}

/** 折叠后的待配对参数：必须是长度有界且可解析的 JSON 对象（不是被截断的半个 JSON）。 */
function storedArgs(state: TimelineState, callId: string): Record<string, unknown> {
  const raw = state.callNames[callId]?.argsRaw
  assert.equal(typeof raw, 'string', '待配对参数应保存为字符串')
  assert.ok((raw as string).length <= 16_384, `待配对参数长度必须有界，实际 ${(raw as string).length}`)
  const parsed: unknown = JSON.parse(raw as string)
  assert.ok(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed), '待配对参数必须是 JSON 对象')
  return parsed as Record<string, unknown>
}

describe('the file-op log — 超长调用参数（>16KB）', () => {
  test('超长调用中长度 >1024 但可容纳的 file_path/pattern/description 完整保留，不再按 1024 硬截断', () => {
    const longPath = `src/${'a'.repeat(1500)}.ts`
    const writeRaw = JSON.stringify({ file_path: longPath, content: manyLines(1200, 'write') })
    assert.ok(writeRaw.length > 16_384)
    const longPattern = `TODO-${'p'.repeat(1500)}`
    const grepRaw = JSON.stringify({ pattern: longPattern, path: 'src/', include: '*.ts', pad: 'x'.repeat(20_000) })
    assert.ok(grepRaw.length > 16_384)
    const longDescription = `batch ${'d'.repeat(1500)}`
    const runRaw = JSON.stringify({ description: longDescription, code: 'x'.repeat(40_000) })
    assert.ok(runRaw.length > 16_384)
    const { def, state, states } = driveTimeline([
      toolCall(1, { callId: 'w1', name: 'write', arguments: writeRaw }),
      toolResult(2, { callId: 'w1', content: [{ type: 'text', text: 'ok' }] }),
      toolCall(3, { callId: 'g1', name: 'grep', arguments: grepRaw }),
      toolResult(4, { callId: 'g1', content: [{ type: 'text', text: 'ok' }] }),
      toolCall(5, { callId: 'rc1', name: 'run_code', arguments: runRaw }),
      codeDispatch(6, { rootCallId: 'rc1', name: 'read', arguments: { file_path: 'a.ts' } }),
      toolResult(7, { callId: 'rc1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    const writePending = storedArgs(states[1], 'w1')
    assert.equal(writePending.file_path, longPath)
    assert.equal(writePending.truncated, undefined, '可容纳时不应标记截断')
    assert.equal(states[1].callNames.w1?.truncated, undefined)
    assert.deepEqual(states[1].callNames.w1?.derived, { added: 1200, removed: 0 })
    const grepPending = storedArgs(states[3], 'g1')
    assert.equal(grepPending.pattern, longPattern)
    assert.equal(grepPending.include, '*.ts')
    assert.equal(grepPending.truncated, undefined)
    const runPending = storedArgs(states[5], 'rc1')
    assert.equal(runPending.description, longDescription)
    assert.equal(runPending.truncated, undefined)
    def.stateSchema.parse(structuredClone(states[5]))
    assert.deepEqual(state.fileOps.map(o => [o.kind, o.path, o.added, o.removed]), [
      ['write', longPath, 1200, 0],
      ['search', 'src/', 0, 0],
      ['read', 'a.ts', 0, 0],
    ])
    assert.equal(state.fileOps[1].detail, `${longPattern} (*.ts)`)
    assert.equal(state.fileOps[2].program, longDescription)
  })

  test('总长超限时优先保留关键字段，确实截断时带可观察 truncated 标记', () => {
    const pattern = 'P'.repeat(15_000)
    const include = 'I'.repeat(15_000)
    const raw = JSON.stringify({ pattern, path: 'src/', include })
    assert.ok(raw.length > 16_384)
    const { def, state, states } = driveTimeline([
      toolCall(1, { callId: 'g1', name: 'grep', arguments: raw }),
      toolResult(2, { callId: 'g1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    const pending = storedArgs(states[1], 'g1')
    assert.equal(pending.pattern, pattern, '关键字段 pattern 完整保留')
    assert.equal(pending.path, 'src/', '关键字段 path 完整保留')
    assert.equal(pending.truncated, true, '确实截断时投影 argsRaw 显式带标记')
    assert.equal(states[1].callNames.g1?.truncated, true, '宿主拥有的条目也带可信标记')
    assert.ok(typeof pending.include === 'string', '次要字段尽量保留前缀')
    assert.ok((pending.include as string).length < include.length)
    assert.ok(include.startsWith(pending.include as string))
    def.stateSchema.parse(structuredClone(states[1]))
    assert.deepEqual(state.fileOps.map(o => [o.kind, o.path, o.added, o.removed]), [['search', 'src/', 0, 0]])
    assert.ok(state.fileOps[0].detail?.startsWith(pattern) === true)
  })

  test('截断按 code point 切片：不会拆开代理对，也不产生孤立代理字符', () => {
    const path = 'a' + '😀'.repeat(9_000)
    const raw = JSON.stringify({ file_path: path, content: 'x' })
    assert.ok(raw.length > 16_384)
    const { def, state, states } = driveTimeline([
      toolCall(1, { callId: 'w1', name: 'write', arguments: raw }),
      toolResult(2, { callId: 'w1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    const pending = storedArgs(states[1], 'w1')
    assert.equal(pending.truncated, true)
    assert.equal(states[1].callNames.w1?.truncated, true)
    const kept = pending.file_path
    assert.equal(typeof kept, 'string')
    assert.ok((kept as string).length > 0 && (kept as string).length < path.length, '长路径被有界截断')
    assert.equal(hasLoneSurrogate(kept as string), false, '截断结果不含孤立代理字符')
    assert.equal(((kept as string).length - 1) % 2, 0, '切点落在代理对边界（a 前缀之后）')
    assert.ok(path.startsWith(kept as string), '保留原始前缀')
    def.stateSchema.parse(structuredClone(states[1]))
    assertPlainJson(states[1])
    assert.deepEqual(states[1].callNames.w1?.derived, { added: 1, removed: 0 }, '派生增量仍来自完整原始参数')
    assert.deepEqual(state.fileOps.map(o => [o.kind, o.path, o.added, o.removed]), [
      ['write', kept, 1, 0],
    ])
  })

  test('超长 edit 的长路径与增删行数仍正确', () => {
    const longPath = `src/${'e'.repeat(1500)}.ts`
    const raw = JSON.stringify({ file_path: longPath, old_string: manyLines(600, 'old'), new_string: manyLines(800, 'new') })
    assert.ok(raw.length > 16_384)
    const { state, states } = driveTimeline([
      toolCall(1, { callId: 'e1', name: 'edit', arguments: raw }),
      toolResult(2, { callId: 'e1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    const pending = storedArgs(states[1], 'e1')
    assert.equal(pending.file_path, longPath)
    assert.equal(pending.truncated, undefined)
    assert.deepEqual(states[1].callNames.e1?.derived, { added: 800, removed: 600 })
    assert.deepEqual(state.fileOps.map(o => [o.kind, o.tool, o.path, o.added, o.removed]), [
      ['write', 'edit', longPath, 800, 600],
    ])
  })

  test('不同键名的伪造派生元数据（Notes/derived/truncated）同样不被采信', () => {
    const forged = { added: 999, removed: 999 }
    const writeRaw = JSON.stringify({ file_path: 'a.ts', content: 'a\nb', Notes: forged, derived: forged, truncated: true })
    const bigContent = manyLines(1200, 'write')
    const bigRaw = JSON.stringify({ file_path: 'src/forged-notes.ts', content: bigContent, Notes: forged, derived: forged })
    assert.ok(bigRaw.length > 16_384)
    const { state, states } = driveTimeline([
      toolCall(1, { callId: 'w1', name: 'write', arguments: writeRaw }),
      toolResult(2, { callId: 'w1', content: [{ type: 'text', text: 'ok' }] }),
      toolCall(3, { callId: 'w2', name: 'write', arguments: bigRaw }),
      toolResult(4, { callId: 'w2', content: [{ type: 'text', text: 'ok' }] }),
    ])
    assert.equal(states[1].callNames.w1?.argsRaw, writeRaw, '普通小参数原样保留（含模型自带键）')
    assert.equal(states[1].callNames.w1?.derived, undefined)
    assert.equal(states[1].callNames.w1?.truncated, undefined, '小参数里的 truncated 键不会被当作宿主标记')
    const bigPending = storedArgs(states[3], 'w2')
    assert.equal('Notes' in bigPending, false, '投影剥离模型自带键')
    assert.equal('derived' in bigPending, false)
    assert.equal('truncated' in bigPending, false, '未发生字段截断时不带 truncated 标记')
    assert.equal(states[3].callNames.w2?.truncated, undefined)
    assert.deepEqual(states[3].callNames.w2?.derived, { added: 1200, removed: 0 })
    assert.deepEqual(state.fileOps.map(o => [o.path, o.added, o.removed]), [
      ['a.ts', 2, 0],
      ['src/forged-notes.ts', 1200, 0],
    ])
  })

  test('超长 write 仍登记文件操作：路径与行数正确，待配对参数有界合法且不存完整内容', () => {
    const content = manyLines(1200, 'write')
    const raw = JSON.stringify({ file_path: 'src/big-write.ts', content })
    assert.ok(raw.length > 16_384)
    const { def, state, states } = driveTimeline([
      toolCall(1, { callId: 'c1', name: 'write', arguments: raw }),
      toolResult(2, { callId: 'c1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    const pending = storedArgs(states[1], 'c1')
    assert.equal(pending.file_path, 'src/big-write.ts')
    assert.equal('__redlineDerived' in pending, false, '模型可写参数里不再承载宿主派生元数据')
    assert.deepEqual(states[1].callNames.c1?.derived, { added: 1200, removed: 0 }, '派生行增量存放在宿主拥有的字段')
    assert.ok(!JSON.stringify(pending).includes('write 1199'), '完整大内容不进入状态')
    assert.ok(JSON.stringify(states[1]).length < 16_384, '待配对状态体积有界')
    def.stateSchema.parse(structuredClone(states[1]))
    assert.deepEqual(state.fileOps.map(o => [o.kind, o.tool, o.path, o.added, o.removed, o.err]), [
      ['write', 'write', 'src/big-write.ts', 1200, 0, false],
    ])
    assert.equal(state.callNames.c1, undefined, '结果到达后待配对条目被消费')
  })

  test('超长 edit（old+new 合计 >16KB）仍登记文件操作：增删行数正确', () => {
    const oldString = manyLines(600, 'old')
    const newString = manyLines(800, 'new')
    const raw = JSON.stringify({ file_path: 'src/big-edit.ts', old_string: oldString, new_string: newString })
    assert.ok(raw.length > 16_384)
    const { state, states } = driveTimeline([
      toolCall(1, { callId: 'e1', name: 'edit', arguments: raw }),
      toolResult(2, { callId: 'e1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    const pending = storedArgs(states[1], 'e1')
    assert.equal(pending.file_path, 'src/big-edit.ts')
    assert.deepEqual(state.fileOps.map(o => [o.kind, o.tool, o.path, o.added, o.removed]), [
      ['write', 'edit', 'src/big-edit.ts', 800, 600],
    ])
  })

  test('普通大小的 write/edit 保持原行为：原始参数原样保留并登记相同操作', () => {
    const writeRaw = JSON.stringify({ file_path: 'small.ts', content: 'a\nb' })
    const editRaw = JSON.stringify({ file_path: 'small2.ts', old_string: 'x', new_string: 'y\nz' })
    const { state, states } = driveTimeline([
      toolCall(1, { callId: 'w1', name: 'write', arguments: writeRaw }),
      toolResult(2, { callId: 'w1', content: [{ type: 'text', text: 'ok' }] }),
      toolCall(3, { callId: 'e1', name: 'edit', arguments: editRaw }),
      toolResult(4, { callId: 'e1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    assert.equal(states[1].callNames.w1?.argsRaw, writeRaw)
    assert.equal(states[3].callNames.e1?.argsRaw, editRaw)
    assert.equal(states[1].callNames.w1?.derived, undefined, '普通参数无需宿主派生增量')
    assert.equal(states[3].callNames.e1?.derived, undefined, '普通参数无需宿主派生增量')
    assert.deepEqual(state.fileOps.map(o => [o.kind, o.path, o.added, o.removed]), [
      ['write', 'small.ts', 2, 0],
      ['write', 'small2.ts', 2, 1],
    ])
  })

  test('多条超大调用同时待配对时状态体积仍有界、schema 通过且无非法 JSON', () => {
    const events: TimelineEvent[] = [
      toolCall(1, { callId: 'w1', name: 'write', arguments: JSON.stringify({ file_path: 'a.ts', content: manyLines(4000, 'w') }) }),
      toolCall(2, { callId: 'e1', name: 'edit', arguments: JSON.stringify({ file_path: 'b.ts', old_string: manyLines(2000, 'o'), new_string: manyLines(2000, 'n') }) }),
      toolCall(3, { callId: 'r1', name: 'run_code', arguments: JSON.stringify({ description: '批量读取 '.repeat(5000), code: 'x'.repeat(40_000) }) }),
      toolCall(4, { callId: 'b1', name: 'bash', arguments: JSON.stringify({ command: 'ls', pad: 'p'.repeat(40_000) }) }),
    ]
    const { def, states } = driveTimeline(events)
    const last = states[4]
    for (const id of ['w1', 'e1', 'r1']) storedArgs(last, id)
    assert.ok(!('argsRaw' in (last.callNames.b1 ?? {})), '非文件工具的大参数不写入状态')
    def.stateSchema.parse(structuredClone(last))
    assertPlainJson(last)
    const size = JSON.stringify(last).length
    assert.ok(size < 40_000, `三条有界参数的状态体积应远小于原始大参数，实际 ${size}`)
  })

  test('超长 run_code 参数保留有界描述，结果期仍为嵌套操作标注 program', () => {
    const description = '批处理读取 ' + 'd'.repeat(30_000)
    const raw = JSON.stringify({ description, code: 'x'.repeat(40_000) })
    assert.ok(raw.length > 16_384)
    const { state, states } = driveTimeline([
      toolCall(1, { callId: 'rc1', name: 'run_code', arguments: raw }),
      codeDispatch(2, { rootCallId: 'rc1', name: 'read', arguments: { file_path: 'a.ts' } }),
      toolResult(3, { callId: 'rc1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    storedArgs(states[1], 'rc1')
    const pending = storedArgs(states[1], 'rc1')
    assert.equal(pending.truncated, true, '描述被截断时显式标记')
    assert.equal(states[1].callNames.rc1?.truncated, true, '宿主条目带可信截断标记')
    assert.deepEqual(state.fileOps.map(o => [o.kind, o.path, o.parent ?? 0]), [['read', 'a.ts', 3]])
    const program = state.fileOps[0].program
    assert.equal(typeof program, 'string')
    assert.ok(program !== undefined && program.length > 0 && program.length <= 16_384, 'program 必须保留且长度有界')
    assert.ok(description.startsWith(program!), '描述被截断时保留原始前缀')
  })

  test('超限参数仍保留 read 的 limit、search 的 pattern/path/include 与编辑器 command', () => {
    const pad = 'p'.repeat(20_000)
    const readRaw = JSON.stringify({ file_path: 'src/a.ts', limit: 12.9, pad })
    const grepRaw = JSON.stringify({ pattern: 'TODO', path: 'src/', include: '*.ts', pad })
    const viewRaw = JSON.stringify({ command: 'view', path: '/a.ts', pad })
    const globRaw = JSON.stringify({ pattern: '**/*.md', pad })
    const { state } = driveTimeline([
      toolCall(1, { callId: 'r1', name: 'read', arguments: readRaw }),
      toolResult(2, { callId: 'r1', content: [{ type: 'text', text: 'ok' }] }),
      toolCall(3, { callId: 'g1', name: 'grep', arguments: grepRaw }),
      toolResult(4, { callId: 'g1', content: [{ type: 'text', text: 'ok' }] }),
      toolCall(5, { callId: 's1', name: 'str_replace_editor', arguments: viewRaw }),
      toolResult(6, { callId: 's1', content: [{ type: 'text', text: 'ok' }] }),
      toolCall(7, { callId: 'gl1', name: 'glob', arguments: globRaw }),
      toolResult(8, { callId: 'gl1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    assert.deepEqual(state.fileOps.map(o => [o.kind, o.tool, o.path, o.read, o.detail, o.pattern]), [
      ['read', 'read', 'src/a.ts', { count: 12, est: true }, undefined, undefined],
      ['search', 'grep', 'src/', undefined, 'TODO (*.ts)', undefined],
      ['read', 'str_replace_editor', '/a.ts', undefined, undefined, undefined],
      ['search', 'glob', '**/*.md', undefined, undefined, true],
    ])
  })

  test('超限但没有路径的参数不登记操作，状态仍合法有界', () => {
    const raw = JSON.stringify({ content: manyLines(1200, 'x'), pad: 'p'.repeat(20_000) })
    const { def, state, states } = driveTimeline([
      toolCall(1, { callId: 'c1', name: 'write', arguments: raw }),
      toolResult(2, { callId: 'c1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    storedArgs(states[1], 'c1')
    def.stateSchema.parse(structuredClone(states[1]))
    assert.deepEqual(state.fileOps, [])
  })

  test('超长且不可解析的参数不进入状态，不抛错也不产生非法 JSON', () => {
    const broken = '{' + 'x'.repeat(20_000)
    const arrayRaw = JSON.stringify(Array.from({ length: 5000 }, (_, i) => i))
    assert.ok(arrayRaw.length > 16_384)
    const { def, state, states } = driveTimeline([
      toolCall(1, { callId: 'bad1', name: 'read', arguments: broken }),
      toolResult(2, { callId: 'bad1', content: [{ type: 'text', text: 'ok' }] }),
      toolCall(3, { callId: 'bad2', name: 'read', arguments: arrayRaw }),
      toolResult(4, { callId: 'bad2', content: [{ type: 'text', text: 'ok' }] }),
    ])
    assert.ok(!('argsRaw' in (states[1].callNames.bad1 ?? {})), '不可解析的超长参数不写入状态')
    assert.ok(!('argsRaw' in (states[3].callNames.bad2 ?? {})), '非对象的超长参数不写入状态')
    def.stateSchema.parse(structuredClone(state))
    assert.deepEqual(state.fileOps, [])
  })

  test('超长 str_replace_editor 的 create/str_replace 仍保留 command 并登记正确行增量', () => {
    const createRaw = JSON.stringify({ command: 'create', path: '/a.ts', file_text: manyLines(1000, 'f'), pad: 'p'.repeat(20_000) })
    const replaceRaw = JSON.stringify({ command: 'str_replace', path: '/b.ts', old_str: manyLines(300, 'o'), new_str: manyLines(450, 'n'), pad: 'p'.repeat(20_000) })
    assert.ok(createRaw.length > 16_384 && replaceRaw.length > 16_384)
    const { state } = driveTimeline([
      toolCall(1, { callId: 's1', name: 'str_replace_editor', arguments: createRaw }),
      toolResult(2, { callId: 's1', content: [{ type: 'text', text: 'ok' }] }),
      toolCall(3, { callId: 's2', name: 'str_replace_editor', arguments: replaceRaw }),
      toolResult(4, { callId: 's2', content: [{ type: 'text', text: 'ok' }] }),
    ])
    assert.deepEqual(state.fileOps.map(o => [o.kind, o.path, o.added, o.removed]), [
      ['write', '/a.ts', 1000, 0],
      ['write', '/b.ts', 450, 300],
    ])
  })

  test('超限参数的 JSON 转义膨胀仍有界：控制字符字段不产生非法 JSON 且行增量保留', () => {
    const raw = JSON.stringify({
      file_path: '\u0001'.repeat(3000),
      pattern: '\u0002'.repeat(3000),
      include: '\u0003'.repeat(3000),
      command: '\u0004'.repeat(3000),
      content: 'a\nb\nc',
      pad: 'p'.repeat(20_000),
    })
    assert.ok(raw.length > 16_384)
    const { def, state, states } = driveTimeline([
      toolCall(1, { callId: 'w1', name: 'write', arguments: raw }),
      toolResult(2, { callId: 'w1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    const pending = storedArgs(states[1], 'w1')
    assert.equal('__redlineDerived' in pending, false, '模型可写参数里不再承载宿主派生元数据')
    assert.equal(pending.truncated, true, '字段被截断时投影带标记')
    assert.equal(states[1].callNames.w1?.truncated, true, '宿主条目带可信截断标记')
    assert.deepEqual(states[1].callNames.w1?.derived, { added: 3, removed: 0 })
    assert.ok(typeof pending.file_path === 'string' && pending.file_path.length > 0 && pending.file_path.length < 3000)
    assert.equal(hasLoneSurrogate(pending.file_path as string), false)
    def.stateSchema.parse(structuredClone(states[1]))
    assert.deepEqual(state.fileOps.map(o => [o.kind, o.path.length, o.added]), [['write', pending.file_path.length, 3]])
  })

  test('真实小参数里伪造的派生元数据不会覆盖按内容重算的行增量', () => {
    const raw = JSON.stringify({
      file_path: 'a.ts',
      content: 'a\nb',
      __redlineDerived: { truncated: true, added: 999, removed: 999 },
    })
    assert.ok(raw.length <= 16_384)
    const { state, states } = driveTimeline([
      toolCall(1, { callId: 'w1', name: 'write', arguments: raw }),
      toolResult(2, { callId: 'w1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    assert.equal(states[1].callNames.w1?.argsRaw, raw, '普通大小参数原样保留')
    assert.deepEqual(state.fileOps.map(o => [o.kind, o.path, o.added, o.removed]), [['write', 'a.ts', 2, 0]])
  })

  test('run_code 的超长代码但短描述时 program 原样保留', () => {
    const raw = JSON.stringify({ description: 'batch the reads', code: 'x'.repeat(40_000) })
    assert.ok(raw.length > 16_384)
    const { state } = driveTimeline([
      toolCall(1, { callId: 'rc1', name: 'run_code', arguments: raw }),
      codeDispatch(2, { rootCallId: 'rc1', name: 'read', arguments: { file_path: 'a.ts' } }),
      toolResult(3, { callId: 'rc1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    assert.equal(state.fileOps[0].program, 'batch the reads')
  })

  test('str_replace_editor 的 command 占满预算丢掉 file_path 后回落到完整 path 时仍标 truncated', () => {
    // command 完整保留且几乎占满预算（本身未被截断），确保只可能是被丢弃的更靠前
    // file_path 触发记录上的 truncated，而不是 command 分支掩盖别名回落问题。
    const command = 'c'.repeat(16_320)
    const raw = JSON.stringify({ command, file_path: '😀'.repeat(100), path: 'kept.ts' })
    assert.ok(raw.length > 16_384)
    const { def, state, states } = driveTimeline([
      toolCall(1, { callId: 's1', name: 'str_replace_editor', arguments: raw }),
      toolResult(2, { callId: 's1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    const pending = storedArgs(states[1], 's1')
    assert.equal(pending.command, command, 'command 完整保留，未被截断')
    assert.equal('file_path' in pending, false, '首字符放不进剩余预算的 file_path 被舍弃')
    assert.equal(pending.path, 'kept.ts', '后续 path 键完整保留')
    assert.equal(pending.truncated, true, '投影确实发生字段舍弃')
    assert.deepEqual(states[1].callNames.s1?.truncatedFields, ['file_path'])
    assert.equal(states[1].callNames.s1?.truncated, true)
    def.stateSchema.parse(structuredClone(states[1]))
    assert.deepEqual(state.fileOps.map(o => [o.kind, o.tool, o.path, o.truncated]), [
      ['write', 'str_replace_editor', 'kept.ts', true],
    ])
  })

  test('narrowed grep 的 pattern 被舍弃仅 path 保留时目标行与命中行均标 truncated', () => {
    const pattern = 'P'.repeat(20_000)
    const path = 'd'.repeat(16_355)
    const raw = JSON.stringify({ pattern, path })
    assert.ok(raw.length > 16_384)
    const { def, state, states } = driveTimeline([
      toolCall(1, { callId: 'g1', name: 'grep', arguments: raw }),
      toolResult(2, {
        callId: 'g1',
        content: [{ type: 'text', text: 'ok' }],
        meta: { shape: 'matches', truncated: false, total: 1, files: [{ path: 'hit.ts', matches: [{}] }] },
      }),
    ])
    const pending = storedArgs(states[1], 'g1')
    assert.equal(pending.path, path, 'path 完整保留')
    assert.equal('pattern' in pending, false, 'pattern 被舍弃')
    assert.equal(pending.truncated, true)
    assert.deepEqual(states[1].callNames.g1?.truncatedFields, ['pattern'])
    assert.equal(states[1].callNames.g1?.truncated, true)
    def.stateSchema.parse(structuredClone(states[1]))
    assert.equal(state.fileOps.length, 2)
    assert.equal(state.fileOps[0].path, path)
    assert.equal(state.fileOps[0].detail, undefined)
    assert.equal(state.fileOps[0].truncated, true, '目标行缺少本应输出的 pattern detail')
    assert.equal(state.fileOps[1].path, 'hit.ts')
    assert.equal(state.fileOps[1].detail, undefined)
    assert.equal(state.fileOps[1].truncated, true, '命中行同样缺少本应输出的 pattern detail')
  })

  test('narrowed grep 的 pattern 被截成非空前缀时目标行与命中行 detail 为截断前缀且都标 truncated', () => {
    const pattern = 'P'.repeat(20_000)
    const raw = JSON.stringify({ pattern, path: 'src/', include: '*.ts' })
    assert.ok(raw.length > 16_384)
    const { def, state, states } = driveTimeline([
      toolCall(1, { callId: 'g1', name: 'grep', arguments: raw }),
      toolResult(2, {
        callId: 'g1',
        content: [{ type: 'text', text: 'ok' }],
        meta: { shape: 'matches', truncated: false, total: 1, files: [{ path: 'src/a.ts', matches: [{}] }] },
      }),
    ])
    const pending = storedArgs(states[1], 'g1')
    assert.equal(pending.path, 'src/', 'path 完整保留')
    assert.equal(pending.include, '*.ts', 'include 完整保留')
    assert.equal(typeof pending.pattern, 'string')
    const projectedPattern = pending.pattern as string
    assert.ok(projectedPattern.length > 0, 'pattern 被截成非空前缀')
    assert.ok(projectedPattern.length < pattern.length, '前缀长度小于原串')
    assert.ok(pattern.startsWith(projectedPattern), 'projected pattern 是原串前缀')
    assert.equal(pending.truncated, true)
    assert.deepEqual(states[1].callNames.g1?.truncatedFields, ['pattern'], '宿主记录被截断的字段名')
    assert.equal(states[1].callNames.g1?.truncated, true)
    def.stateSchema.parse(structuredClone(states[1]))

    assert.equal(state.fileOps.length, 2)
    const expectedDetail = `${projectedPattern} (*.ts)`
    assert.equal(state.fileOps[0].path, 'src/')
    assert.equal(state.fileOps[0].detail, expectedDetail, '目标行 detail 是截断前缀（含 include 规则）')
    assert.equal(state.fileOps[0].truncated, true, '目标行带 truncated=true')
    assert.equal(state.fileOps[1].path, 'src/a.ts')
    assert.equal(state.fileOps[1].detail, expectedDetail, '命中行 detail 是截断前缀（含 include 规则）')
    assert.equal(state.fileOps[1].truncated, true, '命中行带 truncated=true')
    def.stateSchema.parse(structuredClone(state))
  })
})

/** 模型可写参数里伪造的派生元数据：read/grep/glob 与缺内容字段的 write/edit 不得采信。 */
const FORGED_DERIVED = { truncated: true, added: 999, removed: 999 }

describe('the file-op log — 模型参数不能伪造派生行增量', () => {
  test('read / read_image / grep / glob 的小参数伪造 __redlineDerived 不产生行增量，参数原样保留', () => {
    const readRaw = JSON.stringify({ file_path: 'a.ts', __redlineDerived: FORGED_DERIVED })
    const imageRaw = JSON.stringify({ file_path: 'a.png', __redlineDerived: FORGED_DERIVED })
    const grepRaw = JSON.stringify({ pattern: 'TODO', __redlineDerived: FORGED_DERIVED })
    const globRaw = JSON.stringify({ pattern: '**/*.ts', __redlineDerived: FORGED_DERIVED })
    const { state, states } = driveTimeline([
      toolCall(1, { callId: 'r1', name: 'read', arguments: readRaw }),
      toolResult(2, { callId: 'r1', content: [{ type: 'text', text: 'ok' }] }),
      toolCall(3, { callId: 'ri1', name: 'read_image', arguments: imageRaw }),
      toolResult(4, { callId: 'ri1', content: [{ type: 'text', text: 'ok' }] }),
      toolCall(5, { callId: 'g1', name: 'grep', arguments: grepRaw }),
      toolResult(6, { callId: 'g1', content: [{ type: 'text', text: 'ok' }] }),
      toolCall(7, { callId: 'gl1', name: 'glob', arguments: globRaw }),
      toolResult(8, { callId: 'gl1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    assert.equal(states[1].callNames.r1?.argsRaw, readRaw, '普通大小参数原样保留')
    assert.equal(states[1].callNames.r1?.derived, undefined, '小参数没有宿主派生增量')
    assert.deepEqual(state.fileOps.map(o => [o.tool, o.kind, o.path, o.added, o.removed]), [
      ['read', 'read', 'a.ts', 0, 0],
      ['read_image', 'read', 'a.png', 0, 0],
      ['grep', 'search', 'TODO', 0, 0],
      ['glob', 'search', '**/*.ts', 0, 0],
    ])
  })

  test('缺 content 的 write 与缺 old/new 的 edit / str_replace_editor 伪造不生效', () => {
    const writeRaw = JSON.stringify({ file_path: 'a.ts', __redlineDerived: FORGED_DERIVED })
    const editRaw = JSON.stringify({ file_path: 'b.ts', __redlineDerived: FORGED_DERIVED })
    const createRaw = JSON.stringify({ command: 'create', path: 'c.ts', __redlineDerived: FORGED_DERIVED })
    const replaceRaw = JSON.stringify({ command: 'str_replace', path: 'd.ts', __redlineDerived: FORGED_DERIVED })
    const { state } = driveTimeline([
      toolCall(1, { callId: 'w1', name: 'write', arguments: writeRaw }),
      toolResult(2, { callId: 'w1', content: [{ type: 'text', text: 'ok' }] }),
      toolCall(3, { callId: 'e1', name: 'edit', arguments: editRaw }),
      toolResult(4, { callId: 'e1', content: [{ type: 'text', text: 'ok' }] }),
      toolCall(5, { callId: 's1', name: 'str_replace_editor', arguments: createRaw }),
      toolResult(6, { callId: 's1', content: [{ type: 'text', text: 'ok' }] }),
      toolCall(7, { callId: 's2', name: 'str_replace_editor', arguments: replaceRaw }),
      toolResult(8, { callId: 's2', content: [{ type: 'text', text: 'ok' }] }),
    ])
    assert.deepEqual(state.fileOps.map(o => [o.tool, o.kind, o.path, o.added, o.removed]), [
      ['write', 'write', 'a.ts', 0, 0],
      ['edit', 'write', 'b.ts', 0, 0],
      ['str_replace_editor', 'write', 'c.ts', 0, 0],
      ['str_replace_editor', 'write', 'd.ts', 0, 0],
    ])
  })

  test('tool/ptc-dispatch 路径同样不信任参数里的 __redlineDerived', () => {
    const { state } = driveTimeline([
      toolCall(1, { callId: 'rc1', name: 'run_code', arguments: JSON.stringify({ description: 'batch' }) }),
      codeDispatch(2, { rootCallId: 'rc1', name: 'read', arguments: { file_path: 'a.ts', __redlineDerived: FORGED_DERIVED } }),
      codeDispatch(3, { rootCallId: 'rc1', name: 'grep', arguments: { pattern: 'TODO', __redlineDerived: FORGED_DERIVED } }),
      codeDispatch(4, { rootCallId: 'rc1', name: 'write', arguments: { file_path: 'b.ts', __redlineDerived: FORGED_DERIVED } }),
      codeDispatch(5, { rootCallId: 'rc1', name: 'edit', arguments: { file_path: 'c.ts', __redlineDerived: FORGED_DERIVED } }),
      codeDispatch(6, { rootCallId: 'rc1', name: 'write', arguments: { file_path: 'd.ts', content: 'x\ny' } }),
      toolResult(7, { callId: 'rc1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    assert.deepEqual(state.fileOps.map(o => [o.tool, o.kind, o.path, o.added, o.removed]), [
      ['read', 'read', 'a.ts', 0, 0],
      ['grep', 'search', 'TODO', 0, 0],
      ['write', 'write', 'b.ts', 0, 0],
      ['edit', 'write', 'c.ts', 0, 0],
      ['write', 'write', 'd.ts', 2, 0],
    ])
  })

  test('超长参数里模型自带的 __redlineDerived 被宿主忽略，行增量按完整内容计算', () => {
    const content = manyLines(1200, 'write')
    const raw = JSON.stringify({ file_path: 'src/forged-big.ts', content, __redlineDerived: FORGED_DERIVED })
    assert.ok(raw.length > 16_384)
    const { def, state, states } = driveTimeline([
      toolCall(1, { callId: 'w1', name: 'write', arguments: raw }),
      toolResult(2, { callId: 'w1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    const pending = storedArgs(states[1], 'w1')
    assert.equal('__redlineDerived' in pending, false, '投影后的参数剥离模型自带的保留键')
    assert.deepEqual(states[1].callNames.w1?.derived, { added: 1200, removed: 0 })
    def.stateSchema.parse(structuredClone(states[1]))
    assert.deepEqual(state.fileOps.map(o => [o.kind, o.tool, o.path, o.added, o.removed]), [
      ['write', 'write', 'src/forged-big.ts', 1200, 0],
    ])
  })
})

describe('the file-op log — 截断标记在结果期透传到最终记录（P1）', () => {
  test('截断的 path 在最终 state.fileOps / wire / detail 带 truncated=true；普通与伪造参数不带', () => {
    const longPath = 'a' + '😀'.repeat(9_000)
    const bigRaw = JSON.stringify({ file_path: longPath, content: 'x' })
    const smallRaw = JSON.stringify({ file_path: 'small.ts', content: 'a\nb' })
    const forgedRaw = JSON.stringify({ file_path: 'forged.ts', content: 'a\nb', truncated: true })
    assert.ok(bigRaw.length > 16_384)
    const { def, state, states } = driveTimeline([
      toolCall(1, { callId: 'w1', name: 'write', arguments: bigRaw }),
      toolResult(2, { callId: 'w1', content: [{ type: 'text', text: 'ok' }] }),
      toolCall(3, { callId: 'w2', name: 'write', arguments: smallRaw }),
      toolResult(4, { callId: 'w2', content: [{ type: 'text', text: 'ok' }] }),
      toolCall(5, { callId: 'w3', name: 'write', arguments: forgedRaw }),
      toolResult(6, { callId: 'w3', content: [{ type: 'text', text: 'ok' }] }),
    ])
    assert.equal(states[1].callNames.w1?.truncated, true, '待配对条目带宿主截断标记')
    assert.equal(states[3].callNames.w2?.truncated, undefined, '普通小参数没有宿主截断标记')
    assert.equal(states[5].callNames.w3?.truncated, undefined, '模型伪造的 truncated 不成为宿主标记')
    assert.equal(states[3].callNames.w2?.argsRaw, smallRaw, '普通小参数原样保留')
    assert.equal(states[5].callNames.w3?.argsRaw, forgedRaw, '含伪造键的小参数仍原样保留')

    const [bigOp, smallOp, forgedOp] = state.fileOps
    assert.equal(bigOp.truncated, true, '结果期的最终记录带 truncated=true')
    assert.ok(longPath.startsWith(bigOp.path) && bigOp.path.length < longPath.length, '路径确为截断前缀')
    assert.equal('truncated' in smallOp, false, '普通记录不带 truncated 字段')
    assert.equal('truncated' in forgedOp, false, '模型伪造的 truncated 不落到最终记录')

    def.stateSchema.parse(structuredClone(state))
    const detail = buildTimelineDetail(state, resolveBounds({}))
    assert.equal(detail.fileOps?.[0].truncated, true, 'detail 透传截断标记')
    assert.notEqual(detail.fileOps?.[0], state.fileOps[0], 'detail 仍是分离副本')
    assert.equal('truncated' in (detail.fileOps?.[1] ?? {}), false)
    const inline = timelineDef({}, false)
    const full = inline.wire.view(state)
    assert.equal(full.fileOps?.[0].truncated, true, 'inline wire 透传截断标记')
    assert.equal('truncated' in (full.fileOps?.[1] ?? {}), false)
    assert.equal(inline.wire.viewSchema.safeParse(full).success, true, 'wire schema 接受该字段')
  })

  test('截断的 detail（grep pattern/include）在最终记录带 truncated=true', () => {
    const pattern = 'P'.repeat(15_000)
    const include = 'I'.repeat(15_000)
    const raw = JSON.stringify({ pattern, path: 'src/', include })
    assert.ok(raw.length > 16_384)
    const { def, state, states } = driveTimeline([
      toolCall(1, { callId: 'g1', name: 'grep', arguments: raw }),
      toolResult(2, { callId: 'g1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    assert.equal(states[1].callNames.g1?.truncated, true)
    const op = state.fileOps[0]
    assert.equal(op.truncated, true, 'detail 被截断时最终记录带 truncated=true')
    assert.equal(op.path, 'src/')
    assert.ok(op.detail?.startsWith(pattern) === true, 'pattern 完整保留在 detail 中')
    assert.ok(op.detail?.includes('(III') === true, '被截断的 include 仍贡献前缀')
    assert.ok((op.detail as string).length < `${pattern} (${include})`.length)

    def.stateSchema.parse(structuredClone(state))
    const detail = buildTimelineDetail(state, resolveBounds({}))
    assert.equal(detail.fileOps?.[0].truncated, true, 'detail 透传截断标记')
    const inline = timelineDef({}, false)
    const full = inline.wire.view(state)
    assert.equal(full.fileOps?.[0].truncated, true, 'inline wire 透传截断标记')
    assert.equal(inline.wire.viewSchema.safeParse(full).success, true)
  })

  test('截断的 program（run_code description）在嵌套操作记录带 truncated=true', () => {
    const description = '批处理读取 ' + 'd'.repeat(30_000)
    const raw = JSON.stringify({ description, code: 'x'.repeat(40_000) })
    assert.ok(raw.length > 16_384)
    const { def, state, states } = driveTimeline([
      toolCall(1, { callId: 'rc1', name: 'run_code', arguments: raw }),
      codeDispatch(2, { rootCallId: 'rc1', name: 'read', arguments: { file_path: 'a.ts' } }),
      toolResult(3, { callId: 'rc1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    assert.equal(states[1].callNames.rc1?.truncated, true)
    const op = state.fileOps[0]
    assert.equal(op.truncated, true, 'program 被截断时嵌套操作记录带 truncated=true')
    assert.equal(typeof op.program, 'string')
    assert.ok(op.program !== undefined && op.program.length > 0 && op.program.length < description.length)
    assert.ok(description.startsWith(op.program), 'program 是原始描述的安全前缀')

    def.stateSchema.parse(structuredClone(state))
    const detail = buildTimelineDetail(state, resolveBounds({}))
    assert.equal(detail.fileOps?.[0].truncated, true, 'detail 透传截断标记')
    const inline = timelineDef({}, false)
    const full = inline.wire.view(state)
    assert.equal(full.fileOps?.[0].truncated, true, 'inline wire 透传截断标记')
    assert.equal(inline.wire.viewSchema.safeParse(full).success, true)
  })

  test('模型在超长参数里伪造的 truncated 被投影剥离，最终记录不带标记', () => {
    const bigRaw = JSON.stringify({ file_path: 'b.ts', content: manyLines(1200, 'w'), truncated: true })
    assert.ok(bigRaw.length > 16_384)
    const { def, state, states } = driveTimeline([
      toolCall(1, { callId: 'w2', name: 'write', arguments: bigRaw }),
      toolResult(2, { callId: 'w2', content: [{ type: 'text', text: 'ok' }] }),
    ])
    const pending = storedArgs(states[1], 'w2')
    assert.equal('truncated' in pending, false, '未发生字段截断时投影不带模型自带的 truncated')
    assert.equal(states[1].callNames.w2?.truncated, undefined)
    assert.equal('truncated' in state.fileOps[0], false, '最终记录不带伪造标记')
    def.stateSchema.parse(structuredClone(state))
  })
})

describe('the file-op log — 按工具字段与贪心预算（P2-1）', () => {
  test('grep 的无关 command 不挤占关键字段：可容纳的 path+pattern 完整保留且不标截断', () => {
    const pattern = 'P'.repeat(6000)
    const path = 'd'.repeat(5000)
    const raw = JSON.stringify({ pattern, path, command: 'c'.repeat(50_000), include: '*.ts' })
    assert.ok(raw.length > 16_384)
    const { def, state, states } = driveTimeline([
      toolCall(1, { callId: 'g1', name: 'grep', arguments: raw }),
      toolResult(2, { callId: 'g1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    const pending = storedArgs(states[1], 'g1')
    assert.equal(pending.pattern, pattern, 'pattern 完整保留')
    assert.equal(pending.path, path, 'path 完整保留')
    assert.equal(pending.include, '*.ts')
    assert.equal('command' in pending, false, 'grep 不保留无关 command')
    assert.equal(states[1].callNames.g1?.truncated, undefined)
    const op = state.fileOps[0]
    assert.equal(op.path, path)
    assert.equal(op.detail, `${pattern} (*.ts)`)
    assert.equal('truncated' in op, false)
    def.stateSchema.parse(structuredClone(state))
  })

  test('write 的无关 pattern 不占预算：长 file_path 可完整容纳且不标截断', () => {
    const path = `src/${'w'.repeat(12_000)}.ts`
    const raw = JSON.stringify({ file_path: path, content: 'x', pattern: 'p'.repeat(50_000) })
    assert.ok(raw.length > 16_384)
    const { def, state, states } = driveTimeline([
      toolCall(1, { callId: 'w1', name: 'write', arguments: raw }),
      toolResult(2, { callId: 'w1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    const pending = storedArgs(states[1], 'w1')
    assert.equal(pending.file_path, path)
    assert.equal('pattern' in pending, false, 'write 不保留无关 pattern')
    assert.equal(states[1].callNames.w1?.truncated, undefined)
    assert.equal(state.fileOps[0].path, path)
    assert.equal('truncated' in state.fileOps[0], false)
    def.stateSchema.parse(structuredClone(state))
  })

  test('grep path 10000 + pattern 15000 超限：按优先级完整保留 pattern，path 截断并标 truncated', () => {
    const pattern = 'P'.repeat(15_000)
    const path = 'd'.repeat(10_000)
    const raw = JSON.stringify({ pattern, path })
    assert.ok(raw.length > 16_384)
    const { def, state, states } = driveTimeline([
      toolCall(1, { callId: 'g1', name: 'grep', arguments: raw }),
      toolResult(2, { callId: 'g1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    const pending = storedArgs(states[1], 'g1')
    assert.equal(pending.pattern, pattern, 'pattern 可容纳，必须完整保留')
    assert.equal(typeof pending.path, 'string')
    assert.ok((pending.path as string).length > 0 && (pending.path as string).length < path.length)
    assert.ok(path.startsWith(pending.path as string))
    assert.equal(pending.truncated, true)
    assert.equal(states[1].callNames.g1?.truncated, true)
    const op = state.fileOps[0]
    assert.equal(op.truncated, true, 'path 被截断时最终记录带 truncated=true')
    assert.equal(op.path, pending.path)
    assert.equal(op.detail, pattern, 'detail 来自完整 pattern')
    def.stateSchema.parse(structuredClone(state))
    const detail = buildTimelineDetail(state, resolveBounds({}))
    assert.equal(detail.fileOps?.[0].truncated, true)
    const inline = timelineDef({}, false)
    const full = inline.wire.view(state)
    assert.equal(full.fileOps?.[0].truncated, true)
    assert.equal(inline.wire.viewSchema.safeParse(full).success, true)
  })
})

describe('the file-op log — 无 path 搜索的截断守卫（review-fold-r7 P2）', () => {
  for (const tool of ['grep', 'glob'] as const) {
    const completeMeta = tool === 'grep'
      ? { shape: 'matches', truncated: false, total: 1, files: [{ path: 'hit.ts', matches: [{}] }] }
      : { shape: 'paths', truncated: false, total: 1, paths: ['hit.ts'] }

    test(`无 path 的 ${tool}：pattern 被截成前缀时目标行 path 为前缀且带 truncated，命中行 detail 为前缀且带 truncated`, () => {
      const pattern = 'P'.repeat(20_000)
      const raw = JSON.stringify({ pattern })
      assert.ok(raw.length > 16_384)
      const { def, state, states } = driveTimeline([
        toolCall(1, { callId: 's1', name: tool, arguments: raw }),
        toolResult(2, { callId: 's1', content: [{ type: 'text', text: 'ok' }], meta: completeMeta }),
      ])
      const pending = storedArgs(states[1], 's1')
      assert.equal('path' in pending, false, '调用参数没有 path')
      assert.equal(typeof pending.pattern, 'string')
      const projectedPattern = pending.pattern as string
      assert.ok(projectedPattern.length > 0, 'pattern 被截成非空前缀')
      assert.ok(projectedPattern.length < pattern.length, '前缀长度小于原串')
      assert.ok(pattern.startsWith(projectedPattern), 'projected pattern 是原串前缀')
      assert.equal(pending.truncated, true)
      assert.deepEqual(states[1].callNames.s1?.truncatedFields, ['pattern'], '宿主记录被截断的字段名')
      assert.equal(states[1].callNames.s1?.truncated, true)
      def.stateSchema.parse(structuredClone(states[1]))
      assert.equal(state.fileOps.length, 2)
      const [target, hit] = state.fileOps
      assert.equal(target.kind, 'search')
      assert.equal(target.tool, tool)
      assert.equal(target.path, projectedPattern, '目标行 path 是截断前缀')
      assert.equal(target.pattern, true)
      assert.equal(target.detail, undefined, '非 narrowed 不输出 detail')
      assert.equal(target.truncated, true, '目标行 pattern 被截断必须标 truncated')
      assert.equal(hit.path, 'hit.ts')
      assert.equal(hit.detail, projectedPattern, '命中行 detail 是截断前缀')
      assert.equal(hit.truncated, true, '命中行 detail 被截断必须标 truncated')
      def.stateSchema.parse(structuredClone(state))
    })

    test(`无 path 的 ${tool}：pattern 完整、include 被截断时目标行不标 truncated，命中行 detail 含 include 前缀且标 truncated`, () => {
      const include = 'I'.repeat(20_000)
      const raw = JSON.stringify({ pattern: 'TODO', include })
      assert.ok(raw.length > 16_384)
      const { def, state, states } = driveTimeline([
        toolCall(1, { callId: 's1', name: tool, arguments: raw }),
        toolResult(2, { callId: 's1', content: [{ type: 'text', text: 'ok' }], meta: completeMeta }),
      ])
      const pending = storedArgs(states[1], 's1')
      assert.equal('path' in pending, false, '调用参数没有 path')
      assert.equal(pending.pattern, 'TODO', 'pattern 完整保留')
      assert.equal(typeof pending.include, 'string')
      const projectedInclude = pending.include as string
      assert.ok(projectedInclude.length > 0, 'include 被截成非空前缀')
      assert.ok(projectedInclude.length < include.length, '前缀长度小于原串')
      assert.ok(include.startsWith(projectedInclude), 'projected include 是原串前缀')
      assert.equal(pending.truncated, true)
      assert.deepEqual(states[1].callNames.s1?.truncatedFields, ['include'], '宿主记录被截断的字段名')
      assert.equal(states[1].callNames.s1?.truncated, true)
      def.stateSchema.parse(structuredClone(states[1]))
      assert.equal(state.fileOps.length, 2)
      const [target, hit] = state.fileOps
      assert.equal(target.kind, 'search')
      assert.equal(target.tool, tool)
      assert.equal(target.path, 'TODO')
      assert.equal(target.pattern, true)
      assert.equal(target.detail, undefined, '非 narrowed 不输出 detail')
      assert.equal('truncated' in target, false, '目标行不因未输出的 include 被截断而误标 truncated')
      assert.equal(hit.path, 'hit.ts')
      assert.equal(hit.detail, `TODO (${projectedInclude})`, '命中行 detail 保留 include 截断前缀')
      assert.ok(hit.detail?.includes(projectedInclude) === true, '命中行 detail 含 include 前缀')
      assert.equal(hit.truncated, true, '命中行 detail 的 include 被截断必须标 truncated')
      def.stateSchema.parse(structuredClone(state))
    })
  }
})

describe('the file-op log — 原型链工具名（P2-2）', () => {
  test('constructor / __proto__ / toString / hasOwnProperty 不产生文件操作、不保存参数、schema 通过', () => {
    const raw = JSON.stringify({ file_path: 'a.ts', pad: 'p'.repeat(20_000) })
    const tools = ['constructor', '__proto__', 'toString', 'hasOwnProperty']
    const events: TimelineEvent[] = []
    tools.forEach((tool, i) => {
      events.push(toolCall(i * 2 + 1, { callId: `p${i}`, name: tool, arguments: raw }))
      events.push(toolResult(i * 2 + 2, { callId: `p${i}`, content: [{ type: 'text', text: 'ok' }] }))
    })
    const { def, state, states } = driveTimeline(events)
    tools.forEach((tool, i) => {
      const pending = states[i * 2 + 1].callNames[`p${i}`]
      assert.equal(pending?.name, tool)
      assert.equal('argsRaw' in (pending ?? {}), false, `${tool}: 不保存 argsRaw`)
    })
    assert.deepEqual(state.fileOps, [], '原型链工具名不产生文件操作')
    def.stateSchema.parse(structuredClone(state))
    const inline = timelineDef({}, false)
    const full = inline.wire.view(state)
    assert.equal(inline.wire.viewSchema.safeParse(full).success, true, 'wire schema 通过')
  })
})

describe('the timing totals — 原型链工具名（P2-1）', () => {
  const call = (seq: number, callId: string, name: string, time: number): TimelineEvent => ({
    type: 'tool/call', seq, time, data: { callId, name, arguments: '{}' },
  })

  test('__proto__ 作为唯一 toolResult：统计为自有键、不污染原型、state/wire schema 通过且解析后保留', () => {
    const { def, state } = driveTimeline([
      call(1, 'p1', '__proto__', 1_000),
      toolResult(2, { callId: 'p1', content: [{ type: 'text', text: 'ok' }], time: 4_000 }),
    ])
    const tools = state.timing?.tools ?? {}
    assert.equal(Object.hasOwn(tools, '__proto__'), true, '__proto__ 必须是计时表的自有键')
    assert.deepEqual(Object.getOwnPropertyDescriptor(tools, '__proto__')?.value, { calls: 1, ms: 3_000 })
    assert.equal(Object.keys(tools).length, 1)
    assert.equal(Object.getPrototypeOf(tools), Object.prototype, '计时表原型保持 Object.prototype')
    assert.equal(Object.hasOwn(Object.prototype, 'calls'), false, 'Object.prototype 不被写入 calls')
    assert.equal(Object.hasOwn(Object.prototype, 'ms'), false, 'Object.prototype 不被写入 ms')
    assert.equal(state.timing?.toolCalls, 1)
    assert.equal(state.timing?.toolsMs, 3_000)

    // 持久化 schema 校验通过，且解析结果仍保留 __proto__ 自有统计行。
    const restored = def.stateSchema.parse(structuredClone(state)) as TimelineState
    assert.deepEqual(Object.getOwnPropertyDescriptor(restored.timing?.tools ?? {}, '__proto__')?.value, { calls: 1, ms: 3_000 })

    const fullDef = timelineDef({}, false)
    const full = fullDef.wire.view(state)
    assert.equal(fullDef.wire.viewSchema.safeParse(full).success, true, 'inline wire schema 通过')
    assert.deepEqual(Object.getOwnPropertyDescriptor(full.timing?.tools ?? {}, '__proto__')?.value, { calls: 1, ms: 3_000 })
    const parsedFull = fullDef.wire.viewSchema.parse(full) as { timing?: { tools?: Record<string, unknown> } }
    assert.deepEqual(
      Object.getOwnPropertyDescriptor(parsedFull.timing?.tools ?? {}, '__proto__')?.value,
      { calls: 1, ms: 3_000 },
      'wire schema 解析结果保留 __proto__ 统计行',
    )

    const headDef = timelineDef({}, true)
    const head = headDef.wire.view(state)
    assert.equal(headDef.wire.viewSchema.safeParse(head).success, true, 'slim/head wire schema 通过')
    assert.deepEqual(Object.getOwnPropertyDescriptor(head.timing?.tools ?? {}, '__proto__')?.value, { calls: 1, ms: 3_000 })
  })

  test('__proto__ 作为最后一个 toolResult 且重复出现（前面有 constructor/bash）：普通工具与 __proto__ 统计都正确', () => {
    const { def, state } = driveTimeline([
      call(1, 'c1', 'constructor', 0),
      toolResult(2, { callId: 'c1', content: [{ type: 'text', text: 'ok' }], time: 1_000 }),
      call(3, 'b1', 'bash', 2_000),
      toolResult(4, { callId: 'b1', content: [{ type: 'text', text: 'ok' }], time: 4_500 }),
      call(5, 'p1', '__proto__', 5_000),
      toolResult(6, { callId: 'p1', content: [{ type: 'text', text: 'ok' }], time: 9_000 }),
      call(7, 'p2', '__proto__', 10_000),
      toolResult(8, { callId: 'p2', content: [{ type: 'text', text: 'ok' }], time: 12_000 }),
    ])
    const tools = state.timing?.tools ?? {}
    assert.deepEqual(tools.constructor, { calls: 1, ms: 1_000 })
    assert.deepEqual(tools.bash, { calls: 1, ms: 2_500 })
    assert.equal(Object.hasOwn(tools, '__proto__'), true)
    assert.deepEqual(Object.getOwnPropertyDescriptor(tools, '__proto__')?.value, { calls: 2, ms: 6_000 })
    assert.deepEqual(Object.keys(tools), ['constructor', 'bash', '__proto__'])
    assert.equal(Object.getPrototypeOf(tools), Object.prototype)
    assert.equal(Object.hasOwn(Object.prototype, 'calls'), false)
    assert.equal(Object.hasOwn(Object.prototype, 'ms'), false)
    assert.equal(state.timing?.toolCalls, 4)
    assert.equal(state.timing?.toolsMs, 9_500)
    def.stateSchema.parse(structuredClone(state))
    for (const slim of [false, true]) {
      const d = timelineDef({}, slim)
      const view = d.wire.view(state)
      assert.equal(d.wire.viewSchema.safeParse(view).success, true)
      assert.deepEqual(view.timing?.tools?.bash, { calls: 1, ms: 2_500 })
      assert.deepEqual(Object.getOwnPropertyDescriptor(view.timing?.tools ?? {}, '__proto__')?.value, { calls: 2, ms: 6_000 })
    }
  })

  test('16 名上限淘汰并复制计时表时，__proto__ 以自有键保留在淘汰后的记录里', () => {
    const events: TimelineEvent[] = []
    let seq = 1
    // 15 个普通工具各 5s，第 16 个 __proto__ 7s（不是最小值，淘汰时必须被复制保留）。
    for (let i = 0; i < 15; i++) {
      events.push(call(seq++, `c${i}`, `t${i}`, 0))
      events.push(toolResult(seq++, { callId: `c${i}`, content: [{ type: 'text', text: 'ok' }], time: 5_000 }))
    }
    events.push(call(seq++, 'cp', '__proto__', 0))
    events.push(toolResult(seq++, { callId: 'cp', content: [{ type: 'text', text: 'ok' }], time: 7_000 }))
    // 第 17 个 6s 挤掉一个 5s 普通工具，触发 kept 副本重建。
    events.push(call(seq++, 'cx', 'tx', 0))
    events.push(toolResult(seq++, { callId: 'cx', content: [{ type: 'text', text: 'ok' }], time: 6_000 }))
    const { def, state } = driveTimeline(events)
    const tools = state.timing?.tools ?? {}
    assert.equal(Object.keys(tools).length, 16)
    assert.equal(Object.hasOwn(tools, '__proto__'), true, '淘汰副本保留 __proto__ 自有键')
    assert.deepEqual(Object.getOwnPropertyDescriptor(tools, '__proto__')?.value, { calls: 1, ms: 7_000 })
    assert.deepEqual(tools.tx, { calls: 1, ms: 6_000 })
    assert.equal(Object.getPrototypeOf(tools), Object.prototype)
    def.stateSchema.parse(structuredClone(state))
    const d = timelineDef({}, false)
    const view = d.wire.view(state)
    assert.equal(d.wire.viewSchema.safeParse(view).success, true)
  })
})

describe('the file-op log — 别名路径键的截断语义（P2-2）', () => {
  test('file_path 完整而 filePath 被截时，记录 path 来自完整 file_path 且不标 truncated', () => {
    const path = 'src/kept.ts'
    const raw = JSON.stringify({ file_path: path, filePath: 'x'.repeat(30_000), content: 'a\nb' })
    assert.ok(raw.length > 16_384)
    const { def, state, states } = driveTimeline([
      toolCall(1, { callId: 'w1', name: 'write', arguments: raw }),
      toolResult(2, { callId: 'w1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    const pending = storedArgs(states[1], 'w1')
    assert.equal(pending.file_path, path, '实际路径键完整保留')
    assert.equal(typeof pending.filePath, 'string')
    assert.ok((pending.filePath as string).length < 30_000, '未被使用的别名键被截断')
    assert.equal(pending.truncated, true, '投影文本仍标出有字段被截断')
    assert.equal(states[1].callNames.w1?.truncated, true)
    assert.equal(states[1].callNames.w1?.truncatedFields?.includes('filePath'), true, '宿主记录被截断的字段名')
    const op = state.fileOps[0]
    assert.equal(op.path, path)
    assert.equal(op.added, 2)
    assert.equal(op.removed, 0)
    assert.equal('truncated' in op, false, '实际输出 path 完整，记录不标 truncated')
    def.stateSchema.parse(structuredClone(state))
    const inline = timelineDef({}, false)
    const full = inline.wire.view(state)
    assert.equal('truncated' in (full.fileOps?.[0] ?? {}), false)
    assert.equal(inline.wire.viewSchema.safeParse(full).success, true)
  })

  test('实际选中的 filePath 被截断时，记录的 path 是截断前缀并带 truncated=true', () => {
    const path = 'x'.repeat(30_000)
    const raw = JSON.stringify({ filePath: path, content: 'a' })
    assert.ok(raw.length > 16_384)
    const { def, state, states } = driveTimeline([
      toolCall(1, { callId: 'w1', name: 'write', arguments: raw }),
      toolResult(2, { callId: 'w1', content: [{ type: 'text', text: 'ok' }] }),
    ])
    const op = state.fileOps[0]
    assert.equal(states[1].callNames.w1?.truncated, true)
    assert.equal(states[1].callNames.w1?.truncatedFields?.includes('filePath'), true)
    assert.ok(op.path.length > 0 && op.path.length < path.length)
    assert.ok(path.startsWith(op.path))
    assert.equal(op.truncated, true)
    def.stateSchema.parse(structuredClone(state))
    const inline = timelineDef({}, false)
    const full = inline.wire.view(state)
    assert.equal(full.fileOps?.[0].truncated, true)
    assert.equal(inline.wire.viewSchema.safeParse(full).success, true)
  })
})
