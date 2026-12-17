// The shared file-op parser (src/shared/fileOps.ts): the ONE per-call
// assembly consumed by the host fold and the client's inline-generation
// fallback alike. Pins the whole producer matrix: the six built-ins, the
// Anthropic-style editor, the search meta attribution (complete / truncated
// / malformed / args-less), the read window vs the limit estimate, the
// pattern-target fallback, and the zero-ops degradations.

import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { compactCallArgs, kindOfCall, kindOfTool, opBearingTool, opsOfCall, parseCallArgs, rawArgsNeeded } from '../../src/shared/fileOps'

/** The tool/result presentation meta of a grep with the complete by-file match groups. */
function grepMeta(files: Record<string, number>): unknown {
  return {
    shape: 'matches',
    truncated: false,
    total: Object.values(files).reduce((a, b) => a + b, 0),
    files: Object.entries(files).map(([path, n]) => ({
      path,
      matches: Array.from({ length: n }, (_, i) => ({ line: i + 1, text: 'x' })),
    })),
  }
}

const at = (seq: number): number => 1_700_000_000_000 + seq

describe('opsOfCall — one op per settled call', () => {
  test('a read with the result meta window books the exact range', () => {
    const ops = opsOfCall({
      seq: 7, time: at(7), tool: 'read',
      argsRaw: JSON.stringify({ file_path: 'src/a.ts', offset: 10, limit: 50 }),
      meta: { path: 'src/a.ts', offset: 10, lines: [{ number: 10 }, { number: 11 }], totalLines: 99 },
    })
    assert.deepEqual(ops, [{
      seq: 7, time: at(7), tool: 'read', kind: 'read', err: false,
      added: 0, removed: 0, path: 'src/a.ts',
      read: { start: 10, count: 2 },
    }])
  })

  test('a read without meta falls back to the limit estimate; unbounded reads name no footprint', () => {
    const [est] = opsOfCall({ seq: 1, tool: 'read', argsRaw: JSON.stringify({ file_path: 'a.ts', limit: 12.9 }) })
    assert.deepEqual(est.read, { count: 12, est: true })
    const [unbounded] = opsOfCall({ seq: 1, tool: 'read', argsRaw: JSON.stringify({ file_path: 'a.ts' }) })
    assert.equal(unbounded.read, undefined)
  })

  test('an edit books the old/new line delta; a write books its content', () => {
    const [edit] = opsOfCall({
      seq: 1, tool: 'edit',
      argsRaw: JSON.stringify({ file_path: 'a.ts', old_string: 'x\ny', new_string: 'z' }),
    })
    assert.deepEqual([edit.added, edit.removed], [1, 2])
    const [write] = opsOfCall({ seq: 2, tool: 'write', argsRaw: JSON.stringify({ file_path: 'b.ts', content: 'a\nb\n' }) })
    assert.deepEqual([write.added, write.removed], [2, 0])
    assert.equal(write.kind, 'write')
  })

  test('str_replace_editor: view reads, the other commands write their shapes', () => {
    const [view] = opsOfCall({ seq: 1, tool: 'str_replace_editor', argsRaw: JSON.stringify({ command: 'view', path: '/a.ts' }) })
    assert.equal(view.kind, 'read')
    const [rep] = opsOfCall({ seq: 2, tool: 'str_replace_editor', argsRaw: JSON.stringify({ command: 'str_replace', path: '/a.ts', old_str: 'x', new_str: 'y\nz' }) })
    assert.deepEqual([rep.kind, rep.added, rep.removed], ['write', 2, 1])
    const [ins] = opsOfCall({ seq: 3, tool: 'str_replace_editor', argsRaw: JSON.stringify({ command: 'insert', path: '/a.ts', new_str: 'q' }) })
    assert.deepEqual([ins.added, ins.removed], [1, 0])
    const [create] = opsOfCall({ seq: 4, tool: 'str_replace_editor', argsRaw: JSON.stringify({ command: 'create', path: '/a.ts', file_text: 'q' }) })
    assert.deepEqual([create.added, create.removed], [1, 0])
    // An unknown command writes zero lines but still rows (with its error flag).
    const [odd] = opsOfCall({ seq: 5, tool: 'str_replace_editor', argsRaw: JSON.stringify({ command: 'undo_edit', path: '/a.ts' }), err: true })
    assert.deepEqual([odd.kind, odd.added, odd.removed, odd.err], ['write', 0, 0, true])
  })

  test('a narrowed search rows the path with the pattern detail', () => {
    const [op] = opsOfCall({
      seq: 3, tool: 'grep',
      argsRaw: JSON.stringify({ pattern: 'TODO', path: 'src/', include: '*.ts' }),
    })
    assert.deepEqual([op.kind, op.path, op.detail, op.pattern], ['search', 'src/', 'TODO (*.ts)', undefined])
  })

  test('a pathless search rows the pattern itself, marked as a pattern', () => {
    const [op] = opsOfCall({ seq: 1, tool: 'glob', argsRaw: JSON.stringify({ pattern: '**/*.md' }) })
    assert.deepEqual([op.path, op.pattern, op.detail], ['**/*.md', true, undefined])
  })

  test('the complete matches meta attributes the searched target AND one op per hit file', () => {
    const ops = opsOfCall({
      seq: 5, tool: 'grep',
      argsRaw: JSON.stringify({ pattern: 'TODO' }),
      meta: grepMeta({ 'a.ts': 3, 'b.ts': 1 }),
    })
    // The searched path/pattern rows first (here the workspace-wide pattern),
    // then each hit file with its count.
    assert.deepEqual(ops.map(o => [o.path, o.hits]), [['TODO', undefined], ['a.ts', 3], ['b.ts', 1]])
    assert.equal(ops[0].pattern, true, 'the pathless target rows as the pattern')
    assert.ok(ops.slice(1).every(o => o.detail === 'TODO'), 'the pattern detail rides each hit op')
    assert.ok(ops.slice(1).every(o => o.pattern === undefined))
  })

  test('the complete paths meta attributes the target plus the hits without counts', () => {
    const ops = opsOfCall({
      seq: 1, tool: 'glob',
      argsRaw: JSON.stringify({ pattern: '*.ts' }),
      meta: { shape: 'paths', truncated: false, total: 2, paths: ['a.ts', 'b.ts'] },
    })
    assert.deepEqual(ops.map(o => o.path), ['*.ts', 'a.ts', 'b.ts'])
    assert.ok(ops.every(o => o.hits === undefined))
  })

  test('a narrowed search rows the searched directory AND each hit file', () => {
    const ops = opsOfCall({
      seq: 1, tool: 'grep',
      argsRaw: JSON.stringify({ pattern: 'TODO', path: 'src/', include: '*.ts' }),
      meta: grepMeta({ 'src/a.ts': 2, 'src/b.ts': 1 }),
    })
    // The searched directory rows first with the pattern detail, then the hits.
    assert.deepEqual(ops.map(o => [o.path, o.hits ?? 0]), [['src/', 0], ['src/a.ts', 2], ['src/b.ts', 1]])
    assert.equal(ops[0].detail, 'TODO (*.ts)')
    assert.equal(ops[0].pattern, undefined, 'a real path is not a pattern row')
  })

  test('a single-file search does not double-row the target (it IS the matched file)', () => {
    const ops = opsOfCall({
      seq: 1, tool: 'grep',
      argsRaw: JSON.stringify({ pattern: 'TODO', path: 'src/a.ts' }),
      meta: grepMeta({ 'src/a.ts': 2 }),
    })
    assert.deepEqual(ops.map(o => o.path), ['src/a.ts'], 'one row, with its hit count')
    assert.equal(ops[0].hits, 2)
    assert.equal(ops[0].detail, 'TODO')
  })

  test('a truncated or malformed meta falls back to the call target', () => {
    const capped = opsOfCall({
      seq: 1, tool: 'grep',
      argsRaw: JSON.stringify({ pattern: 'TODO', path: 'src/' }),
      meta: { shape: 'matches', truncated: true, files: [{ path: 'a.ts', matches: [{}] }] },
    })
    assert.deepEqual(capped.map(o => o.path), ['src/'])
    const junk = opsOfCall({
      seq: 1, tool: 'grep',
      argsRaw: JSON.stringify({ pattern: 'TODO', path: 'src/' }),
      meta: { shape: 'matches', truncated: false, files: [{ path: 42 }, null] },
    })
    assert.deepEqual(junk.map(o => o.path), ['src/'], 'a meta whose entries are all junk falls back')
    // An empty complete list attributes nothing — the call target rows instead.
    const empty = opsOfCall({
      seq: 1, tool: 'glob',
      argsRaw: JSON.stringify({ pattern: '*.ts', path: 'src/' }),
      meta: { shape: 'paths', truncated: false, total: 0, paths: [] },
    })
    assert.deepEqual(empty.map(o => o.path), ['src/'])
  })

  test('the meta attribution works even when the call arguments failed to parse', () => {
    const ops = opsOfCall({ seq: 1, tool: 'grep', argsRaw: '{broken', meta: grepMeta({ 'a.ts': 2 }) })
    assert.deepEqual(ops.map(o => [o.path, o.hits]), [['a.ts', 2]])
    assert.ok(ops.every(o => o.detail === undefined), 'no parsed args — no detail line')
  })

  test('zero-ops degradations: non-file tools, unparseable args, and pathless targets', () => {
    assert.deepEqual(opsOfCall({ seq: 1, tool: 'bash', argsRaw: JSON.stringify({ command: 'ls' }) }), [])
    assert.deepEqual(opsOfCall({ seq: 1, tool: 'read', argsRaw: 'not json' }), [])
    assert.deepEqual(opsOfCall({ seq: 1, tool: 'read', argsRaw: JSON.stringify({ no_path: true }) }), [])
    assert.deepEqual(opsOfCall({ seq: 1, tool: 'read', argsRaw: JSON.stringify(['not-a-record']) }), [])
    assert.deepEqual(opsOfCall({ seq: 1, tool: 'read' }), [], 'no args at all')
    assert.deepEqual(opsOfCall({ seq: 1, tool: 'str_replace_editor' }), [], 'the editor without args writes nothing listable')
  })

  test('the stamps ride along: err/time/gone/parent/program', () => {
    const [op] = opsOfCall({
      seq: 9, time: at(9), tool: 'write',
      argsRaw: JSON.stringify({ file_path: 'a.ts', content: 'x' }),
      err: true, gone: 40, parent: 33, program: 'fix the bug',
    })
    assert.deepEqual([op.err, op.time, op.gone, op.parent, op.program], [true, at(9), 40, 33, 'fix the bug'])
  })
})

