/**
 * Product-scenario acceptance matrix ("teeth").
 *
 * The requirement, not the implementation, defines these expectations:
 *   · 20 declared required gates, all passing → 20/20, gap 0;
 *   · one missing result → 19/20, gap 1, and the failing ID is named;
 *   · an optional gate may fail without widening the gap, but is still counted;
 *   · a gate bound to a probe id OR to the exact confirmed command resolves;
 *     a declared probe with no result is `unknown`, never a pass;
 *   · a ledger without the field renders byte-for-byte as before and its status
 *     summary carries no new key (100% backward compatibility);
 *   · an invalid declaration (duplicate id, unknown probe, no binding, empty
 *     scenario) refuses the run before any ledger is written.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { gateMatrixLine, gateMatrixOf, resolveGateDeclarations } from '../../src/host/goal-supervisor/gates'
import { prepareGuardRun } from '../../src/host/goal-supervisor/create'
import { findSupervisorRun } from '../../src/host/goal-supervisor/status'
import { renderTasksMarkdown } from '../../src/host/goal-supervisor/store'
import {
  GUARD_SCHEMA_VERSION,
  type GateSpec,
  type GuardState,
  type GuardTask,
  type ProbeDef,
  type RunMeta,
} from '../../src/host/goal-supervisor/schema'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'guard-gates-'))
  roots.push(root)
  return root
}

function task(id: string, probeIds: readonly string[], results: Readonly<Record<string, 'pass' | 'fail' | 'unknown'>> = {}): GuardTask {
  return {
    id,
    title: `任务 ${id}`,
    status: 'IN_PROGRESS',
    scope: [],
    dependsOn: [],
    acceptance: [],
    probes: probeIds,
    requiredProbes: probeIds,
    probeResults: Object.fromEntries(Object.entries(results).map(([probe, result]) => [probe, { result, at: 1 }])),
    evidence: [],
    attempts: [],
    scopeApprovedCount: 0,
    baselineDirty: {},
  }
}

function state(tasks: readonly GuardTask[], gates?: readonly GateSpec[]): GuardState {
  return {
    version: GUARD_SCHEMA_VERSION,
    runId: 'r',
    goal: '目标',
    acceptance: '验收',
    discipline: '纪律',
    goalHash: 'h',
    tasks,
    ...(gates === undefined ? {} : { gates }),
    activeTaskIds: [],
    parallel: 1,
    enforcement: 'enforce',
    worktree: { enabled: false },
    milestoneEvery: 3,
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
  }
}

function probe(command: string, id: string, taskId = 'T1'): ProbeDef {
  const [cmd, ...args] = command.split(' ')
  return { id, taskId, weight: 'light', enabled: true, spec: { kind: 'command', cmd: cmd ?? '', args } }
}

/** 20 required gates; the first `passing` of them have a passing result. */
function twenty(passing: number): { gates: GateSpec[]; task: GuardTask } {
  const probeIds = Array.from({ length: 20 }, (_, index) => `P${index + 1}`)
  const results = Object.fromEntries(probeIds.slice(0, passing).map(id => [id, 'pass' as const]))
  const gates = probeIds.map((id, index) => ({
    id: `G${index + 1}`,
    scenario: `产品场景 ${index + 1}`,
    probe: id,
    required: true,
  }))
  return { gates, task: task('T1', probeIds, results) }
}

