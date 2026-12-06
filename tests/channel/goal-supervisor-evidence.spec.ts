import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'vitest'
import { NOTES_TEMPLATE_MARKER, mergeCandidatePaths, notesExcerptOf, notesSnapshot, planEvidence, type EvidencePiece } from '../../src/host/goal-supervisor/evidence'
import { materialOf } from '../../src/host/goal-supervisor/milestone'
import { GuardStore } from '../../src/host/goal-supervisor/store'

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

  test('named source files outrank named docs/evidence even when docs sort earlier alphabetically', () => {
    // T9 real-run regression: `docs/plans/six-modules/00-index.md` and
    // `evidence/six-modules-final/regression.md` both appeared in task.scope
    // and sorted alphabetically before `services/gateway-go/internal/gateway/server.go`,
    // pushing server.go to the tail where fitDiff clipped it away.
    const t9Priority = [
      '全站联调路由挂接与总回归',
      'services/gateway-go/internal/gateway/server.go',
      'docs/plans/six-modules/00-index.md',
      'evidence/six-modules-final',
    ].join('\n')
    const pieces = [
      piece('docs/plans/six-modules/00-index.md', 'D'.repeat(4000)),
      piece('evidence/six-modules-final/regression.md', 'E'.repeat(4000)),
      piece('services/gateway-go/internal/gateway/server.go', 'SERVER_ROUTE_MEIHUA_CAST'.repeat(120)),
    ]
    const plan = planEvidence(pieces, { ...limits, total: 5000, floor: 600, cap: 4000, priorityText: t9Priority })
    const serverPos = plan.text.indexOf('services/gateway-go/internal/gateway/server.go')
    const docPos = plan.text.indexOf('docs/plans/six-modules/00-index.md')
    assert.ok(serverPos >= 0, 'server.go must appear in diff_excerpt')
    assert.ok(docPos > serverPos, 'core source file must sort ahead of docs/evidence so tail clipping preserves code')
    assert.ok(plan.text.includes('SERVER_ROUTE_MEIHUA_CAST'))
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

describe('goal-supervisor notes: the latest claim wins', () => {
  // The real R5 shape: the main session appends a new `## 完成声明` each time the
  // judge asks for more evidence, so a notes file ends up with several claims and
  // only the LAST one describes the current attempt.
  const multi = [
    '# T5 · 收尾',
    'F'.repeat(1000),
    '## 完成声明',
    'FIRST_CLAIM_PAYLOAD',
    '',
    '## 完成声明',
    'SECOND_CLAIM_PAYLOAD',
  ].join('\n')

  test('the snapshot takes the LAST declaration, not the first', () => {
    const snapshot = notesSnapshot(multi)
    assert.ok(snapshot.declaration?.includes('SECOND_CLAIM_PAYLOAD'), '最新声明才是本轮主张')
    assert.ok(!snapshot.declaration?.includes('FIRST_CLAIM_PAYLOAD'), '旧声明不得冒充最新声明')
  })

  test('the excerpt carries the latest claim and drops the superseded one', () => {
    const excerpt = notesExcerptOf(multi)
    assert.ok(excerpt.text.includes('SECOND_CLAIM_PAYLOAD'), excerpt.text.slice(-200))
    assert.ok(!excerpt.text.includes('FIRST_CLAIM_PAYLOAD'), '被覆盖的旧声明不应再进摘要')
  })
})

describe('goal-supervisor candidate path list', () => {
  test('git-visible changes come first so an ignored tree cannot cut them off', () => {
    // The real R5 shape: 16 `x9-sim/**` files plus 100 `tmp/x9-re-190/**`
    // artifacts, alphabetically sorted, sliced to 30 — `t` sorts before `x`, so
    // every tracked change (including the UAT screenshot) was cut off the list.
    const changed = ['x9-sim/src/config.rs', 'x9-sim/docs/uat-v90.png']
    const ignored = Array.from({ length: 40 }, (_, index) => `tmp/x9-re-190/evidence/cache/${index}.tmp`)
    const listed = mergeCandidatePaths(changed, ignored, 30)
    assert.deepEqual(listed.slice(0, 2), changed, '在 scope 内的 git 可见改动必须排在前面')
    assert.equal(listed.length, 30)
  })

  test('dedupes a path that is both changed and ignored', () => {
    assert.deepEqual(mergeCandidatePaths(['a.ts'], ['a.ts', 'b/c.tmp'], 10), ['a.ts', 'b/c.tmp'])
  })
})
/**
 * M4 zero-loss reads: the excerpt must keep the END of a log, the ±3-line window
 * around an acceptance keyword, and every `@@` header and +/- line of a code
 * diff. A head-only clip answered the evaluator `insufficient` while the proof
 * sat in the last line of a 12 KB test log.
 */
const tailLimits = {
  total: 12_000,
  trackedShare: 1,
  floor: 800,
  cap: 6000,
  priorityText: 'tmp/report/verify.log 记录全部用例',
}

const summaryLine = 'test result: ok. 145 passed'

describe('goal-supervisor non-code excerpt: head + tail + acceptance windows', () => {
  const log = `${Array.from({ length: 620 }, (_, index) => `[case ${String(index).padStart(3, '0')}] assertion held for tmp/report/verify.log`).join('\n')}\n${summaryLine}\n`

  test('a 12 KB test log keeps the trailing test-result summary', () => {
    assert.ok(Buffer.byteLength(log, 'utf8') > 12_000, 'fixture must exceed the old 12 KB single clip')
    const plan = planEvidence([piece('tmp/report/verify.log', log, 'untracked')], tailLimits)
    assert.ok(plan.text.includes(summaryLine), 'the trailing summary must survive verbatim')
    assert.match(plan.text, /lines \d+-\d+(?:, \d+-\d+)* \/ \d+/, 'the header must state the shown ranges and the total line count')
    assert.equal(plan.omitted.length, 0)
  })

  test('an acceptance-keyword hit in the middle keeps its ±3-line window', () => {
    const hit = 'FAILED assertion: SIM_VERSION must equal 90'
    const before = Array.from({ length: 260 }, (_, index) => `[ctx ${index}] setup step finished`)
    const after = Array.from({ length: 260 }, (_, index) => `[ctx ${index}] cleanup step finished`)
    const text = `${before.join('\n')}\n${hit}\n${after.join('\n')}\n${summaryLine}\n`
    const hitOffset = Buffer.byteLength(text.slice(0, text.indexOf(hit)), 'utf8')
    assert.ok(hitOffset > 6000, `the hit must sit past the old 6000-byte head clip (was ${hitOffset} B)`)
    const plan = planEvidence([piece('tmp/report/verify.log', text, 'untracked')], tailLimits)
    assert.ok(plan.text.includes(hit), 'an acceptance keyword hit must be kept')
    assert.ok(plan.text.includes('[ctx 259] setup step finished'), 'the ±3-line window before the hit must be kept')
    assert.ok(plan.text.includes('[ctx 0] cleanup step finished'), 'the ±3-line window after the hit must be kept')
  })

  test('the log the acceptance names still gets budget and content behind a bigger README', () => {
    const readme = piece('docs/README.md', `R${'r'.repeat(19_000)}`)
    const plan = planEvidence([readme, piece('tmp/report/verify.log', log, 'untracked')], { ...tailLimits, trackedShare: 0.5 })
    assert.ok(plan.text.includes('--- tmp/report/verify.log'), 'the named file must be shown, not omitted')
    assert.ok(plan.text.includes(summaryLine), 'its tail must survive even though README sorts first')
    assert.equal(plan.omitted.length, 0)
  })
})

describe('goal-supervisor code diff: every hunk header and change line', () => {
  const hunkOf = (index: number): string[] => [
    `@@ -${index * 100 + 1},40 +${index * 100 + 1},40 @@ fn section_${index}() {`,
    `+ADDED_LINE_${index}`,
    `-REMOVED_LINE_${index}`,
    ...Array.from({ length: 40 }, (_, line) => ` CTX_H${index}_L${line} ${'z'.repeat(60)}`),
  ]
  const diff = [
    'diff --git a/src/big.ts b/src/big.ts',
    'index 1111111..2222222 100644',
    '--- a/src/big.ts',
    '+++ b/src/big.ts',
    ...[0, 1, 2].flatMap(hunkOf),
  ].join('\n')

  test('shrinking context never drops a hunk header or a +/- line', () => {
    const plan = planEvidence([piece('src/big.ts', diff)], limits)
    for (const index of [0, 1, 2]) {
      assert.ok(plan.text.includes(`@@ -${index * 100 + 1},40 +${index * 100 + 1},40 @@ fn section_${index}() {`), `hunk ${index} header must survive`)
      assert.ok(plan.text.includes(`+ADDED_LINE_${index}`), `added line ${index} must survive`)
      assert.ok(plan.text.includes(`-REMOVED_LINE_${index}`), `removed line ${index} must survive`)
    }
    assert.ok(!plan.text.includes('CTX_H0_L10'), 'only a few unrelated context lines per hunk stay')
    assert.ok(plan.text.includes('CTX_H0_L0'), 'the first context line of a hunk still frames the change')
  })
})

describe('goal-supervisor excerpt negatives', () => {
  test('multi-byte text and emoji are never split into U+FFFD', () => {
    const text = `${'中文🙂'.repeat(2000)}\nEND_MARKER 中文🙂\n`
    const plan = planEvidence([piece('tmp/report/verify.log', text, 'untracked')], tailLimits)
    assert.ok(!plan.text.includes('\uFFFD'), 'a split code point would surface as U+FFFD')
    assert.equal(Buffer.from(plan.text, 'utf8').toString('utf8'), plan.text, 'a lone surrogate would not survive a UTF-8 round trip')
    assert.ok(plan.text.includes('END_MARKER'), 'the tail must still be kept')
  })

  test('a single pathological line clips on code-point boundaries too', () => {
    // One line, so the byte window (not the line window) does the cutting, and
    // the acceptance hit sits in the middle where the window is spliced.
    const filler = '🙂中'.repeat(3000)
    const hit = 'FAILED assertion: SIM_VERSION must equal 90'
    const text = `${filler}${hit}${filler}TAIL_${summaryLine}`
    const plan = planEvidence([piece('tmp/report/verify.log', text, 'untracked')], tailLimits)
    assert.equal(Buffer.from(plan.text, 'utf8').toString('utf8'), plan.text, 'no lone surrogate may be emitted')
    assert.ok(plan.text.includes(hit), 'the middle acceptance hit keeps its window')
    assert.ok(plan.text.includes(`TAIL_${summaryLine}`), 'the tail survives on a single-line file')
  })

  test('an empty file and a binary file are annotated instead of crashing', () => {
    const plan = planEvidence([
      piece('tmp/empty.log', ''),
      piece('tmp/blob.bin', 'BIN\u0000ARY\u0000BYTES', 'untracked'),
    ], tailLimits)
    assert.ok(plan.text.includes('tmp/empty.log'), 'an empty file is still named')
    assert.ok(plan.text.includes('tmp/blob.bin'), 'a binary file is still named')
    assert.match(plan.text, /空文件/, 'the empty file carries an explicit marker')
    assert.match(plan.text, /二进制/, 'the binary file carries an explicit marker')
  })

  test('shown and omitted byte counts stay accurate for a clipped body', () => {
    const text = `${Array.from({ length: 200 }, (_, index) => `line ${index} ${'x'.repeat(40)}`).join('\n')}\nDONE\n`
    const plan = planEvidence([piece('tmp/report/verify.log', text, 'untracked')], tailLimits)
    const truncated = plan.truncated.find(item => item.path === 'tmp/report/verify.log')
    assert.ok(truncated !== undefined, 'a clipped file is reported')
    assert.equal(truncated.total, Buffer.byteLength(text, 'utf8'), 'the total is the whole file')
    const body = plan.text.slice(plan.text.indexOf('\n') + 1)
    assert.equal(truncated.shown, Buffer.byteLength(body, 'utf8'), 'the reported shown size is the body actually emitted')
    assert.ok(truncated.shown > 0 && truncated.shown < truncated.total)
  })
})

describe('goal-supervisor milestone material: per-task quota', () => {
  test('three completed tasks all keep an independent, non-empty notes quota', async () => {
    const root = await mkdtemp(join(tmpdir(), 'guard-material-'))
    try {
      // Each task's facts row is ~11 KB, so the OLD `break` at 24 KB dropped the
      // third task before its notes block was ever read.
      const acceptance = Array.from({ length: 220 }, (_, index) => `验收条目 ${index}：${'细'.repeat(40)}`)
      const tasks = ['T1', 'T2', 'T3'].map(id => ({
        id,
        title: `任务 ${id}`,
        status: 'DONE' as const,
        scope: [],
        dependsOn: [],
        acceptance,
        probes: [],
        requiredProbes: [],
        probeResults: {},
        evidence: [],
        attempts: [],
        scopeApprovedCount: 0,
        baselineDirty: {},
      }))
      for (const task of tasks) {
        await mkdir(join(root, 'tasks', task.id), { recursive: true })
        const notes = [
          `# ${task.id} · 记录`,
          'M'.repeat(4200),
          '## 关键证据',
          'E'.repeat(4200),
          '## 完成声明',
          `NOTES_${task.id}_CLAIM`,
        ].join('\n')
        assert.ok(Buffer.byteLength(notes, 'utf8') >= 8192, 'fixture notes must be 8 KB')
        await writeFile(join(root, 'tasks', task.id, 'notes.md'), notes, 'utf8')
      }
      const material = await materialOf(new GuardStore(root), tasks as never)
      for (const id of ['T1', 'T2', 'T3']) assert.ok(material.facts.includes(`## ${id} `), `${id} must keep its facts row`)
      for (const id of ['T1', 'T2', 'T3']) assert.ok(material.notes.includes(`## ${id}`), `${id} must keep a notes block`)
      for (const id of ['T1', 'T2', 'T3']) assert.ok(material.notes.includes(`NOTES_${id}_CLAIM`), `${id} must keep its own claim`)
      assert.match(material.facts, /- diff_stat：/, 'every task carries a diff_stat line')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test('each task carries the shape of its change, untracked sizes included', async () => {
    const root = await mkdtemp(join(tmpdir(), 'guard-material-stat-'))
    const cwd = await mkdtemp(join(tmpdir(), 'guard-material-repo-'))
    try {
      await run('git', ['init', '-q'], { cwd })
      await writeFile(join(cwd, 'artifact.log'), 'x'.repeat(1234), 'utf8')
      await mkdir(join(root, 'tasks', 'T1'), { recursive: true })
      const task = {
        id: 'T1',
        title: '统计',
        status: 'DONE' as const,
        // A gitignored artifact: `git diff --stat` cannot name it, so the size
        // has to come from the untracked list or the reviewer sees nothing.
        scope: ['artifact.log'],
        dependsOn: [],
        acceptance: ['产物存在'],
        probes: [],
        requiredProbes: [],
        probeResults: {},
        evidence: [],
        attempts: [],
        scopeApprovedCount: 0,
        baselineDirty: {},
      }
      const material = await materialOf(new GuardStore(root), [task] as never, { cwd })
      assert.match(material.facts, /- diff_stat：/)
      assert.match(material.facts, /artifact\.log \(1234 B, untracked\)/)
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(cwd, { recursive: true, force: true })
    }
  })

  test('sequential DONE tasks editing the same file isolate diff_stat to baseCommit..checkpointRef (F1)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'guard-material-iso-'))
    const cwd = await mkdtemp(join(tmpdir(), 'guard-material-iso-repo-'))
    try {
      await run('git', ['init', '-q'], { cwd })
      await run('git', ['config', 'user.email', 'test@example.com'], { cwd })
      await run('git', ['config', 'user.name', 'Test'], { cwd })
      // Base: 10 lines in shared.ts
      await writeFile(join(cwd, 'shared.ts'), Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n') + '\n', 'utf8')
      await run('git', ['add', 'shared.ts'], { cwd })
      await run('git', ['commit', '-q', '-m', 'base'], { cwd })
      const baseSha = await runStdout('git', ['rev-parse', 'HEAD'], { cwd })

      // T1: deletes 2 lines (10 -> 8)
      await writeFile(join(cwd, 'shared.ts'), Array.from({ length: 8 }, (_, i) => `line ${i + 1}`).join('\n') + '\n', 'utf8')
      await run('git', ['add', 'shared.ts'], { cwd })
      await run('git', ['commit', '-q', '-m', 'T1'], { cwd })
      const t1Sha = await runStdout('git', ['rev-parse', 'HEAD'], { cwd })
      await run('git', ['tag', 'guard/run-iso/T1'], { cwd })

      // T2: deletes 5 more lines (8 -> 3)
      await writeFile(join(cwd, 'shared.ts'), Array.from({ length: 3 }, (_, i) => `line ${i + 1}`).join('\n') + '\n', 'utf8')
      await run('git', ['add', 'shared.ts'], { cwd })
      await run('git', ['commit', '-q', '-m', 'T2'], { cwd })
      await run('git', ['tag', 'guard/run-iso/T2'], { cwd })

      const mkTask = (id: string, baseCommit: string, checkpointRef: string) => ({
        id,
        title: id,
        status: 'DONE' as const,
        scope: ['shared.ts'],
        dependsOn: [],
        acceptance: [`${id} ok`],
        probes: [],
        requiredProbes: [],
        probeResults: {},
        evidence: [],
        attempts: [],
        scopeApprovedCount: 0,
        baselineDirty: {},
        baseCommit,
        checkpointRef,
      })
      await mkdir(join(root, 'tasks', 'T1'), { recursive: true })
      await mkdir(join(root, 'tasks', 'T2'), { recursive: true })
      await writeFile(join(root, 'tasks', 'T1', 'notes.md'), '## 完成声明\nT1\n', 'utf8')
      await writeFile(join(root, 'tasks', 'T2', 'notes.md'), '## 完成声明\nT2\n', 'utf8')

      const material = await materialOf(
        new GuardStore(root),
        [mkTask('T1', baseSha, 'guard/run-iso/T1'), mkTask('T2', t1Sha, 'guard/run-iso/T2')] as never,
        { cwd },
      )
      const [t1Block, t2Block] = material.facts.split('\n\n---\n\n')
      // T1 must see ONLY its 2 deletions, NOT T1+T2 combined (7 deletions).
      assert.match(t1Block, /2 deletions\(-\)/, `T1 diff_stat must isolate to T1 checkpoint: ${t1Block}`)
      assert.doesNotMatch(t1Block, /7 deletions\(-\)/, 'T1 diff_stat must not bleed T2 deletions')
      // T2 must see ONLY its 5 deletions.
      assert.match(t2Block, /5 deletions\(-\)/, `T2 diff_stat must isolate to T2 checkpoint: ${t2Block}`)
    } finally {
      await rm(root, { recursive: true, force: true })
      await rm(cwd, { recursive: true, force: true })
    }
  })
})

function run(cmd: string, args: readonly string[], options: { cwd: string }): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(cmd, [...args], options, error => (error === null ? resolve() : reject(error)))
  })
}

function runStdout(cmd: string, args: readonly string[], options: { cwd: string }): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, [...args], options, (error, stdout) => (error === null ? resolve(stdout.trim()) : reject(error)))
  })
}