describe('parseCallArgs', () => {
  test('parses raw JSON records; everything else is null', () => {
    assert.deepEqual(parseCallArgs('{"a":1}'), { a: 1 })
    assert.equal(parseCallArgs('[1]'), null)
    assert.equal(parseCallArgs('"s"'), null)
    assert.equal(parseCallArgs('{broken'), null)
    assert.equal(parseCallArgs(''), null)
    assert.equal(parseCallArgs(undefined), null)
    assert.equal(parseCallArgs(42), null)
    assert.equal(parseCallArgs(null), null)
  })
})

describe('工具名查找不命中原型链（P2-2）', () => {
  test('constructor / __proto__ / toString 等原型属性名不是文件工具', () => {
    for (const tool of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
      assert.equal(kindOfTool(tool), null, `${tool}: kindOfTool 应为 null`)
      assert.equal(kindOfCall(tool, { file_path: 'a.ts' }), null, `${tool}: kindOfCall 应为 null`)
      assert.equal(opBearingTool(tool), false, `${tool}: 不应被当作可产生文件操作的工具`)
      assert.equal(rawArgsNeeded(tool), false, `${tool}: 不需要保留参数`)
      assert.deepEqual(
        opsOfCall({ seq: 1, tool, argsRaw: JSON.stringify({ file_path: 'a.ts' }) }),
        [],
        `${tool}: 不应产生任何文件操作`,
      )
      assert.equal(
        compactCallArgs(tool, JSON.stringify({ file_path: 'a.ts', pad: 'x'.repeat(20_000) })),
        undefined,
        `${tool}: compactCallArgs 不应输出投影参数`,
      )
      assert.equal(
        compactCallArgs(tool, JSON.stringify({ file_path: 'a.ts' })),
        undefined,
        `${tool}: 小参数下 compactCallArgs 也不应输出参数`,
      )
    }
  })

  test('合法工具的行为不变', () => {
    assert.equal(kindOfTool('read'), 'read')
    assert.equal(kindOfTool('read_image'), 'read')
    assert.equal(kindOfTool('write'), 'write')
    assert.equal(kindOfTool('edit'), 'write')
    assert.equal(kindOfTool('grep'), 'search')
    assert.equal(kindOfTool('glob'), 'search')
    assert.equal(kindOfTool('bash'), null)
    assert.equal(kindOfTool('str_replace_editor'), null, '编辑器的用途随 command 变化')
    assert.equal(kindOfCall('str_replace_editor', { command: 'view', path: 'a.ts' }), 'read')
    assert.equal(kindOfCall('str_replace_editor', { command: 'create', path: 'a.ts' }), 'write')
    assert.equal(opBearingTool('str_replace_editor'), true)
    assert.equal(opBearingTool('run_code'), false)
    assert.equal(rawArgsNeeded('run_code'), true)
    assert.equal(opBearingTool('constructor'), false)
  })
})