describe('gate matrix · quantified progress', () => {
  test('20/20 required gates pass with no gap', () => {
    const { gates, task: only } = twenty(20)
    const matrix = gateMatrixOf(state([only], gates))
    assert.ok(matrix !== null)
    assert.equal(matrix.total, 20)
    assert.equal(matrix.passed, 20)
    assert.equal(matrix.gap, 0)
    assert.deepEqual(matrix.failingIds, [])
    assert.equal(gateMatrixLine(matrix), '门禁矩阵：20/20 通过，距目标差距 0')
  })

  test('one missing result is a gap of 1 and names the failing ID', () => {
    const { gates, task: only } = twenty(19)
    const matrix = gateMatrixOf(state([only], gates))
    assert.ok(matrix !== null)
    assert.equal(matrix.total, 20)
    assert.equal(matrix.passed, 19)
    assert.equal(matrix.gap, 1)
    assert.deepEqual(matrix.failingIds, ['G20'])
    const line = gateMatrixLine(matrix)
    assert.match(line, /19\/20 通过/)
    assert.match(line, /距目标差距 1/)
    assert.match(line, /G20/)
  })

  test('an optional gate failing never widens the gap, but is counted and named', () => {
    const { gates, task: only } = twenty(20)
    const withOptional: GateSpec[] = [...gates, { id: 'G21', scenario: '可选兼容场景', probe: 'P21', required: false }]
    const withProbe = task('T1', [...only.probes, 'P21'], { ...Object.fromEntries(only.probes.map(id => [id, 'pass' as const])), P21: 'fail' })
    const matrix = gateMatrixOf(state([withProbe], withOptional))
    assert.ok(matrix !== null)
    assert.equal(matrix.total, 20)
    assert.equal(matrix.passed, 20)
    assert.equal(matrix.gap, 0)
    assert.equal(matrix.optionalTotal, 1)
    assert.equal(matrix.optionalPassed, 0)
    assert.deepEqual(matrix.optionalFailingIds, ['G21'])
    assert.match(gateMatrixLine(matrix), /可选 0\/1/)
  })

  test('a probe with no result is unknown, never a pass', () => {
    const gates: GateSpec[] = [
      { id: 'G1', scenario: '声明了但没跑', probe: 'P1', required: true },
      { id: 'G2', scenario: '跑了但 unknown', probe: 'P2', required: true },
    ]
    const only = task('T1', ['P1', 'P2'], { P2: 'unknown' })
    const matrix = gateMatrixOf(state([only], gates))
    assert.ok(matrix !== null)
    assert.equal(matrix.gap, 2)
    assert.deepEqual(matrix.failingIds, ['G1', 'G2'])
    assert.deepEqual(matrix.entries.map(entry => entry.outcome), ['unknown', 'unknown'])
  })

  test('a gate declared by its exact confirmed command is frozen as that probe id', () => {
    const declared = probe('pnpm exec vitest run tests/x.spec.ts', 'P1')
    const tasks = [task('T1', ['P1'], { P1: 'pass' })]
    const resolved = resolveGateDeclarations(tasks, [declared], {
      gates: [{ id: 'G1', scenario: '正常场景', command: 'pnpm exec vitest run tests/x.spec.ts', required: true }],
    })
    // The ledger stores the probe identity: a command string in the ledger
    // would be a second copy of the probe definition, and status would have to
    // re-read probes/*.json to judge it.
    assert.deepEqual(resolved.gates, [
      { id: 'G1', scenario: '正常场景', probe: 'P1', taskId: 'T1', required: true },
    ])
    const matrix = gateMatrixOf(state(tasks, resolved.gates))
    assert.ok(matrix !== null)
    assert.equal(matrix.gap, 0)
    assert.equal(matrix.entries[0]?.outcome, 'pass')
  })

  test('task-level gates resolve against their own task', () => {
    const only: GuardTask = {
      ...task('T1', ['P1'], { P1: 'pass' }),
      gates: [{ id: 'G1', scenario: '交互组合', probe: 'P1', required: true }],
    }
    const matrix = gateMatrixOf(state([only]))
    assert.ok(matrix !== null)
    assert.equal(matrix.gap, 0)
    assert.equal(matrix.entries[0]?.taskId, 'T1')
  })
})

describe('gate matrix · legacy ledgers and rendering', () => {
  test('a ledger without gates answers null and adds no line', () => {
    const legacy = state([task('T1', ['P1'], { P1: 'pass' })])
    assert.equal(gateMatrixOf(legacy), null)
    const rendered = renderTasksMarkdown(legacy)
    assert.ok(!rendered.includes('门禁矩阵'))
  })

  test('TASKS.md adds exactly one line, leaving every legacy byte untouched', () => {
    const { gates, task: only } = twenty(19)
    const legacy = renderTasksMarkdown(state([only]))
    const gated = renderTasksMarkdown(state([only], gates))
    const gateLines = gated.split('\n').filter(line => line.startsWith('- 门禁矩阵：'))
    assert.equal(gateLines.length, 1, 'one quantified line, not a second task table')
    assert.match(gateLines[0] ?? '', /19\/20 通过/)
    assert.match(gateLines[0] ?? '', /G20/)
    assert.equal(gated.replace(/^- 门禁矩阵：.*\n/m, ''), legacy, 'the legacy rendering is byte-for-byte unchanged')
  })

  test('the status summary exposes the matrix only when gates are declared', async () => {
    const cwd = await workspace()
    const { gates } = twenty(19)
    const prepared = await prepareGuardRun(cwd, {
      goal: '门禁矩阵',
      acceptance: '所有门禁通过',
      discipline: '按矩阵验收',
      tasks: 'T1 | 实现 | 门禁通过 | src/',
      gates,
      probes: Array.from({ length: 20 }, (_, index) => probe(`node scripts/p${index + 1}.mjs`, `P${index + 1}`)),
    })
    const withGates = await findSupervisorRun(cwd, 'session-gates')
    // No run is attached to that session yet; point the meta at it first.
    assert.equal(withGates, null)
    const meta = { ...JSON.parse(await readFile(join(prepared.root, 'run.json'), 'utf8')) as RunMeta, sessionId: 'session-gates' }
    await writeFile(join(prepared.root, 'run.json'), JSON.stringify(meta), 'utf8')
    const summary = await findSupervisorRun(cwd, 'session-gates')
    assert.ok(summary?.gateMatrix !== undefined)
    assert.equal(summary.gateMatrix.total, 20)
    assert.equal(summary.gateMatrix.gap, 20, 'prepared probes have not run yet: declared is not passed')
    assert.equal(summary.gateMatrix.failingIds.length, 20)
    assert.match(summary.gateMatrixText ?? '', /门禁矩阵：0\/20 通过，距目标差距 20/)
    assert.match(summary.gateMatrixText ?? '', /G1/)

    const plainCwd = await workspace()
    const plain = await prepareGuardRun(plainCwd, {
      goal: '无门禁',
      acceptance: '无',
      discipline: '无',
      tasks: 'T1 | 实现 | 通过 | src/',
    })
    const plainMeta = { ...JSON.parse(await readFile(join(plain.root, 'run.json'), 'utf8')) as RunMeta, sessionId: 'session-plain' }
    await writeFile(join(plain.root, 'run.json'), JSON.stringify(plainMeta), 'utf8')
    const plainSummary = await findSupervisorRun(plainCwd, 'session-plain')
    assert.equal(plainSummary?.gateMatrix, undefined, 'an old/plain ledger keeps the legacy summary shape')
  })
})