describe('goal-supervisor declaration validity gate (阶段1 D1–D6)', () => {
  // The requirement oracle lives in docs/17 §23.1. These expectations are read
  // off that table, not off `notesSnapshot`'s implementation.
  const template = [
    '# T1 · 落盘',
    '',
    '## 完成声明',
    '',
    '（本段只能由主会话审查子会话产物后亲自写入，禁止让子会话代写。',
    '  写清做了什么、主会话如何复核的；新增一段“## 完成声明”后请立刻结束当前回合，',
    '  督导才会运行探针、独立评估并把锚点切到下一个任务。）',
  ].join('\n')
  const real = '# T1 · 落盘\n\n## 完成声明\n\n已实现 a.ts，并由主会话逐行复核。\n'
  const blocked = `${real}\n## 阻塞\n\n上游接口未就绪，等待用户确认。\n`
  const recovered = `${blocked}\n## 完成声明\n\n上游已放行，a.ts 与 b.ts 均已完成并通过自测。\n`

  test('D1: a real declaration is accepted', () => {
    assert.equal(notesSnapshot(real).declarationState, 'real')
  })

  test('D2: the plugin template placeholder is not a real declaration', () => {
    assert.equal(notesSnapshot(template).declarationState, 'template')
  })

  test('D3: a 阻塞 section after the latest declaration invalidates it', () => {
    assert.equal(notesSnapshot(blocked).declarationState, 'blocked')
    // Real-world headings carry a parenthetical, colon or dash qualifier.
    assert.equal(
      notesSnapshot(`${real}\n## 阻塞（待扩范围批准，非完成声明）\n\n原因说明。\n`).declarationState,
      'blocked',
    )
    assert.equal(
      notesSnapshot(`${real}\n## 阻塞：等待审批\n\n原因说明。\n`).declarationState,
      'blocked',
    )
    assert.equal(
      notesSnapshot(`${real}\n## 阻塞 - 等待审批\n\n原因说明。\n`).declarationState,
      'blocked',
    )
    // Negative case: a heading that merely starts with 阻塞 as part of a noun/resolved phrase is not a block.
    assert.equal(
      notesSnapshot(`${real}\n### 阻塞已解除\n\n问题已关闭。\n`).declarationState,
      'real',
    )
    assert.equal(
      notesSnapshot(`${real}\n### 阻塞项复盘\n\n历史复盘记录。\n`).declarationState,
      'real',
    )
  })

  test('D4: a newer real declaration supersedes an older blocking section', () => {
    assert.equal(notesSnapshot(recovered).declarationState, 'real')
    assert.ok(notesSnapshot(recovered).declaration?.includes('b.ts'))
    const recoveredQualified = `${real}\n## 阻塞（待扩范围批准，非完成声明）\n\n等待。\n\n## 完成声明\n\n已补齐。\n`
    assert.equal(notesSnapshot(recoveredQualified).declarationState, 'real')
  })

  test('D5: no declaration at all is reported as none (the existing idle path)', () => {
    assert.equal(notesSnapshot('# T1\n\n只有证据，还没有声明。\n').declarationState, 'none')
  })

  test('D6: the template marker has one authoritative definition', () => {
    assert.equal(NOTES_TEMPLATE_MARKER, '本段只能由主会话审查子会话产物后亲自写入')
    assert.ok(notesSnapshot(template).declaration?.includes(NOTES_TEMPLATE_MARKER))
  })
})