describe('opsOfCall 的宿主截断标记（P1）', () => {
  test('只有调用方传入的 truncated=true 才落到记录上', () => {
    const [truncated] = opsOfCall({
      seq: 1, tool: 'write',
      argsRaw: JSON.stringify({ file_path: 'a.ts', content: 'x' }),
      truncated: true,
    })
    assert.equal(truncated.truncated, true, '宿主截断标记透传到记录')

    const [normal] = opsOfCall({ seq: 2, tool: 'write', argsRaw: JSON.stringify({ file_path: 'a.ts', content: 'x' }) })
    assert.equal('truncated' in normal, false, '普通记录不带 truncated 字段')

    // 模型在 argsRaw 里伪造 truncated 不生效：只有宿主入参才算数。
    const [forged] = opsOfCall({
      seq: 3, tool: 'write',
      argsRaw: JSON.stringify({ file_path: 'a.ts', content: 'x', truncated: true }),
    })
    assert.equal('truncated' in forged, false, 'argsRaw 里的 truncated 键不被采信')

    // 非布尔 true 的宿主入参也不生效（严格只认 true）。
    const [notTrue] = opsOfCall({
      seq: 4, tool: 'write',
      argsRaw: JSON.stringify({ file_path: 'a.ts', content: 'x' }),
      truncated: 'true' as never,
    })
    assert.equal('truncated' in notTrue, false, '只有严格的 true 才算宿主截断标记')
  })

  test('搜索的多行记录同样携带宿主截断标记', () => {
    const ops = opsOfCall({
      seq: 5, tool: 'grep',
      argsRaw: JSON.stringify({ pattern: 'TODO', path: 'src/' }),
      meta: { shape: 'matches', truncated: false, total: 2, files: [{ path: 'src/a.ts', matches: [{}, {}] }] },
      truncated: true,
    })
    assert.ok(ops.length > 1)
    assert.ok(ops.every(o => o.truncated === true), '目标行与命中文件行都带标记')
  })
})