describe('gate matrix · preparation refuses an unusable declaration', () => {
  const base = {
    goal: '门禁',
    acceptance: '通过',
    discipline: '矩阵',
    tasks: 'T1 | 实现 | 门禁通过 | src/',
    probes: [probe('node scripts/a.mjs', 'P1')],
  } as const

  test('valid run-level and task-level gates are frozen into the ledger', async () => {
    const cwd = await workspace()
    const prepared = await prepareGuardRun(cwd, {
      ...base,
      gates: [{ id: 'RUN-1', scenario: '正常场景', probe: 'P1', required: true }],
      taskGates: { T1: [{ id: 'TASK-1', scenario: '交互组合', probe: 'P1', required: false }] },
    })
    const ledger = JSON.parse(await readFile(join(prepared.root, 'tasks.json'), 'utf8')) as GuardState
    assert.equal(ledger.gates?.[0]?.id, 'RUN-1')
    assert.equal(ledger.tasks[0]?.gates?.[0]?.id, 'TASK-1')
  })

  test('duplicate ids, unknown probes, no binding and an empty scenario all refuse with a specific message', async () => {
    const declarations: {
      readonly declaration: { readonly gates?: readonly GateSpec[]; readonly taskGates?: Readonly<Record<string, readonly GateSpec[]>> }
      readonly message: RegExp
    }[] = [
      {
        declaration: {
          gates: [
            { id: 'G1', scenario: '甲', probe: 'P1', required: true },
            { id: 'G1', scenario: '乙', probe: 'P1', required: true },
          ],
        },
        message: /gate id is duplicated: G1/,
      },
      { declaration: { gates: [{ id: 'G1', scenario: '甲', probe: 'NOPE', required: true }] }, message: /gate G1 does not match a confirmed probe/ },
      { declaration: { gates: [{ id: 'G1', scenario: '甲', required: true } as unknown as GateSpec] }, message: /gate G1 must name exactly one of probe or command/ },
      { declaration: { gates: [{ id: 'G1', scenario: '甲', probe: 'P1', command: 'node scripts/a.mjs', required: true }] }, message: /gate G1 must name exactly one of probe or command/ },
      { declaration: { gates: [{ id: 'G1', scenario: '   ', probe: 'P1', required: true }] }, message: /gate G1 has no scenario/ },
      { declaration: { taskGates: { T9: [{ id: 'G1', scenario: '甲', probe: 'P1', required: true }] } }, message: /taskGates names unknown task T9/ },
      { declaration: { gates: [{ id: 'G1', scenario: '甲', command: 'node scripts/absent.mjs', required: true }] }, message: /gate G1 does not match a confirmed probe/ },
    ]
    for (const item of declarations) {
      const cwd = await workspace()
      await assert.rejects(() => prepareGuardRun(cwd, { ...base, ...item.declaration }), item.message)
      const ledgerDirs = await readdir(join(cwd, 'docs', 'guard')).catch(() => [])
      assert.deepEqual(ledgerDirs, [], 'a refused declaration leaves no ledger behind')
    }
  })
})
