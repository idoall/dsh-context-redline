import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import { notesExcerptOf, notesSnapshot, planEvidence, type EvidencePiece } from '../../src/host/goal-supervisor/evidence'

function piece(path: string, text: string, kind: 'tracked' | 'untracked' = 'tracked'): EvidencePiece {
  return { path, text, kind, totalBytes: Buffer.byteLength(text, 'utf8') }
}

const limits = {
  total: 12_000,
  trackedShare: 1,
  floor: 800,
  cap: 6000,
  priorityText: 'config.rs 支持 v90；cargo test ≥136',
}

describe('goal-supervisor evidence plan', () => {
  test('a large README cannot starve the file the acceptance names', () => {
    // The R5 shape: README sorts first and its diff alone is bigger than the old
    // whole budget, so the old prefix clip hid `config.rs` for six evaluations.
    const pieces = [
      piece('x9-sim/README.md', 'R'.repeat(10_488)),
      piece('x9-sim/src/engine.rs', 'E'.repeat(9311)),
      piece('x9-sim/src/config.rs', 'V90_SIZING_PROFILE'.repeat(400)),
    ]
    const plan = planEvidence(pieces, limits)
    assert.ok(plan.text.includes('V90_SIZING_PROFILE'), '验收点名的文件必须真的进入摘要')
    assert.ok(plan.text.includes('x9-sim/src/config.rs'))
    assert.ok(plan.truncated.some(item => item.path === 'x9-sim/src/config.rs'), '被截断要显式报出')
    assert.ok(plan.truncated.some(item => item.path === 'x9-sim/README.md'))
    assert.equal(plan.omitted.length, 0, '预算够给每个文件一个 floor 时不应整份丢弃')
  })

  test('a file that receives no budget is reported as omitted, not silently dropped', () => {
    const pieces = [
      piece('a.ts', 'A'.repeat(2000)),
      piece('b.ts', 'B'.repeat(2000)),
      piece('c.ts', 'C'.repeat(2000)),
    ]
    const plan = planEvidence(pieces, { ...limits, total: 900, floor: 0, cap: 1000 })
    assert.ok(plan.omitted.length > 0, '预算不足时必须报出被省略的文件')
    assert.ok(plan.text.length > 0)
    const shown = pieces.filter(item => plan.text.includes(item.text.slice(0, 20))).length
    assert.ok(shown < pieces.length)
  })

  test('an empty pool hands its share to the pool that has files', () => {
    // trackedShare 0.7 would cap a tracked-only plan at 8400 of 12000; without
    // redistribution two 5000 B files could not both be shown in full.
    const plan = planEvidence([piece('src/a.ts', 'A'.repeat(5000)), piece('src/b.ts', 'B'.repeat(5000))], {
      ...limits,
      trackedShare: 0.7,
    })
    assert.ok(plan.text.includes('A'.repeat(5000)), '空池的预算要回收')
    assert.ok(plan.text.includes('B'.repeat(5000)), '空池的预算要回收')
    assert.equal(plan.truncated.length, 0)
  })

  test('the header carries the total size so a clipped section reads as clipped', () => {
    const plan = planEvidence([piece('src/big.ts', 'X'.repeat(10_000))], limits)
    assert.ok(/src\/big\.ts \(tracked, 10000 B, shown \d+ B\)/.test(plan.text), plan.text.slice(0, 200))
  })
})

describe('goal-supervisor notes excerpt', () => {
  const notes = [
    '# T1 · 落盘',
    '## 验收',
    '- 文件存在',
    '',
    '## 关键证据（评估器先读；逐字）',
    'KEY_EVIDENCE_LINE',
    '',
    '## 完成声明',
    'DECLARATION_PAYLOAD',
  ].join('\n')

  test('the snapshot finds the last declaration section', () => {
    const snapshot = notesSnapshot(notes)
    assert.ok(snapshot.declaration?.includes('DECLARATION_PAYLOAD'))
    assert.ok(snapshot.declarationHash !== '')
    assert.ok(snapshot.notesHash !== '')
  })

  test('the excerpt carries the declaration even when evidence sits on top', () => {
    const excerpt = notesExcerptOf(notes)
    assert.ok(excerpt.text.includes('DECLARATION_PAYLOAD'), '声明必须进摘要')
    assert.ok(excerpt.text.includes('# T1 · 落盘'), '头部摘要要保留标题')
  })

  test('editing above the declaration keeps its hash and changes the notes hash', () => {
    const before = notesSnapshot(notes)
    const edited = notes.replace('## 验收', '## 验收\n- 新增一行插入在顶部')
    const after = notesSnapshot(edited)
    assert.equal(after.declarationHash, before.declarationHash, '顶部插入不得改变声明段哈希')
    assert.notEqual(after.notesHash, before.notesHash, '整体内容变化要被看见')
  })

  test('a declaration repeated with new text counts as a changed declaration', () => {
    const before = notesSnapshot(notes)
    const after = notesSnapshot(`${notes}\n追加结论`)
    assert.notEqual(after.declarationHash, before.declarationHash)
  })

  test('notes without a declaration fall back to head plus tail', () => {
    const long = `${'H'.repeat(1200)}${'T'.repeat(3000)}`
    const excerpt = notesExcerptOf(long)
    assert.ok(excerpt.text.includes('H'.repeat(200)))
    assert.ok(excerpt.text.includes('T'.repeat(200)))
    assert.ok(excerpt.snapshot.declaration === null)
  })
})