describe('compactCallArgs — 按工具字段与贪心预算（P2-1）', () => {
  const MAX = 16_384

  function projected(result: ReturnType<typeof compactCallArgs>): Record<string, unknown> {
    assert.ok(result !== undefined, '应返回投影结果')
    assert.ok(result.argsRaw.length <= MAX, `投影长度必须有界，实际 ${result.argsRaw.length}`)
    const parsed: unknown = JSON.parse(result.argsRaw)
    assert.ok(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed), '投影必须是合法 JSON 对象')
    return parsed as Record<string, unknown>
  }

  test('grep 的无关 command 不进入投影也不挤占关键字段', () => {
    const pattern = 'P'.repeat(6000)
    const path = 'd'.repeat(5000)
    const raw = JSON.stringify({ pattern, path, command: 'c'.repeat(50_000), include: '*.ts' })
    assert.ok(raw.length > MAX)
    const result = compactCallArgs('grep', raw)
    const pending = projected(result)
    assert.equal(pending.pattern, pattern, 'pattern 完整保留')
    assert.equal(pending.path, path, 'path 完整保留')
    assert.equal(pending.include, '*.ts')
    assert.equal('command' in pending, false, 'grep 不保留无关的 command')
    assert.equal(result?.truncated, undefined, '没有字段被截断时不标 truncated')
  })

  test('grep 的 path+pattern 可容纳时完整保留', () => {
    const pattern = 'P'.repeat(8000)
    const path = 'd'.repeat(6000)
    const raw = JSON.stringify({ pattern, path, pad: 'x'.repeat(20_000) })
    assert.ok(raw.length > MAX)
    const result = compactCallArgs('grep', raw)
    const pending = projected(result)
    assert.equal(pending.pattern, pattern)
    assert.equal(pending.path, path)
    assert.equal(result?.truncated, undefined)
  })

  test('长单字段可完整容纳时不被截断', () => {
    const path = `src/${'a'.repeat(12_000)}.ts`
    const raw = JSON.stringify({ file_path: path, content: 'x'.repeat(30_000) })
    assert.ok(raw.length > MAX)
    const result = compactCallArgs('write', raw)
    const pending = projected(result)
    assert.equal(pending.file_path, path, '12KB 的 file_path 本可完整容纳')
    assert.equal(result?.truncated, undefined)
  })

  test('grep path 10000 + pattern 15000 超限：按优先级完整保留 pattern，path 按剩余预算截断', () => {
    const pattern = 'P'.repeat(15_000)
    const path = 'd'.repeat(10_000)
    const raw = JSON.stringify({ pattern, path })
    assert.ok(raw.length > MAX)
    const result = compactCallArgs('grep', raw)
    const pending = projected(result)
    assert.equal(pending.pattern, pattern, '关键字段 pattern 可容纳，必须完整保留')
    assert.equal(typeof pending.path, 'string')
    assert.ok((pending.path as string).length > 0 && (pending.path as string).length < path.length, 'path 按剩余预算截断')
    assert.ok(path.startsWith(pending.path as string), '截断保留原始前缀')
    assert.equal(pending.truncated, true, '发生截断时投影 JSON 带标记')
    assert.equal(result?.truncated, true, '宿主投影结果带截断标记')
  })

  test('超限时先完整保留能放下的关键字段，再按剩余预算截断次要字段', () => {
    const pattern = 'P'.repeat(5000)
    const path = 'd'.repeat(5000)
    const include = 'I'.repeat(10_000)
    const raw = JSON.stringify({ pattern, path, include })
    assert.ok(raw.length > MAX)
    const result = compactCallArgs('grep', raw)
    const pending = projected(result)
    assert.equal(pending.pattern, pattern)
    assert.equal(pending.path, path)
    assert.equal(typeof pending.include, 'string')
    assert.ok((pending.include as string).length > 0 && (pending.include as string).length < include.length)
    assert.ok(include.startsWith(pending.include as string))
    assert.equal(result?.truncated, true)
  })

  test('关键字段放不下时，仍能完整放下的次要字段先完整保留，剩余预算给关键字段截断', () => {
    const pattern = 'P'.repeat(15_000)
    const path = 'd'.repeat(10_000)
    const include = '*.ts'
    const raw = JSON.stringify({ pattern, path, include })
    assert.ok(raw.length > MAX)
    const result = compactCallArgs('grep', raw)
    const pending = projected(result)
    assert.equal(pending.pattern, pattern, '能完整放下的关键字段完整保留')
    assert.equal(pending.include, include, '能完整放下的小次要字段也完整保留')
    assert.equal(typeof pending.path, 'string')
    assert.ok((pending.path as string).length > 0 && (pending.path as string).length < path.length)
    assert.ok(path.startsWith(pending.path as string))
    assert.equal(result?.truncated, true)
  })

  test('write 的无关 pattern 不占预算也不进入投影', () => {
    const path = `src/${'w'.repeat(12_000)}.ts`
    const raw = JSON.stringify({ file_path: path, content: 'x', pattern: 'p'.repeat(50_000) })
    assert.ok(raw.length > MAX)
    const result = compactCallArgs('write', raw)
    const pending = projected(result)
    assert.equal(pending.file_path, path, '长 file_path 完整保留')
    assert.equal('pattern' in pending, false, 'write 不保留无关的 pattern')
    assert.equal(result?.truncated, undefined)
  })

  test('普通小参数原样返回', () => {
    const raw = JSON.stringify({ file_path: 'a.ts', content: 'x', pattern: 'p' })
    assert.deepEqual(compactCallArgs('write', raw), { argsRaw: raw })
  })

  test('前一字段预算为 0 时用 continue 跳过后继续分配，后续字段仍按剩余预算截断', () => {
    // str_replace_editor 的 command 先完整占满预算：file_path 的剩余编码长度只剩 1
    // （emoji 需要 4），它必须被舍弃；filePath 键名短 1 个字符、预算够写两个 ASCII，
    // 不能被前一个字段的 break 连带跳过。
    const command = 'c'.repeat(16337)
    const raw = JSON.stringify({ command, file_path: '😀'.repeat(100), filePath: 'B'.repeat(100) })
    assert.ok(raw.length > MAX)
    const result = compactCallArgs('str_replace_editor', raw)
    const pending = projected(result)
    assert.equal(pending.command, command, '能完整放下的关键字段保留')
    assert.equal('file_path' in pending, false, '首字符放不进预算的字段被舍弃')
    assert.equal(pending.filePath, 'BB', '后续字段仍使用剩余预算并被正确截断')
    assert.equal(pending.truncated, true)
    assert.equal(result?.truncated, true)
  })

  test('前一字段连空字段预算都不够（maxEncoded<=2）时也继续尝试后续更短键名字段', () => {
    const command = 'c'.repeat(16341)
    const raw = JSON.stringify({ command, file_path: '😀'.repeat(100), path: 'P'.repeat(100) })
    assert.ok(raw.length > MAX)
    const result = compactCallArgs('str_replace_editor', raw)
    const pending = projected(result)
    assert.equal(pending.command, command)
    assert.equal('file_path' in pending, false, '没有预算的 file_path 被舍弃')
    assert.equal(pending.path, 'PP', '更短的 path 键仍能用剩余预算并被正确截断')
    assert.equal(pending.truncated, true)
    assert.equal(result?.truncated, true)
  })
})

describe('FileOpRecord.truncated — 只标实际用于输出的字段（P2-2）', () => {
  test('别名路径键 filePath 被截但记录实际用完整 file_path 时不标 truncated', () => {
    const [op] = opsOfCall({
      seq: 1, tool: 'write',
      argsRaw: JSON.stringify({ file_path: 'src/kept.ts', filePath: 'x'.repeat(100), content: 'a\nb' }),
      truncated: true,
      truncatedFields: ['filePath'],
    })
    assert.equal(op.path, 'src/kept.ts')
    assert.equal(op.added, 2)
    assert.equal('truncated' in op, false, '实际输出字段未被截断，记录不带 truncated')
  })

  test('实际选中的 filePath 被截断时记录标 truncated', () => {
    const [op] = opsOfCall({
      seq: 1, tool: 'write',
      argsRaw: JSON.stringify({ filePath: 'xxxx', content: 'a' }),
      truncated: true,
      truncatedFields: ['filePath'],
    })
    assert.equal(op.path, 'xxxx')
    assert.equal(op.truncated, true)
  })

  test('搜索命中文件行的 path 来自结果 meta：仅 args.path 被截时只标目标行，不误标命中行', () => {
    const ops = opsOfCall({
      seq: 1, tool: 'grep',
      argsRaw: JSON.stringify({ pattern: 'TODO', path: 'dddd' }),
      meta: { shape: 'matches', truncated: false, total: 1, files: [{ path: 'a.ts', matches: [{}] }] },
      truncated: true,
      truncatedFields: ['path'],
    })
    assert.equal(ops.length, 2)
    assert.equal(ops[0].path, 'dddd')
    assert.equal(ops[0].truncated, true, '目标行 path 来自被截断的 args.path')
    assert.equal(ops[1].path, 'a.ts')
    assert.equal(ops[1].detail, 'TODO')
    assert.equal('truncated' in ops[1], false, '命中行 path 来自 meta、detail 完整，不标 truncated')
  })

  test('更靠前的路径键被舍弃导致选中键后移（filePath）时记录标 truncated', () => {
    const [op] = opsOfCall({
      seq: 1, tool: 'write',
      argsRaw: JSON.stringify({ filePath: 'kept.ts' }),
      derived: { added: 2, removed: 1 },
      truncated: true,
      truncatedFields: ['file_path'],
    })
    assert.equal(op.path, 'kept.ts')
    assert.equal(op.kind, 'write')
    assert.deepEqual([op.added, op.removed], [2, 1], '内容被投影丢弃时仍采用宿主派生行增量')
    assert.equal(op.truncated, true, '被丢弃的更靠前 file_path 曾决定选中键，记录必须标 truncated')
  })

  test('file_path/filePath 都被舍弃后回落到 path 时记录标 truncated', () => {
    const [op] = opsOfCall({
      seq: 1, tool: 'edit',
      argsRaw: JSON.stringify({ path: 'fallback.ts' }),
      derived: { added: 3, removed: 4 },
      truncated: true,
      truncatedFields: ['file_path', 'filePath'],
    })
    assert.equal(op.path, 'fallback.ts')
    assert.deepEqual([op.added, op.removed], [3, 4])
    assert.equal(op.truncated, true, '更靠前的两个路径键都被舍弃，不能悄悄换目标却标 complete')
  })

  test('无 narrowing path 的搜索：被舍弃的 path 使目标行标 truncated，命中行不因 path 误标', () => {
    const ops = opsOfCall({
      seq: 1, tool: 'grep',
      argsRaw: JSON.stringify({ pattern: 'TODO' }),
      meta: grepMeta({ 'a.ts': 1 }),
      truncated: true,
      truncatedFields: ['path'],
    })
    assert.equal(ops.length, 2)
    assert.equal(ops[0].path, 'TODO')
    assert.equal(ops[0].pattern, true)
    assert.equal(ops[0].truncated, true, '原 args.path 被舍弃后目标行从目录回落到 pattern')
    assert.equal(ops[1].path, 'a.ts')
    assert.equal(ops[1].detail, 'TODO')
    assert.equal('truncated' in ops[1], false, '命中行 path/detail 不依赖 args.path')
  })

  test('narrowed search 的 pattern 被截断至空/舍弃（仅 path 保留）时目标行与命中行均标 truncated', () => {
    const ops = opsOfCall({
      seq: 1, tool: 'grep',
      argsRaw: JSON.stringify({ path: 'src/' }),
      meta: grepMeta({ 'src/a.ts': 1 }),
      truncated: true,
      truncatedFields: ['pattern'],
    })
    assert.equal(ops.length, 2)
    assert.equal(ops[0].path, 'src/')
    assert.equal(ops[0].detail, undefined)
    assert.equal(ops[0].truncated, true, '目标行缺少本应输出的 pattern detail')
    assert.equal(ops[1].path, 'src/a.ts')
    assert.equal(ops[1].detail, undefined)
    assert.equal(ops[1].truncated, true, '命中行同样缺少本应输出的 pattern detail')
  })

  test('pattern 非空但 include 被舍弃成空时目标行与命中行仍标 truncated', () => {
    const ops = opsOfCall({
      seq: 1, tool: 'grep',
      argsRaw: JSON.stringify({ pattern: 'TODO', path: 'src/' }),
      meta: grepMeta({ 'src/a.ts': 1 }),
      truncated: true,
      truncatedFields: ['include'],
    })
    assert.equal(ops.length, 2)
    assert.equal(ops[0].path, 'src/')
    assert.equal(ops[0].detail, 'TODO')
    assert.equal(ops[0].truncated, true, '目标行 detail 的 include 被舍弃')
    assert.equal(ops[1].detail, 'TODO')
    assert.equal(ops[1].truncated, true, '命中行 detail 的 include 被舍弃')
  })

  test('str_replace_editor 的 command 被舍弃时记录标 truncated（用途可能受影响）', () => {
    const [op] = opsOfCall({
      seq: 1, tool: 'str_replace_editor',
      argsRaw: JSON.stringify({ path: '/a.ts' }),
      truncated: true,
      truncatedFields: ['command'],
    })
    assert.equal(op.kind, 'write')
    assert.equal(op.path, '/a.ts')
    assert.equal(op.truncated, true, 'command 被舍弃，记录不能声称完整')
  })
})

describe('搜索命中行的 truncated 判定只检查 detail 实际来源字段（P3）', () => {
  test('pattern 缺失或为空 + include 被截断：目标行与命中行都不标 truncated', () => {
    const argsCases = [
      { path: 'src/', include: 'I'.repeat(20_000) },
      { pattern: '', path: 'src/', include: 'I'.repeat(20_000) },
    ]
    for (const args of argsCases) {
      const raw = JSON.stringify(args)
      assert.ok(raw.length > 16_384)
      const compacted = compactCallArgs('grep', raw)
      assert.ok(compacted !== undefined)
      assert.equal(compacted.truncated, true)
      assert.deepEqual(compacted.truncatedFields, ['include'], '只有 include 被截断')
      const ops = opsOfCall({
        seq: 1, tool: 'grep',
        argsRaw: compacted.argsRaw,
        meta: grepMeta({ 'src/a.ts': 1 }),
        truncated: compacted.truncated,
        truncatedFields: compacted.truncatedFields,
      })
      assert.equal(ops.length, 2)
      assert.equal(ops[0].path, 'src/')
      assert.equal('truncated' in ops[0], false, '目标行 detail 不存在（pattern 为空/缺失），不标 truncated')
      assert.equal(ops[1].path, 'src/a.ts')
      assert.equal(ops[1].detail, undefined)
      assert.equal('truncated' in ops[1], false, '命中行实际输出与完整参数一致，不标 truncated')
    }
  })

  test('pattern 非空 + include 被截断：目标行与完整 meta 命中行都标 truncated', () => {
    const raw = JSON.stringify({ pattern: 'TODO', path: 'src/', include: 'I'.repeat(20_000) })
    assert.ok(raw.length > 16_384)
    const compacted = compactCallArgs('grep', raw)
    assert.ok(compacted !== undefined)
    assert.deepEqual(compacted.truncatedFields, ['include'])
    const ops = opsOfCall({
      seq: 1, tool: 'grep',
      argsRaw: compacted.argsRaw,
      meta: grepMeta({ 'src/a.ts': 1 }),
      truncated: compacted.truncated,
      truncatedFields: compacted.truncatedFields,
    })
    assert.equal(ops.length, 2)
    assert.equal(ops[0].path, 'src/')
    assert.ok(ops[0].detail?.startsWith('TODO (I') === true)
    assert.equal(ops[0].truncated, true, '目标行 detail 的 include 被截断')
    assert.equal(ops[1].path, 'src/a.ts')
    assert.ok(ops[1].detail?.startsWith('TODO (I') === true)
    assert.equal(ops[1].truncated, true, '命中行 detail 的 include 被截断')
  })
})

describe('搜索 pattern 截成非空前缀时的截断守卫（review-fold-r6 P2）', () => {
  test('pattern 超过总预算被截成非空前缀：投影保留前缀，目标行与命中行都标 truncated', () => {
    const pattern = 'P'.repeat(20_000)
    const raw = JSON.stringify({ pattern, path: 'src/', include: '*.ts' })
    assert.ok(raw.length > 16_384)
    const compacted = compactCallArgs('grep', raw)
    assert.ok(compacted !== undefined, '应返回投影结果')
    assert.equal(compacted.truncated, true, '确实发生截断')
    assert.deepEqual(compacted.truncatedFields, ['pattern'], '只有 pattern 被截断')
    const pending = JSON.parse(compacted.argsRaw) as Record<string, unknown>
    assert.equal(typeof pending.pattern, 'string')
    const projectedPattern = pending.pattern as string
    assert.ok(projectedPattern.length > 0, 'pattern 被截成非空前缀')
    assert.ok(projectedPattern.length < pattern.length, '前缀长度小于原串')
    assert.ok(pattern.startsWith(projectedPattern), 'projected pattern 是原串前缀')
    assert.equal(pending.path, 'src/', 'path 完整保留')
    assert.equal(pending.include, '*.ts', 'include 完整保留')
    assert.equal(pending.truncated, true, '投影 JSON 带宿主截断标记')
    assert.ok(compacted.argsRaw.length <= 16_384, '投影长度有界')

    const ops = opsOfCall({
      seq: 1, tool: 'grep',
      argsRaw: compacted.argsRaw,
      meta: grepMeta({ 'src/a.ts': 1 }),
      truncated: compacted.truncated,
      truncatedFields: compacted.truncatedFields,
    })
    assert.equal(ops.length, 2)
    const expectedDetail = `${projectedPattern} (*.ts)`
    assert.equal(ops[0].path, 'src/')
    assert.equal(ops[0].detail, expectedDetail, '目标行 detail 是截断前缀（含 include 规则）')
    assert.equal(ops[0].truncated, true, '目标行带 truncated=true')
    assert.equal(ops[1].path, 'src/a.ts')
    assert.equal(ops[1].detail, expectedDetail, '命中行 detail 是截断前缀（含 include 规则）')
    assert.equal(ops[1].truncated, true, '命中行带 truncated=true')
  })
})

describe('无 path 搜索的截断守卫（review-fold-r7 P2）', () => {
  const tools = ['grep', 'glob'] as const
  /** 完整列表 meta：grep 按文件分组命中，glob 直接列路径，二者都让目标行与命中行同时出现。 */
  function completeMeta(tool: 'grep' | 'glob'): unknown {
    return tool === 'grep'
      ? grepMeta({ 'hit.ts': 1 })
      : { shape: 'paths', truncated: false, total: 1, paths: ['hit.ts'] }
  }

  for (const tool of tools) {
    test(`无 path 的 ${tool}：pattern 被截成前缀时目标行 path 为前缀且带 truncated，命中行 detail 为前缀且带 truncated`, () => {
      const pattern = 'P'.repeat(20_000)
      const raw = JSON.stringify({ pattern })
      assert.ok(raw.length > 16_384)
      const compacted = compactCallArgs(tool, raw)
      assert.ok(compacted !== undefined, '应返回投影结果')
      assert.equal(compacted.truncated, true, '确实发生截断')
      assert.deepEqual(compacted.truncatedFields, ['pattern'], '只有 pattern 被截断')
      const pending = JSON.parse(compacted.argsRaw) as Record<string, unknown>
      assert.equal('path' in pending, false, '调用参数没有 path（非 narrowed 分支）')
      assert.equal(typeof pending.pattern, 'string')
      const projectedPattern = pending.pattern as string
      assert.ok(projectedPattern.length > 0, 'pattern 被截成非空前缀')
      assert.ok(projectedPattern.length < pattern.length, '前缀长度小于原串')
      assert.ok(pattern.startsWith(projectedPattern), 'projected pattern 是原串前缀')
      assert.equal(pending.truncated, true, '投影 JSON 带宿主截断标记')
      assert.ok(compacted.argsRaw.length <= 16_384, '投影长度有界')
      const ops = opsOfCall({
        seq: 1, tool,
        argsRaw: compacted.argsRaw,
        meta: completeMeta(tool),
        truncated: compacted.truncated,
        truncatedFields: compacted.truncatedFields,
      })
      assert.equal(ops.length, 2)
      assert.equal(ops[0].path, projectedPattern, '目标行 path 是截断前缀')
      assert.equal(ops[0].path, pending.pattern)
      assert.equal(ops[0].pattern, true, '无 path 的目标行以 pattern 为 target')
      assert.equal(ops[0].detail, undefined, '非 narrowed 不输出 detail')
      assert.equal(ops[0].truncated, true, '目标行 pattern 被截断必须标 truncated')
      assert.equal(ops[1].path, 'hit.ts')
      assert.equal(ops[1].detail, projectedPattern, '命中行 detail 是截断前缀')
      assert.equal(ops[1].truncated, true, '命中行 detail 被截断必须标 truncated')
    })

    test(`无 path 的 ${tool}：pattern 完整、include 被截断时目标行不标 truncated，命中行 detail 含 include 前缀且标 truncated`, () => {
      const include = 'I'.repeat(20_000)
      const raw = JSON.stringify({ pattern: 'TODO', include })
      assert.ok(raw.length > 16_384)
      const compacted = compactCallArgs(tool, raw)
      assert.ok(compacted !== undefined, '应返回投影结果')
      assert.equal(compacted.truncated, true, '确实发生截断')
      assert.deepEqual(compacted.truncatedFields, ['include'], '只有 include 被截断')
      const pending = JSON.parse(compacted.argsRaw) as Record<string, unknown>
      assert.equal('path' in pending, false, '调用参数没有 path（非 narrowed 分支）')
      assert.equal(pending.pattern, 'TODO', 'pattern 完整保留')
      assert.equal(typeof pending.include, 'string')
      const projectedInclude = pending.include as string
      assert.ok(projectedInclude.length > 0, 'include 被截成非空前缀')
      assert.ok(projectedInclude.length < include.length, '前缀长度小于原串')
      assert.ok(include.startsWith(projectedInclude), 'projected include 是原串前缀')
      assert.equal(pending.truncated, true, '投影 JSON 带宿主截断标记')
      assert.ok(compacted.argsRaw.length <= 16_384, '投影长度有界')
      const ops = opsOfCall({
        seq: 1, tool,
        argsRaw: compacted.argsRaw,
        meta: completeMeta(tool),
        truncated: compacted.truncated,
        truncatedFields: compacted.truncatedFields,
      })
      assert.equal(ops.length, 2)
      assert.equal(ops[0].path, 'TODO')
      assert.equal(ops[0].pattern, true)
      assert.equal(ops[0].detail, undefined, '非 narrowed 不输出 detail')
      assert.equal('truncated' in ops[0], false, '目标行不因未输出的 include 被截断而误标 truncated')
      assert.equal(ops[1].path, 'hit.ts')
      assert.equal(ops[1].detail, `TODO (${projectedInclude})`, '命中行 detail 保留 include 截断前缀')
      assert.ok(ops[1].detail?.includes(projectedInclude) === true, '命中行 detail 含 include 前缀')
      assert.equal(ops[1].truncated, true, '命中行 detail 的 include 被截断必须标 truncated')
    })
  }
})
